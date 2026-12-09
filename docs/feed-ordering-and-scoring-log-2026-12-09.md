# Feed ordering, official event times, alert sound, and the separate official scoring log

**Session:** `152e4009` · **Branch:** `arena/152e4009-pbp1` · **Date:** 2026-12-09
**Scope:** the all-games replay feed (`reviews.html`), the new official scoring log (`scoring-log.html`), and
the small server store behind it.

Every value quoted below was read from the official MLB StatsAPI on 2026-12-09 and the link after it is the
request that shows it. Nothing here is inferred; where the API publishes nothing, that is stated.

---

## 1. The bug: why rows moved up and down the feed

The feed sorted rows by `lastSeen` — the local clock of the last poll that mentioned the row.

* `lastSeen` is rewritten on **every** poll that still sees the row, so a still-active row (an open review,
  a live play) climbed back to the top on its own.
* Two events from different games that resolved within one poll window swapped places depending on which
  HTTP response arrived first, because both got the same poll timestamp.
* The render signature included `lastSeen`, so the whole list was rebuilt on every poll even when no
  displayed value had changed.

**Fix.** Rows are now ordered by the **official time of the event**, newest first, with the entry id as a
fixed tie-break:

1. `playEvents[i].startTime` for a review attached to one pitch (ABS pitch challenges and the like) — the
   instant the reviewed pitch happened;
2. otherwise `about.endTime` — the instant the reviewed play ended, which is the moment a challenge can be
   lodged;
3. `about.startTime` if a play has no end time yet;
4. a row whose payload carries no timestamp at all sorts **below** every timed row, and its time cell says
   *not published*. It is never given a made-up clock.

`lastSeen` is no longer part of the render signature. Order therefore does not depend on poll order, on
network timing, or on how long a review has been open.

**Official fields** — [`game/824474/playByPlay`](https://statsapi.mlb.com/api/v1/game/824474/playByPlay?fields=allPlays,about,atBatIndex,startTime,endTime,isComplete,hasReview,reviewDetails,reviewType,isOverturned,inProgress,challengeTeamId,result,eventType,description):
`atBatIndex 65` (the challenge play) `startTime “2026-08-20T19:03:22.477Z”`, `endTime “2026-08-20T19:03:34.950Z”`.
**Per-pitch timestamps** — [`game/824960/playByPlay`](https://statsapi.mlb.com/api/v1/game/824960/playByPlay?fields=allPlays,about,atBatIndex,startTime,endTime,playEvents,index,isPitch,startTime,endTime,reviewDetails,reviewType,inProgress,isOverturned,challengeTeamId,result,eventType):
`atBatIndex 1`, pitch `index 0` = `“2026-08-29T01:42:09.620Z” → “2026-08-29T01:42:13.360Z”`.

---

## 2. Technical bloat removed from the tracker

Two internal strings were being rendered into the feed and have been removed:

| Removed | Why |
|---|---|
| the raw `reviewType · inProgress · isOverturned · challengeTeamId` blob (“Official payload: reviewType MC · inProgress false · isOverturned false · challengeTeamId 140”) | internal bookkeeping, not an official label; the row now prints the registry’s own wording instead |
| “Before-review score was not observed for 823088:66:p:MC (page opened after the ruling).” | not an irregularity at all — it only meant the page opened after the ruling, and it leaked a raw entry id. The “Before review” cell already reads “— (not observed before ruling)”. |

**Replacement — official wording.** `GET /api/v1/gameStatus` is the API’s own registry of status codes:

* `MC` → `detailedState` **“Manager challenge: Force play”**
* `MI` → **“Manager challenge: Hit by pitch”**
* `MJ` → **“Player challenge: Pitch Result”**
* `NJ` → **“Umpire Challenge: Pitch Result”**
* `IH` → **“Instant Replay”**

Source: <https://statsapi.mlb.com/api/v1/gameStatus>. An unknown code yields an empty string — the app never
invents a label.

---

## 3. Latency

What changed:

1. **One poll loop per live game** instead of one batched sweep. Each game ingests the moment *its* response
   lands, so a slow game can no longer hold up every other game's rows (that batching was the second half of
   the ordering problem).
2. **Incremental polling.** After the first full feed, each game polls
   `/api/v1.1/game/{gamePk}/feed/live/diffPatch?startTimecode={metaData.timeStamp}` and carries the response's
   own `metaData.timeStamp` forward. Verified shape
   ([source](https://statsapi.mlb.com/api/v1.1/game/824474/feed/live/diffPatch?startTimecode=20260820_193000)):
   `metaData: {"wait":10,"timeStamp":"20260820_194256","gameEvents":["field_out","game_finished"], …}`. The
   full feed carries the same block
   ([source](https://statsapi.mlb.com/api/v1.1/game/824474/feed/live?fields=metaData,wait,timeStamp,gameData,status,detailedState,statusCode)).
3. **MLB's own `wait` hint** is used as the floor for the next poll, so the client never polls faster than the
   API suggests.
4. **Review cadence.** The lean slate sweep (500 ms) reads the official `statusCode`; while a game's status is
   one of the review codes (`M*`, `N*`, `IH`) that game alone is polled at 250 ms, and the status flip triggers
   an immediate poll instead of waiting for the next tick.
5. **Defensive fallback.** A diff that cannot be parsed, carries no timecode, or reports nothing usable sets
   the game back to a full read. Nothing is lost if the endpoint behaves differently than assumed.

**Unverified:** whether `diffPatch` returns only changed plays could not be established here (the response is
too large to compare in this sandbox). The client is written so that either answer is correct — every diff is
merged into the plays already observed, keyed by `atBatIndex`. No latency figure is claimed, because this
sandbox cannot complete a TLS request to `statsapi.mlb.com` from a script.

---

## 4. Alert sound

A ~3 second **raindrop chime**, synthesised with the Web Audio API at play time (no audio file, nothing to
download):

* every tone is a pure sine that falls in pitch as it decays (`freq → freq × 0.66`), the acoustic shape of a
  drop;
* amplitudes peak around 0.03–0.10 of full scale with 0.55–0.75 s tails, so drops overlap into a wash instead
  of separate beeps;
* the notes are an A-minor pentatonic cluster (A4, C5, D5, E5, G5, A5) — no dissonant interval however the
  drops overlap;
* a low-pass filter plus two short feedback delays give the drops room, and a gentle compressor keeps the peak
  constant and unclipped;
* the last drop starts at 2.38 s and decays out at about 3 s.

Controls on the Replay Feed:

* **🔇/🔊 Sound** — arms or silences the alert; the preference is remembered.
* **🔔 Test Sound** — plays exactly the sound an event plays, whether or not the toggle is on, and says so in
  the status line. This is the "toggle on/off so I can test that the alert system is working" path.
* Every tracked event plays it: new challenges, umpire/replay reviews, boundary calls, official-scorer pending
  rulings, official scoring changes, and the moment an active review could take a credited run off the board.
  Routine ABS pitch challenges stay silent, as the original build's own button title specified.
* A 2.5 s cooldown stops a burst of events from stacking into noise.

---

## 5. Official live state captured with every event

Each feed row now carries the official state captured with the event, read straight from the payload:

| Field | Payload path |
|---|---|
| Score | `result.awayScore` / `result.homeScore` |
| Outs | `count.outs` |
| Count | `count.balls` / `count.strikes` (the reviewed pitch's count for a pitch-level review) |
| Batter | `matchup.batter.fullName` |
| Pitcher | `matchup.pitcher.fullName` |
| Inning | `about.inning` / `about.halfInning` |

Source: <https://statsapi.mlb.com/api/v1/game/824474/playByPlay?fields=allPlays,about,atBatIndex,inning,halfInning,result,eventType,awayScore,homeScore,isOut,count,balls,strikes,outs,matchup,batter,pitcher>

A field the payload does not publish renders **“not published”**; nothing is zero-filled or borrowed from a
different play.

---

## 6. The separate official scoring log (`scoring-log.html`)

Deliberately a separate page, a separate script (`assets/js/scoring-log.js`), a separate poll loop, a separate
storage namespace and — when the optional server is running — a separate store directory. Nothing in it can
slow or break an alert: its failures set its own status line only.

**What it records**

* **📝 Official Scorer Ruling Pending** — an at-bat that is **not scored yet**. Event type
  `os_ruling_pending_primary` / `os_ruling_pending_prior`, the API's own codes, description
  “Official Scorer Ruling Pending”
  ([`GET /api/v1/eventTypes`](https://statsapi.mlb.com/api/v1/eventTypes)).
* **✏️ Official Scoring Change** — a completed play whose official classification changed between two
  observations (hit → error, error → hit, out → hit, single → double, …). The StatsAPI publishes no marker for
  these, so each completed play's `result.eventType` / `result.isOut` / `count.outs` is diffed between polls
  and **both** the wording seen before and the wording in force after are kept.

**What each record stores** (verbatim from the payload): official wording before · official wording after ·
score before · score after · outs · batter · pitcher · inning · the official time the play happened (with the
field it came from) · the moment this browser first observed it.

**Times.** The play's official time (`about.endTime`, or `playEvents[i].startTime` where a pitch is the
subject) is shown first, labelled. The API publishes **no** timestamp for a scoring change itself, so the
observation time appears in its own labelled column and is never presented as the time of the change. This is
flagged for review as **U17-2** on `flagged.html`.

**Persistence.** Records are append-only — an existing id is filled in, never rewritten or removed.

* Browser layer: `localStorage` key `mlbp.scoringlog.<date>`, newest 14 dates kept; restored before the first
  scan runs, so a refresh keeps the log.
* Shared layer (optional): `POST /api/scoring-log`, `GET /api/scoring-log?date=`, SSE tail at
  `/api/scoring-log/stream`, all in `server.mjs`, writing to `data/scoring-log/scoring-log-<date>.json`. On
  GitHub Pages there is no server and the browser layer is the whole story — the page says which layer is live.

**Suggestions implemented** (from the request to suggest and implement): keep the log in a store of its own so
a heavy log can never block an alert; cap it (2,000 records per date, 14 dates) so it cannot grow without
limit; key records by `gamePk:atBatIndex:kind` so repeated polls are idempotent; keep the first observation of
every field so a later poll cannot rewrite history; and label every time and every score with the field it
came from.

---

## 7. Verification log (2026-12-09)

| Check | Result |
|---|---|
| `npm test` (`tools/smoke-test.mjs`) | **80 passed, 0 failed** — 16 new checks in §14 |
| `node tests/run-all.mjs` | syntax OK · link-check 60 refs OK · contract-check 12 bindings OK · jsdom 47/47 |
| `node tools/restoration-check.mjs` | **ALL CHECKS PASSED**, including the `/api/scoring-log` round-trip, append-only merge, and isolation from the alert-feed store |
| `node tests/props-provenance-test.mjs` | 5 passed, 0 failed |
| `flagged.html` §17 source audit | 17 rows, 0 without a source link |

New regression coverage (`tools/smoke-test.mjs` §14):

1. an event is timed by `playEvents[].startTime`, never by the clock;
2. a play-level review is timed by `about.endTime` and labelled;
3. a payload with no timestamps reports `null`, not an invented time;
4. `MC` → “Manager challenge: Force play”, and an unknown code yields `''`;
5. the official state carries score/outs/count/batter/pitcher/inning, and a play-level review claims no count;
6. a pending ruling keeps its own official time and the observed before/after score;
7. feed order is by official event time and immune to `lastSeen` churn, with deterministic ties;
8. an unobserved before-score is no longer logged as an irregularity;
9. the row prints neither the raw payload blob nor a fetch-time clock;
10. the chime is a ~3 s sine-drop raindrop, compressed;
11. Test Sound reports honestly, the toggle silences it, ABS never chimes, the cooldown holds;
12. the scoring-log merge is append-only and fills blanks without rewriting;
13. `scoring-log.html` boots and renders;
14. records are captured and persisted to `localStorage`;
15. a stored record restores after a refresh.

**Known limits, restated:** no latency measurement (U17-4), no judgement of the sound (U17-5), browser-only
persistence on GitHub Pages (U17-6), `diffPatch` partial-response premise unverified but handled (U17-1), no
official timestamp exists for a scoring change itself (U17-2).
