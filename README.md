# PBP1 — MLB Live Play-by-Play & Replay Alerts

This repository is an independently deployable copy of the working static MLB scoreboard, game view, and all-games replay feed from [`snapquast73-boop/LIVPBP`](https://github.com/snapquast73-boop/LIVPBP). The copied source was the upstream `main` snapshot at commit [`5c02527d3c7a56ea66c698cfabff80a407b6dfd3`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3). This is a code copy, not a byte-for-byte copy of the original lost client: see [Flagged for Review](flagged.html) and the inherited [verification report](docs/verification-report.md).

**Live copy:** <https://snapquast73-boop.github.io/PBP1/>
**Replay Feed:** <https://snapquast73-boop.github.io/PBP1/reviews.html>
**Reference page:** <https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26>

## Pages

- `index.html` — date-selectable MLB scoreboard; defaults to the current date.
- `game.html?gamePk=...` — live or completed game detail, linescore, box score, and play-by-play.
- `reviews.html` — all-games replay/challenge feed; `?date=YYYY-MM-DD` deep-links a date, including the reference date above.
- `flagged.html` — source-linked verification history, known irregularities, and unverified items.

The app is static and runs in the browser using the public MLB StatsAPI. It requires no API key or build step. On GitHub Pages, the optional cross-browser persistence server is not available; feed history is browser-local. The UI's date controls and deep links work for upcoming game days by requesting that date's schedule from MLB.

## Run and test locally

Requires Node.js 22 or newer.

```sh
npm ci
npm test
node tests/run-all.mjs
npm run serve
```

Then open `http://localhost:8000/` or `http://localhost:8000/reviews.html?date=2026-08-26`. The browser makes the official-data requests directly to MLB. `npm test` uses the checked-in fixtures and does not make official-source claims about fresh data; `node tests/run-all.mjs` runs the contract, link, provenance and DOM-render checks.

## Verification scope and limitations

The upstream project includes detailed field maps and historical source links in [`docs/statsapi-field-map.md`](docs/statsapi-field-map.md) and [`docs/verification-report.md`](docs/verification-report.md). Those records are inherited historical checks, not a fresh fetch of every MLB API response in this copy session. The sandbox used for this copy cannot reach `statsapi.mlb.com`; therefore no new live payload values are asserted as verified here. Individual uncertainties and deviations (including source loss, model heuristics, polling cadence, and image-host behavior) remain listed with official-source links on the **Flagged for Review** page. Where the API does not supply a value, the app should leave it blank rather than infer it.

All game data shown live is sourced from MLB's public StatsAPI endpoints. The rows in scoreboard/game views link to the relevant official endpoint. Images use MLB's image hosts where available and fall back if unavailable.
