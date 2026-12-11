"""Cierres diarios en pesos de un CEDEAR (.BA) vía yfinance.

Yahoo responde 429 a los fetch crudos cuando se lo golpea seguido; yfinance
maneja cookies/crumb y evita ese bloqueo. Salida por stdout:
  {"symbol": "GOOGL.BA", "bars": [{"fecha": "2026-12-04", "cierre": 8620.0}, ...]}
"""
import json
import sys

def main():
    local = (sys.argv[1] if len(sys.argv) > 1 else "").strip().upper()
    periodo = sys.argv[2] if len(sys.argv) > 2 else "2y"
    ticker = local if local.endswith(".BA") else local + ".BA"
    if not local:
        print(json.dumps({"symbol": ticker, "bars": [], "error": "sin símbolo"}))
        return
    try:
        import yfinance as yf
        d = yf.download(ticker, period=periodo, interval="1d", progress=False,
                        auto_adjust=False, threads=False)
        bars = []
        if d is not None and len(d):
            col = d["Close"]
            if getattr(col, "ndim", 1) > 1:
                col = col.iloc[:, 0]
            for idx, valor in col.items():
                try:
                    v = float(valor)
                except (TypeError, ValueError):
                    continue
                if v > 0:
                    bars.append({"fecha": str(idx)[:10], "cierre": round(v, 4)})
        print(json.dumps({"symbol": ticker, "bars": bars}))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"symbol": ticker, "bars": [], "error": str(e)[:200]}))

if __name__ == "__main__":
    main()
