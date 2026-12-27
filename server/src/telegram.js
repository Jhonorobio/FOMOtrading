/**
 * Telegram — shared helpers to notify new graduated tokens.
 * Extracted from index.js so more than one feed (Mobula now, Photon Graduados
 * later) can reuse the same bot, the same message template and the same logs.
 */
import { JsonStore } from './json-store.js';
import { all } from './db.js';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

export function formatMarketCap(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(2)}K`;
  return `$${n.toFixed(2)}`;
}

/** Envía un mensaje a Telegram. Devuelve true si el envío triunfó, false si falló
 * (incluido bot no configurado) — el que llama decide si reintentar o hacer rollback. */
export async function sendTelegramMessage(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.warn('[telegram] not configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the server .env');
    return false;
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: false,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error('[telegram] sendMessage failed:', res.status, body.slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    // silencioso: no debe romper el ciclo que llama, pero dejamos rastro en el log
    console.error('[telegram] sendMessage error:', err?.message ?? err);
    return false;
  }
}

/** Mensaje de "nuevo graduado". `title` permite distinguir el feed de origen. */
export function graduateMessage(t, title = 'Nuevo token en Graduados') {
  return `🚀 <b>${title}</b>\n` +
    `Symbol: ${t.symbol}\n` +
    `Name: ${t.name}\n` +
    `Address: <code>${t.address}</code>\n` +
    `Security Score: ${t.securityScore ?? '—'} | Holders: ${t.holders ?? '—'} | MK: ${formatMarketCap(t.marketCap)}\n` +
    `<a href="https://fomo.family/tokens/${t.chainId}/${t.address}">FOMO</a> | ` +
    `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
}

/** Text goes inside parse_mode: 'HTML' messages, so escape the bits that come from outside. */
export function escapeHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ────────────────────────────────────────────────────────────────
 * Comandos del bot (Telegram Bot API getUpdates).
 * Hoy solo se ENVÍABA mensajes; esto agrega la escucha. Responde
 * únicamente al chat configurado en TELEGRAM_CHAT_ID: cualquier
 * otra persona que le escriba al bot se ignora.
 * ──────────────────────────────────────────────────────────────── */

// Estado de las notificaciones de tokens nuevos en Photon. Default: encendido.
const photonNotifyStore = new JsonStore('photon_notify');

export function isPhotonNotifyEnabled() {
  const v = photonNotifyStore.get('enabled');
  return v === null ? true : !!v;
}

export function setPhotonNotifyEnabled(on) {
  photonNotifyStore.set('enabled', !!on);
  return !!on;
}

const PHOTON_USAGE = 'Uso: <code>/photon on</code> | <code>/photon off</code> | <code>/photon</code> (estado y tokens)';

/** Lista de los tokens que Photon muestra ahora mismo (photon_active = 1). */
export function photonTokensList() {
  try {
    const total = all("SELECT COUNT(*) c FROM telegram_detected_tokens WHERE photon_active = 1")[0]?.c || 0;
    if (!total) return '\n\n📊 <b>En Photon ahora: 0 tokens</b>';
    const LIMIT = 25;
    const rows = all(
      'SELECT symbol, address, market_cap_usd, age_minutes FROM telegram_detected_tokens ' +
      'WHERE photon_active = 1 ORDER BY detected_at DESC LIMIT ?',
      [LIMIT]
    );
    const lines = rows.map((r, i) => {
      const sym = escapeHtml(r.symbol || r.address.slice(0, 8));
      const mc = r.market_cap_usd != null ? formatMarketCap(r.market_cap_usd) : '—';
      const age = r.age_minutes != null ? `${r.age_minutes}m` : '—';
      return `${i + 1}. <b>${sym}</b> · MK ${mc} · Age ${age}\n<code>${r.address}</code>`;
    });
    const more = total > rows.length ? `\n\n…y ${total - rows.length} más` : '';
    return `\n\n📊 <b>En Photon ahora: ${total} token(es)</b>\n\n${lines.join('\n\n')}${more}`;
  } catch (err) {
    return `\n\n(No pude leer los tokens de Photon: ${escapeHtml(err.message)})`;
  }
}

/** Maneja un texto entrante. Devuelve true si era un comando nuestro. */
function handleBotCommand(rawText) {
  const m = String(rawText || '').trim().match(/^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (!m) return false;
  const cmd = m[1].toLowerCase();
  const arg = (m[2] || '').trim().toLowerCase();
  if (cmd !== 'photon') return false;

  const statusLine = () =>
    `🔆 Notificaciones de tokens nuevos en Photon: <b>${isPhotonNotifyEnabled() ? 'ACTIVADAS' : 'DESACTIVADAS'}</b>`;

  if (arg === 'on' || arg === 'enable' || arg === '1') {
    setPhotonNotifyEnabled(true);
    sendTelegramMessage(`✅ ${statusLine()}.\n${PHOTON_USAGE}`).catch(() => {});
    return true;
  }
  if (arg === 'off' || arg === 'disable' || arg === '0') {
    setPhotonNotifyEnabled(false);
    sendTelegramMessage(`🔕 ${statusLine()}.\n${PHOTON_USAGE}`).catch(() => {});
    return true;
  }
  // Sin argumento → estado + tokens actuales en Photon + uso
  if (!arg) {
    sendTelegramMessage(`${statusLine()}${photonTokensList()}\n${PHOTON_USAGE}`).catch(() => {});
    return true;
  }
  // Argumento desconocido → estado + uso
  sendTelegramMessage(`${statusLine()}\n⚠️ Argumento no reconocido: <code>${escapeHtml(arg)}</code>\n${PHOTON_USAGE}`).catch(() => {});
  return true;
}

let commandsLoopRunning = false;

/** Long-polling de getUpdates: escucha los comandos del bot. */
export function startTelegramBotCommands() {
  if (!TELEGRAM_BOT_TOKEN) {
    console.warn('[telegram-bot] sin TELEGRAM_BOT_TOKEN: los comandos (/photon) quedan desactivados');
    return;
  }
  if (commandsLoopRunning) return;
  commandsLoopRunning = true;

  let offset = 0;
  const poll = async () => {
    try {
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates` +
        `?offset=${offset}&timeout=25&allowed_updates=%5B%22message%22%5D`;
      const res = await fetch(url);
      const data = await res.json().catch(() => null);
      if (data && data.ok) {
        for (const update of data.result || []) {
          offset = update.update_id + 1;
          const msg = update.message;
          if (!msg || !msg.text) continue;
          const chatId = String(msg.chat?.id ?? '');
          if (TELEGRAM_CHAT_ID && chatId !== TELEGRAM_CHAT_ID) {
            console.log(`[telegram-bot] comando ignorado de chat ${chatId} (no es el chat configurado)`);
            continue;
          }
          try {
            handleBotCommand(msg.text);
          } catch (err) {
            console.error('[telegram-bot] error al manejar comando:', err.message);
          }
        }
      } else if (data && data.description) {
        console.error('[telegram-bot] getUpdates:', data.description);
      }
    } catch (err) {
      console.error('[telegram-bot] getUpdates error:', err.message);
    }
    setTimeout(poll, 1000);
  };
  poll();
  console.log('[telegram-bot] comandos escuchando (getUpdates, solo el chat configurado)');
}
