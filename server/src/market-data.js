/**
 * Market data client for the paper server.
 * Primary and only source: telemetry.io (live prices, batch-capable, requires Bearer token).
 * Access token is set via TELEMETRY_ACCESS_TOKEN env var or POST /api/market/telemetry/token.
 * When it expires (401), set a new one via the API endpoint — no server restart needed.
 *
 * Uses CycleTLS (Chrome fingerprint) to avoid strict rate limiting on non-browser clients.
 * Uses a centralized batch manager: all callers share a single telemetry HTTP request
 * per cycle. Addresses are collected over a short window (BATCH_DELAY_MS) and fetched
 * in one batch. Results are cached for CACHE_TTL_MS to avoid redundant requests.
 */
const TELEMETRY_BASE = 'https://app.telemetry.io/data/market_data_batch';
const REFRESH_URL = 'https://app.telemetry.io/v1/auth/refresh';

import { getAccessToken, invalidateAccessToken, telemetryAuthStatus } from './services/telemetry-auth.js';

/** In-memory cache of token logos as data: URLs (chain:address -> dataUrl). */
const logoCache = new Map();

/** CycleTLS instance (reusable). */
let cycleTLSInstance = null;
async function getCycleTLS() {
  if (!cycleTLSInstance) {
    const initCycleTLS = (await import('cycletls')).default;
    cycleTLSInstance = await initCycleTLS();
  }
  return cycleTLSInstance;
}

/* ---------------------------------------------------------------- */
/* Centralized batch manager                                        */
/* ---------------------------------------------------------------- */

const CACHE_TTL_MS = 3000;   // cache quotes for 3 seconds (CycleTLS allows ~10 req/6s, 3s is safe)
const BATCH_DELAY_MS = 50;   // collect addresses for 50ms before making request

const quoteCache = new Map(); // address -> { quote, fetchedAt }
let pendingAddresses = new Set();
let batchTimer = null;
let batchResolvers = new Map(); // address -> [{resolve, reject}]

/** Schedule a batch fetch if not already scheduled. */
function scheduleBatch() {
  if (batchTimer) return;
  batchTimer = setTimeout(() => {
    executeBatch();
  }, BATCH_DELAY_MS);
}

/** Execute the batch fetch for all pending addresses. */
async function executeBatch() {
  batchTimer = null;
  const addresses = [...pendingAddresses];
  pendingAddresses.clear();

  if (addresses.length === 0) return;

  // Snapshot resolvers
  const resolversSnapshot = new Map(batchResolvers);
  batchResolvers.clear();

  let results = {};
  let batchError = null;
  let retryAfterMs = 0;
  try {
    const token = await getAccessToken();
    const client = await getCycleTLS();
    const qs = `mint=${encodeURIComponent(addresses.join(','))}`;
    const url = `${TELEMETRY_BASE}?${qs}`;
    const resp = await client(url, {
      client: 'chrome131',
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
    }, 'GET');

    if (resp.status === 401 || resp.status === 403) {
      invalidateAccessToken();
      throw new Error(`TELEMETRY_ERROR:${resp.status}`);
    }
    if (resp.status === 429) {
      const retryAfter = resp.headers?.['retry-after'] || resp.headers?.['Retry-After'];
      retryAfterMs = retryAfter ? Number(retryAfter) * 1000 : 6000;
      console.warn('[market-data] telemetry.io returned 429, retry after', retryAfterMs / 1000, 's');
      throw new Error('TELEMETRY_ERROR:429');
    }
    if (resp.status !== 200) {
      throw new Error(`TELEMETRY_ERROR:${resp.status}`);
    }

    // Parse response (CycleTLS may return parsed object or raw bytes)
    let batch;
    const raw = resp.data;
    if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) {
      batch = raw;
    } else {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
      batch = JSON.parse(text);
    }

    const items = Array.isArray(batch) ? batch : batch.data ?? batch.items ?? {};
    for (const item of items) {
      const addr = String(item.mint ?? item.address ?? '');
      const q = normalizeTelemetryItem(item, addr);
      if (q) {
        quoteCache.set(addr, { quote: q, fetchedAt: Date.now() });
        results[addr] = q;
      }
    }
  } catch (err) {
    console.error('[market-data] batch fetch failed:', err.message);
    batchError = err;
    // Don't cache on error
  }

  // Resolve all pending promises
  for (const addr of addresses) {
    const resolvers = resolversSnapshot.get(addr) || [];
    if (batchError) {
      for (const { reject } of resolvers) {
        if (reject) reject(batchError);
      }
    } else {
      const quote = results[addr] || null;
      for (const { resolve } of resolvers) {
        resolve(quote);
      }
    }
  }
}

/** Request a quote for a single address. Uses cache + batch manager. */
function requestQuote(address) {
  // Check cache first
  const cached = quoteCache.get(address);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return Promise.resolve(cached.quote);
  }

  // Add to pending batch
  pendingAddresses.add(address);

  return new Promise((resolve, reject) => {
    if (!batchResolvers.has(address)) {
      batchResolvers.set(address, []);
    }
    batchResolvers.get(address).push({ resolve, reject });

    scheduleBatch();
  });
}

/** Request quotes for multiple addresses. Uses cache + batch manager. */
function requestQuotes(addresses) {
  const result = {};
  const toFetch = [];

  for (const addr of addresses) {
    const cached = quoteCache.get(addr);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      if (cached.quote) result[addr] = cached.quote;
    } else {
      toFetch.push(addr);
    }
  }

  if (toFetch.length === 0) {
    return Promise.resolve(result);
  }

  // Add all to pending batch
  for (const addr of toFetch) {
    pendingAddresses.add(addr);
  }

  return new Promise((resolve, reject) => {
    // Register resolvers for each address
    const pendingCount = toFetch.length;
    let resolvedCount = 0;
    let hasError = false;

    for (const addr of toFetch) {
      if (!batchResolvers.has(addr)) {
        batchResolvers.set(addr, []);
      }
      batchResolvers.get(addr).push({
        resolve: (quote) => {
          if (quote) result[addr] = quote;
          resolvedCount++;
          if (resolvedCount >= pendingCount && !hasError) {
            resolve(result);
          }
        },
        reject: (err) => {
          hasError = true;
          reject(err);
        },
      });
    }

    scheduleBatch();
  });
}

/* ---------------------------------------------------------------- */
/* Telemetry.io                                                     */
/* ---------------------------------------------------------------- */

/** Normalise a telemetry.io response item into the Quote shape the extension expects. */
function normalizeTelemetryItem(item, address) {
  if (!item) return null;
  const priceUsd = Number(item.price_usd ?? item.priceUsd ?? 0);
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null;

  const symbol = item.symbol || address.slice(0, 6).toUpperCase();

  // Graduation/creation timestamp (nanoseconds -> ISO string)
  // Primary: created (token creation), Fallback: has_graduated_timestamp
  let createdAt = null;
  const createdTs = item.created || item.has_graduated_timestamp;
  if (createdTs) {
    const ms = Number(createdTs) > 1e15 ? Math.floor(Number(createdTs) / 1e6) : Number(createdTs);
    if (Number.isFinite(ms) && ms > 0) createdAt = new Date(ms).toISOString();
  }

  return {
    assetId: item.mint || `solana:${address}`,
    chainId: 'solana',
    address: item.mint || address,
    symbol,
    name: item.name || symbol,
    imageUrl: item.image || null,
    priceUsd,
    liquidityUsd: Number(item.liquidity_usd ?? 0) || null,
    marketCapUsd: Number(item.market_cap_usd ?? 0) || null,
    volume24hUsd: Number(item.volume_24h_usd ?? 0) || null,
    change24hPct: null,
    createdAt,
    hasGraduated: item.has_graduated ?? null,
    source: 'telemetry',
    fetchedAt: new Date().toISOString(),
  };
}

/* ---------------------------------------------------------------- */
/* Public API                                                       */
/* ---------------------------------------------------------------- */

export async function fetchQuote(chainId, address) {
  try {
    const quote = await requestQuote(address);
    if (quote) return quote;
    throw new Error('ASSET_NOT_FOUND');
  } catch (err) {
    if (err.message.includes('TELEMETRY_ERROR:429')) throw new Error('MARKET_DATA_RATE_LIMITED');
    if (err.message.includes('TELEMETRY_ERROR:401') || err.message.includes('TELEMETRY_ERROR:403')) throw new Error('TELEMETRY_AUTH_INVALID');
    throw err;
  }
}

export async function fetchQuotesBatch(addresses) {
  if (!addresses.length) return {};
  try {
    const result = await requestQuotes(addresses);
    return result || {};
  } catch (err) {
    if (err.message.includes('TELEMETRY_ERROR:429')) {
      console.warn('[market-data] fetchQuotesBatch rate limited (429)');
    } else {
      console.error('[market-data] fetchQuotesBatch failed:', err.message);
    }
    return {};
  }
}

export async function fetchTokenLogo(address) {
  // Check cache first
  const cached = quoteCache.get(address);
  if (cached && cached.quote?.imageUrl) {
    try {
      const res = await fetch(cached.quote.imageUrl);
      if (!res.ok) return null;
      const buffer = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get('content-type') || 'image/png';
      const dataUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
      logoCache.set(address, dataUrl);
      return dataUrl;
    } catch {
      return null;
    }
  }

  // Fetch quote to get image URL
  let quote;
  try {
    quote = await requestQuote(address);
  } catch {
    return null;
  }
  if (!quote?.imageUrl) return null;

  try {
    const res = await fetch(quote.imageUrl);
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') || 'image/png';
    const dataUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
    logoCache.set(address, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

export { telemetryAuthStatus, invalidateAccessToken };