#!/usr/bin/env python3
"""Velas intradía (5m / 15m) vía yfinance.

Mismo motivo que fetch_1h.py: la API cruda de Yahoo bloquea por IP y yfinance
maneja cookies/crumb propios. Acá se expone el interval para bajar 5m o 15m.

Uso:  fetch_intra.py SYMBOL INTERVAL PERIOD
      fetch_intra.py AAPL 5m 5d
      fetch_intra.py AAPL 15m 1mo
Salida: JSON por stdout  {"symbol": "...", "source": "...", "bars": [...]}
"""
import json
import sys

import yfinance as yf

# Histórico máximo que permite Yahoo por interval:
#   5m  -> 60 días
#   15m -> 60 días
# Igual acotamos a lo útil para el visor.
VALIDOS = {"5m", "15m"}


def main() -> int:
    if len(sys.argv) < 4:
        print(json.dumps({"error": "uso: fetch_intra.py SYMBOL INTERVAL PERIOD"}))
        return 2
    symbol = sys.argv[1].upper()
    interval = sys.argv[2]
    periodo = sys.argv[3]
    if interval not in VALIDOS:
        print(json.dumps({"error": f"interval inválido: {interval}"}))
        return 2
    try:
        hist = yf.Ticker(symbol).history(period=periodo, interval=interval)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": f"{type(e).__name__}: {e}"}))
        return 1
    if hist is None or hist.empty:
        print(json.dumps({"symbol": symbol, "source": f"yfinance-{interval}", "bars": [], "error": "sin velas"}))
        return 0
    bars = []
    for ts, row in hist.iterrows():
        o, h, l, c = row.get("Open"), row.get("High"), row.get("Low"), row.get("Close")
        if any(v != v or v is None for v in (o, h, l, c)):  # NaN
            continue
        bars.append(
            {
                "timestamp": int(ts.timestamp() * 1000),
                "open": float(o),
                "high": float(h),
                "low": float(l),
                "close": float(c),
                "volume": float(row.get("Volume") or 0),
            }
        )
    print(json.dumps({"symbol": symbol, "source": f"yfinance-{interval}-{periodo}", "bars": bars}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
