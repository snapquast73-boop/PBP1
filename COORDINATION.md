# COORDINATION.md — shared task board

Repo: `snapquast73-boop/PBP1` · Site: **https://snapquast73-boop.github.io/PBP1/**
Session: **`arena/1ca015c3-pbp1`** (Arena session id `1ca015c3`) — started 2026-12-07, base commit `4ddfff9` of `main`.

> **Purpose.** `PBP1` is a working copy of the best-running reference site
> (`snapquast73-boop/LIVPBP`, live at
> <https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26>) created so the
> project can be iterated on. **This repository is a copy; it is not a new implementation.**
> Feature work belongs upstream in `LIVPBP`; here we only make the copy run identically under the
> `PBP1` Pages path and record what was verified.

## Branch / worktree note (Arena sandbox restriction)

Arena pins each session to one branch and forbids creating or pushing to any other, so the
brief's `session-<id>/<task>` branch rule cannot be followed literally. This session's work lives
on **`arena/1ca015c3-pbp1`** (from `main` @ `4ddfff9`); integration is a pull request from that
branch into `main`. Earlier sessions in the source repo logged the same deviation (F-001).

## Task board

| ID | Task | Status | Session | File scope | Notes |
|---|---|---|---|---|---|
| C-1 | Import the reference repo verbatim | **done** | `1ca015c3` | whole tree | Source `snapquast73-boop/LIVPBP` @ `5c02527d3c7a56ea66c698cfabff80a407b6dfd3` (120 commits). 40 files imported; SHA-256 manifest compared file-by-file → **identical**. |
| C-2 | Re-point the deployment at the `PBP1` Pages path | **done** | `1ca015c3` | `404.html`, `tests/jsdom-render-test.mjs`, `tests/props-provenance-test.mjs`, `package.json` | `404.html` `<base>` now resolves `/PBP1/`; test harness URLs and `package.json` homepage now point at the `PBP1` site. The app itself uses only relative paths, so no runtime code changed. |
| C-3 | Run the full shipped check suite on the copy | **done** | `1ca015c3` | (read-only) | See verification log below. |
| C-4 | Rebrand repo-owned prose/links to `PBP1` | **done** | `1ca015c3` | `README.md`, `COORDINATION.md` | New upstream content stays attributed to `LIVPBP`; this repo's own site links point at `PBP1`. |
| C-5 | Keep the Flagged-for-Review page upstream-faithful, add a PBP1 section | **done** | `1ca015c3` | `flagged.html` | Sections 1–14 preserved (their `github.com/.../LIVPBP` links are the evidence they cite and must not be rewritten). Section 15 records the copy + this pass's findings. |
| C-6 | Publish with GitHub Actions / Pages | **in progress** | `1ca015c3` | `.github/workflows/`, (GitHub) | Every copy of the repo pushed to `main` auto-publishes to Pages, so the fix in C-7 has to land before/with the merge. |
| C-7 | Harden the Pages-delivery check for a repo that deploys itself | **in progress** | `1ca015c3` | `.github/workflows/pages-delivery.yml`, `.github/workflows/site-check.yml` | A commit that touches `tests/pages-delivery.mjs` runs the PR-time byte-compare against the *previous* Pages build and can go red on timing alone; the shipping fix belongs in the `workflow_run` path. |
| C-9 | Post-deploy live verification | **unclaimed** | — | (verification only) | After the merge: fetch `/`, `/reviews.html?date=…`, `/game.html?gamePk=…`, `/flagged.html` from `https://snapquast73-boop.github.io/PBP1/` and confirm rendering + byte-identical assets; record here and in `flagged.html` §15. |
| C-8 | Final integration: PR → `main`, merge, confirm Pages | **unclaimed** | — | repo root | Blocked by C-6/C-7/C-9. |

**Nothing in this board overlaps another session's files.** No other session had claimed any task
when this board was created (`PBP1` contained one commit, `4ddfff9 Initial commit`, and no
`COORDINATION.md`). If a second session appears, claim a row above before editing, and do not touch
a file in someone else's scope — log a request here instead.

## Sources used (official / primary only)

- Reference repo and its published site (the thing being copied):
  <https://github.com/snapquast73-boop/LIVPBP> @ `5c02527` · <https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26>
- This repo's Pages configuration: `GET https://api.github.com/repos/snapquast73-boop/PBP1/pages`
- GitHub Pages docs: <https://docs.github.com/en/pages>
- MLB data service the app reads: <https://statsapi.mlb.com> (`/api/v1/schedule`, `/api/v1/gameStatus`,
  `/api/v1.1/game/{gamePk}/feed/live`, `/api/v1/teams`, `/api/v1/eventTypes`)

## Verification log

| When | What was checked | Source | Result |
|---|---|---|---|
| 2026-12-07 | Every imported file, file-by-file, source vs. copy | `snapquast73-boop/LIVPBP` @ `5c02527` (git clone) | 40/40 files byte-identical (SHA-256) |
| 2026-12-07 | `node tests/run-all.mjs` | shipped harness | syntax OK · 41 local refs OK · 8 bindings OK · 47/47 jsdom |
| 2026-12-07 | `npm test` (`tools/smoke-test.mjs`) | shipped harness | 64 passed, 0 failed |
| 2026-12-07 | `node tools/restoration-check.mjs` | shipped harness + local server | ALL CHECKS PASSED (incl. 11 static routes + feed-log round-trip) |
| 2026-12-07 | `node tests/props-provenance-test.mjs` | shipped harness | 5 passed, 0 failed |
| 2026-12-07 | `flagged.html` — every table row has an official/primary source link | page source | 12 tables, 106 rows, **0 rows without a link** |
| 2026-12-07 | `GET /api/v1/gameStatus` still returns the review codes the app keys on | <https://statsapi.mlb.com/api/v1/gameStatus> | Confirmed live (`MF`, `MA`, `IH`, `NH`… present) |
| 2026-12-07 | `PBP1` Pages is enabled (legacy, `main`, `/`) | `api.github.com/repos/snapquast73-boop/PBP1/pages` | `status: built`, site `https://snapquast73-boop.github.io/PBP1/` |
| 2026-12-07 | **Sandbox limitation** — outbound network from the agent sandbox reaches only `github.com`, `codeload.github.com`, `api.github.com`, `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org` | — | `statsapi.mlb.com` is **not** reachable from this sandbox over TLS, so this pass could not issue new live MLB calls. Official responses are readable through the page-fetch tool, and the fixtures shipped with the repo stay authoritative. Any value that would have needed a fresh MLB call is marked unverified in `flagged.html` §15 instead of being guessed. |

## Log

- 2026-12-07 — `1ca015c3`: created board. Imported `LIVPBP` @ `5c02527` verbatim (C-1), re-pointed
  the Pages sub-path (C-2), ran every shipped check (C-3: all green).
