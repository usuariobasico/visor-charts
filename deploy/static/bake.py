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
        if item.is_file():
            shutil.copy2(item, out / item.name)

    if reusar:
        print("· reusando los datos ya horneados")
        _solo_ui(out, Path(__file__).with_name("demo-shim.js"))
        print("✅ index y shim actualizados")
        return 0

    print("· listas y nombres")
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
        inicio["cartera"] = {
            "total_usd": 0, "papeles": 0, "actualizado": None,
            "parcial": True, "faltan": ["iol_arg", "balanz"],
            "dia": {"med": None, "sube": None, "n": 0},
            "w5d": {"med": None, "sube": None, "n": 0},
            "w1m": {"med": None, "sube": None, "n": 0},
            "items": [],
        }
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
