# Contributing

Thanks for taking a look. This project is a self-hosted charting workspace, and
it grows by small, verifiable changes.

## Before you start

- Node 22.5 or newer (`node:sqlite` is used; no native builds needed).
- Run it locally: `npm start` then open http://localhost:8787.
- No bundler, no framework: the front end is plain JS served from `public/`.

## Reporting a bug

Open an issue with:

1. What you did, step by step.
2. What you expected and what happened instead.
3. Ticker, timeframe and range if the problem is data-related.
4. Console errors (F12 → Console) and the output of the server terminal.

If a chart looks wrong, a screenshot helps more than a paragraph.

## Sending a change

- Keep the change focused: one fix or one feature per pull request.
- Match the existing style: Spanish comments in the code, no reformatting of
  untouched lines, no new dependencies unless there is no alternative.
- Run `node --check server.js` and `node --check public/app.js` before pushing.
- Test against real data and say in the PR what you tested and on which tickers.
- If you touch the data layer, mention which of the sources (StockAnalysis,
  Nasdaq, Yahoo) you verified.

## Ideas that fit well

- New indicators and drawing tools (see `ROADMAP.md`).
- Robustness on data sources: fallbacks, retries, sane gaps.
- Accessibility and mobile layout.
- Translations and documentation.

## Code of conduct

Be decent. Assume good intent, critique the code and not the person.
