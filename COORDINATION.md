# PBP1 coordination board

This board was created on 2026-12-07 because the initial PBP1 checkout contained only `README.md` and did not have a coordination file. Arena fixes this session to branch `arena/41a6ed76-pbp1`; the requested `session-<id>/<task>` naming convention cannot be followed without violating the platform's fixed-branch rule. This is the only task in the board; no other session had claimed files at start.

| Task | Status | Owner / session | File scope |
|---|---|---|---|
| Copy and adapt the working MLB live scoreboard / Replay Feed, preserve provenance, and validate site | in progress — PR/deploy pending | `arena/41a6ed76-pbp1` | repository-wide (initial checkout contained only README.md) |

## Source and copy scope

- Copied public repository [`snapquast73-boop/LIVPBP`](https://github.com/snapquast73-boop/LIVPBP), `main` at commit [`5c02527d3c7a56ea66c698cfabff80a407b6dfd3`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3), using its GitHub source archive. The snapshot has `reviews.html?date=YYYY-MM-DD` deep links and a today-defaulting schedule, so it supports both the reference date and future dates.
- Added the full static site, front-end assets, optional local feed-log server, captured fixtures, tests, docs, and existing CI workflows. Replaced the README with PBP1-specific usage/provenance. Adapted the 404 root resolution, package homepage, and test host URLs to `/PBP1/`.
- No row data or MLB response values were newly entered or inferred. Existing official source links and historical verification records were preserved and labeled as inherited, dated evidence.

## Verification performed in this copy session (2026-12-07)

| Check | Source / command | Result |
|---|---|---|
| Source snapshot identity | GitHub REST API `https://api.github.com/repos/snapquast73-boop/LIVPBP` and `/commits/main`; source tree downloaded from codeload.github.com | `main` at `5c02527d3c7a56ea66c698cfabff80a407b6dfd3`; app and test files present |
| Local automated application suite | `npm ci && npm test` | 64 passed, 0 failed |
| Multi-suite verification | `node tests/run-all.mjs` | syntax OK; 41 local references; 8 contract bindings; DOM render 47 checks passed |
| Restoration/server checks | `node tools/restoration-check.mjs` | all checks passed, including static routes, health, persistence round-trip, malformed/dotfile protections |
| Live preview | `npm run serve` on `0.0.0.0:8000` | running in Arena preview |
| Official live MLB API refresh | `statsapi.mlb.com` | **Not performed.** Network policy in this session does not permit access to the host. Historical API observations in `docs/verification-report.md`, `docs/statsapi-field-map.md`, and `flagged.html` keep source links but are explicitly labeled historical rather than newly verified. |

## Irregularities / review notes

- The upstream client itself describes a reconstructed implementation because the original author's repository was unavailable; this copy therefore reproduces the working LIVPBP implementation, not byte-identical lost original source. See upstream-linked notes on `flagged.html`.
- Official MLB API results were not fetched anew in this session. The listed field/value evidence is historical and dated; do not treat it as current confirmation. Every such row keeps its official link, and unverified values remain blank/flagged.
- The upstream page documents unverified model constants, estimate inputs/cadence, image hosts, and static-host persistence limitations. These remain on the Flagged for Review page and do not prevent the app from serving.
- GitHub Pages is static; the optional server-backed shared feed log runs only with `node server.mjs`. On Pages, browser-local persistence is used.

## Activity log

- 2026-12-07 — Initial repository inspection: only a 6-byte `README.md`; created board and claimed the repository-wide sole task. Claim committed and pushed to the fixed branch before implementation.
- 2026-12-07 — Copied upstream LIVPBP source at `5c02527d3c7a56ea66c698cfabff80a407b6dfd3`; adapted PBP1 paths/docs and made provenance limits explicit.
- 2026-12-07 — `npm test`: 64/64; `node tests/run-all.mjs`: 47/47 DOM checks and all contracts/links/syntax passed; `node tools/restoration-check.mjs`: all checks passed. Started Arena preview on port 8000.
- 2026-12-07 — PR #2 opened. Site-check CI passed. The inherited Pages-delivery workflow initially ran on `pull_request` and correctly failed because the existing deployed PBP1 revision predates the copied page files. Fixed the workflow to run only manually or after a successful Pages deployment, so it verifies the new published artifact rather than the old site. The failure was a workflow trigger error, not a site test failure; the PR site-check workflow passed.
- Pending: commit/push the Pages-delivery trigger fix; confirm PR checks; merge only after successful PR checks; verify Pages deployment and append PR/merge/deploy result.
