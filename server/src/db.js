import initSqlJs from 'sql.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DATA_DIR, DB_PATH } from './data-dir.js';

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
    chat_titles TEXT,
    address TEXT NOT NULL,
    symbol TEXT,
    name TEXT,
    market_cap_usd REAL,
    price_usd REAL,
    volume_24h_usd REAL,
    logo TEXT,
    axiom_callouts INTEGER DEFAULT 0,
    axiom_callers TEXT,
    gmgn_callouts INTEGER DEFAULT 0,
    callout_fomo INTEGER DEFAULT 0,
    callout_axiom INTEGER DEFAULT 0,
    callout_twitter INTEGER DEFAULT 0,
    callout_twitter_10k INTEGER DEFAULT 0,
    fomo_traders INTEGER DEFAULT 0,
    fomo_callouts_1k INTEGER DEFAULT 0,
    fomo_callouts_5k INTEGER DEFAULT 0,
    pump_callout_30k INTEGER DEFAULT 0,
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
    graduated_at INTEGER,
    photon_active INTEGER DEFAULT 0,
    source TEXT,
    detected_at INTEGER NOT NULL,
    UNIQUE(message_id, address)
  );

  CREATE TABLE IF NOT EXISTS notified_telegram_tokens (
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
    if (!colNames('telegram_detected_tokens').includes('gmgn_callouts')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN gmgn_callouts INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('fomo_traders')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN fomo_traders INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('fomo_callouts_1k')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN fomo_callouts_1k INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('fomo_callouts_5k')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN fomo_callouts_5k INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('pump_callout_30k')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN pump_callout_30k INTEGER DEFAULT 0');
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
    if (!colNames('telegram_detected_tokens').includes('graduated_at')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN graduated_at INTEGER');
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
    // Acumula los títulos de los canales que mencionaron cada dirección (JSON array).
    if (!colNames('telegram_detected_tokens').includes('chat_titles')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN chat_titles TEXT');
    }
    // Fuente del token (NULL/telegram = detectado por canal, photon = columna col3
    // de Photon) y si sigue apareciendo en la columna Graduated ahora mismo.
    if (!colNames('telegram_detected_tokens').includes('photon_active')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN photon_active INTEGER DEFAULT 0');
    }
    if (!colNames('telegram_detected_tokens').includes('source')) {
      exec('ALTER TABLE telegram_detected_tokens ADD COLUMN source TEXT');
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

// Títulos de los canales que mencionaron una dirección. Se guardan como JSON array
// (más reciente primero) porque cada mención actualiza la misma fila; el título
// suelto (chat_title) queda como respaldo para las filas previas a la columna.
const MAX_CHAT_TITLES = 10;

function parseChatTitles(json, fallback) {
  let list = [];
  try {
    const parsed = JSON.parse(json || '[]');
    if (Array.isArray(parsed)) list = parsed.filter((x) => typeof x === 'string' && x.trim());
  } catch {
    /* columna vacía o inválida: se usa el respaldo */
  }
  if (!list.length && fallback) list = [String(fallback)];
  return list;
}

function mergeChatTitles(existingJson, title) {
  const list = parseChatTitles(existingJson, null);
  const clean = String(title || '').trim();
  if (clean && !list.includes(clean)) list.unshift(clean);
  return JSON.stringify(list.slice(0, MAX_CHAT_TITLES));
}

/** Return column names of a table, so INSERT/UPDATE can be built dynamically and
 *  never mismatch column count vs values (fixes "31 values for 32 columns" errors
 *  when columns are added via ALTER TABLE). */
function getTableColumns(tableName) {
  const rows = all(`PRAGMA table_info(${tableName})`);
  return rows.map((r) => r.name);
}

/** Build a map of column -> value from the token object, only for columns that exist. */
function buildColumnMap(t) {
  return {
    id: t.id,
    message_id: t.messageId,
    chat_id: t.chatId,
    chat_title: t.chatTitle || null,
    chat_titles: mergeChatTitles(null, t.chatTitle),
    address: t.address,
    symbol: t.symbol || null,
    name: t.name || null,
    market_cap_usd: t.marketCapUsd ?? null,
    price_usd: t.priceUsd ?? null,
    volume_24h_usd: t.volume24hUsd ?? null,
    logo: t.logo || null,
    axiom_callouts: t.axiomCallouts ?? 0,
    axiom_callers: t.axiomCallers ? JSON.stringify(t.axiomCallers) : null,
    gmgn_callouts: t.gmgnCallouts ?? 0,
    fomo_traders: t.fomoTraders ?? 0,
    kol_traders: t.kolTraders || 0,
    community_callouts: t.communityCallouts || 0,
    pump_traders: t.pumpTraders || 0,
    axiom_traders: t.axiomTraders ?? 0,
    fomo_holders: t.fomoHolders ?? null,
    callout_fomo: t.calloutFomo ?? 0,
    callout_axiom: t.calloutAxiom ?? 0,
    callout_twitter: t.calloutTwitter ?? 0,
    callout_twitter_10k: t.calloutTwitter10k ?? 0,
    age_minutes: t.ageMinutes ?? null,
    created_at: t.createdAt || null,
    entry_market_cap_usd: t.marketCapUsd ?? null,
    highest_market_cap_usd: t.marketCapUsd ?? null,
    tracked: t.tracked ?? 0,
    graduated_at: t.graduatedAt ?? null,
    detected_at: t.detectedAt || Date.now(),
  };
}

export function saveDetectedToken(t) {
  const d = requireDb();
  dirty = true;

  const tableColumns = getTableColumns('telegram_detected_tokens');
  const colMap = buildColumnMap(t);
  // Only use columns that actually exist in the table
  const cols = tableColumns.filter((c) => c in colMap);
  const values = cols.map((c) => colMap[c]);
  const placeholders = cols.map(() => '?').join(', ');

  // Check if this address already exists (keep first detection, update data)
  const existing = get(
    'SELECT id, detected_at, chat_titles FROM telegram_detected_tokens WHERE address = ? ORDER BY detected_at ASC LIMIT 1',
    [t.address]
  );

  if (existing) {
    // Update existing row with fresh telemetry data, but keep original detected_at and entry_market_cap_usd
    // Also update highest_market_cap_usd only if new value is higher (high water mark)
    const updateCols = cols.filter((c) => c !== 'id' && c !== 'detected_at' && c !== 'message_id');
    const specialSql = updateCols
      .map((c) => {
        if (c === 'entry_market_cap_usd')
          return 'entry_market_cap_usd = COALESCE(entry_market_cap_usd, ?)';
        if (c === 'highest_market_cap_usd')
          return 'highest_market_cap_usd = CASE WHEN highest_market_cap_usd IS NULL OR ? > highest_market_cap_usd THEN ? ELSE highest_market_cap_usd END';
        return `${c} = ?`;
      })
      .join(', ');
    // Values for special SQL: entry_market_cap_usd needs 1 param, highest_market_cap_usd needs 2
    const specialValues = [];
    for (const c of updateCols) {
      if (c === 'entry_market_cap_usd') specialValues.push(colMap[c]);
      else if (c === 'highest_market_cap_usd') specialValues.push(colMap[c], colMap[c]);
      else specialValues.push(colMap[c]);
    }
    const stmt = d.prepare(`UPDATE telegram_detected_tokens SET ${specialSql} WHERE id = ?`);
    stmt.run([...specialValues, existing.id]);
    stmt.free();
    return;
  }

  // New token: insert
  const stmt = d.prepare(`INSERT INTO telegram_detected_tokens (${cols.join(', ')}) VALUES (${placeholders})`);
  stmt.run(values);
  stmt.free();
}



export function updateDetectedTokenAxiom(address, callouts, callers) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET axiom_callouts = ?, axiom_callers = ? WHERE address = ?');
  stmt.run([callouts, callers ? JSON.stringify(callers) : null, address]);
  stmt.free();
}

export function updateDetectedTokenGmgnCallouts(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET gmgn_callouts = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenFomoTraders(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET fomo_traders = ? WHERE address = ?');
  stmt.run([count, address]);
  stmt.free();
}

export function updateDetectedTokenFomoCallouts(address, fomoCount, pump30k) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET callout_fomo = ?, pump_callout_30k = ? WHERE address = ?');
  stmt.run([fomoCount, pump30k ? 1 : 0, address]);
  stmt.free();
}

// ── Fuente Photon (memescope col3) ──
// Marca todos los tokens como "fuera de la columna" antes de re-insertar los
// que Photon devuelve en este pull. Solo toca las filas que estaban activas.
export function clearDetectedTokenPhotonFlags() {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET photon_active = 0 WHERE photon_active = 1');
  stmt.run();
  stmt.free();
}

/** Inserta/actualiza un token traído por Photon y lo marca como activo en col3.
 *  Si la dirección ya existía (detectada por Telegram) se conserva su fila:
 *  solo se refrescan datos y se enciende photon_active (el dedupe por
 *  dirección evita dobles alertas).
 *  @returns {boolean} true si era una fila NUEVA (el token no estaba trackeado). */
export function upsertPhotonToken(t) {
  const d = requireDb();
  dirty = true;

  const existing = get(
    'SELECT id FROM telegram_detected_tokens WHERE address = ? ORDER BY detected_at ASC LIMIT 1',
    [t.address]
  );

  if (existing) {
    const stmt = d.prepare(
      'UPDATE telegram_detected_tokens SET photon_active = 1, ' +
      'symbol = COALESCE(?, symbol), name = COALESCE(?, name), ' +
      'market_cap_usd = COALESCE(?, market_cap_usd), volume_24h_usd = COALESCE(?, volume_24h_usd), ' +
      'logo = COALESCE(?, logo), age_minutes = COALESCE(?, age_minutes), created_at = COALESCE(?, created_at), ' +
      'entry_market_cap_usd = COALESCE(entry_market_cap_usd, ?), ' +
      'highest_market_cap_usd = CASE WHEN highest_market_cap_usd IS NULL OR ? > highest_market_cap_usd THEN ? ELSE highest_market_cap_usd END ' +
      'WHERE id = ?'
    );
    stmt.run([
      t.symbol || null, t.name || null, t.marketCapUsd ?? null, t.volume24hUsd ?? null,
      t.logo || null, t.ageMinutes ?? null, t.createdAt || null,
      t.marketCapUsd ?? null, t.marketCapUsd ?? null, t.marketCapUsd ?? null,
      existing.id,
    ]);
    stmt.free();
    return false; // ya estaba trackeado (Telegram u otra entrada previa)
  }

  const stmt = d.prepare(
    'INSERT INTO telegram_detected_tokens (id, message_id, chat_id, chat_title, chat_titles, address, symbol, name, ' +
    'market_cap_usd, volume_24h_usd, logo, age_minutes, created_at, entry_market_cap_usd, highest_market_cap_usd, ' +
    'tracked, photon_active, source, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)'
  );
  stmt.run([
    `photon_${t.address}`,
    'photon',
    'photon',
    'Photon',
    JSON.stringify(['Photon']),
    t.address,
    t.symbol || null,
    t.name || null,
    t.marketCapUsd ?? null,
    t.volume24hUsd ?? null,
    t.logo || null,
    t.ageMinutes ?? null,
    t.createdAt || null,
    t.marketCapUsd ?? null,
    t.marketCapUsd ?? null,
    'photon',
    t.detectedAt || Date.now(),
  ]);
  stmt.free();
  return true; // fila nueva: el token no estaba en la DB
}

/** Tokens que entraron por Photon y ya no están en la columna: se borran. */
export function deleteInactivePhotonTokens() {
  const rows = all("SELECT address FROM telegram_detected_tokens WHERE source = 'photon' AND photon_active = 0");
  for (const r of rows) deleteDetectedTokenByAddress(r.address);
  return rows.length;
}

// Zero the stored callout/trader counters so the tracker refetches them
// (used once when the thresholds change).
export function resetDetectedTokenCalloutCounts() {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET callout_fomo = 0, pump_callout_30k = 0, fomo_traders = 0');
  stmt.run();
  stmt.free();
}

export function updateDetectedTokenCommunity(address, count) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET community_callouts = ? WHERE address = ?');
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

export function updateDetectedTokenVolume(address, volume) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET volume_24h_usd = ? WHERE address = ?');
  stmt.run([volume, address]);
  stmt.free();
}

export function updateDetectedTokenGraduatedAt(address, graduatedAt) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET graduated_at = ? WHERE address = ?');
  stmt.run([graduatedAt, address]);
  stmt.free();
}

export function updateDetectedTokenHighestMc(address, highestMc) {
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET highest_market_cap_usd = CASE WHEN highest_market_cap_usd IS NULL OR ? > highest_market_cap_usd THEN ? ELSE highest_market_cap_usd END WHERE address = ?');
  stmt.run([highestMc, highestMc, address]);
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
    chatTitles: parseChatTitles(r.chat_titles, r.chat_title),
    address: r.address,
    symbol: r.symbol,
    name: r.name,
    marketCapUsd: r.market_cap_usd,
    priceUsd: r.price_usd,
    volume24hUsd: r.volume_24h_usd,
    logo: r.logo,
    axiomCallouts: r.axiom_callouts || 0,
    axiomCallers: r.axiom_callers ? JSON.parse(r.axiom_callers) : null,
    gmgnCallouts: r.gmgn_callouts || 0,
    fomoTraders: r.fomo_traders || 0,
    fomoCallouts: r.callout_fomo || 0,
    fomoCallouts_1k: r.fomo_callouts_1k || 0,
    fomoCallouts_5k: r.fomo_callouts_5k || 0,
    pumpCallout30k: r.pump_callout_30k || 0,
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
    graduatedAt: r.graduated_at,
    photonActive: !!r.photon_active,
    source: r.source || null,
    detectedAt: r.detected_at,
  }));
}

// Channels that mentioned this address. The table keeps one row per message, so
// the same address can arrive from several channels; returns their titles
// (chat_id as fallback), most recent first, without duplicates.
// Records that a monitored channel (tracked or not) mentioned this address, so the
// tracker notifications can list every channel. Only touches addresses the tracker
// already knows about: it never creates tracker entries and never spends API calls.
export function addDetectedChannelMention(address, chatId, chatTitle) {
  const label = String(chatTitle || chatId || '').trim();
  if (!address || !label) return false;
  const row = get(
    'SELECT chat_title, chat_titles FROM telegram_detected_tokens WHERE address = ? ORDER BY detected_at ASC LIMIT 1',
    [address]
  );
  if (!row) return false; // dirección desconocida para el tracker: no se crea nada
  // Si la fila aún no tiene acumulado, se siembra con el canal que la detectó.
  const base = parseChatTitles(row.chat_titles, row.chat_title);
  const merged = mergeChatTitles(JSON.stringify(base), label);
  if (merged === String(row.chat_titles || '')) return false; // el canal ya estaba: sin escritura
  const d = requireDb();
  dirty = true;
  const stmt = d.prepare('UPDATE telegram_detected_tokens SET chat_titles = ? WHERE address = ?');
  stmt.run([merged, address]);
  stmt.free();
  return true;
}

export function getDetectedChannelsByAddress(address) {
  const rows = all(
    'SELECT chat_id, chat_title, chat_titles, detected_at FROM telegram_detected_tokens WHERE address = ? ORDER BY detected_at DESC',
    [address]
  );
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    for (const title of parseChatTitles(r.chat_titles, r.chat_title)) {
      if (!title || seen.has(title)) continue;
      seen.add(title);
      out.push(title);
    }
  }
  return out;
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

export function flushDb() {
  if (!dirty) return false;
  saveDb();
  return true;
}
