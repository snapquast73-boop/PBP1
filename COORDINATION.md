# COORDINATION.md — shared task board (`snapquast73-boop/PBP1`)

Repo: `snapquast73-boop/PBP1` · Site: <https://snapquast73-boop.github.io/PBP1/>
Source copied from: `snapquast73-boop/LIVPBP` @ [`5c02527d3c7a56ea66c698cfabff80a407b6dfd3`](https://github.com/snapquast73-boop/LIVPBP/commit/5c02527d3c7a56ea66c698cfabff80a407b6dfd3) (confirmed active GitHub Pages build commit on 2026-12-07 via `GET /repos/snapquast73-boop/LIVPBP/pages/builds`).
Started: 2026-12-07 · Owning session: **`arena-cab90856`** (branch `arena/cab90856-pbp1`, branched from `main` @ `4ddfff9a095f90305841ae35a0020b18a382cdb5`).

## Branch / worktree note (Arena sandbox constraint)

Arena tracks each session on one fixed branch and prohibits switching to, creating, or pushing to any other branch. Accordingly, this session performs all commits, pushes, and PR creation on **`arena/cab90856-pbp1`** rather than a `session-<id>/<task>` branch. Recorded here and flagged on `flagged.html` for transparency.

## Active Task Board

| Task | Status | Session | Claimed (UTC) | File scope | Notes |
|---|---|---|---|---|---|
| P-1: Audit `snapquast73-boop/LIVPBP` HEAD & live Pages build (`reviews.html?date=2026-08-26`) | in progress | `arena-cab90856` | 2026-12-07T23:35:00Z | `COORDINATION.md` | Confirming commit `5c02527` and checking all files line by line |
| P-2: Copy complete repository tree from `LIVPBP` @ `5c02527` | in progress | `arena-cab90856` | 2026-12-07T23:35:00Z | `.gitignore`, `.nojekyll`, `.github/workflows/*`, `404.html`, `LICENSE`, `README.md`, `index.html`, `game.html`, `reviews.html`, `flagged.html`, `package.json`, `package-lock.json`, `server.mjs`, `assets/**`, `audit/**`, `docs/**`, `tests/**`, `tools/**` | Initial faithful copy before PBP1-scoped URL updates |
| P-3: Update repo-scoped paths & metadata (`LIVPBP` -> `PBP1`) | in progress | `arena-cab90856` | 2026-12-07T23:35:00Z | `404.html`, `package.json`, `README.md`, `docs/statsapi-field-map.md`, `tests/README.md`, `tests/jsdom-render-test.mjs`, `tests/link-check.mjs`, `tests/props-provenance-test.mjs` | Leave historical `LIVPBP` provenance citations intact |
| P-4: Line-by-line code & MLB StatsAPI verification (incl. `2026-08-26` + upcoming game days) | in progress | `arena-cab90856` | 2026-12-07T23:35:00Z | `assets/js/**`, `server.mjs`, `*.html` | Verify against official `statsapi.mlb.com` endpoints & GitHub API; flag any irregularities |
| P-5: Run automated checks, jsdom tests, local server test & Playwright/live checks | unclaimed | — | — | `tests/**`, `tools/**` | Will claim/execute once P-2..P-4 complete |
| P-6: Publish PBP1 copy audit & flagged irregularities on `flagged.html` | unclaimed | — | — | `flagged.html`, `COORDINATION.md` | Every table row links to an official source |
| P-7: Create PR to `main`, verify CI, merge, verify live GitHub Pages deployment, log result | unclaimed | — | — | `COORDINATION.md` | Final integration step |

## Cross-Session Requests / Conflict Log

_None as of 2026-12-07T23:35:00Z. Checked `git branch -a` and `gh pr list --state all`: only `main` (`4ddfff9`) and `arena/cab90856-pbp1` exist._

## Verification Log

_To be populated as each task completes._

## Upstream Coordination Reference

The historical `LIVPBP` task board (through PR #33, commit `5c02527d3c7a56ea66c698cfabff80a407b6dfd3`) is preserved in full at <https://github.com/snapquast73-boop/LIVPBP/blob/5c02527d3c7a56ea66c698cfabff80a407b6dfd3/COORDINATION.md>.
