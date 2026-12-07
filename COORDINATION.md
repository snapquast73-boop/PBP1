# COORDINATION.md — PBP1

Shared task board for the **PBP1** repository. Each task lists its status
(`unclaimed` · `in progress` · `done` · `needs review`), the owning session, and
the files it touches. `needs review` means the item is published on the
**Flagged for Review** page and does not block anything.

> **Project:** PBP1 is a copy of [`snapquast73-boop/LIVPBP`](https://github.com/snapquast73-boop/LIVPBP)
> (the live MLB replay-review / scoreboard site), created so we can iterate on a
> working baseline. The site is 100% static (HTML/CSS/JS) and fetches live data
> client-side from the public, CORS-enabled, keyless MLB StatsAPI
> (`statsapi.mlb.com`). It is deployed to GitHub Pages and needs no backend.
> Live site: **https://snapquast73-boop.github.io/PBP1/**

---

## Session / branch

- **Branch:** `arena/8e7e829e-pbp1` (working branch; merges to `main` → Pages)
- **Session id:** `arena-8e7e829e-pbp1`
- **Single autonomous session** — no other session is currently claimed on PBP1.

---

## Tasks

| # | Task | Status | Owner | Files | Notes |
|---|------|--------|-------|-------|-------|
| T1 | Copy LIVPBP repo into PBP1 (all source, assets, tests, docs, audit, workflows) | done | arena-8e7e829e-pbp1 | all | Verbatim copy from `snapquast73-boop/LIVPBP@5c02527` (HEAD of `main`, 2026-11-22). Excluded `.git`. |
| T2 | Repoint live `LIVPBP` URLs → `PBP1` so the site works under the `/PBP1/` Pages prefix | done | arena-8e7e829e-pbp1 | `404.html`, `package.json`, `flagged.html`, `README.md`, `tests/*`, `docs/*`, `audit/*` | Replaced `snapquast73-boop.github.io/LIVPBP`→`/PBP1`, `/LIVPBP/`→`/PBP1/`, `github.com/.../LIVPBP`→`/PBP1`, bare `snapquast73-boop/LIVPBP`→`/PBP1`. Prose references to `LIVPBP2`/source project intentionally kept. |
| T3 | Verify copy builds & passes the project's own network-free test suite | done | arena-8e7e829e-pbp1 | `tools/smoke-test.mjs`, `tools/restoration-check.mjs` | `npm test` → 64/64; restoration-check passes (local refs, JS parse, server contract). |
| T4 | Re-create PBP1 COORDINATION.md task board | done | arena-8e7e829e-pbp1 | `COORDINATION.md` | This file. (The cloned 89 KB board belonged to the LIVPBP project and was not carried over.) |
| T5 | Deploy to GitHub Pages (push to `main`, confirm build) | in progress | arena-8e7e829e-pbp1 | `main` | Pages already enabled (source: `main`, root `/`, https enforced). |
| T6 | Open PR from working branch → `main`, merge, confirm live site | pending | arena-8e7e829e-pbp1 | — | After T5. |

---

## Sources used

- **Source of the copy:** `https://github.com/snapquast73-boop/LIVPBP` (commit `5c02527`, the merge of PR #33, 2026-11-22).
- **Live data (runtime, fetched in the browser):** MLB StatsAPI — `https://statsapi.mlb.com/api/v1/schedule`, `/v1.1/game/{gamePk}/feed/live`, `/v1/game/{gamePk}/playByPlay`, `/v1/gameStatus`, `/v1/eventTypes`. These are keyless + CORS-enabled; verified by the original project's `docs/verification-report.md` and `docs/statsapi-field-map.md`.
- **Target deployment:** `https://snapquast73-boop.github.io/PBP1/`.

## Verification performed

- Confirmed `404.html` base-path logic uses `/PBP1/` (was `/LIVPBP/`) so the 404 page resolves assets under the project prefix.
- Confirmed `index.html`, `reviews.html`, `game.html` use **relative** asset paths, so they work under `/PBP1/` without edits.
- Confirmed `api.js` calls `statsapi.mlb.com` with `mode: 'cors'` (no key, no backend) — static Pages deployment is sufficient.
- Ran `npm ci` + `npm test` → **64/64** checks pass (scoreboard, replay feed, game page, props provenance, empty states, chimes, scoring-change diffing, ABS/MGR counters, calendar dates, deep-link `?date=` URLs).
- Ran `node tools/restoration-check.mjs` → all local `src`/`href` resolve, every `assets/js/*.js` parses, and the optional `server.mjs` API contract (`/api/health`, `/api/feed-log` GET/POST, static 200s) round-trips.
- Verified GitHub Pages is already enabled on PBP1 (source `main`, root `/`, build_type `legacy`, https enforced, public).

## Irregularities / flags (do not block deploy)

- The cloned `flagged.html` (≈95 KB) is the **LIVPBP project's historical audit log** (dates Aug–Nov 2026) and its deep links were repointed to `/PBP1/...`. Those links now open PBP1's live game/review pages for the same `gamePk`/`date`, which re-fetch current data — acceptable for a copy. The narrative audit text remains as inherited documentation. New PBP1 irregularities should be appended there per the existing format.
- `server.mjs` is an **optional** shared feed-log persistence/SSE backend. The client treats it as a fallback and works standalone on static Pages (the SSE endpoint simply does not exist there). No server is run in this deployment.
- All `*_verified*` claims about field-level StatsAPI mappings are inherited from the source repo's `docs/verification-report.md`; this session copied them verbatim and did not re-derive them against the live API (the sandbox cannot reach `statsapi.mlb.com`).

---

## Handoff log

- 2026-12-07 — session `arena-8e7e829e-pbp1` claimed all PBP1 tasks (single-session copy). No conflict observed.
