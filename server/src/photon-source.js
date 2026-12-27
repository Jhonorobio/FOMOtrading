/**
 * Fuente Photon — columna "Graduated" (col3) del memescope de photon-sol.
 *
 * Es la SEGUNDA fuente de tokens del bot (la primera sigue siendo Telegram).
 * Este módulo solo decide qué trae la columna: la inserción en la DB y la
 * evaluación de las condiciones (⚡ triple / 🔁 pump repetido) las hace index.js.
 *
 * Transporte: reutiliza la instancia CycleTLS compartida con GMGN (mismo
 * fingerprint Chrome, sin proceso cycletls extra) y la autorecuperación si el
 * WebSocket se cae.
 *
 * Auth: la cookie `_photon_ta`. Prioridad: data/photon_ta.json → env PHOTON_TA
 * → la embebida. Photon NO la renueva sola (la válida solo la emite el origen
 * cuando el navegador pasó el challenge de Cloudflare), por eso el bot avisa
 * por Telegram cuando vence y `renewPhotonTa()` intenta una renovación por si
 * Photon cambia ese comportamiento.
 */
import { JsonStore } from './json-store.js';
import { getGmgnCycleTLS, resetGmgnCycleTLS } from './services/telegram-client.js';

const HOME_URL = 'https://photon-sol.tinyastro.io/';
const SEARCH_URL = process.env.PHOTON_SEARCH_URL || 'https://photon-sol.tinyastro.io/api/memescope/search';

// Query byte-compatible con el que usaba el poller viejo de Photon Graduados
// (col3 = Graduated; tp_holders_count_from=50 a pedido del usuario).
const QUERY =
  'agent_payments_enabled=true&col=col3' +
  '&dexes=pump%2Cmoonshot%2Cboop%2Cmeteora_virtual_curve%2Corca_wavebreak%2Craydium_clmm%2Craydium_cpmm%2Craydium_launchpad' +
  '&extra_filters_count=10&mkt_cap_from=30000&offchain=true' +
  '&platform=bonk%2Cbelieve%2Cmoonshotdbc%2Cjupiter%2Cbags%2Cwendev%2Cmayhem%2Cbonker%2Cprintr%2Cstonk' +
  '&pump_charity=true&pump_rewards_enabled=true' +
  '&quote_token=wsol%2Cusdc%2Cusd1%2Ccustom' +
  '&tp_holders_count_from=50';
const COLUMN = 'col3';

const RATE_LIMIT_BACKOFF_MS = 45_000; // Photon responde 429 → esperar antes de volver
const REQUEST_TIMEOUT_MS = 12_000;    // un pull colgado no debe frenar el poller
const MIN_TA_LENGTH = 300;           // la ta "buena" es larga; la anónima corta no sirve

const taStore = new JsonStore('photon_ta');
let backoffUntil = 0;

/** Cookie `_photon_ta` a usar: guardada → env → embebida. */
function taCookie() {
  const stored = String(taStore.get('global') || '').trim();
  if (stored) return stored;
  return process.env.PHOTON_TA || DEFAULT_TA;
}

// Cookie vigente al momento de escribir este módulo (probada OK contra el
// endpoint). Si Photon la rota, se reemplaza desde data/photon_ta.json o PHOTON_TA.
const DEFAULT_TA =
  'b%2FPkE36zeEGTTQdJBvAzX2r9zKb19J%2FVghjLFFGxkItRPrpUEpLe7T%2BLq1CNfVG6DCzq13qfMdNEgyxSzaoUE0cX5IsvPsUhNK8HDfsCKFH%2BrXtfLzyKv%2BiLYv2HaK6lWirG4%2BVqtIk5cja6pcYnyFgv8tXoVv6Ovgt9AFVC8edySc0%2FItBVkM0MswPuETmOvFSn7HIm30mqq4MIPsGEcZYbIrKnw5xNV5IQbgrDtotISOExo6lrEqGN6Vs1tT0H8QDLfKwIxQZGFkZXtsJdVpkYIJHx1JwysYOVTsVyuOjjxHGKBMxmSUDFj3SEuEiwK5lcpYcLgrnmv7Rr8kKFFhuYG38IQlYbwLoAbZSxADlfKgqgxHRL3O2ZdPcQMSmJ1nYT4%2BM80oJp3zNUaF8vWUM0mtrJSnXlky2egpKANgqBzCOZ%2BAhsAn92Qc1Ibz379YUuRPEUNALbFWfulZwrr8vciFE4bBQN0jrp51iufBUVNefsVb8ukWVkUvFdSd%2BN%2BDeaJeR%2BMZ6RRt7V0KH28CAEnNyKBoOskNa6XA%3D%3D--dgzywK72PHNoH4w%2F--LhN9mfYmFPX%2FQS7onWzSaw%3D%3D';

const HEADERS = {
  accept: '*/*',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  referer: 'https://photon-sol.tinyastro.io/en/memescope',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
  get cookie() {
    return `_photon_ta=${taCookie()}`;
  },
};

/** CycleTLS entrega el cuerpo como objeto ya parseado o como bytes: acepta ambos. */
function parseBody(resp) {
  const raw = resp?.data;
  if (raw != null && typeof raw === 'object' && !Buffer.isBuffer(raw)) return raw;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function headersOf(resp) {
  const h = resp?.headers || {};
  return h['Set-Cookie'] || h['set-cookie'] || [];
}

/** GET con reintento único si el WebSocket de cycletls se cayó y tope de tiempo. */
async function request(url, headers) {
  const send = async () => {
    const client = await getGmgnCycleTLS();
    const call = client(url, { client: 'chrome131', headers }, 'GET');
    let timer;
    try {
      return await Promise.race([
        call,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`TIMEOUT_${REQUEST_TIMEOUT_MS}MS`)), REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      call.catch(() => {}); // si gana el timeout, el promise colgado no escapa
    }
  };
  try {
    return await send();
  } catch (err) {
    if (String(err?.message || '').includes('WebSocket server not connected')) {
      console.warn('[photon] CycleTLS WS caído, se reinicia y se reintenta');
      await resetGmgnCycleTLS();
      return send();
    }
    throw err;
  }
}

/**
 * Trae los tokens de la columna Graduated (col3).
 * @returns {Promise<{ok:boolean, items:Array, unauthorized?:boolean, rateLimited?:boolean, error?:string}>}
 */
export async function fetchPhotonGraduated() {
  if (Date.now() < backoffUntil) return { ok: false, rateLimited: true, items: [] };

  let resp;
  try {
    resp = await request(`${SEARCH_URL}?${QUERY}`, HEADERS);
  } catch (err) {
    return { ok: false, items: [], error: String(err?.message || err) };
  }

  const status = Number(resp?.status) || 0;
  if (status === 429) {
    backoffUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
    return { ok: false, rateLimited: true, items: [] };
  }
  if (status !== 200) return { ok: false, items: [], error: `HTTP_${status}` };

  const json = parseBody(resp);
  if (!json) return { ok: false, items: [], error: 'BAD_BODY' };
  if (json.error) {
    const msg = String(json.error);
    if (/unauthorized/i.test(msg)) return { ok: false, items: [], unauthorized: true };
    return { ok: false, items: [], error: msg };
  }

  const slice = json.columns?.[COLUMN] ?? { data: [] };
  const items = (Array.isArray(slice.data) ? slice.data : [])
    .map((it) => it?.attributes)
    .filter((a) => a && a.address);

  return {
    ok: true,
    items: items.map((a) => ({
      // Photon trae DOS direcciones: `address` es la pool/curva (GMGN no la
      // conoce) y `tokenAddress` es el mint real del token. Siempre la real.
      address: a.tokenAddress || a.address,
      symbol: a.symbol || null,
      name: a.name || null,
      marketCapUsd: a.fdv != null ? Number(a.fdv) : null,
      volume24hUsd: a.volume != null ? Number(a.volume) : null,
      holders: a.holders_count != null ? Number(a.holders_count) : null,
      logo: a.imgUrl || null,
      ageMinutes: a.created_timestamp
        ? Math.round((Date.now() / 1000 - Number(a.created_timestamp)) / 60)
        : null,
      createdAt: a.created_timestamp ? new Date(Number(a.created_timestamp) * 1000).toISOString() : null,
      detectedAt: Date.now(),
    })),
  };
}

/** Extrae la cookie `_photon_ta` de las cabeceras Set-Cookie de una respuesta. */
function taFromSetCookie(resp) {
  const raw = headersOf(resp);
  for (const s of (Array.isArray(raw) ? raw : [raw])) {
    const [pair] = String(s).split(';');
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (name === '_photon_ta' && value.length >= MIN_TA_LENGTH) return value;
  }
  return '';
}

/**
 * Intenta renovar la cookie: pide una al sitio y la prueba contra el endpoint.
 * Solo guarda si Photon la acepta. Devuelve true si quedó una ta válida.
 */
export async function renewPhotonTa() {
  let home;
  try {
    home = await request(HOME_URL, HEADERS);
  } catch (err) {
    console.warn(`[photon] renovación: falló el GET del home (${err.message})`);
    return false;
  }
  const fresh = taFromSetCookie(home);
  if (!fresh) return false;

  let resp;
  try {
    resp = await request(`${SEARCH_URL}?${QUERY}`, { ...HEADERS, cookie: `_photon_ta=${fresh}` });
  } catch {
    return false;
  }
  const json = parseBody(resp);
  if (!json || json.error || Number(resp?.status) !== 200) return false;

  taStore.set('global', fresh);
  console.log('[photon] _photon_ta renovada y guardada en data/photon_ta.json');
  return true;
}

/** true si Photon está rechazando la cookie actual. */
export function photonTaSource() {
  const stored = String(taStore.get('global') || '').trim();
  if (stored) return 'data/photon_ta.json';
  if (process.env.PHOTON_TA) return 'env PHOTON_TA';
  return 'embebida';
}
