/**
 * Paper Terminal — self-hosted server.
 * Exposes the HTTP API consumed by the Chrome extension (and, in the future, an Expo app).
 * Runs on $PORT (default 3001). Data lives in server/data/paper.db (SQLite via sql.js).
 */
import express from 'express';
import cors from 'cors';

import './env.js';
import { signSession, getSessionUser, deleteSession, createSession, verifyAccessCode, ensurePersonalUser } from './auth.js';
import { initDb, get, getGraduatedTokens, saveGraduatedTokens, removeStaleGraduatedTokens, getNotifiedGraduatedAddresses, markGraduatedTokensNotified, clearOldNotifiedGraduatedTokens, deleteNotifiedGraduatedTokens, flushDb, getTelegramMessages, getTelegramChats, getTelegramMessageCount, getDetectedTokens, getDetectedTokenCount, clearDetectedTokens, deleteDetectedTokensBelowMc, deleteDetectedTokenByAddress, updateDetectedTokenHighestMc, updateDetectedTokenCallouts, isTrackerTokenNotified, markTrackerTokenNotified, getTrackedTokens, markTokenFiltered, deleteTrackedTokensBelowMc } from './db.js';
import {
  getOrCreateAccount, startAccount, resetAccount, placeTrade, closePosition,
  getPortfolio, getTrades, getClosedTrades, exportUserData, updateProfile,
  recordConsent, deleteAccountAndData,
} from './trading.js';
import { fetchQuote, fetchTokenLogo, fetchQuotesBatch, telemetryAuthStatus, invalidateAccessToken } from './market-data.js';
import { setDirectAccessToken, hasCredentials } from './services/telemetry-auth.js';
import { fetchMobulaTokens, normalizeMobulaToken, getLogoUrl, getLogoDataUrl } from './mobula-http.js';
import { setProxyUrl, proxyStatus } from './http-client.js';
import { startTelegramClient, stopTelegramClient, getTelegramClientStatus, fetchCallouts } from './services/telegram-client.js';
import { sendTelegramMessage, graduateMessage, formatMarketCap } from './telegram.js';
import {
  startPhotonGradsPoller, closePhotonGrads,
  getPhotonGradsPayload, getPhotonGradsConfig, setPhotonGradsConfig,
  getPhotonGradsStatus, testPhotonGradsProxy, FIELD_LABELS,
} from './photon-grads.js';

const PORT = Number(process.env.PORT ?? 3001);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[server] FATAL: JWT_SECRET is required. Set it in .env');
  process.exit(1);
}

const FEE_RATE = Number(process.env.FEE_RATE ?? 0.001);
const SLIPPAGE_RATE = Number(process.env.SLIPPAGE_RATE ?? 0.20);
const MIN_TRADE_USD = Number(process.env.MIN_TRADE_USD ?? 5);
const MAX_TRADE_USD = Number(process.env.MAX_TRADE_USD ?? 100000);
const STARTING_BALANCE_PRESETS = (process.env.STARTING_BALANCE_PRESETS ?? '1000,5000,10000,25000,50000,100000')
  .split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
const MIN_STARTING_BALANCE = Number(process.env.MIN_STARTING_BALANCE ?? 1);
const MAX_STARTING_BALANCE = Number(process.env.MAX_STARTING_BALANCE ?? 1000000);
const MINIMUM_AGE = Number(process.env.MINIMUM_AGE ?? 18);
// Cuánto tiempo se recuerda que un token ya fue notificado (evita duplicados del feed inestable).
// Pasado ese tiempo, si el token reaparece en el feed se vuelve a notificar.
// Default: 168 h (7 días).
const TELEGRAM_NOTIFY_TTL_HOURS = (() => {
  const n = Number(process.env.TELEGRAM_NOTIFY_TTL_HOURS ?? 168);
  if (!Number.isFinite(n) || n <= 0) return 168;
  return n;
})();

const app = express();
app.use(cors());
app.use(express.json());

/* ---------------- auth helpers ---------------- */

function extractToken(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1] : null;
}

function optionalSession(req, res, next) {
  const token = extractToken(req);
  if (token) {
    try {
      req.user = getSessionUser(token).user;
    } catch {
      // stale/invalid session: ignore for optional endpoints
    }
  }
  next();
}

function requireSession(req, res, next) {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ error: { code: 'NOT_SIGNED_IN', message: 'Sign in to continue.' } });
  try {
    req.user = getSessionUser(token).user;
    next();
  } catch {
    res.status(401).json({ error: { code: 'SESSION_INVALID', message: 'Session invalid or expired. Sign in again.' } });
  }
}

/** Position for the current asset (used by asset-state). */
function getPosition(userId, chainId, address) {
  const row = get(
    'SELECT p.* FROM positions p JOIN accounts a ON a.id = p.account_id ' +
    'WHERE a.user_id = ? AND p.chain_id = ? AND p.address = ?',
    [userId, chainId, address]
  );
  if (!row) return null;
  return {
    assetId: row.cycle_id,
    chainId: row.chain_id,
    address: row.address,
    symbol: row.symbol,
    quantity: row.quantity,
    averageEntryPrice: row.average_entry_price,
    costBasis: row.cost_basis,
    entryMarketCapUsd: row.entry_market_cap_usd,
    openedAt: row.opened_at,
    cycleId: row.cycle_id,
  };
}

/* ---------------- public endpoints ---------------- */

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'paper-terminal-server', time: new Date().toISOString() });
});

app.get('/api/tokens', async (_req, res, next) => {
  try {
    // Servir la lista ya filtrada y guardada en el servidor.
    let tokens = getGraduatedTokens();
    let count = tokens.length;

    if (count === 0) {
      // Si aún no hay nada guardado, consultar Mobula, filtrar y guardar
      // para que las próximas consultas sirvan desde la DB.
      console.log('[api/tokens] no graduated tokens in DB, fetching from Mobula');
      const mobulaTokens = await fetchMobulaTokens();
      const normalized = mobulaTokens.map((t) => normalizeMobulaToken(t));
      const enriched = normalized.map((t) => ({ ...t, logo: getLogoUrl(t.address) || t.logo }));
      enriched.sort((a, b) => {
        const da = new Date(a.createdAt || 0).getTime();
        const db = new Date(b.createdAt || 0).getTime();
        return db - da;
      });
      // Eliminar tokens que ya no están en el feed de Mobula
      removeStaleGraduatedTokens(enriched.map((t) => t.address));

      saveGraduatedTokens(enriched);
      tokens = enriched;
      count = tokens.length;
      console.log('[api/tokens] saved', count, 'tokens to DB');
    }

    res.json({ tokens, count, source: count > 0 ? 'db' : 'mobula' });
  } catch (err) {
    console.error('[api/tokens] error:', err.code, err.message);
    next(err);
  }
});

app.post('/api/tokens/refresh', async (_req, res, next) => {
  try {
    console.log('[api/tokens/refresh] fetching tokens from Mobula');
    const mobulaTokens = await fetchMobulaTokens();
    const normalized = mobulaTokens.map((t) => normalizeMobulaToken(t));
    normalized.sort((a, b) => {
      const da = new Date(a.createdAt || 0).getTime();
      const db = new Date(b.createdAt || 0).getTime();
      return db - da;
    });
    saveGraduatedTokens(normalized);
    res.json({ ok: true, count: normalized.length, tokens: normalized });
  } catch (err) {
    console.error('[api/tokens/refresh] error:', err.code, err.message);
    next(err);
  }
});

app.get('/api/config', (_req, res) => {
  const auth = telemetryAuthStatus();
  res.json({
    feeRate: FEE_RATE,
    slippageRate: SLIPPAGE_RATE,
    minTradeUsd: MIN_TRADE_USD,
    maxTradeUsd: MAX_TRADE_USD,
    startingBalancePresets: STARTING_BALANCE_PRESETS,
    minStartingBalance: MIN_STARTING_BALANCE,
    maxStartingBalance: MAX_STARTING_BALANCE,
    minimumAge: MINIMUM_AGE,
    marketDataProvider: auth.hasRefreshToken ? 'telemetry' : 'none',
    proxy: proxyStatus(),
    telemetryAuth: {
      hasRefreshToken: auth.hasRefreshToken,
      hasCachedToken: auth.hasCachedToken,
      tokenExpiresInSeconds: auth.tokenExpiresInSeconds,
    },
  });
});

app.get('/api/quote', async (req, res, next) => {
  try {
    const { chain, address } = req.query;
    if (!chain || !address) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'chain and address are required.' } });
    const quote = await fetchQuote(chain, address);
    res.json({ quote });
  } catch (err) {
    next(err);
  }
});

app.get('/api/token-logo', async (req, res, next) => {
  try {
    const { chain, address } = req.query;
    if (!chain || !address) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'chain and address are required.' } });
    // Primero buscar en graduated_tokens (logo URL de Mobula)
    const row = get('SELECT logo FROM graduated_tokens WHERE address = ?', [address]);
    if (row?.logo) return res.json({ dataUrl: row.logo });
    // Buscar en telegram_detected_tokens (logo URL de telemetry)
    const tgRow = get('SELECT logo FROM telegram_detected_tokens WHERE address = ? ORDER BY detected_at DESC LIMIT 1', [address]);
    if (tgRow?.logo && tgRow.logo.startsWith('data:')) return res.json({ dataUrl: tgRow.logo });
    if (tgRow?.logo) {
      // Es una URL regular, intentar convertir a data URL
      try {
        const r = await fetch(tgRow.logo);
        if (r.ok) {
          const buffer = Buffer.from(await r.arrayBuffer());
          const contentType = r.headers.get('content-type') || 'image/png';
          const dataUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
          return res.json({ dataUrl });
        }
      } catch {}
    }
    // Si no está en ninguna DB, intentar obtenerlo de Mobula y convertir a data: URL
    const dataUrl = await getLogoDataUrl(address);
    res.json({ dataUrl: dataUrl || null });
  } catch (err) {
    next(err);
  }
});

/* ---------------- outbound proxy (Mobula/FOMO calls) ---------------- */

app.post('/api/proxy', requireSession, async (req, res, next) => {
  try {
    const { proxyUrl } = req.body;
    const status = setProxyUrl(proxyUrl ?? '');
    res.json({ ok: true, proxy: status });
  } catch (err) {
    next(err);
  }
});

/* ---------------- Photon Graduados (memescope col3) ---------------- */

app.get('/api/photon-grads', async (_req, res) => {
  res.json(getPhotonGradsPayload());
});

app.get('/api/photon-grads/config', async (_req, res) => {
  res.json({
    config: getPhotonGradsConfig(),
    status: getPhotonGradsStatus(),
    fieldLabels: FIELD_LABELS,
  });
});

app.put('/api/photon-grads/config', requireSession, async (req, res, next) => {
  try {
    const config = setPhotonGradsConfig(req.body ?? {});
    res.json({ ok: true, config, status: getPhotonGradsStatus() });
  } catch (err) {
    next(err);
  }
});

app.post('/api/photon-grads/proxy-test', requireSession, async (req, res) => {
  res.json(await testPhotonGradsProxy(req.body ?? {}));
});

/* ---------------- Telegram client (capture messages from channels) ---------------- */

app.get('/api/telegram/status', (_req, res) => {
  res.json(getTelegramClientStatus());
});

app.get('/api/telegram/messages', (req, res) => {
  const limit = Number(req.query.limit) || 50;
  const offset = Number(req.query.offset) || 0;
  const chatId = req.query.chatId || null;
  const since = req.query.since ? Number(req.query.since) : null;
  res.json({
    messages: getTelegramMessages({ chatId, limit, offset, since }),
    count: getTelegramMessageCount(),
    chats: getTelegramChats(),
  });
});

app.get('/api/telegram/chats', (_req, res) => {
  res.json({ chats: getTelegramChats() });
});

app.get('/api/telegram/detected-tokens', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit) || 50;
    const offset = Number(req.query.offset) || 0;
    const chatId = req.query.chatId || null;
    const since = req.query.since ? Number(req.query.since) : null;
    const detected = getDetectedTokens({ chatId, limit, offset, since });

    // Fetch live quotes for all detected tokens in a single batch (telemetry.io)
    const addresses = [...new Set(detected.map((t) => t.address).filter(Boolean))];
    let quoteMap = {};
    if (addresses.length > 0) {
      try {
        quoteMap = await fetchQuotesBatch(addresses);
      } catch (err) {
        console.error('[api/telegram/detected-tokens] quote fetch failed:', err.message);
      }
    }

    // Attach live quote data to each detected token
    const tokens = detected.map((t) => {
      const q = quoteMap[t.address];
      const liveMc = q?.marketCapUsd ?? t.marketCapUsd ?? null;
      const entryMc = t.entryMarketCapUsd ?? t.marketCapUsd ?? null;
      // Update highest market cap (high water mark)
      let highestMc = t.highestMarketCapUsd ?? entryMc;
      if (liveMc && liveMc > (highestMc || 0)) {
        highestMc = liveMc;
        // Persist the new highest market cap to DB
        updateDetectedTokenHighestMc(t.address, highestMc);
      }
      // Calculate current age in minutes from telemetry createdAt (or stored created_at)
      const createdAt = q?.createdAt || t.createdAt || null;
      let ageMinutes = t.ageMinutes ?? null;
      if (createdAt) {
        const createdMs = new Date(createdAt).getTime();
        if (Number.isFinite(createdMs) && createdMs > 0) {
          ageMinutes = Math.round((Date.now() - createdMs) / 60000);
        }
      }
      // Calculate MC change percentage (entry vs highest)
      let mcChangePct = null;
      if (entryMc && highestMc && entryMc > 0) {
        mcChangePct = ((highestMc - entryMc) / entryMc) * 100;
      }
      return {
        ...t,
        priceUsd: q?.priceUsd ?? t.priceUsd ?? null,
        marketCapUsd: liveMc,
        volume24hUsd: q?.volume24hUsd ?? t.volume24hUsd ?? null,
        entryMarketCapUsd: entryMc,
        highestMarketCapUsd: highestMc,
        mcChangePct,
        symbol: q?.symbol ?? t.symbol ?? null,
        name: q?.name ?? t.name ?? null,
        createdAt: createdAt || t.createdAt,
        ageMinutes,
        stale: !q,
      };
    });

    // Delete tokens that dropped below threshold (tracked: $5k, non-tracked: $10k)
    const belowThreshold = tokens.filter((t) => {
      const threshold = t.tracked ? 5000 : 10000;
      return t.marketCapUsd != null && t.marketCapUsd < threshold;
    });
    for (const t of belowThreshold) {
      const threshold = t.tracked ? 5000 : 10000;
      deleteDetectedTokenByAddress(t.address);
      console.log(`[api/telegram/detected-tokens] Deleted ${t.symbol || t.address.slice(0, 8)}: market cap $${t.marketCapUsd} < $${threshold}`);
    }

    // Delete tokens older than 2 hours (age > 120 minutes)
    const tooOld = tokens.filter((t) => t.ageMinutes != null && t.ageMinutes > 120);
    for (const t of tooOld) {
      deleteDetectedTokenByAddress(t.address);
      console.log(`[api/telegram/detected-tokens] Deleted ${t.symbol || t.address.slice(0, 8)}: age ${t.ageMinutes}min > 120min`);
    }

    // For tokens that don't meet callout criteria, re-fetch callouts to check if they now qualify
    const needsRecheck = tokens.filter((t) => (t.calloutFomo || 0) < 8 && (t.calloutAxiom || 0) < 5);
    if (needsRecheck.length > 0) {
      const recheckResults = await Promise.allSettled(
        needsRecheck.map(async (t) => {
          const counts = await fetchCallouts(t.address);
          if (counts) {
            updateDetectedTokenCallouts(t.address, counts);
            t.calloutFomo = counts.fomo || 0;
            t.calloutAxiom = counts.axiom || 0;
            t.calloutTwitter = counts.twitter || 0;
            t.calloutTwitter10k = counts.twitter10k || 0;
          }
          return t;
        })
      );
      for (const result of recheckResults) {
        if (result.status === 'fulfilled') {
          const updated = result.value;
          const idx = tokens.findIndex((t) => t.address === updated.address);
          if (idx !== -1) tokens[idx] = updated;
        }
      }
    }

    // Filter out deleted tokens from response
    const filtered = tokens.filter((t) => {
      const threshold = t.tracked ? 5000 : 10000;
      return !(t.marketCapUsd != null && t.marketCapUsd < threshold) && !(t.ageMinutes != null && t.ageMinutes > 120) && ((t.calloutFomo || 0) >= 8 || (t.calloutAxiom || 0) >= 5);
    });

    res.json({
      tokens: filtered,
      count: getDetectedTokenCount(),
    });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/telegram/detected-tokens', requireSession, (_req, res) => {
  const deleted = clearDetectedTokens();
  res.json({ ok: true, deleted });
});

/* ---------------- Tracker (monitored channels) ---------------- */
const TRACKED_CHANNELS = ['2270552242', '2589360530'];

app.get('/api/tracker/all', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit) || 50;
    const offset = Number(req.query.offset) || 0;
    const detected = getTrackedTokens(false); // non-filtered tracked tokens

    // Fetch live quotes for all tracked tokens
    const addresses = [...new Set(detected.map((t) => t.address).filter(Boolean))];
    let quoteMap = {};
    if (addresses.length > 0) {
      try {
        quoteMap = await fetchQuotesBatch(addresses);
      } catch (err) {
        console.error('[api/tracker/all] quote fetch failed:', err.message);
      }
    }

    const tokens = detected.map((t) => {
      const q = quoteMap[t.address];
      const liveMc = q?.marketCapUsd ?? t.marketCapUsd ?? null;
      // Delete if MC < $5,000
      if (liveMc != null && liveMc < 5000) {
        deleteDetectedTokenByAddress(t.address);
        console.log(`[api/tracker/all] Deleted ${t.symbol || t.address.slice(0, 8)}: MC $${liveMc} < $5,000`);
        return null;
      }
      const createdAt = q?.createdAt || t.createdAt || null;
      let ageMinutes = t.ageMinutes ?? null;
      if (createdAt) {
        const createdMs = new Date(createdAt).getTime();
        if (Number.isFinite(createdMs) && createdMs > 0) {
          ageMinutes = Math.round((Date.now() - createdMs) / 60000);
        }
      }
      // Delete if age > 180 min (3 hours)
      if (ageMinutes != null && ageMinutes > 180) {
        deleteDetectedTokenByAddress(t.address);
        console.log(`[api/tracker/all] Deleted ${t.symbol || t.address.slice(0, 8)}: age ${ageMinutes}min > 180min`);
        return null;
      }
      const entryMc = t.entryMarketCapUsd ?? t.marketCapUsd ?? null;
      let highestMc = t.highestMarketCapUsd ?? entryMc;
      if (liveMc && liveMc > (highestMc || 0)) {
        highestMc = liveMc;
        updateDetectedTokenHighestMc(t.address, highestMc);
      }
      let mcChangePct = null;
      if (entryMc && highestMc && entryMc > 0) {
        mcChangePct = ((highestMc - entryMc) / entryMc) * 100;
      }
      return {
        ...t,
        priceUsd: q?.priceUsd ?? t.priceUsd ?? null,
        marketCapUsd: liveMc,
        entryMarketCapUsd: entryMc,
        highestMarketCapUsd: highestMc,
        mcChangePct,
        symbol: q?.symbol ?? t.symbol ?? null,
        name: q?.name ?? t.name ?? null,
        logo: q?.imageUrl ?? t.logo ?? null,
        volume24hUsd: q?.volume24hUsd ?? t.volume24hUsd ?? null,
        createdAt: createdAt || t.createdAt,
        ageMinutes,
        stale: !q,
      };
    }).filter(Boolean);

    /* DISABLED_TEMP: remove tracker notification from telegram endpoint
    for (const t of tokens) {
      if (!isTrackerTokenNotified(t.address)) {
        const msg = `🔔 <b>Token filtrado en Tracker</b>\n` +
          `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
          (t.name ? `Name: ${t.name}\n` : '') +
          `Address: <code>${t.address}</code>\n` +
          `MK: ${formatMarketCap(t.marketCapUsd)} | Age: ${t.ageMinutes != null ? t.ageMinutes + 'm' : '—'}\n` +
          `FOMO: ${t.calloutFomo || 0} | Axiom: ${t.calloutAxiom || 0} | KOL: ${t.kolTraders || 0} | Pump: ${t.pumpTraders || 0}\n` +
          (t.fomoHolders != null ? `Holders: ${t.fomoHolders}\n` : '') +
          `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
          `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a> | ` +
          `<a href="paper-terminal://trade/solana:${t.address}">App</a>`;
        sendTelegramMessage(msg).then((ok) => {
          if (ok) markTrackerTokenNotified(t.address);
        }).catch(() => {});
      }
    }
    */

    res.json({ tokens, count: tokens.length });
  } catch (err) {
    next(err);
  }
});

app.get('/api/tracker/filtered', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit) || 50;
    const offset = Number(req.query.offset) || 0;
    const detected = getTrackedTokens(true); // already filtered tracked tokens

    const addresses = [...new Set(detected.map((t) => t.address).filter(Boolean))];
    let quoteMap = {};
    if (addresses.length > 0) {
      try {
        quoteMap = await fetchQuotesBatch(addresses);
      } catch (err) {
        console.error('[api/tracker/filtered] quote fetch failed:', err.message);
      }
    }

    const tokens = detected.map((t) => {
      const q = quoteMap[t.address];
      const liveMc = q?.marketCapUsd ?? t.marketCapUsd ?? null;
      // Delete if MC < $5,000
      if (liveMc != null && liveMc < 5000) {
        deleteDetectedTokenByAddress(t.address);
        console.log(`[api/tracker/filtered] Deleted ${t.symbol || t.address.slice(0, 8)}: MC $${liveMc} < $5,000`);
        return null;
      }
      const entryMc = t.entryMarketCapUsd ?? t.marketCapUsd ?? null;
      let highestMc = t.highestMarketCapUsd ?? entryMc;
      if (liveMc && liveMc > (highestMc || 0)) {
        highestMc = liveMc;
        updateDetectedTokenHighestMc(t.address, highestMc);
      }
      const createdAt = q?.createdAt || t.createdAt || null;
      let ageMinutes = t.ageMinutes ?? null;
      if (createdAt) {
        const createdMs = new Date(createdAt).getTime();
        if (Number.isFinite(createdMs) && createdMs > 0) {
          ageMinutes = Math.round((Date.now() - createdMs) / 60000);
        }
      }
      // Filter: age <= 300 min (5h) AND (calloutFomo >= 8 OR calloutAxiom >= 5)
      if (ageMinutes != null && ageMinutes > 300) return null;
      if ((t.calloutFomo || 0) < 8 && (t.calloutAxiom || 0) < 5) return null;

      let mcChangePct = null;
      if (entryMc && highestMc && entryMc > 0) {
        mcChangePct = ((highestMc - entryMc) / entryMc) * 100;
      }
      return {
        ...t,
        priceUsd: q?.priceUsd ?? t.priceUsd ?? null,
        marketCapUsd: liveMc,
        entryMarketCapUsd: entryMc,
        highestMarketCapUsd: highestMc,
        mcChangePct,
        symbol: q?.symbol ?? t.symbol ?? null,
        name: q?.name ?? t.name ?? null,
        logo: q?.imageUrl ?? t.logo ?? null,
        volume24hUsd: q?.volume24hUsd ?? t.volume24hUsd ?? null,
        createdAt: createdAt || t.createdAt,
        ageMinutes,
        stale: !q,
      };
    }).filter(Boolean);

    // Send Telegram notification for newly filtered tokens in tracker
    for (const t of tokens) {
      if (!isTrackerTokenNotified(t.address)) {
        const msg = `🔔 <b>Token filtrado en Tracker</b>\n` +
          `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
          (t.name ? `Name: ${t.name}\n` : '') +
          `Address: <code>${t.address}</code>\n` +
          `MK: ${formatMarketCap(t.marketCapUsd)} | Age: ${t.ageMinutes != null ? t.ageMinutes + 'm' : '—'}\n` +
          `FOMO: ${t.calloutFomo || 0} | Axiom: ${t.calloutAxiom || 0} | KOL: ${t.kolTraders || 0} | Pump: ${t.pumpTraders || 0}\n` +
          (t.fomoHolders != null ? `Holders: ${t.fomoHolders}\n` : '') +
          `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
          `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a> | ` +
          `<a href="paper-terminal://trade/solana:${t.address}">App</a>`;
        sendTelegramMessage(msg).then((ok) => {
          if (ok) markTrackerTokenNotified(t.address);
        }).catch(() => {});
      }
    }

    res.json({ tokens, count: tokens.length });
  } catch (err) {
    next(err);
  }
});

app.post('/api/telegram/start', requireSession, async (_req, res, next) => {
  try {
    const result = await startTelegramClient();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/telegram/stop', requireSession, async (_req, res) => {
  stopTelegramClient();
  res.json({ ok: true, message: 'Disconnected' });
});

/* ---------------- telemetry.io auth (refresh token) ---------------- */

app.get('/api/market/telemetry/status', (_req, res) => {
  res.json(telemetryAuthStatus());
});

app.post('/api/market/telemetry/token', async (req, res, next) => {
  try {
    const { token } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'token is required.' } });
    }
    setDirectAccessToken(token);
    res.json({ ok: true, message: 'Access token set.' });
  } catch (err) {
    next(err);
  }
});

/* ---------------- session-required endpoints ---------------- */

app.get('/api/me', requireSession, async (req, res) => {
  const acct = getOrCreateAccount(req.user.id);
  res.json({
    account: acct ? { id: acct.id, cashBalance: acct.cashBalance, startingBalance: acct.startingBalance, needsSetup: acct.needsSetup } : null,
    needsSetup: !acct || acct.needsSetup,
    needsConsent: false,
  });
});

app.get('/api/asset-state', optionalSession, async (req, res, next) => {
  try {
    const { chain, address } = req.query;
    if (!chain || !address) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'chain and address are required.' } });

    const quote = await fetchQuote(chain, address);
    let account = null;
    let position = null;
    let needsSetup = false;

    if (req.user) {
      const acct = getOrCreateAccount(req.user.id);
      if (!acct || acct.needsSetup) {
        needsSetup = true;
      } else {
        account = { id: acct.id, cashBalance: acct.cashBalance, startingBalance: acct.startingBalance };
        position = getPosition(req.user.id, chain, address);
        if (position) {
          // Augment position with live price and P&L so the extension can render them.
          position.currentPrice = quote.priceUsd;
          position.marketCapUsd = quote.marketCapUsd;
          position.symbol = quote.symbol || position.symbol;
          position.unrealizedPnl = (quote.priceUsd - position.averageEntryPrice) * position.quantity;
          position.unrealizedPnlPct = position.averageEntryPrice > 0
            ? ((quote.priceUsd - position.averageEntryPrice) / position.averageEntryPrice) * 100
            : 0;
          position.marketValue = position.quantity * quote.priceUsd;
        }
      }
    }

    res.json({ quote, account, position, needsSetup });
  } catch (err) {
    next(err);
  }
});

app.get('/api/portfolio', requireSession, async (req, res, next) => {
  try {
    const tzOffset = Number(req.query.tzOffset ?? new Date().getTimezoneOffset());
    const data = await getPortfolio(req.user.id, tzOffset);
    res.json({
      account: data.account,
      performance: data.performance,
      positions: data.positions,
      tradingStyle: data.tradingStyle,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/trades', requireSession, (req, res, next) => {
  try {
    const data = getTrades(req.user.id, {
      side: req.query.side,
      asset: req.query.asset,
      from: req.query.from,
      to: req.query.to,
      scope: req.query.scope,
      limit: req.query.limit,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.get('/api/closed-trades', requireSession, (req, res, next) => {
  try {
    res.json(getClosedTrades(req.user.id));
  } catch (err) {
    next(err);
  }
});

app.post('/api/trades', requireSession, async (req, res, next) => {
  try {
    const { chain, address, side, amountUsd, percent, clientRequestId } = req.body;
    if (!chain || !address || !side) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'chain, address and side are required.' } });

    const quote = await fetchQuote(chain, address);
    const symbol = req.body.symbol || quote.symbol || address.slice(0, 6).toUpperCase();

    const { trade, account, position } = placeTrade(req.user.id, {
      chainId: chain, address, symbol, side, amountUsd, percent, clientRequestId, quote,
    });

    res.json({ trade, account, position });
  } catch (err) {
    next(err);
  }
});

app.post('/api/positions/close', requireSession, async (req, res, next) => {
  try {
    const { chain, address, clientRequestId } = req.body;
    if (!chain || !address) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'chain and address are required.' } });

    const quote = await fetchQuote(chain, address);
    const { trade, account, position } = closePosition(req.user.id, {
      chainId: chain, address, clientRequestId, quote,
    });

    res.json({ trade, account, position });
  } catch (err) {
    next(err);
  }
});

app.post('/api/account/start', requireSession, async (req, res, next) => {
  try {
    const { startingBalance } = req.body;
    if (!(startingBalance > 0)) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'startingBalance is required.' } });
    try {
      const account = startAccount(req.user.id, Number(startingBalance));
      res.json({ account });
    } catch (e) {
      if (e.code === 'ACCOUNT_ALREADY_STARTED') {
        const acct = getOrCreateAccount(req.user.id);
        res.json({ account: { id: acct.id, cashBalance: acct.cashBalance, startingBalance: acct.startingBalance, needsSetup: acct.needsSetup } });
      } else {
        throw e;
      }
    }
  } catch (err) {
    next(err);
  }
});

app.post('/api/account/reset', requireSession, async (req, res, next) => {
  try {
    const { startingBalance } = req.body;
    if (!(startingBalance > 0)) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'startingBalance is required.' } });
    const account = resetAccount(req.user.id, Number(startingBalance));
    res.json({ account });
  } catch (err) {
    next(err);
  }
});

app.post('/api/account/delete', requireSession, async (req, res, next) => {
  try {
    await deleteAccountAndData(req.user.id);
    const token = extractToken(req);
    if (token) deleteSession(token);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/profile', requireSession, async (req, res, next) => {
  try {
    const { displayName, photoUrl } = req.body;
    const result = await updateProfile(req.user.id, { displayName, photoUrl });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/consent', requireSession, async (_req, res) => {
  res.json(recordConsent('placeholder'));
});

/* ---------------- auth (personal access code) ---------------- */

app.post('/api/auth/code', async (req, res, next) => {
  try {
    const { code } = req.body;
    const user = verifyAccessCode(code);
    ensurePersonalUser();
    const { token } = createSession(user.id);
    res.json({ sessionToken: token, user: { id: user.id, email: user.email, displayName: user.name, photoUrl: user.photoUrl } });
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/logout', requireSession, async (req, res) => {
  const token = extractToken(req);
  if (token) deleteSession(token);
  res.json({ ok: true });
});

app.post('/api/telegram/test', requireSession, async (_req, res, next) => {
  try {
    const tokens = getGraduatedTokens();
    if (tokens.length === 0) {
      await sendTelegramMessage('🔔 Mensaje de prueba desde Paper Terminal (servidor local). No hay tokens en la lista de graduados.');
    } else {
      const t = tokens[0];
      const msg = `🔔 <b>Mensaje de prueba — Primer token en Graduados</b>\n` +
        `Symbol: ${t.symbol}\n` +
        `Name: ${t.name}\n` +
        `Address: <code>${t.address}</code>\n` +
        `Security Score: ${t.securityScore ?? '—'} | Holders: ${t.holders ?? '—'} | MK: ${formatMarketCap(t.marketCap)}\n` +
        `<a href="https://fomo.family/tokens/${t.chainId}/${t.address}">FOMO</a> | ` +
        `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a> | ` +
        `<a href="https://photon-sol.tinyastro.io/en/lp/${t.address}">PHOTON</a> | ` +
        `<a href="paper-terminal://trade/${t.chainId}:${t.address}">App</a>`;
      await sendTelegramMessage(msg);
    }
    res.json({ ok: true, message: 'Mensaje enviado a Telegram' });
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/logout', requireSession, async (req, res) => {
  const token = extractToken(req);
  if (token) deleteSession(token);
  res.json({ ok: true });
});

/* ---------------- export (raw file) ---------------- */

app.get('/api/export', requireSession, async (req, res, next) => {
  try {
    const format = req.query.format === 'csv' ? 'csv' : 'json';
    const file = exportUserData(req.user.id, format);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.text);
  } catch (err) {
    next(err);
  }
});

/* ---------------- error handler ---------------- */

function errorToStatus(code) {
  switch (code) {
    case 'NOT_SIGNED_IN':
    case 'SESSION_INVALID':
    case 'INVALID_SESSION':
    case 'SESSION_REVOKED':
      return 401;
    case 'ACCOUNT_NOT_FOUND':
    case 'ACCOUNT_SETUP_REQUIRED':
    case 'ASSET_NOT_FOUND':
    case 'NO_POSITION':
    case 'INSUFFICIENT_POSITION':
      return 404;
    case 'INSUFFICIENT_BALANCE':
      return 403;
    case 'BAD_REQUEST':
    case 'PROXY_INVALID':
    case 'INVALID_AMOUNT':
    case 'INVALID_PERCENT':
    case 'MIN_TRADE_USD':
    case 'MAX_TRADE_USD':
      return 400;
    case 'MARKET_DATA_INVALID':
    case 'MARKET_DATA_RATE_LIMITED':
    case 'MARKET_DATA_ERROR':
      return 502;
    case 'TELEMETRY_AUTH_INVALID':
      return 401;
    case 'ACCOUNT_ALREADY_STARTED':
      return 409;
    default:
      return 500;
  }
}

app.use((err, _req, res, _next) => {
  const message = err && err.message ? err.message : String(err || 'Internal server error');
  const code = err && err.code ? err.code : (message.includes(':') ? message.split(':')[0] : 'SERVER_ERROR');
  const status = errorToStatus(code);
  console.error('[server]', status, code, message);
  if (process.env.NODE_ENV !== 'production') {
    console.error('[server] stack:', err && err.stack ? err.stack : String(err));
    console.error('[server] err obj:', JSON.stringify(err));
  }
  res.status(status).json({ error: { code, message: message.replace(/^[A-Z_]+:/, ''), details: null } });
});

async function main() {
  await initDb();

  // Sembrar el registro de notificados con lo que ya está en la lista: así los tokens
  // conocidos no vuelven a notificarse cuando el feed los esquiva y los re-agrega.
  markGraduatedTokensNotified(getGraduatedTokens().map((t) => t.address));
  flushDb();

  // Refrescar la lista de graduated tokens al arrancar y cada 2 segundos
  // para que extensión y app solo consulten la lista ya guardada en el servidor.
  let knownAddresses = new Set();
  let firstRefreshDone = false; // evita notificar todos los tokens en el arranque inicial

  // Guard de reentrancia: un ciclo tarda más de 2s (pulse + holders + 1 llamada a
  // Telegram por token); sin este guard dos corridas solapadas clasificaban el mismo
  // token como "nuevo" antes de que la primera lo marcara → mensajes duplicados.
  let refreshing = false;

  // Cola de reintentos para tokens cuyo envío a Telegram falló (máx. 3 intentos).
  const MAX_NOTIFY_ATTEMPTS = 3;
  const notifyRetries = new Map(); // address -> { token, attempts }

  /** Intenta enviar (o reenviar) la notificación de un token. Marca la address
   * ANTES de enviar para que ningún ciclo solapado la duplique; si falla, registra
   * un reintento (y al agotar los intentos, desmarca para dejar rastro limpio).
   * `prevAttempts` es el contador acumulado cuando la llamada viene de la cola. */
  const notifyGraduatedToken = async function (t, prevAttempts = 0) {
    try {
      markGraduatedTokensNotified([t.address]);
      flushDb();
      const ok = await sendTelegramMessage(graduateMessage(t));
      if (ok) {
        console.log('[server] telegram: notified', t.symbol);
        return true;
      }
      const attempts = prevAttempts + 1;
      if (attempts >= MAX_NOTIFY_ATTEMPTS) {
        // Agotó reintentos: se desmarca la address (queda registro en el log) y se
        // abandona — evita un loop infinito si Telegram queda caído por horas.
        notifyRetries.delete(t.address);
        deleteNotifiedGraduatedTokens([t.address]);
        flushDb();
        console.error('[server] telegram: gave up notifying', t.symbol, 'after', attempts, 'attempts');
      } else {
        notifyRetries.set(t.address, { token: t, attempts });
        console.warn('[server] telegram: send failed for', t.symbol, '- will retry (attempt', attempts, '/', MAX_NOTIFY_ATTEMPTS, ')');
      }
      return false;
    } catch (err) {
      // Un error inesperado dentro de la notificación no debe romper el ciclo:
      // igual quedó marcada la address, así que no habrá duplicados al reintentar.
      console.error('[server] telegram: notify error for', t?.symbol, err?.message ?? err);
      return false;
    }
  };

  /** Reintenta el envío de tokens pendientes de la cola (al inicio de cada ciclo). */
  // DISABLED: notificaciones de graduados desactivadas
  async function flushNotifyRetries() {
    // No-op: notificaciones desactivadas
    notifyRetries.clear();
  }

  async function refreshGraduatedTokens() {
    if (refreshing) return;
    refreshing = true;
    try {
      await flushNotifyRetries();

      const mobulaTokens = await fetchMobulaTokens();
      const normalized = mobulaTokens.map((t) => normalizeMobulaToken(t));
      normalized.sort((a, b) => {
        const da = new Date(a.createdAt || 0).getTime();
        const db = new Date(b.createdAt || 0).getTime();
        return db - da;
      });

      // Detectar tokens nuevos: comparar contra DB y memoria (knownAddresses)
      const existing = getGraduatedTokens();
      const existingAddresses = new Set(existing.map((t) => t.address));
      const knownSet = new Set([...existingAddresses, ...knownAddresses]);
      const newTokens = normalized.filter((t) => !knownSet.has(t.address));

      // Limpieza del registro de notificados aplicando el TTL del .env
      const cleanedCount = clearOldNotifiedGraduatedTokens(TELEGRAM_NOTIFY_TTL_HOURS * 3600000);
      if (cleanedCount > 0) console.log('[server] telegram: expired', cleanedCount, 'notified token(s)');

      // Enriquecer con el logo URL de Mobula (cacheado durante fetchMobulaTokens)
      const enriched = normalized.map((t) => ({ ...t, logo: getLogoUrl(t.address) || t.logo }));

      // Notificar por Telegram cada token nuevo (solo si ya hay al menos un refresco previo,
      // para no disparar notificación de todos los tokens en el arranque inicial).
      // Cada address se notifica UNA SOLA VEZ, registrada en notified_graduated_tokens:
      // si el token sale y vuelve a entrar al feed, no se vuelve a notificar.
      // DISABLED: notificaciones de graduados desactivadas
      /*
      if (firstRefreshDone && newTokens.length > 0) {
        const alreadyNotified = getNotifiedGraduatedAddresses(newTokens.map((t) => t.address));
        const pending = newTokens.filter((t) => !alreadyNotified.has(t.address));
        for (const t of pending) {
          // notifyGraduatedToken marca la address antes de enviar: ningún ciclo
          // solapado puede volver a clasificarla como pendiente.
          await notifyGraduatedToken(t);
        }
      }
      */

      // Guardar tokens en la base de datos (idempotente, INSERT OR REPLACE)
      saveGraduatedTokens(enriched);

      // Eliminar tokens que ya no están en el feed de Mobula. Llegar aquí con la
      // lista vacía solo es posible si el fetch y el endpoint de holders triunfaron:
      // si cualquiera de los dos falla, el throw de arriba sale por el catch sin
      // tocar la DB (antes, un fallo de holders vaciaba graduated_tokens entera).
      removeStaleGraduatedTokens(enriched.map((t) => t.address));

      knownAddresses = new Set(enriched.map((t) => t.address));
      firstRefreshDone = true;
      console.log('[server] graduated tokens:', enriched.length, '(new:', newTokens.length + ')');
    } catch (err) {
      console.error('[server] failed to refresh graduated tokens:', err.message);
    } finally {
      refreshing = false;
    }
  }

  refreshGraduatedTokens();
  setInterval(refreshGraduatedTokens, 2000);

  // Photon Graduados (memescope col3): poller con sus propios filtros y su propio
  // proxy — feed nuevo para la pestaña Photon de app y extensión + Telegram.
  startPhotonGradsPoller();

  // Tracker background job: check tracked tokens for filter criteria every 10s
  // When a token passes filters (age <= 120min, MC >= $5k, FOMO >= 8 or Axiom >= 5),
  // mark it as filtered and send a Telegram notification.
  async function trackerBackgroundJob() {
    try {
      const tracked = getTrackedTokens(false); // non-filtered tracked tokens
      if (tracked.length === 0) return;

      const addresses = [...new Set(tracked.map((t) => t.address).filter(Boolean))];
      let quoteMap = {};
      try {
        quoteMap = await fetchQuotesBatch(addresses);
      } catch (err) {
        console.error('[tracker-bg] quote fetch failed:', err.message);
        return;
      }

      for (const t of tracked) {
        const q = quoteMap[t.address];
        const liveMc = q?.marketCapUsd ?? t.marketCapUsd ?? null;
        const createdAt = q?.createdAt || t.createdAt || null;
        let ageMinutes = t.ageMinutes ?? null;
        if (createdAt) {
          const createdMs = new Date(createdAt).getTime();
          if (Number.isFinite(createdMs) && createdMs > 0) {
            ageMinutes = Math.round((Date.now() - createdMs) / 60000);
          }
        }

        // Delete if MC < $5,000 or age > 180 min (3 hours)
        if (liveMc != null && liveMc < 5000) {
          deleteDetectedTokenByAddress(t.address);
          console.log(`[tracker-bg] Deleted ${t.symbol || t.address.slice(0, 8)}: MC $${liveMc} < $5,000`);
          continue;
        }
        if (ageMinutes != null && ageMinutes > 180) {
          deleteDetectedTokenByAddress(t.address);
          console.log(`[tracker-bg] Deleted ${t.symbol || t.address.slice(0, 8)}: age ${ageMinutes}min > 180min`);
          continue;
        }

        // Check if token passes filters (age <= 120min, FOMO >= 8 or Axiom >= 5)
        if (ageMinutes != null && ageMinutes <= 120) {
          // Re-fetch callouts if needed
          let calloutFomo = t.calloutFomo || 0;
          let calloutAxiom = t.calloutAxiom || 0;
          if (calloutFomo < 8 && calloutAxiom < 5) {
            try {
              const counts = await fetchCallouts(t.address);
              if (counts) {
                updateDetectedTokenCallouts(t.address, counts);
                calloutFomo = counts.fomo || 0;
                calloutAxiom = counts.axiom || 0;
              }
            } catch (err) {
              console.error('[tracker-bg] callout fetch failed:', err.message);
            }
          }

          if (calloutFomo >= 8 || calloutAxiom >= 5) {
            // Mark as filtered
            markTokenFiltered(t.address);
            console.log(`[tracker-bg] Token filtered: ${t.symbol || t.address.slice(0, 8)} (FOMO: ${calloutFomo}, Axiom: ${calloutAxiom})`);

            // Send Telegram notification (dedup 24h)
            if (!isTrackerTokenNotified(t.address)) {
              const msg = `🔔 <b>Token filtrado en Tracker</b>\n` +
                `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
                (t.name ? `Name: ${t.name}\n` : '') +
                `Address: <code>${t.address}</code>\n` +
                `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes}m\n` +
                `FOMO: ${calloutFomo} | Axiom: ${calloutAxiom} | KOL: ${t.kolTraders || 0} | Pump: ${t.pumpTraders || 0}\n` +
                (t.fomoHolders != null ? `Holders: ${t.fomoHolders}\n` : '') +
                `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
                `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a> | ` +
                `<a href="paper-terminal://trade/solana:${t.address}">App</a>`;
              sendTelegramMessage(msg).then((ok) => {
                if (ok) markTrackerTokenNotified(t.address);
              }).catch(() => {});
            }
          }
        }
      }
    } catch (err) {
      console.error('[tracker-bg] error:', err.message);
    }
  }

  // Run immediately and then every 10 seconds
  setTimeout(() => {
    trackerBackgroundJob();
    setInterval(trackerBackgroundJob, 10000);
  }, 5000); // wait 5s for server to fully start

  // Tracker background job: check tracked tokens for filter criteria every 10s
  // When a token passes filters (age <= 120min, MC >= $5k, FOMO >= 8 or Axiom >= 5),
  // mark it as filtered and send a Telegram notification.
  const TRACKED_CHANNELS = ['2270552242', '2589360530'];
  async function trackerBackgroundJob() {
    try {
      const tracked = getTrackedTokens(false); // non-filtered tracked tokens
      if (tracked.length === 0) return;

      const addresses = [...new Set(tracked.map((t) => t.address).filter(Boolean))];
      let quoteMap = {};
      try {
        quoteMap = await fetchQuotesBatch(addresses);
      } catch (err) {
        console.error('[tracker-bg] quote fetch failed:', err.message);
        return;
      }

      for (const t of tracked) {
        const q = quoteMap[t.address];
        const liveMc = q?.marketCapUsd ?? t.marketCapUsd ?? null;
        const createdAt = q?.createdAt || t.createdAt || null;
        let ageMinutes = t.ageMinutes ?? null;
        if (createdAt) {
          const createdMs = new Date(createdAt).getTime();
          if (Number.isFinite(createdMs) && createdMs > 0) {
            ageMinutes = Math.round((Date.now() - createdMs) / 60000);
          }
        }

        // Delete if MC < $5,000 or age > 180 min (3 hours)
        if (liveMc != null && liveMc < 5000) {
          deleteDetectedTokenByAddress(t.address);
          console.log(`[tracker-bg] Deleted ${t.symbol || t.address.slice(0, 8)}: MC $${liveMc} < $5,000`);
          continue;
        }
        if (ageMinutes != null && ageMinutes > 180) {
          deleteDetectedTokenByAddress(t.address);
          console.log(`[tracker-bg] Deleted ${t.symbol || t.address.slice(0, 8)}: age ${ageMinutes}min > 180min`);
          continue;
        }

        // Check if token passes filters (age <= 120min, FOMO >= 8 or Axiom >= 5)
        if (ageMinutes != null && ageMinutes <= 120) {
          // Re-fetch callouts if needed
          let calloutFomo = t.calloutFomo || 0;
          let calloutAxiom = t.calloutAxiom || 0;
          if (calloutFomo < 8 && calloutAxiom < 5) {
            try {
              const counts = await fetchCallouts(t.address);
              if (counts) {
                updateDetectedTokenCallouts(t.address, counts);
                calloutFomo = counts.fomo || 0;
                calloutAxiom = counts.axiom || 0;
              }
            } catch (err) {
              console.error('[tracker-bg] callout fetch failed:', err.message);
            }
          }

          if (calloutFomo >= 8 || calloutAxiom >= 5) {
            // Mark as filtered
            markTokenFiltered(t.address);
            console.log(`[tracker-bg] Token filtered: ${t.symbol || t.address.slice(0, 8)} (FOMO: ${calloutFomo}, Axiom: ${calloutAxiom})`);

            // Send Telegram notification (dedup 24h)
            if (!isTrackerTokenNotified(t.address)) {
              const msg = `🔔 <b>Token filtrado en Tracker</b>\n` +
                `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
                (t.name ? `Name: ${t.name}\n` : '') +
                `Address: <code>${t.address}</code>\n` +
                `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes}m\n` +
                `FOMO: ${calloutFomo} | Axiom: ${calloutAxiom} | KOL: ${t.kolTraders || 0} | Pump: ${t.pumpTraders || 0}\n` +
                (t.fomoHolders != null ? `Holders: ${t.fomoHolders}\n` : '') +
                `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
                `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a> | ` +
                `<a href="paper-terminal://trade/solana:${t.address}">App</a>`;
              sendTelegramMessage(msg).then((ok) => {
                if (ok) markTrackerTokenNotified(t.address);
              }).catch(() => {});
            }
          }
        }
      }
    } catch (err) {
      console.error('[tracker-bg] error:', err.message);
    }
  }

  // Run immediately and then every 10 seconds
  setTimeout(() => {
    trackerBackgroundJob();
    setInterval(trackerBackgroundJob, 10000);
  }, 5000); // wait 5s for server to fully start

  // Telegram client: capture messages from subscribed channels (if configured)
  if (process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH) {
    console.log('[server] Telegram client configured, starting...');
    startTelegramClient().then((r) => {
      if (r.ok) console.log('[server] Telegram client connected');
      else console.warn('[server] Telegram client not connected:', r.message);
    }).catch((err) => console.error('[server] Telegram client error:', err.message));
  } else {
    console.log('[server] Telegram client not configured (set TELEGRAM_API_ID and TELEGRAM_API_HASH to enable)');
  }

  app.listen(PORT, () => {
    console.log(`[server] Paper Terminal server listening on http://localhost:${PORT}`);
    console.log(`[server] JWT_SECRET configured: ${JWT_SECRET ? 'yes' : 'no'}`);
    console.log(`[server] Auth: personal access code (FOMO / fomo)`);
  });
}

main().catch((err) => {
  console.error('[server] failed to start', err);
  process.exit(1);
});

export { app };
