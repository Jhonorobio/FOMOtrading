/**
 * Telegram Client (MTProto) — captures messages from channels the user is subscribed to.
 *
 * Uses teleproto (maintained fork of GramJS) to connect as a real user account.
 * Requires TELEGRAM_API_ID and TELEGRAM_API_HASH from https://my.telegram.org
 * Authentication: phone number + OTP code (first run), then session is persisted.
 *
 * Environment variables:
 *   TELEGRAM_API_ID       - from my.telegram.org (required)
 *   TELEGRAM_API_HASH     - from my.telegram.org (required)
 *   TELEGRAM_PHONE        - phone number with country code, e.g. +54911... (required for first auth)
 *   TELEGRAM_SESSION      - session string (after first auth, stored in data/telegram-session.txt)
 *   TELEGRAM_2FA_PASSWORD - 2FA password if account has it (optional)
 *   TELEGRAM_CHANNELS     - comma-separated channel usernames/IDs to monitor
 *                           (optional; empty = ONLY the tracked channels that
 *                           detect tokens — other channels are not listened to)
 */
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { NewMessage } from 'teleproto/events';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { saveDetectedToken, isTelegramTokenNotified, markTelegramTokenNotified } from '../db.js';
import { fetchQuote } from '../market-data.js';
import { sendTelegramMessage, formatMarketCap } from '../telegram.js';
import { TELEGRAM_SESSION_PATH as SESSION_PATH } from '../data-dir.js';
import { getActiveProxyUrl } from '../http-client.js';


// ============================================
// FOMO TRADERS + CALLOUTS (FOMO + PUMP)
// ============================================

// Minimum USD for a FOMO trade to count (unique wallets).
const FOMO_TRADE_MIN_USD = 1000;
// GMGN callout sources for the tracker alert and their minimum followers.
// holdingUsdMin = posición mínima en USD que el autor debe tener para que su
// callout cuente (PUMP $500 / FOMO $1,000).
// minFollowers = seguidores mínimos del autor: 5,000 para ambas fuentes
// (antes 10k fomo / 30k pump) — lo usan la ⚡ triple, la 🔁 pump repetido no
// (ella tiene su propio PUMP_REPEAT_MIN_FOLLOWERS en index.js) y la 🎯 FOMO
// HOLDERS.
const CALLOUT_SOURCES = [
  { platforms: 'fomo', minFollowers: 5000, holdingUsdMin: 1000 },
  { platforms: 'pump', minFollowers: 5000, holdingUsdMin: 500 },
];

/**
 * Fetch FOMO traders count from GMGN API (trades >= $1000 in last 30s).
 * Returns { count } where count = unique wallets with buy_usd_amount >= 1000,
 * or null on failure.
 */
export async function fetchFomoTraders(address, { useProxy = false } = {}) {
  try {
    const url = `https://gmgn.ai/vas/api/v1/agged_token_trades/sol/${address}?period=30s&tag=event_fomo&min_amount_usd=${FOMO_TRADE_MIN_USD}&limit=100`;
    const resp = await gmgnGet(url, { useProxy });
    if (resp.status !== 200) {
      console.warn(`[telegram-client] GMGN FOMO traders fetch failed for ${address.slice(0, 8)} [HTTP ${resp.status}]`);
      return null;
    }
    const data = await resp.json();
    if (data.code !== 0 || !data.data?.trades) return null;

    // Count unique wallets with trade >= $1000
    const buyers = new Set();
    for (const group of data.data.trades) {
      for (const trade of (group.trades || [])) {
        if (trade.buy_count > 0 && trade.buy_usd_amount && trade.buy_usd_amount >= FOMO_TRADE_MIN_USD) {
          buyers.add(trade.wallet_address);
        }
      }
    }
    return { count: buyers.size };
  } catch (err) {
    console.warn(formatGmgnError(err, address));
    return null;
  }
}

async function fetchCalloutList(address, platforms, useProxy, holdingUsdMin = 1000) {
  const url = `https://gmgn.ai/vas/api/v1/callout/token?chain=sol&token=${address}&platforms=${platforms}&limit=100&holding_usd_min=${holdingUsdMin}`;
  const resp = await gmgnGet(url, { useProxy });
  if (resp.status !== 200) {
    console.warn(`[telegram-client] GMGN callouts (${platforms}) fetch failed for ${address.slice(0, 8)} [HTTP ${resp.status}]`);
    return null;
  }
  const data = await resp.json();
  if (data.code !== 0 || !data.data?.list) return null;
  return data.data.list;
}

/**
 * Fetch tracker callouts from GMGN (FOMO + PUMP):
 *  - "fomo": distinct callout authors with >= 5000 followers
 *  - "pump": any callout author with >= 5000 followers
 * Returns { fomoCallouts, hasPumpCallout, pumpAuthors } or null if both fail.
 * pumpAuthors = distinct PUMP callout authors with their follower count and
 *               how many times they called out this token (for the
 *               "PUMP repetido" alert).
 */
export async function fetchTrackerCallouts(address, { useProxy = false } = {}) {
  try {
    const [fomoList, pumpList] = await Promise.all([
      fetchCalloutList(address, CALLOUT_SOURCES[0].platforms, useProxy, CALLOUT_SOURCES[0].holdingUsdMin),
      fetchCalloutList(address, CALLOUT_SOURCES[1].platforms, useProxy, CALLOUT_SOURCES[1].holdingUsdMin),
    ]);

    let anyOk = false;

    // Distinct FOMO callout authors with >= 5k followers.
    let fomoCallouts = 0;
    const seen = new Set();
    if (fomoList) {
      anyOk = true;
      for (const c of fomoList) {
        const author = c.author || {};
        if ((author.followers || 0) < CALLOUT_SOURCES[0].minFollowers) continue;
        const key = (author.handle || '').toLowerCase() || author.id || author.name || null;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        fomoCallouts += 1;
      }
    }

    // PUMP callout authors with their callout count + highest follower
    // count overall (5k threshold for the triple condition).
    let maxPumpFollowers = 0;
    const pumpAuthorMap = new Map(); // key -> { key, handle, followers, count }
    if (pumpList) {
      anyOk = true;
      for (const c of pumpList) {
        const author = c.author || {};
        const followers = author.followers || 0;
        if (followers > maxPumpFollowers) maxPumpFollowers = followers;
        const handle = (author.handle || '').toLowerCase();
        const key = handle || author.id || author.name || null;
        if (!key) continue;
        const prev = pumpAuthorMap.get(key);
        if (prev) {
          prev.count += 1;
          if (followers > prev.followers) prev.followers = followers;
        } else {
          pumpAuthorMap.set(key, { key, handle: author.handle || '', followers, count: 1 });
        }
      }
    }

    if (!anyOk) return null;
    return {
      fomoCallouts,
      hasPumpCallout: maxPumpFollowers >= CALLOUT_SOURCES[1].minFollowers,
      pumpAuthors: [...pumpAuthorMap.values()],
    };
  } catch (err) {
    console.warn(formatGmgnError(err, address));
    return null;
  }
}

/**
 * Holder stats de GMGN (snapshot actual del token).
 * Devuelve el objeto `data` con fomo_count, insider_count, bundler_count, etc.
 * o null si falla. La caché de GMGN (10s) cubre el ciclo del tracker.
 * No lleva params de sesión del navegador: solo la URL base.
 */
export async function fetchTokenHolderStat(address, { useProxy = false } = {}) {
  try {
    const url = `https://gmgn.ai/vas/api/v1/token_holder_stat/sol/${address}`;
    const resp = await gmgnGet(url, { useProxy });
    if (resp.status !== 200) {
      console.warn(`[telegram-client] GMGN holder stat fetch failed for ${address.slice(0, 8)} [HTTP ${resp.status}]`);
      return null;
    }
    const data = await resp.json();
    if (data.code !== 0 || !data.data) return null;
    return data.data;
  } catch (err) {
    console.warn(formatGmgnError(err, address));
    return null;
  }
}

let client = null;
let connected = false;
let connecting = false;
let lastError = null;
let messageCount = 0;

// Caché en memoria para GMGM: evita consultar el mismo token repetidamente
// dentro de una ventana corta (evita 429 por rate limit).
const GMGM_CACHE_TTL_MS = 10 * 1000; // 10 segundos
const gmgnCache = new Map(); // url => { value, expiry }

function gmgnCacheGet(url) {
  const entry = gmgnCache.get(url);
  if (!entry) return null;
  if (Date.now() > entry.expiry) {
    gmgnCache.delete(url);
    return null;
  }
  return entry.value;
}

function gmgnCacheSet(url, value) {
  gmgnCache.set(url, { value, expiry: Date.now() + GMGM_CACHE_TTL_MS });
}

// Channels to monitor (empty = all)
let monitoredChannels = [];

// Tracked channels: tokens detected here get "tracked" status
const TRACKED_CHANNELS = ['2270552242', '2589360530'];

// CycleTLS instance for GMGN (Cloudflare-protected)
let gmgnCycleTLS = null;
// initCycleTLS debe UNA sola vez: si se llama en paralelo (Promise.all de
// fetches), las llamadas extras devuelven la instancia antes de que su
// WebSocket esté listo y todos los requests fallan. Se comparte la promesa.
let gmgnCycleTLSPromise = null;
// Puerto para la instancia de cycletls. Si el WS se cae, se rota el puerto
// para crear una instancia fresca en vez de heredar la rota.
let gmgnCycleTLSPort = 9119;

async function getGmgnCycleTLS() {
  if (!gmgnCycleTLS) {
    if (!gmgnCycleTLSPromise) {
      const port = gmgnCycleTLSPort;
      gmgnCycleTLSPromise = (async () => {
        const initCycleTLS = (await import('cycletls')).default;
        return await initCycleTLS({ port });
      })();
      gmgnCycleTLSPromise.catch(() => { gmgnCycleTLSPromise = null; });
    }
    gmgnCycleTLS = await gmgnCycleTLSPromise;
  }
  return gmgnCycleTLS;
}

// Si el WebSocket de cycletls murió, el cliente queda inútil para siempre
// (no se reconecta solo). Se descarta la instancia y se crea una nueva.
async function resetGmgnCycleTLS() {
  const old = gmgnCycleTLS;
  gmgnCycleTLS = null;
  gmgnCycleTLSPromise = null;
  gmgnCycleTLSPort += 1;
  if (old) {
    try { await old.exit(); } catch { /* instancia ya muerta */ }
  }
}

/* ---------------- GMGN: proxy opcional por llamada ---------------- */

// Las llamadas de Tracker pueden salir por proxy (GMGN_PROXY_URL, o el proxy
// compartido de Ajustes/entorno); las de Pulse van siempre directas.
function gmgnProxyUrl() {
  const own = (process.env.GMGN_PROXY_URL || '').trim();
  return own || getActiveProxyUrl() || '';
}

// Proxy primero; si el túnel mismo falla (status 0 o error de pasarela) se
// reintenta una vez en directo. Un 429/403 de GMGN NO se reintenta: es la
// respuesta real del destino, no un proxy roto.
async function gmgnGet(url, { useProxy = false } = {}) {
  // Caché: evitar consultar GMGM por el mismo URL dentro del TTL
  const cached = gmgnCacheGet(url);
  if (cached) return cached;

  let result;
  const proxy = useProxy ? gmgnProxyUrl() : '';
  if (proxy) {
    try {
      const resp = await gmgnRequest(url, proxy);
      if (resp.status !== 0 && resp.status !== 502 && resp.status !== 503 && resp.status !== 504) {
        result = resp;
      } else {
        console.warn(`[telegram-client] GMGN proxy falló (HTTP ${resp.status}), se reintenta directo`);
      }
    } catch (err) {
      console.warn(`[telegram-client] GMGN proxy error (${err.message?.slice(0, 80)}), se reintenta directo`);
    }
  }

  if (!result) {
    result = await gmgnRequest(url, '');
  }

  // Guardar en caché solo respuestas exitosas (200); un 429 no se cachea para reintentar después
  if (result.status === 200) {
    gmgnCacheSet(url, result);
  }

  return result;
}

async function gmgnRequest(url, proxy) {
  const options = {
    client: 'chrome131',
    headers: {
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://gmgn.ai/',
      'Origin': 'https://gmgn.ai',
    },
  };
  if (proxy) options.proxy = proxy;
  const send = async () => {
    const client = await getGmgnCycleTLS();
    return client(url, options, 'GET');
  };
  try {
    return await send();
  } catch (err) {
    // WS de cycletls caído: reiniciar la instancia y reintentar una vez.
    if (String(err?.message || '').includes('WebSocket server not connected')) {
      console.warn('[telegram-client] CycleTLS WS caído, se reinicia y se reintenta');
      await resetGmgnCycleTLS();
      return send();
    }
    throw err;
  }
}

function loadSession() {
  // Priority: env var > file
  if (process.env.TELEGRAM_SESSION) return process.env.TELEGRAM_SESSION;
  if (existsSync(SESSION_PATH)) {
    try {
      return readFileSync(SESSION_PATH, 'utf8').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function saveSession(sessionStr) {
  try {
    writeFileSync(SESSION_PATH, sessionStr, 'utf8');
    console.log('[telegram-client] Session saved to', SESSION_PATH);
  } catch (err) {
    console.error('[telegram-client] Failed to save session:', err.message);
  }
}

function parseChannels() {
  const raw = process.env.TELEGRAM_CHANNELS || '';
  // Sin variable → SOLO los canales que detectan tokens (TRACKED_CHANNELS).
  // Antes "vacío = todos los canales de la sesión"; ahora los demás canales
  // ni se escuchan (no se guardan mensajes ni menciones de ellos).
  if (!raw.trim()) return [...TRACKED_CHANNELS];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Extract token age in minutes from message text.
 * Looks for patterns like "Age: 42m", "Age: 2h", "Age: 1d", "Age: 30 min", etc.
 * Returns null if no age found.
 */
function extractAgeMinutes(text) {
  if (!text) return null;
  // Strip markdown formatting and join split lines
  let clean = text.replace(/\*{1,2}|_{1,2}|`/g, '');
  clean = clean.replace(/([1-9A-HJ-NP-Za-km-z])\n([1-9A-HJ-NP-Za-km-z])/g, '$1$2');
  // Match "Age:" followed by number + unit
  const ageRegex = /age[:\s]*(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|day|days?)\b/i;
  const match = clean.match(ageRegex);
  if (!match) return null;
  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (unit.startsWith('m')) return value;
  if (unit.startsWith('h')) return value * 60;
  if (unit.startsWith('d')) return value * 1440;
  return null;
}

/**
 * Extract Solana contract addresses from text.
 * Solana addresses are base58 encoded, 32-44 characters.
 * Also detects pump.fun URLs and common CA patterns.
 */
function extractSolanaAddresses(text) {
  if (!text) return [];
  const found = new Set();

  // Strip markdown formatting (*, **, _, __, backticks) to handle wrapped addresses
  let clean = text.replace(/\*{1,2}|_{1,2}|`/g, '');
  // Join lines that might split an address: remove newlines between base58 chars
  clean = clean.replace(/([1-9A-HJ-NP-Za-km-z])\n([1-9A-HJ-NP-Za-km-z])/g, '$1$2');

  // Pattern 1: pump.fun URLs
  const pumpRegex = /pump\.fun\/([1-9A-HJ-NP-Za-km-z]{32,44})/g;
  let m;
  while ((m = pumpRegex.exec(clean)) !== null) {
    found.add(m[1]);
  }

  // Pattern 2: "CA:", "Contract:", "Token:", "Address:" followed by address
  const caRegex = /(?:CA|Contract|Token|Address|ca|contract|token|address)[:\s]+([1-9A-HJ-NP-Za-km-z]{32,44})/g;
  while ((m = caRegex.exec(clean)) !== null) {
    found.add(m[1]);
  }

  // Pattern 3: standalone base58 addresses (32-44 chars) on their own line or surrounded by spaces/newlines
  const standaloneRegex = /(?:^|\s|\n)([1-9A-HJ-NP-Za-km-z]{32,44})(?:\s|\n|$)/g;
  while ((m = standaloneRegex.exec(clean)) !== null) {
    found.add(m[1]);
  }

  // Filter out known non-address strings (common base58 words that are too short or too long)
  const filtered = [...found].filter((addr) => {
    // Must be valid base58 (no 0, O, I, l)
    if (/[0OIl]/.test(addr)) return false;
    // Must be between 32 and 44 chars
    if (addr.length < 32 || addr.length > 44) return false;
    return true;
  });

  return filtered;
}

/**
 * Helper: format error details for GMGN API errors
 */
function formatGmgnError(err, address) {
  const code = err?.code || 'UNKNOWN';
  const message = err?.message || String(err);
  const type = err?.type || 'ERROR';
  return `GMGN fetch failed for ${address.slice(0, 8)} [${code}] ${type}: ${message}`;
}

/**
 * Fetch token info from telemetry.io and save to DB.
 */
async function fetchTokenInfo(address, messageRecord) {
  try {
    const quote = await fetchQuote('solana', address);
    if (!quote) return;

    // Calculate age: prefer telemetry createdAt, fallback to message text parsing
    let ageMinutes = null;
    if (quote.createdAt) {
      const createdMs = new Date(quote.createdAt).getTime();
      if (Number.isFinite(createdMs) && createdMs > 0) {
        ageMinutes = Math.round((Date.now() - createdMs) / 60000);
      }
    }
    if (ageMinutes === null) {
      ageMinutes = extractAgeMinutes(messageRecord.text || '');
    }

    const isTracked = TRACKED_CHANNELS.includes(String(messageRecord.chatId).replace(/^-100/, ''));

    // Only detect tokens from tracked channels; ignore all others entirely
    if (!isTracked) {
      return;
    }

    // Reject tokens older than 2 hours (age > 120 minutes)
    if (ageMinutes !== null && ageMinutes > 120) {
      console.log(`[telegram-client] Rejected ${quote.symbol || address.slice(0, 8)}: age ${ageMinutes}min > 120min (created: ${quote.createdAt || 'from message'})`);
      return;
    }

    // Los contadores FOMO/Axiom/Pump/callouts los refresca el tracker cada 10s;
    // en la detección inicial quedan en 0.
    const fomoTraders = 0;
    const kolTraders = 0;
    const pumpTraders = 0;
    const axiomTraders = 0;
    // Callouts ya no se consultan: los campos quedan en 0 en las detecciones nuevas.
    const calloutFomo = 0;
    const calloutAxiom = 0;
    const calloutTwitter = 0;
    const calloutTwitter10k = 0;

    // No callout-based rejection: all tokens that pass market cap + age filters are saved
    // Callout filters are re-checked every 2s in the endpoint

    const detected = {
      id: `${messageRecord.id}_${address}`,
      messageId: messageRecord.id,
      chatId: messageRecord.chatId,
      chatTitle: messageRecord.chatTitle,
      address,
      symbol: quote.symbol || null,
      name: quote.name || null,
      marketCapUsd: quote.marketCapUsd || null,
      priceUsd: quote.priceUsd || null,
      volume24hUsd: quote.volume24hUsd || null,
      logo: quote.imageUrl || null,
      ageMinutes,
      createdAt: quote.createdAt || null,
      tracked: isTracked,
      axiomCallouts: 0,
      axiomCallers: null,
      fomoTraders,
      kolTraders,
      communityCallouts: 0,
      pumpTraders,
      axiomTraders,
      calloutFomo,
      calloutAxiom,
      calloutTwitter,
      calloutTwitter10k,
      detectedAt: messageRecord.date || Date.now(),
    };

    saveDetectedToken(detected);
    console.log(`[telegram-client] Token detected: ${quote.symbol || address.slice(0, 8)} (MC: ${quote.marketCapUsd}) from ${messageRecord.chatTitle}`);

    // DISABLED: notificaciones de pestaña Telegram desactivadas
    // if (!isTelegramTokenNotified(address)) {
    //   sendDetectedTokenNotification(detected).then(() => {
    //     markTelegramTokenNotified(address);
    //   }).catch((err) => {
    //     console.error('[telegram-client] Failed to send notification:', err.message);
    //   });
    // } else {
    //   console.log(`[telegram-client] Skipping notification for ${quote.symbol || address.slice(0, 8)}: already notified within 24h`);
    // }
  } catch (err) {
    // Telemetry failed: skip this token (no market cap, no name, no useful data)
    console.log(`[telegram-client] Skipped ${address.slice(0, 8)}: telemetry failed (${err.message})`);
    return;
  }
}

/**
 * Send a Telegram notification for a detected token.
 */
async function sendDetectedTokenNotification(t) {
  const symbol = t.symbol || t.address.slice(0, 8);
  const name = t.name || '';
  const mc = t.marketCapUsd ? formatMarketCap(t.marketCapUsd) : '—';
  const price = t.priceUsd ? `$${Number(t.priceUsd).toFixed(6)}` : '—';
  const vol = t.volume24hUsd ? formatMarketCap(t.volume24hUsd) : '—';
  const age = t.ageMinutes != null ? `${t.ageMinutes}m` : '—';
  const fomo = t.fomoTraders || 0;
  const kol = t.kolTraders || 0;
  const pump = t.pumpTraders || 0;
  const axiomT = t.axiomTraders || 0;
  const calloutFomo = t.calloutFomo || 0;
  const calloutAxiom = t.calloutAxiom || 0;
  const calloutTwitter = t.calloutTwitter || 0;

  const filters = [];
  if (fomo > 0) filters.push(`FOMO: ${fomo} buyers`);
  if (kol > 0) filters.push(`KOL: ${kol}`);
  if (pump > 0) filters.push(`Pump: ${pump}`);
  if (axiomT > 0) filters.push(`AxiomT: ${axiomT}`);
  const callouts = [];
  if (calloutFomo > 0) callouts.push(`FOMO:${calloutFomo}`);
  if (calloutAxiom > 0) callouts.push(`Axiom:${calloutAxiom}`);
  if (calloutTwitter > 0) callouts.push(`Twitter:${calloutTwitter}`);
  if (callouts.length > 0) filters.push(`Calls: ${callouts.join(' ')}`);

  const msg = `🔔 <b>Nuevo token detectado en Telegram</b>\n` +
    `Canal: ${t.chatTitle || t.chatId}\n` +
    `Symbol: ${symbol}\n` +
    (name ? `Name: ${name}\n` : '') +
    `Address: <code>${t.address}</code>\n` +
    `MK: ${mc} | Price: ${price} | Vol24h: ${vol} | Age: ${age}\n` +
    (filters.length > 0 ? filters.join(' | ') + '\n' : '') +
    `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
    `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;

  await sendTelegramMessage(msg);
}

export async function startTelegramClient() {
  if (connecting || connected) return { ok: connected, message: connected ? 'Already connected' : 'Connecting...' };

  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = process.env.TELEGRAM_API_HASH;
  const phone = process.env.TELEGRAM_PHONE;

  if (!apiId || !apiHash) {
    lastError = 'TELEGRAM_API_ID and TELEGRAM_API_HASH are required (get from https://my.telegram.org)';
    console.error('[telegram-client]', lastError);
    return { ok: false, message: lastError };
  }

  connecting = true;
  monitoredChannels = parseChannels();

  try {
    const sessionStr = loadSession();
    const session = new StringSession(sessionStr);
    client = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
      useWSS: true,
    });

    await client.connect();

    // If not authorized, need to sign in
    if (!await client.checkAuthorization()) {
      if (!phone) {
        lastError = 'TELEGRAM_PHONE required for first authentication. Set it in .env and restart.';
        console.error('[telegram-client]', lastError);
        console.error('[telegram-client] TIP: Run "node auth-telegram.js" locally to get a session string, then set TELEGRAM_SESSION in your env.');
        connecting = false;
        return { ok: false, message: lastError };
      }

      console.log('[telegram-client] Starting authentication for', phone);
      await client.sendCode({ apiId, apiHash }, phone);
      console.log('[telegram-client] Code sent to', phone);

      // For Railway/non-interactive: check for TELEGRAM_CODE env
      const code = process.env.TELEGRAM_CODE;
      if (code) {
        try {
          await client.signIn({ apiId, apiHash }, phone, code, async () => process.env.TELEGRAM_2FA_PASSWORD || '');
          console.log('[telegram-client] Signed in successfully');
        } catch (err) {
          lastError = `Sign in failed: ${err.message}`;
          console.error('[telegram-client]', lastError);
          connecting = false;
          return { ok: false, message: lastError };
        }
      } else {
        lastError = 'TELEGRAM_CODE required. Check your Telegram messages and set TELEGRAM_CODE env var, then restart.';
        console.error('[telegram-client]', lastError);
        console.error('[telegram-client] TIP: Or run "node auth-telegram.js" locally to get a session string, then set TELEGRAM_SESSION in your env (recommended for Railway).');
        connecting = false;
        return { ok: false, message: lastError };
      }
    }

    // Save session
    const newSession = client.session.save();
    saveSession(newSession);

    // Register message handler
    client.addEventHandler(async (event) => {
      try {
        const msg = event.message;
        if (!msg) return;

        const chat = await msg.getChat();
        const chatId = chat?.id?.toString() || 'unknown';
        const chatTitle = chat?.title || chat?.firstName || chat?.username || 'Unknown';

        // Filter monitored channels if configured
        if (monitoredChannels.length > 0) {
          const chatUsername = (chat?.username || '').toLowerCase();
          const chatIdStr = chatId;
          // Normalize channel ID: strip -100 prefix for comparison
          const normalizedId = chatIdStr.replace(/^-100/, '');
          const isMonitored = monitoredChannels.some((ch) => {
            const chNorm = ch.toLowerCase().replace(/^@/, '').replace(/^-100/, '');
            return (
              chNorm === chatUsername ||
              chNorm === chatIdStr ||
              chNorm === normalizedId ||
              ch === chatTitle
            );
          });
          if (!isMonitored) return;
        }

        const sender = await msg.getSender();
        const senderName = sender?.firstName || sender?.title || sender?.username || 'Unknown';
        const senderId = sender?.id?.toString() || '';

        const hasMedia = !!msg.media;
        let mediaType = null;
        if (hasMedia) {
          if (msg.photo) mediaType = 'photo';
          else if (msg.video) mediaType = 'video';
          else if (msg.document) mediaType = 'document';
          else if (msg.sticker) mediaType = 'sticker';
          else mediaType = 'other';
        }

        const text = msg.text || msg.message || '';
        const record = {
          id: `${chatId}_${msg.id}`,
          chatId,
          chatTitle,
          senderId,
          senderName,
          text,
          date: msg.date ? msg.date * 1000 : Date.now(),
          hasMedia,
          mediaType,
          raw: {
            messageId: msg.id,
            chatId,
            senderId,
            date: msg.date,
          },
        };

        // No se persiste el mensaje en SQLite (la tabla telegram_messages no
        // la leía nadie): solo queda el log.
        messageCount++;
        console.log(`[telegram-client] Message from "${chatTitle}" (${chatId})`);

        // Detect token addresses (Solana contract addresses) in the message
        const addresses = extractSolanaAddresses(text);
        if (addresses.length > 0) {
          console.log(`[telegram-client] Detected ${addresses.length} address(es) in message`);
          const fromTrackedChannel = TRACKED_CHANNELS.includes(String(chatId).replace(/^-100/, ''));
          for (const address of addresses) {
            // Solo los canales que detectan tokens: los demás ni se escuchan
            // (y si se agregan por TELEGRAM_CHANNELS, no se registra su mención).
            if (fromTrackedChannel) {
              // Fetch token info from telemetry (async, don't block)
              fetchTokenInfo(address, record).catch((err) => {
                console.error('[telegram-client] Failed to fetch token info for', address, err.message);
              });
            }
          }
        }
      } catch (err) {
        console.error('[telegram-client] Error processing message:', err.message);
      }
    }, new NewMessage({}));

    connected = true;
    connecting = false;
    lastError = null;
    console.log('[telegram-client] Connected and listening for messages');
    console.log('[telegram-client] Monitored channels:', monitoredChannels.length ? monitoredChannels.join(', ') : 'ALL');
    return { ok: true, message: 'Connected and listening' };
  } catch (err) {
    lastError = err.message;
    connecting = false;
    console.error('[telegram-client] Connection failed:', err.message);
    return { ok: false, message: lastError };
  }
}

export function stopTelegramClient() {
  if (client) {
    try {
      client.disconnect();
    } catch {}
    client = null;
  }
  connected = false;
  connecting = false;
  console.log('[telegram-client] Disconnected');
}

export function getTelegramClientStatus() {
  return {
    connected,
    connecting,
    lastError,
    messageCount,
    monitoredChannels,
    hasSession: !!loadSession(),
    hasCredentials: Boolean(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH),
  };
}

export { client as telegramClient };
// Instancia CycleTLS compartida (Cloudflare): la reutiliza el poller de Photon
// en vez de levantar un segundo proceso cycletls.
export { getGmgnCycleTLS, resetGmgnCycleTLS };
