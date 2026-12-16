// Pulse Migrated — live feeder of Pulse trenchers.ai migrated column.
// Polls the public Pulse endpoint every 700ms, detects new tokens, sends Telegram
// notifications for new tokens and for tokens that pass trader filters
// (same conditions as Photon Graduados: Axiom >= 2 OR FOMO >= 2 OR Pump >= 3).
import { JsonStore } from './json-store.js';
import { sendTelegramMessage, formatMarketCap } from './telegram.js';

const PULSE_URL =
  'https://pulse-production.trenchers.ai/pulse/migrated?limit=60&age_max=24000&holders_min=300&pro_min=200&mcap_min=30000';

const POLL_MS = 700;          // poll Pulse endpoint every 700ms
const FETCH_TIMEOUT_MS = 10_000;

const configStore = new JsonStore('pulse_migrated_config');
const seenStore = new JsonStore('pulse_migrated_seen');        // dedup new-token notifications
const traderNotifierStore = new JsonStore('pulse_migrated_trader_notified'); // dedup trader alerts
const fiveTradersStore = new JsonStore('pulse_migrated_5traders_notified');   // dedup 5-traders alerts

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
  // Pulse desactivado: no hay llamadas a GMGN ni notificaciones de Telegram.
  return;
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
  // Pulse desactivado: no hay polling a trenchers.ai ni llenado de snapshot.
  return;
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
  // Pulse feed desactivado: no hay polling, no hay llamadas a trenchers.ai,
  // no hay llamadas a GMGN y no hay notificaciones de Telegram.
  console.log('[pulse-migrated] poller desactivado (Pulse desactivado)');
}

export function stopPulseMigratedPoller() {
  if (poller) clearInterval(poller);
  poller = null;
}

export function getPulseMigratedStatus() {
  return {
    enabled: false,
    pollMs: POLL_MS,
    trackedCount: 0,
    lastTickAt: null,
    lastError: null,
    seenCount: 0,
    traderNotifiedCount: 0,
    fiveTradersNotifiedCount: 0,
  };
}

/* ---------------- API data access ---------------- */

export function getPulseMigratedTokens() {
  return [];
}

/** Original Pulse items (same shape the external endpoint returns: an array of states). */
export function getPulseMigratedStates() {
  return [];
}
