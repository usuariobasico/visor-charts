#!/usr/bin/env python3
"""bake.py — convierte el visor en una demo estática (sin backend).

Toma los datos del visor que esté corriendo y los deja como archivos JSON, más
una copia de `public/` con un shim que intercepta `/api/*` y los sirve desde
esos archivos. El resultado se sube tal cual a un Space estático de Hugging
Face, a GitHub Pages o a cualquier hosting de archivos.

Uso:
    python3 deploy/static/bake.py --api http://127.0.0.1:8791 --out dist

Qué NO se lleva: operaciones, costo de cartera, dibujos guardados. La demo
pública no puede mostrar datos de nadie; esa parte se sirve vacía.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PUBLIC = REPO / "public"

# Qué se hornea
RANGO_HORNEADO = "5A"                 # el shim recorta 3M/6M/1A/2A/5A/MAX
CCL_SYMBOLS = ["GGAL", "YPF", "MELI", "KO", "AAPL", "MSFT"]
# símbolos que el visor abre por defecto y no están en ninguna lista
EXTRA = ["SPY", "QQQ", "DIA", "IWM"]


def _variacion(cierres: list[float], atras: int):
    if len(cierres) <= atras:
        return None
    prev = cierres[-1 - atras]
    return round((cierres[-1] / prev - 1) * 100, 2) if prev else None


# Cartera de ejemplo para la demo: 10 papeles y 30 operaciones (dos compras y
# una venta de cada uno), con precios tomados de las velas horneadas para que
# las marcas $ caigan sobre las velas de verdad.
CARTERA_EJEMPLO = [
    ("AAPL", 40), ("MSFT", 25), ("NVDA", 60), ("META", 18), ("GOOGL", 30),
    ("AMZN", 35), ("SPY", 18), ("TSLA", 20), ("AMD", 45), ("KO", 120),
]
OPS_POR_PAPEL = [(-260, "compra", 0.45), (-170, "compra", 0.35), (-70, "venta", 0.25)]


def cartera_y_ops_de_ejemplo(datos: Path):
    """Devuelve (cartera, ops_por_ticker, costo_por_ticker) para la demo.

    Las cantidades de la cartera salen de las mismas operaciones (compras menos
    ventas), así la tabla, la línea de costo y las marcas del gráfico cuentan
    la misma historia inventada.
    """
    bars_dir = datos / "bars"
    ops_por_ticker, costo_por_ticker, items = {}, {}, []

    for i, (t, cant_final) in enumerate(CARTERA_EJEMPLO):
        try:
            j = json.loads((bars_dir / (safe_name(t) + ".json")).read_text("utf-8"))
            velas = [(int(b["timestamp"]), float(b["close"])) for b in j.get("bars", []) if b.get("close")]
        except Exception:
            continue
        if len(velas) < 300:
            continue

        # cantidad total comprada tal que, después de la venta, quede cant_final
        comprado = round(cant_final / (1 - OPS_POR_PAPEL[-1][2]))
        reparto = [round(comprado * 0.6), comprado - round(comprado * 0.6)]
        ops = []
        for k, (atras, tipo, _) in enumerate(OPS_POR_PAPEL):
            ts, precio = velas[-1 - abs(atras)]
            fecha = __import__("datetime").datetime.utcfromtimestamp(ts / 1000).strftime("%Y-%m-%d")
            cantidad = reparto[k] if tipo == "compra" else round(comprado * OPS_POR_PAPEL[-1][2])
            if cantidad <= 0:
                continue
            ops.append({
                "fecha": fecha, "tipo": tipo, "cantidad": cantidad,
                "precio_usd": round(precio, 4), "origen": "demo",
                "ratio": 1, "precio_unidad_usd": round(precio, 4),
                "monto_usd": round(cantidad * precio, 2), "moneda": "USD", "broker": "demo",
            })
        ops.sort(key=lambda o: o["fecha"])
        ops_por_ticker[t] = ops

        # costo promedio ponderado de lo que sigue en cartera
        shares = costo = 0.0
        for o in ops:
            if o["tipo"] == "compra":
                shares += o["cantidad"]
                costo += o["cantidad"] * o["precio_usd"]
            elif shares > 0:
                sale = min(o["cantidad"], shares)
                costo -= (costo / shares) * sale
                shares -= sale
        precio_hoy = velas[-1][1]
        valor = round(shares * precio_hoy, 2)
        costo = round(costo, 2)
        items.append({
            "t": t, "nombre": t, "cantidad": round(shares, 6),
            "precio": round(precio_hoy, 2), "valor_usd": valor,
            "costo_usd": costo,
            "pnl_usd": round(valor - costo, 2),
            "pnl_pct": round((valor / costo - 1) * 100, 2) if costo else None,
            "dia": _variacion([c for _, c in velas], 1),
            "w5d": _variacion([c for _, c in velas], 5),
            "w1m": _variacion([c for _, c in velas], 21),
        })
        costo_por_ticker[t] = {
            "symbol": t, "local": t, "ratio": 1,
            "cantidad": round(shares, 6), "cantidad_acc": round(shares, 6),
            "costo": round(costo / shares, 4) if shares else None,
            "invertido": costo, "compras": sum(1 for o in ops if o["tipo"] == "compra"),
            "ventas": sum(1 for o in ops if o["tipo"] == "venta"),
            "via_usd": 0, "via_ccl": 0, "recalibradas": 0, "sin_referencia": 0,
            "descartadas": 0, "sin_usd": 0, "detalle": [],
        }

    total = round(sum(x["valor_usd"] for x in items), 2)
    for x in items:
        x["peso"] = round(x["valor_usd"] / total * 100, 2) if total else None
    items.sort(key=lambda x: -x["valor_usd"])

    def resumen(campo):
        vals = [x[campo] for x in items if isinstance(x.get(campo), (int, float))]
        return {"med": round(_mediana(vals), 2) if vals else None,
                "sube": sum(1 for v in vals if v > 0), "n": len(vals)}

    cartera = {
        "ejemplo": True, "total_usd": total, "papeles": len(items),
        "actualizado": None, "parcial": False, "faltan": [],
        "dia": resumen("dia"), "w5d": resumen("w5d"), "w1m": resumen("w1m"),
        "items": items,
    }
    return cartera, ops_por_ticker, costo_por_ticker


def completar_metricas(datos: Path, inicio: dict) -> None:
    """Rellena día / 5 ruedas / 1 mes con las velas horneadas y recalcula los
    agregados de cada lista."""
    bars_dir = datos / "bars"
    cache: dict[str, list[float]] = {}

    def cierres(t: str) -> list[float]:
        if t in cache:
            return cache[t]
        try:
            j = json.loads((bars_dir / (safe_name(t) + ".json")).read_text("utf-8"))
            v = [float(b["close"]) for b in j.get("bars", []) if b.get("close")]
        except Exception:
            v = []
        cache[t] = v
        return v

    for l in inicio.get("listas", []):
        for s in l.get("simbolos", []):
            if s.get("dia") is not None and s.get("w5d") is not None and s.get("w1m") is not None:
                continue
            v = cierres(str(s.get("t") or ""))
            if not v:
                continue
            s["precio"] = s.get("precio") or round(v[-1], 2)
            s["dia"] = s.get("dia") if s.get("dia") is not None else _variacion(v, 1)
            s["w5d"] = s.get("w5d") if s.get("w5d") is not None else _variacion(v, 5)
            s["w1m"] = s.get("w1m") if s.get("w1m") is not None else _variacion(v, 21)
        for campo in ("dia", "w5d", "w1m"):
            vals = [s[campo] for s in l.get("simbolos", []) if isinstance(s.get(campo), (int, float))]
            l[campo] = {
                "med": round(_mediana(vals), 2) if vals else None,
                "sube": sum(1 for x in vals if x > 0),
                "n": len(vals),
            }

def _mediana(valores: list[float]):
    v = sorted(valores)
    n = len(v)
    if not n:
        return None
    return v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) / 2


def rearmar_listas(originales: list[dict], nuevas: dict) -> list[dict]:
    """Reemplaza las listas de la portada por las de ejemplo, recalculando los
    agregados (día / 5 ruedas / 1 mes) con los datos de cada símbolo que ya
    vienen en el payload del visor."""
    porTicker: dict[str, dict] = {}
    for l in originales:
        for s in l.get("simbolos") or []:
            t = str(s.get("t") or "").upper()
            if t:
                porTicker[t] = s

    def resumen(simbolos: list[dict], campo: str) -> dict:
        vals = [s[campo] for s in simbolos if isinstance(s.get(campo), (int, float))]
        return {
            "med": round(_mediana(vals), 2) if vals else None,
            "sube": sum(1 for v in vals if v > 0),
            "n": len(vals),
        }

    salida = []
    for l in nuevas.get("listas", []):
        simbolos = [porTicker[t] for t in (l.get("simbolos") or [])
                    if t.upper() in porTicker]
        salida.append({
            "id": l.get("id"), "nombre": l.get("nombre"),
            "abierta": bool(l.get("abierta", True)),
            "solo_visor": bool(l.get("solo_visor", False)),
            "simbolos": simbolos,
            "dia": resumen(simbolos, "dia"),
            "w5d": resumen(simbolos, "w5d"),
            "w1m": resumen(simbolos, "w1m"),
        })
    return salida

def get(api: str, path: str, timeout: int = 90):
    url = api.rstrip("/") + path
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _solo_ui(out: Path, shim: Path) -> None:
    for item in PUBLIC.iterdir():
        if item.is_file():
            shutil.copy2(item, out / item.name)
    shutil.copy2(shim, out / "demo-shim.js")
    idx = (out / "index.html").read_text("utf-8")
    if "demo-shim.js" not in idx:
        idx = idx.replace('<script src="app.js?v=', '<script src="demo-shim.js"></script>\n  <script src="app.js?v=')
        (out / "index.html").write_text(idx, "utf-8")


def safe_name(t: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", t)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://127.0.0.1:8791")
    ap.add_argument("--out", default=str(REPO / "dist"))
    ap.add_argument("--max-simbolos", type=int, default=0, help="0 = todos los de las listas")
    ap.add_argument("--repo", default="", help="URL del repo para el banner (vacío = sin link)")
    ap.add_argument("--reusar-datos", action="store_true", help="no vuelve a bajar velas, sólo rehace el index")
    ap.add_argument("--listas", default="",
                    help="JSON de listas a publicar (default: las del visor corriendo). "
                         "Para la demo pública conviene data/watchlists.example.json")
    args = ap.parse_args()
    out = Path(args.out)
    datos = out / "demo-data"
    bars_dir = datos / "bars"

    reusar = args.reusar_datos and (out / "demo-data" / "manifest.json").exists()
    if out.exists() and not reusar:
        shutil.rmtree(out)
    bars_dir.mkdir(parents=True, exist_ok=True)

    print("· copiando public/")
    for item in PUBLIC.iterdir():
        if item.name.endswith(('.bak', '.bak2')) or '.bak-' in item.name:
            continue          # respaldos del editor, no van al repo
        if item.is_file():
            shutil.copy2(item, out / item.name)
        elif item.is_dir():
            # icons/: si no se copia, la demo queda sin icono instalable
            shutil.copytree(item, out / item.name, dirs_exist_ok=True)

    if reusar:
        print("· reusando los datos ya horneados")
        _solo_ui(out, Path(__file__).with_name("demo-shim.js"))
        print("✅ index y shim actualizados")
        return 0

    print("· listas y nombres")
    if args.listas:
        # Las listas del dueño no se publican: la demo usa las de ejemplo del repo.
        listas = json.loads(Path(args.listas).read_text("utf-8"))
        print(f"  (listas de {Path(args.listas).name})")
    else:
        listas = get(args.api, "/api/listas")
    nombres = get(args.api, "/api/nombres")
    (datos / "listas.json").write_text(json.dumps(listas, ensure_ascii=False), "utf-8")
    (datos / "nombres.json").write_text(json.dumps(nombres, ensure_ascii=False), "utf-8")

    print("· portada")
    try:
        inicio = get(args.api, "/api/inicio")
        # La portada real trae la cartera con los papeles que tiene el dueño
        # (cantidades, pesos y el total invertido). Eso no se publica: la demo
        # se sirve sin cartera, solo con las listas de seguimiento.
        # La cartera real no se publica. En su lugar va una de ejemplo, armada
        # más abajo con las velas horneadas, para que la sección se vea normal.
        inicio["cartera"] = {"ejemplo": True, "total_usd": 0, "papeles": 0,
                             "parcial": False, "faltan": [], "items": []}
        if args.listas:
            # La portada pinta las listas que vienen DENTRO de inicio: hay que
            # reemplazarlas también, o se publican las del dueño igual.
            inicio["listas"] = rearmar_listas(inicio.get("listas") or [], listas)
            print(f"  (portada con {len(inicio['listas'])} listas de ejemplo)")
        (datos / "inicio.json").write_text(json.dumps(inicio, ensure_ascii=False), "utf-8")
    except Exception as e:  # la portada es opcional
        print("  (sin inicio:", e, ")")

    simbolos: list[str] = list(EXTRA)
    for l in listas.get("listas", []):
        for s in l.get("simbolos", []):
            if s not in simbolos:
                simbolos.append(s)
    if args.max_simbolos:
        simbolos = simbolos[: args.max_simbolos]
    print(f"· {len(simbolos)} símbolos")

    def hornear(t: str):
        try:
            d = get(args.api, f"/api/bars?symbol={urllib.parse.quote(t)}&range={RANGO_HORNEADO}&tf=1d")
            bars = d.get("bars") or []
            if not bars:
                return t, 0
            payload = {
                "symbol": d.get("symbol", t),
                "currency": d.get("currency", "USD"),
                "source": d.get("source", "base"),
                "bars": bars,
            }
            (bars_dir / (safe_name(t) + ".json")).write_text(json.dumps(payload), "utf-8")
            return t, len(bars)
        except Exception as e:
            print(f"  ! {t}: {str(e)[:70]}")
            return t, -1

    ok = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        for t, n in ex.map(hornear, simbolos):
            if n > 0:
                ok += 1
    print(f"  {ok} símbolos con velas")

    print("· CCL")
    ccl_dir = datos / "ccl"
    ccl_dir.mkdir()
    for t in CCL_SYMBOLS:
        try:
            d = get(args.api, f"/api/ccl?symbol={urllib.parse.quote(t)}")
            if d.get("serie"):
                (ccl_dir / (safe_name(t) + ".json")).write_text(json.dumps(d), "utf-8")
                print(f"  {t}: {len(d['serie'])} puntos")
        except Exception as e:
            print(f"  ! {t}: {str(e)[:60]}")

    print("· earnings y precalc")
    earn_dir = datos / "earnings"
    pre_dir = datos / "precalc"
    earn_dir.mkdir()
    pre_dir.mkdir()
    for t in simbolos:
        try:
            e = get(args.api, f"/api/earnings?symbol={urllib.parse.quote(t)}", timeout=40)
            if not e.get("fechas"):
                e = {"symbol": t, "fechas": []}
            (earn_dir / (safe_name(t) + ".json")).write_text(json.dumps(e), "utf-8")
        except Exception:
            pass
        try:
            p = get(args.api, f"/api/precalc?symbol={urllib.parse.quote(t)}", timeout=40)
            # sin datos de nadie: el costo se va, quedan sólo las señales
            p.pop("costo", None)
            (pre_dir / (safe_name(t) + ".json")).write_text(json.dumps(p), "utf-8")
        except Exception:
            pass

    # Los papeles de las listas de ejemplo que no seguía el visor no tienen
    # métricas en /api/inicio: se calculan con las velas ya horneadas para que
    # ninguna lista quede vacía en la demo.
    if args.listas:
        completar_metricas(datos, inicio)
        cartera, ops_demo, costo_demo = cartera_y_ops_de_ejemplo(datos)
        inicio["cartera"] = cartera
        for sub, conjunto in (("ops", ops_demo), ("costo", costo_demo)):
            d = datos / sub
            if d.exists():
                shutil.rmtree(d)
            d.mkdir()
            for t, valor in conjunto.items():
                (d / (safe_name(t) + ".json")).write_text(json.dumps(valor, ensure_ascii=False), "utf-8")
        print(f"  (cartera de ejemplo: {cartera['papeles']} papeles, "
              f"{sum(len(v) for v in ops_demo.values())} operaciones)")
        (datos / "inicio.json").write_text(json.dumps(inicio, ensure_ascii=False), "utf-8")

    print("· armando el index")
    idx = (out / "index.html").read_text("utf-8")
    idx = idx.replace(
        '<script src="app.js?v=',
        '<script src="demo-shim.js"></script>\n  <script src="app.js?v=',
    )
    (out / "index.html").write_text(idx, "utf-8")
    shutil.copy2(Path(__file__).with_name("demo-shim.js"), out / "demo-shim.js")

    meta = {
        "generado": __import__("datetime").datetime.utcnow().isoformat(timespec="seconds") + "Z",
        "simbolos": simbolos,
        "ccl": CCL_SYMBOLS,
        "repo": args.repo,
        "listo": True,
    }
    (datos / "manifest.json").write_text(json.dumps(meta, ensure_ascii=False), "utf-8")

    total = sum(f.stat().st_size for f in datos.rglob("*") if f.is_file())
    print(f"✅ {out} — {len(list(datos.rglob('*.json')))} archivos, {total/1e6:.1f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
