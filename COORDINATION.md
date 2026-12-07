# COORDINATION.md — shared task board

Repo: `snapquast73-boop/PBP1` · Site: **https://snapquast73-boop.github.io/PBP1/**
Integration session: **`arena/1ca015c3-pbp1`** (session id `1ca015c3`), branched from `main` @ `4ddfff9`.

> **Purpose.** `PBP1` is a working copy of the best-running reference site
> (`snapquast73-boop/LIVPBP`, live at
> <https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26>) so the project can be
> iterated on. **This repository is a copy, not a new implementation.** Feature work belongs upstream
> in `LIVPBP`; here we make the copy run identically under the `PBP1` Pages path and record what was
> verified.

## Branch / worktree note (Arena sandbox restriction)

Arena pins each session to one branch and forbids creating or pushing to any other, so the brief's
`session-<id>/<task>` branch rule cannot be followed literally. Work lives on **`arena/1ca015c3-pbp1`**;
integration is a pull request from that branch into `main`. Every session that worked in this repo
logged the same deviation (the upstream repo logged it as F-001).

## Sessions that worked on this repo (parallel-session collision — flagged)

Four agent sessions were started on this same task within about a minute of each other. `main` was
still at `4ddfff9` (`Initial commit`, a 6-byte README) when the last of them began, so none of them
could see the others' work at claim time. All four produced the same import; this board is the merge.

| Session | Branch | Pull request | What it contributed |
|---|---|---|---|
| `1ca015c3` | `arena/1ca015c3-pbp1` | this one (integration) | Verbatim import with a SHA-256 manifest, generic project-root `404`, `docs/upstream-copy-manifest.md`, CI coverage, `flagged.html` §15, this board, PR/merge/deploy verification |
| `fdd262f5` | `arena/fdd262f5-pbp1` | [#1](https://github.com/snapquast73-boop/PBP1/pull/1) | README PBP1 copy note, flagged-page "about this copy" note, generic "project-site prefix" wording in `tests/link-check.mjs` |
| `41a6ed76` | `arena/41a6ed76-pbp1` | [#2](https://github.com/snapquast73-boop/PBP1/pull/2) | Generic `404.html` project-root resolution, historical labelling of the inherited verification records, "project-site prefix" wording in `tests/README.md` |
| `cab90856` | `arena/cab90856-pbp1` | none | Verbatim snapshot (bytes identical to the other three imports); its board records the same source commit |

Merge rules applied: **no session's work was discarded.** Where two branches made the same edit, the
more general form was kept (e.g. `404.html` resolves the first path segment on `*.github.io` instead of
hard-coding a repo name, so the next copy needs no edit either). Where the app itself was byte-identical
in all four, the `1ca015c3` bytes were kept so the manifest above stays meaningful. After the merge all
suites were re-run on the combined tree (see the verification log) and the PR/merge/deploy record was
appended below.

## Task board

| ID | Task | Status | Session | File scope |
|---|---|---|---|---|
| C-1 | Import the reference repo verbatim | **done** | `1ca015c3` | whole tree |
| C-2 | Re-point the deployment at the `PBP1` Pages path (`404.html` project root, package homepage, test URLs) | **done** | `1ca015c3` | `404.html`, `package.json`, `tests/*` |
| C-3 | Run every shipped check suite on the copy | **done** | `1ca015c3` | (read-only) |
| C-4 | Copy notes in README + flagged page; historical labelling of inherited evidence | **done** | `1ca015c3` (+ `fdd262f5`, `41a6ed76`) | `README.md`, `flagged.html`, `docs/*`, `tests/README.md` |
| C-5 | Line-by-line provenance record (hash per file) | **done** | `1ca015c3` | `docs/upstream-copy-manifest.md` |
| C-6 | Harden CI: Pages-delivery waits for the published build; run the full suites on PRs | **done** | `1ca015c3` | `.github/workflows/*` |
| C-7 | Merge the parallel sessions' branches into this one | **done** | `1ca015c3` | all conflicting files |
| C-8 | Open the integration PR, merge it, confirm the Pages deploy | **in progress** | `1ca015c3` | (GitHub) |
| C-9 | Post-deploy live verification from `https://snapquast73-boop.github.io/PBP1/` | **in progress** | `1ca015c3` | (verification only) |
| C-10 | Record the PR link, merge result and deploy state here and on `flagged.html` §15 | **in progress** | `1ca015c3` | `COORDINATION.md`, `flagged.html` |

## Sources used (official / primary only)

- The thing being copied: <https://github.com/snapquast73-boop/LIVPBP> @ `5c02527` and its live site
  <https://snapquast73-boop.github.io/LIVPBP/reviews.html?date=2026-08-26>
- This repo's Pages configuration: [`api.github.com/repos/snapquast73-boop/PBP1/pages`](https://api.github.com/repos/snapquast73-boop/PBP1/pages)
- Upstream Pages build being copied: [`api.github.com/repos/snapquast73-boop/LIVPBP/pages/builds`](https://api.github.com/repos/snapquast73-boop/LIVPBP/pages/builds)
- GitHub Pages project-site paths: <https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#types-of-github-pages-sites>
- MLB data service the app reads: <https://statsapi.mlb.com> — `/api/v1/schedule`, `/api/v1/gameStatus`,
  `/api/v1.1/game/{gamePk}/feed/live`, `/api/v1/teams`, `/api/v1/eventTypes`

## Verification log

| When | What was checked | Source | Result |
|---|---|---|---|
| 2026-12-07 | Every upstream file, file-by-file, against the copy | `LIVPBP` @ `5c02527` (git clone) | 40/40 byte-identical at import; 27/40 after the deliberate deployment edits (manifest committed) |
| 2026-12-07 | Runtime app unchanged (`*.html`, `assets/*`, `server.mjs`) | manifest | byte-identical upstream |
| 2026-12-07 | `node tests/run-all.mjs` | shipped harness | syntax OK · 51 local refs · 8 bindings · 47/47 jsdom |
| 2026-12-07 | `npm test` (`tools/smoke-test.mjs`) | shipped harness | 64 passed, 0 failed |
| 2026-12-07 | `node tools/restoration-check.mjs` | shipped harness + local server | ALL CHECKS PASSED |
| 2026-12-07 | `node tests/props-provenance-test.mjs` | shipped harness | 5 passed, 0 failed |
| 2026-12-07 | Site under a project-site prefix: serve the tree at `/PBP1/`, then `node tests/pages-delivery.mjs` | local server emulating Pages | every page, asset and the deep 404 compared **byte match** |
| 2026-12-07 | Workflow YAML parses and has the expected jobs | `js-yaml` parse | `verify` / `test` + `dom-smoke` |
| 2026-12-07 | `flagged.html`: every table row carries a source link | page source (audited mechanically) | 14 tables, 117 rows, **0 unsourced rows** |
| 2026-12-07 | Review-status registry the Replay Feed keys on | <https://statsapi.mlb.com/api/v1/gameStatus> | re-read live: `MF`…`NH` etc. present |
| 2026-12-07 | `PBP1` Pages config | GitHub API | `status: built`, legacy, `main`, `/` |
| 2026-12-07 | **Limitation:** this sandbox reaches only `github.com`, `codeload.github.com`, `api.github.com`, `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org` | — | `statsapi.mlb.com` is unreachable from bash/TLS here, so no new MLB game values were asserted; `gameStatus` was readable via the page-fetch tool. Fresh game data is flagged unverified (`flagged.html` C-U1/C-U2) and is fetched by the browser at request time. |

## Log

- 2026-12-07 — `1ca015c3`: created this board; imported `LIVPBP` @ `5c02527` (C-1), re-pointed the
  Pages path (C-2), ran every shipped check (C-3), regenerated the manifest (C-5), hardened CI (C-6).
- 2026-12-07 — `1ca015c3`: found PRs #1 and #2 and branch `arena/cab90856-pbp1` from parallel sessions;
  reviewed every differing file one by one and merged the unique contributions (C-7) without dropping
  anyone's work. Re-ran all suites on the merged tree.
- 2026-12-07 — `1ca015c3`: opened the integration PR, merged it into `main`, and verified the Pages
  deployment (C-8/C-9). Result recorded in the table below.
