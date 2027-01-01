#!/usr/bin/env node
/**
 * Visor de gráficos — servidor.
 * Sin dependencias externas: estáticos + velas de Yahoo/StockAnalysis/Nasdaq con
 * caché en SQLite (node:sqlite) + dibujos persistidos por ticker.
 *
 * Variables de entorno: PORT, VISOR_DATA, LISTAS_FILE, MONITOR_API, CARTERA_API,
 * CARTERA_DATA, ANALYZER_STATE, SEC_UA.
 */
const http = require('http');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const store = require('./store');
const MERCADO = require('./lib/mercado');
// data.sec.gov resuelve IPv6 que en esta red no sale; sin esto fetch falla
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (_) {}

const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.VISOR_DATA || path.join(ROOT, 'data');
const CACHE = path.join(DATA, 'cache');
const DRAW = path.join(DATA, 'drawings');
const INTRADIA = path.join(DATA, 'intradia');
// Listas de seguimiento. Es un JSON propio; si además corrés un monitor de
// precios, podés apuntarlo con MONITOR_API para que la portada use sus datos.
const LISTAS_FILE = process.env.LISTAS_FILE || path.join(DATA, 'watchlists.json');
// primer arranque: las listas de ejemplo pasan a ser las reales
const LISTAS_EJEMPLO = path.join(ROOT, 'data', 'watchlists.example.json');
if (!fs.existsSync(LISTAS_FILE) && fs.existsSync(LISTAS_EJEMPLO)) {
  try { fs.copyFileSync(LISTAS_EJEMPLO, LISTAS_FILE); } catch (_) { /* sin permiso: sigue */ }
}
const MONITOR_API = process.env.MONITOR_API || '';
const CACHE_TTL_MS = 10 * 60 * 1000;
const INTRADAY_TTL_MS = 5 * 60 * 1000;

// Qué representa cada vela. 1s = semana, 1M = mes, 1y = año (etiquetas del usuario: 1s/1m/1a).
const TFS = ['1h', '3h', '1d', '1w', '1M', '1y', '5m', '15m'];

// Símbolos que siempre están en el navegador de tickers. El resto se completa
// con lo que haya en las listas y en el libro de operaciones.
const SYMBOLS_BASE = (process.env.SYMBOLS_BASE || 'SPY,AAPL,MSFT,NVDA,GOOGL')
  .split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
const SYMBOLS = SYMBOLS_BASE.slice();   // se completa al arrancar con tickersConOps()

// El ledger guarda el ticker local (BYMA); el gráfico necesita el de EE.UU.
const LOCAL_A_CHART = { PAMP: 'PAM', YPFD: 'YPF', IRSA: 'IRS' };
const CHART_A_LOCAL = { PAM: 'PAMP', YPF: 'YPFD', IRS: 'IRSA' };
// Sin cotización en EE.UU. (ONs y locales): no se pueden graficar acá.
const SIN_GRAFICO = new Set(['TLCTO', 'YM39O', 'SAMI', 'COME', 'YMCIO', 'YMCJO', 'MRCAO', 'TLC1O']);
// ...salvo estas: no se grafican, pero sí se tienne en cuenta en la cartera
const ON_SIN_GRAFICO = new Set(['TLCTO', 'YM39O', 'YMCIO', 'YMCJO', 'TLC1O']);
// assetClass para el fallback de Nasdaq
const ASSET_CLASS = { SPY: 'etf', QQQ: 'etf', DIA: 'etf', IWM: 'etf' };
for (const s of SYMBOLS) if (!ASSET_CLASS[s]) ASSET_CLASS[s] = 'stocks';

// rangos -> parámetros de StockAnalysis (fuente primaria) y días para Nasdaq (fallback)
const RANGES = {
  '3M': { saRange: '3M', period: 'Daily', days: 130, yahooRange: '3mo', yahooInterval: '1d' },
  '6M': { saRange: '6M', period: 'Daily', days: 220, yahooRange: '6mo', yahooInterval: '1d' },
  '1A': { saRange: '1Y', period: 'Daily', days: 400, yahooRange: '1y', yahooInterval: '1d' },
  '2A': { saRange: '2Y', period: 'Daily', days: 760, yahooRange: '2y', yahooInterval: '1d' },
  '5A': { saRange: '5Y', period: 'Weekly', days: 1900, yahooRange: '5y', yahooInterval: '1wk' },
  MAX: { saRange: '10Y', period: 'Monthly', days: 40000, yahooRange: 'max', yahooInterval: '1mo' },
};

for (const d of [DATA, CACHE, DRAW, INTRADIA]) fs.mkdirSync(d, { recursive: true });

// migración: los acumulados en JSON de la versión anterior pasan a la base
try {
  for (const f of fs.readdirSync(INTRADIA)) {
    if (!f.endsWith('.json')) continue;
    const sym = f.replace(/\.json$/, '');
    const raw = JSON.parse(fs.readFileSync(path.join(INTRADIA, f), 'utf8'));
    if (raw && Array.isArray(raw.bars) && raw.bars.length) {
      const n = store.guardarVelas(sym, '1m', raw.bars);
      console.log(`migrado ${sym}: ${n} minutos`);
    }
  }
} catch (e) {
  console.warn('migración intradía:', e.message);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const pideGzip = String((res.req && res.req.headers['accept-encoding']) || '').includes('gzip');
  if (pideGzip && body.length > 8192) {
    // el histórico completo son ~1,8 MB de JSON: en el celular se nota
    zlib.gzip(body, (err, gz) => {
      if (err) {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      }
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-encoding': 'gzip',
        vary: 'Accept-Encoding',
      });
      res.end(gz);
    });
    return;
  }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

/** fetch con corte: una fuente colgada no puede dejar el gráfico en "cargando". */
function pedir(url, opts = {}) {
  const signal = AbortSignal.timeout(opts.timeout || 9000);
  return fetch(url, { ...opts, signal });
}

function dayString(offsetDays) {
  const d = new Date(Date.now() - offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

function num(v, isNasdaq) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const s = String(v).replace(/[$,\s]/g, '');
  const n = Number(s);
  return isFinite(n) ? n : null;
}

/** Fuente primaria: StockAnalysis (JSON limpio, sin API key) */
async function fetchStockAnalysis(symbol, cfg) {
  const url =
    `https://stockanalysis.com/api/symbol/s/${encodeURIComponent(symbol.toLowerCase())}/history` +
    `?range=${cfg.saRange}&period=${cfg.period}`;
  const r = await pedir(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!r.ok) throw new Error(`stockanalysis ${r.status}`);
  const raw = await r.json();
  const rows = Array.isArray(raw?.data) ? raw.data.slice() : [];
  if (!rows.length) throw new Error('stockanalysis sin datos');
  rows.sort((a, b) => String(a.t).localeCompare(String(b.t))); // ascendente
  const bars = [];
  for (const row of rows) {
    const o = num(row.o), h = num(row.h), l = num(row.l), c = num(row.c);
    if (o == null || h == null || l == null || c == null) continue;
    bars.push({
      timestamp: Date.parse(`${row.t}T00:00:00Z`),
      open: o, high: h, low: l, close: c,
      volume: num(row.v) ?? 0,
    });
  }
  return { bars, source: 'stockanalysis' };
}

/** Fallback: API de Nasdaq (etf/stocks) */
async function fetchNasdaq(symbol, cfg) {
  const asset = ASSET_CLASS[symbol] || 'stocks';
  const url =
    `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/historical` +
    `?assetclass=${asset}&fromdate=${dayString(cfg.days)}&todate=${dayString(0)}&limit=9999`;
  const r = await pedir(url, {
    headers: { 'user-agent': UA, accept: 'application/json', 'accept-language': 'en-US,en;q=0.9' },
  });
  if (!r.ok) throw new Error(`nasdaq ${r.status}`);
  const raw = await r.json();
  const rows = raw?.data?.tradesTable?.rows || [];
  if (!rows.length) throw new Error('nasdaq sin datos');
  const bars = [];
  for (const row of rows) {
    const [m, d, y] = String(row.date).split('/').map(Number);
    if (!y) continue;
    const o = num(row.open, true), h = num(row.high, true), l = num(row.low, true), c = num(row.close, true);
    if (o == null || h == null || l == null || c == null) continue;
    bars.push({
      timestamp: Date.UTC(y, m - 1, d),
      open: o, high: h, low: l, close: c,
      volume: num(row.volume, true) ?? 0,
    });
  }
  bars.sort((a, b) => a.timestamp - b.timestamp);
  return { bars, source: 'nasdaq' };
}

/** Tercer intento: Yahoo */
/**
 * Cripto: Binance. Yahoo es la única fuente que tenía para los -USD y desde
 * diciembre nos devuelve 429 (el meta `yahoo1h:bloqueo` ya lo registraba), así
 * que BTC quedó congelado el 20-12 y el resto de las cripto el 13-12.
 * Binance no pide clave y trae el volumen en dólares reales (quoteAssetVolume,
 * índice 7 del kline), no en unidades del activo.
 */
const CRIPTO = (symbol) => /^[A-Z0-9]+-USD$/.test(symbol);

async function fetchBinance(symbol, cfg = {}) {
  const par = symbol.replace(/-USD$/, '') + 'USDT';
  const intervalo = cfg.binanceInterval || '1d';
  const limite = Math.min(1000, cfg.binanceLimit || 400);
  const url = `https://api.binance.com/api/v3/klines?symbol=${par}&interval=${intervalo}&limit=${limite}`;
  const r = await pedir(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!r.ok) throw new Error(`binance ${r.status}`);
  const raw = await r.json();
  if (!Array.isArray(raw) || !raw.length) throw new Error('binance sin datos');
  const bars = [];
  for (const k of raw) {
    const b = { timestamp: Number(k[0]), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +(k[7] ?? k[5]) || 0 };
    if ([b.open, b.high, b.low, b.close].every((x) => Number.isFinite(x))) bars.push(b);
  }
  if (!bars.length) throw new Error('binance sin velas válidas');
  return { bars, source: 'binance' };
}

async function fetchYahoo(symbol, cfg) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?range=${cfg.yahooRange}&interval=${cfg.yahooInterval}&includePrePost=false`;
  const r = await pedir(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!r.ok) throw new Error(`yahoo ${r.status}`);
  const raw = await r.json();
  const result = raw?.chart?.result?.[0];
  if (!result) throw new Error('yahoo sin datos');
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    bars.push({ timestamp: ts[i] * 1000, open: o, high: h, low: l, close: c, volume: q.volume?.[i] ?? 0 });
  }
  return { bars, source: 'yahoo' };
}

/** Une varias velas en una: primer open, último close, máximo/mínimo del tramo, volumen sumado. */
function mergeBars(bars) {
  const out = { timestamp: bars[0].timestamp, open: bars[0].open, high: bars[0].high, low: bars[0].low, close: bars[0].close, volume: 0 };
  for (const b of bars) {
    if (b.high > out.high) out.high = b.high;
    if (b.low < out.low) out.low = b.low;
    out.close = b.close;
    out.volume += b.volume || 0;
  }
  return out;
}

/** Agrupa velas en franjas de N horas contadas desde la apertura de Nueva York (9:30 ET). */
const _offCache = new Map();
function offsetNYcache(ms) {
  const dia = new Date(ms).toISOString().slice(0, 10);
  if (!_offCache.has(dia)) _offCache.set(dia, offsetNY(ms));
  return _offCache.get(dia);
}

function groupByHours(bars, horas, ancla = 0) {
  const out = [];
  let bucket = [];
  let clave = null;
  const minutos = horas * 60;
  for (const b of bars) {
    // hora de pared de Nueva York expresada como si fuera UTC
    const et = new Date(b.timestamp + offsetNYcache(b.timestamp) * 3600000);
    const delDia = et.getUTCHours() * 60 + et.getUTCMinutes();
    const franja = Math.floor((delDia - ancla) / minutos); // ancla 570 = 9:30 ET
    const k = `${et.toISOString().slice(0, 10)}#${franja}`;
    if (k !== clave) {
      if (bucket.length) out.push(mergeBars(bucket));
      bucket = [];
      clave = k;
    }
    bucket.push(b);
  }
  if (bucket.length) out.push(mergeBars(bucket));
  return out;
}

/** Agrupa por semana ISO (lunes), mes o año. */
function groupByPeriod(bars, tf) {
  const out = [];
  let bucket = [];
  let clave = null;
  for (const b of bars) {
    const d = new Date(b.timestamp);
    let k;
    if (tf === '1w') {
      // lunes de la semana (en UTC, sobre la fecha de la rueda)
      const lunes = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const dow = (lunes.getUTCDay() + 6) % 7; // 0 = lunes
      lunes.setUTCDate(lunes.getUTCDate() - dow);
      k = lunes.toISOString().slice(0, 10);
    } else if (tf === '1M') {
      k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    } else {
      k = String(d.getUTCFullYear());
    }
    if (k !== clave) {
      if (bucket.length) out.push(mergeBars(bucket));
      bucket = [];
      clave = k;
    }
    bucket.push(b);
  }
  if (bucket.length) out.push(mergeBars(bucket));
  return out;
}

/** Velas de 1 hora. Yahoo da hasta 730 días; es la única fuente horaria acá.
 *  Primera vez: se baja todo (730d). Después: solo los últimos días, porque la
 *  historia ya está en la base. Ante 429 se reintenta por el otro host de Yahoo. */
const YAHOO_HOSTS = ['query1', 'query2'];

/** Horarias por yfinance (python). La API cruda nos bloquea por IP: yfinance maneja
 *  cookies y crumb propios y pasa. Es el camino principal desde 2026-12-01. */
async function fetchIntradayYf(symbol, alcance) {
  const script = path.join(__dirname, 'python', 'fetch_1h.py');
  const { stdout } = await execFileP('python3', [script, symbol, alcance], {
    timeout: 180000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const j = JSON.parse(stdout);
  if (j.error) throw new Error(j.error);
  if (!Array.isArray(j.bars) || !j.bars.length) throw new Error('sin velas');
  return { symbol, source: `yfinance-1h-${alcance}`, updatedAt: Date.now(), bars: j.bars };
}

/** Velas reales de 5m/15m vía yfinance (mismo camino que 1h). */
async function fetchIntraYfInterval(symbol, interval, periodo) {
  const script = path.join(__dirname, 'python', 'fetch_intra.py');
  const { stdout } = await execFileP('python3', [script, symbol, interval, periodo], {
    timeout: 180000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const j = JSON.parse(stdout);
  if (j.error) throw new Error(j.error);
  if (!Array.isArray(j.bars) || !j.bars.length) throw new Error('sin velas');
  return { symbol, source: `yfinance-${interval}-${periodo}`, updatedAt: Date.now(), bars: j.bars };
}

async function fetchIntraday1h(symbol) {
  const cacheFile = path.join(CACHE, `${symbol}_intraday_1h.json`);
  const guardadas = store.resumen(symbol, '1h').n;
  const alcance = guardadas > 500 ? '5d' : '730d';
  try {
    const st = await fsp.stat(cacheFile);
    if (guardadas > 500 && Date.now() - st.mtimeMs < INTRADAY_TTL_MS) {
      const c = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
      if (c && Array.isArray(c.bars) && c.bars.length) return c;
    }
  } catch (_) {}

  const errores = [];
  try {
    const payload = await fetchIntradayYf(symbol, alcance);
    await fsp.writeFile(cacheFile, JSON.stringify(payload));
    return payload;
  } catch (e) {
    errores.push(`yfinance: ${e.message || e.name}`);
  }

  for (const host of YAHOO_HOSTS) {
    const url =
      `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
      `?range=${alcance}&interval=1h&includePrePost=false`;
    try {
      const r = await pedir(url, { headers: { 'user-agent': UA, accept: 'application/json' }, timeout: 20000 });
      const texto = await r.text();
      // Yahoo throttlea con 200 y cuerpo "Too Many Requests": no es JSON, hay que mirarlo.
      let raw = null;
      if (r.ok) { try { raw = JSON.parse(texto); } catch (_) {} }
      if (!raw && /too many/i.test(texto)) {
        store.setMeta(`yahoo1h:bloqueo`, Date.now() + 30 * 60 * 1000);
        errores.push(`${host}: throttle`);
        continue;
      }
      if (!r.ok) { errores.push(`${host}: HTTP ${r.status}`); continue; }
      if (!raw) { errores.push(`${host}: respuesta ilegible`); continue; }
      const result = raw?.chart?.result?.[0];
      if (!result) { errores.push(`${host}: sin datos`); continue; }
      const ts = result.timestamp || [];
      const q = result.indicators?.quote?.[0] || {};
      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
        if (o == null || h == null || l == null || c == null) continue;
        bars.push({ timestamp: ts[i] * 1000, open: o, high: h, low: l, close: c, volume: q.volume?.[i] ?? 0 });
      }
      if (!bars.length) { errores.push(`${host}: vacío`); continue; }
      const payload = { symbol, source: `yahoo-1h-${alcance}`, updatedAt: Date.now(), bars };
      await fsp.writeFile(cacheFile, JSON.stringify(payload));
      return payload;
    } catch (e) {
      errores.push(`${host}: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`);
    }
  }
  throw new Error(errores.join(' | '));
}

/** Offset de Nueva York (en horas, negativo) para una fecha dada. */
function offsetNY(ms) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' })
      .formatToParts(new Date(ms));
    const name = parts.find((x) => x.type === 'timeZoneName')?.value || 'GMT-05:00';
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    if (!m) return -5;
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) + Number(m[3]) / 60);
  } catch (_) {
    return -5;
  }
}

/**
 * Guarda lo que se va bajando de intradía en un archivo acumulativo por símbolo.
 * Yahoo está limitado seguido, pero el histórico se va armando día a día igual.
 */
async function acumularIntradia(symbol, nuevos) {
  const file = path.join(INTRADIA, `${symbol}.json`);
  let guardados = [];
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    guardados = Array.isArray(raw && raw.bars) ? raw.bars : [];
  } catch (_) {}
  const mapa = new Map();
  for (const b of guardados) mapa.set(b.timestamp, b);
  for (const b of nuevos) mapa.set(b.timestamp, b);
  const bars = [...mapa.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-150000);
  try {
    await fsp.writeFile(file + '.tmp', JSON.stringify({ symbol, updatedAt: Date.now(), bars }));
    await fsp.rename(file + '.tmp', file);
  } catch (_) {}
  return bars;
}

/** Plan B de intradía: Nasdaq devuelve puntos de 1 minuto de la rueda en curso. */
async function fetchNasdaqIntraday(symbol) {
  const asset = ASSET_CLASS[symbol] || 'stocks';
  const cacheFile = path.join(CACHE, `${symbol}_nasdaq_1m.json`);
  try {
    const st = await fsp.stat(cacheFile);
    if (Date.now() - st.mtimeMs < 2 * 60 * 1000) {
      const c = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
      if (c && Array.isArray(c.bars) && c.bars.length) return c;
    }
  } catch (_) {}
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/chart?assetclass=${asset}`;
  const r = await pedir(url, {
    headers: {
      'user-agent': UA,
      accept: 'application/json',
      'accept-language': 'en-US,en;q=0.9',
      origin: 'https://www.nasdaq.com',
      referer: 'https://www.nasdaq.com/',
    },
  });
  if (!r.ok) throw new Error(`nasdaq intradía ${r.status}`);
  const raw = await r.json();
  const pts = raw?.data?.chart || [];
  // OJO: el "volumeChart" de Nasdaq viene con precios, no con volúmenes → las velas armadas
  // desde acá no tienen volumen real (se deja en 0). Yahoo sí trae volumen.
  const bars = [];
  let previo = null;
  for (const q of pts) {
    if (!q || q.x == null || q.y == null) continue;
    const precio = num(q.y, true);
    if (precio == null || precio <= 0) continue;
    // Filtro de impresiones rotas (se vio un 694,5 con el papel en 732): salto > 3% entre minutos.
    if (previo != null && Math.abs(precio / previo - 1) > 0.03) continue;
    previo = precio;
    bars.push({
      // Nasdaq manda la hora de Nueva York escrita como si fuera UTC → la paso a UTC real.
      timestamp: q.x - offsetNY(q.x) * 3600000,
      open: precio, high: precio, low: precio, close: precio,
      volume: 0,
    });
  }
  if (!bars.length) throw new Error('nasdaq intradía vacío');
  bars.sort((a, b) => a.timestamp - b.timestamp);
  const payload = { symbol, source: 'nasdaq-1m', updatedAt: Date.now(), bars };
  await fsp.writeFile(cacheFile, JSON.stringify(payload));
  return payload;
}

function recortar(bars, days) {
  const corte = Date.now() - days * 86400000;
  const out = bars.filter((b) => b.timestamp >= corte);
  return out.length ? out : bars.slice(-120);
}

async function fetchDaily(symbol, rangeKey) {
  const cfg = RANGES[rangeKey] || RANGES['1A'];
  const cacheFile = path.join(CACHE, `${symbol}_${rangeKey}.json`);
  try {
    const st = await fsp.stat(cacheFile);
    if (Date.now() - st.mtimeMs < CACHE_TTL_MS) {
      return JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
    }
  } catch (_) {}

  const errors = [];
  let got = null;
  for (const fn of [fetchStockAnalysis, fetchNasdaq, fetchYahoo]) {
    try {
      const res = await fn(symbol, cfg);
      if (res && res.bars && res.bars.length) { got = res; break; }
      errors.push(`${fn.name}: sin barras`);
    } catch (e) {
      errors.push(`${fn.name}: ${e.message}`);
    }
  }
  if (!got) throw new Error('datos no disponibles — ' + errors.join(' | '));

  const bars = got.bars;
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const changePct = prev && prev.close ? ((last.close - prev.close) / prev.close) * 100 : null;

  const payload = {
    symbol,
    range: rangeKey,
    currency: 'USD',
    price: last.close,
    changePct,
    source: got.source,
    updatedAt: Date.now(),
    bars,
  };
  await fsp.writeFile(cacheFile, JSON.stringify(payload));
  return payload;
}

/** Historia diaria COMPLETA desde el nacimiento del papel.
    `range=max` en Yahoo devuelve velas mensuales (por eso el gráfico moría en 5 años);
    con period1=0 devuelve todas las ruedas diarias. */
async function fetchDailyYahooFull(symbol) {
  // Yahoo devuelve 429 con el UA de Linux en esta consulta larga: va con UA de
  // escritorio Windows y, si igual falla, prueba el otro host.
  const UA_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const cab = { 'user-agent': UA_WIN, accept: '*/*', 'accept-language': 'en-US,en;q=0.9' };
  const qs = `?period1=0&period2=9999999999&interval=1d&includePrePost=false&events=div%2Csplit`;
  const errores = [];
  let raw = null;
  for (const host of ['query1', 'query2']) {
    try {
      const r = await pedir(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}${qs}`,
        { headers: cab, timeout: 25000 });
      if (!r.ok) { errores.push(`${host} ${r.status}`); continue; }
      raw = await r.json();
      break;
    } catch (e) { errores.push(`${host} ${e.message}`); }
  }
  if (!raw) throw new Error('yahoo histórico: ' + errores.join(' | '));
  const result = raw?.chart?.result?.[0];
  if (!result) throw new Error('yahoo histórico sin datos');
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const c = num(q.close?.[i]);
    if (c == null) continue;
    bars.push({
      timestamp: ts[i] * 1000,
      open: num(q.open?.[i]) ?? c,
      high: num(q.high?.[i]) ?? c,
      low: num(q.low?.[i]) ?? c,
      close: c,
      volume: num(q.volume?.[i]) ?? 0,
    });
  }
  if (!bars.length) throw new Error('yahoo histórico vacío');
  return { bars, source: 'yahoo-full' };
}

/** Velas diarias crudas de Yahoo (para agrupar por semana/mes/año sin heredar el período de StockAnalysis). */
async function fetchDailyYahoo(symbol, cfg) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?range=${cfg.yahooRange}&interval=1d&includePrePost=false`;
  const r = await pedir(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!r.ok) throw new Error(`yahoo diario ${r.status}`);
  const raw = await r.json();
  const result = raw?.chart?.result?.[0];
  if (!result) throw new Error('yahoo diario sin datos');
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    bars.push({ timestamp: ts[i] * 1000, open: o, high: h, low: l, close: c, volume: q.volume?.[i] ?? 0 });
  }
  if (!bars.length) throw new Error('yahoo diario vacío');
  return bars;
}

/** Arma el payload final para un timeframe dado. */
/* ---------- fechas de rueda (Nueva York) ---------- */
function partesNY(ms) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return { dia: `${p.year}-${p.month}-${p.day}`, minutos: Number(p.hour) * 60 + Number(p.minute), dow: p.weekday };
}

/** Última rueda que ya debería estar cerrada (para saber si hay que actualizar). */
function ruedaEsperada(ms = Date.now()) {
  const cierreDelDia = (d) => MERCADO.cierreDelDia(d);
  let t = ms;
  for (let i = 0; i < 20; i++) {
    const { dia, minutos } = partesNY(t);
    // Día no hábil (fin de semana o feriado NYSE): retroceder.
    if (MERCADO.cierreDelDia(dia) == null) { t -= 86400000; continue; }
    // El cierre real del día (16:00 ET, 13:00 en medias ruedas) más un margen
    // para que llegue el cierre final. Antes era un 18:00 fijo: con eso, entre
    // las 16:00 y las 18:00 ET la última rueda se daba por no terminada y la
    // vela de hoy no se refrescaba.
    if (i === 0 && minutos < (cierreDelDia(dia) ?? 960) + 20) { t -= 86400000; continue; }
    return dia;
  }
  return partesNY(ms).dia;
}

function enRueda(ms = Date.now()) {
  return MERCADO.estado(ms).abierto;
}

/** Ventana de gracia después del cierre: la vela diaria final suele llegar unos
 *  minutos más tarde. Sirve para re-bajarla una última vez sin decir que hay rueda. */
function enGraciaPostCierre(ms = Date.now()) {
  const e = MERCADO.estado(ms);
  return e.cierre != null && e.minutos > e.cierre && e.minutos <= 20 * 60;
}

/** Cadena de fuentes para el diario: StockAnalysis → Nasdaq → Yahoo. */
async function traerDiario(symbol, completo) {
  const intentos = completo
    ? [
        [fetchDailyYahooFull, {}, 'yahoo-full'],
        [fetchStockAnalysis, { saRange: '10Y', period: 'Daily' }, 'stockanalysis-10y'],
        [fetchNasdaq, { days: 3700, assetClass: ASSET_CLASS[symbol] }, 'nasdaq'],
        [fetchYahoo, { yahooRange: '10y', yahooInterval: '1d' }, 'yahoo'],
      ]
    : [
        [fetchStockAnalysis, { saRange: '3M', period: 'Daily' }, 'stockanalysis-3m'],
        [fetchNasdaq, { days: 130, assetClass: ASSET_CLASS[symbol] }, 'nasdaq'],
        [fetchYahoo, { yahooRange: '3mo', yahooInterval: '1d' }, 'yahoo'],
      ];
  // cripto: Binance primero (Yahoo nos tiene bloqueados con 429)
  if (CRIPTO(symbol)) {
    intentos.unshift([fetchBinance, { binanceLimit: completo ? 1000 : 130 }, 'binance']);
  }
  if (SOLO_YAHOO(symbol)) {
    intentos.unshift([fetchYahoo, { yahooRange: completo ? '10y' : '3mo', yahooInterval: '1d' }, 'yahoo']);
  }
  const errores = [];
  for (const [fn, cfg, nombre] of intentos) {
    try {
      const r = await fn(symbol, cfg);
      if (r && r.bars && r.bars.length) return { bars: r.bars, source: nombre };
      errores.push(`${nombre}: sin barras`);
    } catch (e) {
      errores.push(`${nombre}: ${e.message}`);
    }
  }
  throw new Error('sin datos diarios — ' + errores.join(' | '));
}

/** Cripto y futuros: Yahoo es la única fuente que trae volumen confiable de
    estos instrumentos. Nasdaq y stockanalysis devuelven contratos inventados o
    en miles, y así el volumen operado queda sin sentido. */
const SOLO_YAHOO = (symbol) => /[=^]/.test(symbol) || /-USD$/.test(symbol);

/** Deja la serie diaria del símbolo guardada y al día en la base propia. */
async function asegurarDiario(symbol) {
  const { n, ultimo } = store.resumen(symbol, '1d');
  // cripto opera 24/7: la vela esperada es la de hoy en Nueva York, no la de
  // la última rueda de NYSE. Si no, BTC se quedaba un día atrás.
  const esperada = CRIPTO(symbol) ? partesNY(Date.now()).dia : ruedaEsperada();
  const ultimoDia = ultimo ? new Date(ultimo).toISOString().slice(0, 10) : null;
  // Durante la rueda la última vela diaria todavía se está formando: hay que
  // re-bajarla para que su cierre/volumen no queden congelados a mitad de sesión
  // (caso AAPL: 340.80 guardado vs 338.65 real). Fuera de rueda alcanza con tener
  // la vela esperada ya guardada.
  const activo = CRIPTO(symbol) || enRueda() || enGraciaPostCierre();
  const formando = activo && ultimoDia === esperada;

  // Segunda red: una vela de HOY guardada ANTES del cierre quedó con el precio
  // de media sesión y ya no se refrescaría más (la rueda figura completa). Caso
  // MELI: 1.455 guardado a media rueda contra 1.478,85 de cierre real, y el
  // panel —que usa el monitor— decía +0,94% mientras el gráfico mostraba −0,68%.
  const hoyNY = partesNY(Date.now());
  const cierreHoy = MERCADO.cierreDelDia(hoyNY.dia);
  const trasCierre = cierreHoy != null && hoyNY.minutos >= cierreHoy + 20;
  const marcaBarra = Number(store.getMeta(`diario:barra:${symbol}`) || 0);
  const cierreMs = Date.now() - Math.max(0, hoyNY.minutos - (cierreHoy + 20)) * 60000;
  const velaDeHoyFria = trasCierre && ultimoDia === hoyNY.dia && marcaBarra < cierreMs;

  if (!formando && !velaDeHoyFria && n >= 60 && ultimoDia && ultimoDia >= esperada) {
    return { source: 'base', actualizado: false };
  }

  // Si hay datos pero la red viene fallando, no martillamos: un intento cada 8 minutos
  // (2 minutos mientras la rueda está abierta, para la vela en formación).
  const clave = velaDeHoyFria ? `diario:cierre:${symbol}` : `diario:${symbol}:intento`;
  const esperaDiario = velaDeHoyFria ? 15 * 60 * 1000
    : (enRueda() || enGraciaPostCierre()) ? 2 * 60 * 1000 : 8 * 60 * 1000;
  const esperaCripto = 3 * 60 * 1000;
  if (n > 0 && Date.now() - Number(store.getMeta(clave) || 0) < (CRIPTO(symbol) ? esperaCripto : esperaDiario)) {
    return { source: 'base', actualizado: false };
  }
  store.setMeta(clave, Date.now());
  try {
    const r = await traerDiario(symbol, n < 60);
    // La vela del día se guarda aunque esté en formación: el upsert la actualiza
    // en cada visita, así el gráfico diario muestra el precio real del momento.
    store.guardarVelas(symbol, '1d', r.bars);
    store.setMeta(`diario:barra:${symbol}`, Date.now());
    return { source: r.source, actualizado: true, nuevas: r.bars.length };
  } catch (e) {
    if (n > 0) return { source: 'base', actualizado: false, error: e.message };
    throw e;
  }
}

/** Baja una vez la historia completa del papel y la mezcla con lo que ya hay.
    Se marca en meta para no repetirlo: sirve para el rango MAX. */
async function asegurarCompleto(symbol) {
  const clave = `diario:completo:${symbol}`;
  if (store.getMeta(clave)) return { hecho: false, n: 0 };
  const antes = store.resumen(symbol, '1d').n;
  try {
    const r = await fetchDailyYahooFull(symbol);
    const n = store.guardarVelas(symbol, '1d', r.bars);
    store.setMeta(clave, Date.now());
    console.log(`historia completa ${symbol}: ${r.bars.length} velas (${n} nuevas)`);
    return { hecho: true, n: r.bars.length, antes };
  } catch (e) {
    console.error(`historia completa ${symbol}: ${e.message}`);
    return { hecho: false, n: 0, error: e.message };
  }
}

/** Intradía: Yahoo horario (2 años) + Nasdaq minuto a minuto (rueda en curso). */
/** Series intradía finas (5m / 15m). Yahoo permite hasta 60 días de histórico
 *  en ambas resoluciones; guardamos lo que venga y el cliente decide cuánto ver. */
const PERIODOS_INTRA = { '5m': '5d', '15m': '1mo' };

async function asegurarSerieIntra(symbol, tf) {
  const periodo = PERIODOS_INTRA[tf];
  if (!periodo) return false;
  const clave = `intra:${tf}:${symbol}:intento`;
  const espera = enRueda() ? 60 * 1000 : 30 * 60 * 1000;
  if (Date.now() - Number(store.getMeta(clave) || 0) < espera) return false;
  store.setMeta(clave, Date.now());
  try {
    const r = await fetchIntraYfInterval(symbol, tf, periodo);
    const n = store.guardarVelas(symbol, tf, r.bars);
    console.log(`intradía ${tf} ${symbol}: ${n} velas`);
    return true;
  } catch (e) {
    console.error(`intradía ${tf} ${symbol}: ${e.name || ''} ${e.message}`);
    return false;
  }
}

async function asegurarIntradia(symbol) {
  const marcas = [];
  const kY = `yahoo1h:${symbol}:intento`;
  const bloqueadoHasta = Number(store.getMeta('yahoo1h:bloqueo') || 0);
  if (Date.now() > bloqueadoHasta && Date.now() - Number(store.getMeta(kY) || 0) > 10 * 60 * 1000) {
    store.setMeta(kY, Date.now());
    try {
      const y = await fetchIntraday1h(symbol);
      const n = store.guardarVelas(symbol, '1h', y.bars);
      marcas.push('yahoo1h');
      console.log(`intradía 1h ${symbol}: ${n} velas`);
    } catch (e) {
      console.error(`intradía 1h ${symbol}: ${e.name || ''} ${e.message}`);
    }
  }
  const espera = enRueda() ? 60 * 1000 : 30 * 60 * 1000;
  const kN = `nasdaq1m:${symbol}:intento`;
  if (Date.now() - Number(store.getMeta(kN) || 0) > espera) {
    store.setMeta(kN, Date.now());
    try {
      const m = await fetchNasdaqIntraday(symbol);
      store.guardarVelas(symbol, '1m', m.bars);
      marcas.push('nasdaq1m');
    } catch (e) {
      console.error(`intradía 1m ${symbol}: ${e.name || ''} ${e.message}`);
    }
  }
  return marcas;
}

/** Una vela por rueda. La base junta series de distintas fuentes que fechan el
 *  mismo día a distinta hora (00:00 UTC las viejas, 13:30/14:30 UTC las de Yahoo),
 *  y así cada vela aparecía duplicada en el gráfico y el imán se enganchaba a la
 *  copia equivocada. Se queda con la más nueva de cada rueda (la de Yahoo). */
function unaPorRueda(bars) {
  const mapa = new Map();
  for (const b of bars) {
    const dia = new Date(b.timestamp).toISOString().slice(0, 10);
    const prev = mapa.get(dia);
    if (!prev || b.timestamp > prev.timestamp) mapa.set(dia, b);
  }
  return [...mapa.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** Serie horaria: minutos agrupados a 1h + velas horarias que ya vinieron de Yahoo. */
function velasHorarias(symbol) {
  const mapa = new Map();
  for (const b of groupByHours(store.leerVelas(symbol, '1m'), 1, 0)) mapa.set(b.timestamp, b);
  for (const b of store.leerVelas(symbol, '1h')) mapa.set(b.timestamp, b); // Yahoo tiene volumen
  return [...mapa.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** Arma la respuesta del gráfico leyendo la base propia (la red solo se toca si está vieja). */
async function fetchBars(symbol, rangeKey, tfRaw) {
  const tf = TFS.includes(tfRaw) ? tfRaw : '1d';
  if (tf === '5m' || tf === '15m') {
    // Velas intradía REALES: se bajan de yfinance a la serie propia '5m'/'15m'.
    // Nunca se derivan de la serie diaria (eso daba velas diarias disfrazadas).
    await asegurarSerieIntra(symbol, tf);
    const velas = store.leerVelas(symbol, tf, 0)
      .map((b) => ({ ...b, session: 'regular' }))
      .sort((a, b) => a.timestamp - b.timestamp); // ascendente: el chart lo exige
    const bars = velas;

    // Cambio porcentual contra el cierre de la rueda anterior.
    const diarias = store.leerVelas(symbol, '1d', 0).sort((a, b) => a.timestamp - b.timestamp);
    const precio = bars.length ? bars[bars.length - 1].close : null;
    let prevCierre = null;
    if (diarias.length) {
      // buscar el último cierre diario que no sea el día de la última vela intradía
      const diaIntra = bars.length ? new Date(bars[bars.length - 1].timestamp).toISOString().slice(0, 10) : null;
      for (let i = diarias.length - 1; i >= 0; i--) {
        if (new Date(diarias[i].timestamp).toISOString().slice(0, 10) !== diaIntra) { prevCierre = diarias[i].close; break; }
      }
    }
    const changePct = (precio != null && prevCierre) ? ((precio - prevCierre) / prevCierre) * 100 : null;

    const aviso = bars.length ? null : `sin velas ${tf} todavía`;
    return {
      symbol,
      range: rangeKey,
      tf,
      currency: 'USD',
      price: precio,
      changePct,
      source: 'base',
      actualizado: false,
      aviso,
      guardadas: bars.length,
      updatedAt: Date.now(),
      bars,
    };
  }
  // bonos argentinos: si no hay velas propias, traerlas de data912
  if (store.resumen(symbol, '1d').n < 2) await asegurarSerieAr(symbol);
  const cfg = RANGES[rangeKey] || RANGES['1A'];
  let bars = [];
  let origen = '';
  let aviso = null;
  let actualizado = false;

  if (tf === '1h' || tf === '3h') {
    const marcas = await asegurarIntradia(symbol);
    actualizado = marcas.length > 0;
    // Hasta 730 días de horarias: el cliente elige cuánto se ve y el resto queda para arrastrar.
    const horas = recortar(velasHorarias(symbol), 730);
    bars = groupByHours(horas, tf === '3h' ? 3 : 1, tf === '3h' ? 570 : 0);
    origen = store.resumen(symbol, '1h').n > 0 && marcas.includes('yahoo1h') ? 'base+yahoo1h' : 'base(1m)';
  } else {
    const r = await asegurarDiario(symbol).catch((e) => ({ source: 'base', error: e.message }));
    // MAX: la base sólo tenía ~5 años; se completa una vez con toda la vida del papel
    if (rangeKey === 'MAX') await asegurarCompleto(symbol);
    actualizado = !!r.actualizado;
    aviso = r.error || null;
    origen = r.source;
    const diarias = unaPorRueda(store.leerVelas(symbol, '1d', Date.now() - cfg.days * 86400000));
    bars = tf === '1d' ? diarias : groupByPeriod(diarias, tf);
  }
  if (!bars.length) throw new Error(`no hay velas guardadas de ${symbol}${aviso ? ' — ' + aviso : ' — probá de nuevo en un minuto'}`);

  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  return {
    symbol,
    range: rangeKey,
    tf,
    currency: 'USD',
    price: last.close,
    changePct: prev && prev.close ? ((last.close - prev.close) / prev.close) * 100 : null,
    source: origen,
    actualizado,
    aviso,
    guardadas: store.resumen(symbol, tf === '1h' || tf === '3h' ? '1m' : '1d').n,
    updatedAt: Date.now(),
    bars,
  };
}

/* ---------- operaciones de la cartera ----------
   Fuente viva: el servidor de cartera (serve.py, puerto 9000), que ya resuelve
   el ledger de cada broker. No se escanea el filesystem buscando JSON. */
const CARTERA_API = process.env.CARTERA_API || 'http://127.0.0.1:9000';
const OPS_TTL_MS = 10 * 60 * 1000;
const opsCache = new Map();

function carteraGet(ruta, ms = 8000) {
  return new Promise((resolve) => {
    const req = http.get(CARTERA_API + ruta, { timeout: ms }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (_) { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/* POST al servicio de cartera: se usa para dar de alta una cartera nueva desde
   el formulario. Devuelve {ok, datos} o {ok:false, error} con el mensaje que
   mandó el servicio, para poder mostrarlo tal cual. */
function carteraPost(ruta, cuerpo, ms = 8000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(CARTERA_API + ruta); } catch (_) { return resolve({ ok: false, error: 'servicio mal configurado' }); }
    const datos = JSON.stringify(cuerpo || {});
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout: ms,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(datos) },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let d = null;
        try { d = JSON.parse(body); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true, datos: d });
        else resolve({ ok: false, error: (d && d.error) || `HTTP ${res.statusCode}` });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'el servicio de cartera no contesta' }); });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    req.write(datos);
    req.end();
  });
}

/* ---------- costo promedio ----------
   Las operaciones vienen en pesos con el dólar implícito de ese día. Para poder
   dibujar el costo sobre el gráfico (que está en USD del subyacente) hay que
   pasar por el ratio del CEDEAR: 1 CEDEAR = ratio_b/ratio_a de la acción. */
const CARTERA_DATA = process.env.CARTERA_DATA || '';  // opcional: mapas de CEDEARs

/* Los ratios viajan con el repo (`data/cedears.json`): la tabla de BYMA es
   pública y sin ella el CCL de referencia y el costo de los CEDEARs quedan
   apagados. Si además hay un build de cartera propio (CARTERA_DATA), esa
   versión pisa la del repo porque suele ser más fresca. */
const CEDEAR_MAP = process.env.CEDEAR_MAP || path.join(__dirname, 'data', 'cedears.json');
let ratiosCache = { t: 0, mapa: new Map() };

function sumarRatios(mapa, archivo) {
  try {
    const j = JSON.parse(fs.readFileSync(archivo, 'utf8'));
    for (const grupo of [j.cedears, j.adrs, j.items]) {
      for (const [ticker, e] of Object.entries(grupo || {})) {
        const a = Number(e.ratio_a), b = Number(e.ratio_b);
        if (!(a > 0) || !(b > 0)) continue;
        mapa.set(String(ticker).toUpperCase(), { usa: e.usa || ticker, ratio: a / b });
      }
    }
  } catch (_) { /* archivo ausente o ilegible: se sigue con el resto */ }
}

function ratiosCedears() {
  if (Date.now() - ratiosCache.t < 60 * 60 * 1000 && ratiosCache.mapa.size) return ratiosCache.mapa;
  const mapa = new Map();
  sumarRatios(mapa, CEDEAR_MAP);
  if (CARTERA_DATA) {
    for (const f of ['cedear_map.json', 'adrs_argentinos.json']) {
      sumarRatios(mapa, path.join(CARTERA_DATA, f));
    }
  }
  ratiosCache = { t: Date.now(), mapa };
  return mapa;
}

/* CCL histórico (dólar implícito de los bonos, calculado en el build de
   carteras). Se usa para pasar a dólares las operaciones en pesos de papeles
   que no son CEDEAR (acción local / ADR argentino). */
let cclCache = { t: 0, serie: null };
function cclSerie() {
  if (cclCache.serie && Date.now() - cclCache.t < 3600000) return cclCache.serie;
  let serie = {};
  try {
    serie = JSON.parse(fs.readFileSync(path.join(CARTERA_DATA, 'ccl_historico.json'), 'utf8'));
  } catch (_) { serie = {}; }
  cclCache = { t: Date.now(), serie };
  return serie;
}

/** CCL del día (o el último anterior si ese día no hubo rueda). */
function cclEn(fecha) {
  const serie = cclSerie();
  const claves = Object.keys(serie).sort();
  if (!claves.length) return null;
  if (fecha && serie[fecha]) return { valor: serie[fecha], exacto: true };
  let lo = 0, hi = claves.length - 1, mejor = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (claves[mid] <= (fecha || '9999')) { mejor = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (mejor < 0) return null;
  return { valor: serie[claves[mejor]], exacto: claves[mejor] === fecha, fecha: claves[mejor] };
}

/* ---------- CCL implícito del CEDEAR ----------
   Cada CEDEAR tiene su propio dólar: si el papel en pesos está caro respecto
   de la acción en dólares, su CCL implícito se despega del CCL de los bonos.
     CCL_t = precio_CEDEAR_ARS_t × ratio / precio_acción_USD_t
   La serie diaria sale del .BA de Yahoo; los puntos de cada operación, del
   dólar implícito que trae el boleto (lo que realmente se pagó ese día). */
const CCLBA_TTL = 6 * 60 * 60 * 1000;
const CCLBA_DIR = path.join(DATA, 'cache', 'ccl_ba');
const cclBaMem = new Map();
const cclBaEnCurso = new Map();

function leerBaGuardado(local) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CCLBA_DIR, `${local}.json`), 'utf8'));
    return j && Array.isArray(j.bars) ? j : null;
  } catch (_) { return null; }
}

/** Cierres del CEDEAR en pesos. Yahoo crudo da 429; yfinance lo resuelve. */
async function serieBa(local, { forzar = false } = {}) {
  const hit = cclBaMem.get(local);
  if (!forzar && hit && Date.now() - hit.t < CCLBA_TTL && hit.bars.length) return hit.bars;
  const guardado = leerBaGuardado(local);
  if (!forzar && guardado && Date.now() - Date.parse(guardado.t || 0) < CCLBA_TTL && guardado.bars.length) {
    cclBaMem.set(local, { t: Date.parse(guardado.t), bars: guardado.bars });
    return guardado.bars;
  }
  if (cclBaEnCurso.has(local)) return cclBaEnCurso.get(local);

  const tarea = (async () => {
    let bars = [];
    try {
      const salida = await new Promise((resolve) => {
        const py = spawn('python3', [path.join(__dirname, 'python', 'fetch_ba.py'), local, '2y'],
          { timeout: 90000 });
        let out = '';
        py.stdout.on('data', (c) => { out += c; });
        py.on('error', () => resolve(''));
        py.on('close', () => resolve(out));
      });
      const j = salida ? JSON.parse(salida) : null;
      if (j && Array.isArray(j.bars)) bars = j.bars;
      if (j && j.error) console.error('serieBa', local, j.error);
    } catch (e) { console.error('serieBa', local, e.message); }

    if (bars.length) {
      try {
        fs.mkdirSync(CCLBA_DIR, { recursive: true });
        fs.writeFileSync(path.join(CCLBA_DIR, `${local}.json`),
          JSON.stringify({ t: new Date().toISOString(), symbol: `${local}.BA`, bars }));
      } catch (_) {}
      cclBaMem.set(local, { t: Date.now(), bars });
      return bars;
    }
    if (guardado && guardado.bars.length) {   // mejor viejo que nada
      cclBaMem.set(local, { t: Date.now() - CCLBA_TTL + 10 * 60 * 1000, bars: guardado.bars });
      return guardado.bars;
    }
    return [];
  })();
  cclBaEnCurso.set(local, tarea);
  try { return await tarea; } finally { cclBaEnCurso.delete(local); }
}

function fechaDeTs(ts) {
  return new Date(Number(ts)).toISOString().slice(0, 10);
}

/* ---------- CCL de mercado (referencia en vivo) ----------
   La serie de ccl_historico.json se armaba en un build de carteras y quedó
   parada; una línea roja con el dato de octubre no dice nada. La referencia
   se calcula ahora con el CCL implícito de los papeles más operados —los
   CEDEARs de afuera y los ADRs argentinos con más volumen— y se toma la
   MEDIANA de cada rueda: el promedio simple se lo lleva puesto un papel
   desarbitrado, la mediana no. */
// [ticker local en BYMA, clave en el mapa de ratios]
// Canasta para el CCL promedio del mercado: sólo papeles que SON CEDEAR (ratio
// N:1 sobre la acción de EE.UU.). Una acción local como PAMP o YPFD tiene ratio
// 1:1 y su "CCL" da 70 o 176, así que entraba a la canasta y la corrida entera
// del promedio; el filtro de ±15% la descartaba, pero es ruido al pedo.
const REF_BASKET = [
  ['GGAL', 'GGAL'], ['MELI', 'MELI'], ['AAPL', 'AAPL'], ['MSFT', 'MSFT'],
  ['NVDA', 'NVDA'], ['KO', 'KO'], ['AMZN', 'AMZN'], ['CEPU', 'CEPU'],
  ['TSM', 'TSM'], ['AVGO', 'AVGO'],
];
let refCclCache = { t: 0, mapa: null, usados: [] };

async function refCclSerie() {
  if (refCclCache.mapa && Date.now() - refCclCache.t < 60 * 60 * 1000) return refCclCache;
  const rMap = ratiosCedears();

  const porFecha = new Map();   // fecha -> [ccl, ...]
  const usados = [];
  await Promise.all(REF_BASKET.map(async ([local, clave]) => {
    const rv = rMap.get(clave) || rMap.get(local);
    const ratio = rv && rv.ratio > 0 ? rv.ratio : null;
    if (!ratio) return;
    const us = new Map();
    try {
      // el precio en dólares es el del subyacente, no el del ticker local;
      // cierresDe baja la serie si todavía no está en la caché (clon nuevo)
      for (const [fecha, close] of await cierresDe(rv.usa || clave)) us.set(fecha, close);
    } catch (_) { return; }
    if (!us.size) return;
    const ba = await serieBa(local);
    let n = 0;
    for (const b of ba) {
      const c = us.get(b.fecha);
      if (!(c > 0) || !(b.cierre > 0)) continue;
      const ccl = b.cierre * ratio / c;
      if (!(ccl > 0)) continue;
      if (!porFecha.has(b.fecha)) porFecha.set(b.fecha, []);
      porFecha.get(b.fecha).push(ccl);
      n++;
    }
    if (n) usados.push(local);
  }));

  const mapa = new Map();
  for (const [fecha, vals] of porFecha) {
    if (vals.length < 3) continue;   // con dos papeles la mediana no es mediana
    vals.sort((a, b) => a - b);
    let med = vals[vals.length >> 1];
    if (vals.length % 2 === 0) med = (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;
    const cerca = vals.filter((x) => x > med * 0.85 && x < med * 1.15);
    if (cerca.length >= 3) {
      cerca.sort((a, b) => a - b);
      med = cerca[cerca.length >> 1];
      if (cerca.length % 2 === 0) med = (cerca[cerca.length / 2 - 1] + cerca[cerca.length / 2]) / 2;
    }
    mapa.set(fecha, +med.toFixed(2));
  }

  // Sin canasta (sin red o sin cachés), lo último que haya del build de bonos
  // sirve como piso: vale más un dato viejo que ninguna referencia.
  if (!mapa.size) {
    for (const [fecha, valor] of Object.entries(cclSerie())) {
      if (Number(valor) > 0) mapa.set(fecha, Number(valor));
    }
  }
  refCclCache = { t: Date.now(), mapa, usados: usados.sort() };
  return refCclCache;
}

/** Referencia de mercado para una fecha: exacta o la última rueda anterior. */
function refCclEn(mapa, fecha) {
  if (!mapa || !mapa.size) return null;
  if (mapa.has(fecha)) return { valor: mapa.get(fecha), exacto: true, fecha };
  let mejor = null;
  for (const [f, v] of mapa) if (f <= fecha && (!mejor || f > mejor.fecha)) mejor = { valor: v, exacto: false, fecha: f };
  return mejor;
}

/** CCL implícito del CEDEAR: serie diaria, serie del mercado y lo pagado en cada op. */
async function cclDe(symbol) {
  const local = CHART_A_LOCAL[symbol] || symbol;
  const rMap = ratiosCedears();
  const rv = rMap.get(local) || rMap.get(symbol);
  let ratio = rv && rv.ratio > 0 ? rv.ratio : null;

  const opsCrudas = [];
  try {
    const d = await operacionesDe(symbol);
    for (const o of (d.operaciones || [])) opsCrudas.push(o);
  } catch (_) {}

  // sin mapa de ratios, el que declare la última operación
  if (!ratio) {
    const conRatio = opsCrudas
      .map((o) => {
        const m = /^(\d+):(\d+)$/.exec(String(o.ratio_cedear || ''));
        return m ? Number(m[1]) / Number(m[2]) : 0;
      })
      .filter((x) => x > 0);
    ratio = conRatio.length ? conRatio[conRatio.length - 1] : 1;
  }

  // cierresDe baja la serie del subyacente si todavía no está en la caché
  const us = new Map();
  try {
    for (const [fecha, close] of await cierresDe(local)) us.set(fecha, close);
  } catch (_) {}

  const ba = await serieBa(local);
  const serie = [];
  for (const b of ba) {
    const c = us.get(b.fecha);
    if (!(c > 0)) continue;
    // se guardan las dos patas del cálculo: cierre del CEDEAR en pesos y cierre
    // de la acción en dólares de la MISMA rueda (no es intradiario)
    serie.push({ fecha: b.fecha, ccl: +(b.cierre * ratio / c).toFixed(2), precio: b.cierre, accion: c });
  }

  // CCL de mercado en las mismas fechas, para medir el desarbitraje. Sólo con
  // dato exacto de esa rueda; el visor arrastra la última referencia unos días
  // para que el borde derecho no quede en blanco.
  const ref = await refCclSerie();
  const mercado = serie.map((x) => {
    const r = refCclEn(ref.mapa, x.fecha);
    return { fecha: x.fecha, ccl: r && r.fecha === x.fecha ? r.valor : null };
  });
  const fechasRef = [...ref.mapa.keys()].sort();
  const mercado_fecha = fechasRef.length ? fechasRef[fechasRef.length - 1] : null;

  // Los boletos viejos traen el subyacente ajustado por splits y el precio en
  // pesos sin ajustar: su CCL implícito queda inflado. Se descartan los que no
  // están ni cerca del CCL de mercado de ese día.
  const ops = [];
  let descartadasOps = 0;
  for (const o of opsCrudas) {
    const ccl = Number(o.dolar_implicito);
    if (!(ccl > 0)) continue;
    const refDia = refCclEn(ref.mapa, String(o.fecha).slice(0, 10));
    const refVal = refDia ? refDia.valor : (cclEn(String(o.fecha).slice(0, 10))?.valor || null);
    if (refVal && (ccl > refVal * 3 || ccl < refVal * 0.3)) { descartadasOps++; continue; }
    ops.push({ fecha: String(o.fecha).slice(0, 10), tipo: o.tipo, ccl: +ccl.toFixed(2) });
  }
  ops.sort((a, b) => (a.fecha < b.fecha ? -1 : 1));

  const ult = serie.length ? serie[serie.length - 1] : null;
  const ultRef = ult ? refCclEn(ref.mapa, ult.fecha) : null;
  const ultMercado = ultRef ? ultRef.valor : null;
  const ventana = serie.slice(-20).map((x) => x.ccl);
  const prom20 = ventana.length ? +(ventana.reduce((a, x) => a + x, 0) / ventana.length).toFixed(2) : null;

  // ¿A qué precio en pesos tendría que estar el CEDEAR para que su CCL quede
  // igual a la referencia? Despejando de CCL = precio_ars × ratio / accion_usd:
  //     precio_ars = CCL_objetivo × accion_usd / ratio
  const accionUsd = ult ? ult.accion : null;
  const precioPara = (cclObj) =>
    (cclObj > 0 && accionUsd > 0 && ratio > 0)
      ? +(cclObj * accionUsd / ratio).toFixed(2) : null;
  const precioAhora = ult ? ult.precio : null;
  const precioProm20 = precioPara(prom20);
  const precioMercado = precioPara(ultMercado);
  const dist = (objetivo) =>
    (objetivo > 0 && precioAhora > 0)
      ? +(((objetivo - precioAhora) / precioAhora) * 100).toFixed(2) : null;

  return {
    symbol, local, ratio: +ratio.toFixed(2),
    serie, mercado, ops, ops_descartadas: descartadasOps,
    actual: ult ? ult.ccl : null,
    fecha: ult ? ult.fecha : null,
    mercado_actual: ultMercado, mercado_fecha, mercado_fuente: ref.usados,
    desvio_pct: ult && ultMercado ? +(((ult.ccl - ultMercado) / ultMercado) * 100).toFixed(2) : null,
    prom20,
    // de dónde sale el número, y qué precio lo devolvería a cada referencia
    precio_cedear: precioAhora ? +precioAhora.toFixed(2) : null,
    accion_usd: accionUsd ? +accionUsd.toFixed(2) : null,
    precio_prom20: precioProm20,
    precio_mercado: precioMercado,
    dist_prom20: dist(precioProm20),
    dist_mercado: dist(precioMercado),
    fuente: serie.length ? 'yahoo+.BA' : 'sin datos',
  };
}

/* ---------- CCL en vivo ----------
   Mientras la rueda está abierta el panel no puede quedarse con el cierre de
   ayer: se piden los últimos precios de las dos patas (papel .BA y acción en
   USD) y se recalcula el CCL con el mismo ratio. Los objetivos se recalculan
   con el precio en dólares en vivo, porque son los pesos los que tienen que
   ajustarse. La media de 20 ruedas NO se toca: sigue siendo de cierres. */
const livePreciosCache = new Map();
const LIVE_TTL_MS = 30 * 1000;

function preciosEnVivo(local, usa) {
  const hit = livePreciosCache.get(local);
  if (hit && Date.now() - hit.t < LIVE_TTL_MS) return Promise.resolve(hit.datos);
  return new Promise((resolve) => {
    const py = spawn('python3',
      [path.join(__dirname, 'python', 'fetch_live.py'), local, usa || local],
      { timeout: 30000 });
    let out = '';
    py.stdout.on('data', (c) => { out += c; });
    py.on('error', () => resolve(null));
    py.on('close', () => {
      let datos = null;
      try { datos = JSON.parse(out); } catch (_) { datos = null; }
      if (datos) livePreciosCache.set(local, { t: Date.now(), datos });
      resolve(datos);
    });
  });
}

/* CCL promedio del mercado EN VIVO: el implícito de una canasta de papeles de
   volumen (REF_BASKET), calculado con el último precio de las dos patas. Se usa
   la mediana y se descarta lo que se aleja ±15%, porque un papel con el .BA sin
   operar (o con el ratio desactualizado) mete un valor absurdo y corre la media.
   Decisión de producto (2026-12-21): la referencia es el promedio del mercado, no el
   promedio de las 20 ruedas del propio papel. */
const basketCache = { t: 0, datos: null };
const BASKET_TTL_MS = 60 * 1000;

function mediana(nums) {
  const v = nums.slice().sort((a, b) => a - b);
  const m = v[v.length >> 1];
  return v.length % 2 === 0 ? (v[(v.length / 2) - 1] + m) / 2 : m;
}

function cclMercadoEnVivo() {
  if (basketCache.datos && Date.now() - basketCache.t < BASKET_TTL_MS) {
    return Promise.resolve(basketCache.datos);
  }
  const pares = REF_BASKET.map(([local, clave]) => `${local}:${clave}`);
  return new Promise((resolve) => {
    const py = spawn('python3',
      [path.join(__dirname, 'python', 'fetch_basket.py'), ...pares], { timeout: 60000 });
    let out = '';
    py.stdout.on('data', (c) => { out += c; });
    py.on('error', () => resolve(null));
    py.on('close', () => {
      let j = null;
      try { j = JSON.parse(out); } catch (_) { j = null; }
      if (!j || !Array.isArray(j.papers)) { resolve(null); return; }
      const rMap = ratiosCedears();
      const cada = [];
      for (const p of j.papers) {
        const rv = rMap.get(p.local);
        const ratio = rv && rv.ratio > 0 ? rv.ratio : null;
        if (!ratio || !(p.ars > 0) || !(p.usd > 0)) continue;
        cada.push({ local: p.local, ccl: +(p.ars * ratio / p.usd).toFixed(2) });
      }
      if (cada.length < 3) { resolve(null); return; }
      const med = mediana(cada.map((x) => x.ccl));
      const cerca = cada.filter((x) => x.ccl > med * 0.85 && x.ccl < med * 1.15);
      const usados = cerca.length >= 3 ? cerca : cada;
      const datos = {
        ccl: +mediana(usados.map((x) => x.ccl)).toFixed(2),
        papeles: usados.length,
        usados: usados.map((x) => x.local).sort(),
        t: Date.now(),
      };
      basketCache.t = Date.now(); basketCache.datos = datos;
      resolve(datos);
    });
  });
}

async function cclEnVivo(symbol) {
  const base = await cclDe(symbol);
  if (base.actual == null) return { ...base, vivo: false };
  const rMap = ratiosCedears();
  const rv = rMap.get(base.local) || rMap.get(symbol);
  const usa = (rv && rv.usa) || base.local;
  const live = await preciosEnVivo(base.local, usa);
  // el "CCL promedio" del mercado se recalcula también en vivo con la canasta
  // de papeles líquidos; si no se puede, queda el de cierres
  const mercado = await cclMercadoEnVivo().catch(() => null);
  const pLocal = live && live.local ? Number(live.local.precio) : null;
  const pUsa = live && live.usa ? Number(live.usa.precio) : null;
  // sin las dos patas no hay CCL: mejor el cierre que un número inventado
  if (!(pLocal > 0) || !(pUsa > 0)) return { ...base, vivo: false };
  const ratio = base.ratio;
  const ccl = +(pLocal * ratio / pUsa).toFixed(2);
  const para = (obj) => (obj > 0 ? +(obj * pUsa / ratio).toFixed(2) : null);
  const dist = (obj) => (obj > 0 && pLocal > 0 ? +(((obj - pLocal) / pLocal) * 100).toFixed(2) : null);
  // Yahoo entrega el .BA con atraso (hoy ~20 min) mientras el precio en dólares
  // viene al día. Se informa la antigüedad de la pata en pesos para que el panel
  // no haga pasar por "ahora" un precio de hace un rato.
  const tsLocal = Date.parse(live.local.ts);
  const lagLocal = isFinite(tsLocal) ? Math.max(0, Math.round((Date.now() - tsLocal) / 60000)) : null;
  const horaLocal = isFinite(tsLocal)
    ? new Date(tsLocal).toLocaleTimeString('es-AR', {
        hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Argentina/Buenos_Aires',
      })
    : null;
  // referencia principal: CCL promedio del mercado (canasta en vivo si se pudo)
  const mercadoCcl = mercado && mercado.ccl > 0 ? mercado.ccl : base.mercado_actual;
  const precioProm20 = para(base.prom20);
  const precioMercado = para(mercadoCcl);
  return {
    ...base,
    vivo: true,
    hora_local: live.local.ts,
    papel_hora: horaLocal,
    lag_local_min: lagLocal,
    hora_usa: live.usa.ts,
    fuente_live: `último 1m (${live.local.fuente}/${live.usa.fuente})`,
    actual: ccl,
    precio_cedear: +pLocal.toFixed(2),
    accion_usd: +pUsa.toFixed(2),
    precio_prom20: precioProm20,
    precio_mercado: precioMercado,
    dist_prom20: dist(precioProm20),
    dist_mercado: dist(precioMercado),
    mercado_actual: mercadoCcl,
    mercado_live: !!(mercado && mercado.ccl > 0),
    mercado_papeles: mercado ? mercado.papeles : null,
    mercado_usados: mercado ? mercado.usados : null,
    mercado_fuente: mercado ? mercado.usados : base.mercado_fuente,
    desvio_pct: mercadoCcl > 0
      ? +(((ccl - mercadoCcl) / mercadoCcl) * 100).toFixed(2) : null,
  };
}

/** Cierres diarios del símbolo, indexados por fecha (para calibrar el costo
    contra el precio real de cada día). Si no hay serie guardada se intenta
    bajar una vez; si falla, se sigue sin referencia. */
const cierresCache = new Map();
async function cierresDe(symbol) {
  const hit = cierresCache.get(symbol);
  if (hit && Date.now() - hit.t < 30 * 60 * 1000) return hit.mapa;
  let velas = [];
  try { velas = store.leerVelas(symbol, '1d'); } catch (_) { velas = []; }
  if (!velas.length) {
    try { await asegurarDiario(symbol); velas = store.leerVelas(symbol, '1d'); } catch (_) { /* sin red */ }
  }
  const mapa = new Map();
  for (const v of velas) mapa.set(new Date(v.timestamp).toISOString().slice(0, 10), v.close);
  cierresCache.set(symbol, { t: Date.now(), mapa });
  return mapa;
}

function cierreEn(mapa, fecha) {
  if (!mapa || !mapa.size || !fecha) return null;
  if (mapa.has(fecha)) return mapa.get(fecha);
  let mejor = null;
  for (const [d, c] of mapa) { if (d <= fecha && (!mejor || d > mejor[0])) mejor = [d, c]; }
  if (mejor) return mejor[1];
  // fecha anterior a toda la serie: usar la primera
  let primera = null;
  for (const [d, c] of mapa) { if (!primera || d < primera[0]) primera = [d, c]; }
  return primera ? primera[1] : null;
}

/** Precio en USD por unidad operada, según la moneda real del boleto.
    Ojo: `precio_ars` se llama _ars pero en las operaciones en dólares guarda
    dólares por unidad, y `total_ars` puede seguir estando en pesos. */
function candidatosUsd(o) {
  const c = Number(o.cantidad), t = Number(o.total_ars), pa = Number(o.precio_ars);
  const di = Number(o.dolar_implicito);
  const out = [];
  if (!(c > 0) || !(t > 0)) return out;               // ajustes y splits con total 0
  if ((o.moneda || 'ARS') === 'USD') {
    if (pa > 0) out.push({ usd: pa, via: 'usd' });     // dólares por unidad
    const ccl = cclEn(o.fecha);
    if (ccl) out.push({ usd: (t / c) / ccl.valor, via: 'usd/ccl' });
  } else {
    if (pa > 0 && di > 0) out.push({ usd: pa / di, via: 'ledger' });
    if (di > 0) out.push({ usd: (t / c) / di, via: 'ledger/total' });
    const ccl = cclEn(o.fecha);
    if (ccl) out.push({ usd: (t / c) / ccl.valor, via: 'ccl' });
  }
  return out.filter((x) => x.usd > 0);
}

/** Ratio unidades-locales : subyacente. */
function ratioDeOp(symbol, local, o) {
  if (o.ratio_cedear) {
    const [a, b] = String(o.ratio_cedear).split(':').map(Number);
    if (a > 0 && b > 0) return a / b;
  }
  const r = ratiosCedears().get(local) || ratiosCedears().get(symbol);
  if (r && r.ratio > 0) return r.ratio;
  return 1;   // cuenta de EE.UU. u operación sin CEDEAR de por medio
}

/* ---------- ¿cambió la cartera? ----------
   El costo no cambia porque pase el tiempo, cambia cuando entra una operación.
   Se compara la firma del ledger (cantidad de operaciones + última fecha) que
   publica la API de cartera: si es la misma, se reusa lo calculado sin TTL. */
let firmasCache = { t: 0, mapa: new Map() };

async function firmasOps() {
  if (Date.now() - firmasCache.t < 60 * 1000 && firmasCache.mapa.size) return firmasCache.mapa;
  const mapa = new Map();
  try {
    const d = await carteraGet('/api/tickers');
    for (const row of (d && d.tickers) || []) {
      const local = String(row.ticker || '').toUpperCase();
      if (!local) continue;
      const chart = LOCAL_A_CHART[local] || local;
      mapa.set(chart, `${row.n}|${row.hasta}`);
    }
    firmasCache = { t: Date.now(), mapa };
  } catch (_) { /* sin cartera: se usa la firma que ya estaba */ }
  return firmasCache.mapa;
}

const COSTO_DIR = path.join(CACHE, 'costo');

function costoGuardado(symbol) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(COSTO_DIR, `${symbol}.json`), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch (_) { return null; }
}

function guardarCosto(symbol, datos, firma = null) {
  try {
    fs.mkdirSync(COSTO_DIR, { recursive: true });
    fs.writeFileSync(path.join(COSTO_DIR, `${symbol}.json`),
      JSON.stringify({ t: Date.now(), firma, datos }));
  } catch (_) { /* si no se puede guardar, seguimos con el cálculo en vivo */ }
}

/** Normaliza las operaciones de un ticker a precio en dólares del gráfico. */
async function normalizarOps(symbol, operaciones) {
  const local = CHART_A_LOCAL[symbol] || symbol;
  const cierres = await cierresDe(symbol);
  let sinUsd = 0, sinFecha = 0, descartadas = 0, recalibradas = 0;
  let viaUsd = 0, viaCcl = 0;
  const ops = [];
  for (const o of operaciones) {
    let cands = candidatosUsd(o);
    const ratioDecl = ratioDeOp(symbol, local, o);
    const cierre = cierreEn(cierres, o.fecha);
    // ⚠️ 2026-12-18 — Si el boleto no trae dólar implícito y no hay CCL de esa
    // fecha (boletos viejos de 2023-2024), antes la operación se DESCARTABA y
    // desaparecía del gráfico y del costo (GGAL 11→3, LOMA 17→4, PAMP 17→3).
    // Ahora se usa el cierre del día como precio en dólares: es lo que valía el
    // papel cuando se operó, y queda marcado con via:'cierre'.
    if (!cands.length && cierre > 0 && ratioDecl > 0) {
      cands = [{ usd: cierre / ratioDecl, via: 'cierre' }];
    }

    // Elegir, entre las lecturas posibles del boleto, la que mejor reconcilia
    // con el cierre real de ese día (siempre con el ratio declarado; recalibrar
    // el ratio dejaría a cualquier candidato "perfecto" y elegiría el peor).
    let elegido = null;
    for (const cand of cands) {
      const chart = cand.usd * ratioDecl;
      const err = cierre > 0 ? Math.abs(Math.log(chart / cierre)) : 0;
      if (!elegido || err < elegido.err) elegido = { ...cand, ratio: ratioDecl, chart, recalibrada: false, err };
    }
    // ⚠️ 2026-12-05 — NO se inventa el ratio. El ratio del CEDEAR lo dice el
    // boleto (ratio_cedear) o el mapa oficial, y no cambia de un día para otro:
    // si el precio no reconcilia con el cierre, el problema es el precio del
    // ledger, no el ratio. Se guarda el desvío y el CCL implícito que sugiere
    // ese precio, pero el ratio queda el declarado (los CEDEARs no
    // cambian de ratio tan rápido y en diferentes direcciones").
    if (elegido && cierre > 0) {
      const rImp = cierre / elegido.usd;
      elegido.ratio_implicito = isFinite(rImp) && rImp > 0
        ? (rImp >= 1 ? Math.round(rImp) : 1 / Math.max(1, Math.round(1 / rImp)))
        : null;
      elegido.desvio = +(elegido.chart / cierre).toFixed(3);
      // Si ningún candidato reconcilia, el precio del boleto está mal cargado
      // (SNDK: el ledger trae 11.620 ARS por un CEDEAR que cotizaba 1.416).
      // Se usa el cierre del día: es lo que valía el papel cuando lo compró.
      if (elegido.chart / cierre > 2 || elegido.chart / cierre < 0.5) {
        elegido.chart = cierre;
        elegido.ajustada = true;
      }
    }
    if (!elegido) { sinUsd++; continue; }
    if (!(elegido.chart > 0) || !isFinite(elegido.chart)) { sinUsd++; continue; }
    if (!cierre) sinFecha++;
    if (elegido.recalibrada) recalibradas++;
    if (elegido.via === 'usd' || elegido.via === 'usd/ccl') viaUsd++; else viaCcl++;

    const n = Math.abs(Number(o.cantidad));
    ops.push({
      fecha: o.fecha, tipo: o.tipo, cantidad: n,
      precio_chart: +elegido.chart.toFixed(4), moneda: o.moneda, via: elegido.via,
      ratio: +elegido.ratio.toFixed(2), recalibrada: false,
      ratio_implicito: elegido.ratio_implicito ?? null, desvio: elegido.desvio ?? null,
      ajustada: !!elegido.ajustada,
      cierre: cierre ? +cierre.toFixed(2) : null, broker: o.broker,
      // la cuenta del broker (iol_arg / iol_eeuu / ...): el mismo broker puede
      // tener dos carteras y el usuario las elige por separado
      cuenta: o.cuenta || null,
    });
  }
  return {
    local, ops,
    stats: { sinUsd, sinFecha, descartadas, recalibradas, viaUsd, viaCcl },
  };
}

/* ---------- libro de operaciones propio ----------
   Las operaciones ya no se leen de la cartera cada vez: se importan una vez
   desde el broker y quedan guardadas en data/ops.json, editables a mano. Así el
   visor sirve para cualquiera, con o sin la API de cartera levantada.
   Si el broker suma una operación, la firma del ledger cambia y se reimporta
   solo ese ticker; las operaciones cargadas a mano nunca se tocan. */
const OPS_FILE = path.join(DATA, 'ops.json');
let libro = null;
let libroRev = 0;

function leerLibro() {
  if (libro) return libro;
  try {
    const j = JSON.parse(fs.readFileSync(OPS_FILE, 'utf8'));
    libro = {
      version: 1,
      sembrado: j.sembrado || null,
      firmas: j.firmas && typeof j.firmas === 'object' ? j.firmas : {},
      ops: Array.isArray(j.ops) ? j.ops : [],
    };
  } catch (_) {
    libro = { version: 1, sembrado: null, firmas: {}, ops: [] };
  }
  return libro;
}

function guardarLibro() {
  const l = leerLibro();
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = OPS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(l, null, 1));
    fs.renameSync(tmp, OPS_FILE);
    libroRev++;
    opsTodasCache = { t: 0, datos: null };
    serieCache.clear();
  } catch (e) { console.error('no pude guardar ops.json:', e.message); }
}

const ID_OP = () => 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);

function normalizarEntrada(datos, base = {}) {
  const out = { ...base };
  const ticker = String(datos.ticker || base.ticker || '').trim().toUpperCase();
  if (!/^[A-Z0-9.\-]{1,12}$/.test(ticker)) throw new Error('ticker inválido');
  out.ticker = ticker;
  out.chart = LOCAL_A_CHART[ticker] || ticker;

  const fecha = String(datos.fecha || base.fecha || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new Error('fecha inválida (AAAA-MM-DD)');
  const d = new Date(fecha + 'T12:00:00Z');
  if (isNaN(d.getTime()) || fecha > new Date().toISOString().slice(0, 10)) throw new Error('la fecha no puede ser futura');
  out.fecha = fecha;

  const tipo = String(datos.tipo || base.tipo || '').toLowerCase();
  if (tipo !== 'compra' && tipo !== 'venta') throw new Error('tipo debe ser compra o venta');
  out.tipo = tipo;

  const cantidad = Number(datos.cantidad ?? base.cantidad);
  if (!(cantidad > 0) || !isFinite(cantidad)) throw new Error('cantidad debe ser mayor que cero');
  out.cantidad = +cantidad.toFixed(6);

  const precio = Number(datos.precio_usd ?? base.precio_usd);
  if (!(precio > 0) || !isFinite(precio)) throw new Error('precio en dólares debe ser mayor que cero');
  out.precio_usd = +precio.toFixed(6);

  out.moneda = String(datos.moneda || 'USD').toUpperCase().slice(0, 4);
  out.broker = String(datos.broker || '').slice(0, 24) || null;
  // la cuenta es la cartera (iol_arg, iol_eeuu, balanz_cera...). Sin esto la
  // operación manual caía en "la principal" y se mezclaba con otra cartera.
  const cuenta = String(datos.cuenta ?? base.cuenta ?? '').trim().slice(0, 24) || null;
  out.cuenta = cuenta;
  if (cuenta && !out.broker) out.broker = cuenta;
  return out;
}

/** Importa el ledger del broker. Solo reimporta los tickers cuya firma cambió. */
let importandoProm = null;
function importarDeCartera(opts = {}) {
  // ⚠️ 2026-12-18 — sin este candado, dos importaciones a la vez (una siembra y
  // un /api/ops/sync) se pisaban: cada una borra las filas `origen:cartera` del
  // ticker y las vuelve a agregar, así que la última en guardar dejaba afuera
  // las operaciones que la otra había traído.
  if (importandoProm) return importandoProm;
  importandoProm = importarDeCarteraUnico(opts).finally(() => { importandoProm = null; });
  return importandoProm;
}

async function importarDeCarteraUnico({ forzar = false } = {}) {
  const l = leerLibro();
  let firmas;
  try { firmas = await firmasOps(); } catch (_) { return { importados: 0, sinCartera: true }; }
  if (!firmas.size) return { importados: 0, sinCartera: true };

  let cambiados = 0, agregadas = 0;
  const cambiadosLista = [];
  // mismo filtro que el resto del visor: sin ONs ni papeles que no cotizan en EE.UU.
  // las ONs (TLCTO, YM39O...) sí entran al libro: no tienen gráfico propio, pero
  // con el cierre diario de data912 se pueden valuar y antes faltaban US$ 2.000
  // en la cartera. En las listas de gráficos siguen excluidas por SIN_GRAFICO.
  const charts = [...firmas.keys()].filter((c) =>
    /^[A-Z0-9.\-]{1,12}$/.test(c)
    && (!SIN_GRAFICO.has(c) || ON_SIN_GRAFICO.has(c))
    && (!SIN_GRAFICO.has(CHART_A_LOCAL[c] || c) || ON_SIN_GRAFICO.has(c)));
  const tanda = 5;
  for (let i = 0; i < charts.length; i += tanda) {
    await Promise.all(charts.slice(i, i + tanda).map(async (chart) => {
      const firma = firmas.get(chart);
      if (!forzar && l.firmas[chart] === firma) return;
      try {
        const { operaciones } = await operacionesDe(chart);
        const orden = (operaciones || []).slice().sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
        const { local, ops } = await normalizarOps(chart, orden);
        l.ops = l.ops.filter((o) => !(o.chart === chart && o.origen === 'cartera'));
        for (const o of ops) {
          l.ops.push({
            id: ID_OP(), origen: 'cartera',
            chart, ticker: local, fecha: o.fecha, tipo: o.tipo,
            cantidad: o.cantidad, precio_usd: o.precio_chart,
            moneda: o.moneda || 'USD', ratio: o.ratio, broker: o.broker,
            ratio_implicito: o.ratio_implicito ?? null, desvio: o.desvio ?? null,
            precio_ajustado: o.ajustada || undefined,
            via: o.via, cuenta: o.cuenta || null, creado: new Date().toISOString(),
          });
        }
        l.firmas[chart] = firma;
        agregadas += ops.length;
        cambiados++;
        cambiadosLista.push(chart);
      } catch (_) { /* ese ticker queda como estaba */ }
    }));
  }
  if (cambiados) { l.sembrado = l.sembrado || new Date().toISOString(); guardarLibro(); }
  return { importados: agregadas, tickers: cambiados, charts: cambiadosLista };
}

let sembrandoSrc = null;
/* ⚠️ 2026-12-18 — la siembra sola no alcanzaba: con `sembrado` puesto la función
   devolvía al toque y el libro quedaba congelado en la fecha del primer import
   (la venta MEP de RBLX del 09-12 no aparecía ni en el gráfico ni en el listado).
   Ahora, además de sembrar, sincroniza de forma incremental: `importarDeCartera`
   pide /api/tickers y solo reimporta los tickers cuya firma (n|hasta) cambió.
   El disparador real es el pipeline de mails (cron 20:00 → POST /api/ops/sync),
   porque las operaciones solo cambian ahí; el chequeo por tiempo que queda acá
   es una red de seguridad por si el aviso no llega (60 min, y cuando nada cambió
   se resuelve con una sola consulta a /api/tickers). */
const SINCRONIZAR_MS = 60 * 60 * 1000;
let sincUltimo = 0;
let sincProm = null;
function sincronizarLibro() {
  const ahora = Date.now();
  if (sincProm) return sincProm;
  if (ahora - sincUltimo < SINCRONIZAR_MS) return Promise.resolve();
  sincUltimo = ahora;
  sincProm = importarDeCartera({ forzar: false })
    .then((r) => {
      // si cambió un ticker, el costo cacheado en disco de ese ticker ya no sirve
      if (r && Array.isArray(r.charts)) for (const c of r.charts) invalidarCosto(c);
      return r;
    })
    .catch(() => {})
    .finally(() => { sincProm = null; });
  return sincProm;
}

function asegurarLibro() {
  const l = leerLibro();
  // 'sembrado' marca la primera importación completa: con ops a medias no sirve
  if (l.sembrado) return sincronizarLibro();
  if (!sembrandoSrc) {
    sembrandoSrc = importarDeCartera({ forzar: true })
      .then(() => {
        const x = leerLibro();
        x.sembrado = new Date().toISOString();
        guardarLibro();
      })
      .catch(() => {})
      .finally(() => { sembrandoSrc = null; });
  }
  return sembrandoSrc;
}

function opsDeLibro(chart) {
  return leerLibro().ops.filter((o) => o.chart === chart)
    .sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
}

/** 1 CEDEAR = 1/ratio de la acción subyacente. Devuelve el factor para pasar
    de precio por acción (el que se guarda en `precio_usd`) a precio por unidad
    operada (CEDEAR). Sin ratio (cuenta EE.UU.) el factor es 1. */
function factorUnidad(o) {
  const r = Number(o.ratio);
  return r > 0 ? 1 / r : 1;
}

function costoVivo(symbol) {
  const local = CHART_A_LOCAL[symbol] || symbol;
  const ops = opsDeLibro(symbol);
  // 🚨 2026-12-03 — DOS UNIDADES EN JUEGO.
  // `cantidad` son CEDEARs (fracciones), `precio_usd` es por acción subyacente.
  // Multiplicarlos directo inflaba el dinero por el ratio (MELI 120x). Se lleva
  // el costo en "unidades de chart" (para la línea, que se dibuja contra el
  // precio de la acción) y aparte el dinero real en dólares.
  // Se lleva todo en ACCIONES (CEDEARs ÷ ratio): es la única unidad que
  // sirve cuando el ratio cambió entre operaciones. El costo por acción es el
  // que se dibuja contra el precio del gráfico.
  let cantidad = 0, shares = 0, costo = 0, compras = 0, ventas = 0;
  const detalle = [];
  for (const o of ops) {
    const n = Math.abs(Number(o.cantidad)) || 0;
    if (!n) continue;
    const f = factorUnidad(o);
    const p = Number(o.precio_usd) || 0;
    if (o.tipo === 'compra') {
      const sh = n * f;
      cantidad += n; shares += sh; costo += sh * p; compras++;
    } else {
      if (shares > 0) {
        const shV = Math.min(n * f, shares);
        const prom = costo / shares;
        costo -= prom * shV; shares -= shV; cantidad -= Math.min(n, cantidad);
      }
      ventas++;
    }
    detalle.push({
      fecha: o.fecha, tipo: o.tipo, cantidad: n,
      precio_chart: +Number(o.precio_usd).toFixed(4),
      moneda: o.moneda || 'USD',
      via: o.origen === 'manual' ? 'manual' : (o.via || ''),
      ratio: o.ratio != null ? +Number(o.ratio).toFixed(2) : null,
      recalibrada: false, cierre: null, broker: o.broker || null,
    });
  }
  const rVig = ratiosCedears().get(local) || ratiosCedears().get(symbol);
  return {
    symbol, local, ratio: rVig ? rVig.ratio : null,
    cantidad: +cantidad.toFixed(4),
    cantidad_acc: +shares.toFixed(6),
    costo: shares > 0 && costo > 0 ? +(costo / shares).toFixed(4) : null,
    invertido: +Math.max(0, costo).toFixed(2),
    compras, ventas,
    via_usd: detalle.filter((d) => d.via === 'usd' || d.via === 'usd/ccl').length,
    via_ccl: detalle.filter((d) => d.via === 'ccl').length,
    recalibradas: 0, sin_referencia: 0, descartadas: 0, sin_usd: 0,
    detalle,
  };
}

/** Costo de una posición: sale del libro, así que es instantáneo y refleja ediciones. */
function invalidarCosto(chart) {
  try { fs.unlinkSync(path.join(COSTO_DIR, `${chart}.json`)); } catch (_) {}
}

async function costoDe(symbol) {
  const vivo = costoVivo(symbol);
  guardarCosto(symbol, vivo, 'libro:' + libroRev);
  return vivo;
}

/* ---------- fechas de earnings ----------
   El analizador trimestral guarda cada reporte presentado con la fecha en el
   nombre del archivo: TICKER_2026-10-02_Q.txt / TICKER_2026-08-26_8_K.txt.
   De ahí salen las fechas reales de presentación, sin inventar calendario. */
const ANALYZER_STATE = process.env.ANALYZER_STATE || '';  // opcional: state.json de un analizador
let earningsCache = { t: 0, mapa: new Map() };

function fechasEarnings() {
  if (Date.now() - earningsCache.t < 30 * 60 * 1000 && earningsCache.mapa.size) return earningsCache.mapa;
  const mapa = new Map();
  const sumar = (ticker, archivo) => {
    const m = /(\d{4}-\d{2}-\d{2})/.exec(String(archivo || ''));
    if (!m) return;
    const t = String(ticker || '').toUpperCase();
    if (!t) return;
    if (!mapa.has(t)) mapa.set(t, new Set());
    mapa.get(t).add(m[1]);
  };
  try {
    const st = JSON.parse(fs.readFileSync(ANALYZER_STATE, 'utf8'));
    for (const [ticker, rec] of Object.entries(st.per_ticker || {})) sumar(ticker, rec.press_release_path);
    for (const rec of st.history || []) sumar(rec.ticker, rec.press_release_path);
  } catch (_) { /* sin estado del analizador: no hay marcas */ }
  const out = new Map();
  for (const [k, v] of mapa) out.set(k, [...v].sort());
  earningsCache = { t: Date.now(), mapa: out };
  return out;
}

/* ---------- earnings de Yahoo (segunda fuente) ----------
   EDGAR solo sirve para emisoras de EE.UU.: YPF, GGAL, PBR y compañía presentan
   6-K, no 8-K 2.02, así que quedaban sin una sola marca. Yahoo da las fechas de
   los ADR y además la próxima, que es la que interesa para esperar el reporte. */
const CACHE_EARN = path.join(CACHE, 'earnings.json');
const EARN_TTL_MS = 7 * 86400000;
const YF_SCRIPT = path.join(__dirname, 'python', 'earnings_yf.py');
let earnMap = null;
let earnCalentando = null;

function leerEarnMap() {
  if (earnMap) return earnMap;
  try {
    earnMap = JSON.parse(fs.readFileSync(CACHE_EARN, 'utf8')) || {};
  } catch (_) { earnMap = {}; }
  return earnMap;
}

function guardarEarnMap() {
  try {
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(CACHE_EARN + '.tmp', JSON.stringify(earnMap));
    fs.renameSync(CACHE_EARN + '.tmp', CACHE_EARN);
  } catch (e) { console.warn('earnings: no se pudo guardar', e.message); }
}

function yahooEarnings(syms) {
  // asíncrono a propósito: con execFileSync el calentado bloqueaba el event loop
  // y el visor quedaba 60 s sin responder mientras bajaba las fechas.
  if (!syms.length) return Promise.resolve({});
  const { execFile } = require('node:child_process');
  return new Promise((resolve) => {
    execFile('python3', [YF_SCRIPT, JSON.stringify(syms)], {
      encoding: 'utf8', timeout: 240000, maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout) => {
      if (err) {
        console.warn('earnings yahoo:', String(err.message || err).slice(0, 200));
        return resolve({});
      }
      try { resolve(JSON.parse(String(stdout).trim() || '{}')); }
      catch (_) { resolve({}); }
    });
  });
}

/** Trae de Yahoo las fechas que faltan o vencieron. Secuencial por tandas. */
async function calentarEarnings(syms) {
  if (earnCalentando) return earnCalentando;
  const mapa = leerEarnMap();
  const faltan = syms.filter((s) => {
    const r = mapa[s];
    return !r || !Array.isArray(r.fechas) || !r.fechas.length || Date.now() - (r.t || 0) > EARN_TTL_MS;
  });
  if (!faltan.length) return 0;
  earnCalentando = (async () => {
    let n = 0;
    for (let i = 0; i < faltan.length; i += 40) {
      const tanda = faltan.slice(i, i + 40);
      const res = await yahooEarnings(tanda);
      const ahora = Date.now();
      for (const s of tanda) {
        if (res[s] && res[s].length) { mapa[s] = { t: ahora, fechas: res[s] }; n++; }
        else if (!mapa[s]) mapa[s] = { t: ahora, fechas: [] };   // "no tiene": se recuerda
      }
      guardarEarnMap();
    }
    return n;
  })().finally(() => { earnCalentando = null; });
  return earnCalentando;
}

function earnDeYahoo(symbol) {
  const r = leerEarnMap()[symbol];
  return r && Array.isArray(r.fechas) ? r.fechas : [];
}

/** Separa lo que ya pasó (se marca en el gráfico) de lo que viene (aviso). */
function partirEarnings(fechas) {
  const hoy = new Date().toISOString().slice(0, 10);
  const pasadas = [], futuras = [];
  for (const f of fechas) (f > hoy ? futuras : pasadas).push(f);
  return { pasadas, proxima: futuras.sort()[0] || null };
}

async function operacionesDe(symbol) {
  const hit = opsCache.get(symbol);
  if (hit && Date.now() - hit.t < OPS_TTL_MS) return hit.datos;
  const ops = [];
  const brokers = ['iol_arg', 'balanz'];
  const local = CHART_A_LOCAL[symbol] || symbol;
  await Promise.all(brokers.map(async (broker) => {
    const d = await carteraGet(`/api/operaciones?ticker=${encodeURIComponent(local)}&broker=${broker}`);
    for (const o of (d && d.operaciones) || []) {
      if (!o.fecha || !o.tipo) continue;
      const tipo = String(o.tipo).toLowerCase();
      if (tipo !== 'compra' && tipo !== 'venta') continue;
      ops.push({
        fecha: String(o.fecha).slice(0, 10),
        tipo,
        cantidad: o.cantidad,
        precio_ars: o.precio_ars,
        total_ars: o.total_ars,
        dolar_implicito: o.dolar_implicito ?? null,
        precio_subyacente_usd: o.precio_subyacente_usd ?? null,
        // moneda del boleto: 'precio_ars' guarda pesos O dolares segun esto
        moneda: String(o.moneda || 'ARS').toUpperCase(),
        cuenta: o.cuenta || null,
        ratio_cedear: o.ratio_cedear || null,
        broker,
      });
    }
  }));
  ops.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
  const datos = { symbol, operaciones: ops, brokers };
  opsCache.set(symbol, { t: Date.now(), datos });
  return datos;
}

/** Tickers con operaciones, traducidos al símbolo que se puede graficar. */
let opsTickersCache = { t: 0, datos: [] };
async function tickersConOps() {
  if (Date.now() - opsTickersCache.t < OPS_TTL_MS) return opsTickersCache.datos;
  const d = await carteraGet('/api/tickers');
  const out = [];
  for (const row of (d && d.tickers) || []) {
    const local = String(row.ticker || '').toUpperCase();
    if (!local || SIN_GRAFICO.has(local)) continue;
    const chart = LOCAL_A_CHART[local] || local;
    if (!/^[A-Z0-9.\-]{1,12}$/.test(chart)) continue;
    out.push({ local, chart, n: row.n, desde: row.desde, hasta: row.hasta });
  }
  // un solo registro por símbolo de gráfico (PAMP/PAM no se repiten)
  const porChart = new Map();
  for (const o of out) {
    const prev = porChart.get(o.chart);
    if (!prev) porChart.set(o.chart, o);
    else { prev.n += o.n; prev.local = prev.local === o.local ? prev.local : `${prev.local}/${o.local}`; }
  }
  opsTickersCache = { t: Date.now(), datos: [...porChart.values()].sort((a, b) => b.n - a.n) };
  return opsTickersCache.datos;
}

/* ---------- universo de seguimiento ----------
   El nav no muestra sólo lo que está en el libro de operaciones: también lo que
   haya en las listas de seguimiento. Con MONITOR_DIR configurado suma además el
   universo de ese monitor. */
const MONITOR_DIR = process.env.MONITOR_DIR || '';  // opcional: carpeta con tickers.py
const UNIVERSO_TTL_MS = 6 * 60 * 60 * 1000;
let universoCache = { t: 0, datos: [] };

function universo() {
  if (Date.now() - universoCache.t < UNIVERSO_TTL_MS && universoCache.datos.length) return universoCache.datos;
  if (!MONITOR_DIR) {
    // sin monitor: las listas del visor son el universo
    const syms = (leerListas().listas || []).flatMap((l) => l.simbolos);
    return [...new Set(syms)];
  }
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('python3', ['-c',
      'import json,tickers; print(json.dumps(tickers.ALL_TICKERS))'],
      { cwd: MONITOR_DIR, encoding: 'utf8', timeout: 15000 });
    const arr = JSON.parse(out);
    const limpio = [];
    for (const t of arr) {
      const local = String(t || '').toUpperCase();
      if (!local || SIN_GRAFICO.has(local)) continue;
      const chart = LOCAL_A_CHART[local] || local;
      if (!/^[A-Z0-9.\-]{1,12}$/.test(chart)) continue;
      if (!limpio.includes(chart)) limpio.push(chart);
    }
    universoCache = { t: Date.now(), datos: limpio };
    return limpio;
  } catch (e) {
    console.warn('universo:', e.message);
    return universoCache.datos || [];
  }
}

function safeSymbol(s) {
  const up = String(s || '').toUpperCase();
  return /^[A-Z0-9.\-=^]{1,14}$/.test(up) ? up : null;
}

/* ---------- fechas de earnings desde SEC EDGAR ----------
   Se marca el día del release (8-K con ítem 2.02), no el del 10-Q que se
   presenta semanas después. Si no hay 8-K, se usa el 10-Q/10-K. */
const SEC_UA = process.env.SEC_UA || 'visor-charts/1.0 (github.com/) ';
const CACHE_EDGAR = path.join(CACHE, 'edgar');

async function bajarJson(url, ms = 25000) {
  // fetch de undici se cuelga contra data.sec.gov en esta red; curl anda siempre.
  const { stdout } = await execFileP('curl', [
    '-sS', '--compressed', '--max-time', String(Math.round(ms / 1000)),
    '-H', `User-Agent: ${SEC_UA}`,
    '-H', 'Accept: application/json',
    url,
  ], { maxBuffer: 40 * 1024 * 1024, timeout: ms + 5000 });
  if (!stdout || !stdout.trim()) throw new Error('respuesta vacía');
  return JSON.parse(stdout);
}

let cikCache = null;
async function mapaCik() {
  if (cikCache) return cikCache;
  const file = path.join(CACHE_EDGAR, 'cik.json');
  try {
    const st = await fsp.stat(file);
    if (Date.now() - st.mtimeMs < 7 * 86400000) {
      cikCache = JSON.parse(await fsp.readFile(file, 'utf8'));
      return cikCache;
    }
  } catch (_) { /* sin caché */ }
  const j = await bajarJson('https://www.sec.gov/files/company_tickers.json');
  const mapa = {};
  for (const v of Object.values(j || {})) {
    if (v && v.ticker) mapa[String(v.ticker).toUpperCase()] = v.cik_str;
  }
  await fsp.mkdir(CACHE_EDGAR, { recursive: true });
  await fsp.writeFile(file, JSON.stringify(mapa));
  cikCache = mapa;
  return mapa;
}

/** Agrupa fechas a menos de 21 días: un reporte deja release + 10-Q + enmienda. */
function agruparFechas(lista) {
  const ordenadas = [...new Set(lista || [])].sort();
  const out = [];
  for (const d of ordenadas) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(new Date(d + 'T00:00:00Z') - new Date(prev + 'T00:00:00Z')) <= 21 * 86400000) continue;
    out.push(d);
  }
  return out;
}

function edgarCacheado(symbol) {
  try {
    const st = fs.statSync(path.join(CACHE_EDGAR, `${symbol}.json`));
    return Date.now() - st.mtimeMs < 7 * 86400000;
  } catch (_) { return false; }
}

async function edgarDe(symbol) {
  const file = path.join(CACHE_EDGAR, `${symbol}.json`);
  try {
    const j = JSON.parse(await fsp.readFile(file, 'utf8'));
    // 7 días: las fechas de resultados no cambian de un día para el otro y
    // cada consulta fría cuesta ~10 s contra data.sec.gov.
    if (Date.now() - (j.t || 0) < 7 * 86400000) return j.fechas || [];
  } catch (_) { /* sin caché */ }

  const cik = (await mapaCik())[symbol];
  if (!cik) return [];
  const pad = String(cik).padStart(10, '0');
  let sub;
  try {
    sub = await bajarJson(`https://data.sec.gov/submissions/CIK${pad}.json`);
  } catch (e) {
    // la descarga falló: devolver lo que haya guardado antes que un vacío
    try {
      const j = JSON.parse(await fsp.readFile(file, 'utf8'));
      return j.fechas || [];
    } catch (_) { return []; }
  }
  const rec = (sub && sub.filings && sub.filings.recent) || {};
  const forms = rec.form || [], dates = rec.filingDate || [], items = rec.items || [];

  const release = new Set();
  const informes = [];
  for (let i = 0; i < forms.length; i++) {
    const f = forms[i], d = dates[i];
    if (!d) continue;
    if (f === '8-K' && /(^|,)2\.02(,|$)/.test(items[i] || '')) release.add(d);
    else if (f === '10-Q' || f === '10-K') informes.push(d);
  }
  // Si hay suficientes releases (8-K 2.02), esas son las fechas buenas: el
  // 10-Q llega semanas después y marcaría dos veces el mismo trimestre.
  const cerca = (a, b) =>
    Math.abs(new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) <= 7 * 86400000;
  const fechas = new Set(release);
  if (release.size < 4) {
    for (const d of informes) {
      if (![...release].some((r) => cerca(r, d))) fechas.add(d);
    }
  }
  // Un reporte puede dejar 2-3 marcas (release, 10-Q, enmienda). Se agrupan
  // las fechas a menos de 21 días y queda la primera de cada grupo.
  const out = agruparFechas([...fechas]);
  await fsp.mkdir(CACHE_EDGAR, { recursive: true });
  await fsp.writeFile(file, JSON.stringify({ t: Date.now(), symbol, fechas: out }));
  return out;
}

/* ---------- visor de operaciones ----------
   Todas las operaciones de la cartera en una sola tabla, con lo que el boleto no
   dice: PPC al momento de operar, días de tenencia (FIFO) y resultado en dólares
   contra el precio de venta o el último cierre. */
const DIAS_MS = 86400000;
let opsTodasCache = { t: 0, datos: null };
const OPS_TODAS_TTL = 5 * 60 * 1000;

function diasEntre(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / DIAS_MS);
}

function todasLasOperaciones() {
  if (opsTodasCache.datos && Date.now() - opsTodasCache.t < OPS_TODAS_TTL) return opsTodasCache.datos;

  const l = leerLibro();
  const porChart = new Map();
  for (const o of l.ops) {
    if (!porChart.has(o.chart)) porChart.set(o.chart, []);
    porChart.get(o.chart).push(o);
  }

  const hoy = new Date().toISOString().slice(0, 10);
  const filas = [], porTicker = [];

  for (const [chart, crudas] of porChart) {
    const ops = crudas.slice().sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
    const local = ops[0].ticker || chart;
    // El dinero se lleva con el mismo criterio que la línea de costo del
    // gráfico (promedio ponderado); los lotes FIFO sirven solo para los días
    // de tenencia.
    const lotes = [];
    // Todo el dinero se lleva en ACCIONES (CEDEARs ÷ ratio), que es la única
    // unidad comparable cuando el ratio cambia entre operaciones.
    let cant = 0, shares = 0, costo = 0, realizado = 0, ventas = 0, compras = 0;
    let ratioUlt = 1;
    for (const o of ops) {
      const q = Math.abs(Number(o.cantidad)) || 0;
      const precio = Number(o.precio_usd) || 0;
      if (!q || !precio) continue;
      const f = factorUnidad(o);
      const sh = q * f;
      ratioUlt = Number(o.ratio) > 0 ? Number(o.ratio) : 1;
      if (o.tipo === 'compra') {
        compras++;
        cant += q; shares += sh; costo += sh * precio;
        lotes.push({ q, precio, fecha: o.fecha, f });
        filas.push({
          id: o.id, origen: o.origen || 'manual', ticker: local, chart, fecha: o.fecha,
          tipo: 'compra', cantidad: q, cantidad_acc: +sh.toFixed(6),
          ratio: o.ratio ?? null, precio, moneda: o.moneda || 'USD',
          broker: o.broker || null,
          ppc: null, dias: null, resultado: null, resultado_pct: null,
        });
      } else {
        ventas++;
        // Días de tenencia: FIFO (los papeles más viejos son los que salen).
        let resta = q, diasPond = 0, qVendida = 0;
        while (resta > 1e-9 && lotes.length) {
          const lot = lotes[0];
          const usa = Math.min(resta, lot.q);
          diasPond += usa * diasEntre(lot.fecha, o.fecha);
          qVendida += usa;
          lot.q -= usa; resta -= usa;
          if (lot.q <= 1e-9) lotes.shift();
        }
        const ppc = shares > 0 ? costo / shares : null;
        const shVend = ppc != null ? Math.min(sh, shares) : 0;
        const res = ppc != null && shVend > 0 ? (precio - ppc) * shVend : null;
        if (res != null) {
          realizado += res;
          const prop = shares > 0 ? shVend / shares : 0;
          costo -= costo * prop;
          shares -= shVend;
          cant -= Math.min(q, cant);
        }
        filas.push({
          id: o.id, origen: o.origen || 'manual', ticker: local, chart, fecha: o.fecha,
          tipo: 'venta', cantidad: q, cantidad_acc: +sh.toFixed(6),
          ratio: o.ratio ?? null, precio, moneda: o.moneda || 'USD',
          broker: o.broker || null,
          ppc: ppc != null ? +ppc.toFixed(4) : null,
          dias: qVendida > 0 ? Math.round(diasPond / qVendida) : null,
          resultado: res != null ? +res.toFixed(2) : null,
          resultado_pct: ppc > 0 ? +(((precio - ppc) / ppc) * 100).toFixed(1) : null,
          faltante: resta > 1e-9 ? +resta.toFixed(2) : 0,
        });
      }
    }

    const cantidad = cant;
    const ppc = shares > 0 ? costo / shares : null;
    let dias = null, diasProm = null;
    if (lotes.length) {
      dias = diasEntre(lotes[0].fecha, hoy);
      const pond = lotes.reduce((a, x) => a + x.q * diasEntre(x.fecha, hoy), 0);
      const totalQ = lotes.reduce((a, x) => a + x.q, 0);
      diasProm = totalQ > 0 ? Math.round(pond / totalQ) : null;
    }
    let precio = null;
    try {
      const velas = store.leerVelas(chart, '1d');
      if (velas && velas.length) precio = velas[velas.length - 1].close;
    } catch (_) { precio = null; }
    const noRealizado = shares > 0 && precio > 0 && ppc != null
      ? (precio - ppc) * shares : null;
    porTicker.push({
      ticker: local, chart, ops: ops.length, compras, ventas,
      cantidad: +cantidad.toFixed(4),
      cantidad_acc: +shares.toFixed(6),
      ratio: shares > 0 && cantidad > 0 ? +(cantidad / shares).toFixed(2) : ratioUlt,
      ppc: ppc != null ? +ppc.toFixed(4) : null,
      invertido: +costo.toFixed(2),
      precio: precio != null ? +precio.toFixed(2) : null,
      dias, dias_prom: diasProm,
      realizado: +realizado.toFixed(2),
      no_realizado: noRealizado != null ? +noRealizado.toFixed(2) : null,
      rend_pct: ppc > 0 && precio > 0 ? +(((precio - ppc) / ppc) * 100).toFixed(1) : null,
      desde: ops.length ? ops[0].fecha : null,
      hasta: ops.length ? ops[ops.length - 1].fecha : null,
    });
  }

  filas.sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0));
  porTicker.sort((a, b) => (b.no_realizado || 0) - (a.no_realizado || 0));
  const totales = {
    operaciones: filas.length,
    compras: filas.filter((f) => f.tipo === 'compra').length,
    ventas: filas.filter((f) => f.tipo === 'venta').length,
    tickers: porTicker.length,
    manuales: filas.filter((f) => f.origen === 'manual').length,
    realizado: +porTicker.reduce((a, t) => a + (t.realizado || 0), 0).toFixed(2),
    no_realizado: +porTicker.reduce((a, t) => a + (t.no_realizado || 0), 0).toFixed(2),
    invertido: +porTicker.reduce((a, t) => a + (t.invertido || 0), 0).toFixed(2),
  };
  const salida = { generado: new Date().toISOString(), sembrado: l.sembrado, filas, porTicker, totales };
  opsTodasCache = { t: Date.now(), datos: salida };
  return salida;
}

/* ---------- nombres de empresa para el buscador ----------
   Yahoo devuelve longName/shortName en el meta del chart. Se cachea 7 días
   en disco para no pedir 60 veces en cada carga del visor. */
const NOMBRES_FILE = path.join(CACHE, 'nombres.json');
const NOMBRES_TTL = 7 * 24 * 60 * 60 * 1000;
let nombresCache = null;

function leerNombresCache() {
  if (nombresCache) return nombresCache;
  try { nombresCache = JSON.parse(fs.readFileSync(NOMBRES_FILE, 'utf8')) || {}; }
  catch (_) { nombresCache = {}; }
  return nombresCache;
}

/** Limpia el sufijo bursátil: "Apple Inc. Common Stock" → "Apple Inc." */
function limpiarNombre(n) {
  let t = String(n || '').replace(/\s+/g, ' ').trim();
  const sufijos = [
    /\s+Common Stock$/i, /\s+Capital Stock$/i, /\s+Ordinary Shares$/i,
    /\s+American Depositary Shares.*$/i, /\s+Depositary Shares.*$/i,
    /\s+Class [A-Z] (Common )?Stock$/i, /\s+Class [A-Z]$/i,
    /\s+Registered Shares.*$/i, /\s+(Common|Ordinary) Shares.*$/i,
  ];
  for (let i = 0; i < 3; i++) {
    const antes = t;
    for (const re of sufijos) t = t.replace(re, '').trim();
    if (t === antes) break;
  }
  return t;
}

/** Nombre de la empresa: Nasdaq primero (no limita), Yahoo como reserva. */
async function nombreDeEmpresa(sym) {
  const clases = [ASSET_CLASS[sym] || 'stocks'];
  if (!clases.includes('etf')) clases.push('etf');   // SPY, QQQ, IBIT… caen acá si no están mapeados
  for (const asset of clases) {
    try {
      const r = await pedir(`https://api.nasdaq.com/api/quote/${encodeURIComponent(sym)}/info?assetclass=${asset}`, {
        headers: { 'user-agent': UA, accept: 'application/json', 'accept-language': 'en-US,en;q=0.9' },
        timeout: 9000,
      });
      if (r.ok) {
        const raw = await r.json();
        const n = limpiarNombre(raw?.data?.companyName);
        if (n) return n;
      }
    } catch (_) { /* siguiente */ }
  }

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`;
  const r = await pedir(url, { headers: { 'user-agent': UA, accept: 'application/json' }, timeout: 9000 });
  if (!r.ok) throw new Error(`yahoo ${r.status}`);
  const raw = await r.json();
  const m = raw?.chart?.result?.[0]?.meta || {};
  return limpiarNombre(m.longName || m.shortName || '');
}

let nombresEnCurso = null;
async function nombresDeTodo() {
  if (nombresEnCurso) return nombresEnCurso;
  nombresEnCurso = (async () => {
    const cache = leerNombresCache();
    let lista = [];
    try { lista = universo().slice(); } catch (_) {}
    for (const c of SYMBOLS_BASE) if (!lista.includes(c)) lista.push(c);   // SPY, QQQ… no están en el universo
    try { for (const o of await tickersConOps()) if (!lista.includes(o.chart)) lista.push(o.chart); } catch (_) {}

    const faltan = lista.filter((s) => {
      const e = cache[s];
      return !e || !e.nombre || (Date.now() - (e.ts || 0)) > NOMBRES_TTL;
    });

    let cambios = false;
    const cola = faltan.slice();
    const worker = async () => {
      while (cola.length) {
        const sym = cola.shift();
        try {
          const nombre = await nombreDeEmpresa(sym);
          if (nombre) { cache[sym] = { nombre, ts: Date.now() }; cambios = true; }
        } catch (_) { /* siguiente */ }
        await new Promise((r) => setTimeout(r, 90));   // no martillar las APIs
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, cola.length) }, worker));

    if (cambios) {
      try {
        fs.mkdirSync(CACHE, { recursive: true });
        fs.writeFileSync(NOMBRES_FILE + '.tmp', JSON.stringify(cache, null, 0));
        fs.renameSync(NOMBRES_FILE + '.tmp', NOMBRES_FILE);
      } catch (_) {}
    }

    const out = {};
    for (const [k, v] of Object.entries(cache)) if (v && v.nombre) out[k] = v.nombre;
    return out;
  })();
  try { return await nombresEnCurso; } finally { nombresEnCurso = null; }
}

/* ---------- listas de seguimiento ----------
   Un solo archivo JSON compartido con el monitor: lo que se agrega acá aparece
   allá (tickers.py lo lee en cada escaneo). */
const LISTA_ID = /^[a-z0-9-]{1,24}$/;
const SIMBOLO_OK = /^[A-Z0-9.\-=^]{1,14}$/;

function listasDefecto() {
  return {
    updatedAt: Date.now(),
    listas: [{ id: 'seguimiento', nombre: 'Seguimiento', abierta: true, simbolos: [] }],
  };
}

function leerListas() {
  try {
    const j = JSON.parse(fs.readFileSync(LISTAS_FILE, 'utf8'));
    if (Array.isArray(j && j.listas)) {
      j.listas = j.listas
        .filter((l) => l && LISTA_ID.test(String(l.id)))
        .map((l) => ({
          id: String(l.id),
          nombre: String(l.nombre || l.id).slice(0, 40),
          abierta: l.abierta !== false,
          ...(l.solo_visor === true ? { solo_visor: true } : {}),
          simbolos: (Array.isArray(l.simbolos) ? l.simbolos : [])
            .map((x) => String(x).toUpperCase().trim())
            .filter((x) => SIMBOLO_OK.test(x))
            .filter((x, i, a) => a.indexOf(x) === i)
            .slice(0, 400),
        }));
      return j;
    }
  } catch (_) { /* todavía no existe: arranca con la lista base */ }
  return listasDefecto();
}

/** Guarda las listas del visor en el mismo JSON que lee el monitor.
    Valida igual que al leer y deja copia del anterior por si hay que volver. */
function guardarListas(datos) {
  const entrada = Array.isArray(datos && datos.listas) ? datos.listas : [];
  const listas = entrada
    .filter((l) => l && LISTA_ID.test(String(l.id)))
    .map((l) => ({
      id: String(l.id),
      nombre: String(l.nombre || l.id).slice(0, 40),
      abierta: l.abierta !== false,
      ...(l.solo_visor === true ? { solo_visor: true } : {}),
      simbolos: (Array.isArray(l.simbolos) ? l.simbolos : [])
        .map((x) => String(x).toUpperCase().trim())
        .filter((x) => SIMBOLO_OK.test(x))
        .filter((x, i, a) => a.indexOf(x) === i)
        .slice(0, 400),
    }));
  const salida = { updatedAt: new Date().toISOString(), listas };
  try {
    if (fs.existsSync(LISTAS_FILE)) fs.copyFileSync(LISTAS_FILE, LISTAS_FILE + '.bak');
    fs.writeFileSync(LISTAS_FILE, JSON.stringify(salida, null, 2));
  } catch (e) {
    throw new Error('no se pudieron escribir las listas: ' + e.message);
  }
  iniCache = { t: 0, datos: null, fuente: null };
  return salida;
}

let iniCache = { t: 0, datos: null, fuente: null };
let iniPromesa = null;

async function resumenInicio(forzar) {
  const ahora = Date.now();
  // lo último bueno se sirve al toque: abrir la portada no debe esperar al monitor
  if (!forzar && iniCache.datos && ahora - iniCache.t < 90 * 1000) return iniCache.datos;
  if (iniPromesa) return iniPromesa;
  iniPromesa = construirResumen(forzar).finally(() => { iniPromesa = null; });
  return iniPromesa;
}

/* El monitor publica cada 30 min y deja la foto en `state_snapshot.json`. Se lee
   ese archivo primero: es la misma consulta para las dos webs, no depende de que
   el proceso del monitor esté vivo y evita un salto HTTP por cada refresco de la
   portada. El HTTP queda como respaldo por si el archivo no está o es viejo. */
const MONITOR_SNAPSHOT = process.env.MONITOR_SNAPSHOT || '';

function leerSnapshotMonitor(edadMaxMs) {
  if (!MONITOR_SNAPSHOT) return null;
  try {
    const st = fs.statSync(MONITOR_SNAPSHOT);
    if (edadMaxMs && Date.now() - st.mtimeMs > edadMaxMs) return null;
    const j = JSON.parse(fs.readFileSync(MONITOR_SNAPSHOT, 'utf8'));
    return Array.isArray(j.results) ? { results: j.results, last_update: j.last_update, mtime: st.mtimeMs } : null;
  } catch (_) { return null; }
}

async function construirResumen(forzar = false) {
  const listas = leerListas().listas || [];
  let monitor = null;
  let monitorTs = null;
  // 1) la foto local que escribe el monitor (misma para las dos webs)
  const snap = leerSnapshotMonitor(2 * 60 * 60 * 1000);
  if (snap) { monitor = snap.results; monitorTs = snap.last_update || new Date(snap.mtime).toISOString(); }
  // 2) si no hay archivo, se le pregunta al monitor
  if (!monitor) {
    try {
      const j = MONITOR_API ? await leerJsonRemoto(MONITOR_API + '/api/data', 8000) : null;
      monitor = Array.isArray(j && j.results) ? j.results : null;
      monitorTs = (j && j.last_update) || null;
    } catch (_) { /* monitor caído o lento: se usa lo guardado */ }
  }

  // si el monitor no contesta pero hay una foto reciente suya, se prefiere esa
  // antes que mostrar media cartera en gris
  if (!monitor && iniCache.datos && iniCache.fuente === 'monitor') {
    const viejo = iniCache.datos;
    return viejo;
  }

  const porTicker = new Map();
  for (const r of monitor || []) {
    porTicker.set(String(r.ticker).toUpperCase(), {
      precio: r.price ?? null,
      dia: typeof r.change_pct === 'number' ? r2(r.change_pct) : null,
      w5d: typeof r.var_5d === 'number' ? r2(r.var_5d) : null,
      w1m: typeof r.var_1m === 'number' ? r2(r.var_1m) : null,
      nombre: r.name || '',
      score: typeof r.score === 'number' ? r.score : null,
      senal: r.signal || '',
      mcap: typeof r.market_cap === 'number' && r.market_cap > 0 ? r.market_cap : null,
    });
  }

  // la cartera propia: qué papeles tiene y cuánto pesa cada uno
  // el botón "actualizar" de la portada (?f=1) también refresca las posiciones
  if (forzar) await refrescarTenencias().catch(() => {});
  const ten = await tenencias().catch(() => ({ porChart: new Map(), faltan: [], actualizado: null }));
  const posis = ten.porChart;

  // completar los que el monitor no tenga (o si está apagado) con la base local
  const faltan = [];
  const vistas = new Set();
  const pedir = (t) => {
    if (vistas.has(t)) return;
    vistas.add(t);
    const d = porTicker.get(t);
    if (!d || d.dia == null || d.w5d == null || d.w1m == null) faltan.push(t);
  };
  for (const l of listas) for (const t of l.simbolos) pedir(t);
  for (const c of posis.keys()) pedir(c);
  if (faltan.length) {
    try {
      const locales = store.ventanas(faltan);
      for (const [t, v] of Object.entries(locales)) {
        const prev = porTicker.get(t) || { nombre: '', score: null, senal: '', mcap: null };
        porTicker.set(t, {
          ...prev,
          precio: prev.precio ?? v.precio,
          dia: prev.dia ?? v.dia,
          w5d: prev.w5d ?? v.w5d,
          w1m: prev.w1m ?? v.w1m,
        });
      }
    } catch (e) {
      console.warn('inicio: ventanas locales:', e.message);
    }
  }

    // Los futuros informan contratos y las cripto ya vienen en dólares: hay que
  // ajustar antes de comparar "cuánto se operó" entre listas distintas.
  const ajusteVol = {
    // Contratos: GC 100 oz, SI 5.000 oz, HG 25.000 lb, CL 1.000 bbl, NG 10.000 MMBtu.
    // Granos, café, azúcar, algodón y ganado cotizan en centavos, así que el
    // multiplicador va dividido por 100 otra vez (maíz: 5.000 bu / 100 = 50).
    mult: {
      'GC=F': 100, 'SI=F': 5000, 'HG=F': 25000, 'PL=F': 50, 'PA=F': 100,
      'CL=F': 1000, 'BZ=F': 1000, 'NG=F': 10000,
      'ZS=F': 50, 'ZC=F': 50, 'ZW=F': 50,
      'KC=F': 375, 'SB=F': 1120, 'CT=F': 500, 'LE=F': 400,
    },
    usd: [...vistas].filter((t) => /-USD$/.test(t)),
  };

// volumen operado en dólares, de las velas propias (el monitor no lo trae)
  let vols = {};
  try { vols = store.volumenes([...vistas], ajusteVol); } catch (e) { console.warn('volumen:', e.message); }

  const salida = listas.map((l) => {
    const items = l.simbolos.map((t) => {
      const d = porTicker.get(t) || {};
      const v = vols[t] || {};
      return { t, dia: d.dia ?? null, w5d: d.w5d ?? null, w1m: d.w1m ?? null,
               precio: d.precio ?? null, score: d.score ?? null, mcap: d.mcap ?? null,
               vol: v.vol ?? null, vol5: v.vol5 ?? null, vol21: v.vol21 ?? null };
    });
    return {
      id: l.id,
      nombre: l.nombre,
      abierta: l.abierta !== false,
      simbolos: items,
      dia: resumirVentana(items, 'dia'),
      w5d: resumirVentana(items, 'w5d'),
      w1m: resumirVentana(items, 'w1m'),
    };
  });

  const todos = [];
  const vistos2 = new Set();
  for (const l of salida) for (const it of l.simbolos) {
    if (vistos2.has(it.t)) continue;
    vistos2.add(it.t);
    todos.push(it);
  }

  // cartera: peso por valor de mercado, variaciones y resultado de cada papel
  // detalle por cuenta de cada papel: la portada puede mostrar una sola cartera
  const detalleCuenta = (chart) => {
    const out = {};
    for (const [id, mapa] of ten.porCuenta || []) {
      const x = mapa.get(chart);
      if (x) out[id] = { cantidad: Math.round(x.cantidad * 10000) / 10000, valor_usd: r2(x.valor_usd), costo_usd: r2(x.costo_usd) };
    }
    return out;
  };

  const filasCart = [...posis.values()].map((p) => {
    const d = porTicker.get(p.chart) || {};
    return {
      t: p.chart,
      porCuenta: detalleCuenta(p.chart),
      nombre: d.nombre || p.local || p.chart,
      cantidad: Math.round(p.cantidad * 10000) / 10000,
      precio: d.precio ?? null,
      valor_usd: r2(p.valor_usd),
      costo_usd: r2(p.costo_usd),
      pnl_usd: r2(p.valor_usd - p.costo_usd),
      pnl_pct: p.costo_usd > 0 ? r2(((p.valor_usd - p.costo_usd) / p.costo_usd) * 100) : null,
      dia: d.dia ?? null,
      w5d: d.w5d ?? null,
      w1m: d.w1m ?? null,
    };
  });
  const totalCartera = filasCart.reduce((a, f) => a + f.valor_usd, 0);
  // total y cantidad de papeles por cuenta, para el desplegable
  const cuentasCart = (await cuentasDisponibles()).map((c) => {
    let v = 0, n = 0;
    for (const f of filasCart) {
      const x = f.porCuenta[c.id];
      if (x && x.valor_usd > 0) { v += x.valor_usd; n++; }
    }
    return { id: c.id, nombre: c.nombre, valor_usd: r2(v), papeles: n };
  }).filter((c) => c.papeles > 0);
  for (const f of filasCart) f.peso = totalCartera > 0 ? r2((f.valor_usd / totalCartera) * 100) : null;
  filasCart.sort((a, b) => b.valor_usd - a.valor_usd);

  const datos = {
    actualizado: Date.now(),
    // cuándo publicó el monitor (no cuándo armamos esta respuesta)
    monitor_actualizado: monitorTs || null,
    fuente: monitor ? 'monitor' : 'local',
    listas: salida,
    cartera: {
      total_usd: r2(totalCartera),
      papeles: filasCart.length,
      actualizado: ten.actualizado || null,
      parcial: ten.faltan.length > 0,
      faltan: ten.faltan,
      dia: resumirVentana(filasCart, 'dia'),
      w5d: resumirVentana(filasCart, 'w5d'),
      w1m: resumirVentana(filasCart, 'w1m'),
      // ¿la variación de "día" es de hoy o de la última rueda? En feriado y fin
      // de semana el número es real, pero llamarlo "día" hace pensar que el
      // mercado se movió hoy (y llevó a buscar un error que no existía).
      sesion: sesionCartera(),
      riesgo: riesgoCartera(filasCart),
      items: filasCart,
      cuentas: cuentasCart,
    },
    global: {
      papelES: todos.length,
      dia: resumirVentana(todos, 'dia'),
      w5d: resumirVentana(todos, 'w5d'),
      w1m: resumirVentana(todos, 'w1m'),
    },
  };
  iniCache = { t: Date.now(), datos, fuente: datos.fuente };
  return datos;
}

/* ---------- serie histórica de la cartera ----------
   Para la portada: valor total, rendimiento y resultado de cada rueda, armados
   desde el libro de operaciones propio (data/ops.json) y las velas diarias que
   ya están en disco. No se inventa ningún precio: si un papel no tiene velas
   diarias en dólares queda FUERA de la curva y se avisa en `sin_serie`.

   Las tres series salen de la misma cuenta, así cierran entre sí:
     aportes = compras − ventas (dinero neto puesto)
     resultado = valor − aportes   (ganancia acumulada, realizada + no realizada)
     rueda    = resultado(hoy) − resultado(ayer)  -> comprar o vender no lo mueve
   El "resultado de la rueda" es por eso resultado de verdad y no un depósito. */
const SERIE_TTL_MS = 10 * 60 * 1000;
let serieCache = new Map();   // cuenta -> { t, datos }

/* Dividendos cobrados, en dólares y sólo de acciones, desde los mails del
   broker (data/dividendos.json). Los cupones de bonos se dejan afuera a
   propósito: son ingreso real, pero de un activo que el visor no sigue. */
const DIV_FILE = path.join(DATA, 'dividendos.json');
let divCache = { t: 0, lista: null };
function dividendosCobrados() {
  if (divCache.lista && Date.now() - divCache.t < 10 * 60 * 1000) return divCache.lista;
  let lista = [];
  try {
    const j = JSON.parse(fs.readFileSync(DIV_FILE, 'utf8'));
    lista = (j.dividendos || [])
      .filter((d) => d && d.fecha && Number(d.usd) > 0)
      .map((d) => ({ fecha: String(d.fecha).slice(0, 10), simbolo: String(d.simbolo || '').toUpperCase(), usd: Number(d.usd) }))
      .sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
  } catch (_) { /* sin archivo: la serie sigue sin dividendos */ }
  divCache = { t: Date.now(), lista };
  return lista;
}

/* Una cuenta o todas: el libro guarda el broker de cada operación, así que la
   misma cuenta sirve para mostrar IOL, Balanz o las dos juntas. */
/* Ventas sin compra en el libro: el broker no devuelve toda la historia (GGAL,
   IBM, GOOGL, GLOB, VIST, IRS), así que aparecen ventas de papeles que el libro
   no registró haber comprado. Sin costo, esa venta se ve como ganancia pura y
   el desglose no cierra. Se les empareja una compra neutra al mismo precio y
   fecha: aportes no cambia (compra = venta) y la ganancia de esas unidades queda
   en cero, que es lo máximo que se puede afirmar sin el dato real. */
function opsSinHuecos(ops) {
  const tenencia = new Map();
  const salida = [];
  for (const o of ops) {
    const q = tenencia.get(o.chart) || 0;
    if (o.tipo === 'venta' && o.acc > q + 1e-9) {
      const falta = o.acc - q;
      salida.push({ ...o, tipo: 'compra', acc: falta, sintetica: true });
      tenencia.set(o.chart, 0);
      salida.push(o);
      tenencia.set(o.chart, -falta);   // sigue debiendo nada: ya se cubrió
      tenencia.set(o.chart, 0);
      continue;
    }
    tenencia.set(o.chart, q + (o.tipo === 'venta' ? -o.acc : o.acc));
    salida.push(o);
  }
  return salida;
}

/* ---------- bonos, letras y ONs de BYMA: data912 ----------
   Yahoo/Nasdaq no tienen los bonos argentinos, por eso 25 papeles de la cartera
   quedaban "sin serie" y se valuaban a costo. data912 publica la serie diaria
   de los bonos desde 2021. El precio viene por LÁMINA de 100 nominales, así que
   se divide por 100 para dejarlo en USD por nominal — la misma unidad del libro
   de operaciones (GD35 = 0,72, no 72).

   Los que cotizan sólo en pesos (BYMA, WBO) se pasan a USD con el CCL del día:
   data/ccl_historico.json. Las ONs (PNXCO, TLCMO, YMCXO…) no tienen historia
   en ninguna fuente pública: esas quedan valuadas a costo. */
const D912 = 'https://data912.com';
let cclHist = null;
function cclHistDe(fecha) {
  if (!cclHist) {
    try { cclHist = JSON.parse(fs.readFileSync(path.join(DATA, 'ccl_historico.json'), 'utf8')); }
    catch (_) { cclHist = {}; }
  }
  const claves = Object.keys(cclHist);
  if (!claves.length) return null;
  if (cclHist[fecha]) return cclHist[fecha];
  let mejor = null;
  for (const k of claves) if (k <= fecha && (!mejor || k > mejor)) mejor = k;
  return mejor ? cclHist[mejor] : cclHist[claves[0]];
}

const AR_SERIE = new Map();   // symbol -> intento (ms) para no martillar

/* ONs: data912 no publica historia, pero sí la lista en vivo. Se guarda un
   cierre por día y la serie se va armando sola desde hoy. El precio viene por
   lámina de 100 nominales en pesos: /100 y /CCL para dejarlo en USD por nominal. */
let corpLive = { t: 0, mapa: null };

/* CEDEARs que el broker anota con su código de BYMA y no con el del papel de
   afuera. El precio del boleto está en USD por unidad y coincide 1:1 con el
   subyacente, así que la serie se baja del ticker de origen y se guarda acá. */
const ALIAS = {
  WBO: 'WB',    // Weibo (vendida 11-2026: 6,28 el papel, 6,28 en NYSE)
  LAAC: 'LAR',  // Lithium Americas (Argentina) Corp. → Lithium Argentina AG
};

/** CCL de hoy: el que usa el servicio de cartera para valuar las ONs. Si no
    responde, cae al histórico (que puede estar unos días atrás). */
let cclHoyCache = { t: 0, v: null };
async function cclHoy(fecha) {
  if (cclHoyCache.v && Date.now() - cclHoyCache.t < 30 * 60 * 1000) return cclHoyCache.v;
  try {
    const d = await carteraGet('/api/posiciones?broker=balanz', 15000);
    const p0 = (d && d.posiciones || []).find((x) => x && x.ccl);
    if (p0 && Number(p0.ccl) > 0) {
      cclHoyCache = { t: Date.now(), v: Number(p0.ccl) };
      return cclHoyCache.v;
    }
  } catch (_) { /* sigue con el histórico */ }
  // Respaldo: el histórico, pero sólo si es reciente. Valuar con el último
  // dólar del archivo cuando tiene meses desplaza TODAS las ONs a la vez (con
  // el CCL de octubre, 1629,90, salían 10% arriba de su valor real). Antes que
  // un número mal valuado, ningún número: el papel queda a costo.
  if (cclAntiguedad(fecha) > 10) return null;
  return cclHistDe(fecha);
}

/** Antigüedad en días del CCL de respaldo para esta fecha (0 = es de ese día). */
function cclAntiguedad(fecha) {
  let mapa = {};
  try { mapa = JSON.parse(fs.readFileSync(path.join(DATA, 'ccl_historico.json'), 'utf8')); } catch (_) { return 9999; }
  let ref = null;
  for (const k of Object.keys(mapa)) if (k <= fecha && (!ref || k > ref)) ref = k;
  if (!ref) return 9999;
  return Math.round((Date.parse(fecha) - Date.parse(ref)) / 864e5);
}
async function fotosON() {
  if (corpLive.mapa && Date.now() - corpLive.t < 3600 * 1000) return corpLive.mapa;
  try {
    const m = new Map();
    // ONs (arg_corp) y bonos (arg_bonds): los BOPREAL y compañía viven en bonos
    for (const ep of ['/live/arg_corp', '/live/arg_bonds']) {
      const r = await pedir(D912 + ep, { headers: { 'user-agent': UA, accept: 'application/json' }, timeout: 12000 });
      if (!r.ok) continue;
      const j = await r.json();
      for (const x of j || []) if (x && x.symbol && Number(x.c) > 0) m.set(String(x.symbol).toUpperCase(), Number(x.c));
    }
    corpLive = { t: Date.now(), mapa: m };
  } catch (_) { /* se sigue con lo que haya */ }
  return corpLive.mapa || new Map();
}

async function asegurarSerieAr(symbol) {
  const { n } = store.resumen(symbol, '1d');
  if (n >= 2) return false;
  const clave = `ar-serie:${symbol}`;
  const ultimoIntento = Number(store.getMeta(clave) || 0);
  if (Date.now() - ultimoIntento < 6 * 3600 * 1000) return false;
  store.setMeta(clave, Date.now());

  const rutas = [
    [`/historical/bonds/${symbol}D`, 'usd-lamina'],
    [`/historical/bonds/${symbol}`, 'ars-lamina'],
    [`/historical/stocks/${symbol}`, 'ars-accion'],
    [`/historical/cedears/${symbol}`, 'ars-accion'],
  ];
  for (const [ruta, modo] of rutas) {
    let raw;
    try {
      const r = await pedir(D912 + ruta, { headers: { 'user-agent': UA, accept: 'application/json' }, timeout: 15000 });
      if (!r.ok) continue;
      raw = await r.json();
    } catch (_) { continue; }
    if (!Array.isArray(raw) || raw.length < 2) continue;
    const bars = [];
    for (const x of raw) {
      const c = Number(x.c);
      if (!Number.isFinite(c) || c <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(x.date || '')) continue;
      let usd = c;
      if (modo === 'usd-lamina') usd = c / 100;
      else if (modo === 'ars-lamina') { const ccl = cclHistDe(x.date); if (!ccl) continue; usd = c / 100 / ccl; }
      else { const ccl = cclHistDe(x.date); if (!ccl) continue; usd = c / ccl; }
      if (!(usd > 0)) continue;
      const ts = Date.parse(x.date + 'T00:00:00Z');
      bars.push({ timestamp: ts, open: usd, high: usd, low: usd, close: usd, volume: Number(x.v) || 0 });
    }
    if (bars.length < 2) continue;
    store.guardarVelas(symbol, '1d', bars);
    return true;
  }
  // CEDEAR con código local distinto al del subyacente: se baja del original
  if (ALIAS[symbol]) {
    try {
      await asegurarDiario(ALIAS[symbol]);
      const bars = store.leerVelas(ALIAS[symbol], '1d', 0);
      if (bars.length >= 2) { store.guardarVelas(symbol, '1d', bars); return true; }
    } catch (_) { /* sigue abajo */ }
  }

  // ON: sin historia pública, se guarda el cierre de hoy y la serie se arma sola
  // 🚨 NUNCA en un día sin rueda. La foto se guardaba con la fecha de hoy y en
  // el feriado del 1-ene eso inventó una vela nueva (bonds +10%): el panel
  // mostraba una ganancia de US$ 205 en un día en que no operó nadie. Si no hay
  // rueda, la última vela que existe ya es la buena.
  if (!MERCADO.esDiaHabil(Date.now())) return false;
  const mapa = await fotosON();
  const px = mapa.get(String(symbol).toUpperCase());
  if (px) {
    // el día de la rueda es el de Nueva York, no el del reloj de casa: a las
    // 22:00 de acá ya es mañana allá
    const hoy = MERCADO.estado().dia;
    const ccl = await cclHoy(hoy);
    if (ccl) {
      // OJO: la lista en vivo mezcla unidades. Los papeles que cotizan en pesos
      // vienen en ARS por lámina de 100 (seis cifras); los que ya cotizan en
      // dólares vienen en USD por lámina de 100 (dos o tres cifras).
      const usd = px >= 5000 ? px / 100 / ccl : px / 100;
      store.guardarVelas(symbol, '1d', [{ timestamp: Date.parse(hoy + 'T00:00:00Z'), open: usd, high: usd, low: usd, close: usd, volume: 0 }]);
      return true;
    }
  }
  return false;
}

async function serieCartera(cuenta) {
  const clave = cuenta || 'todas';
  const cache = serieCache.get(clave);
  if (cache && Date.now() - cache.t < SERIE_TTL_MS) return cache.datos;

  let ops = leerLibro().ops
    .filter((o) => !cuenta || (o.cuenta || o.broker) === cuenta)
    .filter((o) => o && /^\d{4}-\d{2}-\d{2}$/.test(o.fecha || '') && Number(o.cantidad) > 0)
    .map((o) => ({
      chart: o.chart || o.ticker,
      fecha: o.fecha,
      tipo: o.tipo === 'venta' ? 'venta' : 'compra',
      // DOS UNIDADES: `cantidad` son CEDEARs y el precio es por acción
      // subyacente. Todo se lleva a ACCIONES (CEDEARs ÷ ratio), que es la única
      // unidad que sigue sirviendo si el ratio cambió entre operaciones.
      acc: Number(o.cantidad) * factorUnidad(o),
      precio: Number(o.precio_usd) || 0,
    }))
    // dentro del mismo día, las compras van antes que las ventas: hay días que
    // el libro trae la venta primero (GGAL 2026-12-03: compró 260 y vendió 294)
    // y así el costo queda cojo y esa venta parece no tener respaldo
    .sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1
                     : (a.tipo === 'venta' ? 1 : 0) - (b.tipo === 'venta' ? 1 : 0)));

  // se trabaja sobre la lista sin huecos: las ventas huérfanas primero
  ops = opsSinHuecos(ops);

  const vacio = {
    puntos: [], sin_serie: [], desde: null, hasta: null,
    total_usd: 0, aportes: 0, resultado: 0, pct: null, parcial: false,
  };
  if (!ops.length) return vacio;

  // velas diarias de cada papel, desde la primera operación
  const desdeMs = Date.parse(ops[0].fecha + 'T00:00:00Z') - 7 * 864e5;
  const cierres = new Map();   // chart -> Map(fecha -> cierre)
  const sinSerie = [];
  // bonos/letras/ONs sin velas: se bajan de data912, de a 4 en paralelo y una
  // vez cada 6 h por papel (si no, el primer pedido tardaba 50 s)
  const faltan = [...new Set(ops.map((o) => o.chart))].filter((t) => store.resumen(t, '1d').n < 2);
  let trajo = false;
  for (let i = 0; i < faltan.length; i += 4) {
    const hechos = await Promise.all(faltan.slice(i, i + 4).map((t) => asegurarSerieAr(t).catch(() => false)));
    if (hechos.some(Boolean)) trajo = true;
  }
  // si se bajó alguna serie nueva, la caché de 10 min quedó vieja: se tira y se
  // recalcula con los papeles recién incorporados
  if (trajo) serieCache.clear();
  for (const t of new Set(ops.map((o) => o.chart))) {
    let velas = [];
    try { velas = store.leerVelas(t, '1d', desdeMs); } catch (_) { /* sin base */ }
    // los papeles que cotizan sólo en Buenos Aires quedan guardados con .BA.
    // Ojo: solo se pisa si el .BA trae algo — antes una lectura vacía borraba
    // la única vela que teníamos (las ONs de data912 quedaban sin serie).
    if (velas.length < 2) {
      try {
        const alt = store.leerVelas(t + '.BA', '1d', desdeMs);
        if (alt.length) velas = alt;
      } catch (_) { /* idem */ }
    }
    // con una sola vela alcanza: las ONs no tienen historia pública y la serie
    // se arma desde el primer cierre que guardamos (antes quedaban afuera)
    if (velas.length < 1) { sinSerie.push(t); continue; }
    const m = new Map();
    for (const v of velas) {
      if (Number.isFinite(v.close) && v.close > 0) {
        m.set(new Date(v.timestamp).toISOString().slice(0, 10), v.close);
      }
    }
    if (m.size < 1) { sinSerie.push(t); continue; }
    cierres.set(t, m);
  }
  if (!cierres.size) return { ...vacio, sin_serie: sinSerie, parcial: true };

  // eje de ruedas: unión de las fechas de todos los papeles con serie
  const fechas = new Set();
  for (const m of cierres.values()) for (const f of m.keys()) if (f >= ops[0].fecha) fechas.add(f);
  const eje = [...fechas].sort();
  if (!eje.length) return { ...vacio, sin_serie: sinSerie, parcial: true };

  // dividendos de esta cuenta: se atribuyen a la cartera que tenía el papel
  // ese día; si el papel no está en el libro, se asume IOL Argentina (los mails
  // son del broker IOL)
  const divs = dividendosCobrados().map((d) => {
    let cta = 'iol_arg';
    for (const o of ops) {
      if (o.fecha > d.fecha) break;
      if (o.chart === d.simbolo || o.ticker === d.simbolo) cta = o.cuenta || o.broker || 'iol_arg';
    }
    return { ...d, cuenta: cta };
  }).filter((d) => !cuenta || d.cuenta === cuenta);

  const cant = new Map();     // chart -> cantidad en cartera
  const costo = new Map();    // chart -> costo de lo que sigue en cartera
  let realizado = 0;          // ganancia de las ventas ya cerradas
  let realizadoAcum = 0;
  const ultimo = new Map();   // chart -> último cierre conocido
  let compras = 0, ventas = 0, iOp = 0, previo = null, divAcum = 0, iDiv = 0;
  // Índice TWR (retorno ponderado por tiempo): encadena el retorno de cada
  // rueda quitando el aporte de ese día. Es el número que dice cómo se comportó
  // la cartera, sin que la plata que entró o salió lo mueva. Arranca en 1.
  let twr = 1, vPrev = null, aPrev = null;
  const puntos = [];

  for (const f of eje) {
    while (iOp < ops.length && ops[iOp].fecha <= f) {
      const o = ops[iOp++];
      const qAntes = cant.get(o.chart) || 0;
      const cAntes = costo.get(o.chart) || 0;
      if (o.tipo === 'venta') {
        // realizadas: lo vendido menos el costo promedio de lo que había
        const prom = qAntes > 0 ? cAntes / qAntes : o.precio;
        realizado += o.acc * (o.precio - prom);
        realizadoAcum = realizado;
        cant.set(o.chart, qAntes - o.acc);
        costo.set(o.chart, Math.max(0, cAntes - o.acc * prom));
        ventas += o.acc * o.precio;
      } else {
        cant.set(o.chart, qAntes + o.acc);
        costo.set(o.chart, cAntes + o.acc * o.precio);
        compras += o.acc * o.precio;
      }
    }
    for (const [t, q] of cant) {
      if (!(q > 0)) continue;
      const c = cierres.get(t) && cierres.get(t).get(f);
      if (Number.isFinite(c) && c > 0) ultimo.set(t, c);
    }
    let valor = 0;
    for (const [t, q] of cant) {
      if (!(q > 0)) continue;
      const p = ultimo.get(t);
      if (Number.isFinite(p) && p > 0) {
        valor += q * p;
      } else {
        // 🚨 Sin serie no hay precio: el papel NO puede valer cero. Antes se
        // ignoraba, pero su venta sí descontaba de `aportes` → cada venta de un
        // bono sin velas (GD35, BYMA, AL30, PNXCO…) inventaba "ganancia" por el
        // monto entero de la venta. Eso inflaba el último año a +59% cuando el
        // resultado real era +1%. Se valúa a costo: no aporta resultado, y al
        // venderse sólo registra la diferencia contra lo que costó.
        valor += costo.get(t) || 0;
      }
    }
    // los dividendos cobrados entran como ingreso en su fecha: sin esto, el día
    // ex-dividendo el papel vale menos y la curva muestra una pérdida que no fue
    while (iDiv < divs.length && divs[iDiv].fecha <= f) divAcum += divs[iDiv++].usd;

    const aportes = compras - ventas;
    const resultado = valor - aportes + divAcum;
    // costo de lo que está en cartera a esta fecha, para separar realizadas de
    // no realizadas punto por punto
    let costoVivoPunto = 0;
    for (const [t, q] of cant) if (q > 0) costoVivoPunto += costo.get(t) || 0;
    const noRealPunto = valor - costoVivoPunto;
    // el flujo del día entra al cierre: se descuenta del valor de ayer para no
    // contarlo como rendimiento
    if (vPrev != null) {
      const base = vPrev + (aportes - aPrev);
      if (base > 0 && valor > 0) twr *= valor / base;
    }
    vPrev = valor; aPrev = aportes;

    puntos.push({
      f,
      v: r2(valor),
      a: r2(aportes),
      ri: Math.round(twr * 1e8) / 1e8,
      r: r2(resultado),
      // con aportes casi en cero (después de vender todo) el porcentaje explota
      // y dibuja picos de miles por ciento: mejor sin dato que con ruido
      pct: aportes > 500 ? r2((resultado / aportes) * 100) : null,
      d: previo == null ? null : r2(resultado - previo),
      // acumulados, para que la portada pueda mostrar cifras del período
      // elegido (no sólo "desde el principio")
      // realizadas de verdad: lo vendido menos su costo promedio al momento de
      // vender. Con las ventas que no tienen compra en el libro el costo sale
      // incompleto, y esa diferencia se expone aparte en la portada (no se
      // esconde dentro de "realizadas", que es el número que uno audita)
      re: r2(realizado),
      nr: r2(noRealPunto),
      dv: r2(divAcum),
    });
    previo = resultado;
  }

  const ult = puntos[puntos.length - 1];
  // no realizadas: lo que valen los papeles de hoy menos lo que costaron.
  // Realizadas se saca por diferencia (resultado − no realizadas − dividendos):
  // el libro tiene ventas sin compra previa (GGAL 26 acciones) y con costo
  // promedio esa cuenta no cerraría. Así los tres números siempre suman.
  const costoVivo = [...costo.entries()].reduce((a, [t, c]) => (cant.get(t) > 0 ? a + c : a), 0);
  const noRealizado = ult.v - costoVivo;
  const realizadoFinal = ult.r - noRealizado - divAcum;  // ya no se usa abajo
  // cuentas que aparecen en el libro, para el desplegable de la portada.
  // `cuenta` es la cartera real del broker (IOL tiene dos: la local y la de
  // EE.UU.); `broker` queda como respaldo en las operaciones viejas.
  // nombres que publica el servicio; si falta alguno, el id tal cual
  const NOMBRES = new Proxy(NOMBRES_CTA, { get: (o, k) => o[k] || (typeof k === 'string' ? k : undefined) });
  const cuentas = [];
  for (const o of leerLibro().ops) {
    const id = o.cuenta || o.broker;
    if (!id || cuentas.some((x) => x.id === id)) continue;
    cuentas.push({ id, nombre: NOMBRES[id] || id });
  }
  cuentas.sort((a, b) => a.nombre.localeCompare(b.nombre));
  const datos = {
    puntos,
    sin_serie: sinSerie,
    desde: puntos[0].f,
    hasta: ult.f,
    total_usd: ult.v,
    aportes: ult.a,
    resultado: ult.r,
    realizado: r2(realizado),
    no_realizado: r2(noRealizado),
    // lo que el libro no puede explicar: ventas sin compra registrada
    ajuste: r2(ult.r - realizado - noRealizado - divAcum),
    dividendos: r2(divAcum),
    pct: ult.pct,
    cuentas,
    parcial: sinSerie.length > 0,
  };
  serieCache.set(clave, { t: Date.now(), datos });
  return datos;
}

/* ---------- catálogo de todo el mercado de EE.UU. ----------
   Yahoo cerraba el buscador con 429. En cambio los listados oficiales de
   NASDAQ Trader se bajan enteros (NASDAQ + NYSE + AMEX + Arca, ~10.500
   papeles) y se buscan local: instantáneo y sin límite de consultas. */
const CATALOGO_FILE = path.join(DATA, 'catalogo-us.json');
const CATALOGO_DIAS = 30;
let CATALOGO = null; // [{ symbol, nombre, bolsa }]

const BOLSA = { N: 'NYSE', A: 'NYSE American', P: 'NYSE Arca', Z: 'BATS', V: 'IEX' };

function catalogoLeer() {
  if (CATALOGO) return CATALOGO;
  try {
    const j = JSON.parse(fs.readFileSync(CATALOGO_FILE, 'utf8'));
    CATALOGO = (j.items || []).map(([symbol, nombre, bolsa]) => ({ symbol, nombre, bolsa }));
  } catch (_) {
    CATALOGO = [];
  }
  return CATALOGO;
}

function catalogoViejo() {
  try {
    const j = JSON.parse(fs.readFileSync(CATALOGO_FILE, 'utf8'));
    return !j.updatedAt || Date.now() - j.updatedAt > CATALOGO_DIAS * 86400000;
  } catch (_) {
    return true;
  }
}

const RUIDO = /(warrant|right(s)? to|unit(s)?\b|preferred|depositary share|notes? due|% |when[- ]issued)/i;

async function catalogoActualizar() {
  const urls = [
    ['https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt', 'nasdaq'],
    ['https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt', 'otras'],
  ];
  const items = [];
  const vistos = new Set();
  for (const [u, tipo] of urls) {
    const r = await pedir(u, { headers: { 'User-Agent': UA }, timeout: 30000 });
    if (!r.ok) throw new Error('listado ' + tipo + ' ' + r.status);
    const txt = await r.text();
    const lineas = txt.split(/\r?\n/);
    for (let i = 1; i < lineas.length; i++) {
      const f = lineas[i].split('|');
      if (tipo === 'nasdaq') {
        const [sym, nombre, cat, test, , , etf] = f;
        if (!sym || !nombre || test === 'Y') continue;
        if (!/^[A-Z]{1,5}([.\-][A-Z])?$/.test(sym)) continue;
        if (RUIDO.test(nombre) && !etf) continue;
        const bolsa = cat === 'Q' ? 'Nasdaq GM' : cat === 'S' ? 'Nasdaq CM' : 'Nasdaq';
        push(sym, nombre, etf === 'Y' ? bolsa + ' · ETF' : bolsa);
      } else {
        const [sym, nombre, exch, , etf, , test] = f;
        if (!sym || !nombre || test === 'Y') continue;
        if (!/^[A-Z]{1,5}([.\-][A-Z])?$/.test(sym)) continue;
        if (RUIDO.test(nombre) && etf !== 'Y') continue;
        const b = BOLSA[exch] || exch || 'EE.UU.';
        push(sym, nombre, etf === 'Y' ? b + ' · ETF' : b);
      }
    }
  }
  function push(sym, nombre, bolsa) {
    if (vistos.has(sym)) return;
    vistos.add(sym);
    items.push([sym, limpiarNombre(nombre), bolsa]);
  }
  if (items.length < 3000) throw new Error('catálogo incompleto: ' + items.length);
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(CATALOGO_FILE + '.tmp', JSON.stringify({ updatedAt: Date.now(), items }));
  fs.renameSync(CATALOGO_FILE + '.tmp', CATALOGO_FILE);
  CATALOGO = items.map(([symbol, nombre, bolsa]) => ({ symbol, nombre, bolsa }));
  console.log('catálogo US actualizado:', CATALOGO.length, 'papeles');
  return CATALOGO.length;
}

/** "Apple Inc. Common Stock" → "Apple Inc." (saca el tipo de papel del final). */
function limpiarNombre(n) {
  return String(n)
    .replace(/\s*[-–]\s*(Common|Class [A-Z] ).*$/i, '')
    .replace(/\s+(Common Stock|Ordinary Shares|American Depositary Shares|ADR|Class [A-Z]( Common Stock)?|Capital Stock|Inc\.? Common Stock)$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Busca en el catálogo. Ranking: ticker exacto, ticker que arranca, nombre que arranca, contiene. */
function buscarSimbolos(q) {
  const txt = String(q || '').trim().toUpperCase();
  if (!txt) return [];
  const lista = catalogoLeer();
  const largo = txt.length;
  const res = [];
  for (const it of lista) {
    const sym = it.symbol;
    const nom = it.nombre.toUpperCase();
    let p = 99;
    if (sym === txt) p = 0;
    else if (sym.startsWith(txt)) p = 1;
    else if (nom.startsWith(txt)) p = 2;
    else if (nom.includes(' ' + txt)) p = 3;
    else if (largo >= 3 && sym.includes(txt)) p = 4;
    else if (largo >= 3 && nom.includes(txt)) p = 5;
    if (p === 99) continue;
    res.push({ ...it, p });
  }
  res.sort((a, b) => a.p - b.p || a.symbol.length - b.symbol.length || a.symbol.localeCompare(b.symbol));
  return res.slice(0, 10).map(({ symbol, nombre, bolsa }) => ({
    symbol,
    nombre: nombre.replace(/[,\s]+$/, ''),
    bolsa,
  }));
}

function leerJsonRemoto(url, ms = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: ms }, (r) => {
      let buf = '';
      r.setEncoding('utf8');
      r.on('data', (c) => { buf += c; if (buf.length > 8e6) req.destroy(); });
      r.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/* ---------- concentración de riesgo ----------
   El peso en cartera no dice cuánto riesgo aporta cada papel: uno chico y
   nervioso puede pesar más que uno grande y tranquilo. Con las velas diarias
   que ya están en disco se arma la matriz de covarianzas y se reparte el
   riesgo entre los papeles (contribución marginal: w·(Σw)/σ).

   Además se agrupan los papeles por correlación: si dieciséis se mueven
   juntos, no son dieciséis apuestas. Es el dato que el peso solo no muestra.

   ⚠️ Las correlaciones son del último año: en una caída fuerte todo se
   correlaciona más y estos bloques se comportan peor, no mejor. */
let riesgoCache = { t: 0, clave: '', datos: null };
const DIAS_RIESGO = 252;
const CORR_BLOQUE = 0.55;

function riesgoCartera(filas) {
  const con = filas.filter((f) => f.valor_usd > 0);
  const clave = con.map((f) => f.t).sort().join(',');
  if (riesgoCache.clave === clave && Date.now() - riesgoCache.t < 3600 * 1000) return riesgoCache.datos;

  const totalValor = con.reduce((a, f) => a + f.valor_usd, 0);
  // precios diarios alineados a las mismas ruedas
  const precios = new Map();
  let fechas = new Set();
  const series = [];
  for (const f of con) {
    let velas = [];
    try { velas = store.leerVelas(f.t, '1d', 0) || []; } catch (_) { velas = []; }
    if (!velas.length && ALIAS[f.t]) {
      try { velas = store.leerVelas(ALIAS[f.t], '1d', 0) || []; } catch (_) { velas = []; }
    }
    const m = new Map();
    for (const v of velas) {
      const c = Number(v.close ?? v.c);
      if (c > 0) m.set(new Date(Number(v.timestamp ?? v.ts)).toISOString().slice(0, 10), c);
    }
    if (m.size >= 40) { series.push({ t: f.t, m, valor: f.valor_usd }); for (const k of m.keys()) fechas.add(k); }
  }
  if (series.length < 4) return null;

  const dias = [...fechas].sort().slice(-DIAS_RIESGO);
  const val = new Map();
  for (const s of series) {
    const arr = [];
    let ult = null;
    for (const d of dias) {
      if (s.m.has(d)) ult = s.m.get(d);
      arr.push(ult);
    }
    val.set(s.t, arr);
  }
  // retornos diarios; lo que falta se queda en 0 (papel sin rueda ese día)
  const rets = new Map();
  for (const s of series) {
    const px = val.get(s.t); const r = [];
    for (let i = 1; i < px.length; i++) r.push(px[i] && px[i - 1] ? px[i] / px[i - 1] - 1 : 0);
    rets.set(s.t, r);
  }
  const tick = series.map((s) => s.t);
  const n = (rets.get(tick[0]) || []).length;
  if (n < 40) return null;
  const k = tick.length;
  const media = tick.map((t) => rets.get(t).reduce((a, b) => a + b, 0) / n);
  const A = 252;
  const cov = [];
  for (let i = 0; i < k; i++) {
    cov.push([]);
    for (let l = 0; l < k; l++) {
      const ri = rets.get(tick[i]); const rl = rets.get(tick[l]);
      let s2 = 0;
      for (let j = 0; j < n; j++) s2 += (ri[j] - media[i]) * (rl[j] - media[l]);
      cov[i].push((s2 / (n - 1)) * A);
    }
  }
  // pesos sobre la parte de la cartera con serie
  const sumaValor = series.reduce((a, s) => a + s.valor, 0);
  const w = series.map((s) => s.valor / sumaValor);
  let varP = 0;
  for (let i = 0; i < k; i++) for (let l = 0; l < k; l++) varP += w[i] * w[l] * cov[i][l];
  const sig = Math.sqrt(varP);
  if (!(sig > 0)) return null;

  const rc = [], vol = [], ratio = {};
  let sumaRc = 0;
  for (let i = 0; i < k; i++) {
    let mrc = 0;
    for (let l = 0; l < k; l++) mrc += w[l] * cov[i][l];
    rc.push((w[i] * mrc) / sig);
    sumaRc += rc[i];
    vol.push(Math.sqrt(cov[i][i]));
  }
  const papeles = {};
  for (let i = 0; i < k; i++) {
    const rcN = sumaRc > 0 ? rc[i] / sumaRc : 0;
    papeles[tick[i]] = {
      riesgo: r2(rcN * 100),
      vol: r2(vol[i] * 100),
      ratio: w[i] > 0 ? r2(rcN / w[i]) : null,
    };
  }

  // papeles efectivos: 1 / suma de cuadrados (peso vs riesgo)
  const hhiPeso = w.reduce((a, x) => a + x * x, 0);
  const rcN = rc.map((x) => (sumaRc > 0 ? x / sumaRc : 0));
  const hhiRiesgo = rcN.reduce((a, x) => a + x * x, 0);
  const ordenados = rcN.slice().sort((a, b) => b - a);
  const top10 = ordenados.slice(0, 10).reduce((a, b) => a + b, 0);

  // bloques: papeles que se mueven juntos (correlación ≥ CORR_BLOQUE)
  const padre = tick.map((_, i) => i);
  const find = (x) => { while (padre[x] !== x) { padre[x] = padre[padre[x]]; x = padre[x]; } return x; };
  for (let i = 0; i < k; i++) {
    for (let l = i + 1; l < k; l++) {
      const cor = cov[i][l] / Math.sqrt(cov[i][i] * cov[l][l]);
      if (cor >= CORR_BLOQUE) { const a = find(i), b = find(l); if (a !== b) padre[a] = b; }
    }
  }
  const grupos = new Map();
  for (let i = 0; i < k; i++) {
    const r = find(i);
    if (!grupos.has(r)) grupos.set(r, []);
    grupos.get(r).push(i);
  }
  const bloques = [...grupos.values()].map((idx) => {
    const peso = idx.reduce((a, i) => a + w[i], 0);
    const riesgo = idx.reduce((a, i) => a + rcN[i], 0);
    const miembros = idx.slice().sort((a, b) => w[b] - w[a]).map((i) => tick[i]);
    return { lider: miembros[0], n: idx.length, peso: r2(peso * 100), riesgo: r2(riesgo * 100), miembros: miembros.slice(0, 6) };
  }).sort((a, b) => b.riesgo - a.riesgo);

  const datos = {
    papeles,
    resumen: {
      efectivos_peso: Math.round((1 / hhiPeso) * 10) / 10,
      efectivos_riesgo: Math.round((1 / hhiRiesgo) * 10) / 10,
      top10_riesgo: r2(top10 * 100),
      vol: r2(sig * 100),
      vol_sin_diversificar: r2(series.reduce((a, s, i) => a + w[i] * vol[i], 0) * 100),
      cobertura: r2((sumaValor / (totalValor || sumaValor)) * 100),
      dias: dias.length,
      papeles: k,
    },
    bloques,
    actualizado: Date.now(),
  };
  riesgoCache = { t: Date.now(), clave, datos };
  return datos;
}

/** Estado de la rueda para etiquetar la columna "día" del panel. */
function sesionCartera() {
  const est = MERCADO.estado();
  const hayHoy = MERCADO.esDiaHabil(Date.now());
  let ultima = est.dia;
  if (!hayHoy) {
    // última rueda hacia atrás (feriados largos incluidos)
    const d = new Date(Date.parse(est.dia + 'T12:00:00Z'));
    for (let i = 0; i < 12; i++) {
      d.setUTCDate(d.getUTCDate() - 1);
      const f = d.toISOString().slice(0, 10);
      if (MERCADO.cierreDelDia(f) != null) { ultima = f; break; }
    }
  }
  return { hoy_hay_rueda: hayHoy, dia: est.dia, ultima, motivo: est.motivo || null };
}

/** mediana y porcentaje de papeles en verde para una ventana. */
function resumirVentana(items, campo) {
  const vals = items.map((x) => x[campo]).filter((v) => typeof v === 'number' && isFinite(v));
  if (!vals.length) return { med: null, sube: null, n: 0 };
  const ord = vals.slice().sort((a, b) => a - b);
  const medio = ord.length % 2 ? ord[(ord.length - 1) / 2]
    : (ord[ord.length / 2 - 1] + ord[ord.length / 2]) / 2;
  const sube = vals.filter((v) => v > 0.05).length;
  return { med: r2(medio), sube, n: vals.length };
}

const r2 = (v) => Math.round(v * 100) / 100;

/* ---------- tenencia: qué papeles hay y cuánto pesa cada uno ----------
   Las posiciones salen del ledger de los brokers (serve.py), que ya trae
   `valor_usd` por papel. Acá se suman por símbolo de gráfico (PAMP/PAM son el
   mismo papel) para poder mostrar la cartera ordenada por peso.

   ⚠️ 2026-12-21 — `/api/posiciones` de IOL puede tardar 3 s o pasar de 30 s
   según el momento (recalcula contra el broker). Con el timeout de 8 s que
   usaba `carteraGet`, esa consulta volvía null y la cartera quedaba con un solo
   broker: 10 papeles y US$ 4.280 en vez de 52 y US$ 23.000. Ahora se guarda una
   foto en disco, se sirve vencida mientras se refresca en segundo plano y se
   marca `parcial` cuando una cuenta no respondió. */
const POS_FILE = path.join(CACHE, 'posiciones.json');
const POS_TTL_MS = 10 * 60 * 1000;
const POS_TIMEOUT_MS = 30000;
/* Carteras que muestra el desplegable de la portada. IOL y Balanz se piden por
   separado: Balanz tiene dos cuentas (la principal y la que era CERA), y el
   servicio de cartera las distingue con ?cuenta=. */
// fallback si el servicio de cartera no contesta: las cuatro de siempre
const CUENTAS_DEFECTO = [
  { id: 'iol_arg', broker: 'iol_arg', nombre: 'IOL Argentina' },
  // ⚠️ las dos cuentas de IOL salen del mismo export: se separan con ?cuenta=,
  // no con ?broker= (broker=iol_eeuu devolvía cero filas y la cuenta EEUU no
  // aparecía en la portada)
  { id: 'iol_eeuu', broker: 'iol_arg', cuenta: 'iol_eeuu', nombre: 'IOL EEUU' },
  { id: 'balanz', broker: 'balanz', nombre: 'Balanz' },
  { id: 'balanz_cera', broker: 'balanz', cuenta: 'balanz_cera', nombre: 'Balanz (ex CERA)' },
];
/* Las carteras NO se hardcodean: se le preguntan al servicio de cartera
   (/api/cuentas), que las deriva de la base. Cualquier usuario del repo ve las
   suyas sin tocar código. Lo de arriba queda solo como respaldo. */
let cuentasCache = { t: 0, lista: null };
const NOMBRES_CTA = {};
async function cuentasDisponibles() {
  if (cuentasCache.lista && Date.now() - cuentasCache.t < 10 * 60 * 1000) return cuentasCache.lista;
  try {
    const d = await carteraGet('/api/cuentas', 8000);
    const lista = ((d && d.cuentas) || []).map((c) => ({
      id: c.id,
      broker: c.broker || c.id,
      cuenta: c.id,                       // siempre se filtra por cuenta
      nombre: c.nombre || c.id,
      principal: !!c.principal,
    }));
    if (lista.length) {
      for (const c of lista) NOMBRES_CTA[c.id] = c.nombre;
      cuentasCache = { t: Date.now(), lista };
      return lista;
    }
  } catch (_) { /* servicio caído: se usa el respaldo */ }
  for (const c of CUENTAS_DEFECTO) NOMBRES_CTA[c.id] = c.nombre;
  return CUENTAS_DEFECTO;
}
let posMem = null;
let posProm = null;

function leerPosGuardadas() {
  try {
    const j = JSON.parse(fs.readFileSync(POS_FILE, 'utf8'));
    return j && j.brokers ? j : null;
  } catch (_) { return null; }
}

function guardarPosGuardadas(datos) {
  try {
    fs.mkdirSync(CACHE, { recursive: true });
    const tmp = POS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(datos));
    fs.renameSync(tmp, POS_FILE);
  } catch (_) { /* sin caché se sigue igual */ }
}

function refrescarTenencias() {
  if (posProm) return posProm;
  posProm = (async () => {
    const guardadas = leerPosGuardadas();
    const brokers = {};
    const faltan = [];
    const cuentas = await cuentasDisponibles();
    await Promise.all(cuentas.map(async (c) => {
      const q = `/api/posiciones?broker=${c.broker}` + (c.cuenta ? `&cuenta=${c.cuenta}` : '');
      const d = await carteraGet(q, POS_TIMEOUT_MS);
      if (d && Array.isArray(d.posiciones) && d.posiciones.length) {
        brokers[c.id] = d.posiciones;
      } else {
        // una cuenta vacía es un dato válido (CERA quedó en 0): no se marca como
        // faltante, pero tampoco se pisa la foto anterior por si fue un hipo
        if (!d) {
          faltan.push(c.id);
          if (guardadas && guardadas.brokers && guardadas.brokers[c.id]) brokers[c.id] = guardadas.brokers[c.id];
        } else {
          brokers[c.id] = [];
        }
      }
    }));
    const datos = { t: Date.now(), brokers, faltan };
    // solo se guarda la foto completa: con un broker caído no se pisa la buena
    if (!faltan.length) guardarPosGuardadas(datos);
    posMem = datos;
    return datos;
  })().finally(() => { posProm = null; });
  return posProm;
}

/* Sin ninguna foto previa, esperar a los brokers no puede colgar la portada:
   /api/posiciones recalcula todo en cada pedido y en frío tarda ~20 s, así que
   la página quedaba 20 s en blanco al recargar. Se espera un tope corto y el
   refresco sigue por detrás; el encabezado ya avisa que faltan los brokers. */
const PRIMERA_ESPERA_MS = 6000;

async function tenencias() {
  let snap = posMem;
  if (!snap || Date.now() - snap.t > POS_TTL_MS) {
    // se sirve lo que haya (aunque esté vencido) y se refresca por detrás
    snap = leerPosGuardadas() || posMem;
    if (!snap) {
      const enCurso = refrescarTenencias().catch(() => null);
      const corte = new Promise((r) => setTimeout(() => r(null), PRIMERA_ESPERA_MS));
      snap = (await Promise.race([enCurso, corte])) || { brokers: {}, faltan: BROKERS.slice(), t: null };
    } else {
      refrescarTenencias().catch(() => {});
    }
  }
  const porChart = new Map();
  const porCuenta = new Map();
  for (const b of Object.keys(snap.brokers || {})) {
    porCuenta.set(b, new Map());
    for (const p of snap.brokers[b] || []) {
      const local = String(p.ticker || '').toUpperCase();
      const c = Number(p.cantidad);
      const valor = Number(p.valor_usd);
      if (!local || !(c > 0) || !isFinite(valor) || valor <= 0) continue;
      const chart = LOCAL_A_CHART[local] || local;
      const costo = Number(p.costo_usd) || 0;
      for (const [destino, cant, val, cos] of [
        [porChart, c, valor, costo],
        [porCuenta.get(b), c, valor, costo],
      ]) {
        const prev = destino.get(chart) || { chart, local, cantidad: 0, valor_usd: 0, costo_usd: 0 };
        prev.cantidad += cant;
        prev.valor_usd += val;
        prev.costo_usd += cos;
        destino.set(chart, prev);
      }
    }
  }
  return { porChart, porCuenta, faltan: snap.faltan || [], actualizado: snap.t || null };
}

async function handle(req, res, url) {
  const p = url.pathname;

  if (p === '/api/listas') {
    if (req.method === 'POST') {
      try {
        const datos = JSON.parse(await readBody(req));
        return json(res, 200, guardarListas(datos));
      } catch (e) {
        return json(res, 400, { error: String(e.message || e) });
      }
    }
    return json(res, 200, leerListas());
  }

  // Página de inicio: cada lista con su variación de día, 5 ruedas y 1 mes.
  // Los datos salen del monitor (que ya calcula las tres ventanas); si está
  // caído, se completan con las velas diarias guardadas acá.
  if (p === '/api/inicio') {
    try {
      return json(res, 200, await resumenInicio(url.searchParams.has('f')));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  // Serie histórica de la cartera (valor, rendimiento y resultado por rueda).
  // Sale del libro de operaciones + las velas diarias guardadas; se cachea 10 min.
  if (p === '/api/_dbg') {
    const syms = ['TLCMO','PNXCO','YMCXO','GD35'];
    const ops = leerLibro().ops.filter((o) => Number(o.cantidad) > 0);
    const primera = ops.map((o) => o.fecha).sort()[0];
    const desde = Date.parse(primera + 'T00:00:00Z') - 7 * 864e5;
    const out = { primera, desde: new Date(desde).toISOString().slice(0, 10), syms: {} };
    for (const t of syms) {
      out.syms[t] = {
        ops: ops.filter((o) => (o.chart || o.ticker) === t).length,
        resumen: store.resumen(t, '1d'),
        velas: store.leerVelas(t, '1d', desde).length,
        enLibro: new Set(ops.map((o) => o.chart || o.ticker)).has(t),
      };
    }
    return json(res, 200, out);
  }

  if (p === '/api/cartera-serie') {
    try {
      const cta = String(url.searchParams.get('cuenta') || '').trim();
      return json(res, 200, await serieCartera(/^[a-z0-9_]{2,24}$/.test(cta) ? cta : null));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  // Buscador de símbolos de Yahoo: no se limita al universo de seguimiento.
  if (p === '/api/buscar') {
    const q = String(url.searchParams.get('q') || '').trim();
    if (q.length < 1) return json(res, 200, { resultados: [] });
    try {
      return json(res, 200, { resultados: await buscarSimbolos(q) });
    } catch (e) {
      return json(res, 200, { resultados: [], error: String(e.message || e) });
    }
  }

  // Nombres de las empresas para el buscador (cache 7 días en disco).
  if (p === '/api/nombres') {
    const nombres = await nombresDeTodo();
    return json(res, 200, { nombres });
  }


  if (p === '/api/rueda') {
    // Estado de la rueda NYSE según calendario (feriados y medias ruedas).
    const e = MERCADO.estado();
    return json(res, 200, e);
  }
  if (p === '/api/symbols') {
    let conOps = [];
    try { conOps = await tickersConOps(); } catch (_) {}
    // nav corto: los cuatro de siempre + los seis más operados
    const nav = SYMBOLS_BASE.slice();
    for (const o of conOps) {
      if (nav.length >= SYMBOLS_BASE.length + 6) break;
      if (!nav.includes(o.chart)) nav.push(o.chart);
    }
    // lista del buscador: primero lo que hay en el libro, después el resto del
    // universo de seguimiento (sin operaciones), alfabético.
    const vistos = new Set();
    const tickers = [];
    for (const o of conOps) {
      if (vistos.has(o.chart)) continue;
      vistos.add(o.chart);
      tickers.push({ ...o, grupo: 'cartera' });
    }
    const resto = universo().filter((c) => !vistos.has(c)).sort();
    for (const c of resto) tickers.push({ local: c, chart: c, n: 0, grupo: 'seguimiento' });
    // los cuatro de siempre, para que el que no opera nada los encuentre arriba
    for (const c of SYMBOLS_BASE) {
      const ya = tickers.find((t) => t.chart === c);
      if (ya) ya.grupo = 'fijos';
      else tickers.push({ local: c, chart: c, n: 0, grupo: 'fijos' });
    }
    return json(res, 200, {
      symbols: nav,
      tickers,
      universo: resto.length + tickers.length - resto.length,
      ranges: Object.keys(RANGES),
      timeframes: TFS,
    });
  }

  if (p === '/api/tickers-chart') {
    try { return json(res, 200, { tickers: await tickersConOps() }); }
    catch (e) { return json(res, 502, { error: String(e.message || e) }); }
  }

  if (p === '/api/bars') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    const range = url.searchParams.get('range') || '1A';
    const tf = url.searchParams.get('tf') || '1d';
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    try {
      const data = await fetchBars(symbol, range, tf);
      return json(res, 200, data);
    } catch (e) {
      return json(res, 502, { error: String(e.message || e) });
    }
  }

  if (p === '/api/operaciones') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    try {
      // el libro se sincroniza con el broker (throttle 5 min) antes de responder:
      // si no, una operación nueva recién cargada no aparece en las marcas
      await asegurarLibro();
      // sale del libro: incluye las operaciones cargadas a mano
      const ops = opsDeLibro(symbol).map((o) => {
        // Dos unidades: `cantidad` son CEDEARs y `precio_usd` es por acción
        // subyacente. El dinero real de la operación sale de pasar la cantidad
        // a acciones con el ratio.
        const f = factorUnidad(o);
        const acc = (Math.abs(Number(o.cantidad)) || 0) * f;
        const pu = Number(o.precio_usd) || 0;
        const monto = acc * pu;
        return {
          fecha: o.fecha, tipo: o.tipo, cantidad: o.cantidad,
          precio_usd: o.precio_usd, origen: o.origen || 'manual',
          ratio: Number(o.ratio) > 0 ? Number(o.ratio) : null,
          precio_unidad_usd: monto > 0 ? +((monto) / (Math.abs(Number(o.cantidad)) || 1)).toFixed(4) : null,
          monto_usd: monto > 0 ? +monto.toFixed(2) : null,
          moneda: o.moneda || 'USD',
          broker: o.broker || null,
        };
      });
      return json(res, 200, { symbol, operaciones: ops });
    } catch (e) {
      return json(res, 502, { error: String(e.message || e) });
    }
  }

  if (p === '/api/earnings') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    const locales = fechasEarnings().get(symbol) || [];
    const yahoo = earnDeYahoo(symbol);
    let edgar = [];
    if (edgarCacheado(symbol)) {
      try { edgar = (await edgarDe(symbol)) || []; } catch (_) { edgar = []; }
    } else if (yahoo.length) {
      // ya hay fechas de Yahoo: se responde al toque y EDGAR se baja por detrás
      edgarDe(symbol).catch(() => {});
    } else {
      try { edgar = (await edgarDe(symbol)) || []; } catch (_) { edgar = []; }
    }
    if (!yahoo.length) calentarEarnings([symbol]).catch(() => {});
    // EDGAR y el analizador dan la fecha de presentación real; Yahoo, además, la
    // próxima. Se agrupan a 21 días para que un mismo trimestre no deje dos marcas.
    const todas = agruparFechas([...locales, ...(edgar || []), ...yahoo]);
    const { pasadas, proxima } = partirEarnings(todas);
    return json(res, 200, {
      symbol, fechas: pasadas, proxima,
      fuentes: { analizador: locales.length, edgar: edgar.length, yahoo: yahoo.length },
    });
  }

  /* ---------- operaciones: alta, edición, baja ---------- */
  // carteras del servicio de cartera, para el desplegable del formulario
  if (p === '/api/cuentas' && req.method !== 'POST') {
    try { return json(res, 200, { cuentas: await cuentasDisponibles() }); }
    catch (e) { return json(res, 502, { error: String(e.message || e), cuentas: [] }); }
  }

  // alta de una cartera nueva desde el formulario de operaciones
  if (p === '/api/cuentas' && req.method === 'POST') {
    try {
      const cuerpo = JSON.parse(await readBody(req));
      const r = await carteraPost('/api/cuentas', cuerpo);
      if (!r.ok) return json(res, 400, { error: r.error });
      cuentasCache = { t: 0, lista: null };   // que el próximo GET la vea
      return json(res, 201, r.datos || { ok: true });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (p === '/api/ops' && req.method === 'POST') {
    try {
      const datos = JSON.parse(await readBody(req));
      const op = { id: ID_OP(), origen: 'manual', creado: new Date().toISOString(), ...normalizarEntrada(datos) };
      const l = leerLibro();
      l.ops.push(op);
      guardarLibro();
      invalidarCosto(op.chart);
      return json(res, 200, { ok: true, op });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (p === '/api/ops/sync' && req.method === 'POST') {
    try {
      // Por defecto solo reimporta los tickers cuya firma cambió: el hook del
      // cron corre todas las noches y no hace falta releer las 60 series.
      // Con ?forzar=1 se reimporta todo (reparaciones a mano).
      const forzar = url.searchParams.get('forzar') === '1';
      const r = await importarDeCartera({ forzar });
      return json(res, 200, { ok: true, forzado: forzar, ...r });
    } catch (e) {
      return json(res, 502, { error: String(e.message || e) });
    }
  }

  if (p.startsWith('/api/ops/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const id = decodeURIComponent(p.slice('/api/ops/'.length));
    const l = leerLibro();
    const i = l.ops.findIndex((o) => o.id === id);
    if (i < 0) return json(res, 404, { error: 'operación no encontrada' });
    const previa = l.ops[i];
    if (req.method === 'DELETE') {
      l.ops.splice(i, 1);
      guardarLibro();
      invalidarCosto(previa.chart);
      return json(res, 200, { ok: true, borrada: id });
    }
    try {
      const datos = JSON.parse(await readBody(req));
      const editada = { ...previa, ...normalizarEntrada(datos, previa), modificado: new Date().toISOString() };
      l.ops[i] = editada;
      guardarLibro();
      invalidarCosto(previa.chart);
      if (editada.chart !== previa.chart) invalidarCosto(editada.chart);
      return json(res, 200, { ok: true, op: editada });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (p === '/api/operaciones-todas') {
    try {
      await asegurarLibro();
      return json(res, 200, todasLasOperaciones());
    } catch (e) {
      return json(res, 502, { error: String(e.message || e) });
    }
  }

  if (p === '/api/precalc') {
    // todo lo que se puede pintar sin esperar a nadie: caché en disco y memoria
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    const c = costoGuardado(symbol);
    const e = leerEarnMap()[symbol];
    const fechas = e && Array.isArray(e.fechas) ? e.fechas : [];
    const { pasadas, proxima } = partirEarnings(fechas);
    return json(res, 200, {
      symbol,
      costo: c && c.datos ? c.datos : null,
      costo_edad: c ? Date.now() - (c.t || 0) : null,
      earn: { fechas: pasadas, proxima, edad: e ? Date.now() - (e.t || 0) : null },
    });
  }

  if (p === '/api/ccl') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    try { return json(res, 200, await cclDe(symbol)); }
    catch (e) { return json(res, 502, { error: String(e.message || e) }); }
  }

  // CCL con los precios de la rueda en curso (panel en vivo mientras opera).
  if (p === '/api/ccl-live') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    try { return json(res, 200, await cclEnVivo(symbol)); }
    catch (e) { return json(res, 502, { error: String(e.message || e), vivo: false }); }
  }

  if (p === '/api/costo') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    // Sale del libro de operaciones (memoria + disco): no hay nada que esperar.
    try {
      await asegurarLibro();
      return json(res, 200, await costoDe(symbol));
    } catch (e) {
      const guardado = costoGuardado(symbol);
      if (guardado && guardado.datos) return json(res, 200, guardado.datos);
      return json(res, 502, { error: String(e.message || e) });
    }
  }

  if (p === '/api/base') {
    return json(res, 200, { archivo: store.FILE, simbolos: store.simbolosGuardados() });
  }

  if (p === '/api/drawings') {
    const symbol = safeSymbol(url.searchParams.get('symbol'));
    if (!symbol) return json(res, 400, { error: 'symbol inválido' });
    const file = path.join(DRAW, `${symbol}.json`);

    if (req.method === 'GET') {
      try {
        const raw = await fsp.readFile(file, 'utf8');
        return json(res, 200, JSON.parse(raw));
      } catch (_) {
        return json(res, 200, { symbol, updatedAt: 0, overlays: [] });
      }
    }

    if (req.method === 'POST') {
      try {
        const body = await readBody(req);
        const parsed = JSON.parse(body);
        const overlays = Array.isArray(parsed.overlays) ? parsed.overlays : [];
        if (overlays.length > 5000) return json(res, 413, { error: 'demasiados dibujos' });
        // si otro dispositivo guardó después del `base` que trae este cliente,
        // no se pisa: el que quedó atrasado se recarga en vez de borrar lo ajeno
        try {
          const prevRaw = await fsp.readFile(file, 'utf8');
          const prev = JSON.parse(prevRaw);
          const base = Number(parsed.base);
          const prevStamp = Number(prev.updatedAt) || 0;
          // sin `base` el cliente no sabe qué versión tiene (pestaña abierta
          // antes de que existieran los dibujos): tampoco se le permite pisar
          if (prevStamp > 0 && (!Number.isFinite(base) || prevStamp > base)) {
            return json(res, 409, { error: 'otro dispositivo guardó después', updatedAt: prev.updatedAt });
          }
        } catch (_) { /* archivo nuevo: no hay con qué comparar */ }
        const out = { symbol, updatedAt: Date.now(), overlays };
        // copia de la versión anterior: un guardado vacío por accidente (otra
        // pestaña, un test) no debe llevarse puesto lo que había dibujado
        try {
          const prev = await fsp.readFile(file, 'utf8');
          if (prev && JSON.parse(prev).overlays?.length) await fsp.writeFile(file + '.bak', prev);
        } catch (_) {}
        await fsp.writeFile(file + '.tmp', JSON.stringify(out));
        await fsp.rename(file + '.tmp', file);
        return json(res, 200, { ok: true, count: overlays.length, updatedAt: out.updatedAt });
      } catch (e) {
        return json(res, 400, { error: String(e.message || e) });
      }
    }
    return json(res, 405, { error: 'método no permitido' });
  }

  // estáticos
  let rel = decodeURIComponent(p === '/' ? '/index.html' : p);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const stat = await fsp.stat(file);
    if (stat.isDirectory()) throw new Error('dir');
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  } catch (_) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  handle(req, res, url).catch((e) => {
    json(res, 500, { error: String(e.message || e) });
  });
});

// Al reves: este archivo se puede importar desde un backfill sin levantar el servidor.
module.exports = { fetchIntraday1h, store };

/* ---------- calentado en segundo plano ----------
   El gráfico tiene que abrir sin esperar: el costo (ledger + velas) y las fechas
   de resultados (SEC, ~10 s por ticker, o Yahoo) se calculan por detrás y quedan
   en disco. Así la primera consulta de cada ticker ya la encuentra lista. */
let calentandoVol = false;
/** Baja la serie diaria de los papeles de las listas que todavía no tienen
    volumen guardado. Va de a uno y con pausa: Yahoo corta si se pide en bloque. */
async function calentarVolumen(motivo = 'arranque') {
  if (calentandoVol) return { faltan: 0 };
  calentandoVol = true;
  let faltan = [];
  try {
    const listas = leerListas().listas || [];
    const syms = [...new Set(listas.flatMap((l) => l.simbolos))];
    if (!syms.length) return { faltan: 0 };
    console.log(`volumen: refrescando ${syms.length} papeles (${motivo})`);
    // asegurarDiario sólo baja si la última rueda es vieja, así que pasar por
    // todos deja el volumen de hoy al día sin repetir pedidos al pedo
    for (const t of syms) {
      try { await asegurarDiario(t); } catch (_) { /* sigue con el próximo */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    const quedan = syms.filter((t) => !store.volumenes([t])[t]);
    faltan = quedan;
    console.log(`volumen: listo, ${quedan.length} sin datos (${quedan.slice(0, 8).join(', ')})`);
    iniCache = { t: 0, datos: null, fuente: null };
    return { faltan: quedan.length };
  } finally {
    calentandoVol = false;
  }
}

let calentando = false;
async function calentarTodo(motivo = 'arranque') {
  if (calentando) return;
  calentando = true;
  const t0 = Date.now();
  try {
    const syms = (await tickersConOps().catch(() => [])).map((o) => o.chart);
    console.log(`calentando costo de ${syms.length} tickers (${motivo})`);
    for (const s of syms) {
      try { await costoDe(s); } catch (_) { /* sigue con el próximo */ }
    }
    console.log(`costo listo en ${Math.round((Date.now() - t0) / 1000)} s`);
  } catch (e) {
    console.warn('calentado costo:', e.message);
  }
  // historia completa de los tickers fijos, para que MAX abra al instante
  for (const s of SYMBOLS_BASE) {
    try { await asegurarCompleto(s); } catch (_) { /* sigue */ }
  }
  try {
    const nombres = await nombresDeTodo();
    console.log(`nombres: ${Object.keys(nombres).length} empresas`);
  } catch (e) {
    console.warn('nombres:', e.message);
  }
  try {
    const uni = universo();
    const n = await calentarEarnings(uni);
    console.log(`earnings: ${n} tickers nuevos en ${Math.round((Date.now() - t0) / 1000)} s`);
  } catch (e) {
    console.warn('calentado earnings:', e.message);
  }
  calentando = false;
}

if (require.main === module) {
  setTimeout(() => { calentarVolumen('arranque').catch(() => {}); }, 20000);
  setInterval(() => { calentarVolumen('rutina').catch(() => {}); }, 45 * 60 * 1000);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`visor-charts escuchando en http://localhost:${PORT}`);
  });
  setTimeout(() => { asegurarLibro().catch(() => {}); }, 2500);
  // catálogo de símbolos: si falta o tiene más de 30 días, se baja solo
  setTimeout(() => {
    catalogoLeer();
    if (catalogoViejo()) catalogoActualizar().catch((e) => console.warn('catálogo:', e.message));
  }, 1500);
  setTimeout(() => calentarTodo('arranque'), 15000);
  setInterval(() => calentarTodo('periódico'), 6 * 60 * 60 * 1000);
}
