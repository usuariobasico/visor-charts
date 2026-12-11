'use strict';
/**
 * Almacén propio de velas (SQLite, sin dependencias: node:sqlite).
 *
 * Idea: cada ticker se baja UNA vez y queda en disco. El gráfico lee de acá.
 * - tf '1d'  → velas diarias con OHLC y volumen
 * - tf '1m'  → puntos de 1 minuto (base para armar 1h y 3h)
 * Las velas semanales/mensuales/anuales no se guardan: se agrupan al leer.
 */
const path = require('path');
const fs = require('fs');

const { DatabaseSync } = require('node:sqlite');

const DATA = process.env.VISOR_DATA || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, 'velas.db');

const db = new DatabaseSync(FILE);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS velas (
    symbol TEXT NOT NULL,
    tf     TEXT NOT NULL,          -- '1d' o '1m'
    ts     INTEGER NOT NULL,       -- milisegundos UTC
    o REAL NOT NULL,
    h REAL NOT NULL,
    l REAL NOT NULL,
    c REAL NOT NULL,
    v REAL DEFAULT 0,
    PRIMARY KEY (symbol, tf, ts)
  );
  CREATE INDEX IF NOT EXISTS idx_velas_symbol_tf ON velas (symbol, tf, ts);
  CREATE TABLE IF NOT EXISTS meta (
    clave TEXT PRIMARY KEY,
    valor TEXT
  );
`);

const insertar = db.prepare(
  `INSERT INTO velas (symbol, tf, ts, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(symbol, tf, ts) DO UPDATE SET o=excluded.o, h=excluded.h, l=excluded.l, c=excluded.c, v=excluded.v`
);
const leerRango = db.prepare(
  `SELECT ts, o, h, l, c, v FROM velas WHERE symbol = ? AND tf = ? AND ts >= ? ORDER BY ts ASC`
);
const contar = db.prepare(`SELECT COUNT(*) AS n, MAX(ts) AS ultimo FROM velas WHERE symbol = ? AND tf = ?`);
const borrar = db.prepare(`DELETE FROM velas WHERE symbol = ? AND tf = ?`);
const metaGet = db.prepare(`SELECT valor FROM meta WHERE clave = ?`);
const metaSet = db.prepare(`INSERT INTO meta (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor=excluded.valor`);

function guardarVelas(symbol, tf, bars) {
  if (!Array.isArray(bars) || !bars.length) return 0;
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const b of bars) {
      if (!Number.isFinite(b.timestamp) || !Number.isFinite(b.close)) continue;
      insertar.run(
        symbol, tf, Math.round(b.timestamp),
        b.open ?? b.close, b.high ?? b.close, b.low ?? b.close, b.close,
        Number.isFinite(b.volume) ? b.volume : 0
      );
      n++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return n;
}

function leerVelas(symbol, tf, desdeMs = 0) {
  return leerRango.all(symbol, tf, Math.round(desdeMs)).map((r) => ({
    timestamp: Number(r.ts),
    open: Number(r.o), high: Number(r.h), low: Number(r.l), close: Number(r.c),
    volume: Number(r.v || 0),
  }));
}

/**
 * Variación de las últimas N ruedas para varios tickers, leyendo las velas
 * diarias guardadas. Devuelve { TICKER: { precio, dia, w5d, w1m } }.
 * dia = contra el cierre anterior; 5d = contra 5 ruedas atrás; 1m = 21 ruedas.
 */
function ventanas(symbols) {
  const out = {};
  const lista = (symbols || []).map((s) => String(s).toUpperCase());
  for (const sym of lista) {
    try {
      const filas = db.prepare(
        'SELECT c FROM velas WHERE symbol = ? AND tf = ? ORDER BY ts DESC LIMIT 23'
      ).all(sym, '1d');
      const c = filas.map((f) => Number(f.c)).filter((v) => isFinite(v) && v > 0);
      if (c.length < 2) continue;
      const ult = c[0];
      const pct = (i) => (c.length > i ? Math.round(((ult / c[i] - 1) * 100) * 100) / 100 : null);
      out[sym] = { precio: ult, dia: pct(1), w5d: pct(5), w1m: pct(21) };
    } catch (_) { /* ticker sin serie */ }
  }
  return out;
}

/** Volumen operado en dólares: la última rueda, y el promedio diario de 5 y 21.
    Se usa dólares (precio × cantidad) porque comparar acciones sueltas entre
    papeles de precios muy distintos no dice nada.
    `ajuste.mult` trae el multiplicador de contrato de los futuros (GC=F son 100
    onzas por contrato) y `ajuste.usd` los símbolos que ya vienen en dólares
    (las cripto de Yahoo informan el monto operado, no las monedas). */
function volumenes(symbols, ajuste = {}) {
  const mult = ajuste.mult || {};
  const yaUsd = new Set((ajuste.usd || []).map((s) => String(s).toUpperCase()));
  const out = {};
  const lista = (symbols || []).map((s) => String(s).toUpperCase());
  const q = db.prepare(
    "SELECT c, v FROM velas WHERE symbol = ? AND tf = '1d' AND v > 0 ORDER BY ts DESC LIMIT 21"
  );
  for (const sym of lista) {
    try {
      const filas = q.all(sym).map((f) => ({ c: Number(f.c), v: Number(f.v) }))
        .filter((f) => isFinite(f.c) && f.c > 0 && isFinite(f.v) && f.v > 0);
      if (!filas.length) continue;
      const k = yaUsd.has(sym) ? null : (mult[sym] || 1);
      const usdDe = (f) => Math.round(k === null ? f.v : f.c * f.v * k);
      const prom = (n) => {
        const tramo = filas.slice(0, n);
        if (!tramo.length) return null;
        return Math.round(tramo.reduce((a, f) => a + usdDe(f), 0) / tramo.length);
      };
      // Yahoo repite o inventa el volumen de algunos futuros (SI=F y HG=F
      // informan cientos de contratos días atrás y decenas de miles hoy). Si la
      // serie se va más de 25 veces contra su mediana, no hay promedio que valga:
      // se muestra el día y se dejan los promedios en blanco.
      const vals = filas.map(usdDe).sort((a, b) => a - b);
      const mediana = vals[Math.floor(vals.length / 2)];
      const dudoso = vals[vals.length - 1] > mediana * 25;
      out[sym] = {
        vol: usdDe(filas[0]),
        vol5: !dudoso && filas.length >= 5 ? prom(5) : null,
        vol21: !dudoso && filas.length >= 21 ? prom(21) : null,
        ruedas: filas.length,
        ...(dudoso ? { volDudoso: true } : {}),
      };
    } catch (_) { /* ticker sin serie */ }
  }
  return out;
}

function resumen(symbol, tf) {
  const r = contar.get(symbol, tf) || {};
  return { n: Number(r.n || 0), ultimo: r.ultimo == null ? null : Number(r.ultimo) };
}

function borrarSerie(symbol, tf) {
  borrar.run(symbol, tf);
}

function getMeta(clave) {
  const r = metaGet.get(clave);
  return r ? r.valor : null;
}

function setMeta(clave, valor) {
  metaSet.run(clave, String(valor));
}

/** Símbolos con historia guardada (para no adivinar qué se puede graficar). */
function simbolosGuardados() {
  return db
    .prepare(`SELECT symbol, COUNT(*) AS n, MAX(ts) AS ultimo FROM velas WHERE tf='1d' GROUP BY symbol ORDER BY symbol`)
    .all()
    .map((r) => ({ symbol: r.symbol, velas: Number(r.n), ultimo: Number(r.ultimo) }));
}

module.exports = {
  volumenes, guardarVelas, leerVelas, resumen, ventanas, borrarSerie, getMeta, setMeta, simbolosGuardados, FILE };
