"""Fechas de resultados por ticker desde Yahoo (incluye las próximas).
Uso: python3 earnings_yf.py '["MU","GGAL"]'  ->  {"MU": ["2026-12-17", ...]}
"""
import json
import sys
from concurrent.futures import ThreadPoolExecutor

import yfinance as yf


def uno(t):
    try:
        e = yf.Ticker(t).get_earnings_dates(limit=24)
        if e is None or not len(e):
            return t, []
        return t, sorted({d.strftime("%Y-%m-%d") for d in e.index})
    except Exception:
        return t, []


def main():
    syms = json.loads(sys.argv[1])
    with ThreadPoolExecutor(max_workers=8) as ex:
        out = dict(ex.map(uno, syms))
    print(json.dumps(out))


if __name__ == "__main__":
    main()
