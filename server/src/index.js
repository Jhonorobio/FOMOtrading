/**
 * Paper Terminal — self-hosted server.
 * Exposes the HTTP API consumed by the Chrome extension (and, in the future, an Expo app).
 * Runs on $PORT (default 3001). Data lives in server/data/paper.db (SQLite via sql.js).
 */
import express from 'express';
import cors from 'cors';

import './env.js';
import { signSession, getSessionUser, deleteSession, createSession, verifyAccessCode, ensurePersonalUser } from './auth.js';
import { initDb, get, flushDb, getTelegramMessages, getTelegramChats, getTelegramMessageCount, getDetectedTokens, getDetectedTokenCount, clearDetectedTokens, deleteDetectedTokensBelowMc, deleteDetectedTokenByAddress, updateDetectedTokenHighestMc, updateDetectedTokenCallouts, updateDetectedTokenVolume, updateDetectedTokenFomoHolders, isTrackerTokenNotified, markTrackerTokenNotified, getTrackedTokens, markTokenFiltered, deleteTrackedTokensBelowMc } from './db.js';
import {
  getOrCreateAccount, startAccount, resetAccount, placeTrade, closePosition,
  getPortfolio, getTrades, getClosedTrades, exportUserData, updateProfile,
  recordConsent, deleteAccountAndData,
} from './trading.js';
import { fetchQuote, fetchTokenLogo, fetchQuotesBatch, telemetryAuthStatus, invalidateAccessToken } from './market-data.js';
import { setDirectAccessToken, hasCredentials } from './services/telemetry-auth.js';
import { setProxyUrl, proxyStatus } from './http-client.js';
import { getTopHoldersBatch } from './mobula-http.js';
import { startTelegramClient, stopTelegramClient, getTelegramClientStatus, fetchCallouts } from './services/telegram-client.js';
import { sendTelegramMessage, formatMarketCap } from './telegram.js';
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
      return !(t.marketCapUsd != null && t.marketCapUsd < threshold) && !(t.ageMinutes != null && t.ageMinutes > 120) && ((t.calloutFomo || 0) >= 8 && (t.calloutAxiom || 0) >= 3 && (t.fomoHolders || 0) >= 30);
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
    // Fetch live FOMO holders for all tracked tokens
    let holdersMapAll = {};
    if (addresses.length > 0) {
      try {
        holdersMapAll = await getTopHoldersBatch(addresses.map((a) => ({ address: a, networkId: 1399811149 })));
      } catch (err) {
        console.error('[api/tracker/all] holders fetch failed:', err.message);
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
      if (q?.volume24hUsd != null) updateDetectedTokenVolume(t.address, q.volume24hUsd);
      if (holdersMapAll[t.address] != null) updateDetectedTokenFomoHolders(t.address, Number(holdersMapAll[t.address]));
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
        fomoHolders: holdersMapAll[t.address] != null ? Number(holdersMapAll[t.address]) : (t.fomoHolders ?? null),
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
          `MK: ${formatMarketCap(t.marketCapUsd)} | Vol24h: ${formatMarketCap(t.volume24hUsd)} | Age: ${t.ageMinutes != null ? t.ageMinutes + 'm' : '—'}\n` +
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
    // Fetch live FOMO holders for all tracked tokens
    let holdersMapFiltered = {};
    if (addresses.length > 0) {
      try {
        holdersMapFiltered = await getTopHoldersBatch(addresses.map((a) => ({ address: a, networkId: 1399811149 })));
      } catch (err) {
        console.error('[api/tracker/filtered] holders fetch failed:', err.message);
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
      if (q?.volume24hUsd != null) updateDetectedTokenVolume(t.address, q.volume24hUsd);
      if (holdersMapFiltered[t.address] != null) updateDetectedTokenFomoHolders(t.address, Number(holdersMapFiltered[t.address]));
      const createdAt = q?.createdAt || t.createdAt || null;
      let ageMinutes = t.ageMinutes ?? null;
      if (createdAt) {
        const createdMs = new Date(createdAt).getTime();
        if (Number.isFinite(createdMs) && createdMs > 0) {
          ageMinutes = Math.round((Date.now() - createdMs) / 60000);
        }
      }
      // Filter: age <= 300 min (5h) AND (calloutFomo >= 8 AND calloutAxiom >= 3 AND fomoHolders >= 30)
      if (ageMinutes != null && ageMinutes > 300) return null;
      if ((t.calloutFomo || 0) < 8 || (t.calloutAxiom || 0) < 3 || (t.fomoHolders || 0) < 30) return null;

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
        fomoHolders: holdersMapFiltered[t.address] != null ? Number(holdersMapFiltered[t.address]) : (t.fomoHolders ?? null),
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

  // Photon Graduados (memescope col3): poller con sus propios filtros y su propio
  // proxy — feed nuevo para la pestaña Photon de app y extensión + Telegram.
  startPhotonGradsPoller();

  // Tracker background job: check tracked tokens for filter criteria every 10s
  // When a token passes filters (age <= 120min, MC >= $5k, FOMO >= 8 AND Axiom >= 3 AND holders >= 30),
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

        // Check if token passes filters (age <= 120min, FOMO >= 8 or Axiom >= 5)
        if (ageMinutes != null && ageMinutes <= 120) {
          // Re-fetch callouts if needed
          let calloutFomo = t.calloutFomo || 0;
          let calloutAxiom = t.calloutAxiom || 0;
          if (calloutFomo < 8 || calloutAxiom < 3) {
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

          // Fetch FOMO holders (always update, every 10s)
          try {
            const holdersResult = await getTopHoldersBatch([{ address: t.address, networkId: 1399811149 }]);
            const count = holdersResult[t.address];
            if (count != null) {
              t.fomoHolders = Number(count);
              updateDetectedTokenFomoHolders(t.address, t.fomoHolders);
            }
          } catch (err) {
            console.error('[tracker-bg] FOMO holders fetch failed:', err.message);
          }

          if (calloutFomo >= 8 && calloutAxiom >= 3 && (t.fomoHolders || 0) >= 30) {
            // Mark as filtered
            markTokenFiltered(t.address);
            console.log(`[tracker-bg] Token filtered: ${t.symbol || t.address.slice(0, 8)} (FOMO: ${calloutFomo}, Axiom: ${calloutAxiom})`);

            // Send Telegram notification (dedup 24h)
            if (!isTrackerTokenNotified(t.address)) {
              const msg = `🔔 <b>Token filtrado en Tracker</b>\n` +
                `Symbol: ${t.symbol || t.address.slice(0, 8)}\n` +
                (t.name ? `Name: ${t.name}\n` : '') +
                `Address: <code>${t.address}</code>\n` +
                `MK: ${formatMarketCap(liveMc || t.marketCapUsd)} | Vol24h: ${formatMarketCap(q?.volume24hUsd ?? t.volume24hUsd)} | Age: ${ageMinutes}m\n` +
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

    // Update FOMO holders for already-filtered tokens (every cycle)
    try {
      const filteredTracked = getTrackedTokens(true);
      if (filteredTracked.length > 0) {
        const filteredAddresses = [...new Set(filteredTracked.map((t) => t.address).filter(Boolean))];
        const filteredHoldersMap = await getTopHoldersBatch(filteredAddresses.map((a) => ({ address: a, networkId: 1399811149 })));
        for (const t of filteredTracked) {
          const count = filteredHoldersMap[t.address];
          if (count != null) {
            updateDetectedTokenFomoHolders(t.address, Number(count));
          }
        }
      }
    } catch (err) {
      console.error('[tracker-bg] filtered holders fetch failed:', err.message);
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
