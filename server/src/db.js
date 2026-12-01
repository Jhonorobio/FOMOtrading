import initSqlJs from 'sql.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = join(process.cwd(), 'data');
const DB_PATH = join(DATA_DIR, 'paper.db');

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

let SQL;
let db;
let initialized = false;

const SCHEMA = `
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT,
    photo_url TEXT,
    google_sub TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT UNIQUE NOT NULL REFERENCES users(id),
    cash_balance REAL NOT NULL DEFAULT 0,
    starting_balance REAL NOT NULL DEFAULT 0,
    needs_setup INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS positions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    chain_id TEXT NOT NULL,
    address TEXT NOT NULL,
    symbol TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 0,
    average_entry_price REAL NOT NULL DEFAULT 0,
    cost_basis REAL NOT NULL DEFAULT 0,
    entry_market_cap_usd REAL,
    opened_at INTEGER NOT NULL,
    cycle_id TEXT NOT NULL,
    UNIQUE(account_id, chain_id, address)
  );

  CREATE TABLE IF NOT EXISTS trades (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    chain_id TEXT NOT NULL,
    address TEXT NOT NULL,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    quantity REAL NOT NULL,
    execution_price REAL NOT NULL,
    market_price REAL NOT NULL,
    requested_value_usd REAL NOT NULL,
    fee_usd REAL NOT NULL DEFAULT 0,
    slippage_usd REAL NOT NULL DEFAULT 0,
    cash_after REAL NOT NULL,
    liquidity_usd REAL,
    market_cap_usd REAL,
    status TEXT NOT NULL DEFAULT 'open',
    timestamp INTEGER NOT NULL,
    total_usd REAL NOT NULL,
    cycle_id TEXT,
    client_request_id TEXT UNIQUE
  );

  CREATE TABLE IF NOT EXISTS closed_trades (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    chain_id TEXT NOT NULL,
    address TEXT NOT NULL,
    symbol TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL NOT NULL,
    entry_market_cap_usd REAL,
    exit_market_cap_usd REAL,
    position_size_usd REAL NOT NULL,
    proceeds_usd REAL NOT NULL,
    fees_usd REAL NOT NULL DEFAULT 0,
    realized_pnl_usd REAL NOT NULL,
    return_pct REAL NOT NULL,
    buy_count INTEGER NOT NULL DEFAULT 0,
    sell_count INTEGER NOT NULL DEFAULT 0,
    hold_ms INTEGER NOT NULL DEFAULT 0,
    entry_time INTEGER NOT NULL,
    exit_time INTEGER NOT NULL,
    cycle_id TEXT,
    asset_id TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS profiles (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    display_name TEXT,
    photo_url TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS graduated_tokens (
    address TEXT PRIMARY KEY,
    chain_id TEXT NOT NULL DEFAULT 'solana',
    symbol TEXT NOT NULL,
    name TEXT,
    market_cap_usd REAL,
    liquidity_usd REAL,
    holders INTEGER,
    security_score INTEGER,
    created_at INTEGER,
    source TEXT DEFAULT 'mobula',
    logo TEXT,
    pool_address TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notified_graduated_tokens (
    address TEXT PRIMARY KEY,
    notified_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS telegram_messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    chat_title TEXT,
    sender_id TEXT,
    sender_name TEXT,
    message_text TEXT,
    message_date INTEGER NOT NULL,
    has_media INTEGER NOT NULL DEFAULT 0,
    media_type TEXT,
    raw_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tg_messages_chat ON telegram_messages(chat_id);
  CREATE INDEX IF NOT EXISTS idx_tg_messages_date ON telegram_messages(message_date DESC);

  CREATE TABLE IF NOT EXISTS telegram_detected_tokens (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    chat_title TEXT,
    address TEXT NOT NULL,
    symbol TEXT,
    name TEXT,
    market_cap_usd REAL,
    price_usd REAL,
    volume_24h_usd REAL,
    logo TEXT,
    axiom_callouts INTEGER DEFAULT 0,
    axiom_callers TEXT,
    callout_fomo INTEGER DEFAULT 0,
    callout_axiom INTEGER DEFAULT 0,
    callout_twitter INTEGER DEFAULT 0,
    callout_twitter_10k INTEGER DEFAULT 0,
    fomo_traders INTEGER DEFAULT 0,
    tracked INTEGER DEFAULT 0,
    filtered INTEGER DEFAULT 0,
    filtered_at INTEGER,
    kol_traders INTEGER DEFAULT 0,
    community_callouts INTEGER DEFAULT 0,
    pump_traders INTEGER DEFAULT 0,
    axiom_traders INTEGER DEFAULT 0,
    fomo_holders INTEGER,
    age_minutes INTEGER,
    created_at TEXT,
    entry_market_cap_usd REAL,
    highest_market_cap_usd REAL,
    detected_at INTEGER NOT NULL,
    UNIQUE(message_id, address)
  );

  CREATE TABLE IF NOT EXISTS notified_telegram_tokens (
    address TEXT PRIMARY KEY,
    notified_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notified_tracker_tokens (
    address TEXT PRIMARY KEY,
    notified_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tg_detected_chat ON telegram_detected_tokens(chat_id);
  CREATE INDEX IF NOT EXISTS idx_tg_detected_date ON telegram_detected_tokens(detected_at DESC);
`;

export async function initDb() {
  SQL = await initSqlJs();
  if (existsSync(DB_PATH)) {
    try {
      db = new SQL.Database(readFileSync(DB_PATH));
    } catch {
      db = new SQL.Database();
    }
  } else {
    db = new SQL.Database();
  }
  db.exec(SCHEMA);

  initialized = true;

  // Migración: agregar columnas faltantes a tablas existentes (CREATE TABLE IF NOT EXISTS
  // no las añade si la tabla ya fue creada con un esquema anterior).
  migrate();

  return db;
}

function colNames(table) {
  const rows = all(`PRAGMA table_info(${table})`);
  return rows.map((r) => r.name);
}

function migrate() {
  // accounts necesita updated_at (usado por trading.js: getAccount, placeTrade, closePosition...)
  if (!colNames('accounts').includes('updated_at')) {
    exec('ALTER TABLE accounts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
  }
  // positions también se lee/actualiza con updated_at en trading.js
  if (!colNames('positions').includes('updated_at')) {
    exec('ALTER TABLE positions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
  }
  // profiles ya lo define en el SCHEMA, pero por si acaso tablas preexistentes
  if (!colNames('profiles').includes('updated_at')) {
    exec('ALTER TABLE profiles ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
  }
  // telegram_detected_tokens: agregar columnas nuevas (logo, axiom_callouts, axiom_callers)
  if (colNames('telegram_detected_tokens').length > 0) {
    if (!colNames('telegram_detected_tokens').includes('logo')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN logo TEXT');
    }
    if (!colNames('telegram_detected_tokens').includes('axiom_callouts')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN axiom_callouts INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('axiom_callers')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN axiom_callers TEXT');
    }
    if (!colNames('telegram_detected_tokens').includes('fomo_traders')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN fomo_traders INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('kol_traders')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN kol_traders INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('community_callouts')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN community_callouts INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('pump_traders')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN pump_traders INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('axiom_traders')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN axiom_traders INTEGER DEFAULT 0');
    }
    for (const col of ['callout_fomo', 'callout_axiom', 'callout_twitter']) {
      if (!colNames('telegram_detected_tokens').includes(col)) {
        exec(`ALTER TABLE telegram_detected_tokens ADD COLUMN ${col} INTEGER DEFAULT 0`);
      }
    }
    if (!colNames('telegram_detected_tokens').includes('callout_twitter_10k')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN callout_twitter_10k INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('tracked')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN tracked INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('filtered')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN filtered INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('filtered_at')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN filtered_at INTEGER');
    }
    // Set tracked = 1 for tokens from tracked channels
    exec("UPDATE telegram_detected_tokens SET tracked = 1 WHERE chat_id IN ('2270552242', '2589360530', '-1002270552242', '-1002589360530') OR REPLACE(chat_id, '-100', '') IN ('2270552242', '2589360530')");
    if (!colNames('telegram_detected_tokens').includes('fomo_holders')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN fomo_holders INTEGER');
    }
    for (const col of ['callout_fomo', 'callout_axiom', 'callout_twitter']) {
      if (!colNames('telegram_detected_tokens').includes(col)) {
        exec(`ALTER TABLE telegram_detected_tokens ADD COLUMN ${col} INTEGER DEFAULT 0`);
      }
    }
    if (!colNames('telegram_detected_tokens').includes('callout_twitter_10k')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN callout_twitter_10k INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('tracked')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN tracked INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('filtered')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN filtered INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('filtered_at')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN filtered_at INTEGER');
    }
    // Set tracked = 1 for tokens from tracked channels
    exec("UPDATE telegram_detected_tokens SET tracked = 1 WHERE chat_id IN ('2270552242', '2589360530', '-1002270552242', '-1002589360530') OR REPLACE(chat_id, '-100', '') IN ('2270552242', '2589360530')");
    if (!colNames('telegram_detected_tokens').includes('age_minutes')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN age_minutes INTEGER');
    }
    if (!colNames('telegram_detected_tokens').includes('created_at')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN created_at TEXT');
    }
    if (!colNames('telegram_detected_tokens').includes('volume_24h_usd')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN volume_24h_usd REAL');
    }
    if (!colNames('telegram_detected_tokens').includes('entry_market_cap_usd')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN entry_market_cap_usd REAL');
    }
    if (!colNames('telegram_detected_tokens').includes('highest_market_cap_usd')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN highest_market_cap_usd REAL');
    }
  }
}

function requireDb() {
  if (!initialized || !db) throw new Error('Database not initialized');
  return db;
}

let dirty = false;

function saveDb() {
  try {
    if (!db) return;
    writeFileSync(DB_PATH, Buffer.from(db.export()));
    dirty = false;
  } catch (err) {
    console.error('[db] failed to persist', err);
  }
}

setInterval(saveDb, 30000);
process.on('exit', () => saveDb());
process.on('SIGINT', () => { saveDb(); process.exit(0); });
process.on('SIGTERM', () => { saveDb(); process.exit(0); });

/** Embed bind parameters into SQL safely (values are server-controlled, but we still escape quotes). */
function embedParam(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return String(v);
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function embedParams(sql, params) {
  let i = 0;
  return sql.replace(/\?/g, () => embedParam(params[i++]));
}

function rowsToObjects(columns, values) {
  return values.map((row) => {
    const obj = {};
    for (let i = 0; i < columns.length; i++) obj[columns[i]] = row[i];
    return obj;
  });
}

export function run(sql, params = []) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare(sql);
  const info = stmt.run(params);
  stmt.free();
  return info;
}

export function all(sql, params = []) {
  const d = requireDb();
  const result = d.exec(embedParams(sql, params));
  if (!result || !result.length) return [];
  return rowsToObjects(result[0].columns, result[0].values);
}

export function get(sql, params = []) {
  const rows = all(sql, params);
  return rows.length ? rows[0] : null;
}

export function exec(sql) {
  const d = requireDb();
  d.exec(sql);
  dirty = true;
}

/* ---------------- graduated tokens (server-cached discovery list) ---------------- */

export function getGraduatedTokens() {
  const rows = all('SELECT * FROM graduated_tokens ORDER BY created_at DESC');
  return rows.map((r) => ({
    address: r.address,
    chainId: r.chain_id,
    symbol: r.symbol,
    name: r.name,
    marketCap: r.market_cap_usd,
    liquidity: r.liquidity_usd,
    holders: r.holders,
    securityScore: r.security_score,
    createdAt: r.created_at != null ? new Date(r.created_at).toISOString() : null,
    source: r.source,
    logo: r.logo,
    poolAddress: r.pool_address,
  }));
}

export function saveGraduatedTokens(tokens) {
  const d = requireDb();
  dirty = true;
  const now = Date.now();
  const stmt = d.prepare(
    'INSERT OR REPLACE INTO graduated_tokens (address, chain_id, symbol, name, market_cap_usd, liquidity_usd, holders, security_score, created_at, source, logo, pool_address, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const t of tokens || []) {
    stmt.run([
      t.address,
      t.chainId || 'solana',
      t.symbol,
      t.name || null,
      t.marketCap ?? null,
      t.liquidity ?? null,
      t.holders ?? null,
      t.securityScore ?? null,
      t.createdAt ? new Date(t.createdAt).getTime() : null,
      t.source || 'mobula',
      t.logo || null,
      t.poolAddress || null,
      now,
    ]);
  }
  stmt.free();
  return tokens ? tokens.length : 0;
}

export function removeStaleGraduatedTokens(validAddresses) {
  const d = requireDb();
  dirty = true;
  const addrList = validAddresses || [];
  if (addrList.length === 0) {
    // Si no hay direcciones válidas, borrar todo
    d.exec('DELETE FROM graduated_tokens');
    return 0;
  }
  // Construir una lista de placeholders para la cláusula NOT IN
  const placeholders = addrList.map(() => '?').join(',');
  const stmt = d.prepare(
    `DELETE FROM graduated_tokens WHERE address NOT IN (${placeholders})`
  );
  const info = stmt.run(addrList);
  stmt.free();
  return info.changes;
}

/* ---------------- notificaciones de Graduados (una sola vez por token) ---------------- */

/** Devuelve el subconjunto de addresses que ya fue notificado por Telegram alguna vez. */
export function getNotifiedGraduatedAddresses(addresses) {
  const addrList = addresses || [];
  if (!addrList.length) return new Set();
  const placeholders = addrList.map(() => '?').join(',');
  const rows = all(
    `SELECT address FROM notified_graduated_tokens WHERE address IN (${placeholders})`,
    addrList
  );
  return new Set(rows.map((r) => r.address));
}

/** Marca addresses como notificadas (idempotente, persistente entre reinicios). */
export function markGraduatedTokensNotified(addresses) {
  const d = requireDb();
  const now = Date.now();
  const stmt = d.prepare('INSERT OR IGNORE INTO notified_graduated_tokens (address, notified_at) VALUES (?, ?)');
  for (const a of addresses || []) stmt.run([a, now]);
  stmt.free();
  dirty = true;
  return (addresses || []).length;
}

/** Borra del registro de notificados las filas más viejas que maxAgeMs (TTL del .env). */
export function clearOldNotifiedGraduatedTokens(maxAgeMs) {
  const d = requireDb();
  const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
  const stmt = d.prepare('DELETE FROM notified_graduated_tokens WHERE notified_at < ?');
  const info = stmt.run([cutoff]);
  stmt.free();
  dirty = true;
  return info.changes;
}

/** Desmarca addresses del registro de notificados (rollback si el envío a Telegram falló). */
export function deleteNotifiedGraduatedTokens(addresses) {
  const d = requireDb();
  const stmt = d.prepare('DELETE FROM notified_graduated_tokens WHERE address = ?');
  for (const a of addresses || []) stmt.run([a]);
  stmt.free();
  dirty = true;
  return (addresses || []).length;
}

/* ---------------- telegram messages (captured from channels) ---------------- */

export function saveTelegramMessage(msg) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare(
    'INSERT OR IGNORE INTO telegram_messages (id, chat_id, chat_title, sender_id, sender_name, message_text, message_date, has_media, media_type, raw_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  stmt.run([
    msg.id,
    msg.chatId,
    msg.chatTitle || null,
    msg.senderId || null,
    msg.senderName || null,
    msg.text || null,
    msg.date || Date.now(),
    msg.hasMedia ? 1 : 0,
    msg.mediaType || null,
    msg.raw ? JSON.stringify(msg.raw) : null,
    Date.now(),
  ]);
  stmt.free();
}

export function getTelegramMessages({ chatId, limit = 50, offset = 0, since } = {}) {
  let sql = 'SELECT * FROM telegram_messages WHERE 1=1';
  const params = [];
  if (chatId) { sql += ' AND chat_id = ?'; params.push(chatId); }
  if (since) { sql += ' AND message_date >= ?'; params.push(since); }
  sql += ' ORDER BY message_date DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);
  const rows = all(sql, params);
  return rows.map((r) => ({
    id: r.id,
    chatId: r.chat_id,
    chatTitle: r.chat_title,
    senderId: r.sender_id,
    senderName: r.sender_name,
    text: r.message_text,
    date: r.message_date,
    hasMedia: !!r.has_media,
    mediaType: r.media_type,
    createdAt: r.created_at,
  }));
}

export function getTelegramChats() {
  const rows = all('SELECT chat_id, chat_title, COUNT(*) as count, MAX(message_date) as last_date FROM telegram_messages GROUP BY chat_id ORDER BY last_date DESC');
  return rows.map((r) => ({
    chatId: r.chat_id,
    chatTitle: r.chat_title,
    count: r.count,
    lastDate: r.last_date,
  }));
}

export function getTelegramMessageCount() {
  const row = get('SELECT COUNT(*) as c FROM telegram_messages');
  return row ? row.c : 0;
}

/* ---------------- telegram detected tokens ---------------- */

export function saveDetectedToken(t) {
  const d = requireDb();
  dirty = true;

  // Check if this address already exists (keep first detection, update data)
  const existing = get('SELECT id, detected_at FROM telegram_detected_tokens WHERE address = ? ORDER BY detected_at ASC LIMIT 1', [t.address]);

  if (existing) {
    // Update existing row with fresh telemetry data, but keep original detected_at and entry_market_cap_usd
    // Also update highest_market_cap_usd only if new value is higher (high water mark)
    const stmt = d.prepare(
      'UPDATE telegram_detected_tokens SET chat_id = ?, chat_title = ?, symbol = ?, name = ?, market_cap_usd = ?, price_usd = ?, volume_24h_usd = ?, logo = ?, age_minutes = ?, created_at = ?, fomo_holders = COALESCE(?, fomo_holders), callout_fomo = ?, callout_axiom = ?, callout_twitter = ?, callout_twitter_10k = ?, tracked = ?, entry_market_cap_usd = COALESCE(entry_market_cap_usd, ?), highest_market_cap_usd = CASE WHEN highest_market_cap_usd IS NULL OR ? > highest_market_cap_usd THEN ? ELSE highest_market_cap_usd END WHERE id = ?'
    );
    stmt.run([
      t.chatId,
      t.chatTitle || null,
      t.symbol || null,
      t.name || null,
      t.marketCapUsd ?? null,
      t.priceUsd ?? null,
      t.volume24hUsd ?? null,
      t.logo || null,
      t.ageMinutes ?? null,
      t.createdAt || null,
      t.fomoHolders ?? null,
      t.calloutFomo ?? 0,
      t.calloutAxiom ?? 0,
      t.calloutTwitter ?? 0,
      t.calloutTwitter10k ?? 0,
      t.tracked ?? 0,
      t.marketCapUsd ?? null, // only set entry if null (first time)
      t.marketCapUsd ?? null, // for CASE comparison
      t.marketCapUsd ?? null, // for CASE assignment
      existing.id,
    ]);
    stmt.free();
    return;
  }

  // New token: insert
  const stmt = d.prepare(
    'INSERT INTO telegram_detected_tokens (id, message_id, chat_id, chat_title, address, symbol, name, market_cap_usd, price_usd, volume_24h_usd, logo, axiom_callouts, axiom_callers, fomo_traders, kol_traders, community_callouts, pump_traders, axiom_traders, fomo_holders, callout_fomo, callout_axiom, callout_twitter, callout_twitter_10k, age_minutes, created_at, entry_market_cap_usd, highest_market_cap_usd, tracked, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  stmt.run([
    t.id,
    t.messageId,
    t.chatId,
    t.chatTitle || null,
    t.address,
    t.symbol || null,
    t.name || null,
    t.marketCapUsd ?? null,
    t.priceUsd ?? null,
    t.volume24hUsd ?? null,
    t.logo || null,
    t.axiomCallouts ?? 0,
    t.axiomCallers ? JSON.stringify(t.axiomCallers) : null,
    t.fomoTraders ?? 0,
    t.kolTraders ?? 0,
    t.communityCallouts ?? 0,
    t.pumpTraders ?? 0,
    t.axiomTraders ?? 0,
    t.fomoHolders ?? null,
    t.calloutFomo ?? 0,
    t.calloutAxiom ?? 0,
    t.calloutTwitter ?? 0,
    t.calloutTwitter10k ?? 0,
    t.ageMinutes ?? null,
    t.createdAt || null,
    t.marketCapUsd ?? null, // entry_market_cap_usd = market cap at first detection
    t.marketCapUsd ?? null, // highest_market_cap_usd = starts as entry
    t.tracked ?? 0,
    t.detectedAt || Date.now(),
  ]);
  stmt.free();
}

export function getDetectedTokens({ chatId, limit = 50, offset = 0, since } = {}) {
  // Deduplicate by address: keep only the first (oldest) detection per token
  let sql = 'SELECT t.* FROM telegram_detected_tokens t ' +
    'INNER JOIN (SELECT address, MIN(detected_at) as min_date FROM telegram_detected_tokens GROUP BY address) latest ' +
    'ON t.address = latest.address AND t.detected_at = latest.min_date ' +
    'WHERE 1=1';
  const params = [];
  if (chatId) { sql += ' AND t.chat_id = ?'; params.push(chatId); }
  if (since) { sql += ' AND t.detected_at >= ?'; params.push(since); }
  sql += ' ORDER BY t.detected_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);
  const rows = all(sql, params);
  return rows.map((r) => ({
    id: r.id,
    messageId: r.message_id,
    chatId: r.chat_id,
    chatTitle: r.chat_title,
    address: r.address,
    symbol: r.symbol,
    name: r.name,
    marketCapUsd: r.market_cap_usd,
    priceUsd: r.price_usd,
    volume24hUsd: r.volume_24h_usd,
    logo: r.logo,
    entryMarketCapUsd: r.entry_market_cap_usd,
    highestMarketCapUsd: r.highest_market_cap_usd,
    axiomCallouts: r.axiom_callouts || 0,
    axiomCallers: r.axiom_callers ? JSON.parse(r.axiom_callers) : null,
    fomoTraders: r.fomo_traders || 0,
    kolTraders: r.kol_traders || 0,
    communityCallouts: r.community_callouts || 0,
    pumpTraders: r.pump_traders || 0,
    axiomTraders: r.axiom_traders || 0,
    fomoHolders: r.fomo_holders,
    tracked: !!r.tracked,
    calloutFomo: r.callout_fomo || 0,
    calloutAxiom: r.callout_axiom || 0,
    calloutTwitter: r.callout_twitter || 0,
    calloutTwitter10k: r.callout_twitter_10k || 0,
    ageMinutes: r.age_minutes,
    createdAt: r.created_at,
    detectedAt: r.detected_at,
  }));
}

export function getDetectedTokenCount() {
  const row = get('SELECT COUNT(*) as c FROM telegram_detected_tokens');
  return row ? row.c : 0;
}

export function updateDetectedTokenAxiom(address, callouts, callers) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET axiom_callouts = ?, axiom_callers = ? WHERE address = ?');
  stmt.run([callouts, callers ? JSON.stringify(callers) : null, address]);
  stmt.free();
}

export function updateDetectedTokenFomo(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET fomo_traders = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenKol(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET kol_traders = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenCommunity(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET community_callouts = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenPump(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET pump_traders = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenAxiomTraders(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET axiom_traders = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenCallouts(address, counts) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET callout_fomo = ?, callout_axiom = ?, callout_twitter = ?, callout_twitter_10k = ? WHERE address = ?');
  stmt.run([
    counts.fomo || 0,
    counts.axiom || 0,
    counts.twitter || 0,
    counts.twitter10k || 0,
    address,
  ]);
  stmt.free();
}

export function updateDetectedTokenFomoHolders(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET fomo_holders = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenVolume(address, volume) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET volume_24h_usd = ? WHERE address = ?');
  stmt.run([volume, address]);
  stmt.free();
}

export function updateDetectedTokenHighestMc(address, highestMc) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET highest_market_cap_usd = CASE WHEN highest_market_cap_usd IS NULL OR ? > highest_market_cap_usd THEN ? ELSE highest_market_cap_usd END WHERE address = ?');
  stmt.run([highestMc, highestMc, address]);
  stmt.free();
}

export function markTokenFiltered(address) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET filtered = 1, filtered_at = ? WHERE address = ?');
  stmt.run([Date.now(), address]);
  stmt.free();
}

export function getTrackedTokens(filtered = null) {
  let sql = 'SELECT * FROM telegram_detected_tokens WHERE tracked = 1';
  if (filtered === true) sql += ' AND filtered = 1';
  if (filtered === false) sql += ' AND filtered = 0';
  sql += ' ORDER BY detected_at DESC';
  const rows = all(sql);
  return rows.map((r) => ({
    id: r.id,
    messageId: r.message_id,
    chatId: r.chat_id,
    chatTitle: r.chat_title,
    address: r.address,
    symbol: r.symbol,
    name: r.name,
    marketCapUsd: r.market_cap_usd,
    priceUsd: r.price_usd,
    volume24hUsd: r.volume_24h_usd,
    logo: r.logo,
    axiomCallouts: r.axiom_callouts || 0,
    axiomCallers: r.axiom_callers ? JSON.parse(r.axiom_callers) : null,
    fomoTraders: r.fomo_traders || 0,
    kolTraders: r.kol_traders || 0,
    communityCallouts: r.community_callouts || 0,
    pumpTraders: r.pump_traders || 0,
    axiomTraders: r.axiom_traders || 0,
    fomoHolders: r.fomo_holders,
    calloutFomo: r.callout_fomo || 0,
    calloutAxiom: r.callout_axiom || 0,
    calloutTwitter: r.callout_twitter || 0,
    calloutTwitter10k: r.callout_twitter_10k || 0,
    tracked: !!r.tracked,
    filtered: !!r.filtered,
    filteredAt: r.filtered_at,
    ageMinutes: r.age_minutes,
    createdAt: r.created_at,
    entryMarketCapUsd: r.entry_market_cap_usd,
    highestMarketCapUsd: r.highest_market_cap_usd,
    detectedAt: r.detected_at,
  }));
}

export function deleteTrackedTokensBelowMc(minMc) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('DELETE FROM telegram_detected_tokens WHERE tracked = 1 AND market_cap_usd IS NOT NULL AND market_cap_usd < ?');
  const info = stmt.run([minMc]);
  stmt.free();
  return info.changes;
}

export function deleteDetectedToken(id) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('DELETE FROM telegram_detected_tokens WHERE id = ?');
  const info = stmt.run([id]);
  stmt.free();
  return info.changes;
}

export function deleteDetectedTokensBelowMc(minMc) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('DELETE FROM telegram_detected_tokens WHERE market_cap_usd IS NOT NULL AND market_cap_usd < ?');
  const info = stmt.run([minMc]);
  stmt.free();
  return info.changes;
}

export function deleteDetectedTokenByAddress(address) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('DELETE FROM telegram_detected_tokens WHERE address = ?');
  const info = stmt.run([address]);
  stmt.free();
  return info.changes;
}

// ---------------- notified telegram tokens (dedup notifications) ----------------

const TELEGRAM_NOTIFY_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

export function isTelegramTokenNotified(address) {
  const row = get('SELECT notified_at FROM notified_telegram_tokens WHERE address = ?', [address]);
  if (!row) return false;
  // Expired? (older than 1 day)
  if (Date.now() - row.notified_at > TELEGRAM_NOTIFY_TTL_MS) {
    // Remove expired entry so it can be re-notified
    const d = requireDb();
    const stmt = d.prepare('DELETE FROM notified_telegram_tokens WHERE address = ?');
    stmt.run([address]);
    stmt.free();
    dirty = true;
    return false;
  }
  return true;
}

export function markTelegramTokenNotified(address) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('INSERT OR REPLACE INTO notified_telegram_tokens (address, notified_at) VALUES (?, ?)');
  stmt.run([address, Date.now()]);
  stmt.free();
}

// ---------------- notified tracker tokens (dedup notifications for tracker filtered) ----------------

const TRACKER_NOTIFY_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

export function isTrackerTokenNotified(address) {
  const row = get('SELECT notified_at FROM notified_tracker_tokens WHERE address = ?', [address]);
  if (!row) return false;
  if (Date.now() - row.notified_at > TRACKER_NOTIFY_TTL_MS) {
    const d = requireDb();
    const stmt = d.prepare('DELETE FROM notified_tracker_tokens WHERE address = ?');
    stmt.run([address]);
    stmt.free();
    dirty = true;
    return false;
  }
  return true;
}

export function markTrackerTokenNotified(address) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('INSERT OR REPLACE INTO notified_tracker_tokens (address, notified_at) VALUES (?, ?)');
  stmt.run([address, Date.now()]);
  stmt.free();
}

export function clearDetectedTokens() {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('DELETE FROM telegram_detected_tokens');
  const info = stmt.run();
  stmt.free();
  return info.changes;
}

/** Persiste la DB de inmediato (evita perder marcas de notificados entre ticks de 30s). */
export function flushDb() {
  if (!dirty) return false;
  saveDb();
  return true;
}
