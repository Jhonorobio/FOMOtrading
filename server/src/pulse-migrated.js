// Pulse Migrated — live feeder of Pulse trenchers.ai migrated column.
// Polls the public Pulse endpoint every 5s, detects new tokens, sends Telegram
// notifications for new tokens and for tokens that pass trader filters
// (same conditions as Photon Graduados: Axiom >= 2 OR FOMO >= 2 OR Pump >= 3).
import { JsonStore } from './json-store.js';
import { sendTelegramMessage, formatMarketCap } from './telegram.js';
import { fetchFomoTraders, fetchAxiomTraders, fetchPumpTraders } from './services/telegram-client.js';

const PULSE_URL =
  'https://pulse-production.trenchers.ai/pulse/migrated?limit=60&age_max=24000&pro_min=30&mcap_min=30000';

const POLL_MS = 5000;          // poll Pulse endpoint every 5s
const FETCH_TIMEOUT_MS = 10_000;

const configStore = new JsonStore('pulse_migrated_config');
const seenStore = new JsonStore('pulse_migrated_seen');        // dedup new-token notifications
const traderNotifierStore = new JsonStore('pulse_migrated_trader_notified'); // dedup trader alerts

let poller = null;
let inflight = null;
let enabled = true;

/* ---------------- config ---------------- */

export function getPulseMigratedConfig() {
  const stored = configStore.get('global') ?? {};
  return {
    enabled: stored.enabled !== false,
    updated_at: stored.updated_at ?? null,
  };
}

export function setPulseMigratedConfig(raw) {
  const stored = { ...(configStore.get('global') ?? {}) };
  if (raw && typeof raw === 'object') {
    if (raw.enabled != null) stored.enabled = raw.enabled !== false;
  }
  stored.updated_at = new Date().toISOString();
  configStore.set('global', stored);
  return getPulseMigratedConfig();
}

/* ---------------- helpers ---------------- */

function wasSeen(address) {
  return Boolean(seenStore.get(address));
}

function markSeen(address, token) {
  seenStore.set(address, { at: Date.now(), symbol: token.symbol ?? null, firstSeenAt: Date.now() });
}

function wasTraderNotified(address) {
  return Boolean(traderNotifierStore.get(address));
}

function markTraderNotified(address) {
  traderNotifierStore.set(address, { at: Date.now() });
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' }) + ' ' +
    d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

function minsAgo(ts) {
  if (!ts) return null;
  return Math.round((Date.now() - new Date(ts).getTime()) / 60000);
}

/* ---------------- fetch Pulse endpoint ---------------- */

async function fetchPulseMigrated() {
  const resp = await fetch(PULSE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`HTTP_${resp.status}`);
  return resp.json();
}

/* ---------------- new-token notification ---------------- */

async function notifyNewToken(t) {
  markSeen(t.mint, t);
  const msg = `🪙 <b>Nuevo token en Pulse Migrated</b>\n` +
    `Symbol: ${t.symbol || t.mint.slice(0, 8)}\n` +
    (t.name ? `Name: ${t.name}\n` : '') +
    `Address: <code>${t.mint}</code>\n` +
    `MC: ${formatMarketCap(t.market_cap_usd || 0)} | Holders: ${t.holder_count || 0}\n` +
    `Source: ${t.source || '—'} | Phase: ${t.phase || '—'}\n` +
    `Migrated: ${formatTime(t.migrated_at)}\n` +
    `<a href="https://dexscreener.com/solana/${t.main_pool || t.mint}">DEX</a> | ` +
    `<a href="https://fomo.family/tokens/solana/${t.mint}">FOMO</a>`;
  await sendTelegramMessage(msg).catch(() => {});
}

/* ---------------- trader notifier (same conditions as Photon Graduados) ---------------- */

async function checkPulseTraders() {
  const config = getPulseMigratedConfig();
  if (config.enabled === false) return;

  // Re-fetch Pulse to get current token list
  let data;
  try {
    data = await fetchPulseMigrated();
  } catch (err) {
    console.error('[pulse-traders] fetch failed:', err.message);
    return;
  }

  const states = data.states ?? [];
  for (const t of states) {
    if (!t.mint) continue;
    if (wasTraderNotified(t.mint)) continue;

    try {
      const [fomoRes, axiomRes, pumpRes] = await Promise.all([
        fetchFomoTraders(t.mint),
        fetchAxiomTraders(t.mint),
        fetchPumpTraders(t.mint),
      ]);
      const fomoTraders = fomoRes?.count || 0;
      const axiomTraders = axiomRes?.count || 0;
      const pumpTraders = pumpRes?.count || 0;

      // Same conditions as Photon Graduados:
      // Axiom >= 2 OR FOMO >= 2 OR Pump >= 3
      const passes = (axiomTraders >= 2) || (fomoTraders >= 2) || (pumpTraders >= 3);

      if (passes) {
        markTraderNotified(t.mint);
        const msg = `🚀 <b>Pulse token con traders</b>\n` +
          `Symbol: ${t.symbol || t.mint.slice(0, 8)}\n` +
          (t.name ? `Name: ${t.name}\n` : '') +
          `Address: <code>${t.mint}</code>\n` +
          `MC: ${formatMarketCap(t.market_cap_usd || 0)} | Holders: ${t.holder_count || 0}\n` +
          `Traders: FOMO ${fomoTraders} | Axiom ${axiomTraders} | Pump ${pumpTraders}\n` +
          `Migrated: ${minsAgo(t.migrated_at) != null ? minsAgo(t.migrated_at) + 'm ago' : 'unknown'}\n` +
          `<a href="https://dexscreener.com/solana/${t.main_pool || t.mint}">DEX</a> | ` +
          `<a href="https://gmgn.ai/sol/token/${t.mint}">GMGN</a> | ` +
          `<a href="https://fomo.family/tokens/solana/${t.mint}">FOMO</a>`;
        await sendTelegramMessage(msg).catch(() => {});
      }
    } catch (err) {
      console.error('[pulse-traders] check failed for', t.mint.slice(0, 8), err.message);
    }
  }
}

/* ---------------- poller tick ---------------- */

async function pulseTick() {
  const config = getPulseMigratedConfig();
  if (config.enabled === false) return;

  try {
    const data = await fetchPulseMigrated();
    const states = data.states ?? [];

    for (const t of states) {
      if (!t.mint) continue;
      if (!wasSeen(t.mint)) {
        await notifyNewToken(t);
      }
    }
  } catch (err) {
    console.error('[pulse-migrated] tick error:', err.message);
  }
}

function pollTick() {
  try {
    if (inflight) return;
    inflight = pulseTick()
      .catch((err) => {
        console.error('[pulse-migrated] poll error:', err.message ?? err);
      })
      .finally(() => {
        inflight = null;
      });
  } catch {
    /* the timer must never crash */
  }
}

/* ---------------- trader notifier tick (every 5s) ---------------- */

function traderPollTick() {
  try {
    if (inflight) return;
    inflight = checkPulseTraders()
      .catch((err) => {
        console.error('[pulse-traders] poll error:', err.message ?? err);
      })
      .finally(() => {
        inflight = null;
      });
  } catch {
    /* the timer must never crash */
  }
}

/* ---------------- start ---------------- */

export function startPulseMigratedPoller() {
  if (poller) return;
  poller = setInterval(pollTick, POLL_MS);
  void pulseTick();

  // Trader notifier: same 5s cadence as Photon Graduados
  setInterval(traderPollTick, POLL_MS);
  void traderPollTick();

  console.log('[pulse-migrated] poller started (5s tick)');
  console.log('[pulse-migrated] trader notifier started (5s tick)');
}

export function stopPulseMigratedPoller() {
  if (poller) clearInterval(poller);
  poller = null;
}

export function getPulseMigratedStatus() {
  return {
    enabled: getPulseMigratedConfig().enabled,
    pollMs: POLL_MS,
    seenCount: Object.keys(seenStore.getAll()).length,
    traderNotifiedCount: Object.keys(traderNotifierStore.getAll()).length,
  };
}
