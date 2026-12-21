"""Último precio de las dos patas del CCL de un CEDEAR, para el panel en vivo.

Uso:  python3 fetch_live.py SNDK SNDK
      (primer argumento: ticker local .BA; segundo: ticker del subyacente en EEUU)

Salida por stdout:
  {"local": {"precio": 912.5, "ts": "2026-12-21T15:04:00+00:00", "fuente": "1m"},
   "usa":   {"precio": 90.12, "ts": "...", "fuente": "fast_info"}}

Por qué dos fuentes: para el papel en pesos el último precio intradiario es lo
más cercano a la rueda de BYMA; si no hay intradiario (feriado, fuera de hora o
Yahoo sin datos del .BA) se cae al cierre diario. Nunca inventa: si no hay dato,
devuelve null y el panel sigue mostrando el cierre.
"""
import json
import sys


def _ultimo_intradia(yf, ticker):
    """Último precio de la rueda en curso (intervalo 1m de las últimas 2 sesiones)."""
    t = yf.Ticker(ticker)
    d = t.history(period="2d", interval="1m", auto_adjust=False)
    if d is None or not len(d):
        return None
    col = d["Close"]
    if getattr(col, "ndim", 1) > 1:
        col = col.iloc[:, 0]
    serie = col.dropna()
    if not len(serie):
        return None
    precio = float(serie.iloc[-1])
    if precio <= 0:
        return None
    return {"precio": round(precio, 4), "ts": str(serie.index[-1]), "fuente": "1m"}


def _cierre(yf, ticker):
    t = yf.Ticker(ticker)
    d = t.history(period="5d", interval="1d", auto_adjust=False)
    if d is None or not len(d):
        return None
    col = d["Close"]
    if getattr(col, "ndim", 1) > 1:
        col = col.iloc[:, 0]
    serie = col.dropna()
    if not len(serie):
        return None
    precio = float(serie.iloc[-1])
    if precio <= 0:
        return None
    return {"precio": round(precio, 4), "ts": str(serie.index[-1]), "fuente": "1d"}


def precio(yf, ticker):
    for fn in (_ultimo_intradia, _cierre):
        try:
            r = fn(yf, ticker)
            if r:
                return r
        except Exception:  # noqa: BLE001
            continue
    return None


def main() -> None:
    local = (sys.argv[1] if len(sys.argv) > 1 else "").strip().upper()
    usa = (sys.argv[2] if len(sys.argv) > 2 else "").strip().upper()
    salida = {"local": None, "usa": None, "error": None}
    if not local:
        salida["error"] = "sin símbolo"
        print(json.dumps(salida))
        return
    try:
        import yfinance as yf
    except Exception as e:  # noqa: BLE001
        salida["error"] = f"yfinance: {e}"[:200]
        print(json.dumps(salida))
        return
    salida["local"] = precio(yf, local if local.endswith(".BA") else local + ".BA")
    if usa:
        salida["usa"] = precio(yf, usa)
    print(json.dumps(salida))


if __name__ == "__main__":
    main()
