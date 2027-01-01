/**
 * Paper Terminal — self-hosted server.
 * Exposes the HTTP API consumed by the Chrome extension (and, in the future, an Expo app).
 * Runs on $PORT (default 3001). Data lives in server/data/paper.db (SQLite via sql.js).
 */
import express from 'express';
import cors from 'cors';

import './env.js';
import { signSession, getSessionUser, deleteSession, createSession, verifyAccessCode, ensurePersonalUser } from './auth.js';
import { initDb, get, flushDb, deleteDetectedTokenByAddress, updateDetectedTokenHighestMc, updateDetectedTokenVolume, updateDetectedTokenFomoTraders, updateDetectedTokenFomoCallouts, resetDetectedTokenCalloutCounts, getTrackedTokens, deleteTrackedTokensBelowMc, upsertPhotonToken, clearDetectedTokenPhotonFlags, deleteInactivePhotonTokens } from './db.js';
import {
  getOrCreateAccount, startAccount, resetAccount, placeTrade, closePosition,
  getPortfolio, getTrades, getClosedTrades, exportUserData, updateProfile,
  recordConsent, deleteAccountAndData,
} from './trading.js';
import { fetchQuote, fetchTokenLogo, fetchQuotesBatch, telemetryAuthStatus, invalidateAccessToken } from './market-data.js';
import { setDirectAccessToken, hasCredentials } from './services/telemetry-auth.js';
import { setProxyUrl, proxyStatus } from './http-client.js';
import { JsonStore } from './json-store.js';
import { startTelegramClient, fetchFomoTraders, fetchTrackerCallouts, fetchTokenHolderStat } from './services/telegram-client.js';
import { fetchPhotonGraduated, renewPhotonTa, photonTaSource } from './photon-source.js';
import { sendTelegramMessage, formatMarketCap } from './telegram.js';
import {
  startPulseMigratedPoller, stopPulseMigratedPoller,
  getPulseMigratedConfig, setPulseMigratedConfig, getPulseMigratedStatus, getPulseMigratedStates,
} from './pulse-migrated.js';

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

// Tracker filter config — stored in server/data/tracker_config.json
const trackerConfigStore = new JsonStore('tracker_config');
// ── Triple condition for the tracker alert — ALL THREE required ──
// 1) >= 1 FOMO trade with buy >= $1000
// 2) >= 1 FOMO callout from a user with >= 10000 followers
// 3) >= 1 PUMP callout from a user with >= 30000 followers
// (exact thresholds live in telegram-client.js: FOMO_TRADE_MIN_USD, CALLOUT_SOURCES)
// Minimum market cap for callout-based tracker alerts (30K USD).
const MARKET_CAP_MIN = 30000;
// Dedup for the ⚡ triple-condition tracker alert.
const trackerDoubleConfirmStore = new JsonStore('tracker_double_confirm_notified');
// "PUMP repetido" alert: the SAME user (>= 5000 followers) with >= 6 PUMP
// callouts on the token. Notifies ONCE per token+author; a new callout from
// that same author does NOT notify again.
const PUMP_REPEAT_MIN_FOLLOWERS = 5000;
const PUMP_REPEAT_MIN_CALLOUTS = 6;
const trackerPumpRepeatStore = new JsonStore('tracker_pump_repeat_notified');
// 🎯 FOMO HOLDERS alert: token with >= 100 "fomo" holders (GMGN
// token_holder_stat.fomo_count) AND at least one FOMO or PUMP callout (los
// mismos conteos de fetchTrackerCallouts → 0 llamadas extra de callouts).
// Independiente de la ⚡ y la 🔁; NOTIFICA UNA sola vez por token.
// Filtro de calidad: >= 1 "renowned" holder. En 21 alertas reales, todos los
// tokens que subieron tenían renowned >= 1 y 7 de los que bajaron tenían 0
// (el filtro descarta basura sin perder ningún ganador). Bluechip >= 20: el
// conteo crece con el tiempo (2028 entró con 3 y siguió subiendo), así que el
// mínimo no excluye al token para siempre: si la calidad sube antes de que
// expire (180 min), la alerta sale igual, más tarde.
const FOMO_HOLDER_MIN_COUNT = 100;
const FOMO_HOLDER_MIN_RENOWNED = 1;
const FOMO_HOLDER_MIN_BLUECHIP = 20;
// Interruptores de alertas (temporales): poner en true para reactivar.
// Desactivadas a pedido — solo se envía la 🎯 FOMO HOLDERS.
// Con la triple apagada tampoco se piden fomo trades (1 request menos/token/ciclo).
const ENABLE_TRIPLE_ALERT = false;       // ⚡ TRIPLE CONFIRMACIÓN
const ENABLE_PUMP_REPEAT_ALERT = false;  // 🔁 PUMP REPETIDO
const trackerFomoHoldersStore = new JsonStore('tracker_fomo_holders_notified');
// Aviso único de "_photon_ta vencida" (fuente Photon): se limpia sola cuando
// vuelve a funcionar, para volver a avisar si la cookie vence otra vez.
const photonTaNotifiedStore = new JsonStore('photon_ta_notified');
const DEFAULT_TRACKER_CONFIG = {
  calloutFomoMin: 2,
  calloutAxiomMin: 2,
  traderFomoMin: 2,
  traderAxiomMin: 2,
};
function getTrackerConfig() {
  const stored = trackerConfigStore.get('global') ?? {};
  return {
    calloutFomoMin: Number.isFinite(Number(stored.calloutFomoMin)) ? Number(stored.calloutFomoMin) : DEFAULT_TRACKER_CONFIG.calloutFomoMin,
    calloutAxiomMin: Number.isFinite(Number(stored.calloutAxiomMin)) ? Number(stored.calloutAxiomMin) : DEFAULT_TRACKER_CONFIG.calloutAxiomMin,
    traderFomoMin: Number.isFinite(Number(stored.traderFomoMin)) ? Number(stored.traderFomoMin) : DEFAULT_TRACKER_CONFIG.traderFomoMin,
    traderAxiomMin: Number.isFinite(Number(stored.traderAxiomMin)) ? Number(stored.traderAxiomMin) : DEFAULT_TRACKER_CONFIG.traderAxiomMin,
  };
}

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

/* ---------------- Pulse Migrated (trenchers.ai) ---------------- */

app.get('/api/pulse-migrated', async (_req, res) => {
  res.json({
    ok: true,
    ready: true,
    states: getPulseMigratedStates(),
    config: getPulseMigratedConfig(),
    status: getPulseMigratedStatus(),
  });
});

app.get('/api/pulse-migrated/config', async (_req, res) => {
  res.json({ config: getPulseMigratedConfig() });
});

app.put('/api/pulse-migrated/config', requireSession, async (req, res, next) => {
  try {
    const config = setPulseMigratedConfig(req.body ?? {});
    res.json({ ok: true, config });
  } catch (err) {
    next(err);
  }
});

/* ---------------- Telegram client (capture messages from channels) ---------------- */

/* ---------------- Tracker filter config ---------------- */

app.get('/api/tracker/config', (_req, res) => {
  res.json({ ok: true, config: getTrackerConfig() });
});

app.put('/api/tracker/config', requireSession, async (req, res, next) => {
  try {
    const { calloutFomoMin, calloutAxiomMin, traderFomoMin, traderAxiomMin } = req.body ?? {};
    const stored = trackerConfigStore.get('global') ?? {};
    const nextConfig = { ...stored };
    if (Number.isFinite(Number(calloutFomoMin))) nextConfig.calloutFomoMin = Number(calloutFomoMin);
    if (Number.isFinite(Number(calloutAxiomMin))) nextConfig.calloutAxiomMin = Number(calloutAxiomMin);
    if (Number.isFinite(Number(traderFomoMin))) nextConfig.traderFomoMin = Number(traderFomoMin);
    if (Number.isFinite(Number(traderAxiomMin))) nextConfig.traderAxiomMin = Number(traderAxiomMin);
    trackerConfigStore.set('global', nextConfig);
    res.json({ ok: true, config: getTrackerConfig() });
  } catch (err) {
    next(err);
  }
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

    const tokenPromises = detected.map(async (t) => {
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
      if (q?.volume24hUsd != null) updateDetectedTokenVolume(t.address, q.volume24hUsd);
      
      // GMGN traders counts are refreshed by the background job; this endpoint
      // only reads stored values (no GMGN calls here).
      const fomoTraders = t.fomoTraders || 0;
      const pumpTraders = t.pumpTraders || 0;
      const axiomTraders = t.axiomTraders || 0;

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
        fomoTraders,
        pumpTraders,
        axiomTraders,
        stale: !q,
      };
    });
    const tokens = (await Promise.all(tokenPromises)).filter(Boolean);

    res.json({ tokens, count: tokens.length });
  } catch (err) {
    next(err);
  }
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

  flushDb();

  // One-time (reglas viejas ya reemplazadas): las condiciones cambiaron a la
  // triple regla (fomo trade >= $1k, fomo callout >= 10k, pump callout >= 30k).
  // Los conteos guardados con las reglas previas se limpian una vez.
  const calloutsRulesStore = new JsonStore('tracker_callouts_rules');
  if (!calloutsRulesStore.get('triple_fomo_trade_1k')) {
    resetDetectedTokenCalloutCounts();
    calloutsRulesStore.set('triple_fomo_trade_1k', true);
    console.log('[main] callout/trader counts reset for the new triple conditions');
  }

  // One-time: los umbrales de callouts bajaron a 5k seguidores (antes fomo 10k
  // / pump 30k) y la 🔁 pasa de 10k a 5k. Se limpian los conteos guardados
  // para que el UI no muestre valores viejos.
  const callouts5kStore = new JsonStore('tracker_callouts_rules_5k');
  if (!callouts5kStore.get('min_followers_5k')) {
    resetDetectedTokenCalloutCounts();
    callouts5kStore.set('min_followers_5k', true);
    console.log('[main] callout counts reset: min followers now 5k');
  }


  // Pulse Migrated (trenchers.ai): DESACTIVADO. Sin polling, sin llamadas a trenchers.ai,
  // sin llamadas a GMGN y sin notificaciones de Telegram.
  // startPulseMigratedPoller();

  // Tracker background job: check tracked tokens for filter criteria every 10s
  // Refreshes the GMGN trader counters of tracked tokens every 10s (gated by the cfg thresholds) and fires the 5-traders alert. The old "filtered" mode was removed.
  // mark it as filtered and send a Telegram notification.
  const TRACKED_CHANNELS = ['2270552242', '2589360530'];
  // Un ciclo a la vez. El intervalo es de 10s pero un ciclo puede tardar más
  // (una llamada por token a GMGN); sin este guard los ciclos se apilaban, se
  // multiplicaban las requests y el server se saturaba (subida de CPU).
  // Mismo patrón que photonBusy.
  let trackerBusy = false;
  async function trackerBackgroundJob() {
    if (trackerBusy) return;
    trackerBusy = true;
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
        if (q?.volume24hUsd != null) {
          t.volume24hUsd = q.volume24hUsd;
          updateDetectedTokenVolume(t.address, q.volume24hUsd);
        }
        const createdAt = q?.createdAt || t.createdAt || null;
        let ageMinutes = t.ageMinutes ?? null;
        if (createdAt) {
          const createdMs = new Date(createdAt).getTime();
          if (Number.isFinite(createdMs) && createdMs > 0) {
            ageMinutes = Math.round((Date.now() - createdMs) / 60000);
          }
        }

        // Delete if MC < $5,000 or age > 180 min (3 hours).
        // Exención: los tokens que entran por Photon (col3 Graduated) tienen
        // ventana propia — se evalúan mientras sigan en la columna y su edad
        // real ya supera las 3 horas, así que el límite de edad no aplica.
        const fromPhoton = t.photonActive || t.source === 'photon';
        if (liveMc != null && liveMc < 5000) {
          deleteDetectedTokenByAddress(t.address);
          console.log(`[tracker-bg] Deleted ${t.symbol || t.address.slice(0, 8)}: MC $${liveMc} < $5,000`);
          continue;
        }
        if (!fromPhoton && ageMinutes != null && ageMinutes > 180) {
          deleteDetectedTokenByAddress(t.address);
          console.log(`[tracker-bg] Deleted ${t.symbol || t.address.slice(0, 8)}: age ${ageMinutes}min > 180min`);
          continue;
        }

        // Check if token passes filters (age <= 120min, triple condition)
        const cfg = getTrackerConfig();
        // Stored values of the three conditions.
        let ft = t.fomoTraders || 0;               // FOMO trades >= $1k (unique wallets)
        let fc = t.fomoCallouts || 0;              // FOMO callout authors >= 5k followers
        let pumpOk = (t.pumpCallout30k || 0) > 0;  // PUMP callout >= 5k followers (col. heredada pump_callout_30k)
        let holderStats = null;                    // data de token_holder_stat (snapshot de GMGN)
        const doubleDone = !!trackerDoubleConfirmStore.get(t.address);
        const holdersDone = !!trackerFomoHoldersStore.get(t.address);

        // Los callouts se consultan SIEMPRE: alimentan la 🎯 FOMO HOLDERS y,
        // si está activa, la alerta de PUMP repetido. Los trades solo se
        // consultan mientras la ⚡ triple siga pendiente (si está desactivada,
        // no se piden: 1 request menos por token y ciclo).
        const needTraders = ENABLE_TRIPLE_ALERT && !doubleDone && ft < 1;
        try {
          const [trRes, coRes] = await Promise.all([
            needTraders ? fetchFomoTraders(t.address) : null,
            fetchTrackerCallouts(t.address),
          ]);
          if (trRes) {
            ft = trRes.count || 0;
            updateDetectedTokenFomoTraders(t.address, ft);
          }
          if (coRes) {
            fc = coRes.fomoCallouts || 0;
            pumpOk = !!coRes.hasPumpCallout;
            updateDetectedTokenFomoCallouts(t.address, fc, pumpOk);

            // ── Alerta PUMP REPETIDO (desactivada: ENABLE_PUMP_REPEAT_ALERT) ──
            // Mismo usuario 5k+ con 6+ callouts → UNA sola vez por token+autor.
            if (ENABLE_PUMP_REPEAT_ALERT) {
            const repeatData = trackerPumpRepeatStore.get(t.address) || {};
            const repeatAuthors = { ...(repeatData.authors || {}) };
            for (const a of (coRes.pumpAuthors || [])) {
              if (a.followers < PUMP_REPEAT_MIN_FOLLOWERS) continue;
              if (a.count < PUMP_REPEAT_MIN_CALLOUTS) continue;
              if (repeatAuthors[a.key]) continue; // ya se avisó para este token+autor
              repeatAuthors[a.key] = a.count;
              const who = a.handle ? `@${a.handle}` : a.key.slice(0, 12);
              const msg = `🔁 <b>TRACKER · PUMP REPETIDO · ${who} tiene ${a.count} callouts PUMP sobre el token (5k+ seguidores)</b>\n` +
                `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
                (t.name ? `Name: ${t.name}\n` : '') +
                `Address: <code>${t.address}</code>\n` +
                `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes != null ? ageMinutes + 'm' : '—'}\n` +
                `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
                `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
              console.log(`[tracker-bg] pump-repeat alert: ${t.symbol || t.address.slice(0, 8)} (${who} x${a.count})`);
              sendTelegramMessage(msg).then((ok) => {
                if (!ok) return; // sin envío no hay dedupe: se reintenta en el próximo ciclo
                const cur = trackerPumpRepeatStore.get(t.address) || {};
                const authors = { ...(cur.authors || {}) };
                authors[a.key] = a.count;
                trackerPumpRepeatStore.set(t.address, { at: Date.now(), authors });
              }).catch(() => {});
            }
            } // if (ENABLE_PUMP_REPEAT_ALERT)

            // ── Fase 2: holder stats SOLO si ya hay algún callout ──
            // La 🎯 FOMO HOLDERS exige callout (fomo O pump) además de los 50
            // holders, así que sin callout esta llamada no podía disparar nada:
            // se pide únicamente a los tokens que ya la pasan, y solo mientras
            // no se haya avisado. Esto recorta casi todas las llamadas nuevas
            // de token_holder_stat.
            if (!holdersDone && (fc >= 1 || pumpOk)) {
              const hsRes = await fetchTokenHolderStat(t.address);
              if (hsRes) holderStats = hsRes;
            }
          }
        } catch (err) {
          console.error('[tracker-bg] FOMO fetch failed:', err.message);
        }

        // ── ⚡ alerta de la triple: las TRES condiciones a la vez ──
        // Desactivada con ENABLE_TRIPLE_ALERT (solo se evalúa la 🎯).
        const tradersOk = ft >= 1;
        const fomoCalloutsOk = fc >= 1;
        const pumpCalloutOk = pumpOk;
        if (ENABLE_TRIPLE_ALERT && tradersOk && fomoCalloutsOk && pumpCalloutOk && !doubleDone) {
          const msg = `⚡ <b>TRACKER · TRIPLE CONFIRMACIÓN · 1+ fomo trade (≥ $1k) + 1+ fomo callout (≥ 5k seguidores) + 1+ pump callout (≥ 5k seguidores)</b>\n` +
            `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
            (t.name ? `Name: ${t.name}\n` : '') +
            `Address: <code>${t.address}</code>\n` +
            `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes != null ? ageMinutes + 'm' : '—'}\n` +
            `FOMO trades (≥ $1k): ${ft} | FOMO callouts (≥ 5k): ${fc} | PUMP callout 5k+: ${pumpOk ? 'yes' : 'no'}\n` +
            `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
            `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
          console.log(`[tracker-bg] triple-confirm alert: ${t.symbol || t.address.slice(0, 8)} (T:${ft} F:${fc} P:${pumpOk ? 1 : 0})`);
          sendTelegramMessage(msg).then((ok) => {
            if (ok) trackerDoubleConfirmStore.set(t.address, { at: Date.now(), traders: ft, callouts: fc, pump: pumpOk ? 1 : 0 });
          }).catch(() => {});
        }

        // ── 🎯 FOMO HOLDERS: ≥ 100 holders fomo + ≥ 1 renowned + ≥ 20 bluechip
        //     + algún callout ──
        // INDEPENDIENTE de la ⚡ y la 🔁. Usa los mismos conteos de callouts que
        // ya se calculan (0 llamadas extra) + 1 llamada a token_holder_stat
        // mientras no se haya avisado. UNA sola vez por token.
        const fomoHolders = holderStats?.fomo_count || 0;
        const renowned = holderStats?.renowned_count || 0;
        const bluechip = holderStats?.bluechip_owner_count || 0;
        const anyCallout = fc >= 1 || pumpOk;
        if (!holdersDone && fomoHolders >= FOMO_HOLDER_MIN_COUNT &&
            renowned >= FOMO_HOLDER_MIN_RENOWNED &&
            bluechip >= FOMO_HOLDER_MIN_BLUECHIP && anyCallout) {
          const s = holderStats || {};
          const msg = `🎯 <b>TRACKER · FOMO HOLDERS · ${fomoHolders} holders fomo + callouts (5k+)</b>\n` +
            `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
            (t.name ? `Name: ${t.name}\n` : '') +
            `Address: <code>${t.address}</code>\n` +
            `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes != null ? ageMinutes + 'm' : '—'}\n` +
            `FOMO holders: ${fomoHolders} | Callout FOMO (5k+): ${fc} | Callout PUMP (5k+): ${pumpOk ? 'yes' : 'no'}\n` +
            `Smart: ${s.smart_degen_count ?? 0} | Renowned: ${s.renowned_count ?? 0} | Fresh wallet: ${s.fresh_wallet_count ?? 0} | Following: ${s.following_count ?? 0}\n` +
            `Insider: ${s.insider_count ?? 0} | Dev: ${s.dev_count ?? 0} | Bundler: ${s.bundler_count ?? 0} | Sniper: ${s.sniper_count ?? 0} | Bluechip: ${s.bluechip_owner_count ?? 0}\n` +
            `Dex bot: ${s.dex_bot_count ?? 0} | GMGN: ${s.gmgn_count ?? 0} | Pumpfun: ${s.pumpfun_count ?? 0} | Axiom: ${s.axiom_count ?? 0}\n` +
            `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
            `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
          console.log(`[tracker-bg] fomo-holders alert: ${t.symbol || t.address.slice(0, 8)} (${fomoHolders} holders fomo)`);
          sendTelegramMessage(msg).then((ok) => {
            // Sin envío no hay dedupe: se reintenta en el próximo ciclo.
            if (ok) trackerFomoHoldersStore.set(t.address, { at: Date.now(), holders: fomoHolders });
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error('[tracker-bg] error:', err.message);
    } finally {
      trackerBusy = false;
    }
  }

  // ── Fuente Photon: columna Graduated (col3) cada 10s ──
  // Trae los tokens que Photon ya graduó y los mete en la misma DB que los de
  // Telegram: el tracker de 10s les aplica las MISMAS condiciones (⚡ triple,
  // 🔁 pump repetido y 🎯 fomo holders). Su ventana es propia: se evalúan
  // mientras sigan en la
  // columna y se borran cuando Photon deja de mostrarlos.
  const PHOTON_POLL_MS = 10000;
  let photonBusy = false;   // un pull a la vez (evita encolar si Photon tarda)
  let photonLastCount = -1;
  async function photonPollJob() {
    if (photonBusy) return;
    photonBusy = true;
    try {
      const res = await fetchPhotonGraduated();

      if (res.unauthorized) {
        // 1) intento de renovación automática (por si Photon cambia el flujo)
        const renewed = await renewPhotonTa().catch(() => false);
        if (renewed) {
          photonTaNotifiedStore.delete('expired');
          console.log('[photon] _photon_ta renovada: el próximo pull vuelve a traer datos');
        } else if (!photonTaNotifiedStore.get('expired')) {
          console.warn('[photon] _photon_ta vencida: aviso enviado (una sola vez)');
          sendTelegramMessage(
            '⚠️ <b>PHOTON · cookie _photon_ta vencida</b>\n' +
            'La columna Graduated de Photon dejó de consultarse; el resto del tracker sigue normal.\n' +
            'Pega la nueva cookie: DevTools → Application → Cookies → photon-sol.tinyastro.io → _photon_ta ' +
            '(guardada en data/photon_ta.json o en la variable PHOTON_TA) y reinicia el server.'
          ).then((ok) => {
            if (ok) photonTaNotifiedStore.set('expired', Date.now());
          }).catch(() => {});
        }
        return;
      }
      if (!res.ok) {
        if (!res.rateLimited) console.warn(`[photon] pull falló: ${res.error}`);
        return;
      }

      // La cookie volvió a servir: se limpia el aviso para poder avisar otra
      // vez si vence de nuevo en el futuro.
      if (photonTaNotifiedStore.get('expired')) photonTaNotifiedStore.delete('expired');

      clearDetectedTokenPhotonFlags();
      for (const item of res.items) upsertPhotonToken(item);
      // Solo se borran los que salieron de la columna si el pull trajo datos:
      // una columna vacía por un glitch no debería borrar todo.
      if (res.items.length > 0) {
        const removed = deleteInactivePhotonTokens();
        if (removed > 0) console.log(`[photon] ${removed} token(s) salieron de col3: borrados`);
      }
      if (res.items.length !== photonLastCount) {
        photonLastCount = res.items.length;
        console.log(`[photon] col3 Graduated: ${res.items.length} token(es) activos`);
      }
    } catch (err) {
      console.error('[photon] poll error:', err.message);
    } finally {
      photonBusy = false;
    }
  }

  // Run immediately and then every 10 seconds
  setTimeout(() => {
    trackerBackgroundJob();
    setInterval(trackerBackgroundJob, 10000);
  }, 5000); // wait 5s for server to fully start

  // Fuente Photon: pull de la columna Graduated cada 10s.
  console.log(`[photon] fuente de cookie _photon_ta: ${photonTaSource()} (poll cada ${PHOTON_POLL_MS}ms, col3 Graduated)`);
  setTimeout(() => {
    photonPollJob();
    setInterval(photonPollJob, PHOTON_POLL_MS);
  }, 7000);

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
