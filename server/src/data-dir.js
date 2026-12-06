import path from 'node:path';

/**
 * Single source of truth for persistent data: paper.db, the JSON stores and the
 * Telegram session file. Set DATA_DIR to a mounted volume path (e.g. /data on
 * Railway); otherwise it falls back to the repo's server/data folder.
 */
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(import.meta.dirname, '..', 'data'));

export const DB_PATH = path.join(DATA_DIR, 'paper.db');
export const TELEGRAM_SESSION_PATH = path.join(DATA_DIR, 'telegram-session.txt');