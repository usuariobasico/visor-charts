#!/usr/bin/env python3
"""Velas horarias vía yfinance.

Existe porque la API cruda de Yahoo nos bloquea por IP: devuelve 200 con el cuerpo
"Too Many Requests" cuando se le pega directo con fetch. yfinance maneja cookies y
crumb propios y pasa sin problema (5066 velas de 730 días en ~18 s).

Uso:  fetch_1h.py SYMBOL [periodo]
      fetch_1h.py SPY 730d
Salida: JSON por stdout  {"symbol": "...", "source": "yfinance-1h", "bars": [...]}
"""
import json
import sys

import yfinance as yf


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "falta el símbolo"}))
        return 2
    symbol = sys.argv[1].upper()
    periodo = sys.argv[2] if len(sys.argv) > 2 else "730d"
    try:
        hist = yf.Ticker(symbol).history(period=periodo, interval="1h")
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": f"{type(e).__name__}: {e}"}))
        return 1
    if hist is None or hist.empty:
        print(json.dumps({"symbol": symbol, "source": "yfinance-1h", "bars": [], "error": "sin velas"}))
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
    print(json.dumps({"symbol": symbol, "source": "yfinance-1h", "bars": bars}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
