// Pulse Migrated — live feeder of Pulse trenchers.ai migrated column.
// Polls the public Pulse endpoint every 700ms, detects new tokens, sends Telegram
// notifications for new tokens and for tokens that pass trader filters
// (same conditions as Photon Graduados: Axiom >= 2 OR FOMO >= 2 OR Pump >= 3).
import { JsonStore } from './json-store.js';
import { sendTelegramMessage, formatMarketCap } from './telegram.js';
import { fetchFomoTraders, fetchAxiomTraders, fetchPumpTraders } from './services/telegram-client.js';

const PULSE_URL =
  'https://pulse-production.trenchers.ai/pulse/migrated?limit=60&age_max=24000&holders_min=300&pro_min=200&mcap_min=30000';

const POLL_MS = 700;          // poll Pulse endpoint every 700ms
const FETCH_TIMEOUT_MS = 10_000;

const configStore = new JsonStore('pulse_migrated_config');
const seenStore = new JsonStore('pulse_migrated_seen');        // dedup new-token notifications
const traderNotifierStore = new JsonStore('pulse_migrated_trader_notified'); // dedup trader alerts
const fiveTradersStore = new JsonStore('pulse_migrated_5traders_notified');   // dedup 5-traders alerts

// Independent rule: notify once when FOMO + Axiom + Pump traders reach this total.
const FIVE_TRADERS_MIN = 5;
// Pump traders only count up to this cap toward the 5-traders total.
const PUMP_TRADERS_CAP = 2;
// Independent alert when Axiom traders reach this count.
const AXIOM_TRADERS_MIN = 4;
// The "Nuevo token en Pulse Migrated" alert is OFF: the feed lists dozens of tokens
// and it flooded the chat. Tokens are still marked as seen while it is off, so
// flipping this to true only alerts for tokens that appear after that moment.
const NOTIFY_NEW_TOKENS = false;
// The "Pulse token con traders" alert is OFF too (same flooding problem).
// Tokens are still marked as notified while it is off, so re-enabling only
// alerts for tokens that cross the condition afterwards.
const NOTIFY_TRADER_ALERTS = false;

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

function wasFiveTradersNotified(address) {
  return Boolean(fiveTradersStore.get(address));
}

function markFiveTradersNotified(address, total) {
  fiveTradersStore.set(address, { at: Date.now(), total });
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
  if (!NOTIFY_NEW_TOKENS) return;
  const msg = `🪙 <b>Nuevo token en Pulse Migrated</b>\n` +
    `Symbol: ${t.symbol || t.mint.slice(0, 8)}\n` +
    (t.name ? `Name: ${t.name}\n` : '') +
    `Address: <code>${t.mint}</code>\n` +
    `MC: ${formatMarketCap(t.market_cap_usd || 0)} | Holders: ${t.holder_count || 0}\n` +
    `Source: ${t.source || '—'} | Phase: ${t.phase || '—'}\n` +
    `Migrated: ${formatTime(t.migrated_at)}\n` +
    `<a href="https://fomo.family/tokens/solana/${t.mint}">FOMO</a> | ` +
    `<a href="https://gmgn.ai/sol/token/${t.mint}">GMGN</a>`;
  await sendTelegramMessage(msg).catch(() => {});
}

/* ---------------- trader notifier (same conditions as Photon Graduados) ---------------- */

async function checkPulseTraders() {
  const config = getPulseMigratedConfig();
  if (config.enabled === false) return;

  // Read the shared in-memory snapshot instead of hitting the Pulse endpoint again.
  for (const { raw: t } of tracked.values()) {
    if (!t?.mint) continue;
    // Both rules have their own dedup: a token already notified by the traders
    // rule can still fire the independent 5-traders rule (and vice versa).
    const traderDone = wasTraderNotified(t.mint);
    const fiveDone = wasFiveTradersNotified(t.mint);
    if (traderDone && fiveDone) continue;

    try {
      const [fomoRes, axiomRes, pumpRes] = await Promise.all([
        fetchFomoTraders(t.mint),
        fetchAxiomTraders(t.mint),
        fetchPumpTraders(t.mint),
      ]);
      const fomoTraders = fomoRes?.count || 0;
      const axiomTraders = axiomRes?.count || 0;
      const pumpTraders = pumpRes?.count || 0;
      const pumpCounted = Math.min(pumpTraders, PUMP_TRADERS_CAP);
      const total = fomoTraders + axiomTraders + pumpCounted;

      // Same conditions as Photon Graduados:
      // Axiom >= 2 OR FOMO >= 2 OR Pump >= 3
      const passes = (axiomTraders >= 2) || (fomoTraders >= 2) || (pumpTraders >= 3);

      if (passes && !traderDone) {
        markTraderNotified(t.mint);
        if (NOTIFY_TRADER_ALERTS) {
          const msg = `🚀 <b>Pulse token con traders</b>\n` +
          `Symbol: ${t.symbol || t.mint.slice(0, 8)}\n` +
          (t.name ? `Name: ${t.name}\n` : '') +
          `Address: <code>${t.mint}</code>\n` +
          `MC: ${formatMarketCap(t.market_cap_usd || 0)} | Holders: ${t.holder_count || 0}\n` +
          `Traders: FOMO ${fomoTraders} | Axiom ${axiomTraders} | Pump ${pumpTraders}\n` +
          `Migrated: ${minsAgo(t.migrated_at) != null ? minsAgo(t.migrated_at) + 'm ago' : 'unknown'}\n` +
          `<a href="https://fomo.family/tokens/solana/${t.mint}">FOMO</a> | ` +
          `<a href="https://gmgn.ai/sol/token/${t.mint}">GMGN</a>`;
        await sendTelegramMessage(msg).catch(() => {});
        }
      }

      // Independent rule: Axiom traders >= 4.
      if (axiomTraders >= AXIOM_TRADERS_MIN && !fiveDone) {
        markFiveTradersNotified(t.mint, axiomTraders);
        const msg = `📣 <b>PULSE · Token con ${AXIOM_TRADERS_MIN}+ traders Axiom</b>\n` +
          `Symbol: ${t.symbol || t.mint.slice(0, 8)}\n` +
          (t.name ? `Name: ${t.name}\n` : '') +
          `Address: <code>${t.mint}</code>\n` +
          `MC: ${formatMarketCap(t.market_cap_usd || 0)} | Holders: ${t.holder_count || 0}\n` +
          `Traders: Axiom ${axiomTraders}\n` +
          `Migrated: ${minsAgo(t.migrated_at) != null ? minsAgo(t.migrated_at) + 'm ago' : 'unknown'}\n` +
          `<a href="https://fomo.family/tokens/solana/${t.mint}">FOMO</a> | ` +
          `<a href="https://gmgn.ai/sol/token/${t.mint}">GMGN</a>`;
        await sendTelegramMessage(msg).catch(() => {});
      }
    } catch (err) {
      console.error('[pulse-traders] check failed for', t.mint.slice(0, 8), err.message);
    }
  }
}

/* ---------------- tracked tokens (in-memory) ---------------- */

// Single source of truth for the Pulse feed: the server polls trenchers.ai once
// every POLL_MS and every consumer (HTTP API + Telegram notifier) reads from here,
// so the external endpoint is hit exactly once per tick.
let tracked = new Map(); // address -> { ...normalized fields, raw: <original Pulse item> }
let lastTickAt = null;
let lastError = null;

/* ---------------- poller tick ---------------- */

async function pulseTick() {
  const config = getPulseMigratedConfig();
  if (config.enabled === false) return;

  try {
    const data = await fetchPulseMigrated();
    const states = data.states ?? [];

    // Rebuild the snapshot so it matches exactly what the external feed returns
    // (the feed is capped at limit=60; tokens that left it disappear here too).
    const next = new Map();
    for (const t of states) {
      if (!t.mint) continue;
      if (!wasSeen(t.mint)) {
        await notifyNewToken(t);
      }
      next.set(t.mint, {
        address: t.mint,
        chainId: 'solana',
        symbol: t.symbol || null,
        name: t.name || null,
        logo: t.image_url || null,
        marketCap: t.market_cap_usd || null,
        holders: t.holder_count || 0,
        buys: t.buy_count || 0,
        sells: t.sell_count || 0,
        volume: t.volume_24h_usd || 0,
        createdAt: t.created_at || null,
        firstSeenAt: t.migrated_at || t.created_at || null,
        lastSeenAt: t.last_updated || t.detected_at || null,
        visible: true,
        source: t.source || 'pulse',
        sourceName: t.name || null,
        raw: t,
      });
    }
    tracked = next;
    lastTickAt = Date.now();
    lastError = null;
  } catch (err) {
    lastError = err.message;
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
  setInterval(traderPollTick, 5000);
  void traderPollTick();

  console.log('[pulse-migrated] poller started (700ms tick)');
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
    trackedCount: tracked.size,
    lastTickAt,
    lastError,
    seenCount: Object.keys(seenStore.getAll()).length,
    traderNotifiedCount: Object.keys(traderNotifierStore.getAll()).length,
    fiveTradersNotifiedCount: Object.keys(fiveTradersStore.getAll()).length,
  };
}

/* ---------------- API data access ---------------- */

export function getPulseMigratedTokens() {
  return [...tracked.values()].slice().sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0));
}

/** Original Pulse items (same shape the external endpoint returns: an array of states). */
export function getPulseMigratedStates() {
  return [...tracked.values()]
    .map((t) => t.raw)
    .filter(Boolean)
    .sort((a, b) => new Date(b.migrated_at || b.detected_at || 0) - new Date(a.migrated_at || a.detected_at || 0));
}
