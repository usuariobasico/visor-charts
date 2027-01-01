# Visor — self-hosted market charts

*Leer en [español](README.es.md).*

Charts for stocks, crypto and futures that run on your own machine. No account,
no drawing limits, no Node dependencies: just `node` and a SQLite file that
creates itself.

It started as a replacement for tools that charge you per line drawn. Today it
has four parts: the **chart** (candles, indicators, drawings with a real undo
history), a **lists board** that shows which way each sector is moving, a
**portfolio panel** that tracks several accounts at once, and an optional
**trade log** that draws your average cost on the chart.

![Lists board](docs/portada.png)

![Demo](docs/visor-demo.gif)

## What you get

**Chart**
- Candles for 1h, 3h, 1d, 1w, 1M and 1y; ranges from 3M to MAX.
- Moving averages, TEMA 77, bands, volume and RSI 5/14/21.
- **Konkorde** (Blai5) indicator with its patterns (spring, harpoon, panic,
  mirror, bear hug) and BULL/BEAR tags.
- **Implied CEDEAR dollar**: compares the local price of an Argentine depositary
  receipt against the underlying in New York. The pane legend shows the CEDEAR
  price in pesos and where it would sit at the **market-wide implied dollar**
  (median across a basket of liquid CEDEARs, recomputed live during the
  session), plus the paper's own implied dollar and both legs of the math.
  Nothing else open source does this.
- **Your trades marked on the chart** (buy/sell): hover a mark to see quantity,
  price per unit and the total amount of that trade.
- Unlimited drawings: trend line, ray, horizontal, vertical, box, channel,
  Fibonacci. Saved per ticker and kept across restarts.
- **Undo that undoes what you did**: moving, resizing or recolouring an existing
  drawing is reverted, not deleted. Deleting a drawing can be undone too, and
  redo walks the same history back.
- **Tap to select before moving.** On a touchscreen a finger dragging the chart
  no longer grabs a line that happens to be under it.
- Pan and **cursor-anchored zoom**: the candle under your pointer stays where it
  is instead of sliding left. Mobile view and dark theme.

**Lists board**
- One card per sector with the **median** move over the day, 5 sessions and one
  month, plus a strip of tickers coloured by how much each one moved.
- Sort by day, 5 sessions, month, market cap, **traded volume** or name.
- Drag lists and tickers around; the order is stored on the server.
- Crypto and futures lists included, with volume converted to dollars.

**Portfolio**
- One **broker** can hold several **accounts** (local and US side of the same
  broker, a retired account, a second currency). The account is the unit: every
  trade belongs to one, and the panel can show all of them together or filter
  down to one.
- The summary at the top shows value, contributed capital and return for the
  chosen window; the table below weighs each holding inside the selected
  account. Both choices are remembered between visits.
- Sort by any column, and use **+ New account** in the trade form to create a
  broker/account pair without touching the database.
- A relational schema, not a text field: `operaciones.cuenta` is `NOT NULL` with
  a foreign key to `cuentas`, and SQLite foreign keys are actually enforced
  (`PRAGMA foreign_keys = ON`). A typo fails loudly instead of hiding holdings.
  See [docs/cuentas.md](docs/cuentas.md) for the whole model.

**Data**
- Primary source StockAnalysis, then Nasdaq, with Yahoo Finance as fallback.
- SQLite cache (`data/velas.db`): each ticker is downloaded once, then only the
  missing sessions are refreshed.
- Crypto and futures always come from Yahoo, the only source with reliable
  volume for those instruments.

## Run it

Needs **Node 22.5+** (uses `node:sqlite`, so nothing to compile).

```bash
git clone https://github.com/usuariobasico/visor-charts.git
cd visor-charts
npm start
# http://localhost:8787
```

On first run `data/watchlists.example.json` is copied to
`data/watchlists.json` with twelve example lists. Edit them from the board; no
code needed.

### Docker

```bash
docker compose up -d
# http://127.0.0.1:3000
```

The image adds `python3` and `yfinance`, which the server uses for hourly bars,
CEDEAR prices in pesos and the earnings calendar. Data lives in the
`visor-data` volume — delete it and the app rebuilds its cache.

### Install it as an app

The UI ships a web app manifest, icons and a small service worker, so it can
live on your home screen like a native app: its own icon, no address bar, no
tab hunting.

- **Android / desktop Chrome or Brave:** open the URL and use *Install app*.
- **iPhone / iPad:** Safari → Share → *Add to Home Screen*.
- **Desktop:** the install icon appears in the address bar.

One catch, and it is the browser's rule, not ours: installability needs a
**secure origin** — `https://` or `localhost`. On `http://192.168.x.x` Chrome
will not offer it. For a phone, put the server behind an HTTPS name: if you are
on Tailscale, `tailscale serve --bg 8787` gives you
`https://<machine>.<tailnet>.ts.net` with a valid certificate and nothing
exposed to the internet.

### Configuration

Everything through environment variables (see `.env.example`):

| Variable | What for |
|---|---|
| `PORT` | HTTP port (8787) |
| `VISOR_DATA` | data folder: bars, drawings, cache, lists |
| `LISTAS_FILE` | watchlist JSON |
| `MONITOR_API` | optional: your own price monitor exposing `/api/data` |
| `CARTERA_API` / `CARTERA_DATA` | optional: trade log and CEDEAR ratios |
| `SEC_UA` | contact string for SEC EDGAR requests |

Without `MONITOR_API` or `CARTERA_API` the app still works: the board computes
moves from the stored bars and the trade log stays empty.

### systemd (user service)

```ini
[Unit]
Description=Visor charts

[Service]
ExecStart=/usr/bin/node /path/visor-charts/server.js
Restart=always
Environment=PORT=8787

[Install]
WantedBy=default.target
```

## How it is built

```
server.js          HTTP server, data sources, endpoints, drawings
store.js           SQLite bar store (node:sqlite) and window/volume math
public/            front end: index.html, app.js, styles.css (no build, no framework)
python/            helper fetchers for intraday bars and earnings
```

The front end has no bundler: it is served as-is. Charts are drawn with
[KLineChart](https://github.com/klinecharts/KLineChart), vendored in `public/`.

## Known limitations

- Yahoo has broken volume series for some futures (silver, copper, platinum):
  the app detects the inconsistency and shows the day only.
- No authentication: it is meant for localhost or your LAN. If you expose it to
  the internet, put it behind a proxy with a password.
- No automated tests. Checks are done by hand against real data.

## Contributing

Issues and pull requests are welcome. See `CONTRIBUTING.md`; the roadmap,
including user-defined indicators and drawing tools, is in `ROADMAP.md`.

## Disclaimer

Data comes from free public sources (Yahoo, Nasdaq, StockAnalysis, SEC) that may
change or break without notice. Not investment advice.

## License

MIT.
