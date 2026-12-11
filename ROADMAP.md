# Roadmap

Ordered by what unblocks other people, not by what is fun to build.

## 1. User-defined indicators and drawing tools

The goal: a contributor can drop a file and see their indicator in the menu, and
a user can keep their own tool without forking the project.

Today the app already registers custom indicators with
`klinecharts.registerIndicator` (`MARCAS_OPS`, `CCL_CEDEAR`, `TEMA`, `KONKORDE`).
That is the seam to open:

- `plugins/indicators/*.js` exporting `{ name, shortName, figures, calc, defaults }`.
  The server lists the folder over `GET /api/plugins` and serves the files;
  the front registers them at startup and adds them to the indicators menu.
- Same shape for drawing overlays: `plugins/drawings/*.js` exporting the
  KLineChart overlay template plus its default style.
- Per-user selection stored in `localStorage` (what each user enables) and an
  optional `data/plugins.json` for what is shared with everybody on that machine.
- A short `PLUGINS.md` with a working example of each, because a plugin system
  nobody understands is a plugin system nobody uses.

## 2. Public demo

A read-only deployment with seeded example lists, so the repo can be tried
before cloning. Needs: `DEMO=1` mode that disables writes (drawings, lists, trade
log) and rate-limits the proxy to upstream sources.

## 3. Tests

- `node --test` for `store.js`: window math, volume aggregation, gap filling.
- A fixture-based test for the CEDEAR CCL math, with a handful of known bars.
- A smoke test that boots the server against a temporary `VISOR_DATA` and checks
  `/api/bars` and `/api/listas` answer.

## 4. Better data resilience

- Circuit breaker per source with cooldown, so a broken provider does not slow
  every request.
- Surface the source used and the freshness of each bar in the UI (partly there).
- Optional local CSV import for people who keep their own history.

## 5. Small but annoying

- Server-side rendering of the lists board so it loads without JS flashes.
- Export the chart with the drawings as PNG at 2x.
- Keyboard shortcuts cheat sheet.

## Not planned

- Accounts, cloud sync, or a hosted SaaS.
- Anything that requires a paid data key to work.
