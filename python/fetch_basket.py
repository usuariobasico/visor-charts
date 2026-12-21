"""CCL implícito en vivo de una canasta de CEDEARs líquidos.

Uso:  python3 fetch_basket.py GGAL:GGAL YPFD:YPF PAMP:PAM ...
      (pares LOCAL_SUBYACENTE_EEUU; separados por ':')

Salida:
  {"papers": [{"local": "GGAL", "ars": 7120.0, "usd": 41.2, "fuente": "1m"}, ...],
   "faltan": ["KO"], "error": null}

Una sola llamada a yfinance para todos: bajar ticker por ticker tarda ~2,5 s cada
uno y con diez papeles el panel se quedaba esperando medio minuto.
"""
import json
import sys


def ultimo(yf, simbolos):
    """Último cierre válido de cada símbolo, en una sola descarga."""
    out = {}
    if not simbolos:
        return out
    try:
        d = yf.download(
            tickers=simbolos, period="2d", interval="1m",
            progress=False, auto_adjust=False, threads=True, group_by="ticker",
        )
    except Exception:  # noqa: BLE001
        d = None
    if d is None or not len(d):
        return out
    try:
        columnas = d.columns
    except Exception:  # noqa: BLE001
        return out
    for s in simbolos:
        try:
            if getattr(columnas, "nlevels", 1) > 1:
                if s not in set(columnas.get_level_values(0)):
                    continue
                col = d[s]["Close"]
            else:
                col = d["Close"]
        except Exception:  # noqa: BLE001
            continue
        try:
            serie = col.dropna()
        except Exception:  # noqa: BLE001
            continue
        if not len(serie):
            continue
        v = float(serie.iloc[-1])
        if v > 0:
            out[s] = v
    return out


def main() -> None:
    pares = []
    for a in sys.argv[1:]:
        if ":" not in a:
            continue
        local, usa = a.split(":", 1)
        pares.append((local.strip().upper(), usa.strip().upper()))
    salida = {"papers": [], "faltan": [], "error": None}
    if not pares:
        salida["error"] = "sin pares"
        print(json.dumps(salida))
        return
    try:
        import yfinance as yf
    except Exception as e:  # noqa: BLE001
        salida["error"] = f"yfinance: {e}"[:200]
        print(json.dumps(salida))
        return
    simbolos = []
    for local, usa in pares:
        # SIEMPRE las dos patas: el .BA para los pesos y el subyacente en dólares
        simbolos.append(local + ".BA")
        simbolos.append(usa)
    precios = ultimo(yf, list(dict.fromkeys(simbolos)))
    for local, usa in pares:
        ars = precios.get(local + ".BA")
        usd = precios.get(usa)
        if not (ars and usd):
            salida["faltan"].append(local)
            continue
        salida["papers"].append({"local": local, "ars": round(ars, 4), "usd": round(usd, 4), "fuente": "1m"})
    print(json.dumps(salida))


if __name__ == "__main__":
    main()
