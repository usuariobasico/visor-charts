/* demo-shim.js — hace que el visor funcione sin backend.
 *
 * Se carga ANTES de app.js y reemplaza window.fetch: todo lo que va a /api/*
 * se resuelve contra los JSON que dejó bake.py en demo-data/. Los rangos se
 * recortan acá, y las velas semanales/mensuales/anuales se agregan en el
 * navegador a partir de la serie diaria.
 *
 * La demo es de sólo lectura: guardar dibujos, editar listas o cargar
 * operaciones responde "ok" y no persiste nada. No hay datos de nadie.
 */
(function () {
  'use strict';

  var RANGO_DIAS = { '3M': 92, '6M': 183, '1A': 365, '2A': 730, '5A': 1825, MAX: Infinity };
  var cache = Object.create(null);

  function json(data, status) {
    return new Response(JSON.stringify(data), {
      status: status || 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  function cargar(archivo) {
    if (!cache[archivo]) {
      cache[archivo] = fetch(archivo, { cache: 'force-cache' }).then(function (r) {
        if (!r.ok) throw new Error('sin datos: ' + archivo);
        return r.json();
      });
    }
    return cache[archivo];
  }

  function recortar(bars, range) {
    var dias = RANGO_DIAS[range];
    if (!isFinite(dias)) return bars;
    var corte = Date.now() - dias * 86400000;
    var out = bars.filter(function (b) { return b.timestamp >= corte; });
    // un poco de historia extra para que las medias lleguen dibujadas
    if (out.length && out.length < bars.length) {
      var i = bars.indexOf(out[0]);
      if (i > 0) out = bars.slice(i, bars.length);
    }
    return out;
  }

  function agrupar(bars, clave) {
    var out = [];
    var actual = null;
    for (var i = 0; i < bars.length; i++) {
      var b = bars[i];
      var k = clave(b.timestamp);
      if (!actual || actual.k !== k) {
        actual = { k: k, timestamp: b.timestamp, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 };
        out.push(actual);
      } else {
        actual.high = Math.max(actual.high, b.high);
        actual.low = Math.min(actual.low, b.low);
        actual.close = b.close;
        actual.timestamp = b.timestamp;
        actual.volume += b.volume || 0;
      }
    }
    return out.map(function (x) {
      return { timestamp: x.timestamp, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume };
    });
  }

  function semana(ts) {
    var d = new Date(ts);
    var dia = (d.getUTCDay() + 6) % 7;           // lunes = 0
    d.setUTCDate(d.getUTCDate() - dia);
    return d.toISOString().slice(0, 10);
  }

  function porTf(bars, tf) {
    if (tf === '1w' || tf === '1s') return agrupar(bars, semana);
    if (tf === '1M' || tf === '1m') return agrupar(bars, function (ts) { return new Date(ts).toISOString().slice(0, 7); });
    if (tf === '1y' || tf === '1a') return agrupar(bars, function (ts) { return new Date(ts).toISOString().slice(0, 4); });
    return bars;
  }

  function nombreArchivo(t) {
    return String(t || '').replace(/[^A-Za-z0-9._-]/g, '_');
  }

  function bars(symbol, range, tf) {
    if (tf === '1h' || tf === '3h') {
      return Promise.resolve(json({ symbol: symbol, range: range, tf: tf, bars: [], guardadas: 0, aviso: 'La demo estática trae sólo velas diarias.' }));
    }
    return cargar('demo-data/bars/' + nombreArchivo(symbol) + '.json').catch(function () {
      return { bars: [], currency: 'USD' };
    }).then(function (d) {
      var serie = porTf(recortar(d.bars, range), tf);
      var ult = serie[serie.length - 1] || {};
      var ant = serie[serie.length - 2] || {};
      var precio = ult.close || null;
      var cambio = precio && ant.close ? ((precio - ant.close) / ant.close) * 100 : null;
      return json({
        symbol: symbol, range: range, tf: tf,
        currency: d.currency || 'USD',
        price: precio, changePct: cambio,
        source: 'demo', actualizado: false, aviso: null,
        guardadas: serie.length, updatedAt: Date.now(),
        bars: serie,
      });
    });
  }

  var API_ESTATICA = {
    '/api/listas': 'demo-data/listas.json',
    '/api/nombres': 'demo-data/nombres.json',
    '/api/inicio': 'demo-data/inicio.json',
  };

  function stub(symbol) {
    return {
      costo: { symbol: symbol, local: symbol, ratio: 1, cantidad: 0, cantidad_acc: 0, costo: null, invertido: 0, compras: 0, ventas: 0, via_usd: 0, via_ccl: 0, recalibradas: 0, sin_referencia: 0, descartadas: 0, sin_usd: 0, detalle: [] },
      operaciones: [], overlays: [], drawings: [],
    };
  }

  function responder(url) {
    var u = new URL(url, location.origin);
    var p = u.pathname;
    var q = u.searchParams;
    var sym = (q.get('symbol') || '').toUpperCase();

    if (p === '/api/bars') return bars((q.get('symbol') || '').toUpperCase(), q.get('range') || '1A', q.get('tf') || '1d');

    if (API_ESTATICA[p]) return cargar(API_ESTATICA[p]).then(json).catch(function () { return json({}); });

    if (p === '/api/symbols') {
      return cargar('demo-data/manifest.json').then(function (m) {
        var tickers = m.simbolos.map(function (t) { return { local: t, chart: t, n: 0, grupo: 'demo' }; });
        return json({
          symbols: m.simbolos.slice(0, 40),
          tickers: tickers,
          universo: [],
          ranges: ['3M', '6M', '1A', '2A', '5A', 'MAX'],
          timeframes: ['1h', '3h', '1d', '1w', '1M', '1y'],
        });
      });
    }

    if (p === '/api/buscar') {
      var txt = (q.get('q') || '').toUpperCase();
      return Promise.all([cargar('demo-data/manifest.json'), cargar('demo-data/nombres.json')]).then(function (r) {
        var m = r[0], nom = (r[1] && r[1].nombres) || {};
        var res = m.simbolos
          .filter(function (t) { return t.indexOf(txt) >= 0 || String(nom[t] || '').toUpperCase().indexOf(txt) >= 0; })
          .slice(0, 12)
          .map(function (t) { return { symbol: t, nombre: nom[t] || t, bolsa: 'Demo' }; });
        return json({ resultados: res });
      });
    }

    if (p === '/api/operaciones') {
      return cargar('demo-data/ops/' + nombreArchivo(sym) + '.json')
        .then(function (ops) { return json({ symbol: sym, operaciones: ops }); })
        .catch(function () { return json({ symbol: sym, operaciones: [] }); });
    }
    if (p === '/api/costo') {
      return cargar('demo-data/costo/' + nombreArchivo(sym) + '.json')
        .then(json)
        .catch(function () { return json(stub(sym).costo); });
    }
    if (p === '/api/drawings') return Promise.resolve(json({ symbol: sym, updatedAt: 0, overlays: [] }));
    if (p === '/api/operaciones-todas') {
      return Promise.resolve(json({ totales: { operaciones: 0, compras: 0, ventas: 0, tickers: 0, manuales: 0, realizado: 0, no_realizado: 0, invertido: 0 }, porTicker: {}, filas: [] }));
    }

    if (p === '/api/earnings' || p === '/api/precalc') {
      var dir = p === '/api/earnings' ? 'demo-data/earnings/' : 'demo-data/precalc/';
      return cargar(dir + nombreArchivo(sym) + '.json').then(json).catch(function () { return json({ symbol: sym }); });
    }

    if (p === '/api/ccl') {
      return cargar('demo-data/ccl/' + nombreArchivo(sym) + '.json').then(json).catch(function () {
        return json({ symbol: sym, local: sym, ratio: 1, serie: [], mercado: [], ops: [], actual: null, mercado_actual: null, fuente: 'demo' });
      });
    }

    return Promise.resolve(json({ ok: true, demo: true }));
  }

  var fetchOriginal = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var metodo = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (url.indexOf('/api/') === 0) {
      if (metodo !== 'GET') return Promise.resolve(json({ ok: true, demo: true }));
      return responder(url).catch(function (e) {
        return json({ error: String(e && e.message ? e.message : e) }, 404);
      });
    }
    return fetchOriginal(input, init);
  };

  /* Aviso en pantalla: que nadie confunda la foto con datos en vivo. */
  document.addEventListener('DOMContentLoaded', function () {
    var barra = document.createElement('div');
    barra.title = 'Demo estática: los datos son una foto de la última rueda, no hay backend';
    barra.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:5px 10px;background:#0b1220;color:#9fb3c8;font:11px/1.3 system-ui,sans-serif;text-align:center;border-top:1px solid #1c2636;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    barra.textContent = 'Demo estática · datos de la última rueda';
    document.body.appendChild(barra);
    document.body.style.paddingBottom = '26px';
    /* El link al repo se agrega sólo si el manifest trae una URL publicada. */
    cargar('demo-data/manifest.json').then(function (m) {
      if (!m || !m.repo) return;
      var a = document.createElement('a');
      a.href = m.repo;
      a.textContent = ' · código';
      a.style.cssText = 'color:#59a7ff;text-decoration:none';
      barra.appendChild(a);
    }).catch(function () {});

    /* Sin backend no hay velas intradía: se desactivan esos dos botones. */
    var marcar = function () {
      document.querySelectorAll('#timeframes button').forEach(function (b) {
        if (b.dataset.tf === '1h' || b.dataset.tf === '3h') {
          b.disabled = true;
          b.title = 'La demo estática trae sólo velas diarias';
          b.style.opacity = '0.35';
          b.style.cursor = 'not-allowed';
        }
      });
    };
    var nav = document.getElementById('timeframes');
    if (nav) new MutationObserver(marcar).observe(nav, { childList: true });
    marcar();
  });
})();
