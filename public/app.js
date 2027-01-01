/* Visor propio de charts — Fase 1 (SPY / YPF / GOOGL) */
(() => {
  'use strict';

  // Validación del rango guardado; RANGO_DIAS completo se define más abajo.
  const RANGO_DIAS_PRE = { '3M': 92, '6M': 183, '1A': 365, '2A': 730, '5A': 1825, MAX: 0 };
  const state = {
    symbol: 'SPY',
    nombres: {},        // ticker -> nombre de la empresa (Yahoo, cacheado en el server)
    range: (() => {     // el rango elegido sobrevive a recargar
      try {
        const r = localStorage.getItem('visor.rango');
        if (r && RANGO_DIAS_PRE[r] != null) return r;
      } catch (_) {}
      return '1A';
    })(),
    cargado: null,       // tramo de historia realmente bajado
    tf: (() => {
      try { const t = localStorage.getItem('visor.tf'); if (t) return t; } catch (_) {}
      return '1d';
    })(),               // qué representa cada vela
    order: [],          // ids de overlays creados, en orden
    redo: [],           // dibujos borrados con deshacer, listos para rehacer
    selectedId: null,
    lastSaved: null,
    drawingsReady: false,   // ¿ya se leyeron los dibujos de este ticker?
    drawingsStamp: null,    // updatedAt del servidor que tenemos en pantalla
    saveTimer: null,
    // Imán: 'normal' (libre) | 'weak_magnet' (pega dentro de 8 px) | 'strong_magnet' (pega siempre)
    mostrarOps: (() => {
      try { return localStorage.getItem('visor.ops') !== '0'; } catch (_) { return true; }
    })(),
    ops: [],
    ventana: 250,      // velas que entran en la vista del período elegido
    ultimoCierre: null,
    costo: null,        // {cantidad, costo, invertido, compras, ventas} del ticker actual
    earnings: [],       // fechas ya presentadas (ms) — se marcan en el gráfico
    earningsProxima: null, // próxima fecha (ISO) para avisar antes de que llegue
    comparar: false,    // panel de comparación contra un benchmark
    ref: (() => { try { return localStorage.getItem('visor.ref') || 'SPY'; } catch (_) { return 'SPY'; } })(),
    refBars: [],        // velas del benchmark, alineadas por fecha
    mostrarEarnings: (() => {
      try { return localStorage.getItem('visor.earnings') !== '0'; } catch (_) { return true; }
    })(),
    mostrarCosto: (() => {
      try { return localStorage.getItem('visor.costo') !== '0'; } catch (_) { return true; }
    })(),
    symbols: [],        // universo que manda el servidor (accesos rápidos por defecto)
    listas: [],         // listas de seguimiento propias (data/watchlists.json, compartidas con el monitor)
    listasTimer: null,
    favsAbierta: true,
    carteraAbierta: true,
    universoAbierta: false,
    favs: (() => {      // accesos rápidos elegidos con la estrella
      try {
        const raw = localStorage.getItem('visor.favs');
        if (raw) return JSON.parse(raw);
      } catch (_) {}
      return null;      // null = todavía no eligió: se usan los del servidor
    })(),
    cartera: [],        // [{local, chart, n}] tickers con operaciones
    pickerIdx: -1,      // item resaltado con las flechas

    patrones: (() => {
      try { return localStorage.getItem('visor.patrones') !== '0'; } catch (_) { return true; }
    })(),
    senalesRSI: (() => {
      try { return localStorage.getItem('visor.senales') !== '0'; } catch (_) { return true; }
    })(),
    koncorde: (() => {
      try { return localStorage.getItem('visor.konkorde') === '1'; } catch (_) { return false; }
    })(),
    ccl: (() => {
      try { return localStorage.getItem('visor.ccl') === '1'; } catch (_) { return false; }
    })(),
    cclMap: null,      // fecha → {ccl, mercado}
    cclOps: [],        // operaciones con su CCL pagado
    cclInfo: null,     // resumen: actual, prom20, mercado_actual
    cclLive: null,     // mismo resumen pero con los precios de la rueda en curso
    macd: (() => {
      try { return localStorage.getItem('visor.macd') === '1'; } catch (_) { return false; }
    })(),
    iman: (() => {
      try { return localStorage.getItem('visor.iman') || 'normal'; } catch (_) { return 'normal'; }
    })(),
  };

  let chart = null;
  let tokenZoom = 0;   // corta los reencuadres de zoom pendientes
  // Hook de depuración (playwright y consola): no cambia nada del comportamiento.
  window.__visor = { get chart() { return chart; }, get state() { return state; } };

  // Etiquetas de la barra: 1h, 3h, 1d, 1s (semana), 1m (mes), 1a (año).
  const TF_UI = [
    { label: '5m', api: '5m' },
    { label: '15m', api: '15m' },
    { label: '1h', api: '1h' },
    { label: '3h', api: '3h' },
    { label: '1d', api: '1d' },
    { label: '1s', api: '1w' },
    { label: '1m', api: '1M' },
    { label: '1a', api: '1y' },
  ];
  // Rango que se VE en pantalla (en días de calendario) y rango que se DESCARGA.
  // Se baja más historia que la que se muestra para que la EMA 200 (200 velas) y el
  // TEMA 77 (~229 velas de arranque) lleguen dibujadas hasta el borde derecho.
  const RANGO_DIAS = { '3M': 92, '6M': 183, '1A': 365, '2A': 730, '5A': 1825, MAX: Infinity };
  const RANGO_DESCARGA = { '3M': '1A', '6M': '2A', '1A': '2A', '2A': '5A', '5A': '5A', MAX: 'MAX' };

  const tfApi = (label) => (TF_UI.find((x) => x.label === label) || TF_UI[2]).api;
  const tfLabel = (api) => (TF_UI.find((x) => x.api === api) || TF_UI[2]).label;

  const STYLES = {
    grid: {
      show: true,
      horizontal: { color: '#1a212e', size: 1 },
      vertical: { color: '#1a212e', size: 1 },
    },
    candle: {
      type: 'candle_solid',
      bar: {
        upColor: '#26a69a', downColor: '#ef5350', noChangeColor: '#7b8794',
        upBorderColor: '#26a69a', downBorderColor: '#ef5350', noChangeBorderColor: '#7b8794',
        upWickColor: '#26a69a', downWickColor: '#ef5350', noChangeWickColor: '#7b8794',
      },
      priceMark: {
        last: {
          upColor: '#26a69a', downColor: '#ef5350', noChangeColor: '#7b8794',
          text: { color: '#ffffff', size: 11 },
        },
        high: { text: { color: '#c9d1de', size: 10 } },
        low: { text: { color: '#c9d1de', size: 10 } },
      },
      tooltip: {
        showRule: 'follow_cross',         // fuera del gráfico, sólo cuando el cursor está encima
        showType: 'standard',
        text: { color: 'rgba(201,209,222,0.78)', size: 10 },
      },
    },
    indicator: {
      tooltip: {
        showRule: 'follow_cross',
        text: { color: 'rgba(201,209,222,0.7)', size: 10 },
      },
      lastValueMark: { text: { color: '#0e1117', size: 10 } },
    },
    xAxis: {
      axisLine: { color: '#2a3344' },
      tickLine: { color: '#2a3344' },
      tickText: { color: '#8b96a8', size: 11 },
    },
    yAxis: {
      axisLine: { color: '#2a3344' },
      tickLine: { color: '#2a3344' },
      tickText: { color: '#8b96a8', size: 11 },
    },
    separator: { color: '#2a3344', size: 1 },
    crosshair: {
      horizontalLine: { color: '#5b6b82', style: 'dashed', dashedValue: [3, 3] },
      verticalLine: { color: '#5b6b82', style: 'dashed', dashedValue: [3, 3] },
      text: { backgroundColor: '#2b3648', color: '#e6e9ef', size: 11 },
    },
    overlay: {
      line: { color: '#f0b90b', size: 1.5 },
      rect: { color: 'rgba(74,158,255,0.9)', borderColor: 'rgba(74,158,255,0.9)', borderSize: 1.5, style: 'stroke_fill', backgroundColor: 'rgba(74,158,255,0.10)' },
      text: { color: '#e6e9ef', size: 12, backgroundColor: 'rgba(22,27,36,0.85)', borderColor: '#3a465c', borderSize: 1, borderRadius: 4, paddingLeft: 8, paddingRight: 8, paddingTop: 5, paddingBottom: 5 },
    },
  };

  /* ---------- helpers ---------- */
  const $ = (sel) => document.querySelector(sel);
  const statusEl = $('#status');
  const quoteEl = $('#quote');

  // El estado tiene dos partes que se pisan entre sí: los datos (velas/rango) y los
  // dibujos guardados. Se guardan por separado y se pintan juntas.
  let estadoDatos = '';
  let estadoOps = '';
  let estadoDibujos = '';
  let estadoIman = '';
  function pintarEstado(isError) {
    statusEl.textContent = [estadoDatos, estadoOps, estadoDibujos, estadoIman].filter(Boolean).join(' · ');
    statusEl.classList.toggle('err', !!isError);
  }
  function setStatus(msg, isError) {
    estadoDatos = msg || '';
    pintarEstado(isError);
  }
  function setStatusDibujos(msg) {
    estadoDibujos = msg || '';
    pintarEstado(false);
  }
  function setStatusIman(msg) {
    estadoIman = msg || '';
    pintarEstado(false);
  }

  function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
  }

  function fmt(n, digits) {
    if (n == null || !isFinite(n)) return '—';
    return n.toLocaleString('es-AR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  /* ---------- API ---------- */
  async function apiJson(url, opts) {
    const r = await fetch(url, opts);
    const txt = await r.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch (_) { data = { raw: txt }; }
    if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
    return data;
  }

  const api = {
    bars: (symbol, range, tf) =>
      apiJson(`/api/bars?symbol=${encodeURIComponent(symbol)}&range=${encodeURIComponent(range)}&tf=${encodeURIComponent(tf || '1d')}`),
    operaciones: (symbol) =>
      apiJson(`/api/operaciones?symbol=${encodeURIComponent(symbol)}`),
    costo: (symbol) =>
      apiJson(`/api/costo?symbol=${encodeURIComponent(symbol)}`),
    earnings: (symbol) =>
      apiJson(`/api/earnings?symbol=${encodeURIComponent(symbol)}`),
    ccl: (symbol) =>
      apiJson(`/api/ccl?symbol=${encodeURIComponent(symbol)}`),
    precalc: (symbol) =>
      apiJson(`/api/precalc?symbol=${encodeURIComponent(symbol)}`),
    drawings: (symbol) =>
      apiJson(`/api/drawings?symbol=${encodeURIComponent(symbol)}`),
    saveDrawings: (symbol, overlays, base) =>
      apiJson(`/api/drawings?symbol=${encodeURIComponent(symbol)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ overlays, base: base || undefined }),
      }),
  };

  /* ---------- volumen superpuesto al gráfico de velas ----------
     Criterio de diseño (2026-12-01): como en TradingView, que el volumen no se
     lleve un panel propio. Se dibuja con indicator.draw, que recibe el ctx
     del canvas del panel de velas y permite pintar barras con escala propia
     (de 0 al máximo visible) sin tocar el eje de precios. Si se hiciera con
     figures normales, los millones de volumen entrarían en la escala de
     precios y aplastarían las velas. */
  function registerVolumeOverlay() {
    if (typeof klinecharts === 'undefined' || !klinecharts.registerIndicator) return;
    const ALTO = 0.16;      // fracción del panel que ocupa el volumen
    const SUBE = 'rgba(38,166,154,0.45)';
    const BAJA = 'rgba(239,83,80,0.45)';
    klinecharts.registerIndicator({
      name: 'VOL_FONDO',
      shortName: '',
      zLevel: -1,
      calc: (kLineDataList) => kLineDataList.map(() => ({})),
      draw: ({ ctx, kLineDataList, visibleRange, bounding, xAxis }) => {
        const desde = Math.max(0, visibleRange.from);
        const hasta = Math.min(kLineDataList.length - 1, visibleRange.to);
        let max = 0;
        for (let i = desde; i <= hasta; i++) max = Math.max(max, Number(kLineDataList[i].volume) || 0);
        if (!(max > 0)) return true;
        const base = bounding.top + bounding.height;
        const altoMax = bounding.height * ALTO;
        for (let i = desde; i <= hasta; i++) {
          const d = kLineDataList[i];
          const v = Number(d.volume) || 0;
          if (!(v > 0)) continue;
          const x = xAxis.convertToPixel(i);
          if (!isFinite(x)) continue;
          const x2 = xAxis.convertToPixel(i + 1);
          const ancho = Math.max(1, Math.min(24, (isFinite(x2) ? Math.abs(x2 - x) : 6) * 0.7));
          const alto = Math.max(1, (v / max) * altoMax);
          ctx.fillStyle = Number(d.close) >= Number(d.open) ? SUBE : BAJA;
          ctx.fillRect(Math.round(x - ancho / 2), Math.round(base - alto), Math.round(ancho), Math.round(alto));
        }
        return true;
      },
    });
  }

  /* ---------- detalle de la operación al pasar el mouse ----------
     Las marcas "$" del panel de precios guardan su posición en state.opsMarcas
     (píxeles del contenedor, no del canvas): acá se busca la más cercana al
     puntero y se muestra el globito con cantidad y plata puesta. */
  function engancharDetalleOps() {
    const wrap = document.getElementById('chartwrap');
    if (!wrap || wrap.dataset.opsHover === '1') return;
    wrap.dataset.opsHover = '1';

    const globo = document.createElement('div');
    globo.id = 'opsGlobo';
    globo.className = 'ops-globo';
    globo.hidden = true;
    wrap.appendChild(globo);

    const RANGO = 16;   // px: qué tan cerca hay que estar de la marca
    const num = (v, d = 2) => (v == null || !isFinite(v))
      ? '—'
      : Number(v).toLocaleString('es-AR', { minimumFractionDigits: d, maximumFractionDigits: d });

    function buscar(px, py) {
      const ms = state.opsMarcas || [];
      let mejor = null;
      let dist = RANGO;
      for (const m of ms) {
        const d = Math.hypot(m.x - px, m.y - py);
        if (d <= dist) { dist = d; mejor = m; }
      }
      return mejor;
    }

    function pintarGlobo(m, px, py) {
      const op = m.op;
      const compra = op.tipo === 'compra';
      const fecha = new Date(op.fechaMs || Date.parse(op.fecha + 'T12:00:00-03:00'))
        .toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: '2-digit' });
      const filas = [
        `<b class="${compra ? 'og-compra' : 'og-venta'}">${compra ? 'Compra' : 'Venta'} · ${fecha}</b>`,
        `<span>Cantidad: <b>${num(op.cantidad, 0)}</b>${op.ratio ? ` <i>(ratio ${num(op.ratio, 0)})</i>` : ''}</span>`,
        `<span>Precio: <b>US$ ${num(op.precio_unidad_usd ?? op.precio_usd)}</b> por unidad</span>`,
        op.monto_usd != null
          ? `<span>Total: <b>US$ ${num(op.monto_usd)}</b></span>`
          : '',
      ].filter(Boolean);
      globo.innerHTML = filas.join('<br>');
      globo.hidden = false;

      // ubicación: al lado del puntero, sin salirse del contenedor
      const wr = wrap.getBoundingClientRect();
      const gw = globo.offsetWidth;
      const gh = globo.offsetHeight;
      let x = px + 14;
      let y = py - gh - 10;
      if (x + gw > wr.width - 4) x = Math.max(4, px - gw - 14);
      if (y < 4) y = py + 18;
      globo.style.left = x + 'px';
      globo.style.top = y + 'px';
    }

    function mover(ev) {
      if (!state.mostrarOps || !(state.opsMarcas || []).length) { globo.hidden = true; return; }
      const r = wrap.getBoundingClientRect();
      const px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
      const py = (ev.touches ? ev.touches[0].clientY : ev.clientY) - r.top;
      const m = buscar(px, py);
      if (m) pintarGlobo(m, px, py); else globo.hidden = true;
    }
    function salir() { globo.hidden = true; }

    wrap.addEventListener('mousemove', mover);
    wrap.addEventListener('mouseleave', salir);
    // en el celular, un toque sobre la marca también lo muestra
    wrap.addEventListener('touchstart', (ev) => {
      const r = wrap.getBoundingClientRect();
      const px = ev.touches[0].clientX - r.left;
      const py = ev.touches[0].clientY - r.top;
      const m = buscar(px, py);
      if (m) pintarGlobo(m, px, py);
      else globo.hidden = true;
    }, { passive: true });
  }

  /* ---------- marcas de operación (compra / venta) ----------
     Criterio de diseño (2026-12-01, segunda vuelta): nada de repintar la vela.
     Triángulo verde claro apuntando ARRIBA, debajo de la vela, el día que
     compró; triángulo rojo claro apuntando ABAJO, arriba de la vela, el día
     que vendió. Se dibujan siempre, con cualquier zoom.
     Va como indicador del panel de velas (zLevel 0): la librería no tiene
     "estilo por barra", pero los indicadores se pintan después de las velas. */
  const OPS = {
    compra: '#81c784',   // verde claro
    venta: '#ef9a9a',    // rojo claro
  };

  /** Índice de la barra que contiene la fecha (la barra va de su ts al ts siguiente). */
  function barraDeFecha(lista, fechaMs) {
    let lo = 0, hi = lista.length - 1, res = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const ts = Number(lista[mid].timestamp);
      if (ts <= fechaMs) { res = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return res;
  }

  function pintarMarcasOperadas(ctx, lista, ops, desde, hasta, barSpace, xAxis, yAxis, bounding) {
    // Un "$" en vez de un triángulo: los triángulos ya los usan los patrones de
    // Koncorde cuando el gráfico está comprimido y se confundían entre sí.
    const fuente = Math.max(12, Math.min(18, Math.round(barSpace.bar * 1.1)));
    const aire = 3;

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // Dónde quedó cada marca, en píxeles del contenedor: sirve para el detalle
    // al pasar el mouse (las coordenadas del canvas son locales al panel).
    const marcas = [];
    for (const op of ops) {
      const i = barraDeFecha(lista, op.fechaMs);
      if (i < desde || i > hasta) continue;
      const b = lista[i];
      if (!b) continue;
      const x = xAxis.convertToPixel(i);
      if (!isFinite(x)) continue;
      const compra = op.tipo === 'compra';
      const y = yAxis.convertToPixel(compra ? b.low : b.high);
      if (!isFinite(y)) continue;

      // compra: el $ va debajo del mínimo · venta: arriba del máximo
      const yy = compra ? y + aire + fuente * 0.55 : y - aire - fuente * 0.55;
      ctx.font = `800 ${fuente}px -apple-system, Segoe UI, sans-serif`;
      ctx.fillStyle = compra ? OPS.compra : OPS.venta;
      ctx.strokeStyle = 'rgba(8,12,20,.9)';
      ctx.lineWidth = Math.max(3, fuente / 4);
      ctx.lineJoin = 'round';
      ctx.strokeText('$', x, yy);   // contorno para que se lea sobre la vela
      ctx.fillText('$', x, yy);
      if (bounding) marcas.push({ x: bounding.left + x, y: bounding.top + yy, op });
    }
    ctx.restore();
    state.opsMarcas = marcas;
  }


  /* ---------- patrones de Koncorde (Blai5) ---------- */
  // Definiciones tomadas de los textos del autor:
  //  · Espejo: verde<0 y azul>0 (lo contrario de lo normal) → piso / giro.
  //  · Primavera: azul>0 y verde>0, y la montaña cruza al alza la roja.
  //  · Pánico: azul<0 y verde<0 → ventas aceleradas de todos.
  //  · Abrazo del oso: espejo invertido, verde>0 y azul<0 → distribución arriba.
  //  · Arpón: la roja cruza al alza el azul → la entrada alcista más fuerte.
  const PAT = {
    prim: { txt: 'PRIM', color: '#3fbf7f', dir: +1 },
    esp:  { txt: 'ESPE', color: '#2fb6c4', dir: +1 },
    harp: { txt: 'ARP',  color: '#9a86e0', dir: +1 },
    pan:  { txt: 'PAN',  color: '#e05a5a', dir: -1 },
    oso:  { txt: 'OSO',  color: '#e0954a', dir: -1 },
  };

  /** Devuelve [{i, tipo}] para toda la serie del Konkorde. */
  function detectarPatrones(res) {
    if (!res || res.length < 3) return [];
    const v = (k, i) => (res[i] && res[i][k] != null ? res[i][k] : null);
    const cruzaAlAlza = (a, b, i) => {
      const a0 = v(a, i - 1), b0 = v(b, i - 1), a1 = v(a, i), b1 = v(b, i);
      return a0 != null && b0 != null && a1 != null && b1 != null && a0 <= b0 && a1 > b1;
    };
    const salida = [];
    const ultimoDe = {};
    let ultimoGlobal = null;
    for (let i = 1; i < res.length; i++) {
      const mar = v('montana', i), deb = v('debil', i), fue = v('fuerte', i), sen = v('senal', i);
      if (mar == null || deb == null || fue == null) continue;
      const mar0 = v('montana', i - 1), deb0 = v('debil', i - 1), fue0 = v('fuerte', i - 1);
      const tipos = [];
      // arpón: la roja (media) cruza al alza el azul (manos fuertes)
      if (cruzaAlAlza('senal', 'fuerte', i)) tipos.push('harp');
      // primavera: montaña cruza al alza la roja con ambas manos comprando
      if (cruzaAlAlza('montana', 'senal', i) && fue > 0 && deb > 0) tipos.push('prim');
      // espejo: manos débiles vendiendo bajo cero mientras las fuertes compran
      if (deb < -2 && fue > 2 && !(deb0 != null && deb0 < -2 && fue0 != null && fue0 > 2)) tipos.push('esp');
      // abrazo del oso: el espejo al revés, fuertes distribuyendo mientras las débiles compran
      if (deb > 2 && fue < -2 && !(deb0 != null && deb0 > 2 && fue0 != null && fue0 < -2)) tipos.push('oso');
      // pánico: las dos manos vendiendo a la vez
      if (deb < -2 && fue < -2 && !(deb0 != null && deb0 < -2 && fue0 != null && fue0 < -2)) tipos.push('pan');
      // prioridad: el arpón manda, después primavera, espejo/oso y al final pánico.
      // el Pine no separa matices: acá sí, para no llenar el gráfico de carteles.
      const orden = { harp: 0, prim: 1, esp: 2, oso: 3, pan: 4 };
      tipos.sort((a, b) => orden[a] - orden[b]);
      for (const t of tipos) {
        if (ultimoDe[t] != null && i - ultimoDe[t] < 10) continue;      // mismo patrón, lejos
        if (ultimoGlobal != null && i - ultimoGlobal < 4) continue;      // aire entre carteles distintos
        ultimoDe[t] = i; ultimoGlobal = i;
        salida.push({ i, tipo: t });
      }
    }
    return salida;
  }

  /** Escribe "último: ESPE · 12-nov" al final de la leyenda, sin repintar de más. */
  function anotarUltimoPatron(patrones, lista) {
    const el = document.getElementById('patronUltimo');
    if (!el || !patrones || !patrones.length) return;
    const ult = patrones[patrones.length - 1];
    const def = PAT[ult.tipo];
    const b = lista[ult.i];
    const f = b ? new Date(b.timestamp || b.date) : null;
    const fecha = f && !isNaN(f) ? f.toLocaleDateString('es-AR', { day: '2-digit', month: 'short' }) : '';
    const txt = 'Último: ' + def.txt + ' · ' + fecha;
    if (el.textContent !== txt) el.textContent = txt;
  }

  function pintarPatrones(ctx, lista, patrones, desde, hasta, barSpace, xAxis, yAxis) {
    if (!(barSpace.bar > 1.6)) return;   // tan comprimido que no se distingue nada
    const fuente = Math.max(8, Math.min(11, Math.round(barSpace.bar * 0.5)));
    const altoCaja = fuente + 4;
    const usados = {};
    for (const pt of patrones) {
      if (pt.i < desde || pt.i > hasta) continue;
      const b = lista[pt.i];
      if (!b) continue;
      const x = xAxis.convertToPixel(pt.i);
      if (!isFinite(x)) continue;
      const def = PAT[pt.tipo];
      const y = yAxis.convertToPixel(def.dir > 0 ? b.low : b.high);
      if (!isFinite(y)) continue;
      // si hay dos carteles en la misma barra, se apilan hacia afuera
      const n = usados[pt.i] = (usados[pt.i] || 0);
      const aire = 6 + n * (altoCaja + 2);
      const base = def.dir > 0 ? y + aire : y - aire - altoCaja;
      const compacto = barSpace.bar < 14;      // muchas velas: triángulo, no cartel
      if (compacto) {
        const m = Math.max(4, Math.min(7, Math.round(barSpace.bar * 0.42)));
        const d = def.dir > 0 ? 1 : -1;
        const punta = y + (def.dir > 0 ? 5 : -5);
        ctx.save();
        ctx.fillStyle = def.color;
        ctx.strokeStyle = 'rgba(8,12,20,.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, punta);
        ctx.lineTo(x - m, punta + d * (m + 2));
        ctx.lineTo(x + m, punta + d * (m + 2));
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        continue;
      }
      ctx.save();
      ctx.font = `600 ${fuente}px -apple-system, Segoe UI, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const ancho = ctx.measureText(def.txt).width + 6;
      const x0 = x - ancho / 2;
      ctx.fillStyle = def.color;
      ctx.globalAlpha = 0.92;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x0, base, ancho, altoCaja, 3); else ctx.rect(x0, base, ancho, altoCaja);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#0b1118';
      ctx.fillText(def.txt, x, base + altoCaja / 2 + 0.5);
      ctx.restore();
    }
  }

  /** Línea punteada con el costo promedio de la posición, sobre el panel de velas. */
  function pintarLineaCosto(ctx, bounding, yAxis) {
    const c = state.costo;
    if (!c || !(c.costo > 0)) return;
    const yReal = yAxis.convertToPixel(c.costo);   // la librería espera el número, no un objeto
    if (!isFinite(yReal)) return;
    // Si el costo quedó fuera de la escala visible (zoom adentro), la línea se
    // pega al borde con una flecha: una línea invisible parece un dato perdido.
    const arriba = yReal < bounding.top;
    const abajo = yReal > bounding.top + bounding.height;
    const y = arriba ? bounding.top + 9 : abajo ? bounding.top + bounding.height - 9 : yReal;

    const x1 = bounding.left;
    const x2 = bounding.left + bounding.width;
    ctx.save();
    ctx.strokeStyle = '#e0a64a';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(x1, Math.round(y) + .5);
    ctx.lineTo(x2, Math.round(y) + .5);
    ctx.stroke();
    ctx.setLineDash([]);

    // etiqueta a la izquierda con el PPC
    const txt = `PPC ${fmt(c.costo, 2)}${arriba ? ' ↑' : abajo ? ' ↓' : ''}`;
    ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
    const w = ctx.measureText(txt).width + 12;
    const h = 16;
    const bx = x1 + 6;
    const by = y - h - 3 < bounding.top ? y + 3 : y - h - 3;
    ctx.fillStyle = 'rgba(224,166,74,.16)';
    ctx.strokeStyle = 'rgba(224,166,74,.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(bx, by, w, h, 4) : ctx.rect(bx, by, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f0c079';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, bx + 6, by + h / 2 + .5);
    ctx.restore();
  }

  /** Líneas verticales en las fechas de resultados: para ver qué movió el precio. */
  function pintarEarnings(ctx, bounding, lista, desde, hasta, barSpace, xAxis) {
    if (!state.earnings.length) return;
    // Con muchas velas en pantalla las marcas se pisan: en vez de esconderlas
    // todas (que parecía que los earnings se habían desprogramado), se dibujan
    // las que entran con al menos 24 px de aire; la línea punteada sólo cuando
    // la vela tiene ancho suficiente para no quedar pegada a la anterior.
    const ancho = typeof barSpace === 'number' ? barSpace : (barSpace && barSpace.bar) || 0;
    if (!ancho) return;
    const aire = 24;
    let ultimaX = -Infinity;
    // en el celular el bloque de datos tapa la parte de arriba: el cuadro va abajo
    const esMovil = window.matchMedia('(max-width: 720px)').matches;
    ctx.save();
    for (const ms of state.earnings) {
      const i = barraDeFecha(lista, ms);
      if (i < desde || i > hasta) continue;
      const x = xAxis.convertToPixel(i);
      if (!isFinite(x)) continue;

      if (x - ultimaX < aire) continue;   // demasiado cerca de la anterior
      ultimaX = x;

      const lado = 15;
      const by = esMovil ? bounding.top + bounding.height - lado - 3 : bounding.top + 2;
      // línea vertical punteada en el día del reporte
      if (ancho >= 2) {
        ctx.strokeStyle = 'rgba(138,180,255,.45)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        if (esMovil) {
          ctx.moveTo(Math.round(x) + .5, bounding.top);
          ctx.lineTo(Math.round(x) + .5, by - 2);
        } else {
          ctx.moveTo(Math.round(x) + .5, by + lado + 1);
          ctx.lineTo(Math.round(x) + .5, bounding.top + bounding.height);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // cuadrado con la E
      const cx = Math.min(Math.max(x, bounding.left + lado / 2 + 1), bounding.left + bounding.width - lado / 2 - 1);
      const bx = Math.round(cx - lado / 2);
      ctx.fillStyle = 'rgba(16,26,44,.92)';
      ctx.strokeStyle = 'rgba(138,180,255,.9)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx + .5, by + .5, lado - 1, lado - 1, 3);
      else ctx.rect(bx + .5, by + .5, lado - 1, lado - 1);
      ctx.fill();
      ctx.stroke();
      ctx.font = '700 10px ui-sans-serif, system-ui, sans-serif';
      ctx.fillStyle = '#a9c8ff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('E', bx + lado / 2, by + lado / 2 + .5);
      ctx.textAlign = 'left';
    }
    ctx.restore();
  }

  /** Benchmark superpuesto: se reescala a los precios del papel para que su
      forma se compare de un vistazo, sin pelear con dos escalas distintas. */
  function pintarCompara(ctx, bounding, lista, desde, hasta, xAxis, yAxis) {
    if (!state.comparar || !state.refBars.length) return;
    const mapa = new Map(state.refBars.map((b) => [Number(b.timestamp), Number(b.close)]));
    const cerca = (ts) => {
      if (mapa.has(ts)) return mapa.get(ts);
      for (let d = 1; d <= 4; d++) {
        if (mapa.has(ts - d * 86400000)) return mapa.get(ts - d * 86400000);
        if (mapa.has(ts + d * 86400000)) return mapa.get(ts + d * 86400000);
      }
      return null;
    };

    const refs = [], precios = [];
    for (let i = desde; i <= hasta; i++) {
      refs.push(cerca(Number(lista[i].timestamp)));
      precios.push(Number(lista[i].close));
    }
    const iRef = refs.findIndex((v) => v > 0);
    const iPrecio = precios.findIndex((v) => v > 0);
    if (iRef < 0 || iPrecio < 0) return;

    // el benchmark arranca pegado al precio de la primera vela visible
    const escala = precios[iPrecio] / refs[iRef];
    const n = refs.length;
    const x = (k) => xAxis.convertToPixel(desde + k);

    ctx.save();
    ctx.strokeStyle = 'rgba(196,204,220,.75)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    let abierto = false;
    for (let k = 0; k < n; k++) {
      const v = refs[k] > 0 ? refs[k] * escala : null;
      if (v == null) { abierto = false; continue; }
      const px = x(k), py = yAxis.convertToPixel(v);
      if (!isFinite(px) || !isFinite(py)) { abierto = false; continue; }
      if (!abierto) { ctx.moveTo(px, py); abierto = true; } else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    const pct = (arr) => {
      const pri = arr[iRef] > 0 ? arr[iRef] : null;
      let ult = null;
      for (let k = n - 1; k >= 0; k--) if (arr[k] > 0) { ult = arr[k]; break; }
      return pri && ult ? ((ult / pri) - 1) * 100 : null;
    };
    const pm = pct(precios), po = pct(refs);
    const txt = `${state.ref} ${po == null ? '' : `${po >= 0 ? '+' : ''}${po.toFixed(1)}%`}` +
      (pm != null && po != null ? `  ·  ${state.symbol} ${pm >= 0 ? '+' : ''}${pm.toFixed(1)}%  (${(pm - po) >= 0 ? '+' : ''}${(pm - po).toFixed(1)} pp)` : '');
    ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
    const ancho = ctx.measureText(txt).width + 14;
    const bx = Math.max(bounding.left + 6, bounding.left + bounding.width - ancho - 10);
    const by = bounding.top + 4;
    ctx.fillStyle = 'rgba(12,21,36,.85)';
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(bx, by, ancho, 15, 4) : ctx.rect(bx, by, ancho, 15);
    ctx.fill();
    ctx.fillStyle = 'rgba(196,204,220,.95)';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, bx + 7, by + 8);
    ctx.restore();
  }

  function registrarOps() {
    if (typeof klinecharts === 'undefined' || !klinecharts.registerIndicator) return;
    klinecharts.registerIndicator({
      name: 'MARCAS_OPS',
      shortName: '',
      calc: (kLineDataList) => kLineDataList.map(() => ({})),
      draw: ({ ctx, kLineDataList, visibleRange, barSpace, xAxis, yAxis, bounding }) => {
        if (state.comparar) pintarCompara(ctx, bounding, kLineDataList, Math.max(0, visibleRange.from), Math.min(kLineDataList.length - 1, visibleRange.to), xAxis, yAxis);
        if (state.mostrarEarnings) pintarEarnings(ctx, bounding, kLineDataList, visibleRange.from, visibleRange.to, barSpace, xAxis);
        pintarInicioHistoria(ctx, kLineDataList, bounding, xAxis);
        if (state.mostrarCosto && state.costo) pintarLineaCosto(ctx, bounding, yAxis);
        if (state.patrones) {
          try {
            const kon = chart.getIndicatorByPaneId('konkorde_pane', 'KONKORDE');
            if (kon && kon.result && kon.result.length) {
              if (!pintarPatrones._cache || pintarPatrones._src !== kon.result) {
                pintarPatrones._src = kon.result;
                pintarPatrones._cache = detectarPatrones(kon.result);
              }
              anotarUltimoPatron(pintarPatrones._cache, kLineDataList);
              pintarPatrones(ctx, kLineDataList, pintarPatrones._cache,
                Math.max(0, visibleRange.from), Math.min(kLineDataList.length - 1, visibleRange.to),
                barSpace, xAxis, yAxis);
            }
          } catch (_) {}
        }
        if (!state.mostrarOps || !state.ops.length) return false;
        const desde = Math.max(0, visibleRange.from);
        const hasta = Math.min(kLineDataList.length - 1, visibleRange.to);
        pintarMarcasOperadas(ctx, kLineDataList, state.ops, desde, hasta, barSpace, xAxis, yAxis, bounding);
        return false;   // false: que la librería siga con lo suyo
      },
    });
  }

  /* ---------- overlay custom: caja / zona ---------- */
  function registerBoxOverlay() {
    if (typeof klinecharts === 'undefined' || !klinecharts.registerOverlay) return;
    klinecharts.registerOverlay({
      name: 'box',
      totalStep: 3,
      needDefaultPointFigure: true,
      needDefaultXAxisFigure: true,
      needDefaultYAxisFigure: true,
      createPointFigures: ({ coordinates, overlay }) => {
        if (!coordinates || coordinates.length < 2) return [];
        const [p1, p2] = coordinates;
        // El color/grosor/estilo que elige el usuario llega por overlay.styles.rect
        const st = (overlay && overlay.styles && overlay.styles.rect) || {};
        const borde = st.borderColor || st.color || '#4a9eff';
        return [
          {
            type: 'rect',
            attrs: {
              x: Math.min(p1.x, p2.x),
              y: Math.min(p1.y, p2.y),
              width: Math.abs(p2.x - p1.x),
              height: Math.abs(p2.y - p1.y),
            },
            styles: {
              style: 'stroke_fill',
              color: st.fill || hexAlpha(borde, 0.12),
              borderColor: borde,
              borderSize: st.borderSize || 1.5,
              borderStyle: st.borderStyle || 'solid',
            },
          },
        ];
      },
    });
  }

  // Color hex → rgba con alfa (para el relleno de las cajas).
  function hexAlpha(hex, a) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return `rgba(74,158,255,${a})`;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  // Qué figura usa cada overlay: define la clave de estilo a tocar.
  const STYLE_KEY = {
    box: 'rect',
    fibonacciLine: 'line',
  };
  const styleKeyFor = (name) => STYLE_KEY[name] || 'line';

  const LINE_STYLE_MAP = {
    solid: { style: 'solid', dashedValue: [0, 0] },
    dashed: { style: 'dashed', dashedValue: [6, 4] },
    dotted: { style: 'dashed', dashedValue: [2, 3] },
  };

  /* ---------- overlays ---------- */
  /* En pantalla táctil era muy fácil mover un dibujo sin querer: apoyabas el
     dedo para desplazar el gráfico y, si caía sobre una línea, la arrastrabas.
     Regla nueva: los dibujos están BLOQUEADOS y solo se puede mover el que
     está seleccionado. Un toque selecciona; recién ahí se puede arrastrar. */
  function soloEsteEditable(id) {
    state.editable = id || null;
  }

  function overlayHandlers() {
    return {
      onDrawStart: () => { state.dibujando = true; },
      onDrawEnd: (e) => {
        state.dibujando = false;
        const ov = e && e.overlay;
        if (ov && ov.id) registrar('crear', { id: ov.id });
        soloEsteEditable(null);   // recién dibujado y ya protegido
        queueSave();
      },
      // Arrastrar un dibujo o uno de sus puntos: se guarda cómo estaba antes y
      // cómo quedó después, para poder deshacer ESE cambio y no el dibujo entero.
      // Devolver true acá cancela el arrastre. Es lo que impide mover un
      // dibujo sin querer cuando apoyás el dedo para desplazar el gráfico:
      // primero hay que seleccionarlo.
      onPressedMoving: (e) => {
        const ov = e && e.overlay;
        const bloquear = !!(ov && ov.id && state.selectedId !== ov.id);
        if (bloquear) return true;
        return undefined;   // undefined = "no opino", sigue el movimiento normal
      },
      onPressedMoveStart: (e) => {
        const id = (e && e.overlay && e.overlay.id) || state.selectedId;
        if (!id) return;
        const antes = specDeOverlay(id);
        if (antes) state.movPendiente = { id, antes };
      },
      onPressedMoveEnd: (e) => {
        const id = (e && e.overlay && e.overlay.id) || (state.movPendiente && state.movPendiente.id);
        const pend = state.movPendiente;
        state.movPendiente = null;
        if (!id || !pend || pend.id !== id) { queueSave(); return; }
        const despues = specDeOverlay(id);
        if (despues && JSON.stringify(despues) !== JSON.stringify(pend.antes)) {
          registrar('mover', { id, antes: pend.antes, despues });
        }
        queueSave();
      },
      onRemoved: (e) => {
        const id = e && e.overlay && e.overlay.id;
        if (id) {
          // el borrado lo registra quien lo pide (ver borrarDibujo); acá solo
          // se anota si viene del usuario apretando Supr/la papelera
          if (!state.historialAplicando) {
            const spec = state.specBorrado || (state.specs && state.specs[id]) || null;
            registrar('borrar', { id, spec });
            state.specBorrado = null;
          }
          if (state.specs) delete state.specs[id];
          state.order = state.order.filter((x) => x !== id);
          if (state.selectedId === id) state.selectedId = null;
        }
        queueSave();
      },
      onSelected: (e) => {
        const id = e && e.overlay && e.overlay.id;
        if (id) {
          state.selectedId = id;
          soloEsteEditable(id);      // este sí se puede mover, el resto no
          openEditor(id);
        }
      },
      onDeselected: (e) => {
        const id = e && e.overlay && e.overlay.id;
        if (id && state.selectedId === id) {
          state.selectedId = null;
          closeEditor();
        }
      },
    };
  }

  // Si un dibujo quedó "a medio terminar" pero ya tiene todos sus puntos
  // (típico en el celular, donde el tap no siempre cierra la figura),
  // lo reconstruimos como terminado para no perderlo.
  let salvaging = false;
  function salvagePending() {
    if (!chart || salvaging) return;
    const pending = [];
    for (const id of state.order.slice()) {
      let ov = null;
      try { ov = chart.getOverlayById(id); } catch (_) { ov = null; }
      if (!ov) { state.order = state.order.filter((x) => x !== id); continue; }
      if (ov.currentStep === -1) continue;
      const needed = ov.totalStep > 1 ? ov.totalStep - 1 : 1;
      if (!Array.isArray(ov.points) || ov.points.length < needed) continue;
      const pts = [];
      for (const pt of ov.points) {
        if (!pt || pt.timestamp == null || pt.value == null) { pts.length = 0; break; }
        pts.push({ timestamp: pt.timestamp, value: pt.value });
      }
      if (pts.length >= needed) {
        pending.push({ id, name: ov.name, points: pts, styles: ov.styles, lock: ov.lock, visible: ov.visible, zLevel: ov.zLevel, mode: ov.mode });
      }
    }
    if (!pending.length) return;
    salvaging = true;
    try {
      for (const p of pending) {
        try { chart.removeOverlay(p.id); } catch (_) {}
        state.order = state.order.filter((x) => x !== p.id);
        createDrawing(p.name, {
          points: p.points,
          styles: p.styles || undefined,
          lock: p.lock,
          visible: p.visible !== false,
          zLevel: p.zLevel,
          mode: p.mode,
        });
      }
    } finally {
      salvaging = false;
    }
  }

  /* Imán: KLineChart lo trae nativo (overlay.mode). weak_magnet pega al OHLC
     de la vela cuando el cursor está a 8 px o menos; strong_magnet pega siempre
     al valor más cercano de apertura/máximo/mínimo/cierre. */
  function aplicarIman(avisar) {
    if (!chart) return;
    const modo = state.iman;
    let n = 0;
    for (const id of state.order.slice()) {
      let ov = null;
      try { ov = chart.getOverlayById(id); } catch (_) { ov = null; }
      if (!ov) continue;
      try { chart.overrideOverlay({ id, mode: modo, modeSensitivity: sensIman(modo) }); n++; } catch (_) {}
    }
    pintarImanChip();
    const btn = document.getElementById('iman');
    if (btn) {
      const etiqueta = modo === 'strong_magnet' ? 'Imán fuerte' : modo === 'weak_magnet' ? 'Imán suave' : 'Imán';
      const lbl = btn.querySelector('.lbl');
      if (lbl) lbl.textContent = etiqueta;
      btn.classList.toggle('on', modo !== 'normal');
      btn.classList.toggle('fuerte', modo === 'strong_magnet');
      btn.title = modo === 'normal'
        ? 'Imán: pega los dibujos a la apertura, máximo, mínimo o cierre de la vela. Click = suave → fuerte → apagado.'
        : (modo === 'strong_magnet'
          ? 'Imán fuerte: siempre pega al precio más cercano de la vela. Click = apagarlo.'
          : 'Imán suave: pega al precio cuando pasás cerca de la vela. Click = pasarlo a fuerte.');
    }
    setStatusIman(modo === 'normal' ? '' : 'imán ' + (modo === 'strong_magnet' ? 'fuerte' : 'suave') + (n ? ' (' + n + ' dibujos)' : ''));
    if (avisar) toast((TEXTO_IMAN[modo] || TEXTO_IMAN.normal).largo);
    return n;
  }

  const TEXTO_IMAN = {
    normal: { corto: 'off', largo: 'Imán apagado: los dibujos quedan donde los soltás.' },
    weak_magnet: { corto: 'suave', largo: 'Imán suave: pega al OHLC cuando pasás cerca de la vela.' },
    strong_magnet: { corto: 'fuerte', largo: 'Imán fuerte: pega siempre al OHLC más cercano.' },
  };

  function pintarImanChip() {
    const el = document.getElementById('imanChip');
    if (!el) return;
    const t = TEXTO_IMAN[state.iman] || TEXTO_IMAN.normal;
    el.dataset.modo = state.iman === 'strong_magnet' ? '2' : state.iman === 'weak_magnet' ? '1' : '0';
    const lbl = el.querySelector('.chip-lbl');
    if (lbl) lbl.textContent = t.corto;
    el.title = t.largo + ' Click para cambiar de modo.';
  }

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    el.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => { el.hidden = true; el.style.opacity = '1'; }, 260);
    }, 1900);
  }

  function cycleIman() {
    // click: apagado → suave → fuerte → apagado (antes el fuerte quedaba
    // escondido en el click derecho y daba la impresión de que no existía)
    state.iman = state.iman === 'normal' ? 'weak_magnet'
      : state.iman === 'weak_magnet' ? 'strong_magnet'
      : 'normal';
    guardarIman();
  }
  function guardarIman() {
    try { localStorage.setItem('visor.iman', state.iman); } catch (_) {}
  }
  function alternarImanFuerte(ev) {
    if (ev) ev.preventDefault();   // click derecho: vuelve a apagado
    state.iman = 'normal';
    guardarIman();
    aplicarIman(true);
  }

  let rehaciendo = false;   // true mientras rehacer() recrea un dibujo

  // Píxeles de tolerancia del imán suave: la librería usa 8 por defecto, que es
  // casi imperceptible; con 18 se siente sin llegar a arrastrar siempre.
  function sensIman(modo) { return modo === 'weak_magnet' ? 18 : 8; }

  /* Último estado conocido de cada dibujo, por id. El borrado avisa DESPUÉS de
     borrar, así que sin esto no hay forma de saber cómo era el dibujo y no se
     podría deshacer. Se refresca en cada guardado (todas las acciones pasan
     por queueSave). */
  function cachearSpecs() {
    state.specs = state.specs || {};
    for (const id of state.order) {
      const sp = specDeOverlay(id);
      if (sp) state.specs[id] = sp;
    }
  }

  function createDrawing(name, preset) {
    if (!chart) return null;
    // un dibujo nuevo corta el rehacer; recrear desde el historial no
    if (!rehaciendo && !state.historialAplicando) HIST.deshechos.length = 0;
    salvagePending();
    const opts = Object.assign({ name, lock: false, visible: true }, overlayHandlers(), preset || {});
    // El imán es global y se cambia en caliente: NO se hereda del preset. Un
    // dibujo guardado con 'strong_magnet' quedaba inmóvil al arrastrarlo,
    // porque el imán fuerte congelaba el punto en la vela más cercana.
    opts.mode = state.iman || 'normal';
    if (!opts.modeSensitivity) opts.modeSensitivity = sensIman(opts.mode);
    const id = chart.createOverlay(opts);
    if (typeof id === 'string') state.order.push(id);
    return id;
  }

  function serializeOverlays() {
    const out = [];
    for (const id of state.order) {
      let ov = null;
      try { ov = chart.getOverlayById(id); } catch (_) { ov = null; }
      if (!ov || !Array.isArray(ov.points) || ov.points.length === 0) continue;
      // descartar dibujos a medio hacer
      const needed = ov.totalStep && ov.totalStep > 1 ? ov.totalStep - 1 : 1;
      if (ov.points.length < needed) continue;
      const pts = [];
      let ok = true;
      for (const p of ov.points) {
        if (!p || p.timestamp == null || p.value == null || !isFinite(p.value)) { ok = false; break; }
        pts.push({ timestamp: p.timestamp, value: p.value });
      }
      if (!ok) continue;
      out.push({
        name: ov.name,
        points: pts,
        styles: ov.styles || null,
        lock: false,   // el bloqueo es de la pantalla, no del dibujo guardado
        visible: ov.visible !== false,
        zLevel: ov.zLevel,
      });
    }
    return out;
  }

  /* ---------- editor del dibujo seleccionado ---------- */
  const editorEl = $('#editor');
  const editorTitle = $('#editor-title');
  let editorId = null;

  function currentStyleOf(id) {
    let ov = null;
    try { ov = chart.getOverlayById(id); } catch (_) { return {}; }
    if (!ov) return {};
    const key = styleKeyFor(ov.name);
    const base = STYLE_KEY[ov.name] === 'rect'
      ? { color: '#4a9eff', borderColor: '#4a9eff', borderSize: 1.5, borderStyle: 'solid' }
      : { color: '#f0b90b', size: 1.5, style: 'solid', dashedValue: [0, 0] };
    return Object.assign(base, (ov.styles && ov.styles[key]) || {});
  }

  function paintEditor(st) {
    const esRect = editorEl.dataset.kind === 'rect';
    const color = esRect ? (st.borderColor || st.color) : st.color;
    document.querySelectorAll('#editor-colors button').forEach((b) => {
      b.classList.toggle('on', (b.dataset.color || '').toLowerCase() === String(color || '').toLowerCase());
    });
    const estilo = st.borderStyle || st.style || 'solid';
    const esDotted = estilo === 'dashed' && Array.isArray(st.dashedValue) && st.dashedValue[0] <= 3;
    const nombreEstilo = esDotted ? 'dotted' : (estilo === 'dashed' ? 'dashed' : 'solid');
    document.querySelectorAll('#editor-styles button').forEach((b) => {
      b.classList.toggle('on', b.dataset.style === nombreEstilo);
    });
    const grosor = Math.round(esRect ? (st.borderSize || 1.5) : (st.size || 1.5));
    document.querySelectorAll('#editor-widths button').forEach((b) => {
      b.classList.toggle('on', Number(b.dataset.width) === grosor);
    });
  }

  function openEditor(id) {
    let ov = null;
    try { ov = chart.getOverlayById(id); } catch (_) { ov = null; }
    if (!ov) return;
    editorId = id;
    editorEl.dataset.kind = styleKeyFor(ov.name) === 'rect' ? 'rect' : 'line';
    editorTitle.textContent = ov.name === 'box' ? 'Caja' : 'Dibujo';
    paintEditor(currentStyleOf(id));
    editorEl.hidden = false;
  }

  function closeEditor() {
    editorEl.hidden = true;
    editorId = null;
  }

  function applyEditor(patch) {
    if (!editorId) return;
    // el cambio de color/grosor también es una modificación que se deshace
    const antesColor = specDeOverlay(editorId);
    const key = editorEl.dataset.kind === 'rect' ? 'rect' : 'line';
    const actual = currentStyleOf(editorId);
    const nuevo = Object.assign({}, actual, patch);
    if (key === 'rect') {
      nuevo.borderColor = nuevo.color || nuevo.borderColor;
      nuevo.color = undefined;
      nuevo.fill = hexAlpha(nuevo.borderColor, 0.12);
    }
    try {
      chart.overrideOverlay({ id: editorId, styles: { [key]: nuevo } });
    } catch (e) {
      setStatus('no se pudo cambiar el estilo: ' + e.message, true);
      return;
    }
    paintEditor(nuevo);
    const despues = specDeOverlay(editorId);
    if (antesColor && despues && JSON.stringify(despues) !== JSON.stringify(antesColor)) {
      registrar('mover', { id: editorId, antes: antesColor, despues });
    }
    queueSave();
  }

  function queueSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveNow, 400);
  }

  async function saveNow() {
    if (!chart) return;
    // ⚠️ si todavía no se leyeron los dibujos de este ticker, guardar vacío los
    // borraba en el servidor (era el bug de los 3 dibujos de BTC que se
    // perdieron: el guardado salía antes de que terminara la lectura).
    if (!state.drawingsReady) return;
    salvagePending();
    cachearSpecs();
    const overlays = serializeOverlays();
    const json = JSON.stringify(overlays);
    if (json === state.lastSaved) return;
    setStatus('guardando…');
    try {
      const r = await api.saveDrawings(state.symbol, overlays, state.drawingsStamp);
      if (r && r.updatedAt) state.drawingsStamp = r.updatedAt;
      state.lastSaved = json;
      const d = new Date();
      setStatusDibujos(`guardado ✓ ${d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })} · ${plural(overlays.length, 'dibujo', 'dibujos')}`);
    } catch (e) {
      // 409: otro dispositivo (tablet/celular) guardó después. En vez de pisarlo
      // con lo que tenemos acá, se recargan los suyos.
      if (/otro dispositivo/.test(e.message)) {
        setStatusDibujos('otro dispositivo cambió los dibujos · recargando');
        try { clearOverlays(); await loadDrawings(); } catch (_) {}
        return;
      }
      setStatus('error al guardar: ' + e.message, true);
    }
  }

  function clearOverlays() {
    for (const id of state.order.slice()) {
      try { chart.removeOverlay(id); } catch (_) {}
    }
    state.order = [];
    state.selectedId = null;
  }

  async function loadDrawings() {
    state.drawingsReady = false;
    const data = await api.drawings(state.symbol);
    const list = (data && data.overlays) || [];
    // lo que se recrea al abrir el ticker no es una acción del usuario: no va
    // al historial (si no, deshacer borraría dibujos que recién aparecen)
    state.historialAplicando = true;
    try {
      for (const ov of list) {
        if (!ov || !ov.name || !Array.isArray(ov.points) || ov.points.length === 0) continue;
        createDrawing(ov.name, {
          points: ov.points,
          styles: ov.styles || undefined,
          lock: false,   // el arrastre lo controla onPressedMoving, no lock
          visible: ov.visible !== false,
          zLevel: ov.zLevel,
        });
      }
    } finally {
      state.historialAplicando = false;
    }
    HIST.hechos.length = 0;
    HIST.deshechos.length = 0;
    actualizarHistorial();
    state.drawingsStamp = (data && data.updatedAt) || null;
    state.lastSaved = JSON.stringify(serializeOverlays());
    state.drawingsReady = true;
    setStatusDibujos(list.length ? `${plural(list.length, 'dibujo', 'dibujos')} guardados` : '');
    if (state.iman !== 'normal') aplicarIman();
  }

  /* ---------- eventos del editor ---------- */
  function wireEditor() {
    const el = $('#editor');
    if (!el) return;
    $('#editor-close').addEventListener('click', () => {
      // deseleccionar visualmente y cerrar
      if (editorId) { try { chart.overrideOverlay({ id: editorId, lock: false }); } catch (_) {} }
      state.selectedId = null;
      closeEditor();
    });
    $('#editor-colors').addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-color]');
      if (b) applyEditor({ color: b.dataset.color });
    });
    $('#editor-styles').addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-style]');
      if (!b) return;
      const map = LINE_STYLE_MAP[b.dataset.style] || LINE_STYLE_MAP.solid;
      if (el.dataset.kind === 'rect') applyEditor({ borderStyle: map.style, dashedValue: map.dashedValue });
      else applyEditor({ style: map.style, dashedValue: map.dashedValue });
    });
    $('#editor-widths').addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-width]');
      if (!b) return;
      const w = Number(b.dataset.width);
      if (el.dataset.kind === 'rect') applyEditor({ borderSize: w });
      else applyEditor({ size: w });
    });
    $('#editor-del').addEventListener('click', () => {
      if (!editorId) return;
      const id = editorId;
      closeEditor();
      try { chart.removeOverlay(id); } catch (_) {}
      state.order = state.order.filter((x) => x !== id);
      state.selectedId = null;
      queueSave();
    });
    // Escape cierra el panel
    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !el.hidden) { closeEditor(); state.selectedId = null; }
    });
  }

  /* ---------- datos ---------- */
  /** Encaja el ancho para que todas las velas entren en pantalla (como "ajustar" en TradingView). */
  // ── vista: zoom/pan libres, por ticker ─────────────────────────────────
  // KLineChart ya trae arrastre y rueda/pellizco; acá se agregan los botones,
  // el doble clic para volver y el recuerdo de cómo dejaste cada ticker.
  const VISTA_TTL = 30 * 24 * 3600 * 1000;
  const claveVista = () => `visor.vista.${state.symbol}.${state.range}.${state.tf}`;

  function guardarVista() {
    if (!chart) return;
    try {
      const v = chart.getVisibleRange();
      const bar = Number(chart.getBarSpace());
      if (!v || !(bar > 0)) return;
      const lista = chart.getDataList ? chart.getDataList() : [];
      // Se guarda la distancia al borde derecho, no el índice absoluto: así la
      // vista sigue pegada al último precio cuando se agregan velas nuevas.
      const fromRight = Math.max(0, (lista.length - 1) - v.to);
      localStorage.setItem(claveVista(), JSON.stringify({ bar, fromRight, t: Date.now() }));
    } catch (_) {}
  }

  function aplicarVista() {
    let g = null;
    try {
      const raw = localStorage.getItem(claveVista());
      if (raw) g = JSON.parse(raw);
    } catch (_) { g = null; }
    if (!g || !(g.bar > 0) || (Date.now() - (g.t || 0)) > VISTA_TTL) return false;
    try {
      chart.setBarSpace(Math.max(1.2, Math.min(60, g.bar)));
      const lista = chart.getDataList ? chart.getDataList() : [];
      let target = null;
      if (Number.isFinite(g.fromRight) && lista.length) target = (lista.length - 1) - g.fromRight;
      else if (lista.length) target = lista.length - 1; // vistas viejas: al borde derecho
      if (target != null) chart.scrollToDataIndex(Math.max(0, target));
      return true;
    } catch (_) { return false; }
  }

  function zoomVista(factor) {
    if (!chart) return;
    const size = (chart.getSize && chart.getSize()) || { width: 800, height: 500 };
    // se ancla en el centro del panel de velas: así el zoom no se escapa
    // hacia el borde derecho y lo que mirás queda donde está.
    const coord = { x: Math.round(size.width * 0.6), y: Math.round(size.height * 0.4) };
    try {
      chart.zoomAtCoordinate(factor, coord);
      const bar = Number(chart.getBarSpace()) || 4;
      if (bar > 60) chart.setBarSpace(60);
      if (bar < 1.2) chart.setBarSpace(1.2);
    } catch (e) { console.warn('zoom:', e.message); }
    guardarVista();
    rellenarTrasZoom();
  }

  function resetVista() {
    if (!chart) return;
    fitBars(state.ventana || 250);
    try { chart.scrollToRealTime(); } catch (_) {}
    try { localStorage.removeItem(claveVista()); } catch (_) {}
  }

  function fitBars(n) {
    if (!chart) return;
    const el = document.getElementById('chart');
    const ancho = (chart.getSize && chart.getSize().width) || (el && el.clientWidth) || 800;
    const util = Math.max(220, ancho - 72);
    const celda = util / Math.max(1, n + 1);
    const space = Math.max(1.6, Math.min(48, celda));
    try { chart.setBarSpace(space); } catch (_) {}
    try { chart.setOffsetRightDistance(4); } catch (_) {}
  }

  // El intradía de Nasdaq no trae volumen: cuando no hay, se esconde el panel.
  let volVisible = null;
  function setVolumen(visible) {
    if (!chart) return;
    if (visible === volVisible) return;
    try {
      if (visible) chart.createIndicator('VOL_FONDO', true, { id: 'candle_pane' });
      else chart.removeIndicator('candle_pane', 'VOL_FONDO');
    } catch (e) { console.warn('volumen:', e && e.message); }
    volVisible = visible;
  }

  async function loadData() {
    limpiarRegla();
    setStatus('cargando datos…');
    try {
      // En intradía no se pide historia de más: son miles de velas por poco dibujo.
      const intradia = state.tf === '1h' || state.tf === '3h' || state.tf === '5m' || state.tf === '15m';
      const pedir = intradia ? state.range : (RANGO_DESCARGA[state.range] || state.range);
      const data = await api.bars(state.symbol, pedir, state.tf);
      state.cargado = pedir;
      if (!data || !Array.isArray(data.bars) || data.bars.length === 0) {
        throw new Error('sin barras para ' + state.symbol);
      }
      chart.applyNewData(data.bars);
      const hayVolumen = data.bars.some((b) => (b.volume || 0) > 0);
      setVolumen(hayVolumen);
      await cargarRef();
      const nOps = await cargarOperaciones();
      estadoOps = nOps ? `${nOps} ${nOps === 1 ? 'operación' : 'operaciones'}` : '';
      // Ventana visible = las velas que caen dentro del rango elegido. El resto
      // (la historia vieja) queda cargada pero fuera de pantalla: sirve de arranque.
      // En intradía el tope es 3 meses: un año de velas de 1h son 1.800 barras de 0,6 px.
      const dias = RANGO_DIAS[state.range];
      const diasVista = intradia ? Math.min(dias, 92) : dias;
      const corte = Number.isFinite(diasVista) ? Date.now() - diasVista * 86400000 : 0;
      const dentro = data.bars.filter((b) => b.timestamp >= corte).length;
      const ventana = dentro > 0 ? dentro : data.bars.length;
      state.ventana = ventana;
      fitBars(ventana);
      if (!aplicarVista()) {
        // Sin vista guardada, quedar pegado a la última vela (la de hoy).
        try { chart.scrollToRealTime(); } catch (_) {}
      }
      const p = data.price != null ? data.price : data.bars[data.bars.length - 1].close;
      state.ultimoCierre = p;
      pintarChipCosto();
      const chg = data.changePct;
      const cls = chg == null ? '' : chg >= 0 ? 'up' : 'down';
      quoteEl.innerHTML = `${state.symbol} <span class="${cls}">${fmt(p, 2)}</span>` +
        (chg == null ? '' : `<span class="pct ${cls}">${chg >= 0 ? '+' : ''}${fmt(chg, 2)}%</span>`);
      const desde = data.bars.length ? new Date(data.bars[0].timestamp) : null;
      const desdeTxt = desde
        ? desde.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: '2-digit' })
        : '';
      const extra = data.bars.length > ventana
        ? ` · ${ventana} a la vista (${data.bars.length - ventana} de arranque)`
        : '';
      const etiqueta = intradia && dias > 92 ? '3M (tope intradía)' : state.range;
      setStatus(`${data.bars.length} velas de ${tfLabel(state.tf)} · desde ${desdeTxt} · ${etiqueta}${extra}`);
    } catch (e) {
      setStatus('error de datos: ' + e.message, true);
    }
    arrancarLivePoll();
  }

  /** Polling del último tick: en 1d durante la rueda de NY, refresca la vela
      en curso para que el precio siga al mercado sin tener que cambiar de
      rango. Solo se aplica cuando tf es diario: en intradía el `setInterval`
      interno de Yahoo ya devuelve velas frescas al pedir `/api/bars`. */
  let liveTimer = null;
  async function arrancarLivePoll() {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
    if (!chart || !state.symbol || !state.range) return;
    if (state.tf !== '1d' && state.tf !== '5m' && state.tf !== '15m') return;
    if (!(await ruedaAbierta())) return;
    // Diaria: alcanza con 5 min. Intradía: 60 s para que la vela en curso siga al mercado.
    const ms = state.tf === '1d' ? 5 * 60 * 1000 : 60 * 1000;
    liveTimer = setInterval(refrescarTick, ms);
  }
  function pararLivePoll() {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  }
  let ruedaCache = { abierto: false, ts: 0 };
  /** Estado de la rueda según el servidor (feriados + medias ruedas). Cachea 2 min.
      Si el fetch falla, cae al cálculo local (sin feriados). */
  async function ruedaAbierta() {
    if (Date.now() - ruedaCache.ts < 2 * 60 * 1000) return ruedaCache.abierto;
    try {
      const r = await fetch('/api/rueda', { headers: { accept: 'application/json' } });
      if (r.ok) {
        const j = await r.json();
        ruedaCache = { abierto: !!j.abierto, ts: Date.now() };
        return ruedaCache.abierto;
      }
    } catch (_) { /* sin red: fallback local */ }
    return mercadoNYAbierto();
  }

  function mercadoNYAbierto() {
    const p = {};
    for (const x of new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
    }).formatToParts(new Date())) p[x.type] = x.value;
    const minutos = Number(p.hour) * 60 + Number(p.minute);
    const dow = p.weekday;
    if (dow === 'Sat' || dow === 'Sun') return false;
    return minutos >= 9 * 60 + 30 && minutos <= 16 * 60;
  }
  async function refrescarTick() {
    if (!chart || !state.symbol) return;
    if ((state.tf !== '1d' && state.tf !== '5m' && state.tf !== '15m') || !(await ruedaAbierta())) { pararLivePoll(); return; }
    try {
      const pedir = RANGO_DESCARGA[state.range] || state.range;
      const data = await api.bars(state.symbol, pedir, state.tf);
      if (!data || !Array.isArray(data.bars) || !data.bars.length) return;
      const actuales = chart.getDataList ? chart.getDataList() : [];
      const iguales = actuales.length === data.bars.length
        && actuales[actuales.length - 1].timestamp === data.bars[data.bars.length - 1].timestamp;
      if (iguales) {
        // Solo refrescar precio y cambio en el chip; el chart no cambia.
        const last = data.bars[data.bars.length - 1];
        const prev = data.bars[data.bars.length - 2];
        if (last && state.symbol === state.symbol) {
          const p = data.price != null ? data.price : last.close;
          state.ultimoCierre = p;
          const chg = data.changePct;
          const cls = chg == null ? '' : chg >= 0 ? 'up' : 'down';
          if (typeof quoteEl !== 'undefined' && quoteEl) {
            quoteEl.innerHTML = `${state.symbol} <span class="${cls}">${fmt(p, 2)}</span>` +
              (chg == null ? '' : `<span class="pct ${cls}">${chg >= 0 ? '+' : ''}${fmt(chg, 2)}%</span>`);
          }
        }
        return;
      }
      // La serie cambió: persistir la vista, refrescar y restaurar la posición.
      let savedBar = null, savedFromRight = null;
      try {
        const v = chart.getVisibleRange && chart.getVisibleRange();
        savedBar = Number(chart.getBarSpace());
        const lista = chart.getDataList ? chart.getDataList() : [];
        if (v && Number.isFinite(v.to) && lista.length) {
          savedFromRight = Math.max(0, (lista.length - 1) - v.to);
        }
      } catch (_) {}
      chart.applyNewData(data.bars);
      if (savedBar > 0) { try { chart.setBarSpace(savedBar); } catch (_) {} }
      if (savedFromRight != null) {
        try { chart.scrollToDataIndex(Math.max(0, data.bars.length - 1 - savedFromRight)); } catch (_) {}
      }
      pintarChipCosto();
    } catch (_) { /* silencio: el siguiente intento sigue */ }
  }

  /** Operaciones de la cartera para el símbolo actual (fecha → marca). */
  async function cargarOperaciones() {
    try {
      const d = await api.operaciones(state.symbol);
      const ops = (d && Array.isArray(d.operaciones)) ? d.operaciones : [];
      state.ops = ops
        .filter((o) => o && o.fecha)
        .map((o) => ({ ...o, fechaMs: new Date(o.fecha + 'T12:00:00-03:00').getTime() }))
        .sort((a, b) => a.fechaMs - b.fechaMs);
    } catch (_) {
      state.ops = [];
    }
    return state.ops.length;
  }

  /* Lo último conocido de cada ticker queda en el navegador: si la consulta
     tarda o falla, el gráfico no se queda sin línea de costo ni sin las E. */
  const claveCache = (tipo, sym) => `visor.cache.${tipo}.${sym}`;

  function leerCache(tipo, sym) {
    try {
      const j = JSON.parse(localStorage.getItem(claveCache(tipo, sym)) || 'null');
      return j && typeof j === 'object' ? j : null;
    } catch (_) { return null; }
  }
  function guardarCache(tipo, sym, valor) {
    try {
      if (valor == null) localStorage.removeItem(claveCache(tipo, sym));
      else localStorage.setItem(claveCache(tipo, sym), JSON.stringify(valor));
    } catch (_) {}
  }

  /** Pinta con lo guardado antes de salir a la red. */
  function hidratarCache(sym) {
    const c = leerCache('costo', sym);
    state.costo = c && c.cantidad > 0 && c.costo > 0 ? c : null;
    const e = leerCache('earn', sym);
    state.earnings = (e && Array.isArray(e.fechas) ? e.fechas : []).filter((n) => isFinite(n));
    state.earningsProxima = (e && e.proxima) || null;
    pintarChipCosto();
    pintarChipEarnings();
  }

  /** Lo ya calculado en el servidor: costo y fechas sin esperar a nadie. */
  async function cargarPrecalc(sym = state.symbol) {
    try {
      const d = await api.precalc(sym);
      if (!d || sym !== state.symbol) return;
      const c = d.costo;
      if (c && c.cantidad > 0 && c.costo > 0) {
        state.costo = c;
        guardarCache('costo', sym, c);
        pintarChipCosto();
      }
      const e = d.earn || {};
      if (Array.isArray(e.fechas) && e.fechas.length) {
        const fechas = e.fechas.map((f) => new Date(f + 'T12:00:00-03:00').getTime()).filter(Number.isFinite);
        if (fechas.length) state.earnings = fechas;
      }
      if (e.proxima) state.earningsProxima = e.proxima;
      if (e.proxima || state.earnings.length) {
        guardarCache('earn', sym, { fechas: state.earnings, proxima: state.earningsProxima, t: Date.now() });
      }
      pintarChipEarnings();
      try { chart.resize(); } catch (_) {}
    } catch (_) { /* si no hay precalc, sigue el camino normal */ }
  }

  /** Costo promedio y tenencia del ticker (lo calcula el servidor desde el ledger). */
  async function cargarCosto(intentos = 2) {
    // Si el servidor está reiniciando la respuesta puede venir vacía: reintentar
    // en vez de quedarse sin línea hasta el próximo cambio de ticker.
    for (let i = 0; i < intentos; i++) {
      try {
        const d = await api.costo(state.symbol);
        const hay = d && d.cantidad > 0 && d.costo > 0;
        state.costo = hay ? d : null;
        guardarCache('costo', state.symbol, hay ? d : null);
        break;
      } catch (_) {
        // el error puede ser del momento: se conserva lo que ya estaba
      }
      if (i < intentos - 1) await new Promise((r) => setTimeout(r, 1200));
    }
    pintarChipCosto();
    // el indicador que dibuja la línea necesita que la librería repinte
    try { chart.resize(); } catch (_) {}
    return state.costo;
  }

  /** Fechas de presentación de resultados (SEC + analizador propio). */
  async function cargarEarnings() {
    try {
      const d = await api.earnings(state.symbol);
      const fechas = ((d && d.fechas) || [])
        .map((f) => new Date(f + 'T12:00:00-03:00').getTime())
        .filter(Number.isFinite);
      // una respuesta vacía no borra lo que ya se sabía: la primera consulta a
      // SEC cuesta ~10 s y mientras tanto se sigue mostrando lo anterior
      if (fechas.length || !state.earnings.length) state.earnings = fechas;
      if (d && d.proxima) state.earningsProxima = d.proxima;
      guardarCache('earn', state.symbol, { fechas: state.earnings, proxima: state.earningsProxima, t: Date.now() });
    } catch (_) {
      // sin red: quedan las fechas que ya estaban
    }
    pintarChipEarnings();
    try { chart.resize(); } catch (_) {}
    return state.earnings.length;
  }

  /** Estado de los earnings en el menú Señales: qué se sabe y qué viene. */
  function pintarChipEarnings() {
    const el = $('#earnInfo');
    if (!el) return;
    const n = state.earnings.length;
    const fecha = (iso) => {
      const d = new Date(iso + 'T12:00:00-03:00');
      return d.toLocaleDateString('es-AR', { day: '2-digit', month: 'short' });
    };
    const prox = state.earningsProxima ? `próxima ${fecha(state.earningsProxima)}` : 'sin fecha próxima';
    if (!n) { el.textContent = `Sin fechas de resultados para ${state.symbol} · ${prox}`; return; }
    const ult = new Date(state.earnings[state.earnings.length - 1]);
    el.textContent = `${n} fechas · última ${ult.toLocaleDateString('es-AR', { day: '2-digit', month: 'short' })} · ${prox}`;
  }

  function pintarChipCosto() {
    const el = $('#pos');
    if (!el) return;
    const c = state.costo;
    if (!c) { el.hidden = true; el.textContent = ''; return; }
    const precio = state.ultimoCierre;
    const pct = precio ? ((precio - c.costo) / c.costo) * 100 : null;
    el.hidden = false;
    el.className = 'pos' + (pct == null ? '' : pct >= 0 ? ' up' : ' down');
    el.innerHTML = `<span class="pos-lbl">PPC</span> ${fmt(c.costo, 2)}` +
      (pct == null ? '' : ` <span class="pos-pct">${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%</span>`);
    el.title = `${c.cantidad} cedears · invertido US$ ${fmt(c.invertido)}` +
      ` · ${c.compras} compras${c.ventas ? ` y ${c.ventas} ventas` : ''}` +
      (c.sin_usd ? ` · ${c.sin_usd} operaciones sin dólar implícito quedaron afuera` : '');
  }

  async function switchSymbol(symbol) {
    if (symbol === state.symbol) return;
    pararLivePoll();
    guardarVista();
    if (mira.activo) cancelarDibujo();   // cambiar de ticker sale del modo dibujo
    clearTimeout(state.saveTimer);
    await saveNow();
    state.symbol = symbol;
    pintarBotonTicker();
    // Mantener la dirección en sync con el gráfico (?ticker=). Sin esto, cambiar
    // de papel por el desplegable dejaba la URL apuntando al ticker anterior.
    try {
      const u = new URL(location.href);
      u.searchParams.set('ticker', symbol);
      history.replaceState(null, '', u);
    } catch (_) {}
    clearOverlays();
    HIST.hechos.length = 0;
    HIST.deshechos.length = 0;
    actualizarHistorial();
    hidratarCache(symbol);
    state.cclMap = null; state.cclOps = []; state.cclInfo = null; state.cclLive = null;
    cargarPrecalc(symbol);   // costo y fechas ya calculados: se pintan sin esperar velas
    await Promise.all([loadData(), loadDrawings()]);
    await Promise.all([cargarCosto(), cargarEarnings()]);
    if (state.ccl) cargarCCL();
    actualizarHistorial();
  }

  let tfAutoMax = false;
  async function switchRange(range) {
    if (range === state.range) return;
    pararLivePoll();
    guardarVista();
    if (mira.activo) activarMira(false);
    state.range = range;
    document.querySelectorAll('#ranges button').forEach((b) => {
      b.classList.toggle('active', b.dataset.range === range);
    });
    // 45 años de velas diarias no se leen ni se dibujan bien: en MAX se abre en meses.
    // El que quiera detalle cambia a 1d y arrastra. Al salir de MAX se vuelve a diario
    // sólo si el cambio lo había hecho este atajo (no si lo eligió el usuario).
    if (range === 'MAX' && state.tf === '1d') {
      state.tf = '1M';
      tfAutoMax = true;
    } else if (range !== 'MAX' && tfAutoMax) {
      state.tf = '1d';
      tfAutoMax = false;
    }
    document.querySelectorAll('#timeframes button').forEach((b) => {
      b.classList.toggle('active', tfApi(b.dataset.tf) === state.tf);
    });
    guardarRangoTf();
    await loadData();
  }

  function guardarRangoTf() {
    try {
      localStorage.setItem('visor.rango', state.range);
      localStorage.setItem('visor.tf', state.tf);
    } catch (_) {}
  }

  /* ---------- UI ---------- */
  function renderTfs() {
    const nav = $('#timeframes');
    nav.innerHTML = TF_UI
      .map((x) => `<button data-tf="${x.label}" title="Velas de ${x.label}" class="${x.api === state.tf ? 'active' : ''}">${x.label}</button>`)
      .join('');
    nav.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => changeTf(b.dataset.tf));
    });
  }

  async function changeTf(label) {
    const api = tfApi(label);
    if (api === state.tf) return;
    tfAutoMax = false;               // eligió él: no se lo piso al cambiar de rango
    // velas de 1 año necesitan historia: si el rango es corto, se estira solo
    if (api === '1y' && state.range !== 'MAX' && state.range !== '5A') {
      await switchRange('MAX');
    }
    state.tf = api;
    document.querySelectorAll('#timeframes button').forEach((b) => {
      b.classList.toggle('active', tfApi(b.dataset.tf) === state.tf);
    });
    guardarRangoTf();
    await loadData();
  }

  /* ---------- selector de ticker: un solo desplegable con buscador ---------- */
  const logoUrl = (sym) => `https://companiesmarketcap.com/img/company-logos/64/${encodeURIComponent(sym)}.png`;
  // las cripto no vienen con nombre en /api/nombres y Yahoo devolvía la cadena
  // "undefined": el selector mostraba "BTC-USD undefined".
  const NOMBRE_CRIPTO = {
    'BTC-USD': 'Bitcoin', 'ETH-USD': 'Ethereum', 'SOL-USD': 'Solana', 'XRP-USD': 'XRP',
    'DOGE-USD': 'Dogecoin', 'ADA-USD': 'Cardano', 'BNB-USD': 'BNB', 'AVAX-USD': 'Avalanche',
    'LINK-USD': 'Chainlink', 'LTC-USD': 'Litecoin', 'DOT-USD': 'Polkadot',
  };
  const nombreDe = (sym) => {
    const k = String(sym).toUpperCase();
    const n = state.nombres[k];
    if (typeof n === 'string' && n.trim() && n !== 'undefined' && n !== 'null') return n;
    return NOMBRE_CRIPTO[k] || '';
  };

  /** Pinta el botón del selector: [logo] TICKER  Nombre */
  function pintarBotonTicker() {
    const sym = state.symbol;
    const lbl = $('#pickerLbl');
    const nom = $('#pickerName');
    const img = $('#pickerLogo');
    if (lbl) lbl.textContent = sym;
    if (nom) { const n = nombreDe(sym); nom.textContent = n; nom.hidden = !n; }
    if (img) {
      img.hidden = false;
      img.onerror = () => { img.hidden = true; };
      img.src = logoUrl(sym);
    }
  }

  /** Trae los nombres de las empresas (los cachea el servidor 7 días). */
  async function cargarNombres() {
    try {
      const r = await fetch('/api/nombres', { headers: { accept: 'application/json' } });
      if (!r.ok) return;
      const j = await r.json();
      if (j && j.nombres) {
        state.nombres = j.nombres;
        pintarBotonTicker();
        pintarPicker($('#pickerSearch') ? $('#pickerSearch').value : '');
      }
    } catch (_) { /* sin nombres: el buscador sigue funcionando por ticker */ }
  }

  /** Accesos rápidos vigentes: los elegidos con la estrella o, si nunca eligió, los del servidor. */
  function favsVigentes() {
    if (Array.isArray(state.favs)) return state.favs;
    return (state.symbols || []).slice();
  }
  const esFav = (sym) => favsVigentes().includes(String(sym).toUpperCase());
  function alternarFav(sym) {
    const k = String(sym).toUpperCase();
    const lista = favsVigentes().slice();
    const i = lista.indexOf(k);
    if (i >= 0) lista.splice(i, 1);
    else { lista.push(k); if (lista.length > 12) lista.shift(); }
    state.favs = lista;
    try { localStorage.setItem('visor.favs', JSON.stringify(lista)); } catch (_) {}
    return esFav(k);
  }

  /* ---------- listas de seguimiento propias ---------- */
  const guardarListaLocal = () => {
    clearTimeout(state.listasTimer);
    state.listasTimer = setTimeout(async () => {
      try {
        const r = await fetch('/api/listas', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ listas: state.listas }),
        });
        if (!r.ok) toast('No se pudieron guardar las listas');
      } catch (_) { toast('Sin conexión: las listas no se guardaron'); }
    }, 500);
  };

  async function cargarListas() {
    try {
      const r = await fetch('/api/listas', { headers: { accept: 'application/json' } });
      if (!r.ok) return;
      const j = await r.json();
      if (j && Array.isArray(j.listas)) state.listas = j.listas;
    } catch (_) { /* sin servidor: quedan las de memoria */ }
  }

  const listaPorId = (id) => state.listas.find((l) => l.id === id);
  function idListaNueva() {
    let n = 1;
    while (listaPorId('lista-' + n)) n++;
    return 'lista-' + n;
  }
  function nuevaLista() {
    const id = idListaNueva();
    state.listas.push({ id, nombre: 'Lista ' + state.listas.length, abierta: true, simbolos: [] });
    guardarListaLocal();
    pintarPicker();
    abrirEditorLista(id, true);
  }
  function borrarLista(id) {
    const l = listaPorId(id);
    if (!l) return;
    if (!confirm(`¿Borrar la lista "${l.nombre}"? Los tickers no se borran, sólo la lista.`)) return;
    state.listas = state.listas.filter((x) => x.id !== id);
    cerrarEditorLista();
  }

  /* ---------- ventana de edición de una lista ---------- */
  let lmId = null;
  let lmSugerencias = [];
  let lmSel = -1;

  /** Tickers que se pueden sugerir: universo + cartera + lo que ya está en listas. */
  function universoPicker() {
    const out = [];
    const vistos = new Set();
    const add = (x) => {
      const k = String(x || '').toUpperCase().trim();
      if (!k || vistos.has(k) || !/^[A-Z0-9.\-]{1,12}$/.test(k)) return;
      vistos.add(k);
      out.push(k);
    };
    (state.cartera || []).forEach((o) => add(o.chart));
    (state.symbols || []).forEach(add);
    state.listas.forEach((l) => (l.simbolos || []).forEach(add));
    return out;
  }

  function abrirEditorLista(id, focoNombre) {
    const l = listaPorId(id);
    if (!l) return;
    cerrarPicker();
    lmId = id;
    const nom = $('#lmNombre'), bus = $('#lmBuscar'), sug = $('#lmSug');
    if (nom) nom.value = l.nombre;
    if (bus) bus.value = '';
    if (sug) { sug.hidden = true; sug.innerHTML = ''; }
    lmSugerencias = [];
    lmSel = -1;
    pintarEditorLista();
    $('#listaModal').hidden = false;
    setTimeout(() => {
      const t = focoNombre ? $('#lmNombre') : $('#lmBuscar');
      if (t) { t.focus(); if (focoNombre) t.select(); }
    }, 40);
  }

  function cerrarEditorLista() {
    const m = $('#listaModal');
    if (m) m.hidden = true;
    lmId = null;
    const sug = $('#lmSug');
    if (sug) sug.hidden = true;
    pintarPicker($('#pickerSearch') ? $('#pickerSearch').value : '');
  }

  function pintarEditorLista() {
    const l = listaPorId(lmId);
    if (!l) { cerrarEditorLista(); return; }
    const cnt = $('#lmCount');
    if (cnt) cnt.textContent = l.simbolos.length;
    const sub = $('#lmSub');
    if (sub) sub.textContent = l.simbolos.length + (l.simbolos.length === 1 ? ' ticker' : ' tickers');
    const box = $('#lmChips');
    if (!box) return;
    box.innerHTML = l.simbolos.length
      ? l.simbolos.map((t) => `<span class="chip">${t}<button type="button" data-quitar="${t}" title="Sacar ${t}">×</button></span>`).join('')
      : '<span class="lm-vacio">Todavía no hay tickers: buscá uno arriba.</span>';
    box.querySelectorAll('[data-quitar]').forEach((b) => {
      b.addEventListener('click', () => quitarDeLista(lmId, b.dataset.quitar));
    });
  }

  /** Sugerencias al escribir: primero lo conocido (listas/cartera/universo),
   *  después todo el mercado de EE.UU. que devuelve /api/buscar. */
  let lmSeq = 0;

  function pintarSugerencias(q) {
    const sug = $('#lmSug');
    if (!sug) return;
    const l = listaPorId(lmId);
    if (!l) return;
    const txt = q.trim().toUpperCase();
    if (!txt) { sug.hidden = true; sug.innerHTML = ''; lmSugerencias = []; lmSel = -1; return; }

    const enLista = new Set(l.simbolos);
    const todos = universoPicker();
    const puntos = (t) => {
      const n = nombreDe(t).toUpperCase();
      if (t === txt) return 0;
      if (t.startsWith(txt)) return 1;
      if (n.startsWith(txt)) return 2;
      if (t.includes(txt)) return 3;
      if (n.includes(txt)) return 4;
      return 9;
    };
    const locales = todos
      .map((t) => ({ t, p: puntos(t) }))
      .filter((o) => o.p < 9)
      .sort((a, b) => a.p - b.p || a.t.localeCompare(b.t))
      .map((o) => o.t);

    lmSeq += 1;
    const seq = lmSeq;

    const pintar = (remotos) => {
      const mapa = new Map();
      locales.forEach((t) => mapa.set(t, { sym: t, nombre: nombreDe(t), bolsa: 'tu universo', ya: enLista.has(t) }));
      remotos.forEach((r) => {
        if (mapa.has(r.symbol)) return;
        mapa.set(r.symbol, { sym: r.symbol, nombre: r.nombre, bolsa: r.bolsa, ya: enLista.has(r.symbol) });
      });
      const punt = (f) => {
        const sym = f.sym;
        const nom = String(f.nombre || '').toUpperCase();
        if (sym === txt) return 0;
        if (sym.startsWith(txt)) return 1;
        if (nom.startsWith(txt)) return 2;
        if (txt.length >= 3 && nom.includes(' ' + txt)) return 3;
        if (txt.length >= 3 && sym.includes(txt)) return 4;
        if (txt.length >= 3 && nom.includes(txt)) return 5;
        return 9;
      };
      const todosFilas = [...mapa.values()];
      const filas = todosFilas
        .map((f) => ({ ...f, p: punt(f) }))
        .filter((f) => f.p < 9)
        .sort((a, b) => a.p - b.p || a.sym.length - b.sym.length || a.sym.localeCompare(b.sym))
        .slice(0, 12);
      lmSugerencias = filas.map((f) => f.sym);
      let html = filas.map((f, i) =>
        `<button type="button" data-sym="${f.sym}" class="${i === lmSel ? 'sel' : ''}">
           <span class="lm-tk">${f.sym}</span>
           ${f.nombre ? `<span class="lm-nm">${f.nombre}</span>` : ''}
           <span class="lm-in">${f.ya ? 'ya está' : (f.bolsa || 'agregar')}</span>
         </button>`).join('');
      const exacto = todosFilas.some((f) => f.sym === txt);
      if (!exacto && !filas.length && /^[A-Z0-9.\-]{1,12}$/.test(txt)) {
        html += `<button type="button" data-nuevo="${txt}" class="lm-nuevo">
          <span class="lm-tk">${txt}</span><span class="lm-nm">no aparece en el catálogo — agregar igual</span></button>`;
      }
      if (!html) html = `<div class="lm-vacio-p">Sin coincidencias para “${q.trim()}”.</div>`;
      sug.innerHTML = html;
      sug.hidden = false;
      sug.querySelectorAll('button[data-sym]').forEach((b) => {
        b.addEventListener('click', () => elegirSugerencia(b.dataset.sym));
      });
      sug.querySelectorAll('button[data-nuevo]').forEach((b) => {
        b.addEventListener('click', () => elegirSugerencia(b.dataset.nuevo));
      });
    };

    pintar([]); // respuesta inmediata con lo local
    if (txt.length < 1) return;
    fetch('/api/buscar?q=' + encodeURIComponent(txt))
      .then((r) => r.json())
      .then((j) => {
        if (seq !== lmSeq) return;
        if (!listaPorId(lmId)) return;
        pintar(Array.isArray(j.resultados) ? j.resultados : []);
      })
      .catch(() => {});
  }

  function elegirSugerencia(sym) {
    const l = listaPorId(lmId);
    if (!l) return;
    const k = String(sym).toUpperCase();
    if (!l.simbolos.includes(k)) { l.simbolos.push(k); guardarListaLocal(); }
    else toast(k + ' ya está en la lista');
    const bus = $('#lmBuscar');
    if (bus) { bus.value = ''; bus.focus(); }
    const sug = $('#lmSug');
    if (sug) { sug.hidden = true; sug.innerHTML = ''; }
    lmSugerencias = []; lmSel = -1;
    pintarEditorLista();
    pintarPicker();
  }

  function bindEditorLista() {
    const m = $('#listaModal');
    if (!m) return;
    const cerrar = () => cerrarEditorLista();
    $('#lmClose').addEventListener('click', cerrar);
    $('#lmListo').addEventListener('click', cerrar);
    m.addEventListener('click', (e) => { if (e.target === m) cerrar(); });
    document.addEventListener('keydown', (e) => {
      if (m.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); cerrar(); }
    });
    const nom = $('#lmNombre');
    nom.addEventListener('input', () => {
      const l = listaPorId(lmId);
      if (!l) return;
      l.nombre = nom.value.trim().slice(0, 40) || l.id;
      guardarListaLocal();
      pintarPicker();
    });
    nom.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#lmBuscar').focus(); } });

    const bus = $('#lmBuscar');
    bus.addEventListener('input', () => { lmSel = -1; pintarSugerencias(bus.value); });
    bus.addEventListener('keydown', (e) => {
      const botones = [...document.querySelectorAll('#lmSug button')];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!botones.length) return;
        e.preventDefault();
        lmSel = (lmSel + (e.key === 'ArrowDown' ? 1 : -1) + botones.length) % botones.length;
        botones.forEach((b, i) => b.classList.toggle('sel', i === lmSel));
        botones[lmSel].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (lmSel >= 0 && botones[lmSel]) { botones[lmSel].click(); return; }
        if (botones.length) { botones[0].click(); return; }
        const v = bus.value.trim().toUpperCase();
        if (/^[A-Z0-9.\-]{1,12}$/.test(v)) elegirSugerencia(v);
      } else if (e.key === 'Escape') {
        if (!$('#lmSug').hidden) { e.stopPropagation(); $('#lmSug').hidden = true; }
      }
    });
    $('#lmBorrar').addEventListener('click', () => { if (lmId) borrarLista(lmId); });
  }
  function quitarDeLista(id, sym) {
    const l = listaPorId(id);
    if (!l) return;
    l.simbolos = l.simbolos.filter((x) => x !== sym);
    guardarListaLocal();
    if (lmId === id) pintarEditorLista();
    pintarPicker();
  }

  /** Ítem de la lista con los datos que ya sabemos de la cartera. */
  function itemTicker(chart, cm, localExtra) {
    const k = String(chart).toUpperCase();
    const c = cm.get(k);
    return { chart: k, local: (c && c.local) || localExtra || k, n: (c && c.n) || 0 };
  }

  /** Secciones del desplegable, en orden: rápidos, lo que opera y cada lista. */
  function seccionesPicker() {
    const cm = new Map();
    (state.cartera || []).forEach((o) => cm.set(String(o.chart).toUpperCase(), o));
    const out = [];
    const favs = favsVigentes();
    if (favs.length) {
      out.push({
        tipo: 'favs', id: 'favs', nombre: 'Accesos rápidos', emoji: '★',
        abierta: state.favsAbierta !== false,
        simbolos: favs.map((s) => itemTicker(s, cm)),
      });
    }
    // "Lo que operás" = papeles con operaciones (el resto del universo no va acá)
    const cartera = [...cm.values()]
      .filter((o) => o.grupo === 'cartera' || o.n > 0)
      .map((o) => itemTicker(o.chart, cm, o.local));
    if (cartera.length) {
      cartera.sort((a, b) => b.n - a.n || a.chart.localeCompare(b.chart));
      out.push({
        tipo: 'cartera', id: 'cartera', nombre: 'Lo que operás', emoji: '💰',
        abierta: state.carteraAbierta !== false, simbolos: cartera,
      });
    }
    for (const l of state.listas) {
      out.push({
        tipo: 'lista', id: l.id, nombre: l.nombre, emoji: '📋',
        abierta: l.abierta !== false, editable: true, ref: l,
        simbolos: (l.simbolos || []).map((s) => itemTicker(s, cm)),
      });
    }
    // El resto del universo, para no perder los papeles que no están en ninguna lista.
    const yaEsta = new Set();
    [...favs, ...cartera.map((o) => o.chart), ...state.listas.flatMap((l) => l.simbolos || [])]
      .forEach((s) => yaEsta.add(String(s).toUpperCase()));
    const resto = [...cm.values()]
      .filter((o) => !yaEsta.has(String(o.chart).toUpperCase()))
      .map((o) => itemTicker(o.chart, cm, o.local))
      .sort((a, b) => a.chart.localeCompare(b.chart));
    if (resto.length) {
      out.push({
        tipo: 'universo', id: 'universo', nombre: 'Universo', emoji: '🌐',
        abierta: state.universoAbierta === true, simbolos: resto,
      });
    }
    return out;
  }

  function filaTicker(o, etiqueta) {
    const nom = nombreDe(o.chart);
    const fav = esFav(o.chart);
    return `
      <li role="option" data-symbol="${o.chart}" class="marcado${o.chart === state.symbol ? ' activo' : ''}">
        <span class="t"><img class="logo" loading="lazy" alt="" src="${logoUrl(o.chart)}"
          onerror="this.style.display='none';this.nextElementSibling.style.display='inline-flex'" /><span class="ini" style="display:none">${o.chart.slice(0, 2)}</span>${o.chart}${o.local !== o.chart ? `<span class="local">(${o.local})</span>` : ''}${nom ? `<span class="nom">${nom}</span>` : ''}${etiqueta ? `<span class="de-lista">${etiqueta}</span>` : ''}</span>
        <span class="fin">
          ${o.n ? `<span class="n">${o.n} ops</span>` : ''}
          <button class="fav${fav ? ' on' : ''}" data-fav="${o.chart}" type="button"
            title="${fav ? 'Quitar de accesos rápidos' : 'Agregar a accesos rápidos'}"
            aria-label="${fav ? 'Quitar' : 'Agregar'} ${o.chart} a accesos rápidos">${fav ? '★' : '☆'}</button>
        </span>
      </li>`;
  }

  /** Cabecera de una sección: se despliega/contrae y, si es lista, se edita. */
  function filaSeccion(sec, n) {
    const flecha = sec.abierta ? '▾' : '▸';
    const acciones = sec.editable
      ? `<span class="sec-acc">
           <button type="button" class="sec-btn" data-edit="${sec.id}" title="Editar lista">✎</button>
         </span>`
      : '';
    return `<li class="grupo sec" data-sec="${sec.id}" data-tipo="${sec.tipo}">
        <button type="button" class="sec-head" data-toggle="${sec.id}">
          <span class="sec-flecha">${flecha}</span>
          <span class="sec-emoji">${sec.emoji || ''}</span>
          <span class="sec-nombre">${sec.nombre}</span>
          <span class="sec-n">${n}</span>
        </button>${acciones}
      </li>`;
  }

  /** Pinta el desplegable; `q` filtra en todas las secciones a la vez. */
  function pintarPicker(q = '') {
    const ul = $('#pickerList');
    const vacio = $('#pickerVacio');
    if (!ul) return;
    const bus = q.trim().toUpperCase();
    const secciones = seccionesPicker();
    let html = '';
    let total = 0;

    if (bus) {
      const vistos = new Set();
      secciones.forEach((sec) => {
        sec.simbolos.forEach((o) => {
          if (vistos.has(o.chart)) return;
          const coincide = o.chart.includes(bus) || o.local.includes(bus) ||
            nombreDe(o.chart).toUpperCase().includes(bus);
          if (!coincide) return;
          vistos.add(o.chart);
          html += filaTicker(o, sec.tipo === 'lista' ? sec.nombre : '');
          total++;
        });
      });
      const libre = !vistos.has(bus) && /^[A-Z0-9.\-]{1,12}$/.test(bus);
      if (libre) {
        html += `<li role="option" data-symbol="${bus}" class="libre"><span class="t">${bus}<span class="local">buscar</span></span></li>`;
        total++;
      }
    } else {
      secciones.forEach((sec) => {
        html += filaSeccion(sec, sec.simbolos.length);
        total += sec.simbolos.length;
        if (sec.abierta) {
          sec.simbolos.forEach((o) => { html += filaTicker(o); });
        }
      });
      if (!secciones.length) {
        html += `<li class="grupo">Sin listas todavía<span>· usá “Nueva lista”</span></li>`;
      }
    }

    ul.innerHTML = html;
    if (vacio) vacio.hidden = !!total;
    state.pickerIdx = -1;
    engancharPicker(ul);
  }

  function engancharPicker(ul) {
    ul.querySelectorAll('li[data-symbol]').forEach((li) => {
      li.addEventListener('click', (ev) => {
        if (ev.target.closest('button')) return;
        elegirTicker(li.dataset.symbol);
      });
    });
    ul.querySelectorAll('button.fav').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const puesto = alternarFav(b.dataset.fav);
        b.classList.toggle('on', puesto);
        b.textContent = puesto ? '★' : '☆';
        b.title = (puesto ? 'Quitar de' : 'Agregar a') + ' accesos rápidos';
        pintarPicker($('#pickerSearch') ? $('#pickerSearch').value : '');
      });
    });
    ul.querySelectorAll('[data-toggle]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.dataset.toggle;
        if (id === 'favs') { state.favsAbierta = state.favsAbierta === false; }
        else if (id === 'cartera') { state.carteraAbierta = state.carteraAbierta === false; }
        else if (id === 'universo') { state.universoAbierta = state.universoAbierta !== true; }
        else { const l = listaPorId(id); if (l) { l.abierta = l.abierta === false; guardarListaLocal(); } }
        pintarPicker($('#pickerSearch') ? $('#pickerSearch').value : '');
      });
    });
    ul.querySelectorAll('[data-edit]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        abrirEditorLista(b.dataset.edit);
      });
    });
  }

  function elegirTicker(sym) {
    if (!sym) return;
    cerrarPicker();
    const inp = $('#pickerSearch');
    if (inp) inp.value = '';
    if (sym !== state.symbol) switchSymbol(sym);
  }

  function abrirPicker() {
    const pop = $('#pickerPop'), btn = $('#pickerBtn'), inp = $('#pickerSearch');
    if (!pop || !btn) return;
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    pintarPicker('');
    if (inp) { inp.value = ''; setTimeout(() => inp.focus(), 10); }
  }

  function cerrarPicker() {
    const pop = $('#pickerPop'), btn = $('#pickerBtn');
    if (!pop || !btn) return;
    pop.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }

  function moverPicker(delta) {
    const ul = $('#pickerList');
    if (!ul) return;
    const lis = [...ul.querySelectorAll('li')];
    if (!lis.length) return;
    state.pickerIdx = (state.pickerIdx + delta + lis.length) % lis.length;
    lis.forEach((li, i) => li.classList.toggle('activo', i === state.pickerIdx));
    lis[state.pickerIdx].scrollIntoView({ block: 'nearest' });
  }

  function bindPicker() {
    bindEditorLista();
    const btn = $('#pickerBtn'), inp = $('#pickerSearch');
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      $('#pickerPop').hidden ? abrirPicker() : cerrarPicker();
    });
    const btnNueva = document.getElementById('nuevaLista');
    if (btnNueva) btnNueva.addEventListener('click', (e) => { e.stopPropagation(); nuevaLista(); });
    if (inp) {
      inp.addEventListener('input', () => pintarPicker(inp.value));
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); moverPicker(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); moverPicker(-1); }
        else if (e.key === 'Escape') { e.preventDefault(); cerrarPicker(); btn.focus(); }
        else if (e.key === 'Enter') {
          e.preventDefault();
          const ul = $('#pickerList');
          const lis = ul ? [...ul.querySelectorAll('li')] : [];
          const sel = state.pickerIdx >= 0 ? lis[state.pickerIdx] : lis[0];
          if (sel) elegirTicker(sel.dataset.symbol);
        }
      });
    }
    document.addEventListener('click', (e) => {
      const pk = $('#picker');
      if (!pk || pk.contains(e.target)) return;
      // los botones que repintan la lista quedan desconectados del DOM y el
      // click llega acá con el target fuera del picker: eso NO debe cerrarlo
      if (e.target && e.target.isConnected === false) return;
      cerrarPicker();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        cerrarPicker();
        if (regla.activo) activarRegla(false);
      }
      // Ctrl/Cmd+Z deshace, Ctrl/Cmd+Shift+Z o Ctrl+Y rehace (si no estás escribiendo)
      const escribiendo = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
      const cmd = e.ctrlKey || e.metaKey;
      if (cmd && !escribiendo && (e.key === 'z' || e.key === 'Z')) {
        if (HIST.deshechos.length && (e.shiftKey || e.key === 'Z')) { e.preventDefault(); rehacer(); }
        else if (!e.shiftKey) { e.preventDefault(); deshacer(); }
      } else if (cmd && !escribiendo && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault(); rehacer();
      }
      // "/" abre el buscador, como en cualquier terminal
      if (e.key === '/' && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) {
        e.preventDefault(); abrirPicker();
      }
    });
  }

  function renderTickers(tickers) {
    state.cartera = (tickers || []).slice();
    pintarPicker($('#pickerSearch') ? $('#pickerSearch').value : '');
  }

  function renderNav(symbols, ranges) {
    state.symbols = (symbols || []).slice();
    pintarBotonTicker();
    pintarPicker('');
    cargarNombres();
    cargarListas().then(() => pintarPicker($('#pickerSearch') ? $('#pickerSearch').value : ''));

    const rnav = $('#ranges');
    rnav.innerHTML = ranges
      .map((r) => `<button data-range="${r}" class="${r === state.range ? 'active' : ''}">${r}</button>`)
      .join('');
    rnav.querySelectorAll('button').forEach((b) =>
      b.addEventListener('click', () => switchRange(b.dataset.range)));
  }

  let armedBtn = null;
  function armTool(btn) {
    document.querySelectorAll('.tool[data-overlay]').forEach((b) => b.classList.remove('armed'));
    if (armedBtn === btn) { armedBtn = null; return; }
    armedBtn = btn;
    btn.classList.add('armed');
    const name = btn.dataset.overlay;
    createDrawing(name);
    // En el celular el cursor nace con la herramienta: no hace falta otro botón.
    if (esTactil()) {
      activarMira(true, true);
      mostrarCancelar(true);
      setStatus('arrastrá el dedo para mover el cursor, tocá para fijar el punto');
    }
    // el botón queda "armado" mientras se dibuja; se limpia al completar
    setTimeout(() => {
      btn.classList.remove('armed');
      if (armedBtn === btn) armedBtn = null;
    }, 200);
  }

  /* ---------- regla para medir ----------
     No hay que inventar coordenadas: la librería expone sus ejes y con ellos se
     pasa de píxel a precio y de píxel a barra. La regla se dibuja en un canvas
     propio encima del gráfico, así no toca ni las velas ni los indicadores. */
  const regla = { activo: false, arrastrando: false, a: null, b: null };

  function ejeY() {
    try { return chart.getDrawPaneById('candle_pane').getAxisComponent(); } catch (_) { return null; }
  }
  function ejeX() {
    try { return chart.getXAxisPane().getAxisComponent(); } catch (_) { return null; }
  }

  /** Punto del gráfico a partir de un evento: precio, barra, fecha y píxeles sueltos. */
  function puntoDesdeEvento(ev) {
    const cont = $('#chart');
    if (!cont) return null;
    const r = cont.getBoundingClientRect();
    return puntoDesdePixel(Math.round(ev.clientX - r.left), Math.round(ev.clientY - r.top));
  }

  /** Precio, barra y fecha de un píxel del gráfico (coordenadas del contenedor). */
  function puntoDesdePixel(px, py) {
    const ya = ejeY(), xa = ejeX();
    if (!ya || !xa) return null;
    const valor = ya.convertFromPixel(py);
    const idx = xa.convertFromPixel(px);
    const lista = chart.getDataList();
    const barra = Math.max(0, Math.min(lista.length - 1, Math.round(idx)));
    const ts = lista[barra] ? Number(lista[barra].timestamp) : null;
    if (!isFinite(valor) || !isFinite(ts)) return null;
    return { px, py, valor, barra, ts };
  }

  function limpiarRegla() {
    regla.a = null; regla.b = null;
    const cv = $('#regla');
    if (cv) { cv.hidden = true; }
  }

  function dibujarRegla() {
    const cv = $('#regla');
    if (!cv || !regla.a || !regla.b) return;
    const cont = $('#chart');
    const w = cont.clientWidth, h = cont.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    cv.hidden = false;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const { a, b } = regla;
    const sube = b.valor >= a.valor;
    const col = sube ? '#26a69a' : '#ef5350';
    const x1 = Math.min(a.px, b.px), x2 = Math.max(a.px, b.px);
    const y1 = Math.min(a.py, b.py), y2 = Math.max(a.py, b.py);

    ctx.fillStyle = sube ? 'rgba(38,166,154,.12)' : 'rgba(239,83,80,.12)';
    ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(x1 + .5, y1 + .5, x2 - x1, y2 - y1);
    ctx.setLineDash([]);

    // guías punteadas desde los extremos
    ctx.strokeStyle = 'rgba(255,255,255,.18)';
    ctx.beginPath();
    ctx.moveTo(0, a.py + .5); ctx.lineTo(w, a.py + .5);
    ctx.moveTo(0, b.py + .5); ctx.lineTo(w, b.py + .5);
    ctx.stroke();

    const pct = a.valor ? ((b.valor - a.valor) / a.valor) * 100 : 0;
    const dias = Math.round(Math.abs(b.ts - a.ts) / 86400000);
    const velas = Math.abs(b.barra - a.barra);
    const l1 = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    const l2 = `${dias}d · ${velas} velas`;
    const l3 = `${fmt(a.valor, 2)} → ${fmt(b.valor, 2)}`;

    ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
    const wl = Math.max(ctx.measureText(l1).width, ctx.measureText(l3).width) + 16;
    const bx = Math.min(w - wl - 8, Math.max(8, (a.px + b.px) / 2 - wl / 2));
    const by = Math.min(h - 56, Math.max(8, b.py - 58));
    ctx.fillStyle = 'rgba(12, 21, 36, .94)';
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(bx, by, wl, 52, 6) : ctx.rect(bx, by, wl, 52);
    ctx.fill(); ctx.stroke();
    ctx.textBaseline = 'middle';
    ctx.fillStyle = col;
    ctx.fillText(l1, bx + 8, by + 14);
    ctx.fillStyle = '#c9d4e3';
    ctx.font = '500 11px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(l3, bx + 8, by + 30);
    ctx.fillText(l2, bx + 8, by + 44);
  }

  /* ---------- mira táctil (crosshair) ----------
     El dedo no apunta: empuja. La cruz es un cursor propio que se mueve con el
     desplazamiento del dedo —como el trackpad de una notebook— y se queda donde
     quedó, así se ve siempre y no importa dónde esté la mano. Un toque corto
     fija la coordenada de la cruz (no la del dedo). Dos dedos: zoom/desplazar. */
  const MIRA_GANANCIA = 1.5;   // cuánto avanza la cruz por píxel de dedo

  const mira = { activo: false, arrastrando: false, ignorar: false, punteros: 0,
                 x: null, y: null, valor: null, barra: null, ts: null,
                 t0: 0, fUltX: 0, fUltY: 0, movido: 0, consumido: 0, ancla: null };

  function fechaCorta(ts) {
    const d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: '2-digit' });
  }

  function limpiarMira() {
    mira.x = null; mira.y = null; mira.ancla = null;
    mira.valor = null; mira.barra = null; mira.ts = null;
    const cv = $('#miracv');
    if (cv) cv.hidden = true;
  }

  /** Alto del panel de velas: la cruz no debe irse al RSI (ahí el precio no existe). */
  function limitesVelas() {
    const cont = $('#chart');
    const alto = cont ? cont.clientHeight : 0;
    try {
      const p = chart.getDrawPaneById('candle_pane');
      const b = p && p._bounding;
      if (b && isFinite(b.top) && b.height > 0) return { top: b.top, bottom: b.top + b.height };
    } catch (_) { /* sin pane: vale todo el alto */ }
    return { top: 0, bottom: alto };
  }

  /** Lleva la cruz a un píxel del gráfico y recalcula precio y fecha. */
  function fijarMira(px, py) {
    const cont = $('#chart');
    if (!cont) return false;
    const w = cont.clientWidth;
    const lim = limitesVelas();
    const x = Math.max(0, Math.min(w - 1, px));
    const y = Math.max(lim.top + 1, Math.min(lim.bottom - 1, py));
    const p = puntoDesdePixel(x, y);
    if (!p) return false;
    mira.x = x; mira.y = y;
    mira.valor = p.valor; mira.barra = p.barra; mira.ts = p.ts;
    return true;
  }

  function dibujarMira() {
    const cv = $('#miracv'); const cont = $('#chart');
    if (!cv || !cont || mira.x == null) return;
    const w = cont.clientWidth, h = cont.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    cv.hidden = false;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const x = Math.max(0, Math.min(w, mira.x));
    const y = Math.max(0, Math.min(h, mira.y));
    ctx.strokeStyle = 'rgba(190,208,230,.55)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y + .5); ctx.lineTo(w, y + .5);
    ctx.moveTo(x + .5, 0); ctx.lineTo(x + .5, h);
    ctx.stroke();
    ctx.setLineDash([]);

    // el cursor
    ctx.fillStyle = 'rgba(240,185,11,.95)';
    ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(240,185,11,.35)';
    ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.stroke();

    // vista previa: desde el último punto fijado hasta el cursor
    const pendPrev = dibujoPendiente();
    if (pendPrev && mira.ancla) {
      const xa = ejeX(), ya = ejeY();
      const x1 = xa ? xa.convertToPixel(mira.ancla.barra) : NaN;
      const y1 = ya ? ya.convertToPixel(mira.ancla.valor) : NaN;
      if (isFinite(x1) && isFinite(y1)) {
        ctx.save();
        ctx.strokeStyle = 'rgba(74,158,255,.9)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([5, 4]);
        if (pendPrev.name === 'box') {
          const bx1 = Math.min(x1, x), bx2 = Math.max(x1, x);
          const by1 = Math.min(y1, y), by2 = Math.max(y1, y);
          ctx.fillStyle = 'rgba(74,158,255,.10)';
          ctx.fillRect(bx1, by1, bx2 - bx1, by2 - by1);
          ctx.strokeRect(bx1 + .5, by1 + .5, bx2 - bx1, by2 - by1);
        } else {
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x, y); ctx.stroke();
        }
        ctx.restore();
        // ancla ya fijada
        ctx.fillStyle = 'rgba(74,158,255,.95)';
        ctx.beginPath(); ctx.arc(x1, y1, 3, 0, Math.PI * 2); ctx.fill();
      }
    }

    ctx.textBaseline = 'middle';

    // etiqueta de precio pegada al eje derecho
    if (mira.valor != null && isFinite(mira.valor)) {
      const txt = fmt(mira.valor, 2);
      ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
      const bw = ctx.measureText(txt).width + 10, bh = 18;
      const bx = w - bw, by = Math.max(0, Math.min(h - bh, y - bh / 2));
      ctx.fillStyle = '#26374f';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 3); else ctx.rect(bx, by, bw, bh);
      ctx.fill();
      ctx.fillStyle = '#e6edf7';
      ctx.textAlign = 'left';
      ctx.fillText(txt, bx + 5, by + bh / 2 + 1);
    }

    // etiqueta de fecha pegada al pie
    if (mira.ts != null) {
      const txt = fechaCorta(mira.ts);
      ctx.font = '500 11px ui-sans-serif, system-ui, sans-serif';
      const bw = ctx.measureText(txt).width + 12, bh = 18;
      const bx = Math.max(0, Math.min(w - bw, x - bw / 2));
      const by = h - bh;
      ctx.fillStyle = '#26374f';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 3); else ctx.rect(bx, by, bw, bh);
      ctx.fill();
      ctx.fillStyle = '#e6edf7';
      ctx.textAlign = 'center';
      ctx.fillText(txt, bx + bw / 2, by + bh / 2 + 1);
      ctx.textAlign = 'left';
    }

    // si hay un dibujo a medio hacer, decir qué punto falta
    const pend = dibujoPendiente();
    if (pend) {
      const txt = `tocá para fijar el punto ${pend.pts.length + 1} de ${pend.need}`;
      ctx.font = '500 11px ui-sans-serif, system-ui, sans-serif';
      const bw = ctx.measureText(txt).width + 14;
      ctx.fillStyle = 'rgba(12,21,36,.92)';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(8, 8, bw, 20, 4); else ctx.rect(8, 8, bw, 20);
      ctx.fill();
      ctx.fillStyle = '#f0b90b';
      ctx.fillText(txt, 15, 19);
    }
  }

  /** Dibujo recién creado que todavía no tiene todos sus puntos. */
  function dibujoPendiente() {
    if (!chart) return null;
    for (let i = state.order.length - 1; i >= 0; i--) {
      const id = state.order[i];
      let ov = null;
      try { ov = chart.getOverlayById(id); } catch (_) { ov = null; }
      if (!ov) continue;
      const need = ov.totalStep && ov.totalStep > 1 ? ov.totalStep - 1 : 1;
      const pts = Array.isArray(ov.points) ? ov.points : [];
      if (pts.length < need) return { id, need, pts, name: ov.name };
      break;   // sólo el último dibujo puede estar a medias
    }
    return null;
  }

  /** Imán aplicado a mano: pega al OHLC más cercano si está cerca en píxeles. */
  function imantar(valor, barra) {
    if (state.iman === 'normal') return valor;
    const lista = chart.getDataList();
    const b = lista[barra];
    const ya = ejeY();
    if (!b || !ya) return valor;
    const yv = ya.convertToPixel(valor);
    let mejor = valor, dmin = Infinity;
    for (const c of [b.open, b.high, b.low, b.close]) {
      if (!isFinite(c)) continue;
      const d = Math.abs(ya.convertToPixel(c) - yv);
      if (d < dmin) { dmin = d; mejor = c; }
    }
    const limite = state.iman === 'strong_magnet' ? Infinity : 12;
    return dmin <= limite ? mejor : valor;
  }

  function colocarPunto() {
    if (mira.valor == null || mira.ts == null) return false;
    const pend = dibujoPendiente();
    if (!pend) return false;   // sin herramienta armada la cruz sólo informa
    const valor = imantar(mira.valor, mira.barra);
    const puntos = pend.pts.concat([{ timestamp: mira.ts, value: valor }]);
    try {
      chart.overrideOverlay({ id: pend.id, points: puntos });
    } catch (e) {
      setStatus('no pude fijar el punto: ' + e.message, true);
      return false;
    }
    mira.ancla = { barra: mira.barra, valor };   // de acá sale la vista previa
    if (puntos.length >= pend.need) {
      // Se rearma como overlay terminado: klinecharts descarta al empezar otro
      // dibujo cualquier overlay que haya quedado marcado "en curso", y por eso
      // el dibujo anterior desaparecía al elegir la herramienta siguiente.
      let ov = null;
      try { ov = chart.getOverlayById(pend.id); } catch (_) {}
      const datos = ov ? {
        name: ov.name, points: puntos, styles: ov.styles || undefined,
        lock: !!ov.lock, visible: ov.visible !== false, zLevel: ov.zLevel, mode: ov.mode,
      } : null;
      if (datos) {
        try { chart.removeOverlay({ id: pend.id }); } catch (_) {}
        state.order = state.order.filter((x) => x !== pend.id);
        createDrawing(datos.name, datos);
      }
      mira.ancla = null;
      setStatus('dibujo listo ✓');
      queueSave();
      actualizarHistorial();
      activarMira(false);   // el dedo vuelve a desplazar el gráfico
    } else {
      setStatus(`punto ${puntos.length} de ${pend.need} — mové el cursor y tocá el siguiente`);
      dibujarMira();
    }
    return true;
  }

  function esTactil() {
    return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  }

  function mostrarCancelar(on) {
    const b = $('#miraX');
    if (b) b.hidden = !on;
  }

  function activarMira(on, callar) {
    mira.activo = !!on;
    const c = $('#chart');
    if (c) c.classList.toggle('mirando', mira.activo);
    if (!mira.activo) { limpiarMira(); mostrarCancelar(false); return; }
    mira.arrastrando = false; mira.ignorar = false;
    // aparece ya en el centro del panel: si no hay que tantear dónde está
    if (mira.x == null) {
      const cont = $('#chart');
      const lim = limitesVelas();
      if (cont) fijarMira(cont.clientWidth / 2, (lim.top + lim.bottom) / 2);
      dibujarMira();
    }
    if (!callar) setStatus('arrastrá el dedo para mover el cursor, tocá para fijar el punto');
  }

  /** Sale del dibujo: borra el que quedó a medias y apaga el cursor. */
  function cancelarDibujo() {
    const pend = dibujoPendiente();
    if (pend) { try { chart.removeOverlay({ id: pend.id }); } catch (_) {} }
    activarMira(false);
    setStatus('dibujo cancelado');
  }

  function bindMira() {
    const cont = $('#chart');
    if (!cont) return;

    activarMira(false, true);   // se prende al elegir una herramienta de dibujo

    const bx = $('#miraX');
    if (bx) bx.addEventListener('click', cancelarDibujo);

    const enChart = (ev) => {
      const r = cont.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };

    cont.addEventListener('pointerdown', (ev) => {
      mira.punteros++;
      if (mira.punteros > 1) {          // segundo dedo: zoom/desplazamiento de la librería
        mira.ignorar = true;
        mira.arrastrando = false;
        return;
      }
      if (!mira.activo || regla.activo) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault(); ev.stopPropagation();
      const f = enChart(ev);
      mira.arrastrando = true; mira.ignorar = false;
      mira.t0 = Date.now(); mira.movido = 0;
      mira.fUltX = f.x; mira.fUltY = f.y;
      if (mira.x == null) fijarMira(f.x, f.y);   // primera vez: nace donde apoyás
      if (cont.setPointerCapture) { try { cont.setPointerCapture(ev.pointerId); } catch (_) {} }
      dibujarMira();
    }, true);

    cont.addEventListener('pointermove', (ev) => {
      if (!mira.activo || !mira.arrastrando || mira.ignorar) return;
      ev.preventDefault(); ev.stopPropagation();
      const f = enChart(ev);
      const dx = (f.x - mira.fUltX) * MIRA_GANANCIA;
      const dy = (f.y - mira.fUltY) * MIRA_GANANCIA;
      mira.fUltX = f.x; mira.fUltY = f.y;
      mira.movido += Math.abs(dx) + Math.abs(dy);
      fijarMira(mira.x + dx, mira.y + dy);
      dibujarMira();
    }, true);

    // el click sintético que sigue al toque lo consume la mira: si no, la
    // librería selecciona el dibujo de abajo y abre el editor en el celular
    cont.addEventListener('click', (ev) => {
      if (mira.activo && Date.now() - (mira.consumido || 0) < 600) {
        ev.preventDefault(); ev.stopPropagation();
      }
    }, true);

    const soltar = (ev) => {
      if (mira.punteros > 0) mira.punteros--;
      if (!mira.arrastrando) { if (mira.punteros === 0) mira.ignorar = false; return; }
      mira.arrastrando = false;
      // el pointerup nuestro tampoco sigue viaje: si llega a la librería,
      // selecciona el dibujo de abajo y abre el editor en medio de la pantalla
      if (mira.activo && ev) { ev.preventDefault(); ev.stopPropagation(); }
      if (ev && ev.pointerId != null && cont.releasePointerCapture) {
        try { cont.releasePointerCapture(ev.pointerId); } catch (_) {}
      }
      const dt = Date.now() - mira.t0;
      if (mira.punteros === 0) mira.ignorar = false;
      // toque corto sin arrastre = "fijar la coordenada donde está la cruz"
      if (mira.movido < 12 && dt < 700) { mira.consumido = Date.now(); colocarPunto(); }
    };
    cont.addEventListener('pointerup', soltar, true);
    cont.addEventListener('pointercancel', soltar, true);

    // La librería también escucha eventos táctiles crudos (touchstart/touchmove):
    // si el toque le llega, selecciona el dibujo y abre el editor. Con la mira
    // activa el dedo es del cursor, así que esos eventos no siguen viaje.
    // (Sin preventDefault: el pointer sigue vivo y es el que usamos nosotros.)
    for (const tipo of ['touchstart', 'touchmove', 'touchend']) {
      cont.addEventListener(tipo, (ev) => {
        if (!mira.activo || regla.activo) return;
        if (ev.touches && ev.touches.length > 1) return;   // dos dedos: que zoomée la librería
        ev.stopPropagation();
      }, { capture: true, passive: true });
    }

    // al cambiar el tamaño o el zoom, la cruz queda en un precio que ya no existe
    window.addEventListener('resize', () => { if (mira.x != null) limpiarMira(); });
  }

  function activarRegla(on) {
    regla.activo = on;
    const b = $('#medir'), c = $('#chart');
    if (b) b.classList.toggle('on', on);
    if (c) c.classList.toggle('reglando', on);
    if (!on) limpiarRegla();
    else { limpiarRegla(); setStatus('regla: arrastrá de un punto a otro (Esc para salir)'); }
  }

  function bindRegla() {
    const cont = $('#chart');
    if (!cont) return;
    // Al volver a la pestaña, si el costo quedó sin cargar (servidor reiniciando
    // cuando se abrió), se reintenta solo: no hay que recargar a mano.
    window.addEventListener('focus', () => {
      if (!state.costo && state.ops && state.ops.length) cargarCosto(1);
    });

    // captura en fase de captura: la regla gana antes que el arrastre del gráfico
    cont.addEventListener('pointerdown', (ev) => {
      if (!regla.activo || ev.button !== 0) return;
      ev.preventDefault(); ev.stopPropagation();
      const p = puntoDesdeEvento(ev);
      if (!p) return;
      regla.arrastrando = true;
      regla.a = p; regla.b = p;
      cont.setPointerCapture && cont.setPointerCapture(ev.pointerId);
      dibujarRegla();
    }, true);

    cont.addEventListener('pointermove', (ev) => {
      if (!regla.activo || !regla.arrastrando) return;
      ev.preventDefault(); ev.stopPropagation();
      const p = puntoDesdeEvento(ev);
      if (!p) return;
      regla.b = p;
      dibujarRegla();
    }, true);

    const soltar = (ev) => {
      if (!regla.arrastrando) return;
      regla.arrastrando = false;
      if (ev && ev.pointerId != null && cont.releasePointerCapture) {
        try { cont.releasePointerCapture(ev.pointerId); } catch (_) {}
      }
      if (regla.a && regla.b && regla.a.px === regla.b.px && regla.a.py === regla.b.py) limpiarRegla();
    };
    cont.addEventListener('pointerup', soltar, true);
    cont.addEventListener('pointercancel', soltar, true);

    const btn = $('#medir');
    if (btn) btn.addEventListener('click', () => activarRegla(!regla.activo));

    ['#shot', '#shot-top'].forEach((sel) => {
      const b = $(sel);
      if (b) b.addEventListener('click', capturarGrafico);
    });

    const cmp = $('#comparar');
    if (cmp) cmp.addEventListener('click', () => activarCompara(!state.comparar));
    const selRef = $('#ref');
    if (selRef) {
      selRef.value = state.ref;
      selRef.addEventListener('change', async (e) => {
        state.ref = e.target.value;
        try { localStorage.setItem('visor.ref', state.ref); } catch (_) {}
        await cargarRef();
        try { chart.resize(); } catch (_) {}
      });
    }
  }

  /* ---------- comparación contra un benchmark ----------
     Las dos series se normalizan a 100 en la primera vela visible, así se
     comparan dos precios distintos sin que la escala importe. */
  async function cargarRef() {
    if (!state.comparar) return;
    try {
      const intradia = state.tf === '1h' || state.tf === '3h' || state.tf === '5m' || state.tf === '15m';
      const pedir = intradia ? state.range : (RANGO_DESCARGA[state.range] || state.range);
      const d = await api.bars(state.ref, pedir, state.tf);
      state.refBars = (d && d.bars) || [];
      state.refIdx = null;
      try { chart.resize(); } catch (_) {}
    } catch (_) {
      state.refBars = [];
      state.refIdx = null;
    }
  }

  async function activarCompara(on) {
    state.comparar = !!on;
    const b = $('#comparar');
    if (b) b.classList.toggle('on', state.comparar);
    if (state.comparar) await cargarRef();
    try { chart.resize(); } catch (_) {}
  }

  /* ---------- captura del gráfico ---------- */
  async function capturarGrafico() {
    if (!chart) return;
    const b = $('#shot');
    try {
      const fondo = getComputedStyle(document.body).backgroundColor || '#0d1420';
      const url = chart.getConvertPictureUrl(true, 'png', fondo);
      if (!url) throw new Error('la lib no devolvió imagen');
      const img = new Image();
      img.src = url;
      await img.decode();

      const pie = 30;
      const cv = document.createElement('canvas');
      cv.width = img.width;
      cv.height = img.height + Math.round(pie * (img.width / 1280));
      const ctx = cv.getContext('2d');
      ctx.fillStyle = fondo;
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0);

      const k = cv.width / 1280;                       // escala del pie
      const y = img.height + Math.round(12 * k);
      const precio = state.ultimoCierre;
      ctx.font = `600 ${Math.round(12 * k)}px ui-sans-serif, system-ui, sans-serif`;
      ctx.fillStyle = '#e6edf7';
      ctx.textBaseline = 'middle';
      // el PPC va impreso en el pie: si la línea no se ve (apagada o fuera de
      // escala) el número sigue estando en la imagen.
      let piePPC = '';
      if (state.costo && state.costo.costo > 0) {
        const d = precio > 0 ? (precio / state.costo.costo - 1) * 100 : null;
        piePPC = `   ·   PPC ${fmt(state.costo.costo, 2)}${d != null ? ` (${d >= 0 ? '+' : ''}${fmt(d, 1)}%)` : ''}`;
      }
      ctx.fillText(`${state.symbol}  ${precio != null ? fmt(precio, 2) : ''}${piePPC}`, Math.round(12 * k), y + Math.round(2 * k));
      ctx.font = `500 ${Math.round(11 * k)}px ui-sans-serif, system-ui, sans-serif`;
      ctx.fillStyle = '#8b98ab';
      const hoy = new Date().toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      ctx.textAlign = 'right';
      ctx.fillText(`${state.range} · velas de ${tfLabel(state.tf)} · ${hoy} · Visor v1.1`, cv.width - Math.round(12 * k), y + Math.round(2 * k));
      ctx.textAlign = 'left';

      const data = cv.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = data;
      const fecha = new Date().toISOString().slice(0, 10);
      a.download = `${state.symbol}-${state.range}-${fecha}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setStatus('captura guardada ✓');
      if (b) { b.classList.add('on'); setTimeout(() => b.classList.remove('on'), 600); }
    } catch (e) {
      setStatus('no pude capturar: ' + e.message, true);
    }
  }

  /* ---------- deshacer / rehacer ---------- */
  // guarda todo lo necesario para volver a crear el dibujo tal cual estaba
  function specDeOverlay(id) {
    let ov = null;
    try { ov = chart.getOverlayById(id); } catch (_) { return null; }
    if (!ov || !Array.isArray(ov.points) || !ov.points.length) return null;
    const pts = [];
    for (const p of ov.points) {
      if (!p || p.timestamp == null || p.value == null) return null;
      pts.push({ timestamp: p.timestamp, value: p.value });
    }
    return {
      name: ov.name, points: pts, styles: ov.styles || undefined,
      lock: !!ov.lock, visible: ov.visible !== false, zLevel: ov.zLevel,
    };
  }

  /* ---------- historial de acciones ----------
     Antes: deshacer sacaba el ÚLTIMO dibujo creado y rehacer lo volvía a
     poner. Si movías o estirabas un dibujo existente no había forma de
     volver atrás. Ahora cada acción es una entrada:

       crear   {id}                    nació un dibujo
       borrar  {id, spec}              se eliminó (spec = cómo era)
       mover   {id, antes, despues}     cambió de lugar, forma, color o bloqueo

     Deshacer aplica el inverso y pasa la entrada a la pila de rehacer. */
  const HIST = { hechos: [], deshechos: [] };

  function registrar(tipo, datos) {
    if (state.historialAplicando) return;
    HIST.hechos.push(Object.assign({ tipo }, datos));
    // 100 es más que suficiente para una sesión de dibujo y no crece sin fin
    if (HIST.hechos.length > 100) HIST.hechos.shift();
    HIST.deshechos.length = 0;
    actualizarHistorial();
  }

  function actualizarHistorial() {
    const u = $('#undo'), r = $('#redo');
    if (u) u.disabled = HIST.hechos.length === 0;
    if (r) r.disabled = HIST.deshechos.length === 0;
  }

  // Reemplaza el contenido de un dibujo existente sin cambiarle el id.
  function aplicarSpec(id, spec) {
    if (!spec) return false;
    let ov = null;
    try { ov = chart.getOverlayById(id); } catch (_) { ov = null; }
    if (!ov) return false;   // ya no existe: lo resuelve el que llama
    try {
      chart.overrideOverlay({
        id,
        points: spec.points,
        styles: spec.styles || {},
        visible: spec.visible !== false,
      });
      return true;
    } catch (_) { return false; }
  }

  function recrearDibujo(spec) {
    if (!spec) return null;
    let nuevo = null;
    state.historialAplicando = true;
    try { nuevo = createDrawing(spec.name, spec); } finally { state.historialAplicando = false; }
    return nuevo;
  }

  function quitarDibujo(id) {
    state.specBorrado = specDeOverlay(id);
    state.historialAplicando = true;
    try { chart.removeOverlay(id); } catch (_) {}
    state.historialAplicando = false;
    state.specBorrado = null;
    state.order = state.order.filter((x) => x !== id);
    if (state.selectedId === id) state.selectedId = null;
  }

  function deshacer() {
    const e = HIST.hechos.pop();
    if (!e) return false;
    state.historialAplicando = true;
    try {
      if (e.tipo === 'crear') {
        const spec = specDeOverlay(e.id);
        quitarDibujo(e.id);
        HIST.deshechos.push({ tipo: 'crear', id: e.id, spec });
      } else if (e.tipo === 'borrar') {
        const nuevo = recrearDibujo(e.spec);
        HIST.deshechos.push({ tipo: 'borrar', id: nuevo || e.id, spec: e.spec });
      } else if (e.tipo === 'mover') {
        if (aplicarSpec(e.id, e.antes)) {
          HIST.deshechos.push(e);
        } else {   // el dibujo ya no está: se deshace como creación
          const nuevo = recrearDibujo(e.antes);
          HIST.deshechos.push({ tipo: 'borrar', id: nuevo, spec: e.antes });
        }
      }
    } finally { state.historialAplicando = false; }
    soloEsteEditable(state.selectedId || null);
    actualizarHistorial();
    queueSave();
    return true;
  }

  function rehacer() {
    const e = HIST.deshechos.pop();
    if (!e) return false;
    state.historialAplicando = true;
    try {
      if (e.tipo === 'crear') {
        const nuevo = recrearDibujo(e.spec);
        HIST.hechos.push({ tipo: 'crear', id: nuevo, spec: e.spec });
      } else if (e.tipo === 'borrar') {
        quitarDibujo(e.id);
        HIST.hechos.push(e);
      } else if (e.tipo === 'mover') {
        if (aplicarSpec(e.id, e.despues)) HIST.hechos.push(e);
      }
    } finally { state.historialAplicando = false; }
    soloEsteEditable(state.selectedId || null);
    actualizarHistorial();
    queueSave();
    return true;
  }

  // ── menús desplegables de la barra ─────────────────────────────────────
  function bindMenus() {
    const menus = [...document.querySelectorAll('.menu[data-menu]')];
    const cerrarTodos = (menos) => {
      menus.forEach((m) => {
        if (m === menos) return;
        m.classList.remove('abierto');
        const b = m.querySelector('.menu-btn');
        const pop = m.querySelector('.menu-pop');
        if (b) b.setAttribute('aria-expanded', 'false');
        if (pop) pop.hidden = true;
      });
    };
    menus.forEach((m) => {
      const btn = m.querySelector('.menu-btn');
      const pop = m.querySelector('.menu-pop');
      if (!btn || !pop) return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const abrir = pop.hidden;
        cerrarTodos(m);
        pop.hidden = !abrir;
        m.classList.toggle('abierto', abrir);
        btn.setAttribute('aria-expanded', String(abrir));
      });
      // un clic adentro no cierra, salvo que sea una herramienta de dibujo
      pop.addEventListener('click', (e) => {
        const esDibujo = e.target.closest('.tool[data-overlay]');
        if (esDibujo) {
          pop.hidden = true;
          m.classList.remove('abierto');
          btn.setAttribute('aria-expanded', 'false');
        }
      });
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu[data-menu]')) cerrarTodos(null);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') cerrarTodos(null);
    });
    // marca el menú que tiene algo activo (herramienta armada o indicador prendido)
    const marcar = () => {
      menus.forEach((m) => {
        const hayArmed = !!m.querySelector('.tool.armed');
        m.classList.toggle('tiene-activo', hayArmed);
      });
    };
    new MutationObserver(marcar).observe(document.querySelector('.toolbar'), {
      subtree: true, attributes: true, attributeFilter: ['class'],
    });
    marcar();
  }

  /* ---------- historia infinita hacia la izquierda ----------
     Al arrastrar el gráfico hasta el borde izquierdo se pide el tramo siguiente
     (1A → 2A → 5A → MAX) sin cambiar el rango elegido, y se mantiene la vista
     donde estaba. Cuando ya no queda nada más atrás se marca el inicio. */
  const ORDEN_CARGA = ['3M', '6M', '1A', '2A', '5A', 'MAX'];
  let ampliando = false;

  function bucketSiguiente(actual) {
    const i = ORDEN_CARGA.indexOf(actual);
    if (i < 0) return null;
    return i < ORDEN_CARGA.length - 1 ? ORDEN_CARGA[i + 1] : null;
  }

  async function ampliarHistorial() {
    if (!chart || ampliando) return false;
    let v = null;
    try { v = chart.getVisibleRange(); } catch (_) { return false; }
    if (!v || !(v.from <= 3)) return false;
    const sig = bucketSiguiente(state.cargado || RANGO_DESCARGA[state.range] || state.range);
    if (!sig) return false;
    const antes = chart.getDataList().length;
    ampliando = true;
    setStatus('trayendo más historia…');
    try {
      const data = await api.bars(state.symbol, sig, state.tf);
      const nuevas = data && Array.isArray(data.bars) ? data.bars : [];
      if (!nuevas.length || nuevas.length <= antes) { state.cargado = sig; return false; }
      const agregadas = nuevas.length - antes;
      chart.applyNewData(nuevas);
      state.cargado = sig;
      // mismo tramo a la vista, corrido lo que se agregó a la izquierda
      try { chart.scrollToDataIndex(Math.min(nuevas.length - 1, v.to + agregadas)); } catch (_) {}
      const desde = new Date(nuevas[0].timestamp).toLocaleDateString('es-AR', { month: '2-digit', year: 'numeric' });
      setStatus(`${nuevas.length} velas de ${tfLabel(state.tf)} · desde ${desde} · ${state.range}`);
      return true;
    } catch (e) {
      console.warn('ampliar historial:', e.message);
      return false;
    } finally {
      ampliando = false;
      guardarVista();
    }
  }

  /** Si el arrastre se pasa del primer dato, deja el papel pegado al borde izquierdo
      (sin franja vacía) en vez de mandar las velas al extremo derecho. */
  function clampIzquierda() {
    if (!chart) return;
    let v = null;
    try { v = chart.getVisibleRange(); } catch (_) { return; }
    if (!v || v.from > 0) return;
    const size = (chart.getSize && chart.getSize()) || { width: 800 };
    const bar = Number(chart.getBarSpace()) || 4;
    const n = Math.max(1, Math.floor((size.width - 70) / bar));
    if (v.to >= n - 2) return;
    try { chart.scrollToDataIndex(n - 1); } catch (_) {}
  }

  /** Después de un zoom hay que revisar si la vista se pasó del primer dato.
      El arrastre dispara onScroll, pero cambiar el ancho de barra no: por eso al
      alejar quedaba una franja vacía a la izquierda hasta mover el gráfico. */
  let tRellenoZoom = 0;
  function rellenarTrasZoom() {
    tokenZoom++;                    // frenar cualquier reencuadre pendiente
    clearTimeout(tRellenoZoom);
    tRellenoZoom = setTimeout(async () => {
      for (let i = 0; i < 4; i++) {
        // si otra carga está en vuelo, esperarla en vez de abandonar
        while (ampliando) await new Promise((r) => setTimeout(r, 200));
        const antes = chart && chart.getDataList ? chart.getDataList().length : 0;
        const ok = await ampliarHistorial();
        if (!ok) break;
        // applyNewData rearma el gráfico: esperar a que quede listo
        await new Promise((r) => setTimeout(r, 250));
        const despues = chart.getDataList().length;
        if (despues <= antes) break;
        const v = chart.getVisibleRange();
        if (v && v.from > 3) return;
      }
      clampIzquierda();
      guardarVista();
    }, 180);
  }

  /** Cartel de "acá empieza la historia" cuando ya no hay más velas atrás. */
  function pintarInicioHistoria(ctx, lista, bounding, xAxis) {
    if (!lista.length || state.cargado !== 'MAX') return;
    const x = xAxis.convertToPixel(0);
    if (!isFinite(x) || x < bounding.left - 4 || x > bounding.left + bounding.width) return;
    const fecha = new Date(lista[0].timestamp)
      .toLocaleDateString('es-AR', { month: '2-digit', year: 'numeric' });
    const txt = `inicio ${fecha}`;
    ctx.save();
    ctx.strokeStyle = 'rgba(138,160,190,.5)';
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + .5, bounding.top + 4);
    ctx.lineTo(Math.round(x) + .5, bounding.top + bounding.height - 4);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
    const ancho = ctx.measureText(txt).width + 12;
    const bx = Math.max(bounding.left + 2, Math.min(x + 4, bounding.left + bounding.width - ancho - 2));
    const by = bounding.top + bounding.height - 22;
    ctx.fillStyle = 'rgba(16,26,44,.92)';
    ctx.strokeStyle = 'rgba(138,160,190,.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx + .5, by + .5, ancho, 16, 4);
    else ctx.rect(bx + .5, by + .5, ancho, 16);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#9fb2cc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, bx + 6, by + 8.5);
    ctx.restore();
  }

  function bindVista() {
    const zi = $('#btn-zoom-in'), zo = $('#btn-zoom-out'), zr = $('#btn-zoom-reset');
    if (zi) zi.addEventListener('click', () => zoomVista(1.25));
    if (zo) zo.addEventListener('click', () => zoomVista(0.8));
    if (zr) zr.addEventListener('click', resetVista);
    const cv = document.getElementById('chart');
    if (cv) {
      // doble clic sobre el gráfico = volver a la vista del período
      cv.addEventListener('dblclick', (e) => {
        if (mira.activo) return;          // dibujando, el doble clic es del dibujo
        e.preventDefault();
        resetVista();
      });
      // cuando soltás el arrastre, la vista queda guardada para este ticker
      cv.addEventListener('pointerup', () => {
        if (mira.activo) return;
        guardarVista();
        clampIzquierda();
        ampliarHistorial();
      });
    }
    // rueda/pellizco que deja la vista pegada al borde izquierdo
    let tAmpliar = 0;
    try {
      chart.subscribeAction('onScroll', () => {
        clearTimeout(tAmpliar);
        tAmpliar = setTimeout(() => { clampIzquierda(); ampliarHistorial(); }, 350);
      });
    } catch (_) {}
    window.addEventListener('beforeunload', guardarVista);
    document.addEventListener('visibilitychange', () => { if (document.hidden) guardarVista(); });
  }

  function bindUI() {
    bindPicker();
    bindRegla();
    bindMira();
    document.querySelectorAll('.tool[data-overlay]').forEach((b) =>
      b.addEventListener('click', () => armTool(b)));

    const bIman = $('#iman');
    if (bIman) {
      bIman.addEventListener('click', () => { cycleIman(); aplicarIman(true); });
      bIman.addEventListener('contextmenu', alternarImanFuerte);
    }
    const chip = $('#imanChip');
    if (chip) {
      chip.addEventListener('click', () => { cycleIman(); aplicarIman(true); });
      chip.addEventListener('contextmenu', alternarImanFuerte);
    }
    pintarImanChip();

    $('#undo').addEventListener('click', deshacer);
    $('#redo').addEventListener('click', rehacer);

    $('#clear').addEventListener('click', () => {
      if (!state.order.length) return;
      if (!confirm(`¿Borrar los ${state.order.length} dibujos de ${state.symbol}?`)) return;
      clearOverlays();
      HIST.hechos.length = 0;
      HIST.deshechos.length = 0;
      actualizarHistorial();
      queueSave();
    });

    $('#tMA').addEventListener('change', (e) => {
      if (e.target.checked) crearMedias();
      else quitarMedias();
    });

    $('#tRSI').addEventListener('change', (e) => {
      if (e.target.checked) crearRSI();
      else quitarRSI();
      setTimeout(aplicarAlturasPaneles, 40);
    });

    const tKon = $('#tKoncorde');
    if (tKon) {
      tKon.checked = state.koncorde;
      tKon.addEventListener('change', (e) => {
        state.koncorde = !!e.target.checked;
        try { localStorage.setItem('visor.konkorde', state.koncorde ? '1' : '0'); } catch (_) {}
        if (state.koncorde) crearKonkorde(); else quitarKonkorde();
        setTimeout(aplicarAlturasPaneles, 40);
      });
    }

    const tCcl = $('#tCCL');
    if (tCcl) {
      tCcl.checked = !!state.ccl;
      tCcl.addEventListener('change', (e) => {
        state.ccl = !!e.target.checked;
        try { localStorage.setItem('visor.ccl', state.ccl ? '1' : '0'); } catch (_) {}
        if (state.ccl) { crearCCL(); cargarCCL(); } else quitarCCL();
        setTimeout(aplicarAlturasPaneles, 40);
      });
    }

    const tMacd = $('#tMacd');
    if (tMacd) {
      tMacd.checked = state.macd;
      tMacd.addEventListener('change', (e) => {
        state.macd = !!e.target.checked;
        try { localStorage.setItem('visor.macd', state.macd ? '1' : '0'); } catch (_) {}
        if (state.macd) crearMACD(); else quitarMACD();
        setTimeout(aplicarAlturasPaneles, 40);
      });
    }

    const leyenda = $('#leyendaPatrones');
    const menuPatrones = $('#menuPatrones');
    const verLeyenda = () => {
      if (!leyenda) return;
      // la leyenda ya no ocupa una franja: vive en el desplegable "?" del header
      if (menuPatrones) menuPatrones.hidden = !state.patrones;
      // sin el panel de Konkorde no hay nada que detectar: que se sepa
      const ult = document.getElementById('patronUltimo');
      if (ult && state.patrones && !panelTiene('konkorde_pane', 'KONKORDE')) {
        ult.textContent = 'prendé Konkorde para verlos';
      }
    };
    verLeyenda();

    const tPat = $('#tPatrones');
    if (tPat) {
      tPat.checked = state.patrones;
      tPat.addEventListener('change', (e) => {
        state.patrones = !!e.target.checked;
        try { localStorage.setItem('visor.patrones', state.patrones ? '1' : '0'); } catch (_) {}
        // sin Konkorde no hay patrones: al prenderlos lo prendemos también
        if (state.patrones && !panelTiene('konkorde_pane', 'KONKORDE')) {
          state.koncorde = true;
          if (tKon) tKon.checked = true;
          try { localStorage.setItem('visor.koncorde', '1'); } catch (_) {}
          crearKonkorde();
        }
        pintarPatrones._src = null;
        verLeyenda();
        try { chart.resize(); } catch (_) {}
      });
    }

    const tOp = $('#tOps');
    if (tOp) {
      tOp.checked = state.mostrarOps;
      tOp.addEventListener('change', (e) => {
        state.mostrarOps = !!e.target.checked;
        try { localStorage.setItem('visor.ops', state.mostrarOps ? '1' : '0'); } catch (_) {}
        try { chart.resize(); } catch (_) {}
      });
    }

    const tCosto = $('#tCosto');
    if (tCosto) {
      tCosto.checked = state.mostrarCosto;
      tCosto.addEventListener('change', (e) => {
        state.mostrarCosto = !!e.target.checked;
        try { localStorage.setItem('visor.costo', state.mostrarCosto ? '1' : '0'); } catch (_) {}
        try { chart.resize(); } catch (_) {}
      });
    }

    const tEarn = $('#tEarnings');
    if (tEarn) {
      tEarn.checked = state.mostrarEarnings;
      tEarn.addEventListener('change', (e) => {
        state.mostrarEarnings = !!e.target.checked;
        try { localStorage.setItem('visor.earnings', state.mostrarEarnings ? '1' : '0'); } catch (_) {}
        try { chart.resize(); } catch (_) {}
      });
    }

    const tSen = $('#tSenales');
    if (tSen) {
      tSen.checked = state.senalesRSI;
      tSen.addEventListener('change', (e) => {
        state.senalesRSI = !!e.target.checked;
        try { localStorage.setItem('visor.senales', state.senalesRSI ? '1' : '0'); } catch (_) {}
        // el draw del indicador se reevalúa al redibujar
        try { chart.resize(); } catch (_) {}
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (state.selectedId) {
          e.preventDefault();
          state.specBorrado = specDeOverlay(state.selectedId);
          chart.removeOverlay(state.selectedId);
          queueSave();
        }
      }
    });

    window.addEventListener('resize', () => { if (chart) chart.resize(); });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => { if (chart) chart.resize(); });
    }
    // el contenedor cambia de alto al acomodarse el layout móvil: reajustar siempre
    if (window.ResizeObserver) {
      let rid = null;
      const ro = new ResizeObserver(() => {
        if (rid) cancelAnimationFrame(rid);
        rid = requestAnimationFrame(() => { try { chart && chart.resize(); } catch (_) {} });
      });
      ro.observe(document.getElementById('chart'));
    }
    window.addEventListener('beforeunload', () => {
      // intento best-effort (fetch keepalive)
      try {
        salvagePending();
        const overlays = serializeOverlays();
        fetch(`/api/drawings?symbol=${encodeURIComponent(state.symbol)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ overlays }),
          keepalive: true,
        });
      } catch (_) {}
    });
  }

  /* ---------- RSI propio: 5, 14 y 21 + niveles 20/30/70/80 ---------- */
  // Colores por figura (en el mismo orden de `figures`)
  const linea = (color, extra = {}) => Object.assign(
    { color, style: 'solid', dashedValue: [0, 0], size: 1, smooth: false },
    extra
  );
  const RSI_COLORES = [
    linea('#2962ff'),                                                // RSI 5
    linea('#ff9800'),                                                // RSI 14
    linea('#ab47bc'),                                                // RSI 21
    linea('#ffd600', { style: 'dashed', dashedValue: [4, 4] }),       // 30
    linea('#ffd600', { style: 'dashed', dashedValue: [4, 4] }),       // 70
    linea('#ef5350'),                                                // 20
    linea('#ef5350'),                                                // 80
    // 10 y 90 sólo sostienen la escala 0-100: la librería no conoce "noLine",
    // así que van con alfa 0 (se dibujan invisibles, sin pintar nada).
    linea('rgba(0,0,0,0)'),                                          // 10
    linea('rgba(0,0,0,0)'),                                          // 90
  ];

  /** RSI clásico (suavizado de Wilder), igual al de cualquier plataforma. */
  function calcularRSI(cierres, periodo) {
    const out = new Array(cierres.length).fill(null);
    if (cierres.length <= periodo) return out;
    let gan = 0, per = 0;
    for (let i = 1; i <= periodo; i++) {
      const d = cierres[i] - cierres[i - 1];
      if (d >= 0) gan += d; else per -= d;
    }
    let pg = gan / periodo, pp = per / periodo;
    const valor = () => (pp === 0 ? 100 : 100 - 100 / (1 + pg / pp));
    out[periodo] = valor();
    for (let i = periodo + 1; i < cierres.length; i++) {
      const d = cierres[i] - cierres[i - 1];
      pg = (pg * (periodo - 1) + Math.max(d, 0)) / periodo;
      pp = (pp * (periodo - 1) + Math.max(-d, 0)) / periodo;
      out[i] = valor();
    }
    return out;
  }

  /* Carteles BULL / BEAR sobre el panel del RSI (criterio de diseño, 2026-12-01):
     BULL cuando RSI5 < 25 y RSI14 < 30; BEAR cuando RSI5 > 75 y RSI14 > 70.
     Se marca solo el barrido donde la condición APARECE (barra anterior no la
     cumplía), que es lo que hace legible una señal; si no, quedaría una mancha
     de carteles durante toda la caída.
     El draw del indicador devuelve false para que las tres líneas del RSI se
     dibujen igual después de los carteles. */
  const SENALES = {
    bull: { rsi5: 25, rsi14: 30 },
    bear: { rsi5: 75, rsi14: 70 },
  };

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  const COLOR_BULL = '#2f9e44';
  const COLOR_BEAR = '#d93f3f';

  function dibujarSenalesRSI(ctx, resultado, visibleRange, bounding, xAxis, yAxis) {
    if (!state.senalesRSI) return;
    const desde = Math.max(1, visibleRange.from);
    const hasta = Math.min(resultado.length - 1, visibleRange.to);
    // los carteles van fuera de la zona 20-80: BEAR arriba de 80, BULL abajo de 20
    const y80 = yAxis ? yAxis.convertToPixel(80) : NaN;
    const y20 = yAxis ? yAxis.convertToPixel(20) : NaN;
    ctx.save();
    ctx.font = '600 9px -apple-system, system-ui, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let ultimoX = -1e9;
    for (let i = desde; i <= hasta; i++) {
      const r = resultado[i], a = resultado[i - 1];
      if (!r || !a) continue;
      const { rsi5: r5, rsi14: r14 } = r;
      const { rsi5: p5, rsi14: p14 } = a;
      if (!isFinite(r5) || !isFinite(r14) || !isFinite(p5) || !isFinite(p14)) continue;
      const bull = r5 < SENALES.bull.rsi5 && r14 < SENALES.bull.rsi14;
      const bullPrev = p5 < SENALES.bull.rsi5 && p14 < SENALES.bull.rsi14;
      const bear = r5 > SENALES.bear.rsi5 && r14 > SENALES.bear.rsi14;
      const bearPrev = p5 > SENALES.bear.rsi5 && p14 > SENALES.bear.rsi14;
      let texto = null, color = null, arriba = false;
      if (bull && !bullPrev) { texto = 'BULL'; color = COLOR_BULL; }
      else if (bear && !bearPrev) { texto = 'BEAR'; color = COLOR_BEAR; arriba = true; }
      if (!texto) continue;
      const x = xAxis.convertToPixel(i);
      if (!isFinite(x) || x < 0) continue;
      const w = ctx.measureText(texto).width + 8;
      const h = 12;
      if (x - w / 2 < ultimoX + 2) continue;   // no encimar carteles
      // OJO: el ctx del panel es local al panel; bounding.top es absoluto del
      // contenedor. Con top daba 762 en un canvas de 140 px y no se veía nada.
      // se apoya sobre el nivel 80 (BEAR) o cuelga del 20 (BULL), con el borde
      // libre a 2 px; si el eje no dio valor, cae al borde del panel como antes
      const yArriba = isFinite(y80) ? y80 - h / 2 - 2 : h / 2 + 4;
      const yAbajo = isFinite(y20) ? y20 + h / 2 + 2 : bounding.height - h / 2 - 6;
      const y = Math.max(h / 2 + 2, Math.min(bounding.height - h / 2 - 2, arriba ? yArriba : yAbajo));
      roundRectPath(ctx, x - w / 2, y - h / 2, w, h, 3);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(texto, x, y + 0.5);
      ultimoX = x + w / 2;
    }
    ctx.restore();
  }

  function registrarMACD() {
    if (!window.klinecharts || !klinecharts.registerIndicator) return;
    klinecharts.registerIndicator({
      name: 'MACD_PROPIO',
      shortName: 'MACD',
      calcParams: [12, 26, 9],
      precision: 2,
      figures: [
        { key: 'macd', title: 'MACD: ', type: 'line' },
        { key: 'senal', title: 'Señal: ', type: 'line' },
        { key: 'n0', title: '', type: 'line' },
      ],
      calc: (lista, ind) => {
        const cierres = lista.map((d) => d.close);
        const [p1, p2, p3] = ind.calcParams || [12, 26, 9];
        const e1 = calcularEMA(cierres, p1);
        const e2 = calcularEMA(cierres, p2);
        const macd = cierres.map((_, i) => (e1[i] == null || e2[i] == null ? null : e1[i] - e2[i]));
        const senal = calcularEMA(macd, p3);
        return lista.map((d, i) => ({
          macd: macd[i] == null ? undefined : macd[i],
          senal: senal[i] == null ? undefined : senal[i],
          n0: 0,
          hist: (macd[i] == null || senal[i] == null) ? undefined : macd[i] - senal[i],
        }));
      },
      styles: {
        lines: [
          { color: '#4a9eff', size: 1.4, style: 'solid', dashedValue: [0, 0], smooth: false },
          { color: '#e0a64a', size: 1.2, style: 'solid', dashedValue: [0, 0], smooth: false },
          { color: 'rgba(150,160,175,.45)', size: 1, style: 'dashed', dashedValue: [4, 4], smooth: false },
        ],
      },
      draw: ({ ctx, indicator: ind, visibleRange, bounding, xAxis, yAxis, barSpace }) => {
        const res = ind.result || [];
        const cero = yAxis.convertToPixel(0);
        if (!isFinite(cero)) return false;
        const desde = Math.max(0, visibleRange.from);
        const hasta = Math.min(res.length - 1, visibleRange.to);
        const ancho = Math.max(1, Math.round(barSpace.gapBar * 0.7));
        ctx.save();
        for (let i = desde; i <= hasta; i++) {
          const r = res[i];
          if (!r || r.hist == null || !isFinite(r.hist)) continue;
          const y = yAxis.convertToPixel(r.hist);
          if (!isFinite(y)) continue;
          const x = xAxis.convertToPixel(i);
          const arriba = r.hist >= 0;
          ctx.fillStyle = arriba ? 'rgba(38,166,154,.55)' : 'rgba(239,83,80,.55)';
          const h = Math.abs(y - cero);
          ctx.fillRect(Math.round(x - ancho / 2), Math.round(Math.min(y, cero)), ancho, Math.max(1, Math.round(h)));
        }
        ctx.restore();
        return false;   // el resto (líneas y cero) lo dibuja la librería
      },
    });
  }

  /* Konkorde 2.0 (Blai5). Estructura según las notas del script no oficial que
     se usó como base (4-jun-2023, 10-oct-2022), y sigue la descripción de
     blai5.net al pie de la letra:
       - Son SEIS indicadores: cuatro de tendencia (RSI, MFI, Bandas de Bollinger
         y Estocástico) y dos de volumen: PVI (positive volume index) y NVI
         (negative volume index), que atribuyen el volumen negociado entre manos
         fuertes (tiburones) y débiles (pececillos).
       - Histograma azul  = manos fuertes: positivo acumula, negativo distribuye.
       - Histograma verde = manos débiles: positivo compra, negativo vende.
       - Histograma marrón = tendencia: depende de los valores previos de las
         manos débiles y de los cuatro indicadores de tendencia.
       - Línea roja = una media que suaviza el marrón (por defecto la EMA).
     Como los cuatro indicadores de tendencia viven todos en la escala 0..100, el
     marrón sale naturalmente en 0..100 y la roja –al ser su media– también: por
     eso la roja nunca baja de cero y se aplana arriba. */
  function registrarKonkorde() {
    if (!window.klinecharts || !klinecharts.registerIndicator) return;

    const VENTANA = 120;   // barras para normalizar a ±100

    /** Lleva una serie a ±100: la divide por su desvío en la ventana y la recorta. */
    function normalizar(serie) {
      return serie.map((v, i) => {
        if (v == null) return null;
        const vals = [];
        for (let k = Math.max(0, i - VENTANA + 1); k <= i; k++) {
          const w = serie[k];
          if (w != null) vals.push(w);
        }
        if (vals.length < 10) return 0;
        const media = vals.reduce((a, b) => a + b, 0) / vals.length;
        const desv = Math.sqrt(vals.reduce((a, b) => a + (b - media) * (b - media), 0) / vals.length);
        if (!desv) return 0;
        return Math.max(-100, Math.min(100, 40 * (v - media) / desv));
      });
    }

    klinecharts.registerIndicator({
      name: 'KONKORDE',
      shortName: 'Konkorde',
      calcParams: [15, 14, 25, 2, 14, 21, 3],
      precision: 1,
      figures: [
        { key: 'montana', title: 'Tendencia: ', type: 'line' },
        { key: 'fuerte', title: 'Fuertes: ', type: 'line' },
        { key: 'debil', title: 'Débiles: ', type: 'line' },
        { key: 'senal', title: 'Señal: ', type: 'line' },
        { key: 'n0', title: '', type: 'line' },
      ],
      calc: (lista, ind) => {
        // FÓRMULA LITERAL del script "Blai5 Konkorde" (Pine v2) original.
        // Ya no hay interpretación: cada línea está copiada del original.
        const [pEmaVol, pMfi, pBB, pMult, pRsi, pEst, pEstSuav] =
          ind.calcParams || [15, 14, 25, 2, 14, 21, 3];
        const n = lista.length;
        const cierre = lista.map((d) => d.close);
        const alto = lista.map((d) => d.high);
        const bajo = lista.map((d) => d.low);
        const ohlc4 = lista.map((d) => ((d.open ?? d.close) + d.high + d.low + d.close) / 4);
        const hlc3 = lista.map((d) => (d.high + d.low + d.close) / 3);
        const vol = lista.map((d) => (d.volume > 0 ? d.volume : 0));

        // --- PVI / NVI (Dysart): índice acumulado del volumen ---
        // PVI acumula sólo los días en que SUBE el volumen (pececillos);
        // NVI sólo los días en que BAJA (tiburones, que operan en la calma).
        const pvi = new Array(n).fill(null);
        const nvi = new Array(n).fill(null);
        let ap = 1000, an = 1000;
        for (let i = 0; i < n; i++) {
          if (i > 0 && cierre[i - 1]) {
            const r = (cierre[i] - cierre[i - 1]) / cierre[i - 1];
            if (vol[i] > vol[i - 1]) ap += r * vol[i];
            if (vol[i] < vol[i - 1]) an += r * vol[i];
          }
          pvi[i] = ap; nvi[i] = an;
        }
        const pviE = calcularEMA(pvi, pEmaVol);
        const nviE = calcularEMA(nvi, pEmaVol);

        // oscp = (pvi - ema) * 100 / (max(ema,90) - min(ema,90))  -> alimenta el verde
        // azul = lo mismo sobre nvi                                -> el azul
        const rango = (serie) => serie.map((_, i) => {
          let hi = -Infinity, lo = Infinity;
          for (let k = Math.max(0, i - 89); k <= i; k++) {
            const w = serie[k];
            if (w == null) continue;
            if (w > hi) hi = w;
            if (w < lo) lo = w;
          }
          return isFinite(hi) && hi !== lo ? [hi, lo] : null;
        });
        const osc = (serie, ema) => {
          const r = rango(ema);
          return serie.map((v, i) => {
            if (v == null || ema[i] == null || !r[i]) return null;
            const x = (v - ema[i]) * 100 / (r[i][0] - r[i][1]);
            // el Pine no recorta; si el rango de 90 barras se achica el cociente
            // se va a ±700 y aplasta el panel entero. Recorte a ±100.
            return Math.max(-100, Math.min(100, x));
          });
        };
        const oscp = osc(pvi, pviE);
        const azul = osc(nvi, nviE);

        // --- MFI(14) sobre hlc3 ---
        const mfi = new Array(n).fill(null);
        for (let i = pMfi; i < n; i++) {
          let pos = 0, neg = 0;
          for (let k = i - pMfi + 1; k <= i; k++) {
            if (hlc3[k] > hlc3[k - 1]) pos += vol[k] * hlc3[k];
            else if (hlc3[k] < hlc3[k - 1]) neg += vol[k] * hlc3[k];
          }
          mfi[i] = neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
        }

        // --- BollOsc = (ohlc4 - basis) / (upper - lower) * 100, SIN recortar ---
        // el original no lo acota a 0..100: tocar la banda vale 50, no 100
        const bollOsc = new Array(n).fill(null);
        for (let i = pBB - 1; i < n; i++) {
          let s = 0;
          for (let q = i - pBB + 1; q <= i; q++) s += ohlc4[q];
          const media = s / pBB;
          let var2 = 0;
          for (let q = i - pBB + 1; q <= i; q++) var2 += (ohlc4[q] - media) ** 2;
          const desv = Math.sqrt(var2 / pBB);
          const ancho = 2 * pMult * desv;
          bollOsc[i] = ancho ? (ohlc4[i] - media) / ancho * 100 : 0;
        }

        // --- RSI(14) sobre ohlc4, suavizado Wilder ---
        const xrsi = new Array(n).fill(null);
        {
          let sub = 0, baja = 0;
          for (let i = 0; i < n; i++) {
            if (i > 0) {
              const dif = ohlc4[i] - ohlc4[i - 1];
              const g = dif > 0 ? dif : 0, pp = dif < 0 ? -dif : 0;
              sub = i === 1 ? g : (sub * (pRsi - 1) + g) / pRsi;
              baja = i === 1 ? pp : (baja * (pRsi - 1) + pp) / pRsi;
            }
            xrsi[i] = sub === 0 && baja === 0 ? 50 : 100 - 100 / (1 + sub / (baja || 1e-9));
          }
        }

        // --- Estocástico sobre ohlc4 contra low/high, y sma(3) ---
        const estoc = new Array(n).fill(null);
        for (let i = pEst - 1; i < n; i++) {
          let hi = -Infinity, lo = Infinity;
          for (let q = i - pEst + 1; q <= i; q++) {
            if (alto[q] > hi) hi = alto[q];
            if (bajo[q] < lo) lo = bajo[q];
          }
          estoc[i] = hi === lo ? 50 : 100 * (ohlc4[i] - lo) / (hi - lo);
        }
        const estocS = estoc.map((_, i) => {
          if (i < pEstSuav - 1) return null;
          let s2 = 0;
          for (let q = i - pEstSuav + 1; q <= i; q++) {
            if (estoc[q] == null) return null;
            s2 += estoc[q];
          }
          return s2 / pEstSuav;
        });

        // --- marron = (xrsi + xmf + BollOsc + stoc/3) / 2 ; verde = marron + oscp ---
        const marron = lista.map((_, i) => {
          if (xrsi[i] == null || mfi[i] == null || bollOsc[i] == null || estocS[i] == null) return null;
          return (xrsi[i] + mfi[i] + bollOsc[i] + estocS[i] / 3) / 2;
        });
        const verde = marron.map((v, i) => (v == null || oscp[i] == null ? null : v + oscp[i]));
        const media = calcularEMA(marron, pEmaVol);   // la roja = ema(marron)

        return lista.map((d, i) => ({
          montana: marron[i] == null ? undefined : marron[i],
          fuerte: azul[i] == null ? undefined : azul[i],
          debil: verde[i] == null ? undefined : verde[i],
          senal: media[i] == null ? undefined : media[i],
          n0: 0,
        }));
      },
      styles: {
        lines: [
          { color: '#800000', size: 2, style: 'solid', dashedValue: [0, 0], smooth: false },
          { color: '#000066', size: 1.6, style: 'solid', dashedValue: [0, 0], smooth: false },
          { color: '#006600', size: 1.6, style: 'solid', dashedValue: [0, 0], smooth: false },
          { color: '#ef5350', size: 2, style: 'solid', dashedValue: [0, 0], smooth: false },
          { color: 'rgba(150,160,175,.40)', size: 1, style: 'dashed', dashedValue: [4, 4], smooth: false },
        ],
      },
      draw: ({ ctx, indicator: ind, visibleRange, xAxis, yAxis, barSpace, bounding }) => {
        const res = ind.result || [];
        const cero = yAxis.convertToPixel(0);
        if (!isFinite(cero)) return false;
        const desde = Math.max(0, visibleRange.from);
        const hasta = Math.min(res.length - 1, visibleRange.to);
        const ancho = Math.max(1, Math.ceil(barSpace.gapBar));

        const capa = (clave, color, linea) => {
          ctx.beginPath();
          ctx.moveTo(xAxis.convertToPixel(desde), cero);
          for (let i = desde; i <= hasta; i++) {
            const v = res[i] && res[i][clave];
            const y = v == null ? cero : yAxis.convertToPixel(v);
            if (i === desde) ctx.lineTo(xAxis.convertToPixel(i), isFinite(y) ? y : cero);
            else ctx.lineTo(xAxis.convertToPixel(i), isFinite(y) ? y : cero);
          }
          ctx.lineTo(xAxis.convertToPixel(hasta), cero);
          ctx.closePath();
          ctx.fillStyle = color;
          ctx.fill();
          if (linea) {
            ctx.beginPath();
            for (let i = desde; i <= hasta; i++) {
              const v = res[i] && res[i][clave];
              if (v == null) continue;
              const y = yAxis.convertToPixel(v);
              if (!isFinite(y)) continue;
              if (i === desde) ctx.moveTo(xAxis.convertToPixel(i), y);
              else ctx.lineTo(xAxis.convertToPixel(i), y);
            }
            ctx.strokeStyle = linea;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        };

        ctx.save();
        // el Pine dibuja el verde primero (área desde cero) y ENCIMA el marrón.
        // En TV las áreas son semitransparentes, así el verde se ve por debajo
        // del cero cuando la mano débil vende: por eso hay que bajar la opacidad.
        capa('debil', 'rgba(102,255,102,.72)', 'rgba(0,102,0,.95)');
        capa('montana', 'rgba(255,204,153,.96)', '#800000');
        capa('fuerte', 'rgba(0,255,255,.42)', '#000066');
        // la señal va última y a mano: los rellenos tapaban la línea que pinta la librería
        ctx.beginPath();
        let primero = true;
        for (let i = desde; i <= hasta; i++) {
          const v = res[i] && res[i].senal;
          if (v == null) { primero = true; continue; }
          const y = yAxis.convertToPixel(v);
          if (!isFinite(y)) { primero = true; continue; }
          if (primero) { ctx.moveTo(xAxis.convertToPixel(i), y); primero = false; }
          else ctx.lineTo(xAxis.convertToPixel(i), y);
        }
        ctx.strokeStyle = '#ef5350';
        ctx.lineWidth = 1.8;
        ctx.stroke();
        ctx.restore();
        return false;   // las líneas finas y el cero los pinta la librería
      },
    });
  }

  /** ¿El pane existe y tiene ese indicador? Se pregunta al gráfico. */
  function panelTiene(paneId, nombre) {
    try { return !!chart.getIndicatorByPaneId(paneId, nombre); } catch (_) { return false; }
  }

  function crearKonkorde() {
    if (!chart) return;
    // el estado se consulta al gráfico, no a un booleano: si el pane se perdió
    // (cambio de temporalidad, resize, recarga) el flag mentía y el tilde no hacía nada
    if (panelTiene('konkorde_pane', 'KONKORDE')) return;
    const alto = window.matchMedia('(max-width: 720px)').matches ? 130 : 165;
    try {
      chart.createIndicator('KONKORDE', false, { id: 'konkorde_pane', height: alto });
      try { chart.setPaneOptions({ id: 'konkorde_pane', height: alto }); } catch (_) {}
    } catch (e) { setStatus('Konkorde: ' + e.message, true); }
    const ult = document.getElementById('patronUltimo');
    if (ult && state.patrones) ult.textContent = '';
  }

  function quitarKonkorde() {
    if (!chart) return;
    try { if (panelTiene('konkorde_pane', 'KONKORDE')) chart.removeIndicator('konkorde_pane'); } catch (_) {}
  }

  function crearMACD() {
    if (!chart) return;
    if (panelTiene('macd_pane', 'MACD_PROPIO')) return;
    const alto = window.matchMedia('(max-width: 720px)').matches ? 84 : 120;
    try {
      chart.createIndicator('MACD_PROPIO', false, { id: 'macd_pane', height: alto });
      try { chart.setPaneOptions({ id: 'macd_pane', height: alto }); } catch (_) {}
    } catch (e) { setStatus('MACD: ' + e.message, true); }
  }

  function quitarMACD() {
    if (!chart) return;
    try { if (panelTiene('macd_pane', 'MACD_PROPIO')) chart.removeIndicator('macd_pane'); } catch (_) {}
  }

  function registrarRSI() {
    if (!window.klinecharts || !klinecharts.registerIndicator) return;
    klinecharts.registerIndicator({
      name: 'RSI_TRIPLE',
      shortName: 'RSI',
      calcParams: [5, 14, 21],
      precision: 1,
      figures: [
        { key: 'rsi5', title: 'RSI5: ', type: 'line' },
        { key: 'rsi14', title: 'RSI14: ', type: 'line' },
        { key: 'rsi21', title: 'RSI21: ', type: 'line' },
        { key: 'n30', type: 'line' },
        { key: 'n70', type: 'line' },
        { key: 'n20', type: 'line' },
        { key: 'n80', type: 'line' },
        { key: 'n10', type: 'line' },
        { key: 'n90', type: 'line' },
      ],
      calc: (lista, ind) => {
        const cierres = lista.map((d) => d.close);
        const [p5, p14, p21] = ind.calcParams || [5, 14, 21];
        const s5 = calcularRSI(cierres, p5);
        const s14 = calcularRSI(cierres, p14);
        const s21 = calcularRSI(cierres, p21);
        return lista.map((d, i) => ({
          rsi5: s5[i] == null ? undefined : s5[i],
          rsi14: s14[i] == null ? undefined : s14[i],
          rsi21: s21[i] == null ? undefined : s21[i],
          n20: 20, n30: 30, n70: 70, n80: 80, n10: 10, n90: 90,
        }));
      },
      styles: { lines: RSI_COLORES },
      draw: ({ ctx, indicator: ind, visibleRange, bounding, xAxis, yAxis }) => {
        dibujarSenalesRSI(ctx, ind.result || [], visibleRange, bounding, xAxis, yAxis);
        return false;   // false = que KLineChart siga dibujando las líneas
      },
    });
  }

  /* ---------- medias: TEMA 23/77 (1 px) y EMA 50/200 (2 px) ---------- */

  /** EMA clásica con semilla en la SMA de los primeros `periodo` datos. */
  function calcularEMA(valores, periodo) {
    const out = new Array(valores.length).fill(null);
    const k = 2 / (periodo + 1);
    let ema = null;
    for (let i = 0; i < valores.length; i++) {
      const v = valores[i];
      if (v == null) continue;
      if (ema == null) {
        // semilla: media simple de los primeros `periodo` valores, si están todos
        let suma = 0, ok = true;
        for (let j = 0; j < periodo; j++) {
          const w = valores[i + j];
          if (w == null) { ok = false; break; }
          suma += w;
        }
        if (!ok) break;
        ema = suma / periodo;
        out[i + periodo - 1] = ema;
        i += periodo - 1;
        continue;
      }
      ema = v * k + ema * (1 - k);
      out[i] = ema;
    }
    return out;
  }

  /** TEMA = 3·EMA1 − 3·EMA2 + EMA3, con las tres EMA alineadas por índice. */
  function temaSerie(valores, periodo) {
    const e1 = calcularEMA(valores, periodo);
    const e2 = calcularEMA(e1, periodo);
    const e3 = calcularEMA(e2, periodo);
    return valores.map((_, i) =>
      e1[i] == null || e2[i] == null || e3[i] == null ? null : 3 * e1[i] - 3 * e2[i] + e3[i]
    );
  }

  function registrarTEMA() {
    if (!window.klinecharts || !klinecharts.registerIndicator) return;
    klinecharts.registerIndicator({
      name: 'TEMA',
      shortName: 'TEMA',
      calcParams: [23, 77],
      precision: 2,
      figures: [
        { key: 'tema23', title: 'TEMA23: ', type: 'line' },
        { key: 'tema77', title: 'TEMA77: ', type: 'line' },
      ],
      calc: (lista, ind) => {
        const cierres = lista.map((d) => d.close);
        const [p1, p2] = ind.calcParams || [23, 77];
        const s1 = temaSerie(cierres, p1);
        const s2 = temaSerie(cierres, p2);
        return lista.map((d, i) => ({
          tema23: s1[i] == null ? undefined : s1[i],
          tema77: s2[i] == null ? undefined : s2[i],
        }));
      },
    });
  }

  // Verde / rojo finos (1 px) arriba; azul / blanca gruesos (2 px) abajo.
  const COLORES_TEMA = [linea('#00e676', { size: 1 }), linea('#ff1744', { size: 1 })];
  const COLORES_EMA = [linea('#2962ff', { size: 2 }), linea('#ffffff', { size: 2 })];
  let mediasCreadas = false;

  function crearMedias() {
    if (!chart || mediasCreadas) return;
    // isStack=true: se suman a las que ya están en el panel (si no, se pisan).
    // Primero las gruesas, después las finas: así las de 1 px quedan dibujadas arriba.
    try {
      chart.createIndicator({ name: 'EMA', calcParams: [50, 200], styles: { lines: COLORES_EMA } },
        true, { id: 'candle_pane' });
    } catch (e) { setStatus('EMA: ' + e.message, true); }
    try {
      chart.createIndicator({ name: 'TEMA', calcParams: [23, 77], styles: { lines: COLORES_TEMA } },
        true, { id: 'candle_pane' });
    } catch (e) { setStatus('TEMA: ' + e.message, true); }
    mediasCreadas = true;
  }

  function quitarMedias() {
    if (!chart) return;
    try { chart.removeIndicator('candle_pane', 'TEMA'); } catch (_) {}
    try { chart.removeIndicator('candle_pane', 'EMA'); } catch (_) {}
    mediasCreadas = false;
  }

  /* ---------- CCL implícito del CEDEAR ----------
     El CEDEAR tiene su propio dólar: precio del papel en pesos × ratio dividido
     el precio de la acción en dólares. Si está arriba del CCL de los bonos, el
     papel está caro (desarbitrado); si está abajo, barato. */
  function fechaDeTs(ts) {
    return new Date(Number(ts)).toISOString().slice(0, 10);
  }

  /** Leyenda del panel CCL, dibujada en el canvas del panel.
   *
   *  OJO con las coordenadas: KLineChart le da a cada panel su propio canvas y
   *  el contexto ya viene con el origen en la esquina del panel (transform
   *  identidad), así que hay que dibujar en coordenadas LOCALES. Si se usan las
   *  globales de `bounding` el texto cae fuera del canvas y se recorta: es lo
   *  que hacía que la leyenda "no apareciera" aunque el código se ejecutara.
   */
  function dibujarLeyenda(ctx, info) {
    const ancho = Math.max(120, (ctx.canvas ? ctx.canvas.width : 320) - 58);
    let l1 = '';
    let l2 = '';
    if (info.actual == null) {
      l1 = 'Sin serie en pesos (no es CEDEAR .BA)';
    } else {
      const n0 = (v) => num(v, 0);
      const n2 = (v) => num(v, 2);
      const sig = (v) => (v == null ? '' : ` (${v > 0 ? '+' : ''}${num(v, 1)}%)`);
      const marca = info.vivo
        ? ' ●' + (info.lag_local_min > 15 && info.papel_hora ? ` ${info.papel_hora}` : '')
        : (info.fecha ? ` · cierre ${info.fecha.slice(8)}-${info.fecha.slice(5, 7)}` : '');
      // El objetivo es el CCL PROMEDIO DEL MERCADO (canasta de papeles de
      // volumen), la referencia para operar. La media de 20 ruedas del propio
      // papel es otra cosa y va en la línea de texto debajo del gráfico.
      l1 = `CEDEAR $${n2(info.precio_cedear)} → al CCL promedio: $${n2(info.precio_mercado)}${sig(info.dist_mercado)}`;
      l2 = `CCL ${n0(info.actual)}${marca} · mercado ${n0(info.mercado_actual)}` +
           (info.mercado_live && info.mercado_papeles ? ` (${info.mercado_papeles})` : '') +
           ` · US$ ${n2(info.accion_usd)} × ${n0(info.ratio)}`;
    }
    const fuentes = [10.5, 10, 9.5, 9, 8.5, 8];
    let tam = fuentes[fuentes.length - 1];
    for (const t of fuentes) {
      ctx.font = `700 ${t}px -apple-system, "Segoe UI", Roboto, sans-serif`;
      const w1 = ctx.measureText(l1).width;
      ctx.font = `500 ${t}px -apple-system, "Segoe UI", Roboto, sans-serif`;
      const w2 = l2 ? ctx.measureText(l2).width : 0;
      if (Math.max(w1, w2) <= ancho) { tam = t; break; }
    }
    const recorta = (txt, peso) => {
      ctx.font = `${peso} ${tam}px -apple-system, "Segoe UI", Roboto, sans-serif`;
      if (ctx.measureText(txt).width <= ancho) return txt;
      let t = txt;
      while (t.length > 6 && ctx.measureText(t + '…').width > ancho) t = t.slice(0, -1);
      return t + '…';
    };
    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    // fondo ajustado al texto (no una banda de lado a lado), para que se lea
    // sobre la línea del CCL sin tapar el gráfico
    const alto = l2 ? Math.round(tam * 2.7) : Math.round(tam * 1.5);
    ctx.font = `700 ${tam}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    let fondoW = ctx.measureText(l1).width;
    if (l2) {
      ctx.font = `500 ${tam}px -apple-system, "Segoe UI", Roboto, sans-serif`;
      fondoW = Math.max(fondoW, ctx.measureText(l2).width);
    }
    ctx.fillStyle = 'rgba(8, 12, 20, 0.72)';
    ctx.fillRect(4, 3, Math.min(fondoW + 10, ancho), alto);
    ctx.fillStyle = '#e6edf3';
    ctx.fillText(recorta(l1, '700'), 8, 5);
    if (l2) {
      ctx.fillStyle = '#8a93a6';
      ctx.fillText(recorta(l2, '500'), 8, 5 + tam + 3);
    }
    ctx.restore();
  }

  function registrarCCL() {
    if (!window.klinecharts || !klinecharts.registerIndicator) return;
    klinecharts.registerIndicator({
      name: 'CCL_CEDEAR',
      // sin shortName: la fila de título del panel queda para la leyenda, si no
      // se superponían (el nombre "CCL" ya va en la leyenda de abajo)
      shortName: '',
      precision: 0,
      // sin títulos: el rótulo con los valores va en la leyenda de abajo
      // (el del mercado acá era el cierre y contradecía el valor en vivo)
      figures: [
        { key: 'ccl', type: 'line' },
        { key: 'ref', type: 'line' },
      ],
      calc: (lista) => {
        const m = state.cclMap || new Map();
        let ult = null, refUlt = null, refFecha = null;
        const DIA = 86400000;
        return lista.map((d) => {
          const v = m.get(fechaDeTs(d.timestamp));
          if (v && v.ccl != null) ult = v.ccl;
          if (v && v.mercado != null) { refUlt = v.mercado; refFecha = d.timestamp; }
          // arrastre acotado: si la canasta va unos días atrás, la línea sigue;
          // si el hueco es grande, se corta en vez de mentir con un valor viejo
          const arrastre = refUlt != null && refFecha != null && (d.timestamp - refFecha) <= 7 * DIA;
          const ref = v && v.mercado != null ? v.mercado : (arrastre ? refUlt : null);
          return ult == null ? {} : { ccl: ult, ref: ref ?? undefined };
        });
      },
      draw: ({ ctx, kLineDataList, visibleRange, barSpace, xAxis, yAxis, bounding }) => {
        const ops = state.cclOps || [];
        // si hay lectura en vivo de la rueda, manda sobre el cierre
        const info = (state.cclLive && state.cclLive.vivo) ? state.cclLive : state.cclInfo;
        if (bounding && isFinite(bounding.top)) state.cclTop = bounding.top;
        const desde = Math.max(0, visibleRange.from);
        const hasta = Math.min(kLineDataList.length - 1, visibleRange.to);
        ctx.save();
        // puntos de cada operación: lo que realmente se pagó de CCL ese día
        for (const op of ops) {
          const i = barraDeFecha(kLineDataList, Date.parse(op.fecha + 'T00:00:00Z'));
          if (i < desde || i > hasta) continue;
          const x = xAxis.convertToPixel(i);
          const y = yAxis.convertToPixel(op.ccl);
          if (!isFinite(x) || !isFinite(y)) continue;
          const r = Math.max(2.5, Math.min(5, barSpace.bar * 0.45));
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.fillStyle = op.tipo === 'compra' ? '#00e676' : '#ff5252';
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = 'rgba(8,12,20,.85)';
          ctx.stroke();
        }
        // nivel del CCL en vivo: una guía punteada para ver de un vistazo si el
        // papel está operando arriba o abajo de su propio dólar
        if (state.cclLive && state.cclLive.vivo) {
          const yv = yAxis.convertToPixel(state.cclLive.actual);
          if (isFinite(yv) && yv >= bounding.top && yv <= bounding.bottom) {
            ctx.save();
            ctx.setLineDash([4, 3]);
            ctx.lineWidth = 1;
            ctx.strokeStyle = 'rgba(0,230,118,0.55)';
            ctx.beginPath();
            ctx.moveTo(bounding.left, yv);
            ctx.lineTo(bounding.right, yv);
            ctx.stroke();
            ctx.restore();
          }
        }
        if (info) dibujarLeyenda(ctx, info);
        ctx.restore();
      },
    });
  }

  function crearCCL() {
    if (!chart) return;
    if (panelTiene('ccl_pane', 'CCL_CEDEAR')) return;
    const alto = window.matchMedia('(max-width: 720px)').matches ? 88 : 130;
    try {
      chart.createIndicator('CCL_CEDEAR', false, { id: 'ccl_pane', height: alto });
      try { chart.setPaneOptions({ id: 'ccl_pane', height: alto }); } catch (_) {}
    } catch (e) { setStatus('CCL: ' + e.message, true); }
  }

  function quitarCCL() {
    pararCCLLive();
    state.cclLive = null;
    if (!chart) return;
    try { if (panelTiene('ccl_pane', 'CCL_CEDEAR')) chart.removeIndicator('ccl_pane'); } catch (_) {}
  }

  /** Línea de texto debajo del gráfico. La usan el cierre y el vivo. */
  function pintarInfoCCL(i) {
    const elInfo = $('#cclInfo');
    if (!elInfo) return;
    if (!i || i.actual == null) { elInfo.textContent = 'Sin serie en pesos para este papel'; return; }
    const pct = i.prom20 ? ((i.actual - i.prom20) / i.prom20) * 100 : null;
    const desvio = i.actual && i.mercado_actual
      ? ` · ${i.actual >= i.mercado_actual ? '+' : ''}${num(((i.actual - i.mercado_actual) / i.mercado_actual) * 100, 1)}% vs mercado`
      : '';
    const mercado = i.mercado_actual
      ? ` · mercado ${num(i.mercado_actual, 0)}` +
        (i.mercado_live ? ' ●' : ` (${(i.mercado_fecha || '').slice(5)})`) +
        (Array.isArray(i.mercado_fuente) && i.mercado_fuente.length
          ? ` media de ${i.mercado_fuente.length} papeles` : '')
      : '';
    elInfo.textContent = `CCL ${num(i.actual, 0)}${i.vivo ? ' ● en vivo' : ''} · ratio ${num(i.ratio, 0)}` +
      (i.precio_cedear ? ` · papel $${num(i.precio_cedear, 2)}` : '') +
      (pct == null ? '' : ` · media 20r del papel: ${pct > 0 ? '+' : ''}${num(pct, 1)}%`) + desvio + mercado;
  }

  /* ---------- CCL en vivo ----------
     Mientras la rueda está abierta se piden los últimos precios de las dos
     patas cada 60 s (el servidor cachea 30 s) y se actualiza la leyenda sin
     tocar la serie diaria: la media de 20 ruedas sigue siendo de cierres. Si
     el mercado está cerrado no se consulta nada. */
  let cclLiveTimer = null;
  function pararCCLLive() {
    if (cclLiveTimer) { clearInterval(cclLiveTimer); cclLiveTimer = null; }
  }
  async function cargarCCLLive() {
    if (!state.ccl || !state.symbol) { pararCCLLive(); return; }
    if (!(await ruedaAbierta())) {
      // cerró la rueda: se vuelve al cierre para no dejar un "en vivo" rancio
      if (state.cclLive) {
        state.cclLive = null;
        pintarInfoCCL(state.cclInfo);
        try { chart.resize(); } catch (_) {}
      }
      return;
    }
    try {
      const d = await apiJson(`/api/ccl-live?symbol=${encodeURIComponent(state.symbol)}`);
      if (!d || !d.vivo) return;
      // el papel pudo cambiar mientras viajaba el pedido
      if (d.symbol && state.symbol && d.symbol !== state.symbol) return;
      state.cclLive = d;
      pintarInfoCCL(d);
      // el panel no se repinta solo cuando llega el dato: forzamos el redibujo
      // para que la leyenda del canvas muestre el valor nuevo
      try { chart.resize(); } catch (_) {}
      try { chart.resize(); } catch (_) {}
    } catch (_) { /* el próximo intento sigue */ }
  }
  function arrancarCCLLive() {
    pararCCLLive();
    if (!state.ccl) return;
    cargarCCLLive();
    cclLiveTimer = setInterval(cargarCCLLive, 60 * 1000);
  }

  async function cargarCCL() {
    if (!state.ccl) return;
    state.cclLive = null;
    try {
      const d = await api.ccl(state.symbol);
      state.cclInfo = d && d.actual != null ? d : null;
      const mapa = new Map();
      for (const x of (d && d.serie) || []) mapa.set(x.fecha, { ccl: x.ccl, mercado: null });
      for (const x of (d && d.mercado) || []) {
        const v = mapa.get(x.fecha);
        if (v) v.mercado = x.ccl; else mapa.set(x.fecha, { ccl: null, mercado: x.ccl });
      }
      state.cclMap = mapa;
      state.cclOps = (d && d.ops) || [];
      pintarInfoCCL(state.cclInfo);
      // el cálculo del indicador lee state.cclMap: hay que recrearlo para que
      // recalcule con la serie nueva
      if (state.ccl) { quitarCCL(); crearCCL(); }
      try { chart.resize(); } catch (_) {}
      arrancarCCLLive();
    } catch (_) {
      state.cclInfo = null;
    }
  }

  let rsiCreado = false;
  let macdCreado = false;
  let koncordeCreado = false;
  function crearRSI() {
    if (!chart) return;
    if (panelTiene('rsi_pane', 'RSI_TRIPLE')) return;
    const alto = window.matchMedia('(max-width: 720px)').matches ? 96 : 140;
    try {
      chart.createIndicator('RSI_TRIPLE', false, { id: 'rsi_pane', height: alto });
      try { chart.setPaneOptions({ id: 'rsi_pane', height: alto }); } catch (_) {}
    } catch (e) { setStatus('RSI: ' + e.message, true); }
  }

  function quitarRSI() {
    if (!chart) return;
    try { if (panelTiene('rsi_pane', 'RSI_TRIPLE')) chart.removeIndicator('rsi_pane'); } catch (_) {}
  }

  /* ---------- Alturas de los paneles (RSI / MACD / Konkorde) ----------
     El gráfico de precio siempre tiene que mandar: si la ventana es baja,
     los paneles se achican antes que comerse las velas. La proporción que
     el usuario deja arrastrando el separador se guarda y se reusa. */
  const PANE_IDS = [['rsi_pane', 'RSI_TRIPLE'], ['macd_pane', 'MACD_PROPIO'], ['konkorde_pane', 'KONKORDE'], ['ccl_pane', 'CCL_CEDEAR']];
  const PANE_FRAC_DEF = { rsi_pane: 0.16, macd_pane: 0.12, konkorde_pane: 0.17, ccl_pane: 0.13 };

  function paneActivoId(id, nombre) {
    try { return !!chart.getIndicatorByPaneId(id, nombre); } catch (_) { return false; }
  }

  function panesActivos() {
    return PANE_IDS.filter(function (par) { return paneActivoId(par[0], par[1]); })
      .map(function (par) { return par[0]; });
  }

  function leerPanesGuardados() {
    try {
      const j = JSON.parse(localStorage.getItem('visor.panes') || 'null');
      if (j && Array.isArray(j.ids) && Array.isArray(j.fr) && j.ids.length === j.fr.length) return j;
    } catch (_) {}
    return null;
  }

  /** Alturas de los subpaneles reales, en orden de creación (sin contar velas). */
  function alturasSubpanelesDom() {
    const c = document.getElementById('chart');
    const inner = c && c.firstElementChild;
    if (!inner) return [];
    const hs = [];
    Array.prototype.forEach.call(inner.children, function (el) {
      hs.push(Math.round(el.getBoundingClientRect().height));
    });
    // >12 px descarta separadores (1-2 px); el orden es velas, eje X, paneles
    const grandes = hs.filter(function (h) { return h > 12; });
    return grandes.slice(2);
  }

  function aplicarAlturasPaneles() {
    if (!chart) return;
    const cont = document.getElementById('chart');
    const H = cont ? cont.clientHeight : 0;
    if (!H || H < 120) return;
    const ids = panesActivos();
    if (!ids.length) return;

    const guardado = leerPanesGuardados();
    const mismoSet = guardado && guardado.ids.length === ids.length &&
      guardado.ids.every(function (x, i) { return x === ids[i]; });
    const fr = mismoSet ? guardado.fr.slice() : ids.map(function (id) { return PANE_FRAC_DEF[id] || 0.2; });

    // techo: las velas conservan al menos 40% del alto o 190 px
    let maxTotal = Math.max(130, Math.min(H * 0.52, H - Math.max(190, H * 0.4)));
    if (mismoSet) {
      // si el usuario ya eligió, respetar su proporción (sin dejar las velas en nada)
      const suyo = guardado.fr.reduce(function (a, b) { return a + b; }, 0) * H;
      maxTotal = Math.max(maxTotal, Math.min(suyo * 1.02, H - 120));
    }
    let px = fr.map(function (f) { return Math.max(34, f * H); });
    let total = px.reduce(function (a, b) { return a + b; }, 0);
    if (total > maxTotal) {
      const k = maxTotal / total;
      px = px.map(function (v) { return Math.max(40, v * k); });
      total = px.reduce(function (a, b) { return a + b; }, 0);
    }
    ids.forEach(function (id, i) {
      try { chart.setPaneOptions({ id: id, height: Math.round(px[i]) }); } catch (_) {}
    });
  }

  function guardarAlturasPaneles() {
    if (!chart) return;
    const cont = document.getElementById('chart');
    const H = cont ? cont.clientHeight : 0;
    if (!H || H < 120) return;
    const ids = panesActivos();
    const hs = alturasSubpanelesDom();
    if (!ids.length || hs.length !== ids.length) return;
    const fr = hs.map(function (h) { return Math.round((h / H) * 1000) / 1000; });
    try { localStorage.setItem('visor.panes', JSON.stringify({ ids: ids, fr: fr })); } catch (_) {}
  }

  function engancharAlturasPaneles() {
    const c = document.getElementById('chart');
    if (!c) return;
    let t = null;
    const luego = function () { clearTimeout(t); t = setTimeout(aplicarAlturasPaneles, 120); };
    // el usuario suelta el separador: guardar la proporción elegida
    c.addEventListener('mouseup', function () { setTimeout(guardarAlturasPaneles, 60); });
    c.addEventListener('touchend', function () { setTimeout(guardarAlturasPaneles, 120); });
    window.addEventListener('resize', luego);
    if (window.ResizeObserver) {
      new ResizeObserver(luego).observe(c);
    }
    setTimeout(aplicarAlturasPaneles, 80);
  }

  /* ---------- arranque ---------- */
  async function main() {
    // Deep link desde el monitor: /?ticker=MELI abre el visor en esa empresa.
    try {
      const q = new URLSearchParams(location.search).get('ticker');
      if (q && q.trim()) state.symbol = q.trim().toUpperCase();
    } catch (_) {}

    registerBoxOverlay();
    registerVolumeOverlay();
    registrarRSI();
    registrarMACD();
    registrarKonkorde();
    registrarCCL();
    engancharDetalleOps();
    wireEditor();
    const isMobile = window.matchMedia('(max-width: 720px)').matches;

    // Las velas diarias se guardan a 00:00Z (fecha de rueda), pero el chart
    // formatea en hora de NY: 00:00Z ya es el día anterior y todo el eje se
    // corría un día (la vela de hoy aparecía como "ayer"). Acá, solo para
    // mostrar, se ancla la fecha al mediodía UTC del mismo día.
    const TFS_DIARIOS = new Set(['1d', '1w', '1M', '1y']);
    const formatDateNY = (dtf, timestamp, format, type) => {
      const ts = TFS_DIARIOS.has(state.tf) ? timestamp + 12 * 3600 * 1000 : timestamp;
      const p = {};
      try {
        dtf.formatToParts(new Date(ts)).forEach((x) => { if (x.type !== 'literal') p[x.type] = x.value; });
      } catch (_) { return ''; }
      // En velas diarias el tooltip/crosshair no muestran hora.
      if (TFS_DIARIOS.has(state.tf) && (type === 0 || type === 1)) {
        return `${p.year}-${p.month}-${p.day}`;
      }
      if (isMobile && type === 2) {
        const m = new Date(Date.UTC(+p.year, +p.month - 1, +p.day))
          .toLocaleDateString('es-AR', { month: 'short', timeZone: 'UTC' }).replace('.', '');
        return (+p.month === 1) ? `${m} ${String(p.year).slice(2)}` : m;
      }
      const map = { YYYY: p.year, MM: p.month, DD: p.day, HH: p.hour === '24' ? '00' : p.hour, mm: p.minute, ss: p.second };
      return format.replace(/YYYY|MM|DD|HH|mm|ss/g, (k) => map[k]);
    };

    chart = klinecharts.init('chart', {
      timezone: 'America/New_York',
      scrollZoomEnabled: false,   // el zoom por rueda se maneja más abajo, anclado al cursor
      styles: STYLES,
      customApi: { formatDate: formatDateNY },
      layout: [
        { type: 'candle', content: ['candle'], options: { id: 'candle_pane' } },
        { type: 'xAxis' },
      ],
    });
    if (!chart) { setStatus('no se pudo inicializar el chart', true); return; }

    /* ---------- zoom con la rueda, anclado al cursor ----------
       La lib mantiene el borde derecho: al acercar, la ventana se corría a la
       izquierda y el precio que estabas mirando se escapaba. Acá se toma la vela
       que está debajo del puntero, se cambia el ancho de barra y se reencuadra
       para que esa misma vela siga en el mismo píxel. */
    {
      const zona = document.getElementById('chart');
      if (zona) zona.addEventListener('wheel', (ev) => {
        if (ev.ctrlKey) return;                     // pellizco del trackpad
        ev.preventDefault();
        const rect = zona.getBoundingClientRect();
        const coord = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        const r0 = chart.getVisibleRange();
        const bar0 = Number(chart.getBarSpace()) || 4;
        const bar1 = Math.min(60, Math.max(1.2, bar0 * Math.exp(-ev.deltaY * 0.0018)));
        if (Math.abs(bar1 - bar0) < 0.001) return;
        const idxAncla = r0.from + coord.x / bar0;
        chart.setBarSpace(bar1, 0);
        // scrollToDataIndex ubica el índice pedido cerca del borde derecho con
        // un corrimiento fijo: se mide en el frame siguiente y se descuenta.
        const miToken = ++tokenZoom;
        let pedido = null;
        const paso = (i) => {
          if (miToken !== tokenZoom || i > 6) return;
          const r = chart.getVisibleRange();
          const b = Number(chart.getBarSpace()) || bar1;
          const err = (r.from + coord.x / b) - idxAncla;
          if (Math.abs(err) <= 0.5) return;
          const corrimiento = pedido == null ? 0 : r.to - pedido;
          pedido = Math.round(r.to - err - corrimiento);
          chart.scrollToDataIndex(pedido, 0);
          requestAnimationFrame(() => paso(i + 1));
        };
        requestAnimationFrame(() => paso(0));
        rellenarTrasZoom();
      }, { passive: false });
    }

    chart.setPriceVolumePrecision(2, 0);
    chart.setOffsetRightDistance(isMobile ? 12 : 40);
    if (isMobile) {
      try { chart.setBarSpace(5.5); } catch (_) {}
    }

    registrarTEMA();
    registrarOps();
    try { chart.createIndicator('MARCAS_OPS', true, { id: 'candle_pane' }); } catch (e) { console.warn('ops:', e.message); }
    crearMedias();  // TEMA 23/77 y EMA 50/200
    crearRSI();     // el RSI arranca visible
    if (state.macd) crearMACD();
    if (state.koncorde) crearKonkorde();
    if (state.ccl) { crearCCL(); cargarCCL(); }

    try {
      const meta = await apiJson('/api/symbols');
      renderNav(meta.symbols || ['SPY'], meta.ranges || ['1A']);
      renderTickers(meta.tickers);
      renderTfs();
    } catch (_) {
      renderNav(['SPY', 'YPF', 'GOOGL'], ['3M', '6M', '1A', '2A', '5A', 'MAX']);
    }

    wireInicio();
    hidratarCache(state.symbol);
    bindUI();
    bindVista();
    bindMenus();
    await loadData();
    try { await loadDrawings(); } catch (e) { setStatus('dibujos: ' + e.message, true); }
    cargarPrecalc(state.symbol);
    try { await Promise.all([cargarCosto(), cargarEarnings()]); } catch (_) {}

    actualizarHistorial();
    bindOps();
    engancharAlturasPaneles();

    // guardado de seguridad periódico
    setInterval(() => { queueSave(); }, 15000);

    // sin ?ticker en la URL se abre la portada de listas
    try {
      if (!new URLSearchParams(location.search).get('ticker')) abrirInicio();
    } catch (_) {}
    // red de seguridad: si por lo que sea la portada no llega a abrirse, el visor
    // no puede quedar oculto por la clase que se puso en el HTML
    setTimeout(() => document.documentElement.classList.remove('arranque-inicio'), 6000);
  }

  /* ---------- portada: todas las listas de un vistazo ----------
     Una tarjeta por lista con la variación mediana de día, 5 ruedas y 1 mes,
     más una tira con cada papel para ver de golpe hacia dónde va el sector.
     El orden de las listas y de los papeles se puede mover a mano (se guarda
     en las listas del servidor) o resolver con los atajos de arriba. */
  const inicioUI = {
    datos: null, cargando: false, modo: {},
    ordenListas: 'manual', ordenPapeles: 'manual',
    ordenCartera: 'peso', ordenCarteraAsc: false, cartTodos: false, cartCuenta: '', cartVista: 'peso',
    guardando: false, pendiente: false,
  };

  const ORDENES = {
    listas: [['manual', 'Manual'], ['dia', 'Día'], ['w5d', '5 ruedas'], ['w1m', '1 mes'], ['mcap', 'Capitalización'], ['vol', 'Volumen'], ['nombre', 'A-Z']],
    papeles: [['manual', 'Manual'], ['mcap', 'Cap.'], ['dia', 'Día'], ['w5d', '5R'], ['w1m', '1M'],
      ['vol', 'Vol. 1R'], ['vol5', 'Vol. 5R'], ['vol21', 'Vol. 1M'], ['nombre', 'A-Z']],
    // cartera propia: el peso es cuánto representa el papel sobre el total
    cartera: [['peso', 'Peso'], ['dia', 'Día'], ['w5d', '5R'], ['w1m', '1M'],
      ['pnl_pct', 'Resultado'], ['valor_usd', 'Valor'], ['nombre', 'A-Z']],
  };

  const pctFmt = (v) => (v == null || !isFinite(v))
    ? '—'
    : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2).replace('.', ',') + '%';

  const clasePct = (v) => (v == null || !isFinite(v)) ? 'flat' : (v > 0.05 ? 'up' : v < -0.05 ? 'down' : 'flat');

  // verde/rojo con la intensidad según el tamaño del movimiento
  function colorPct(v, escala) {
    if (v == null || !isFinite(v)) return '#21262d';
    const f = Math.min(1, Math.abs(v) / (escala || 4));
    const a = 0.22 + f * 0.62;
    return v >= 0 ? `rgba(46,160,67,${a})` : `rgba(209,59,59,${a})`;
  }

  const capFmt = (v) => {
    if (v == null || !isFinite(v) || v <= 0) return '—';
    if (v >= 1e12) return (v / 1e12).toFixed(2).replace('.', ',') + ' B';
    if (v >= 1e9) return (v / 1e9).toFixed(1).replace('.', ',') + ' MM';
    if (v >= 1e6) return (v / 1e6).toFixed(0) + ' M';
    return String(v);
  };

  function abrirInicio() {
    const el = $('#inicio');
    if (!el) return;
    el.hidden = false;
    // ya está la portada arriba: se puede mostrar el resto del visor
    document.documentElement.classList.remove('arranque-inicio');
    document.body.classList.add('modal-abierto');
    cargarInicio();
  }

  function cerrarInicio() {
    const el = $('#inicio');
    if (el) el.hidden = true;
    document.body.classList.remove('modal-abierto');
    try {
      const u = new URL(location.href);
      if (!u.searchParams.get('ticker')) u.searchParams.set('ticker', state.symbol);
      history.replaceState(null, '', u);
    } catch (_) {}
  }

  async function cargarInicio(force, callado) {
    if (inicioUI.cargando) return;
    inicioUI.cargando = true;
    const grid = $('#iniGrid');
    if (!callado && !inicioUI.datos && grid) {
      grid.innerHTML = '<div class="ini-pie">Cargando las listas…</div>';
    }
    try {
      const j = await apiJson('/api/inicio' + (force ? '?f=' + Date.now() : ''));
      inicioUI.datos = j;
      pintarInicio();
      // el resumen (valor / rendimiento / rueda) se pide aparte: si tarda o
      // falla, la portada igual se muestra
      if (!RES.listo) { RES.listo = true; cargarResumen(); }
    } catch (e) {
      if (!callado && grid) grid.innerHTML = '<div class="ini-pie">No pude leer las listas: ' + e.message + '</div>';
    } finally {
      inicioUI.cargando = false;
    }
  }

  /* ---- orden ---- */
  function ordenarListas(listas) {
    const ord = inicioUI.ordenListas;
    const out = listas.slice();
    if (ord === 'manual') return out;
    if (ord === 'nombre') return out.sort((a, b) => a.nombre.localeCompare(b.nombre));
    const val = (l) => {
      if (ord === 'mcap') {
        const caps = (l.simbolos || []).map((x) => x.mcap).filter((v) => v > 0);
        return caps.length ? caps.reduce((a, b) => a + b, 0) : null;
      }
      if (ord === 'vol') {
        // volumen operado del sector: promedio diario del último mes
        const vs = (l.simbolos || []).map((x) => x.vol21 || x.vol5 || x.vol).filter((v) => v > 0);
        return vs.length ? vs.reduce((a, b) => a + b, 0) : null;
      }
      const w = l[ord];
      return w ? w.med : null;
    };
    return out.sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va == null && vb == null) return a.nombre.localeCompare(b.nombre);
      if (va == null) return 1;
      if (vb == null) return -1;
      return vb - va;
    });
  }

  function ordenarPapeles(items) {
    const ord = inicioUI.ordenPapeles;
    const out = items.slice();
    if (ord === 'manual') return out;
    if (ord === 'nombre') return out.sort((a, b) => a.t.localeCompare(b.t));
    const campo = ord;
    const sirve = (v) => typeof v === 'number' && isFinite(v) && ((ord === 'mcap' || ord.startsWith('vol')) ? v > 0 : true);
    return out.sort((a, b) => {
      const va = a[campo], vb = b[campo];
      const ha = sirve(va), hb = sirve(vb);
      if (!ha && !hb) return a.t.localeCompare(b.t);
      if (!ha) return 1;
      if (!hb) return -1;
      return vb - va;
    });
  }

  function pintarChips() {
    const armar = (cont, tipo, actual) => {
      if (!cont) return;
      cont.innerHTML = ORDENES[tipo].map(([k, l]) =>
        `<button type="button" data-orden="${k}" class="${k === actual ? 'on' : ''}">${l}</button>`).join('');
    };
    armar($('#sortListas'), 'listas', inicioUI.ordenListas);
    armar($('#sortPapeles'), 'papeles', inicioUI.ordenPapeles);
    armar($('#sortCartera'), 'cartera', inicioUI.ordenCartera);
    // la flechita del orden de la cartera: el mismo chip invierte el sentido
    const sc = $('#sortCartera');
    if (sc) {
      const on = sc.querySelector('button[data-orden].on');
      if (on) on.dataset.dir = inicioUI.ordenCarteraAsc ? 'asc' : 'desc';
    }
  }

  // En las listas Cripto y Commodities el "ticker" es feo de leer (BTC-USD,
  // GC=F): en la portada se muestra el nombre corto, el símbolo real queda en
  // el tooltip y es el que abre el gráfico.
  const ALIAS_PAPEL = {
    'GC=F': 'ORO', 'SI=F': 'PLATA', 'HG=F': 'COBRE', 'PL=F': 'PLATINO',
    'CL=F': 'WTI', 'BZ=F': 'BRENT', 'NG=F': 'GAS', 'ZS=F': 'SOJA',
    'ZC=F': 'MAÍZ', 'ZW=F': 'TRIGO', 'KC=F': 'CAFÉ', 'SB=F': 'AZÚCAR',
    'CT=F': 'ALGODÓN', 'LE=F': 'GANADO',
  };
  const etiquetaPapel = (t) => ALIAS_PAPEL[t] || String(t).replace(/-USD$/, '');

  /** Mi cartera: solo los papeles que tengo, con peso y variaciones. */
  /** La segunda columna de la tabla puede medir plata o riesgo. En el celular
      no entran las dos: se elige una (y el título ordena por la que se ve). */
  const vistaCartera = () => (inicioUI.cartVista === 'riesgo' ? 'riesgo' : 'peso');

  function ordenarCartera(items) {
    const k = inicioUI.ordenCartera;
    const asc = !!inicioUI.ordenCarteraAsc;
    const val = (it) => (k === 'nombre' ? (it.nombre || it.t) : it[k]);
    return items.slice().sort((a, b) => {
      const va = val(a), vb = val(b);
      if (k === 'nombre') {
        const r = String(va).localeCompare(String(vb), 'es');
        return asc ? r : -r;
      }
      const na = (typeof va === 'number' && isFinite(va)) ? va : null;
      const nb = (typeof vb === 'number' && isFinite(vb)) ? vb : null;
      if (na == null && nb == null) return 0;
      if (na == null) return 1;   // los que no tienen el dato, siempre al final
      if (nb == null) return -1;
      return asc ? na - nb : nb - na;
    });
  }

  /* Desplegable de carteras: todas o una. Se arma con lo que devuelve el
     servidor (solo las que tienen posiciones). */
  function pintarCuentasCartera(cuentas) {
    const sel = $('#icCuenta');
    if (!sel) return;
    const quiere = inicioUI.cartCuenta || '';
    if (sel.dataset.firma !== JSON.stringify(cuentas.map((c) => [c.id, c.valor_usd]))) {
      sel.innerHTML = '<option value="">Todas las carteras</option>' + cuentas.map((c) =>
        `<option value="${c.id}">${c.nombre} · US$ ${num(c.valor_usd, 0)}</option>`).join('');
      sel.dataset.firma = JSON.stringify(cuentas.map((c) => [c.id, c.valor_usd]));
      sel.value = cuentas.some((c) => c.id === quiere) ? quiere : '';
    }
    if (!sel.dataset.enganchado) {
      sel.dataset.enganchado = '1';
      sel.addEventListener('change', () => {
        inicioUI.cartCuenta = sel.value;
        inicioUI.cartTodos = false;
        try { localStorage.setItem('visor.cartCuenta', sel.value); } catch (_) {}
        pintarCartera();
      });
    }
  }

  function pintarCartera() {
    const cont = $('#icGrid');
    const tot = $('#icTotal');
    if (!cont) return;
    const c = (inicioUI.datos || {}).cartera;
    // la demo pública se sirve sin cartera a propósito: se esconde la sección
    // entera en vez de mostrar un error de lectura
    if (c && c.oculta) {
      const card = $('#iniCartera');
      if (card) card.hidden = true;
      return;
    }
    if (!c || !Array.isArray(c.items) || !c.items.length) {
      if (tot) tot.textContent = '';
      cont.innerHTML = '<div class="ini-pie">No pude leer las posiciones de la cartera.</div>';
      return;
    }
    if (tot) {
      const hora = new Date(c.actualizado || (inicioUI.datos && inicioUI.datos.actualizado) || Date.now())
        .toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
      // en feriado o fin de semana la variación es la de la última rueda: decir
      // "día" ahí confunde (parece que el mercado se movió hoy)
      const ses = c.sesion || {};
      const etiquetaDia = ses.hoy_hay_rueda === false && ses.ultima
        ? `últ. rueda ${ses.ultima.slice(8, 10)}/${ses.ultima.slice(5, 7)}`
        : 'día';
      tot.textContent = `${c.papeles} papeles · US$ ${num(c.total_usd, 0)} · ${etiquetaDia} ${pctFmt(c.dia && c.dia.med)} · ${hora}`;
      if (c.ejemplo) {
        tot.textContent = `${c.papeles} papeles de ejemplo · US$ ${num(c.total_usd, 0)} · día ${pctFmt(c.dia && c.dia.med)}`;
        tot.title = 'Cartera ficticia de la demo: no son posiciones reales de nadie.';
      }
      // si una cuenta no respondió, el total está incompleto y hay que decirlo
      if (c.parcial) {
        const que = (c.faltan || []).join(', ');
        tot.textContent += ` · ⚠️ falta ${que || 'una cuenta'}`;
        tot.title = 'Una cuenta no respondió: el total y los pesos están incompletos. Tocá actualizar.';
      }
    }
    // desplegable de carteras: "todas" o una sola
    pintarCuentasCartera(c.cuentas || []);
    const cta = inicioUI.cartCuenta;
    let items = c.items.map((it) => {
      if (!cta) return it;
      const x = it.porCuenta && it.porCuenta[cta];
      if (!x || !(x.valor_usd > 0)) return null;
      // con una cuenta elegida, el peso y el resultado se recalculan sobre ESA
      // cartera: si no, el peso seguiría siendo sobre el total de todas
      const pnl = x.valor_usd - x.costo_usd;
      return {
        ...it,
        cantidad: x.cantidad,
        valor_usd: x.valor_usd,
        costo_usd: x.costo_usd,
        pnl_usd: Math.round(pnl * 100) / 100,
        pnl_pct: x.costo_usd > 0 ? Math.round((pnl / x.costo_usd) * 10000) / 100 : null,
      };
    }).filter(Boolean);
    const totalCta = items.reduce((a, it) => a + it.valor_usd, 0);
    if (cta) items = items.map((it) => ({ ...it, peso: totalCta > 0 ? Math.round((it.valor_usd / totalCta) * 10000) / 100 : null }));
    // El riesgo tiene que estar pegado ANTES de ordenar: si no, el orden por
    // "riesgo" compara un campo que todavía no existe y no ordena nada.
    const rie = (c.riesgo && c.riesgo.papeles) || {};
    if (Object.keys(rie).length) {
      items = items.map((it) => {
        const r = rie[it.t];
        return r ? { ...it, riesgo: r.riesgo, riesgoRatio: r.ratio, riesgoVol: r.vol } : it;
      });
    }
    items = ordenarCartera(items);
    // con una cartera elegida el encabezado muestra SU total, no el de todas
    if (cta && tot) {
      const nom = (c.cuentas || []).find((x) => x.id === cta);
      tot.textContent = items.length
        ? `${plural(items.length, 'papel', 'papeles')} · ${nom ? nom.nombre + ' · ' : ''}US$ ${num(totalCta, 0)}`
        : `Sin posiciones en ${nom ? nom.nombre : 'esa cartera'}`;
      tot.title = 'Total de la cartera elegida en el desplegable.';
    }
    const hayRiesgo = items.some((it) => typeof it.riesgo === 'number');
    const modo = $('#icModo');
    if (modo) modo.hidden = !hayRiesgo;
    const conc = $('#icConc');
    const rz = c.riesgo && c.riesgo.resumen;
    if (conc) {
      conc.hidden = !rz;
      if (rz) {
        conc.innerHTML = `<b>${num(rz.efectivos_peso, 0)}</b> papeles efectivos por peso · `
          + `<b>${num(rz.efectivos_riesgo, 0)}</b> por riesgo · el top 10 hace el `
          + `<b>${num(rz.top10_riesgo, 0)}%</b> del riesgo`
          + (rz.cobertura < 99 ? ` · calculado sobre el ${num(rz.cobertura, 0)}% de la cartera` : '');
        conc.title = 'Un papel efectivo es cuántos papeles iguales se comportarían como esta cartera. '
          + 'La diferencia entre peso y riesgo muestra la concentración real.';
      }
    }

    const maxPeso = items.reduce((a, it) => Math.max(a, it.peso || 0), 1);
    const maxRiesgo = items.reduce((a, it) => Math.max(a, it.riesgo || 0), 1);
    // en el celular 47 filas empujan todo lo demás: se corta y se despliega
    const TOPE = 12;
    const visibles = inicioUI.cartTodos ? items : items.slice(0, TOPE);
    // los títulos son botones: tocar uno ordena por esa columna (y vuelve a
    // tocarlo para dar vuelta el sentido)
    const th = (k, texto, clase) => {
      const on = inicioUI.ordenCartera === k;
      const flecha = on ? `<span class="fl">${inicioUI.ordenCarteraAsc ? '▲' : '▼'}</span>` : '';
      return `<span class="${clase} head"><button type="button" class="ic-sort${on ? ' on' : ''}" data-k="${k}">${texto}${flecha}</button></span>`;
    };
    const vista = hayRiesgo ? vistaCartera() : 'peso';
    const cabecera = `<div class="ic-row cab">
        ${th('nombre', 'Papel', 'ic-t')}
        ${vista === 'riesgo' ? th('riesgo', 'Riesgo', 'ic-peso') : th('peso', 'Peso en cartera', 'ic-peso')}
        ${th('dia', 'Día', 'ic-v')}
        ${th('w5d', '5R', 'ic-v')}
        ${th('w1m', '1M', 'ic-v')}
        ${th('pnl_pct', 'Total', 'ic-v')}
        ${th('valor_usd', 'Valor', 'ic-val h-val')}
      </div>`;
    cont.innerHTML = cabecera + visibles.map((it) => {
      const esRiesgo = vista === 'riesgo';
      const valor = esRiesgo ? it.riesgo : it.peso;
      const tope = esRiesgo ? maxRiesgo : maxPeso;
      const ancho = Math.max(2, Math.min(100, ((valor || 0) / tope) * 100));
      const etq = valor == null ? '—' : num(valor, 1) + '%';
      // el multiplicador dice cuántas veces más (o menos) pesa en riesgo que en plata
      const ratio = esRiesgo && it.riesgoRatio ? ` · ${num(it.riesgoRatio, 2)}× su peso en plata` : '';
      return `<button type="button" class="ic-row" data-t="${it.t}" title="${(it.nombre || it.t).replace(/"/g, '')} · ${num(it.cantidad, 0)} unidades · costo US$ ${num(it.costo_usd, 0)}${ratio}">
        <span class="ic-t">${etiquetaPapel(it.t)}</span>
        <span class="ic-peso">
          <span class="ic-bar${esRiesgo ? ' ic-bar-riesgo' : ''}"><span style="width:${ancho}%"></span></span>
          <span class="ic-pct">${etq}</span>
        </span>
        <span class="ic-v ${clasePct(it.dia)}">${pctFmt(it.dia)}</span>
        <span class="ic-v ${clasePct(it.w5d)}">${pctFmt(it.w5d)}</span>
        <span class="ic-v ${clasePct(it.w1m)}">${pctFmt(it.w1m)}</span>
        <span class="ic-v ${clasePct(it.pnl_pct)}" title="Desde la compra: US$ ${num(it.pnl_usd, 0)}">${pctFmt(it.pnl_pct)}</span>
        <span class="ic-val">US$ ${num(it.valor_usd, 0)}</span>
      </button>`;
    }).join('') + (items.length > TOPE
      ? `<button type="button" id="icVerMas" class="ini-ref">${inicioUI.cartTodos ? 'ver menos' : `ver los ${items.length - TOPE} restantes`}</button>`
      : '');

    cont.querySelectorAll('button.ic-sort').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const k = b.dataset.k;
        if (inicioUI.ordenCartera === k) inicioUI.ordenCarteraAsc = !inicioUI.ordenCarteraAsc;
        else { inicioUI.ordenCartera = k; inicioUI.ordenCarteraAsc = (k === 'nombre'); }
        try { localStorage.setItem('visor.ordenCartera', JSON.stringify([inicioUI.ordenCartera, inicioUI.ordenCarteraAsc])); } catch (_) {}
        pintarCartera();
      });
    });

    if (modo) {
      modo.querySelectorAll('.ic-modo-btn').forEach((b) => {
        b.classList.toggle('on', b.dataset.vista === vista);
        b.addEventListener('click', () => {
          inicioUI.cartVista = b.dataset.vista;
          // el orden sigue a la columna que se ve: si mirás riesgo, ordená por riesgo
          inicioUI.ordenCartera = inicioUI.cartVista;
          inicioUI.ordenCarteraAsc = false;
          try {
            localStorage.setItem('visor.cartVista', inicioUI.cartVista);
            localStorage.setItem('visor.ordenCartera', JSON.stringify([inicioUI.ordenCartera, inicioUI.ordenCarteraAsc]));
          } catch (_) {}
          pintarCartera();
        });
      });
    }

    const mas = $('#icVerMas');
    if (mas) mas.addEventListener('click', () => {
      inicioUI.cartTodos = !inicioUI.cartTodos;
      pintarCartera();
    });

    cont.querySelectorAll('button[data-t]').forEach((b) => {
      b.addEventListener('click', () => abrirPapel(b.dataset.t));
    });
    pintarBloques(c.riesgo);
  }

  /** Bloques de papeles que se mueven juntos: 54 papeles no son 54 apuestas.
      La barra mide el riesgo del bloque, que es lo que importa. */
  function pintarBloques(riesgo) {
    const card = $('#irBloques');
    const lista = $('#blqLista');
    if (!card || !lista) return;
    const bloques = (riesgo && riesgo.bloques) || [];
    if (!bloques.length) { card.hidden = true; return; }
    const rz = riesgo.resumen || {};
    card.hidden = false;
    const sub = $('#irBloquesSub');
    if (sub) {
      sub.textContent = rz.vol ? `vol ${num(rz.vol, 1)}% · ${rz.dias} ruedas` : '';
      sub.title = 'Volatilidad de la cartera con las correlaciones de cada papel '
        + 'menos la de tener tantos papeles. Ventana: último año.';
    }
    // 35 bloques de un papel cada uno no se leen: se muestran los que juntan
    // varios papeles o pesan de verdad, y el resto va como una sola línea
    const grandes = bloques.filter((x) => x.n > 1 || x.riesgo >= 4).slice(0, 6);
    const resto = bloques.filter((x) => !grandes.includes(x));
    const restoRiesgo = resto.reduce((a, x) => a + x.riesgo, 0);
    const restoPapeles = resto.reduce((a, x) => a + x.n, 0);
    const filas = grandes.map((b) => {
      const nombres = b.miembros.slice(0, 3).join(', ');
      const mas = b.n > 3 ? ` y ${b.n - 3} más` : '';
      const otro = b.n === 1 ? 'solo' : `${b.n} papeles`;
      return `<div class="blq-fila">
        <div>
          <div class="blq-nom">${nombres}${mas} <i>· ${otro}</i></div>
          <div class="blq-bar"><span style="width:${Math.max(2, Math.min(100, b.riesgo))}%"></span></div>
        </div>
        <div class="blq-num">${num(b.peso, 0)}% plata · <b>${num(b.riesgo, 0)}% riesgo</b></div>
      </div>`;
    });
    if (resto.length) {
      filas.push(`<div class="blq-fila blq-resto">
        <div class="blq-nom">${restoPapeles} papeles que se mueven por su cuenta</div>
        <div class="blq-num"><b>${num(restoRiesgo, 0)}% riesgo</b></div>
      </div>`);
    }
    lista.innerHTML = filas.join('');
  }

  /* ---------- resumen de cartera al estilo Revolut ----------
     Tres series que salen de la misma cuenta (server: /api/cartera-serie):
       valor     = lo que valen los papeles al cierre
       resultado = valor − aportes  (realizado + no realizado)
       rueda     = resultado(hoy) − resultado(ayer)
     Por eso comprar o vender NO se ve como ganancia en las barras. */
  // OJO con el orden: esto se evalúa al cargar el archivo. Estaba DESPUÉS del
  // try que lo usaba, así que el `const` todavía no existía (TDZ) y el catch
  // silencioso se comía el error: por eso el panel abría siempre en "todas las
  // cuentas" y "desde el principio" aunque hubiera algo guardado.
  const RANGOS_RES = { '1M': 31, '6M': 183, '1A': 366, '3A': 1096, 'MAX': 0 };
  const RES = {
    datos: null, cargando: false, cuenta: '', rango: 'MAX', listo: false, hit: new WeakMap(),
  };
  try {
    const guardado = localStorage.getItem('visor.rangoRes');
    if (guardado && RANGOS_RES[guardado] != null) RES.rango = guardado;
    RES.cuenta = localStorage.getItem('visor.cuentaRes') || '';
  } catch (_) {}

  async function cargarResumen() {
    if (RES.cargando) return;
    RES.cargando = true;
    try {
      const j = await apiJson('/api/cartera-serie' + (RES.cuenta ? '?cuenta=' + encodeURIComponent(RES.cuenta) : ''));
      RES.datos = j;
      armarCuentas(j.cuentas);
      if (!resumenEnganchado) engancharResumen();
      pintarResumen();
    } catch (e) {
      const sec = $('#iniResumen');
      if (sec) sec.hidden = true;
      console.warn('resumen de cartera:', e.message);
    } finally {
      RES.cargando = false;
    }
  }

  function armarCuentas(cuentas) {
    const sel = $('#irCuenta');
    if (!sel) return;
    // si la cuenta recordada ya no existe, se vuelve a "todas" en vez de quedar
    // pidiendo una cartera fantasma
    if (RES.cuenta && (cuentas || []).length && !(cuentas || []).some((c) => c.id === RES.cuenta)) {
      RES.cuenta = '';
      try { localStorage.removeItem('visor.cuentaRes'); } catch (_) {}
    }
    sel.innerHTML = '<option value="">Todas las cuentas</option>' +
      (cuentas || []).map((c) => `<option value="${c.id}">${c.nombre}</option>`).join('');
    sel.value = RES.cuenta;
  }

  function recorteRes(puntos) {
    const dias = RANGOS_RES[RES.rango] || 0;
    if (!dias || !puntos.length) return puntos || [];
    const desde = new Date(Date.now() - dias * 864e5).toISOString().slice(0, 10);
    return puntos.filter((p) => p.f >= desde);
  }

  /* ---- canvas: preparación y dibujo ---- */
  function irCtx(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(60, cv.clientWidth || 300);
    const h = Math.max(30, cv.clientHeight || 120);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  const irFecha = (iso) => {
    const d = new Date(iso + 'T12:00:00Z');
    return d.toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: '2-digit' });
  };

  function irLinea(cv, valores, fechas, opciones) {
    const { ctx, w, h } = irCtx(cv);
    const o = opciones || {};
    const color = o.color || '#3fbf7f';
    const n = valores.length;
    if (n < 2) {
      ctx.fillStyle = '#63717f';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('sin datos en este período', 4, h / 2);
      return;
    }
    let min = Math.min.apply(null, valores);
    let max = Math.max.apply(null, valores);
    // la segunda serie comparte escala: si no entra en el min/max, se sale del
    // canvas y la línea punteada aparece cortada
    const extra = o.extra && o.extra.valores && o.extra.valores.length === n ? o.extra : null;
    if (extra) {
      for (const v of extra.valores) {
        if (Number.isFinite(v)) { min = Math.min(min, v); max = Math.max(max, v); }
      }
    }
    if (o.cero) { min = Math.min(min, 0); max = Math.max(max, 0); }
    if (!(max > min)) { max = min + 1; min -= 1; }
    const arriba = 8, abajo = 4, izq = 1, der = 1;
    const X = (i) => izq + (w - izq - der) * (i / (n - 1));
    const Y = (v) => arriba + (h - arriba - abajo) * (1 - (v - min) / (max - min));

    // relleno suave
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, o.relleno || 'rgba(63,191,127,.28)');
    grad.addColorStop(1, 'rgba(63,191,127,0)');
    ctx.beginPath();
    ctx.moveTo(X(0), Y(valores[0]));
    for (let i = 1; i < n; i++) ctx.lineTo(X(i), Y(valores[i]));
    ctx.lineTo(X(n - 1), h - abajo);
    ctx.lineTo(X(0), h - abajo);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // serie punteada: el dinero aportado. Va primero para que la línea del
    // valor quede arriba suyo.
    if (extra) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = extra.color || 'rgba(139,150,168,.85)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(X(0), Y(extra.valores[0]));
      for (let i = 1; i < n; i++) ctx.lineTo(X(i), Y(extra.valores[i]));
      ctx.stroke();
      ctx.restore();
      // marcas donde entró o salió plata: un punto en cada escalón del aporte
      ctx.save();
      ctx.fillStyle = extra.puntos || '#8b96a8';
      for (let i = 0; i < n; i++) {
        const prev = i === 0 ? extra.valores[0] : extra.valores[i - 1];
        // sólo los movimientos que se ven: una marca por cada compra chica
        // llenaba el gráfico de puntos y no aportaba nada
        if (Math.abs((extra.valores[i] || 0) - (prev || 0)) >= 300) {
          ctx.beginPath();
          ctx.arc(X(i), Y(extra.valores[i]), 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // línea
    ctx.beginPath();
    ctx.moveTo(X(0), Y(valores[0]));
    for (let i = 1; i < n; i++) ctx.lineTo(X(i), Y(valores[i]));
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // cero punteado cuando el rango cruza el cero (rendimiento)
    if (o.cero && min < 0 && max > 0) {
      const y0 = Y(0);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(139,150,168,.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y0);
      ctx.lineTo(w, y0);
      ctx.stroke();
      ctx.restore();
    }

    // último punto
    ctx.beginPath();
    ctx.arc(X(n - 1) - 1.5, Y(valores[n - 1]), 2.6, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    RES.hit.set(cv, { X, n, valores, fechas, Y, w, h, tipo: 'linea',
                   extra: extra ? extra.valores : null, extraLbl: extra ? extra.etiqueta : null });
  }

  function irBarras(cv, filas) {
    const { ctx, w, h } = irCtx(cv);
    const n = filas.length;
    if (!n) {
      ctx.fillStyle = '#63717f';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('sin ruedas en este período', 4, h / 2);
      return;
    }
    let maxAbs = 0;
    for (const f of filas) maxAbs = Math.max(maxAbs, Math.abs(f.d || 0));
    if (!(maxAbs > 0)) maxAbs = 1;
    const arriba = 8, abajo = 4;
    const alto = h - arriba - abajo;
    const y0 = arriba + alto / 2;
    const paso = w / n;
    const ancho = Math.max(2, Math.min(18, paso * 0.62));
    const escala = (alto / 2) / maxAbs;

    // base
    ctx.strokeStyle = 'rgba(139,150,168,.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y0) + .5);
    ctx.lineTo(w, Math.round(y0) + .5);
    ctx.stroke();

    filas.forEach((f, i) => {
      const v = f.d || 0;
      const x = paso * (i + 0.5) - ancho / 2;
      const altoBarra = Math.max(1.5, Math.abs(v) * escala);
      ctx.fillStyle = v >= 0 ? '#26a69a' : '#ef5350';
      if (v >= 0) ctx.fillRect(x, y0 - altoBarra, ancho, altoBarra);
      else ctx.fillRect(x, y0, ancho, altoBarra);
    });

    RES.hit.set(cv, { paso, n, filas, w, h, tipo: 'barras' });
  }

  /** Rendimiento año por año: una barra por año desde el índice TWR. */
  function irAnos(cv, filas) {
    const { ctx, w, h } = irCtx(cv);
    if (!filas || !filas.length) {
      ctx.fillStyle = '#63717f';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('sin datos en este período', 4, h / 2);
      return;
    }
    const arriba = 16, abajo = 26;
    const alto = h - arriba - abajo;
    let maxAbs = 0;
    for (const f of filas) maxAbs = Math.max(maxAbs, Math.abs(f.pct || 0));
    if (!(maxAbs > 0)) maxAbs = 1;
    const y0 = arriba + alto / 2;
    const paso = w / filas.length;
    const ancho = Math.max(10, Math.min(46, paso * 0.5));
    const escala = (alto / 2) / maxAbs;

    ctx.strokeStyle = 'rgba(139,150,168,.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y0) + .5);
    ctx.lineTo(w, Math.round(y0) + .5);
    ctx.stroke();

    ctx.font = '600 10.5px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    filas.forEach((f, i) => {
      const v = f.pct || 0;
      const x = paso * (i + 0.5);
      const altoBarra = Math.max(1.5, Math.abs(v) * escala);
      ctx.fillStyle = v >= 0 ? '#26a69a' : '#ef5350';
      if (v >= 0) ctx.fillRect(x - ancho / 2, y0 - altoBarra, ancho, altoBarra);
      else ctx.fillRect(x - ancho / 2, y0, ancho, altoBarra);
      // % arriba (o abajo) de la barra y el año debajo del eje
      const etq = (v > 0 ? '+' : v < 0 ? '−' : '') + num(Math.abs(v), 1) + '%';
      ctx.fillStyle = v >= 0 ? '#7fd8c4' : '#f08a88';
      const ty = v >= 0 ? y0 - altoBarra - 5 : y0 + altoBarra + 11;
      ctx.fillText(etq, x, Math.max(10, Math.min(h - abajo + 3, ty)));
      ctx.fillStyle = f.parcial ? '#5f6b7c' : '#8b96a8';
      ctx.font = '10.5px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(f.parcial ? f.año + '*' : String(f.año), x, h - 4);
      ctx.font = '600 10.5px ui-sans-serif, system-ui, sans-serif';
    });
    ctx.textAlign = 'start';
    RES.hit.set(cv, { tipo: 'barras', paso, n: filas.length, filas: filas.map((f) => ({ d: f.pct, f: String(f.año) })), w, h });
  }

  function pintarResumen() {
    const sec = $('#iniResumen');
    const d = RES.datos;
    if (!sec || !d) return;
    const todos = d.puntos || [];
    if (!todos.length) { sec.hidden = true; return; }
    sec.hidden = false;

    const puntos = recorteRes(todos);
    if (puntos.length < 2) { sec.hidden = true; return; }
    const ult = puntos[puntos.length - 1];
    const primero = puntos[0];
    // TODO LO QUE SE MUESTRA ES DEL PERÍODO ELEGIDO: si mirás el último mes,
    // el número grande, el porcentaje y el desglose son del último mes
    const dTotal = (ult.r || 0) - (primero.r || 0);
    const dDiv = (ult.dv || 0) - (primero.dv || 0);
    const dRe = (ult.re || 0) - (primero.re || 0);
    const dNoRe = (ult.nr || 0) - (primero.nr || 0);
    // lo que no cierra contra la ganancia del período: ventas cuyo costo no está
    // en el libro (compras que el broker no devuelve). Se muestra, no se esconde
    const dAj = Math.round(dTotal) - Math.round(dRe) - Math.round(dNoRe) - Math.round(dDiv);
    const pctPeriodo = (ult.a || 0) > 500 ? (dTotal / ult.a) * 100 : null;
    const NOMBRE = { '1M': 'último mes', '6M': 'últimos 6 meses', '1A': 'último año', '3A': 'últimos 3 años', MAX: 'desde el principio' };

    // --- valor total ---
    const vEl = $('#irValor');
    if (vEl) {
      const cls = dTotal >= 0 ? 'ir-up' : 'ir-down';
      const flecha = dTotal >= 0 ? '▲' : '▼';
      vEl.innerHTML = 'US$ ' + num(ult.v, 0) +
        `<span class="ir-sub ${cls}">${flecha} US$ ${num(Math.abs(dTotal), 0)}` +
        (pctPeriodo == null ? '' : ` (${num(Math.abs(pctPeriodo), 1)}%)`) + '</span>';
    }
    // Dos líneas: lo que vale la cartera (llena) y la plata que pusiste
    // (punteada). Si entró un aporte, la llena sube aunque el mercado no: la
    // punteada lo explica sin que haya que leer los números.
    const aportes = puntos.map((p) => p.a);
    const hayAportes = aportes.some((a, i) => i > 0 && Math.abs((a || 0) - (aportes[0] || 0)) > 1);
    irLinea($('#cvValor'), puntos.map((p) => p.v), puntos.map((p) => p.f), {
      extra: { valores: aportes, color: 'rgba(139,150,168,.9)', etiqueta: 'aportado' },
    });
    const lg = $('#irLeyendaValor');
    if (lg) lg.hidden = !hayAportes;

    // --- riesgo: TWR, caída desde el máximo, volatilidad y Sharpe ---
    // El número grande es el retorno ponderado por tiempo: se encadena el
    // retorno de cada rueda descontando el aporte de ese día, así la plata que
    // entra no se cuenta como rendimiento. El de siempre (sobre lo aportado)
    // queda abajo, chico: responde otra pregunta y no se esconde.
    const hayIndice = puntos.every((p) => Number.isFinite(p.ri) && p.ri > 0);
    const ri = hayIndice ? puntos.map((p) => p.ri) : null;
    const baseRi = ri ? ri[0] : null;
    const twrPct = ri ? ri.map((x) => (x / baseRi - 1) * 100) : null;
    const pctTwr = twrPct ? twrPct[twrPct.length - 1] : null;

    // caída desde el máximo: cada punto contra el pico que hubo hasta ahí
    let ddSerie = null, ddMax = 0, ddHoy = 0;
    if (ri) {
      let pico = ri[0];
      ddSerie = ri.map((x) => {
        if (x > pico) pico = x;
        const dd = (x / pico - 1) * 100;
        if (dd < ddMax) ddMax = dd;
        ddHoy = dd;
        return dd;
      });
    }

    // volatilidad y Sharpe sobre los retornos diarios del índice
    let vol = null, sharpe = null;
    if (ri && ri.length > 3) {
      const rets = [];
      for (let i = 1; i < ri.length; i++) rets.push(ri[i] / ri[i - 1] - 1);
      const media = rets.reduce((a, b) => a + b, 0) / rets.length;
      const varianza = rets.reduce((a, b) => a + (b - media) ** 2, 0) / rets.length;
      vol = Math.sqrt(varianza * 252) * 100;
      // sin tasa libre de riesgo: es el Sharpe "crudo", comparable contra sí mismo
      if (vol > 0.01) sharpe = (media * 252) / (vol / 100);
    }

    // --- rendimiento ---
    const rEl = $('#irRend');
    const valorTwr = pctTwr == null ? pctPeriodo : pctTwr;
    if (rEl) {
      const cls = valorTwr == null ? '' : valorTwr >= 0 ? 'ir-up' : 'ir-down';
      rEl.innerHTML = `<span class="${cls}">${valorTwr == null ? '—' : (valorTwr > 0 ? '+' : valorTwr < 0 ? '−' : '') + num(Math.abs(valorTwr), 2) + '%'}</span>`;
    }
    const alt = $('#irRendAlt');
    if (alt) {
      const cls = pctPeriodo == null ? '' : pctPeriodo >= 0 ? 'ir-up' : 'ir-down';
      alt.innerHTML = pctPeriodo == null ? ''
        : `contando aportes: <b class="${cls}">${pctPeriodo > 0 ? '+' : pctPeriodo < 0 ? '−' : ''}${num(Math.abs(pctPeriodo), 2)}%</b>`;
    }

    // la curva del rendimiento también pasa a ser la del TWR (la que explica el
    // número grande); si el servidor no manda el índice, sigue como antes
    const conPct = puntos.filter((p) => (ult.a || 0) > 500);
    const pcts = twrPct ? conPct.map((p) => (p.ri / baseRi - 1) * 100)
      : conPct.map((p) => (((p.r || 0) - (primero.r || 0)) / ult.a) * 100);
    const signo = (pctTwr == null ? (pctPeriodo || 0) : pctTwr) >= 0;
    irLinea($('#cvRend'), pcts, conPct.map((p) => p.f), {
      cero: true,
      color: signo ? '#3fbf7f' : '#e05a5a',
      relleno: signo ? 'rgba(63,191,127,.25)' : 'rgba(224,90,90,.25)',
    });

    // franja de caída: siempre bajo cero, roja, sin suavizar
    const cvDD = $('#cvDD');
    if (cvDD && ddSerie) {
      const filtrados = puntos.map((p, i) => ({ f: p.f, dd: ddSerie[i] }));
      irLinea(cvDD, filtrados.map((x) => x.dd), filtrados.map((x) => x.f), {
        color: '#e05a5a', relleno: 'rgba(224,90,90,.18)',
      });
    } else if (cvDD) {
      const c2 = irCtx(cvDD);
      c2.ctx.fillStyle = '#63717f';
      c2.ctx.font = '11px system-ui, sans-serif';
      c2.ctx.fillText('sin datos de riesgo', 4, c2.h / 2);
    }

    // --- rendimiento año por año ---
    // cada año se mide con el índice TWR: se toma el valor del índice en la
    // última rueda del año contra la última del año anterior, así los aportes
    // no se cuelan como rendimiento
    let porAnio = [];
    let cagr = null;
    if (ri) {
      // un año con menos de ~11 meses de datos no es comparable con uno entero
      const meses = new Map();
      for (const p of puntos) {
        const a = p.f.slice(0, 4);
        if (!meses.has(a)) meses.set(a, []);
        meses.get(a).push(p.f);
      }
      const ultimoDe = new Map();
      puntos.forEach((p, i) => ultimoDe.set(p.f.slice(0, 4), i));
      const completo = (a) => {
        const fs = meses.get(a) || [];
        if (!fs.length) return false;
        return fs[0] <= a + '-02-01' && fs[fs.length - 1] >= a + '-12-15';
      };
      let previo = ri[0];
      for (const [anio, idx] of [...ultimoDe.entries()].sort()) {
        const fin = ri[idx];
        if (previo > 0 && fin > 0) {
          porAnio.push({ año: anio, pct: (fin / previo - 1) * 100, parcial: !completo(anio) });
        }
        previo = fin;
      }
      // anualizado del período (TIR geométrica): cuánto rinde por año el tramo
      const dias = (Date.parse(puntos[puntos.length - 1].f) - Date.parse(puntos[0].f)) / 864e5;
      const crec = ri[ri.length - 1] / ri[0];
      if (dias > 60 && crec > 0) cagr = (Math.pow(crec, 365 / dias) - 1) * 100;
    }
    irAnos($('#cvAnos'), porAnio);
    const subAnos = $('#irAnosSub');
    if (subAnos) {
      const asterisco = porAnio.some((x) => x.parcial) ? ' · * año incompleto' : '';
      subAnos.textContent = (cagr == null ? ''
        : `promedio ${cagr > 0 ? '+' : '−'}${num(Math.abs(cagr), 1)}% anual`) + asterisco;
    }

    // chips: los cuatro números, en una línea que no molesta
    const chips = $('#irChips');
    if (chips) {
      const firma = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + num(Math.abs(v), 1) + '%';
      const partes = [];
      if (cagr != null) {
        partes.push(`Anual <b class="${cagr >= 0 ? 'ir-up' : 'ir-down'}">${cagr > 0 ? '+' : '−'}${num(Math.abs(cagr), 1)}%</b>`);
      }
      if (ddSerie) {
        partes.push(`Peor caída <b class="ir-down">${firma(ddMax)}</b>`);
        partes.push(`Hoy <b class="${ddHoy < -0.05 ? 'ir-down' : ''}">${firma(ddHoy)}</b>`);
      }
      if (vol != null && isFinite(vol)) partes.push(`Vol <b>${num(vol, 1)}%</b>`);
      if (sharpe != null && isFinite(sharpe)) {
        const st = (sharpe < 0 ? '−' : '') + num(Math.abs(sharpe), 2);
        partes.push(`Sharpe <b class="${sharpe < 0 ? 'ir-down' : ''}">${st}</b>`);
      }
      chips.innerHTML = partes.length ? partes.map((x) => `<span>${x}</span>`).join('') : '';
    }

    // --- resultado por rueda (últimas 21 ruedas del período) ---
    const conRueda = puntos.filter((p) => p.d != null).slice(-21);
    irBarras($('#cvPnl'), conRueda);
    const sub = $('#irPnlSub');
    if (sub) {
      const suma = conRueda.reduce((a, p) => a + (p.d || 0), 0);
      sub.textContent = conRueda.length
        ? `${conRueda.length} ruedas · ${suma >= 0 ? '+' : '−'}US$ ${num(Math.abs(suma), 0)}`
        : '';
    }

    // --- desglose del resultado, como en Revolut ---
    const tot = $('#irTotal'), re = $('#irRealizado'), nr = $('#irNoRealizado'), dv = $('#irDiv');
    const firmado = (v) => (Math.abs(v) < 0.5 ? 'US$ 0' : (v < 0 ? '−' : '+') + 'US$ ' + num(Math.abs(v), 0));
    const clase = (v) => (v >= 0 ? 'ir-up' : 'ir-down');
    if (tot) {
      tot.textContent = firmado(dTotal);
      tot.className = clase(dTotal);
    }
    if (re) { re.textContent = firmado(dRe); re.className = clase(dRe); }
    if (nr) { nr.textContent = firmado(dNoRe); nr.className = clase(dNoRe); }
    if (dv) { dv.textContent = firmado(dDiv); dv.className = clase(dDiv); }
    const ajFila = $('#irAjFila'), ajEl = $('#irAj');
    if (ajFila && ajEl) {
      ajFila.hidden = Math.abs(dAj) < 1;
      ajEl.textContent = firmado(dAj);
      ajEl.className = 'ir-ajuste';
    }
    const lblTot = $('#irTotLbl');
    if (lblTot) lblTot.textContent = 'Ganancia del período · ' + (NOMBRE[RES.rango] || 'período');

    // --- pie: de dónde sale cada número ---
    const pie = $('#irPie');
    if (pie) {
      const res = ult.r || 0;
      pie.innerHTML =
        `<span>Aportado <b>US$ ${num(ult.a, 0)}</b></span>` +
        `<span>Valor <b>US$ ${num(ult.v, 0)}</b></span>`;
    }

    // --- nota al costado ---
    const nota = $('#irNota');
    if (nota) {
      const partes = [];
      if (RES.cuenta) {
        const c = (d.cuentas || []).find((x) => x.id === RES.cuenta);
        partes.push(c ? c.nombre : RES.cuenta);
      }
      partes.push(`reconstruido desde ${todos.length} ruedas de tu libro de operaciones`);
      if (d.sin_serie && d.sin_serie.length) {
        partes.push(`sin serie diaria: ${d.sin_serie.join(', ')}`);
      }
      nota.textContent = partes.join(' · ');
    }
  }

  /* tooltip compartido por los tres canvas */
  function irTooltip(e, cv) {
    const g = RES.hit.get(cv);
    const tip = $('#irTip');
    if (!g || !tip) return;
    const r = cv.getBoundingClientRect();
    const x = e.clientX - r.left;
    const sec = $('#iniResumen');
    const caja = sec.getBoundingClientRect();
    let texto = '';
    if (g.tipo === 'linea') {
      const i = Math.max(0, Math.min(g.n - 1, Math.round((x / Math.max(1, g.w)) * (g.n - 1))));
      const f = g.fechas[i];
      const v = g.valores[i];
      texto = `<div class="t-f">${irFecha(f)}</div><div class="t-v">${num(v, 2)}</div>`;
      if (g.extra) {
        texto += `<div class="t-f">aportado ${num(g.extra[i], 0)}</div>`;
      }
    } else {
      const i = Math.max(0, Math.min(g.n - 1, Math.floor(x / Math.max(1, g.paso))));
      const f = g.filas[i];
      if (!f) return;
      const v = f.d || 0;
      texto = `<div class="t-f">${irFecha(f.f)}</div>` +
        `<div class="t-v ${v >= 0 ? 'ir-up' : 'ir-down'}">${v < 0 ? '−' : '+'}US$ ${num(Math.abs(v), 2)}</div>`;
    }
    tip.innerHTML = texto;
    tip.hidden = false;
    const px = r.left - caja.left + x;
    const ancho = tip.offsetWidth || 90;
    tip.style.left = Math.max(0, Math.min(caja.width - ancho, px + 10)) + 'px';
    tip.style.top = (r.top - caja.top + 8) + 'px';
  }

  function engancharResumen() {
    const sec = $('#iniResumen');
    if (!sec) return;
    const selC = $('#irCuenta');
    const selR = $('#irRango');
    if (selC) {
      selC.value = RES.cuenta;
      selC.addEventListener('change', () => {
        RES.cuenta = selC.value;
        try { localStorage.setItem('visor.cuentaRes', RES.cuenta); } catch (_) {}
        cargarResumen();
      });
    }
    if (selR) {
      selR.value = RES.rango;
      selR.addEventListener('change', () => {
        RES.rango = selR.value;
        try { localStorage.setItem('visor.rangoRes', RES.rango); } catch (_) {}
        pintarResumen();
      });
    }
    for (const id of ['#cvValor', '#cvRend', '#cvPnl']) {
      const cv = $(id);
      if (!cv) continue;
      cv.addEventListener('pointermove', (e) => irTooltip(e, cv));
      cv.addEventListener('pointerleave', () => {
        const tip = $('#irTip');
        if (tip) tip.hidden = true;
      });
    }
    window.addEventListener('resize', () => { if (RES.datos) pintarResumen(); });
    resumenEnganchado = true;
  }
  let resumenEnganchado = false;

  function pintarInicio() {
    const d = inicioUI.datos;
    if (!d) return;

    pintarChips();
    pintarCartera();
    if (RES.datos) pintarResumen();

    // La franja global (día / 5 ruedas / 1 mes de todo el universo) se sacó:
    // promediar listas distintas no dice nada útil y competía con el número
    // real de cada lista, que es el que se usa para decidir.
    const listas = ordenarListas(d.listas || []);
    const grid = $('#iniGrid');
    if (!grid) return;

    const manualPapeles = inicioUI.ordenPapeles === 'manual';
    grid.innerHTML = listas.map((l) => {
      const modo = (inicioUI.modo && inicioUI.modo[l.id]) || 'dia';
      const ESCALA = { dia: 3, w5d: 6, w1m: 10 };
      const vals = ['dia', 'w5d', 'w1m'].map((k) => {
        const w = l[k] || {};
        return `<div class="ini-v ${k === modo ? 'on' : ''}" data-k="${k}" data-lista="${l.id}" title="Pintar la tira por ${k === 'dia' ? 'día' : k === 'w5d' ? '5 ruedas' : '1 mes'}"><span class="v-lbl">${k === 'dia' ? 'día' : k === 'w5d' ? '5 ruedas' : '1 mes'}</span>
          <span class="v-num ${clasePct(w.med)}">${pctFmt(w.med)}</span></div>`;
      }).join('');
      const items = ordenarPapeles(l.simbolos || []);
      const celdas = items.map((it) => {
        const tip = `${it.t} · ${capFmt(it.mcap)} · día ${pctFmt(it.dia)} · 5 ruedas ${pctFmt(it.w5d)} · 1 mes ${pctFmt(it.w1m)}`
          + ` · operado: ${capFmt(it.vol)} hoy · ${capFmt(it.vol5)} prom. 5R · ${capFmt(it.vol21)} prom. 1M`;
        return `<button data-t="${it.t}"${manualPapeles ? ' class="movible"' : ''} style="background:${colorPct(it[modo], ESCALA[modo])}" title="${tip}">${etiquetaPapel(it.t)}</button>`;
      }).join('');
      const w = l.dia || {};
      const breadth = w.sube != null ? `${w.sube} de ${w.n} en verde hoy` : 'sin datos de hoy';
      return `<article class="ini-card" data-lista="${l.id}">
        <header><button class="ini-grip" title="Arrastrar para mover la lista" aria-label="Mover lista"><svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><circle cx="6" cy="4" r="1.3"/><circle cx="10" cy="4" r="1.3"/><circle cx="6" cy="8" r="1.3"/><circle cx="10" cy="8" r="1.3"/><circle cx="6" cy="12" r="1.3"/><circle cx="10" cy="12" r="1.3"/></svg></button><h2>${l.nombre}</h2><span class="ini-n">${(l.simbolos || []).length}</span></header>
        <div class="ini-vals">${vals}</div>
        <div class="ini-strip" data-lista="${l.id}">${celdas}</div>
        <div class="ini-breadth">${breadth}</div>
      </article>`;
    }).join('');

    // click en día / 5 ruedas / 1 mes: repinta la tira de esa lista con esa ventana
    grid.querySelectorAll('.ini-v[data-k]').forEach((v) => {
      v.addEventListener('click', () => {
        inicioUI.modo = inicioUI.modo || {};
        inicioUI.modo[v.dataset.lista] = v.dataset.k;
        pintarInicio();
      });
    });

    grid.querySelectorAll('button[data-t]').forEach((b) => {
      b.addEventListener('click', () => {
        // si venía de un arrastre, el click no debe abrir el gráfico
        if (b.dataset.arrastro === '1') { b.dataset.arrastro = '0'; return; }
        abrirPapel(b.dataset.t);
      });
    });

    const pie = $('#iniPie');
    if (pie) {
      // la hora que importa es cuándo publicó el monitor, no cuándo pedimos
      const cuando = d.monitor_actualizado ? new Date(d.monitor_actualizado) : new Date(d.actualizado || Date.now());
      const hora = cuando.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
      pie.innerHTML = `${d.global.papelES} papeles en ${listas.length} listas · datos ${d.fuente === 'monitor' ? 'del monitor' : 'de la base local'} (${hora}) · click en un papel para abrir su gráfico · <button type="button" id="iniRefresh" class="ini-ref">actualizar</button>`;
      const ref = $('#iniRefresh');
      if (ref) ref.addEventListener('click', () => cargarInicio(true));
      // el monitor publica a los :25 y :55; con esto la portada lo toma dentro
      // de los 5 minutos, sin que haya que recargar a mano
      if (!inicioUI.timerPoll) {
        inicioUI.timerPoll = setInterval(() => {
          if (document.visibilityState !== 'visible') return;
          cargarInicio(false, true);
        }, 5 * 60 * 1000);
      }
    }
  }

  async function abrirPapel(t) {
    cerrarInicio();
    if (t !== state.symbol) { try { await switchSymbol(t); } catch (_) {} }
    try {
      const u = new URL(location.href);
      u.searchParams.set('ticker', t);
      history.replaceState(null, '', u);
    } catch (_) {}
  }

  /* ---- arrastrar listas y papeles ---- */
  const mover = { el: null, cont: null, tipo: null, x0: 0, y0: 0, activo: false, hold: null, cambio: false };

  function destinoEn(cont, el, x, y) {
    const hijos = [...cont.children].filter((c) => c !== el && c.nodeType === 1 &&
      (cont.id === 'iniGrid' ? c.classList.contains('ini-card') : true));
    for (let i = 0; i < hijos.length; i++) {
      const r = hijos[i].getBoundingClientRect();
      const fila = y > r.bottom - 1;
      const mismaFila = y >= r.top - 1 && y <= r.bottom + 1;
      if (fila) continue;
      if (mismaFila && x > r.left + r.width / 2) continue;
      return hijos[i];
    }
    return null;
  }

  function arrancarMover() {
    if (!mover.el) return;
    mover.activo = true;
    mover.cambio = false;
    mover.el.classList.add('arrastrando');
    if (mover.tipo === 'lista') mover.el.classList.add('drop-aqui');
    document.body.classList.add('arrastrando-algo');
    mover.movEv = (e) => moverMover(e);
    mover.upEv = (e) => soltarMover(e);
    window.addEventListener('pointermove', mover.movEv, { passive: false });
    window.addEventListener('pointerup', mover.upEv);
    window.addEventListener('pointercancel', mover.upEv);
    mover.touchEv = (e) => { if (e.cancelable) e.preventDefault(); };
    document.addEventListener('touchmove', mover.touchEv, { passive: false });
  }

  function moverMover(e) {
    if (!mover.activo) return;
    if (e.cancelable) e.preventDefault();
    mover.cambio = true;
    const cont = mover.cont, el = mover.el;
    const dest = destinoEn(cont, el, e.clientX, e.clientY);
    const actual = el.nextElementSibling;
    if (dest === actual) return;
    if (!dest) { if (cont.lastElementChild !== el) cont.appendChild(el); return; }
    if (dest.nextElementSibling === el) return;
    cont.insertBefore(el, dest);
  }

  async function soltarMover() {
    if (!mover.el) return;
    const { el, cont, tipo, activo, cambio } = mover;
    clearTimeout(mover.hold);
    if (mover.movEv) window.removeEventListener('pointermove', mover.movEv);
    if (mover.upEv) { window.removeEventListener('pointerup', mover.upEv); window.removeEventListener('pointercancel', mover.upEv); }
    if (mover.touchEv) document.removeEventListener('touchmove', mover.touchEv);
    document.body.classList.remove('arrastrando-algo');
    el.classList.remove('arrastrando', 'drop-aqui');
    mover.el = null; mover.cont = null; mover.tipo = null; mover.activo = false; mover.cambio = false;
    if (!activo || !cambio) return;

    if (tipo === 'lista') {
      const ids = [...cont.children].filter((c) => c.classList.contains('ini-card')).map((c) => c.dataset.lista);
      guardarOrden(ids, null);
    } else if (tipo === 'papel') {
      const listaId = cont.dataset.lista;
      const tickers = [...cont.children].filter((c) => c.dataset.t).map((c) => c.dataset.t);
      el.dataset.arrastro = '1';
      setTimeout(() => { if (el.dataset) el.dataset.arrastro = '0'; }, 400);
      guardarOrden(null, { listaId, tickers });
    }
  }

  async function guardarOrden(idsListas, cambioPapeles) {
    if (inicioUI.guardando) { inicioUI.pendiente = true; return; }
    inicioUI.guardando = true;
    try {
      const r = await fetch('/api/listas');
      const j = await r.json();
      let listas = (j.listas || []).slice();
      if (idsListas) {
        const porId = new Map(listas.map((l) => [l.id, l]));
        const nuevas = idsListas.map((id) => porId.get(id)).filter(Boolean);
        for (const l of listas) if (!idsListas.includes(l.id)) nuevas.push(l);
        listas = nuevas;
      }
      if (cambioPapeles) {
        listas = listas.map((l) => l.id === cambioPapeles.listaId
          ? { ...l, simbolos: cambioPapeles.tickers.slice() }
          : l);
      }
      const g = await fetch('/api/listas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listas }),
      });
      if (!g.ok) throw new Error('no se pudo guardar');
      // el orden nuevo manda: se relee para que las tarjetas queden como quedaron
      await cargarInicio(true, true);
    } catch (e) {
      console.warn('orden:', e.message);
      cargarInicio(true, true);
    } finally {
      inicioUI.guardando = false;
      if (inicioUI.pendiente) { inicioUI.pendiente = false; }
    }
  }

  function engancharArrastre(grid) {
    if (!grid || grid.dataset.arrastreListo) return;
    grid.dataset.arrastreListo = '1';

    grid.addEventListener('pointerdown', (e) => {
      if (e.button != null && e.button !== 0) return;
      const grip = e.target.closest('.ini-grip');
      const chip = e.target.closest('.ini-strip button[data-t]');
      let el = null, cont = null, tipo = null;
      if (grip && inicioUI.ordenListas === 'manual') {
        el = grip.closest('.ini-card'); cont = grid; tipo = 'lista';
      } else if (chip && inicioUI.ordenPapeles === 'manual') {
        el = chip; cont = chip.closest('.ini-strip'); tipo = 'papel';
      }
      if (!el) return;
      mover.el = el; mover.cont = cont; mover.tipo = tipo;
      mover.x0 = e.clientX; mover.y0 = e.clientY; mover.activo = false; mover.cambio = false;

      if (e.pointerType === 'mouse') return;   // el mouse arranca al moverse
      // en el celular: mantener apretado para mover, toque corto abre el gráfico
      mover.hold = setTimeout(() => { if (!mover.activo) arrancarMover(); }, 260);
    });

    grid.addEventListener('pointermove', (e) => {
      if (!mover.el || mover.activo) return;
      const dist = Math.hypot(e.clientX - mover.x0, e.clientY - mover.y0);
      if (mover.hold) {
        if (dist > 10) { clearTimeout(mover.hold); mover.hold = null; mover.el = null; }
        return;
      }
      if (dist > 4) arrancarMover();
    });

    grid.addEventListener('pointerup', () => {
      clearTimeout(mover.hold);
      mover.hold = null;
      if (mover.activo) soltarMover();
      else { mover.el = null; mover.cont = null; mover.tipo = null; }
    });
    grid.addEventListener('pointercancel', () => {
      clearTimeout(mover.hold); mover.hold = null;
      if (mover.activo) soltarMover();
      else { mover.el = null; mover.cont = null; mover.tipo = null; }
    });
    grid.addEventListener('contextmenu', (e) => { if (mover.activo) e.preventDefault(); });
  }

  function wireInicio() {
    const btn = $('#btnInicio');
    if (btn) btn.addEventListener('click', abrirInicio);
    const cerrar = $('#iniCerrar');
    if (cerrar) cerrar.addEventListener('click', cerrarInicio);

    try {
      const ol = localStorage.getItem('visor.ordenListas');
      if (ol && ORDENES.listas.some((x) => x[0] === ol)) inicioUI.ordenListas = ol;
      const op = localStorage.getItem('visor.ordenPapeles');
      if (op && ORDENES.papeles.some((x) => x[0] === op)) inicioUI.ordenPapeles = op;
      const oc = localStorage.getItem('visor.ordenCartera');
      if (oc) {
        const [k, asc] = JSON.parse(oc);
        if (ORDENES.cartera.some((x) => x[0] === k)) {
          inicioUI.ordenCartera = k;
          inicioUI.ordenCarteraAsc = !!asc;
        }
      }
      // la cartera elegida se recuerda entre visitas
      const cc = localStorage.getItem('visor.cartCuenta');
      if (cc) inicioUI.cartCuenta = cc;
      // y si la segunda columna mide peso o riesgo
      const cv = localStorage.getItem('visor.cartVista');
      if (cv === 'riesgo' || cv === 'peso') inicioUI.cartVista = cv;
    } catch (_) {}

    const clickChip = (e) => {
      const b = e.target.closest('button[data-orden]');
      if (!b) return;
      const cont = b.parentElement && b.parentElement.id;
      const k = b.dataset.orden;
      if (cont === 'sortListas') {
        inicioUI.ordenListas = k;
        try { localStorage.setItem('visor.ordenListas', k); } catch (_) {}
      } else if (cont === 'sortCartera') {
        // mismo chip otra vez = invertir el sentido (peso: de mayor a menor y vuelta)
        if (inicioUI.ordenCartera === k) inicioUI.ordenCarteraAsc = !inicioUI.ordenCarteraAsc;
        else { inicioUI.ordenCartera = k; inicioUI.ordenCarteraAsc = false; }
        try { localStorage.setItem('visor.ordenCartera', JSON.stringify([inicioUI.ordenCartera, inicioUI.ordenCarteraAsc])); } catch (_) {}
      } else {
        inicioUI.ordenPapeles = k;
        try { localStorage.setItem('visor.ordenPapeles', k); } catch (_) {}
      }
      // si se ordena a mano, el arrastre vuelve a habilitarse
      pintarInicio();
    };
    const sl = $('#sortListas');
    if (sl) sl.addEventListener('click', clickChip);
    const sp = $('#sortPapeles');
    if (sp) sp.addEventListener('click', clickChip);
    const scart = $('#sortCartera');
    if (scart) scart.addEventListener('click', clickChip);

    engancharArrastre($('#iniGrid'));

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#inicio').hidden) cerrarInicio();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main);
  else main();

  /* ---------- visor de operaciones ----------
     Todo lo que el boleto no cuenta: PPC al momento de operar, días de tenencia
     (FIFO) y resultado en dólares. El cálculo lo hace el servidor; acá solo se
     ordena, filtra y se muestra. */
  const opsUI = { datos: null, vista: 'ticker', filtro: '', cargando: false,
                  orden: { k: 'no_realizado', asc: false } };

  const usd = (n, dec) => {
    if (n == null || !isFinite(n)) return '—';
    // los importes chicos se muestran con centavos: "US$ 0" no dice nada
    const d = dec != null ? dec : (Math.abs(n) < 1000 ? 2 : 0);
    return (n < 0 ? '−' : '') + 'US$ ' + Math.abs(n).toLocaleString('es-AR', { minimumFractionDigits: d, maximumFractionDigits: d });
  };
  const num = (n, dec = 2) => (n == null || !isFinite(n)) ? '—'
    : n.toLocaleString('es-AR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  // ojo: 'pos' ya lo usa el chip del encabezado (position: absolute) — no reusar
  const cls = (n) => n == null ? '' : (n > 0 ? 'val-up' : n < 0 ? 'val-dn' : '');
  const fechaOps = (iso) => {
    const d = new Date(iso + 'T12:00:00-03:00');
    return d.toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: '2-digit' });
  };

  const esMovil = () => window.matchMedia('(max-width: 720px)').matches;

  const COLS = {
    ticker: [
      { k: 'ticker', l: 'Ticker', tipo: 't' },
      { k: 'ops', l: 'Ops' },
      { k: 'cantidad_acc', l: 'Acciones' },
      { k: 'ppc', l: 'PPC US$ (por acción)' },
      { k: 'precio', l: 'Precio' },
      { k: 'rend_pct', l: 'Rend.', pct: true },
      { k: 'dias', l: 'Días' },
      { k: 'dias_prom', l: 'Días prom', movil: true },
      { k: 'realizado', l: 'Realizado', usd: true },
      { k: 'no_realizado', l: 'Sin realizar', usd: true },
    ],
    op: [
      { k: 'fecha', l: 'Fecha', tipo: 'f' },
      { k: 'ticker', l: 'Ticker', tipo: 't' },
      { k: 'tipo', l: 'Tipo', tipo: 'tag' },
      { k: 'cantidad_acc', l: 'Acciones' },
      { k: 'precio', l: 'Precio' },
      { k: 'ppc', l: 'PPC' },
      { k: 'dias', l: 'Días' },
      { k: 'resultado', l: 'Resultado', usd: true },
      { k: 'resultado_pct', l: '%', pct: true },
      { k: 'broker', l: 'Broker', movil: true, tipo: 'b' },
      { k: '_acc', l: '', tipo: 'acc' },
    ],
  };

  COLS.tickerMovil = [
    { k: 'ticker', l: 'Ticker', tipo: 't' },
    { k: 'cantidad_acc', l: 'Acciones' },
    { k: 'ppc', l: 'PPC' },
    { k: 'precio', l: 'Precio' },
    { k: 'rend_pct', l: 'Rend.', pct: true },
    { k: 'no_realizado', l: 'Sin realizar', usd: true },
  ];
  COLS.opMovil = [
    { k: 'fecha', l: 'Fecha', tipo: 'f' },
    { k: 'ticker', l: 'Ticker', tipo: 't' },
    { k: 'tipo', l: 'Tipo', tipo: 'tag' },
    { k: 'cantidad_acc', l: 'Acc.' },
    { k: 'precio', l: 'Precio' },
    { k: 'resultado', l: 'Res.', usd: true },
    { k: '_acc', l: '', tipo: 'acc' },
  ];

  function abrirOps() {
    const m = $('#opsModal');
    if (!m) return;
    m.hidden = false;
    document.body.classList.add('modal-abierto');
    // lo primero que se ve son las operaciones del ticker abierto
    opsUI.soloActual = true;
    opsUI.filtro = state.symbol || '';
    const inp = $('#opsFiltro');
    if (inp) inp.value = opsUI.filtro;
    if (opsUI.datos) { renderOps(); }
    else { $('#opsTabla').innerHTML = '<tbody><tr><td class="ops-vacio">Calculando desde la cartera… (la primera vez tarda unos segundos)</td></tr></tbody>'; }
    cargarOps();
  }

  function cerrarOps() {
    const m = $('#opsModal');
    if (m) m.hidden = true;
    document.body.classList.remove('modal-abierto');
  }

  async function cargarOps() {
    if (opsUI.cargando) return;
    opsUI.cargando = true;
    try {
      const d = await apiJson('/api/operaciones-todas');
      if (d && d.filas) { opsUI.datos = d; renderOps(); }
    } catch (_) {
      $('#opsTabla').innerHTML = '<tbody><tr><td class="ops-vacio">No pude leer la cartera ahora. Probá de nuevo en un rato.</td></tr></tbody>';
    }
    opsUI.cargando = false;
  }

  function pintarScope() {
    const s = $('#opsScope');
    if (!s) return;
    const sym = state.symbol || '';
    if (opsUI.filtro) {
      s.innerHTML = `Viendo <b>${opsUI.filtro}</b> · <button id="opsVerTodos">Ver todas las operaciones</button><span class="ops-count" id="opsCount"></span>`;
      const b = $('#opsVerTodos');
      if (b) b.addEventListener('click', () => {
        opsUI.filtro = ''; opsUI.soloActual = false;
        const inp = $('#opsFiltro'); if (inp) inp.value = '';
        pintarScope(); pintarCards(); pintarTablaOps();
      });
    } else {
      const nota = sym && !hayOpsDe(sym) ? ` · ${sym} no tiene operaciones cargadas` : '';
      s.innerHTML = `Viendo <b>todas</b> las operaciones${nota} · <button id="opsSoloActual">Solo ${sym}</button><span class="ops-count" id="opsCount"></span>`;
      const b = $('#opsSoloActual');
      if (b) b.addEventListener('click', () => {
        opsUI.filtro = sym; opsUI.soloActual = true;
        const inp = $('#opsFiltro'); if (inp) inp.value = sym;
        pintarScope(); pintarCards(); pintarTablaOps();
      });
    }
  }

  function coincideTicker(f, txt) {
    const t = String(txt || '').toUpperCase();
    return !t || String(f.ticker || '').toUpperCase().includes(t) || String(f.chart || '').toUpperCase().includes(t);
  }

  function hayOpsDe(sym) {
    const d = opsUI.datos;
    if (!d) return false;
    return (d.filas || []).some((f) => coincideTicker(f, sym));
  }

  function renderOps() {
    const d = opsUI.datos;
    if (!d) return;
    // si el ticker abierto no tiene operaciones, no tiene sentido mostrar una
    // tabla vacía: se abre en "todas" y se avisa
    if (opsUI.soloActual && opsUI.filtro && !hayOpsDe(opsUI.filtro)) {
      opsUI.filtro = '';
      opsUI.soloActual = false;
      const inp = $('#opsFiltro'); if (inp) inp.value = '';
    }
    pintarScope();
    pintarCards();
    pintarTablaOps();
  }

  /** Los números de arriba siguen al filtro: si estás mirando SNDK, las
   *  tarjetas hablan solo de SNDK y no de toda la cartera. */
  function alcanceOps() {
    const d = opsUI.datos || {};
    const f = (opsUI.filtro || '').trim().toUpperCase();
    const sumaCompras = (filas) => filas.filter((x) => x.tipo === 'compra')
      .reduce((a, x) => a + Math.abs(x.cantidad || 0) * (x.precio || 0) / (x.ratio > 0 ? x.ratio : 1), 0);
    if (!f) {
      return {
        t: d.totales || {}, comprado: +sumaCompras(d.filas || []).toFixed(2),
        filtrado: false, uno: null, tickers: (d.porTicker || []).length,
      };
    }
    const pts = (d.porTicker || []).filter((x) =>
      String(x.ticker || '').toUpperCase().includes(f) || String(x.chart || '').toUpperCase().includes(f));
    const filas = (d.filas || []).filter((x) => coincideTicker(x, f));
    const suma = (k) => pts.reduce((a, x) => a + (x[k] || 0), 0);
    const uno = pts.length === 1 && String(pts[0].ticker || '').toUpperCase() === f ? pts[0] : null;
    return {
      filtrado: true, uno, tickers: pts.length,
      comprado: +sumaCompras(filas).toFixed(2),
      t: {
        operaciones: filas.length,
        compras: filas.filter((x) => x.tipo === 'compra').length,
        ventas: filas.filter((x) => x.tipo === 'venta').length,
        invertido: +suma('invertido').toFixed(2),
        realizado: +suma('realizado').toFixed(2),
        no_realizado: +suma('no_realizado').toFixed(2),
      },
    };
  }

  function pintarCards() {
    const el = $('#opsCards');
    if (!el) return;
    const { t, filtrado, uno, tickers, comprado } = alcanceOps();
    const invertido = t.invertido || 0;
    const noReal = t.no_realizado || 0;
    const real = t.realizado || 0;
    const total = real + noReal;
    const rendTotal = comprado > 0 ? (total / comprado) * 100 : null;
    const pct = (v) => v == null ? '—' : `${v > 0 ? '+' : ''}${num(v, 1)}%`;
    const cards = [
      ['Operaciones', num(t.operaciones, 0), ''],
      ['Compras / ventas', `${t.compras || 0} / ${t.ventas || 0}`, ''],
    ];
    if (filtrado && uno) {
      cards.push(['PPC', uno.ppc == null ? '—' : usd(uno.ppc), '']);
      cards.push(['Precio actual', uno.precio == null ? '—' : usd(uno.precio), '']);
      cards.push(['Acciones', uno.cantidad_acc == null ? '—' : num(uno.cantidad_acc, Math.abs(uno.cantidad_acc) < 1 ? 4 : 2), '']);
    }
    cards.push(
      [filtrado ? 'Costo en cartera' : 'Invertido', usd(invertido), ''],
      ['Valor actual', usd(invertido + noReal), ''],
      ['Ganancia realizada', usd(real), cls(real)],
      ['Resultado abierto', usd(noReal), cls(noReal)],
      ['Resultado total', usd(total), cls(total)],
      ['Rendimiento total', pct(rendTotal), cls(rendTotal)],
    );
    el.innerHTML = cards.map(([lbl, val, c]) =>
      `<div class="ops-card ${c}"><span>${lbl}</span><b>${val}</b></div>`).join('');

    const sub = $('#opsSub');
    if (sub) {
      const ced = filtrado && uno
        ? ` · ${num(uno.cantidad, 2)} CEDEARs = ${num(uno.cantidad_acc, 4)} acciones`
        : '';
      sub.textContent = !filtrado
        ? `${tickers || 0} tickers · ${t.operaciones || 0} operaciones · cartera valorizada al último cierre`
        : `${(opsUI.filtro || '').toUpperCase()} · ${t.operaciones || 0} operaciones${ced} · cifras solo de ese papel`;
    }
  }

  function pintarTablaOps() {
    const d = opsUI.datos;
    if (!d) return;
    // en el celular se muestran menos columnas: la tabla entra sin scroll lateral
    const cols = esMovil()
      ? (opsUI.vista === 'ticker' ? COLS.tickerMovil : COLS.opMovil)
      : COLS[opsUI.vista];
    const filtro = opsUI.filtro.trim().toUpperCase();
    const base = opsUI.vista === 'ticker' ? (d.porTicker || []) : (d.filas || []);
    let filas = base.filter((f) => !filtro ||
      String(f.ticker || '').toUpperCase().includes(filtro) ||
      String(f.chart || '').toUpperCase().includes(filtro));

    const { k, asc } = opsUI.orden;
    filas = filas.slice().sort((a, b) => {
      const va = a[k], vb = b[k];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      const r = (typeof va === 'number' && typeof vb === 'number') ? va - vb : String(va).localeCompare(String(vb));
      return asc ? r : -r;
    });

    const cab = cols.map((c) =>
      `<th data-k="${c.k}" class="${c.tipo === 't' || c.tipo === 'f' ? 'l ' : ''}${c.movil ? 'oculto-movil ' : ''}${opsUI.orden.k === c.k ? 'sel' : ''}">${c.l}${opsUI.orden.k === c.k ? (opsUI.orden.asc ? ' ▲' : ' ▼') : ''}</th>`
    ).join('');

    const celda = (c, f) => {
      const v = f[c.k];
      const cl = c.movil ? 'oculto-movil ' : '';
      if (c.tipo === 't') {
        const extra = f.chart && f.chart !== f.ticker ? ` <span class="sub">${f.chart}</span>` : '';
        return `<td class="l ${cl}"><span class="tk">${f.ticker}</span>${extra}</td>`;
      }
      if (c.tipo === 'f') return `<td class="l ${cl}">${fechaOps(v)}</td>`;
      if (c.tipo === 'tag') return `<td class="l ${cl}"><span class="tag ${v === 'compra' ? 'c' : 'v'}">${v}</span></td>`;
      if (c.tipo === 'b') {
        const quien = f.origen === 'manual' ? 'Manual' : (v === 'balanz' ? 'Balanz' : 'IOL');
        return `<td class="l ${cl}"><span class="sub">${quien}</span></td>`;
      }
      if (c.tipo === 'acc') return `<td class="${cl}"><div class="ops-acciones"><button data-edit="${f.id}" title="Editar">✎</button><button data-del="${f.id}" class="del" title="Eliminar">🗑</button></div></td>`;
      if (c.usd) return `<td class="${cl}${cls(v)}">${usd(v)}</td>`;
      if (c.pct) return `<td class="${cl}${cls(v)}">${v == null ? '—' : (v > 0 ? '+' : '') + num(v, 1) + '%'}</td>`;
      if (c.k === 'cantidad_acc') return `<td class="${cl}">${v == null ? '—' : num(v, Math.abs(v) < 1 ? 4 : 2)}</td>`;
      if (c.k === 'cantidad') return `<td class="${cl}">${v == null ? '—' : num(v, 0)}</td>`;
      if (c.k === 'dias' || c.k === 'dias_prom' || c.k === 'ops') return `<td class="${cl}">${v == null ? '—' : num(v, 0)}</td>`;
      return `<td class="${cl}">${num(v, 2)}</td>`;
    };

    const cuerpo = filas.map((f) =>
      `<tr data-chart="${f.chart || ''}">${cols.map((c) => celda(c, f)).join('')}</tr>`
    ).join('');

    const tabla = $('#opsTabla');
    tabla.innerHTML = `<thead><tr>${cab}</tr></thead><tbody>${cuerpo || `<tr><td class="ops-vacio" colspan="${cols.length}">Sin operaciones con ese filtro.</td></tr>`}</tbody>`;

    const cnt = $('#opsCount');
    if (cnt) cnt.textContent = `${filas.length} ${opsUI.vista === 'ticker' ? 'tickers' : 'operaciones'}`;
    $('#opsPie').textContent = opsUI.vista === 'ticker'
      ? 'Tocá una fila para abrir ese ticker en el gráfico. Cant. viene en acciones o fracción de acción (1 acción = N CEDEARs); PPC y precio son por acción, el mismo criterio que la línea de costo. Los importes ya descuentan el ratio. Días = tenencia de los lotes abiertos, por FIFO.'
      : 'Resultado de cada venta contra el PPC promedio de ese momento. Acciones = CEDEARs ÷ ratio; precio por acción. Días por FIFO. Tocá una fila para abrir el ticker.';

    tabla.querySelectorAll('th').forEach((th) => {
      th.addEventListener('click', () => {
        const kk = th.dataset.k;
        if (opsUI.orden.k === kk) opsUI.orden.asc = !opsUI.orden.asc;
        else opsUI.orden = { k: kk, asc: !(kk === 'no_realizado' || kk === 'realizado' || kk === 'rend_pct' || kk === 'resultado' || kk === 'resultado_pct') };
        pintarTablaOps();
      });
    });
    tabla.querySelectorAll('button[data-edit]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const f = (d.filas || []).find((x) => x.id === b.dataset.edit);
      if (f) abrirForm(f);
    }));
    tabla.querySelectorAll('button[data-del]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const f = (d.filas || []).find((x) => x.id === b.dataset.del);
      if (f) borrarOp(f);
    }));
    tabla.querySelectorAll('tbody tr[data-chart]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const chart = tr.dataset.chart;
        if (!chart) return;
        cerrarOps();
        switchSymbol(chart);
      });
    });
  }

  /* ---------- alta, edición y baja de operaciones ---------- */
  function totalForm() {
    const q = Number($('#fCantidad').value);
    const p = Number($('#fPrecio').value);
    const t = q > 0 && p > 0 ? q * p : null;
    $('#fTotal').innerHTML = t == null ? '—' : `Total: <b>${usd(t)}</b>`;
    return { q, p };
  }

  document.addEventListener('change', (e) => {
    if (!e.target) return;
    if (e.target.id === 'fCuenta') {
      if (e.target.value === '__nueva__') { abrirNuevaCartera(); return; }
      $('#fNuevaCta').hidden = true;
      pintarHintCuenta();
    }
    if (e.target.id === 'fNuevaBroker') toggleBrokerLibre();
  });
  document.addEventListener('click', (e) => {
    if (!e.target || !e.target.id) return;
    if (e.target.id === 'fNuevaCrear') crearCartera();
    if (e.target.id === 'fNuevaCancelar') cerrarNuevaCartera(state.symbol ? undefined : undefined);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target && (e.target.id === 'fNuevaNombre' || e.target.id === 'fNuevaBrokerLibre')) {
      e.preventDefault();
      crearCartera();
    }
  });

  /* El formulario tiene que saber a qué CARTERA va la operación: un mismo
     broker puede tener varias (IOL Arg / EEUU, Balanz / ex CERA). */
  let CUENTAS_CTA = null;
  async function cuentasParaForm() {
    if (CUENTAS_CTA) return CUENTAS_CTA;
    try {
      const d = await apiJson('/api/cuentas');
      CUENTAS_CTA = (d && d.cuentas) || [];
    } catch (_) { CUENTAS_CTA = []; }
    return CUENTAS_CTA;
  }

  /* El broker no se elige aparte: se deduce de la cartera. Dos desplegables
     sueltos permiten combinaciones imposibles (Balanz + IOL EEUU), que es
     justo el error que estamos tratando de evitar. Agrupado, el broker se ve
     sin poder contradecirlo. */
  function etiquetaBroker(cuentas) {
    const n = (cuentas[0] && cuentas[0].nombre) || '';
    return n.split(' ')[0] || cuentas[0].broker;
  }

  function pintarSelectCuenta(actual) {
    const sel = $('#fCuenta');
    if (!sel) return;
    const lista = CUENTAS_CTA || [];
    let html = '';
    if (!lista.length) {
      html = '<option value="">—</option>';
    } else {
      const grupos = new Map();
      lista.forEach((c) => {
        const b = c.broker || c.id;
        if (!grupos.has(b)) grupos.set(b, []);
        grupos.get(b).push(c);
      });
      grupos.forEach((cs, b) => {
        html += `<optgroup label="${etiquetaBroker(cs)}">`;
        cs.forEach((c) => {
          html += `<option value="${c.id}">${c.nombre}${c.principal ? ' · principal' : ''}</option>`;
        });
        html += '</optgroup>';
      });
    }
    // siempre al final: sin carteras definidas es la única salida
    html += '<option value="__nueva__">+ Nueva cartera…</option>';
    sel.innerHTML = html;
    sel.value = actual || (lista[0] && lista[0].id) || '__nueva__';
    if (!lista.length) abrirNuevaCartera();
    pintarHintCuenta();
  }

  function pintarHintCuenta() {
    const sel = $('#fCuenta'), hint = $('#fCuentaHint');
    if (!sel || !hint) return;
    if (sel.value === '__nueva__') { hint.textContent = ''; return; }
    const c = (CUENTAS_CTA || []).find((x) => x.id === sel.value);
    hint.textContent = c ? `broker: ${c.broker} · moneda: ${c.moneda || 'ARS'}` : '';
  }

  /* --- alta de cartera desde el formulario ---
     Con el desplegable cerrado a lo que existe en la base, un usuario nuevo no
     podía cargar su primera operación. Acá el desplegable ofrece crearla. */
  function abrirNuevaCartera() {
    const box = $('#fNuevaCta');
    if (!box) return;
    box.hidden = false;
    const hint = $('#fCuentaHint');
    if (hint) hint.textContent = '';
    const sel = $('#fNuevaBroker');
    const lista = CUENTAS_CTA || [];
    const brokers = [...new Set(lista.map((c) => c.broker || c.id))];
    sel.innerHTML = brokers.map((b) => {
      const cs = lista.filter((c) => (c.broker || c.id) === b);
      return `<option value="${b}">${etiquetaBroker(cs)}</option>`;
    }).join('') + '<option value="__nuevo__">+ Otro broker…</option>';
    sel.value = brokers.length ? brokers[0] : '__nuevo__';
    toggleBrokerLibre();
    const nom = $('#fNuevaNombre'), h = $('#fNuevaMsg');
    if (h) h.textContent = '';
    if (nom) { nom.value = ''; setTimeout(() => nom.focus(), 40); }
  }

  function toggleBrokerLibre() {
    const sel = $('#fNuevaBroker'), wrap = $('#fNuevaBrokerLibreWrap');
    if (!sel || !wrap) return;
    const libre = sel.value === '__nuevo__';
    wrap.hidden = !libre;
    if (libre) setTimeout(() => { const i = $('#fNuevaBrokerLibre'); if (i) i.focus(); }, 40);
  }

  function cerrarNuevaCartera(volverA) {
    const box = $('#fNuevaCta');
    if (box) box.hidden = true;
    const sel = $('#fCuenta');
    if (sel) {
      const lista = CUENTAS_CTA || [];
      sel.value = volverA || (lista[0] && lista[0].id) || '';
    }
    pintarHintCuenta();
  }

  async function crearCartera() {
    const msg = $('#fNuevaMsg'), btn = $('#fNuevaCrear');
    const nombre = (($('#fNuevaNombre') || {}).value || '').trim();
    let broker = ($('#fNuevaBroker') || {}).value || '';
    if (broker === '__nuevo__') broker = (($('#fNuevaBrokerLibre') || {}).value || '').trim();
    const moneda = ($('#fNuevaMoneda') || {}).value || 'ARS';
    if (!nombre) { if (msg) msg.textContent = 'Poné un nombre para la cartera.'; return; }
    if (!broker) { if (msg) msg.textContent = 'Falta el broker.'; return; }
    if (btn) { btn.disabled = true; btn.textContent = 'Creando…'; }
    try {
      const d = await fetch('/api/cuentas', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nombre, broker, moneda }),
      }).then((r) => r.json());
      if (!d || d.error) throw new Error((d && d.error) || 'no se pudo crear');
      CUENTAS_CTA = null;                       // que se vuelva a pedir
      await cuentasParaForm();
      const nueva = d.cuenta && d.cuenta.id;
      $('#fNuevaCta').hidden = true;
      pintarSelectCuenta(nueva);
      if (msg) msg.textContent = '';
    } catch (e) {
      if (msg) msg.textContent = String(e.message || e);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Crear cartera'; }
    }
  }

  function abrirForm(f) {
    opsUI.editando = f || null;
    pintarSelectCuenta(f && f.cuenta);
    cuentasParaForm().then(() => pintarSelectCuenta(f && f.cuenta));
    $('#opsFormTit').textContent = f ? 'Editar operación' : 'Nueva operación';
    $('#fTicker').value = f ? f.ticker : (opsUI.filtro || state.symbol || '');
    $('#fFecha').value = f ? f.fecha : new Date().toISOString().slice(0, 10);
    $('#fTipo').value = f ? f.tipo : 'compra';
    $('#fCantidad').value = f ? f.cantidad : '';
    $('#fPrecio').value = f ? f.precio : '';
    $('#fBorrar').hidden = !f;
    $('#fMsg').textContent = '';
    $('#fGuardar').textContent = f ? 'Guardar cambios' : 'Agregar';
    totalForm();
    const nc = $('#fNuevaCta');
    if (nc) nc.hidden = true;
    $('#opsForm').hidden = false;
    setTimeout(() => $('#fCantidad').focus(), 30);
  }

  function cerrarForm() {
    $('#opsForm').hidden = true;
    opsUI.editando = null;
  }

  async function refrescarTodo() {
    opsUI.datos = null;
    await cargarOps();
    try { await cargarCosto(1); } catch (_) {}
    try { await cargarOperaciones(); } catch (_) {}
    try { if (state.chart) state.chart.applyNewData(state.chart.getDataList()); } catch (_) {}
  }

  async function guardarForm(e) {
    if (e) e.preventDefault();
    const msg = $('#fMsg');
    msg.textContent = '';
    const datos = {
      ticker: $('#fTicker').value.trim().toUpperCase(),
      fecha: $('#fFecha').value,
      tipo: $('#fTipo').value,
      cantidad: Number($('#fCantidad').value),
      precio_usd: Number($('#fPrecio').value),
      cuenta: ($('#fCuenta') && $('#fCuenta').value) || undefined,
    };
    try {
      if (opsUI.editando) {
        await apiJson('/api/ops/' + encodeURIComponent(opsUI.editando.id), {
          method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(datos),
        });
      } else {
        await apiJson('/api/ops', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(datos),
        });
      }
      cerrarForm();
      await refrescarTodo();
    } catch (err) {
      msg.textContent = err.message;
    }
  }

  async function borrarOp(f) {
    const que = `${f.tipo === 'compra' ? 'compra' : 'venta'} de ${num(f.cantidad, 0)} ${f.ticker} del ${fechaOps(f.fecha)}`;
    if (!confirm(`¿Eliminar la ${que}?`)) return;
    try {
      await apiJson('/api/ops/' + encodeURIComponent(f.id), { method: 'DELETE' });
      if (opsUI.editando && opsUI.editando.id === f.id) cerrarForm();
      await refrescarTodo();
    } catch (err) {
      alert('No pude eliminarla: ' + err.message);
    }
  }

  function bindOps() {
    const nueva = $('#opsNueva');
    if (nueva) nueva.addEventListener('click', () => abrirForm(null));
    const form = $('#opsForm');
    if (form) {
      form.addEventListener('submit', guardarForm);
      ['fCantidad', 'fPrecio'].forEach((id) => $('#' + id).addEventListener('input', totalForm));
      $('#fCancelar').addEventListener('click', cerrarForm);
      $('#fBorrar').addEventListener('click', () => { if (opsUI.editando) borrarOp(opsUI.editando); });
    }
    const ver = $('#opVista');
    if (ver) ver.addEventListener('click', () => { document.querySelectorAll('.menu-pop').forEach((p) => { p.hidden = true; }); abrirOps(); });
    const cerrar = $('#opsClose');
    if (cerrar) cerrar.addEventListener('click', cerrarOps);
    const m = $('#opsModal');
    if (m) m.addEventListener('click', (e) => { if (e.target === m) cerrarOps(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const f = $('#opsForm');
      if (f && !f.hidden) { cerrarForm(); return; }
      if (m && !m.hidden) cerrarOps();
    });
    let tResize = 0;
    window.addEventListener('resize', () => {
      clearTimeout(tResize);
      tResize = setTimeout(() => { if (m && !m.hidden && opsUI.datos) pintarTablaOps(); }, 150);
    });
    const filtro = $('#opsFiltro');
    if (filtro) filtro.addEventListener('input', (e) => {
      opsUI.filtro = e.target.value.trim();
      opsUI.soloActual = false;
      pintarScope(); pintarCards(); pintarTablaOps();
    });
    const tabs = $('#opsTabs');
    if (tabs) tabs.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      opsUI.vista = b.dataset.vista;
      tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      opsUI.orden = opsUI.vista === 'ticker' ? { k: 'no_realizado', asc: false } : { k: 'fecha', asc: false };
      pintarTablaOps();
    }));
  }

  // hook de depuración
  window.__visor = { regla, mira, state, get chart() { return chart; }, serializeOverlays, createDrawing, saveNow, abrirPicker, cerrarPicker, deshacer, rehacer, actualizarHistorial };
})();
