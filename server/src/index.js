/**
 * Paper Terminal — self-hosted server.
 * Exposes the HTTP API consumed by the Chrome extension (and, in the future, an Expo app).
 * Runs on $PORT (default 3001). Data lives in server/data/paper.db (SQLite via sql.js).
 */
import express from 'express';
import cors from 'cors';

import './env.js';
import { signSession, getSessionUser, deleteSession, createSession, verifyAccessCode, ensurePersonalUser } from './auth.js';
import { initDb, get, flushDb, deleteDetectedTokenByAddress, updateDetectedTokenHighestMc, updateDetectedTokenVolume, updateDetectedTokenFomoTraders, updateDetectedTokenFomoCallouts, getTrackedTokens, getDetectedChannelsByAddress, deleteTrackedTokensBelowMc } from './db.js';
import {
  getOrCreateAccount, startAccount, resetAccount, placeTrade, closePosition,
  getPortfolio, getTrades, getClosedTrades, exportUserData, updateProfile,
  recordConsent, deleteAccountAndData,
} from './trading.js';
import { fetchQuote, fetchTokenLogo, fetchQuotesBatch, telemetryAuthStatus, invalidateAccessToken } from './market-data.js';
import { setDirectAccessToken, hasCredentials } from './services/telemetry-auth.js';
import { setProxyUrl, proxyStatus } from './http-client.js';
import { JsonStore } from './json-store.js';
import { startTelegramClient, fetchFomoTraders, fetchFomoCallouts } from './services/telegram-client.js';
import { sendTelegramMessage, formatMarketCap, escapeHtml } from './telegram.js';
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
// FOMO traders needed to fire the alert.
const FOMO_TRADERS_MIN = 2;
// Distinct users with FOMO callouts needed to fire the alert.
const FOMO_CALL_OUTS_MIN = 2;
// Minimum number of FOMO callouts from a caller with 1k+ followers.
const FOMO_CALL_OUTS_1K_MIN = 1;
// Minimum market cap for callout-based tracker alerts (30K USD).
const MARKET_CAP_MIN = 30000;
// Dedup for the "FOMO >= 2 traders" alert.
const tracker5TradersStore = new JsonStore('tracker_5traders_notified');
// Dedup for the "FOMO callouts from >= 2 distinct users (1 con 1k+ seguidores)" alert.
const trackerGmgnCalloutsStore = new JsonStore('tracker_gmgn_callouts_notified');
// Dedup for the combined "doble confirmación" alert (traders + callouts both met).
const trackerDoubleConfirmStore = new JsonStore('tracker_double_confirm_notified');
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

/** Line for tracker notifications: the channels that mentioned this token address. */
function trackerChannelsLine(address) {
  const channels = getDetectedChannelsByAddress(address);
  if (!channels.length) return '';
  return `Canales: ${channels.map(escapeHtml).join(', ')}\n`;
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


  // Pulse Migrated (trenchers.ai): DESACTIVADO. Sin polling, sin llamadas a trenchers.ai,
  // sin llamadas a GMGN y sin notificaciones de Telegram.
  // startPulseMigratedPoller();

  // Tracker background job: check tracked tokens for filter criteria every 10s
  // Refreshes the GMGN trader counters of tracked tokens every 10s (gated by the cfg thresholds) and fires the 5-traders alert. The old "filtered" mode was removed.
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

        // Check if token passes filters (age <= 120min, FOMO traders + callouts)
        const cfg = getTrackerConfig();
        // FOMO traders y callouts se refrescan aquí y se reusan en la regla de esta
        // misma pasada.
        let fomoTraders = t.fomoTraders || 0;
        let fomoCallouts = t.fomoCallouts || 0;
        let fomoCallouts1k = t.fomoCallouts_1k || 0;
        let tradersRefreshed = false;
        if (ageMinutes != null && ageMinutes <= 120) {
          if (fomoTraders < FOMO_TRADERS_MIN || fomoCallouts < FOMO_CALL_OUTS_MIN) {
            try {
              const [fomoTradersRes, fomoCalloutsRes] = await Promise.all([
                fetchFomoTraders(t.address),
                fetchFomoCallouts(t.address),
              ]);
              if (fomoTradersRes) {
                fomoTraders = fomoTradersRes.count || 0;
                updateDetectedTokenFomoTraders(t.address, fomoTraders);
              }
              if (fomoCalloutsRes) {
                fomoCallouts = fomoCalloutsRes.count || 0;
                fomoCallouts1k = fomoCalloutsRes.has1kFollower ? 1 : 0;
                updateDetectedTokenFomoCallouts(t.address, fomoCallouts, fomoCallouts1k);
              }
              tradersRefreshed = true;
            } catch (err) {
              console.error('[tracker-bg] FOMO traders/callouts fetch failed:', err.message);
            }
          }
        }

        // ── Resolve fresh FOMO counts (fetch only when needed) ──
        let ft = fomoTraders;
        let fc = fomoCallouts;
        let c1k = fomoCallouts1k;
        const tradersDone = !!tracker5TradersStore.get(t.address);
        const calloutsDone = !!trackerGmgnCalloutsStore.get(t.address);
        const doubleDone = !!trackerDoubleConfirmStore.get(t.address);

        if (!tradersRefreshed) {
          if (!tradersDone && ft < FOMO_TRADERS_MIN) {
            try {
              const res = await fetchFomoTraders(t.address);
              if (res) {
                ft = res.count || 0;
                updateDetectedTokenFomoTraders(t.address, ft);
              }
            } catch (err) {
              console.error('[tracker-bg] FOMO traders fetch failed:', err.message);
            }
          }
          if (!calloutsDone && (fc < FOMO_CALL_OUTS_MIN || c1k < FOMO_CALL_OUTS_1K_MIN)) {
            try {
              const res = await fetchFomoCallouts(t.address);
              if (res) {
                fc = res.count || 0;
                c1k = res.has1kFollower ? 1 : 0;
                updateDetectedTokenFomoCallouts(t.address, fc, c1k);
              }
            } catch (err) {
              console.error('[tracker-bg] FOMO callouts fetch failed:', err.message);
            }
          }
        }

        const tradersOk = ft >= FOMO_TRADERS_MIN;
        const calloutsOk = fc >= FOMO_CALL_OUTS_MIN && c1k >= FOMO_CALL_OUTS_1K_MIN;

        // ── Both conditions met → ONE combined "doble confirmación" alert ──
        // Replaces the two separate alerts for this token (all stores get marked).
        if (tradersOk && calloutsOk && !doubleDone) {
          const msg = `⚡ <b>TRACKER · DOBLE CONFIRMACIÓN · ${ft}+ traders FOMO (≥ $500) y ${fc}+ usuarios con callouts FOMO (1 con 1k+ seguidores)</b>\n` +
            `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
            (t.name ? `Name: ${t.name}\n` : '') +
            `Address: <code>${t.address}</code>\n` +
            `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes != null ? ageMinutes + 'm' : '—'}\n` +
            trackerChannelsLine(t.address) +
            `FOMO traders: ${ft} | Callouts FOMO (usuarios distintos): ${fc} | 1k+ seguidores: ${c1k > 0 ? 'yes' : 'no'}\n` +
            `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
            `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
          console.log(`[tracker-bg] double-confirm alert: ${t.symbol || t.address.slice(0, 8)} (F:${ft} C:${fc} C1K:${c1k})`);
          sendTelegramMessage(msg).then((ok) => {
            if (ok) {
              trackerDoubleConfirmStore.set(t.address, { at: Date.now(), traders: ft, callouts: fc, callouts1k: c1k });
              // Mark the individual stores too: this token is done, no separate alerts later.
              tracker5TradersStore.set(t.address, { at: Date.now(), total: ft });
              trackerGmgnCalloutsStore.set(t.address, { at: Date.now(), callouts: fc, callouts1k: c1k });
            }
          }).catch(() => {});
        } else if (tradersOk && !tradersDone) {
          // Only the traders condition → traders alert
          const msg = `📣 <b>TRACKER · Token con ${ft}+ traders FOMO (trade ≥ $500)</b>\n` +
            `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
            (t.name ? `Name: ${t.name}\n` : '') +
            `Address: <code>${t.address}</code>\n` +
            `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes != null ? ageMinutes + 'm' : '—'}\n` +
            trackerChannelsLine(t.address) +
            `FOMO traders: ${ft}\n` +
            `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
            `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
          console.log(`[tracker-bg] FOMO traders alert: ${t.symbol || t.address.slice(0, 8)} (F:${ft})`);
          sendTelegramMessage(msg).then((ok) => {
            if (ok) tracker5TradersStore.set(t.address, { at: Date.now(), total: ft });
          }).catch(() => {});
        } else if (calloutsOk && !calloutsDone) {
          // Only the callouts condition → callouts alert
          const msg = `🔔 <b>TRACKER · Token con ${fc}+ usuarios distintos con callouts FOMO (al menos uno con 1k+ seguidores)</b>\n` +
            `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
            (t.name ? `Name: ${t.name}\n` : '') +
            `Address: <code>${t.address}</code>\n` +
            `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Age: ${ageMinutes != null ? ageMinutes + 'm' : '—'}\n` +
            trackerChannelsLine(t.address) +
            `FOMO callouts (usuarios distintos): ${fc} | 1k+ seguidores: ${c1k > 0 ? 'yes' : 'no'}\n` +
            `<a href="https://fomo.family/tokens/solana/${t.address}">FOMO</a> | ` +
            `<a href="https://gmgn.ai/sol/token/${t.address}">GMGN</a>`;
          console.log(`[tracker-bg] FOMO callouts alert: ${t.symbol || t.address.slice(0, 8)} (C:${fc} C1K:${c1k})`);
          sendTelegramMessage(msg).then((ok) => {
            if (ok) trackerGmgnCalloutsStore.set(t.address, { at: Date.now(), callouts: fc, callouts1k: c1k });
          }).catch(() => {});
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
