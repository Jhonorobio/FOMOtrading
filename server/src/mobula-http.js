/**
 * Mobula API HTTP client (server side).
 *
 * Calls POST https://mobula-api.fomo.family/api/2/pulse to get the bonded-token
 * discovery list. No WebSocket needed. The extension consumes these via
 * GET /api/tokens — it never touches Mobula directly.
 *
 * Auth: obtains a fresh Mobula JWT via Privy session refresh endpoint
 * (https://privy.fomo.family/api/v1/sessions) using the refresh token stored
 * in server/data/telemetry-auth.json or MOBULA_REFRESH_TOKEN env var.
 *
 * All outbound calls go through the configured proxy when one is active
 * (see http-client.js) — Railway IPs are blocked by FOMO's endpoints.
 */
import { proxiedFetch } from './http-client.js';


const MOBULA_PULSE_URL = 'https://mobula-api.fomo.family/api/2/pulse';
const PRIVY_SESSIONS_URL = 'https://privy.fomo.family/api/v1/sessions';
const PRIVY_APP_ID = 'cm6h485o300n3zj9yl6vpedq7';
const PRIVY_CLIENT_ID = 'client-WY5gFSayQjxnQhG4rP6SnwPAyPZWZpNRhJ6b9rzMnYwqH';

let cachedMobulaToken = null;
let cachedMobulaTokenExp = 0;

/** In-memory logo URL cache: address -> logoUrl from Mobula. */

/** In-memory logo data URL cache: logoUrl -> dataUrl. */

/** Lee el refresh token desde .env o telemetry-auth.json. */
async function getRefreshToken() {
  const env = process.env.MOBULA_REFRESH_TOKEN;
  if (env) return env;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const authPath = path.join(process.cwd(), 'data', 'telemetry-auth.json');
    const data = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    return data.refresh_token || null;
  } catch {
    return null;
  }
}

/** Obtiene un token Mobula fresco via Privy refresh endpoint. */
async function getMobulaAuthToken() {
  if (cachedMobulaToken && Date.now() < cachedMobulaTokenExp - 300000) {
    return cachedMobulaToken;
  }

  const refreshToken = await getRefreshToken();
  if (!refreshToken) {
    console.error('[mobula-http] No refresh token available. Set MOBULA_REFRESH_TOKEN in .env or server/data/telemetry-auth.json');
    return null;
  }

  try {
    const res = await proxiedFetch(PRIVY_SESSIONS_URL, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'privy-app-id': PRIVY_APP_ID,
        'privy-client-id': PRIVY_CLIENT_ID,
        'Origin': 'https://fomo.family',
        'Referer': 'https://fomo.family/',
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('[mobula-http] Privy refresh failed:', res.status, text.slice(0, 200));
      return null;
    }

    const data = await res.json();
    const newToken = data.token;
    if (!newToken) {
      console.error('[mobula-http] Privy refresh returned no token:', JSON.stringify(data).slice(0, 200));
      return null;
    }

    try {
      const payloadPart = newToken.split('.')[1];
      const payload = JSON.parse(Buffer.from(payloadPart, 'base64').toString('utf8'));
      cachedMobulaTokenExp = (payload.exp || 0) * 1000;
    } catch {
      cachedMobulaTokenExp = Date.now() + 3600000;
    }

    cachedMobulaToken = newToken;
    console.log('[mobula-http] Mobula token refreshed via Privy, expires at', new Date(cachedMobulaTokenExp).toISOString());
    return newToken;
  } catch (err) {
    console.error('[mobula-http] Privy refresh error:', err.message);
    return null;
  }
}

/** Descarga una imagen y la convierte a data: URL (con caché). */
async function fetchLogoAsDataUrl(logoUrl) {
  if (!logoUrl) return null;
  if (logoDataCache.has(logoUrl)) return logoDataCache.get(logoUrl);

  try {
    const res = await proxiedFetch(logoUrl);
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') || 'image/png';
    const base64 = buffer.toString('base64');
    const dataUrl = `data:${contentType};base64,${base64}`;
    logoDataCache.set(logoUrl, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

/**
 * Fetch discovered tokens from Mobula via HTTP POST pulse endpoint.
 * Returns an array of token objects. Logos are NOT downloaded here (kept fast).
 * Logo URLs are cached in logoUrlCache for use by /api/token-logo.
 */
export async function getTopHoldersBatch(tokens) {
  if (!tokens.length) return {};

  // Obtener token de Mobula via Privy (mismo mecanismo que usa el endpoint de holders)
  const mobulaToken = await getMobulaAuthToken();
  if (!mobulaToken) {
    // Lanzar en lugar de devolver {}: un resultado vacío filtraría TODOS los tokens
    // (holders 0 < 150) y el refresh posterior vaciaría graduated_tokens por completo.
    throw new Error('FOMO_HOLDERS_FAILED: no Mobula token available for holders endpoint');
  }

  const tokensParam = tokens.map((t) => ({
    address: t.address,
    networkId: 1399811149, // Solana
  }));
  const qs = `tokens=${encodeURIComponent(JSON.stringify(tokensParam))}`;
  const url = `https://prod-api.fomo.family/hodlers/top?${qs}`;
  try {
    const res = await proxiedFetch(url, {
      headers: {
        'Accept': 'application/json',
        'Origin': 'https://fomo.family',
        'Referer': 'https://fomo.family/',
        'Cookie': `privy-token=${mobulaToken}; privy-session=privy.fomo.family`,
        'X-Supported-Chains': '1,56,143,4663,5042,8453,1399811149',
      },
    });
    if (!res.ok) {
      console.error('[mobula-http] Holders endpoint failed:', res.status);
      // Lanzar en lugar de devolver {}: ver comentario sobre el filtro de holders.
      throw new Error(`FOMO_HOLDERS_FAILED:${res.status}`);
    }
    const data = await res.json();
    const result = {};
    if (data?.responseObject) {
      for (const item of data.responseObject) {
        result[item.tokenAddress] = Number(item.totalHolders ?? 0);
      }
    }
    return result;
  } catch (err) {
    if (String(err?.message || err).startsWith('FOMO_HOLDERS_FAILED')) throw err;
    console.error('[mobula-http] Holders endpoint error:', err.message);
    throw new Error(`FOMO_HOLDERS_FAILED: ${err?.message ?? err}`);
  }
}

/** Extrae el array de tokens de la respuesta de Mobula. */
