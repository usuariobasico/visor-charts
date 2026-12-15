'use strict';
/**
 * Calendario de la rueda de NYSE/Nasdaq (acciones y ETFs de EE.UU.).
 *
 * Devuelve, para un instante dado, si el mercado está abierto y a qué hora
 * cierra ese día. Contempla:
 *   - feriados de cierre total (con la regla de "observed" de NYSE)
 *   - medias ruedas (13:00 ET): día después de Acción de Gracias, 3 de julio
 *     y Nochebuena cuando caen día hábil.
 *
 * Trabaja sobre la fecha de pared de Nueva York, así que no depende del TZ del
 * host. Todo en UTC sobre strings 'YYYY-MM-DD'.
 */

const FERIADOS_CACHE = new Map();

function pad(n) { return String(n).padStart(2, '0'); }

/** Fecha 'YYYY-MM-DD' en hora de Nueva York para un epoch ms. */
function diaNY(ms) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return {
    dia: `${p.year}-${p.month}-${p.day}`,
    minutos: Number(p.hour) * 60 + Number(p.minute),
    dow: p.weekday, // Mon..Sun
  };
}

/** Domingo de Pascua (algoritmo de Anonymous Gregorian), en UTC. */
function pascua(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31); // 3=marzo, 4=abril
  const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, mes - 1, dia));
}

function ymd(d) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** nth weekday del mes (n=1..5; weekday 0=Dom..6=Sáb). */
function nthWeekday(year, month, weekday, n) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month - 1, 1 + offset + (n - 1) * 7));
}

/** Último weekday del mes. */
function lastWeekday(year, month, weekday) {
  const last = new Date(Date.UTC(year, month, 0)); // día 0 del mes siguiente
  const offset = (last.getUTCDay() - weekday + 7) % 7;
  return new Date(Date.UTC(year, month - 1, last.getUTCDate() - offset));
}

/** Aplica regla "observed" de NYSE a una fecha fija (ej. 4 de julio). */
function observed(d, { satToFri = true } = {}) {
  const dow = d.getUTCDay();
  if (dow === 6 && satToFri) return new Date(d.getTime() - 86400000); // Sáb -> Vie
  if (dow === 0) return new Date(d.getTime() + 86400000);             // Dom -> Lun
  return d;
}

/** Set de feriados (cierre total) del año, como 'YYYY-MM-DD'. */
function feriados(year) {
  if (FERIADOS_CACHE.has(year)) return FERIADOS_CACHE.get(year);
  const s = new Set();

  // Año Nuevo: si cae sábado NO se traslada (NYSE abre el viernes 31/12).
  const en = new Date(Date.UTC(year, 0, 1));
  if (en.getUTCDay() !== 6) s.add(ymd(observed(en, { satToFri: false })));

  s.add(ymd(nthWeekday(year, 1, 1, 3)));          // MLK
  s.add(ymd(nthWeekday(year, 2, 1, 3)));          // Presidents
  s.add(ymd(new Date(pascua(year).getTime() - 2 * 86400000))); // Good Friday
  s.add(ymd(lastWeekday(year, 5, 1)));            // Memorial
  if (year >= 2022) s.add(ymd(observed(new Date(Date.UTC(year, 5, 19))))); // Juneteenth
  s.add(ymd(observed(new Date(Date.UTC(year, 6, 4)))));                    // Independence
  s.add(ymd(nthWeekday(year, 9, 1, 1)));          // Labor
  s.add(ymd(nthWeekday(year, 11, 4, 4)));         // Thanksgiving
  s.add(ymd(observed(new Date(Date.UTC(year, 11, 25)))));                  // Christmas

  FERIADOS_CACHE.set(year, s);
  return s;
}

/** Cierre del día en minutos desde medianoche ET, o null si está cerrado. */
function cierreDelDia(diaStr) {
  const [y, m, d] = diaStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  if (dow === 0 || dow === 6) return null;              // fin de semana
  if (feriados(y).has(diaStr)) return null;             // feriado

  // Medias ruedas (13:00 ET = 780 min)
  const accionGracias = ymd(nthWeekday(y, 11, 4, 4));
  if (diaStr === ymd(new Date(Date.parse(accionGracias + 'T00:00:00Z') + 86400000))) return 780;
  if (diaStr === `${y}-07-03`) return 780;              // 3 de julio (hábil, no feriado)
  if (diaStr === `${y}-12-24`) return 780;              // Nochebuena (hábil, no feriado)

  return 960; // 16:00 ET
}

/**
 * Estado de la rueda para un epoch ms.
 * @returns {{abierto:boolean, dia:string, minutos:number, cierre:number|null, cierraEnMin:number|null, motivo:string}}
 */
function estado(ms = Date.now()) {
  const { dia, minutos, dow } = diaNY(ms);
  const cierre = cierreDelDia(dia);
  const apertura = 9 * 60 + 30; // 9:30 ET
  let abierto = false;
  let motivo = 'cerrado';
  if (cierre == null) {
    motivo = (dow === 'Sat' || dow === 'Sun') ? 'fin de semana' : 'feriado';
  } else if (minutos < apertura) {
    motivo = 'pre-apertura';
  } else if (minutos >= cierre) {
    motivo = 'post-cierre';
  } else {
    abierto = true;
    motivo = cierre === 780 ? 'media rueda' : 'rueda';
  }
  return {
    abierto,
    dia,
    minutos,
    cierre,
    cierraEnMin: abierto ? cierre - minutos : null,
    motivo,
  };
}

/** ¿Es día hábil de rueda (aunque sea fuera de horario)? */
function esDiaHabil(ms = Date.now()) {
  return cierreDelDia(diaNY(ms).dia) != null;
}

module.exports = { estado, esDiaHabil, cierreDelDia, feriados, diaNY, pascua };
