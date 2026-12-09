/* ============================================================================
 * reviews-feed.js — the all-games Replay Feed (reviews.html)
 *
 * Scans every game on the slate for review events and renders them as a live,
 * chat-style feed:
 *   - manager challenges (M*), umpire/crew-chief reviews (N*), instant replay
 *     (IH), boundary calls (umpire-side home run / fair-foul / stadium-boundary
 *     reviews; charged manager challenges of those plays stay challenges)
 *   - ABS pitch challenges (MJ/NJ) with count before/after
 *   - official-scorer pending rulings (os_ruling_pending_*)
 *   - official scoring changes, detected by diffing each completed play's
 *     classification between polls
 *
 * Every tracked entry is persisted through feed-log.js (localStorage + the
 * optional server store) and restored on the next visit.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;
  var UI = global.UI;
  var Reviews = global.Reviews;
  var FeedLog = global.FeedLog;

  /* Per-game live poll cadence.  Each live game owns its own poll loop, so a
   * slow game can never hold up a fast one (the old single batched sweep made
   * every game wait for the slowest response, which is what let rows arrive out
   * of order).  Games the official status sweep has just flagged as being in a
   * review are polled at LIVE_REVIEW_MS instead, which is the tightest interval
   * that still leaves room for the plate-appearance poll of every live game on
   * a full 15-game slate inside the StatsAPI's published limits. */
  var SCAN_MS = 500;
  var LIVE_REVIEW_MS = 250;
  var STATUS_SWEEP_MS = 500;
  var FETCH_CONCURRENCY = 6;
  /* MLB's own suggested re-poll delay (`metaData.wait`, seconds) is honoured
   * when it is known for a game; this is the floor used before the first
   * incremental response arrives. */
  var MIN_INCREMENTAL_MS = 1000;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  var SOUND_COOLDOWN_MS = 2500;

  var PLAYBYPLAY_FIELDS = 'allPlays,about,atBatIndex,hasReview,isComplete,inning,halfInning,isTopInning,isScoringPlay,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,matchup,batter,id,fullName,pitcher,' +
    'playEvents,details,call,reviewDetails,isOverturned,inProgress,reviewType,challengeTeamId,runners,' +
    'isScoringEvent,playIndex,movement,index,isPitch,pitchNumber,type,startTime,endTime,hasOutcome';

  var COUNTERS_FIELDS = 'gameData,review,absChallenges,hasChallenges,away,home,used,remaining,usedSuccessful,usedFailed';

  var FILTERS = [
    { id: 'all', label: 'All' },
    { id: 'abs', label: 'ABS' },
    { id: 'challenges', label: 'Challenges' },
    { id: 'reviews', label: 'Reviews' },
    { id: 'boundary', label: 'Boundary Calls' },
    { id: 'under', label: 'Under Review' },
    { id: 'risk', label: '⚠️ Runs at Risk' },
    { id: 'scoring', label: '✏️ Scoring Changes' },
  ];

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    filter: 'all',
    games: [],
    log: null,
    entries: [],
    snapshots: Object.create(null),
    /* gamePk -> plays observed so far (incremental responses carry only what
     * changed, so the running play list is kept here). */
    seenPlays: Object.create(null),
    irregularities: Object.create(null),
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
    /* Per-game poll bookkeeping: gamePk -> { timer, busy, timecode, waitMs }. */
    gameLoops: Object.create(null),
    tileSeq: 0,
    scanning: false,
    scanError: null,
    soundOn: false,
    notifyOn: false,
    lastChimeAt: 0,
    lastScanAt: 0,
    timers: { scan: null, sweep: null, countdown: null },
    nextScanAt: 0,
    lastRenderSignature: '',
    counterCache: Object.create(null),
    absFetchedRevCount: Object.create(null),
    lastGameDate: undefined,
    lookingForRecent: false,
  };

  function $(id) { return document.getElementById(id); }

  function statusLine(text, isError) {
    var el = $('status-line');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }

  function urlDate() {
    try {
      var params = new URLSearchParams(global.location.search || '');
      var d = params.get('date');
      return MLB.isValidISODate(d) ? d : null;
    } catch (e) { return null; }
  }

  /* Keep the address bar in step with the selected date (shareable links).
   * Guarded: history.replaceState is not writable in every embedding context. */
  function syncUrl() {
    try {
      var url = new URL(global.location.href);
      if (url.searchParams.get('date') === state.date) return;
      url.searchParams.set('date', state.date);
      global.history.replaceState(null, '', url.toString());
    } catch (e) { /* ignore */ }
  }

  function syncNav() {
    var picker = $('date-picker');
    if (picker && picker.value !== state.date) picker.value = state.date;
    var label = $('date-label');
    if (label) label.textContent = MLB.formatDateLabel(state.date);
    var backLink = document.querySelector('a.btn[href^="index.html"]');
    if (backLink) backLink.setAttribute('href', 'index.html?date=' + encodeURIComponent(state.date));
    syncUrl();
  }

  function parseDate() {
    /* A ?date=YYYY-MM-DD deep link (reviews.html?date=2026-10-28) wins over the
     * picker, so a shared or bookmarked URL always opens the date it names. */
    var fromUrl = urlDate();
    if (fromUrl) return fromUrl;
    var input = $('date-picker');
    var value = input && input.value;
    return MLB.isValidISODate(value) ? value : MLB.todayISO();
  }

  /* ------------------------------------------------------------ log helpers */

  function upsertEntry(entry) {
    if (!entry || !entry.id) return false;
    var index = -1;
    for (var i = 0; i < state.entries.length; i += 1) {
      if (state.entries[i].id === entry.id) { index = i; break; }
    }
    var now = Date.now();
    if (index === -1) {
      entry.firstSeen = entry.firstSeen || now;
      entry.lastSeen = now;
      state.entries.push(entry);
      return true;
    }
    var prev = state.entries[index];
    var merged = Object.assign({}, prev, entry);
    merged.firstSeen = prev.firstSeen || now;
    merged.lastSeen = now;
    if (prev.scoreTracker && entry.scoreTracker) {
      merged.scoreTracker = Object.assign({}, prev.scoreTracker, entry.scoreTracker);
      /* Never overwrite an observed "before" score with a later guess. */
      if (prev.scoreTracker.before && !entry.scoreTracker.before) {
        merged.scoreTracker.before = prev.scoreTracker.before;
      }
    }
    state.entries[index] = merged;
    return false;
  }

  function noteIrregularity(gamePk, text) {
    if (!gamePk || !text) return;
    var list = state.irregularities[gamePk] || [];
    if (list.indexOf(text) === -1) {
      list.push(text);
      state.irregularities[gamePk] = list.slice(-30);
    }
  }

  function persist(expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (!state.log) state.log = FeedLog.emptyPayload(state.date);
    state.log.entries = state.entries.slice();
    state.log.snapshots = state.snapshots;
    state.log.irregularities = state.irregularities;
    state.log.savedAt = Date.now();
    FeedLog.save(state.date, state.log);
  }

  function adoptLog(log) {
    if (!log) return;
    if (log.date && MLB.isValidISODate(log.date) && log.date !== state.date) return;
    state.log = log;
    state.entries = Array.isArray(log.entries)
      ? log.entries.filter(function (e) {
          return !e || !e.officialDate || e.officialDate === state.date;
        })
      : [];
    state.snapshots = log.snapshots || Object.create(null);
    state.irregularities = log.irregularities || Object.create(null);
    /* Restored rows were not observed live: pre-mark runs-at-risk rows so the
     * warning state stays visible but the chime does not fire on restore. */
    state.entries.forEach(function (e) {
      if (e && e.review && e.review.runsAtRiskCount > 0) e.warned = true;
    });
  }

  /* ------------------------------------------------------------- scan cycle */

  function flattenGames(payload) {
    var out = [];
    ((payload && payload.dates) || []).forEach(function (d) {
      (d.games || []).forEach(function (g) { out.push(g); });
    });
    return out;
  }

  function teamsOf(game) {
    return {
      away: {
        id: game.teams && game.teams.away && game.teams.away.team ? game.teams.away.team.id : null,
        name: game.teams && game.teams.away && game.teams.away.team ? game.teams.away.team.name : '',
      },
      home: {
        id: game.teams && game.teams.home && game.teams.home.team ? game.teams.home.team.id : null,
        name: game.teams && game.teams.home && game.teams.home.team ? game.teams.home.team.name : '',
      },
    };
  }

  function finalGraceDelay(finalFirstSeen, elapsed) {
    if (elapsed < 2 * 60 * 1000) return 1000;
    if (elapsed < 5 * 60 * 1000) return 2500;
    return 15000;
  }

  function shouldFetch(game, now) {
    var status = (game.status && game.status.abstractGameState) || '';
    var pk = game.gamePk;
    if (status === 'Live') {
      state.nextDue[pk] = now + SCAN_MS;
      return true;
    }
    if (status === 'Final') {
      if (!state.finalSeen[pk]) state.finalSeen[pk] = now;
      var elapsed = now - state.finalSeen[pk];
      if (elapsed > FINAL_GRACE_MS) return false;
      var due = state.nextDue[pk] || 0;
      if (now < due) return false;
      state.nextDue[pk] = now + finalGraceDelay(state.finalSeen[pk], elapsed);
      return true;
    }
    return false;
  }

  function fetchGame(game) {
    var prevCount = state.absFetchedRevCount[game.gamePk];
    var status = (game.status && game.status.abstractGameState) || '';
    var pbpPromise = MLB.playByPlay(game.gamePk, { fields: PLAYBYPLAY_FIELDS, retries: 0 });
    var countersPromise = (prevCount === undefined || status === 'Live')
      ? MLB.gameFeed(game.gamePk, { fields: COUNTERS_FIELDS, retries: 0 }).catch(function () { return null; })
      : Promise.resolve(null);
    return Promise.all([pbpPromise, countersPromise])
      .then(function (parts) {
        return { game: game, payload: parts[0], countersPayload: parts[1] };
      })
      .catch(function (err) {
        return { game: game, payload: null, countersPayload: null, error: err };
      });
  }

  function runLimited(items, limit, worker) {
    var index = 0;
    var active = 0;
    return new Promise(function (resolve) {
      if (!items.length) { resolve(); return; }
      function next() {
        if (index >= items.length && active === 0) { resolve(); return; }
        while (active < limit && index < items.length) {
          var item = items[index];
          index += 1;
          active += 1;
          worker(item).then(function () {
            active -= 1;
            next();
          });
        }
      }
      next();
    });
  }

  /* Merge a play list from an incremental response over what we already hold,
   * keyed by the official `about.atBatIndex`.  The diff endpoint returns only
   * the plays that changed; nothing already observed may be dropped. */
  function mergePlays(previous, incoming) {
    var byIndex = Object.create(null);
    var order = [];
    function take(play) {
      if (!play || !play.about) return;
      var idx = String(play.about.atBatIndex);
      if (!(idx in byIndex)) order.push(idx);
      var prior = byIndex[idx];
      byIndex[idx] = prior ? Object.assign({}, prior, play) : play;
    }
    (previous || []).forEach(take);
    (incoming || []).forEach(take);
    order.sort(function (a, b) { return Number(a) - Number(b); });
    return order.map(function (idx) { return byIndex[idx]; });
  }

  /* Per-game view of every play seen so far, and of the last official state
   * captured for it.  Incremental responses only carry changed plays, so both
   * live here rather than being re-derived from the latest response. */
  function mergedPlaysFor(gamePk, incoming, incremental) {
    var prior = state.seenPlays[gamePk];
    if (!incremental || !prior) {
      state.seenPlays[gamePk] = (incoming || []).slice();
      return state.seenPlays[gamePk];
    }
    state.seenPlays[gamePk] = mergePlays(prior, incoming);
    return state.seenPlays[gamePk];
  }

  function ingestGame(result, expectedSeq, expectedDate, options) {
    options = options || {};
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (!result || !result.payload) {
      if (result && result.error && !(result.error && result.error.quiet)) {
        state.scanError = result.error;
      }
      return;
    }
    var game = result.game;
    var incomingPlays = Reviews.playsOf(result.payload);
    var plays = mergedPlaysFor(game.gamePk, incomingPlays, !!options.incremental);
    var teams = teamsOf(game);
    var meta = { gamePk: game.gamePk, teams: teams, feed: result.payload };

    /* ---- reviews */
    var reviews = Reviews.extractReviews(plays, meta);
    reviews.forEach(function (review) {
      var existing = state.entries.find(function (e) { return e.id === review.id; });
      var before = existing && existing.scoreTracker && existing.scoreTracker.before ? existing.scoreTracker.before : null;

      var scoreTracker = {
        before: before,
        possible: null,
        actual: null,
      };

      if (review.inProgress) {
        /* Call-on-field score while the review is still open = the score the
         * review is deciding on.  Taken from the official linescore/result. */
        scoreTracker.before = review.score || before;
      } else {
        scoreTracker.actual = review.scoreAfter || null;
        /* A resolved review whose pre-ruling score was never on screen is NOT
         * an irregularity and must not be reported as one: the page simply
         * opened after the ruling.  The tracker row already says
         * "— (not observed before ruling)" in its own cell, so nothing is
         * claimed and nothing is invented.  (Removed 2026-12-09: this note used
         * to be written into the irregularity list, which surfaced an internal
         * bookkeeping message — including the raw entry id — inside the feed.) */
      }
      if (scoreTracker.before && review.runsAtRiskCount > 0) {
        scoreTracker.possible = {
          away: scoreTracker.before.away,
          home: scoreTracker.before.home,
        };
        scoreTracker.possible[review.battingSide] = Math.max(0, scoreTracker.possible[review.battingSide] - review.runsAtRiskCount);
      }

      var entry = {
        id: review.id,
        kind: 'review',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        review: review,
        scoreTracker: scoreTracker,
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
        /* Official time OF THE EVENT (never the fetch time); null when the
         * payload publishes none. */
        eventTimeIso: review.eventTime ? review.eventTime.iso : null,
        eventTimeBasis: review.eventTime ? review.eventTime.basis : '',
        eventTimeField: review.eventTime ? review.eventTime.field : '',
        state: review.state || null,
        wording: review.wording || null,
      };

      var isNew = upsertEntry(entry);
      /* Always operate on the stored entry: upsertEntry merges into the
       * existing object, so flags like `warned` live there. */
      entry = state.entries.find(function (e) { return e.id === entry.id; }) || entry;

      /* Uploaded reviews.html button title (aef1a74c L39): "a gentle raindrop
       * chime for new challenges/reviews/boundary calls, official-scorer
       * pending rulings and official scoring changes (not ABS), and the same
       * chime whenever an active review could remove a run already on the
       * scoreboard". */
      if (isNew && !review.isABS) chime('review');
      if (review.runsAtRiskCount > 0 && !entry.warned) {
        /* "whenever an active review could remove a run" — chime the moment
         * the condition first becomes visible (including mid-review), then
         * mark the entry so it never re-chimes. Restored rows are pre-marked
         * in adoptLog (not observed live). */
        entry.warned = true;
        chime('risk');
        notifyRunAtRisk(review, teams);
      }
    });

    /* ---- official-scorer pending rulings */
    var pending = Reviews.pendingRulings(plays, meta);
    pending.forEach(function (row) {
      var isNewPending = upsertEntry({
        id: row.id,
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        pending: row,
        eventTimeIso: row.eventTime ? row.eventTime.iso : null,
        eventTimeBasis: row.eventTime ? row.eventTime.basis : '',
        eventTimeField: row.eventTime ? row.eventTime.field : '',
        state: row.state || null,
        review: {
          typeLabel: 'Official Scorer Ruling Pending',
          reason: row.eventType === 'os_ruling_pending_primary' ? 'Primary event ruling pending' : 'Prior event ruling pending',
          inningLabel: row.inningLabel,
          description: row.description,
          batter: { name: row.batter },
          pitcher: { name: row.pitcher },
          outcome: 'Pending',
          isABS: false,
          isBoundary: false,
          runsAtRiskCount: 0,
          family: 'pending',
        },
      });
      if (isNewPending) chime('pending');
    });

    /* ---- official scoring changes
     *
     * An incremental response only mentions plays that changed, so its
     * snapshot is merged into the running one; the diff is then taken against
     * the merged map.  Comparing a partial response against a full snapshot
     * would report every play it did not mention as "vanished". */
    var fresh = Reviews.snapshotPlays(incomingPlays);
    var previous = state.snapshots[game.gamePk];
    var snapshot;
    if (options.incremental && previous) {
      snapshot = Object.assign({}, previous, fresh);
    } else {
      snapshot = fresh;
    }
    var diff = Reviews.diffSnapshots(previous, snapshot);
    state.snapshots[game.gamePk] = snapshot;

    diff.changes.forEach(function (change) {
      var isNewChange = upsertEntry({
        id: game.gamePk + ':' + change.atBatIndex + ':scoring-change',
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        change: change,
        /* The play's own official times; the change itself has no timestamp in
         * the payload, so `firstObservedAt` records the poll that first saw it
         * and is labelled as such wherever it is shown. */
        eventTimeIso: change.playEndTime || null,
        eventTimeBasis: change.playEndTime ? 'play end' : '',
        eventTimeField: change.playEndTime ? 'about.endTime' : '',
        changeObservedAt: change.firstObservedAt || null,
        review: {
          typeLabel: 'Official Scoring Change',
          reason: '',
          inningLabel: change.inningLabel,
          description: 'Initial call: ' + (change.from.description || '') + ' → Final: ' + (change.to.description || ''),
          batter: { name: change.batter },
          pitcher: { name: '' },
          outcome: 'Reclassified',
          isABS: false,
          isBoundary: false,
          runsAtRiskCount: 0,
          family: 'scoring',
        },
      });
      if (isNewChange) chime('scoring');
      if (state.log) {
        state.log.grace = state.log.grace || {};
        state.log.grace[game.gamePk] = Date.now();
      }
    });

    diff.edits.forEach(function (edit) {
      noteIrregularity(game.gamePk, 'Play ' + edit.atBatIndex + ' edited without reclassification (' +
        edit.inningLabel + ') — flagged, not corrected.');
    });
    if (!options.incremental) {
      diff.vanished.forEach(function (gone) {
        noteIrregularity(game.gamePk, 'Play ' + gone.atBatIndex + ' (' + gone.inningLabel +
          ') disappeared from the payload after being observed — flagged, not corrected.');
      });
    }

    /* ---- counter regressions & official MGR / ABS counters */
    state.counterCache = state.counterCache || Object.create(null);
    var prevCached = state.counterCache[game.gamePk] || null;
    var gdCounters = (result.countersPayload && result.countersPayload.gameData) || null;
    var rawMgr = (gdCounters && gdCounters.review) || result.payload.review || (game.review || null);
    var rawAbs = (gdCounters && gdCounters.absChallenges) || result.payload.absChallenges || null;
    var reviewCounters = Reviews.managerCounters(rawMgr) || (prevCached && prevCached.manager) || null;
    var absCounters = Reviews.absCounters(rawAbs) || (prevCached && prevCached.abs) || null;
    state.absFetchedRevCount[game.gamePk] = reviews.length;

    var regression = Reviews.counterRegression(prevCached, {
      manager: reviewCounters, abs: absCounters,
    });
    if (regression) {
      regression.forEach(function (note) {
        noteIrregularity(game.gamePk, 'Official counter ' + note + ' — flagged, not corrected.');
      });
    }
    state.counterCache[game.gamePk] = {
      manager: reviewCounters,
      abs: absCounters,
      awayAbbr: UI.abbr(teams.away),
      homeAbbr: UI.abbr(teams.home),
    };
  }

  /* ------------------------------------------------------- per-game pollers
   *
   * ONE POLL LOOP PER LIVE GAME, not one batched sweep.
   *
   * The old design fetched every live game inside a single `Promise.all` and
   * only ingested them when the slowest response came back, so the order rows
   * appeared in the feed was decided by network timing rather than by when the
   * events happened.  Now each game keeps its own timer and ingests the moment
   * ITS response arrives, and the feed is ordered by the official event time
   * (see `entrySortKey`), so an out-of-order arrival cannot reorder the list.
   *
   * Latency: after the first full feed each game polls the incremental
   * endpoint (`/feed/live/diffPatch?startTimecode=...`) and carries MLB's own
   * `metaData.timeStamp` forward, honouring its `metaData.wait` hint.  A game
   * whose official status is in review is polled at LIVE_REVIEW_MS.
   */

  function pollIntervalFor(gamePk) {
    var reviewKey = state.statusByPk[gamePk];
    if (reviewKey) return LIVE_REVIEW_MS;
    var loop = state.gameLoops[gamePk];
    if (loop && loop.waitMs && loop.waitMs > SCAN_MS) return Math.min(loop.waitMs, 5000);
    return SCAN_MS;
  }

  function loopFor(gamePk) {
    var loop = state.gameLoops[gamePk];
    if (!loop) {
      loop = { timer: null, busy: false, timecode: null, waitMs: 0, fullNeeded: true, started: 0 };
      state.gameLoops[gamePk] = loop;
    }
    return loop;
  }

  function stopLoop(gamePk) {
    var loop = state.gameLoops[gamePk];
    if (!loop) return;
    clearTimeout(loop.timer);
    delete state.gameLoops[gamePk];
  }

  function stopAllLoops() {
    Object.keys(state.gameLoops).forEach(stopLoop);
  }

  function scheduleLoop(gamePk, delay) {
    var loop = loopFor(gamePk);
    clearTimeout(loop.timer);
    loop.timer = setTimeout(function () { pollGame(gamePk); }, delay);
  }

  /* Bring this game's state up to date.  Incremental when a timecode is
   * known; a full play-by-play read otherwise (first poll, or when the stream
   * reports a gap the diff cannot express). */
  function pollGame(gamePk) {
    var loop = state.gameLoops[gamePk];
    if (!loop) return;
    if (loop.busy) { scheduleLoop(gamePk, 100); return; }
    if (document.hidden) { scheduleLoop(gamePk, 1000); return; }
    var game = state.games.filter(function (g) { return g.gamePk === gamePk; })[0];
    if (!game) { stopLoop(gamePk); return; }
    if (!shouldFetch(game, Date.now())) { stopLoop(gamePk); return; }

    var seq = state.dateSeq;
    var date = state.date;
    loop.busy = true;

    var work;
    if (loop.timecode && !loop.fullNeeded) {
      work = MLB.liveDiff(gamePk, loop.timecode, { retries: 0 })
        .then(function (diff) {
          if (seq !== state.dateSeq || date !== state.date) return null;
          var stamp = MLB.toTimecode(diff && diff.metaData);
          if (stamp) loop.timecode = stamp;
          if (diff && diff.metaData && typeof diff.metaData.wait === 'number') {
            loop.waitMs = Math.max(0, diff.metaData.wait * 1000);
          }
          var status = (diff && diff.gameData && diff.gameData.status) || null;
          var plays = Reviews.playsOf(diff);
          if (status) {
            var review = Reviews.statusReview(status);
            var prevKey = state.statusByPk[gamePk] || '';
            var nextKey = review ? review.code + '|' + review.reason : '';
            if (nextKey !== prevKey) state.statusByPk[gamePk] = nextKey;
          }
          /* A diff that carries no plays at all is not an error: nothing has
           * changed since that timecode, so there is nothing to ingest. */
          if (!plays.length) return { game: game, changed: false };
          return { game: game, changed: true, diffMode: true, payload: diff };
        })
        .catch(function (err) {
          /* Gap / unknown timecode / endpoint hiccup: fall back to a full read
           * on the next tick rather than silently stalling. */
          loop.fullNeeded = true;
          loop.timecode = null;
          throw err;
        });
    } else {
      work = fetchGame(game).then(function (result) {
        if (result && result.payload) {
          var stamp = MLB.toTimecode(result.payload.metaData);
          loop.timecode = stamp;
          loop.fullNeeded = !stamp;
          if (result.payload.metaData && typeof result.payload.metaData.wait === 'number') {
            loop.waitMs = Math.max(0, result.payload.metaData.wait * 1000);
          }
        }
        return result;
      });
    }

    return work.then(function (result) {
      if (seq !== state.dateSeq || date !== state.date) return;
      if (result && result.payload) {
        ingestGame(result, seq, date, { incremental: !!result.diffMode });
        persist(seq, date);
        renderIfChanged();
      }
      state.scanError = null;
      state.lastScanAt = Date.now();
      updateChrome();
    }).catch(function (err) {
      if (seq !== state.dateSeq || date !== state.date) return;
      if (!(err && err.quiet)) state.scanError = err;
      state.lastScanAt = Date.now();
      updateChrome();
    }).then(function () {
      loop.busy = false;
      if (seq !== state.dateSeq || date !== state.date) return;
      if (!state.gameLoops[gamePk]) return;
      scheduleLoop(gamePk, pollIntervalFor(gamePk));
    });
  }

  function ensureLoops() {
    var now = Date.now();
    var wanted = Object.create(null);
    state.games.forEach(function (g) {
      if (!shouldFetch(g, now)) return;
      wanted[g.gamePk] = true;
      var loop = state.gameLoops[g.gamePk];
      if (!loop) {
        loop = loopFor(g.gamePk);
        loop.started = now;
        /* First poll immediately: a game that starts while the page is open is
         * in the feed one poll later, not one sweep later. */
        scheduleLoop(g.gamePk, 0);
      }
    });
    Object.keys(state.gameLoops).forEach(function (pk) {
      if (!wanted[pk]) stopLoop(pk);
    });
  }

  /* Slate sweep: the official schedule is the only authority on WHICH games
   * exist and what their official status is, so it sets the game list and the
   * per-game review state that drives the faster poll interval. */
  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(SCAN_MS); return; }
    var scanSeq = state.dateSeq;
    var scanDate = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + SCAN_MS;

    MLB.schedule(scanDate, { ttl: 0, retries: 0 })
      .then(function (payload) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return null;
        state.games = flattenGames(payload);
        state.scanError = null;
        applyStatuses(state.games);
        ensureLoops();
        updateChrome();
        renderIfChanged();
      })
      .catch(function (err) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
        state.scanError = err;
        updateChrome();
      })
      .then(function () {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
        state.scanning = false;
        scheduleScan(SCAN_MS);
      });
  }

  function applyStatuses(games) {
    (games || []).forEach(function (g) {
      var review = Reviews.statusReview(g.status);
      state.statusByPk[g.gamePk] = review ? review.code + '|' + review.reason : '';
    });
  }

  function scheduleScan(delay) {
    clearTimeout(state.timers.scan);
    state.nextScanAt = Date.now() + delay;
    state.timers.scan = setTimeout(scan, delay);
  }

  /* Official status sweep: the lean schedule projection says the moment MLB
   * flips a game into (or out of) a review state, and that flip is what
   * switches the affected game's own poll to the 250 ms review cadence. */
  function sweep() {
    if (document.hidden) return;
    var sweepSeq = state.dateSeq;
    var sweepDate = state.date;
    if (!state.games.some(function (g) { return g.status && g.status.abstractGameState === 'Live'; })) return;
    MLB.slateStatus(sweepDate).then(function (payload) {
      if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
      var games = flattenGames(payload);
      games.forEach(function (g) {
        var review = Reviews.statusReview(g.status);
        var prev = state.statusByPk[g.gamePk];
        var nextKey = review ? review.code + '|' + review.reason : '';
        if (prev !== nextKey) {
          state.statusByPk[g.gamePk] = nextKey;
          if (review) {
            /* Poll this game NOW rather than waiting for its next tick. */
            var loop = state.gameLoops[g.gamePk];
            if (loop) { clearTimeout(loop.timer); pollGame(g.gamePk); }
          }
        }
      });
    }).catch(function () { /* the slate scan owns error reporting */ });
  }

  /* ------------------------------------------------------------- sound/notify */

  /* ------------------------------------------------- official game-state strip
   *
   * ONE renderer for the official live state of a captured entry — score, outs,
   * count, batter, pitcher, inning — so the Replay Feed rows and the separate
   * Official Scoring Log page show the identical wording.
   *
   * `state` comes from Reviews.stateFieldsOf, i.e. straight out of the payload
   * (`result.awayScore/homeScore`, `count.outs`, `count.balls/strikes`,
   * `matchup.batter/pitcher.fullName`, `about.inning`).  Anything the payload
   * does not publish renders as "not published" — never as 0, and never as a
   * value carried over from a different play.
   */
  function stateStrip(state) {
    if (!state) return '';
    function known(v) { return v === null || v === undefined || v === '' ? '<span class="state-missing">not published</span>' : UI.esc(v); }
    var score = state.score ? state.score.away + '–' + state.score.home : null;
    var count = (state.balls === null || state.balls === undefined || state.strikes === null || state.strikes === undefined)
      ? null : state.balls + '-' + state.strikes;
    var items = [
      ['Score', known(score)],
      ['Outs', known(state.outs)],
      ['Count', known(count)],
      ['Batter', known(state.batter)],
      ['Pitcher', known(state.pitcher)],
      ['Inning', known(state.inningLabel)],
    ];
    return '<dl class="state-strip">' + items.map(function (pair) {
      return '<dt>' + UI.esc(pair[0]) + '</dt><dd>' + pair[1] + '</dd>';
    }).join('') + '</dl>';
  }

  /* Official event time, always labelled with where it came from. */
  function eventTimeHtml(iso, basis, field) {
    if (!iso) {
      return '<div class="event-time event-time-missing" title="The official payload carries no timestamp for this event">' +
        'Official timestamp <span class="state-missing">not published</span></div>';
    }
    var shown = MLB.formatEventTime(iso, { date: true });
    var exact = MLB.eventTimeIso(iso);
    return '<div class="event-time" title="Official time of the event: ' + UI.esc(exact) +
      (field ? ' (' + UI.esc(field) + ')' : '') + '">' +
      '🕒 ' + UI.esc(shown) +
      (basis ? ' <span class="event-time-basis">' + UI.esc(basis) + '</span>' : '') +
    '</div>';
  }

  /* The API's own wording for the review code, verbatim and attributed.
   * `MC` therefore reads "Manager challenge: Force play" — the registry's
   * detailedState from GET /api/v1/gameStatus — instead of a raw code, and the
   * raw JSON block that used to be printed on the row (reviewType · inProgress ·
   * isOverturned · challengeTeamId) is gone: it was internal bookkeeping, not an
   * official label, and it was the thing cluttering the tracker. */
  function officialWordingHtml(entry) {
    var w = entry && entry.wording;
    if (!w || !w.reviewTypeWording) return '';
    return '<div class="official-wording" title="Official wording: ' +
      UI.esc(w.source) + '">' + UI.esc(w.reviewTypeWording) + '</div>';
  }

  var audioCtx = null;

  /* ------------------------------------------------------------ alert sound
   *
   * A ~3 SECOND RAINDROP CHIME, designed to be pleasant on the 400th listen of
   * a day rather than just audible on the first:
   *
   *   - every tone is a pure sine wave (no square/saw harmonics, which is what
   *     makes short beeps feel harsh), and each "drop" falls in pitch as it
   *     decays, which is the acoustic shape of a water droplet;
   *   - amplitudes are low (peaks around 0.05-0.16 of full scale) with long
   *     exponential tails (~1.2-2.6 s), so drops overlap into a wash instead
   *     of firing as separate beeps;
   *   - the notes are an A-minor pentatonic cluster (A4, C5, D5, E5, G5, A5),
   *     so no interval is dissonant however the drops overlap;
   *   - a low-pass filter and a short feedback delay give the drops room, which
   *     keeps the sound soft-edged and stops it from fatiguing the ear.
   *
   * A gentle compressor sits across the whole effect so the peak never clips
   * and the level stays even when several events land together.
   *
   * Everything is built from the Web Audio API only; if the browser cannot run
   * it the function returns quietly (a missing sound is never a failure).
   * Silence the alert any time with the Sound toggle; the Test button plays the
   * same chime so the alert path can be checked without waiting for a game.
   */
  var RAINDROP_SECONDS = 3;

  function ensureAudio() {
    if (audioCtx) return audioCtx;
    try {
      var Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return null;
      audioCtx = new Ctx();
    } catch (e) { audioCtx = null; }
    return audioCtx;
  }

  function playRaindrop() {
    var ctx = ensureAudio();
    if (!ctx) return false;
    try {
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
      var t0 = ctx.currentTime;

      /* Output chain: gentle compressor -> destination. */
      var comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.knee.value = 24;
      comp.ratio.value = 3;
      comp.attack.value = 0.006;
      comp.release.value = 0.35;
      comp.connect(ctx.destination);

      /* Air: a low-pass keeps the drops soft-edged. */
      var lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 4200;
      lp.Q.value = 0.35;
      lp.connect(comp);

      var mix = ctx.createGain();
      mix.gain.value = 1;
      mix.connect(lp);

      /* Room: two short delays at different times, fed back once or twice. */
      [[0.19, 0.22], [0.31, 0.16]].forEach(function (pair) {
        var delay = ctx.createDelay(1);
        delay.delayTime.value = pair[0];
        var fb = ctx.createGain();
        fb.gain.value = pair[1];
        var wet = ctx.createGain();
        wet.gain.value = 0.5;
        mix.connect(delay);
        delay.connect(fb);
        fb.connect(delay);
        delay.connect(wet);
        wet.connect(lp);
      });

      /* One water drop: sine, pitch falling by a third across its tail. */
      function drop(at, freq, dur, peak) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        var pan = null;
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, at);
        osc.frequency.exponentialRampToValueAtTime(freq * 0.66, at + dur);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(peak, at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        osc.connect(gain);
        if (ctx.createStereoPanner) {
          pan = ctx.createStereoPanner();
          pan.pan.value = (Math.random() * 0.7) - 0.35;
          gain.connect(pan);
          pan.connect(mix);
        } else {
          gain.connect(mix);
        }
        osc.start(at);
        osc.stop(at + dur + 0.05);
      }

      /* The motif: a soft two-note "look here", then a small shower of drops
       * that dies away by ~3 s. Frequencies are a pentatonic cluster. */
      drop(t0 + 0.00, 880.00, 0.55, 0.10);   /* A5  */
      drop(t0 + 0.22, 659.25, 0.75, 0.09);   /* E5  */
      drop(t0 + 0.55, 587.33, 0.55, 0.055);  /* D5  */
      drop(t0 + 0.68, 783.99, 0.65, 0.050);  /* G5  */
      drop(t0 + 0.95, 523.25, 0.60, 0.048);  /* C5  */
      drop(t0 + 1.12, 880.00, 0.70, 0.042);  /* A5  */
      drop(t0 + 1.45, 440.00, 0.75, 0.040);  /* A4  */
      drop(t0 + 1.58, 659.25, 0.60, 0.034);  /* E5  */
      drop(t0 + 1.90, 587.33, 0.70, 0.030);  /* D5  */
      drop(t0 + 2.05, 783.99, 0.55, 0.026);  /* G5  */
      drop(t0 + 2.38, 523.25, 0.60, 0.022);  /* C5  */
      return true;
    } catch (e) {
      return false;
    }
  }

  /* `reason` chooses the accent only; the melody is the same so the alert is
   * recognisable at a glance-free distance.  ABS pitch challenges stay silent
   * (uploaded reviews.html button title: "… (not ABS)"). */
  function chime(reason) {
    if (!state.soundOn) return false;
    if (reason === 'abs') return false;
    var now = Date.now();
    if (now - state.lastChimeAt < SOUND_COOLDOWN_MS) return false;
    state.lastChimeAt = now;
    return playRaindrop();
  }

  function notifyRunAtRisk(review, teams) {
    if (!state.notifyOn) return;
    if (typeof global.Notification !== 'function') return;
    if (global.Notification.permission !== 'granted') return;
    try {
      var title = '⚠️ Run at risk — ' + UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home);
      var body = review.typeLabel + (review.reason ? ' (' + review.reason + ')' : '') +
        ' · ' + review.inningLabel + ' — ' + review.runsAtRiskCount + ' run(s) credited to the reviewed play.';
      new global.Notification(title, { body: body, tag: review.id });
    } catch (e) { /* ignore */ }
  }

  function loadPref(key, fallback) {
    try {
      var raw = global.localStorage.getItem('mlbp.pref.' + key);
      return raw === null ? fallback : raw === '1';
    } catch (e) { return fallback; }
  }

  function savePref(key, value) {
    try { global.localStorage.setItem('mlbp.pref.' + key, value ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ render */

  function entryMatches(entry, filter) {
    if (!entry) return false;
    if (filter === 'all') return (entry.kind === 'review' || entry.kind === 'pending' || entry.kind === 'scoring_change') && !(entry.review && entry.review.isABS);
    if (filter === 'abs') return entry.review && entry.review.isABS;
    if (filter === 'challenges') return entry.review && entry.review.family === 'manager';
    if (filter === 'reviews') return entry.review && (entry.review.family === 'umpire' || entry.review.family === 'replay');
    if (filter === 'boundary') return entry.review && entry.review.isBoundary;
    if (filter === 'under') return entry.review && entry.review.inProgress;
    if (filter === 'risk') return entry.review && entry.review.runsAtRiskCount > 0;
    if (filter === 'scoring') return entry.kind === 'scoring_change';
    return true;
  }

  /* STABLE ORDERING BY OFFICIAL EVENT TIME, NEWEST FIRST.
   *
   * Why this exists: the feed used to sort by `lastSeen`, the local clock of
   * the last poll that mentioned the row.  `lastSeen` changes on every poll
   * for still-active rows (an open review is re-ingested each time), so rows
   * climbed back to the top of the list on their own and the list appeared to
   * reshuffle itself.  Two different games finishing within the same poll
   * could also swap places depending on which HTTP response arrived first.
   *
   * The sort key is now, in order:
   *   1. the official event time of the row (`eventTimeIso`, from
   *      `about.endTime` / `playEvents[i].startTime` — see Reviews.eventTimeOf),
   *   2. for rows whose payload publishes no timestamp (an official scoring
   *      change has none, so its key is the play's official end time), the
   *      same field is used, and only when even that is absent does the row
   *      fall back to the poll that first observed it,
   *   3. the entry id as a final, deterministic tie-break.
   *
   * The result never depends on poll order, network timing, or how long a
   * review has been open.
   */
  function entrySortKey(entry) {
    if (!entry) return { ms: null, tie: '' };
    var ms = null;
    if (entry.eventTimeIso) {
      var parsed = Date.parse(entry.eventTimeIso);
      if (!isNaN(parsed)) ms = parsed;
    }
    /* A scoring change's own event time is the play's end time; if that is
     * absent the moment it was first observed is the only honest fallback and
     * is explicitly the lowest priority. */
    if (ms === null && entry.kind === 'scoring_change' && entry.change) {
      if (entry.change.to && entry.change.to.playEndTime) {
        var end = Date.parse(entry.change.to.playEndTime);
        if (!isNaN(end)) ms = end;
      }
      if (ms === null && entry.change.firstObservedAt) ms = Number(entry.change.firstObservedAt) || null;
    }
    if (ms === null && entry.changeObservedAt) ms = Number(entry.changeObservedAt) || null;
    return { ms: ms, tie: String(entry.id || '') };
  }

  function compareEntries(a, b) {
    var ka = entrySortKey(a);
    var kb = entrySortKey(b);
    if (ka.ms !== null && kb.ms !== null && ka.ms !== kb.ms) return kb.ms - ka.ms;
    /* Rows with no official time at all sort below rows that have one, instead
     * of being mixed in at an arbitrary position. */
    if (ka.ms === null && kb.ms !== null) return 1;
    if (ka.ms !== null && kb.ms === null) return -1;
    if (ka.tie === kb.tie) return 0;
    return ka.tie < kb.tie ? 1 : -1;
  }

  function visibleEntries() {
    return state.entries.filter(function (e) { return entryMatches(e, state.filter); }).sort(compareEntries);
  }

  function statsFor() {
    var s = { total: 0, manager: 0, umpire: 0, abs: 0, boundary: 0, under: 0, risk: 0, scoring: 0 };
    state.entries.forEach(function (e) {
      if (e.kind === 'scoring_change') { s.scoring += 1; return; }
      if (e.kind !== 'review') return;
      var r = e.review;
      if (!r) return;
      if (r.isABS) s.abs += 1; else s.total += 1;
      if (r.family === 'manager') s.manager += 1;
      if (r.family === 'umpire' || r.family === 'replay') s.umpire += 1;
      if (r.isBoundary) s.boundary += 1;
      if (r.inProgress) s.under += 1;
      if (r.runsAtRiskCount > 0) s.risk += 1;
    });
    return s;
  }

  function renderTabs() {
    var nav = $('feed-tabs');
    if (!nav) return;
    nav.innerHTML = FILTERS.map(function (f) {
      var count = state.entries.filter(function (e) { return entryMatches(e, f.id); }).length;
      return '<button class="tab-btn' + (state.filter === f.id ? ' tab-on' : '') + '" data-filter="' + f.id + '">' +
        UI.esc(f.label) + (count ? ' <span class="tab-badge">' + count + '</span>' : '') + '</button>';
    }).join('');
  }

  function renderStats() {
    var el = $('feed-stats');
    if (!el) return;
    var s = statsFor();
    var tiles = [
      { n: s.total, label: 'Reviews', cls: '' },
      { n: s.manager, label: 'Challenges', cls: '' },
      { n: s.umpire, label: 'Umpire reviews', cls: '' },
      { n: s.abs, label: 'ABS challenges', cls: '' },
      { n: s.boundary, label: 'Boundary calls', cls: '' },
      { n: s.under, label: 'Under review', cls: '' },
      { n: s.risk, label: 'Runs at risk', cls: 'is-risk' },
      { n: s.scoring, label: 'Scoring changes', cls: '' },
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<div class="stat-tile ' + t.cls + '"><div class="stat-num">' + t.n + '</div>' +
        '<div class="stat-label">' + UI.esc(t.label) + '</div></div>';
    }).join('');
  }

  function renderBanner() {
    var el = $('banner');
    if (!el) return;
    var atRisk = state.entries.filter(function (e) {
      return e.review && e.review.inProgress && e.review.runsAtRiskCount > 0;
    });
    if (!atRisk.length) { el.innerHTML = ''; return; }
    el.innerHTML = atRisk.map(function (e) {
      var r = e.review;
      return '<div class="banner-item">' +
        '⚠️ <strong>' + UI.esc(r.runsAtRiskCount + ' run' + (r.runsAtRiskCount === 1 ? '' : 's') + ' at risk') + '</strong>' +
        ' — <a class="banner-link" href="game.html?gamePk=' + encodeURIComponent(e.gamePk) + '&date=' + encodeURIComponent(state.date) + '">' +
        UI.esc(e.matchupLabel || '') + '</a> · ' + UI.esc(r.typeLabel + (r.reason ? ': ' + r.reason : '')) +
        (r.inningLabel ? ' (' + UI.esc(r.inningLabel) + ')' : '') +
      '</div>';
    }).join('');
  }

  function renderActiveStrip() {
    var el = $('active-strip');
    if (!el) return;
    var active = state.entries.filter(function (e) { return e.review && e.review.inProgress; });
    if (!active.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<div class="active-strip"><h3>Under review</h3><div class="active-items">' +
      active.map(function (e) {
        var r = e.review;
        var cached = state.counterCache && state.counterCache[e.gamePk];
        var bothSummary = cached ? Reviews.countersSummary(cached) : '';
        return '<div class="active-item">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(e.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(e.matchupLabel || '') + '</b></a>' +
          UI.chip(r.typeLabel + (r.reason ? ': ' + r.reason : ''), r.isABS ? 'chip-abs' : 'chip-review') +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.runsAtRiskCount ? UI.chip('⚠️ ' + r.runsAtRiskCount + ' run(s) at risk', 'chip-danger') : '') +
          (bothSummary ? '<span class="counter-note">' + UI.esc(bothSummary) + '</span>' : '') +
          '</div>';
      }).join('') + '</div></div>';
  }

  function scoreLine(label, score) {
    if (!score) return '';
    return '<dt>' + UI.esc(label) + '</dt><dd>' + UI.esc(score.away) + '–' + UI.esc(score.home) + '</dd>';
  }

  function renderRow(entry) {
    var r = entry.review || {};
    var tracker = entry.scoreTracker || {};
    var cls = 'feed-row';
    if (r.inProgress) cls += ' is-live';
    if (r.runsAtRiskCount) cls += ' is-at-risk';

    var avatar = r.isABS ? '🎯' : r.isBoundary ? '📏' : entry.kind === 'scoring_change' ? '✏️' : entry.kind === 'pending' ? '📝' : '🚨';

    var chips = [];
    chips.push(UI.chip(r.typeLabel || 'Review', r.isABS ? 'chip-abs' : 'chip-review'));
    if (r.reason) chips.push(UI.chip(r.reason, 'chip-review'));
    if (r.isBoundary) chips.push(UI.chip('Boundary call', 'chip-warn'));
    if (r.inProgress) chips.push(UI.chip('Under review', 'chip-warn'));
    else if (r.outcome) chips.push(UI.chip(r.outcome, r.outcome === 'Overturned' ? 'chip-ok' : ''));
    if (r.runsAtRiskCount) chips.push(UI.chip('⚠️ ' + r.runsAtRiskCount + ' run(s) at risk', 'chip-danger'));

    var trackerHtml = '';
    if (entry.kind === 'review' && (tracker.before || tracker.possible || tracker.actual)) {
      trackerHtml = '<dl class="score-track">' +
        (tracker.before ? scoreLine('Before review', tracker.before) : '<dt>Before review</dt><dd>— (not observed before ruling)</dd>') +
        (tracker.possible ? scoreLine('Possible after (conditional)', tracker.possible)
          : (r.isBoundary && !(r.runsAtRiskCount > 0)
            /* README: "A boundary review with no currently credited run says
             * 'score impact pending' and does not invent an alternate score." */
            ? '<dt>Possible after (conditional)</dt><dd>score impact pending</dd>'
            : (r.runsAtRiskCount > 0
              ? '<dt>Possible after (conditional)</dt><dd>— (not observed before ruling)</dd>'
              : ''))) +
        scoreLine('Actual after (official)', tracker.actual) +
        '</dl>';
    }

    var absLine = '';
    if (r.isABS && r.absCountBefore) {
      absLine = '<div class="feed-sub">Pitch ' + UI.esc(r.absPitchNumber) +
        ' · count before ' + r.absCountBefore.balls + '-' + r.absCountBefore.strikes +
        (r.absCountAfter ? ' · after ' + r.absCountAfter.balls + '-' + r.absCountAfter.strikes : '') + '</div>';
    }

    var counterText = '';
    var counterSummaryTitle = '';
    var cached = state.counterCache && state.counterCache[entry.gamePk];
    /* README counter examples prefix the challenging team's abbreviation
     * ("CIN: 2 ABS challenges left now (…)" / "PIT: 1 manager challenge left
     * now (0 used)"). */
    var challengerLabel = (r.challengerSide && entry.teams && entry.teams[r.challengerSide])
      ? UI.abbr(entry.teams[r.challengerSide]) : '';
    if (cached) {
      counterSummaryTitle = Reviews.countersSummary(cached);
      if (r.family === 'manager' && r.challengerSide && cached.manager && cached.manager[r.challengerSide]) {
        counterText = Reviews.counterLine({ manager: cached.manager, side: r.challengerSide, label: challengerLabel });
      }
      if (r.isABS && r.challengerSide && cached.abs && cached.abs[r.challengerSide]) {
        counterText = Reviews.counterLine({ abs: cached.abs, side: r.challengerSide, label: challengerLabel });
      }
      if (!counterText && counterSummaryTitle) {
        counterText = counterSummaryTitle;
      }
    }

    var changeHtml = '';
    if (entry.kind === 'scoring_change' && entry.change) {
      changeHtml = '<div class="feed-sub">Initial call: ' + UI.esc(entry.change.from && entry.change.from.description ? entry.change.from.description : '') +
        '</div><div class="feed-sub">Final ruling: ' + UI.esc(entry.change.to && entry.change.to.description ? entry.change.to.description : '') + '</div>' +
        (entry.change.scoreAfter ? '<div class="feed-sub">Official score after the play: ' +
          UI.esc(entry.change.scoreAfter.away) + '–' + UI.esc(entry.change.scoreAfter.home) + '</div>' : '') +
        '<div class="feed-irregular">Attribution: ' + UI.esc(entry.change.attribution || '') + '</div>';
    }

    var pendingHtml = '';
    if (entry.kind === 'pending' && entry.pending) {
      pendingHtml = '<div class="feed-sub">' + UI.esc(entry.pending.description || '') + '</div>' +
        '<div class="feed-irregular">Source: ' + UI.esc(entry.pending.source || '') + '</div>';
    }

    /* Irregularity notes that name this entry's id belong on this row only —
     * never repeat a game's first note on every row. Game-level notes (no
     * entry id) render once as flagged rows in renderList. */
    var irregularity = '';
    (state.irregularities[entry.gamePk] || []).some(function (n) {
      if (entry.id && n.indexOf(entry.id) !== -1) { irregularity = n; return true; }
      return false;
    });

    return '<div class="' + cls + '">' +
      '<div class="feed-avatar">' + avatar + '</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.challengerSide && r.challengerSide !== 'unknown' && r.challenger
            ? '<span>Challenged by ' + UI.esc(r.challenger) + (r.challengerRole ? ' (' + UI.esc(r.challengerRole) + ')' : '') + '</span>' : '') +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-title">' + UI.esc((r.batter && r.batter.name) || '') +
          (r.pitcher && r.pitcher.name ? ' vs ' + UI.esc(r.pitcher.name) : '') + '</div>' +
        eventTimeHtml(entry.eventTimeIso, entry.eventTimeBasis, entry.eventTimeField) +
        (r.description ? '<div class="feed-sub">' + UI.esc(r.description) + '</div>' : '') +
        officialWordingHtml(entry) +
        stateStrip(entry.state) +
        absLine + changeHtml + pendingHtml +
        (trackerHtml ? trackerHtml : '') +
        (counterText ? '<div class="counter-note"' + (counterSummaryTitle ? ' title="' + UI.esc(counterSummaryTitle) + '"' : '') + '>' + UI.esc(counterText) + '</div>' : '') +
        (irregularity ? '<div class="feed-irregular">⚠️ ' + UI.esc(irregularity) + '</div>' : '') +
        '<div class="feed-chips">' + chips.join('') + '</div>' +
      '</div>' +
    '</div>';
  }

  /* Same idea as the scoreboard: only touch the DOM when the tracked data
   * actually changed, so a 250 ms scan does not re-create identical rows. */
  function offerRecentDate() {
    if (state.lastGameDate !== undefined || state.lookingForRecent) return;
    state.lookingForRecent = true;
    var reqSeq = state.dateSeq;
    var reqDate = state.date;
    var from = MLB.shiftISODate(reqDate, -180);
    MLB.scheduleRange(from, reqDate)
      .then(function (payload) {
        if (reqSeq !== state.dateSeq || reqDate !== state.date) return;
        var dates = ((payload && payload.dates) || []).filter(function (d) {
          return d && d.totalGames > 0;
        });
        state.lastGameDate = dates.length ? dates[dates.length - 1].date : null;
      })
      .catch(function () {
        if (reqSeq === state.dateSeq && reqDate === state.date) state.lastGameDate = null;
      })
      .then(function () {
        if (reqSeq !== state.dateSeq || reqDate !== state.date) return;
        state.lookingForRecent = false;
        if (state.lastGameDate) render();
      });
  }

  /* The render signature deliberately EXCLUDES `lastSeen`: that field changes
   * on every poll, so including it made the feed re-render — and the whole list
   * get rebuilt — on every poll even when no displayed value had changed.  Only
   * data that is actually on screen goes into the signature. */
  function entriesSignature() {
    return state.filter + '|' + state.games.length + '|' + (state.lastGameDate || '') + '|' +
      state.entries.map(function (e) {
        return [e.id, e.eventTimeIso, e.review && e.review.outcome, e.review && e.review.inProgress,
          e.review && e.review.typeLabel,
          e.scoreTracker && e.scoreTracker.actual ? e.scoreTracker.actual.away + '-' + e.scoreTracker.actual.home : '',
          e.scoreTracker && e.scoreTracker.before ? e.scoreTracker.before.away + '-' + e.scoreTracker.before.home : '',
          e.state ? [e.state.score && e.state.score.away, e.state.score && e.state.score.home, e.state.outs, e.state.balls, e.state.strikes].join(',') : ''].join(':');
      }).join('|');
  }

  function renderIfChanged() {
    var sig = entriesSignature();
    if (sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;
    render();
  }

  /* One flagged row for a game-level irregularity (a note that names no
   * entry). Rendered once per note above the entry rows: flagged for review,
   * never corrected or hidden (uploaded reviews.html footer). */
  function flaggedRowHtml(entry, note) {
    return '<div class="feed-row flagged-row">' +
      '<div class="feed-avatar">🚩</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>Flagged for review</span>' +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-irregular">⚠️ ' + UI.esc(note) + '</div>' +
        '<div class="feed-chips">' + UI.chip('Irregularity', 'chip-warn') + UI.chip('Source data', 'chip-review') + '</div>' +
      '</div>' +
    '</div>';
  }

  function render() {
    renderBanner();
    renderTabs();
    renderStats();
    renderActiveStrip();
    var list = $('feed-list');
    if (!list) return;
    var rows = visibleEntries();
    if (!rows.length) {
      var emptyNote = 'No tracked events for this date and filter yet. New challenges, reviews, boundary calls, ABS challenges, official-scorer pending rulings and official scoring changes appear here live.';
      if (!state.games.length && !state.entries.length) {
        list.innerHTML = '<div class="panel" style="text-align:center;color:var(--muted)">' +
          'No games scheduled for ' + UI.esc(MLB.formatDateLabel(state.date)) + '.' +
          '<div class="feed-empty">' + UI.esc(emptyNote) + '</div>' +
          (state.lastGameDate
            ? '<div style="margin-top:10px">Most recent date with games: ' +
              UI.esc(MLB.formatDateLabel(state.lastGameDate)) + ' ' +
              '<button class="btn" onclick="ReplayFeed.setDate(\'' + state.lastGameDate + '\')">Show it</button></div>'
            : '') +
          '</div>';
        offerRecentDate();
      } else {
        list.innerHTML = '<div class="feed-empty">' + UI.esc(emptyNote) + '</div>';
      }
      return;
    }
    var flagged = [];
    var seenGames = Object.create(null);
    rows.forEach(function (e) {
      if (!e || seenGames[e.gamePk]) return;
      seenGames[e.gamePk] = true;
      (state.irregularities[e.gamePk] || []).forEach(function (n) {
        var namesEntry = state.entries.some(function (x) {
          return x && x.gamePk === e.gamePk && x.id && n.indexOf(x.id) !== -1;
        });
        if (!namesEntry) flagged.push(flaggedRowHtml(e, n));
      });
    });
    list.innerHTML = flagged.join('') + rows.map(renderRow).join('');
  }

  function updateChrome() {
    var label = $('countdown');
    if (label) {
      var left = Math.max(0, state.nextScanAt - Date.now());
      label.textContent = document.hidden ? 'paused' : (left / 1000).toFixed(1) + 's';
    }
    var dot = $('live-dot');
    if (dot) dot.style.opacity = state.scanError ? '0.3' : '1';
    if (state.scanError) {
      statusLine('Scan problem: ' + (state.scanError.message || 'network error') + ' — retrying.', true);
    } else {
      var live = state.games.filter(function (g) { return g.status && g.status.abstractGameState === 'Live'; }).length;
      statusLine(state.games.length + ' game(s) on ' + MLB.formatDateLabel(state.date) +
        ' · ' + live + ' live · ' + state.entries.length + ' tracked entr' + (state.entries.length === 1 ? 'y' : 'ies') +
        ' · scanned ' + new Date(state.lastScanAt || Date.now()).toLocaleTimeString() +
        (FeedLog.state.available ? ' · shared log connected' : ' · local log only'));
    }
  }

  /* -------------------------------------------------------------------- nav */

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date) return;
    state.dateSeq += 1;
    var seq = state.dateSeq;
    clearTimeout(state.timers.scan);
    state.scanning = false;
    state.date = clean;
    state.games = [];
    state.entries = [];
    state.snapshots = Object.create(null);
    state.seenPlays = Object.create(null);
    state.irregularities = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.statusByPk = Object.create(null);
    state.counterCache = Object.create(null);
    state.absFetchedRevCount = Object.create(null);
    state.lastGameDate = undefined;
    state.lookingForRecent = false;
    state.log = null;
    state.lastRenderSignature = '';
    syncNav();
    render();
    FeedLog.closeStream();
    FeedLog.load(clean).then(function (log) {
      if (seq !== state.dateSeq || state.date !== clean) return;
      adoptLog(log);
      render();
      FeedLog.openStream(clean);
      scan();
    });
  }

  function setFilter(filter) { state.filter = filter; render(); }

  /* Audition the alert sound on demand — the toggle's preview and the explicit
   * Test button both come through here so what you hear is exactly what an
   * event will play. */
  function testSound() {
    state.lastChimeAt = 0;
    var played = playRaindrop();
    var btn = $('sound-test-btn');
    if (btn) {
      var was = state.soundOn;
      btn.classList.add('btn-on');
      btn.textContent = played ? '🔔 Playing…' : '🔇 Audio unavailable';
      setTimeout(function () {
        btn.classList.remove('btn-on');
        btn.textContent = was ? '🔔 Test Sound' : '🔔 Test Sound (sound is off)';
      }, Math.round(RAINDROP_SECONDS * 1000));
    }
    statusLine(played
      ? 'Playing the alert sound (' + RAINDROP_SECONDS + 's raindrop chime) — every tracked event plays this.'
      : 'This browser cannot play the alert sound (Web Audio unavailable or blocked).', !played);
    return played;
  }

  function toggleSound() {
    state.soundOn = !state.soundOn;
    savePref('sound', state.soundOn);
    var btn = $('sound-toggle-btn');
    if (btn) {
      btn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      btn.classList.toggle('btn-on', state.soundOn);
    }
    var testBtn = $('sound-test-btn');
    if (testBtn) testBtn.textContent = state.soundOn ? '🔔 Test Sound' : '🔔 Test Sound (sound is off)';
    if (state.soundOn) testSound();
  }

  function toggleNotify() {
    state.notifyOn = !state.notifyOn;
    savePref('notify', state.notifyOn);
    var btn = $('notify-toggle-btn');
    if (btn) {
      btn.textContent = state.notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      btn.classList.toggle('btn-on', state.notifyOn);
    }
    if (state.notifyOn && typeof global.Notification === 'function' &&
      global.Notification.permission === 'default') {
      global.Notification.requestPermission();
    }
  }

  function init() {
    state.date = urlDate() || parseDate();
    syncNav();
    state.soundOn = loadPref('sound', false);
    state.notifyOn = loadPref('notify', false);

    FeedLog.onChange(function (pushed) {
      if (pushed && pushed.date === state.date) {
        adoptLog(FeedLog.mergePayloads(state.log, pushed, state.date));
        render();
      }
    });

    var soundBtn = $('sound-toggle-btn');
    if (soundBtn) {
      soundBtn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      soundBtn.classList.toggle('btn-on', state.soundOn);
      soundBtn.addEventListener('click', toggleSound);
    }
    var testBtn = $('sound-test-btn');
    if (testBtn) {
      testBtn.textContent = state.soundOn ? '🔔 Test Sound' : '🔔 Test Sound (sound is off)';
      testBtn.addEventListener('click', function () { testSound(); });
    }
    var notifyBtn = $('notify-toggle-btn');
    if (notifyBtn) {
      notifyBtn.textContent = state.notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      notifyBtn.classList.toggle('btn-on', state.notifyOn);
      notifyBtn.addEventListener('click', toggleNotify);
    }
    var refreshBtn = $('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });

    var tabs = $('feed-tabs');
    if (tabs) {
      tabs.addEventListener('click', function (evt) {
        var btn = evt.target.closest('[data-filter]');
        if (btn) setFilter(btn.getAttribute('data-filter'));
      });
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { scan(); }
    });

    Reviews.loadRegistry();

    var initSeq = state.dateSeq;
    var initDate = state.date;
    FeedLog.load(initDate).then(function (log) {
      if (initSeq !== state.dateSeq || state.date !== initDate) return;
      adoptLog(log);
      render();
      FeedLog.openStream(initDate);
      scan();
    });

    state.timers.sweep = setInterval(sweep, STATUS_SWEEP_MS);
    state.timers.countdown = setInterval(updateChrome, 200);
  }

  global.ReplayFeed = {
    init: init,
    prevDay: function () { setDate(MLB.shiftISODate(state.date, -1)); },
    nextDay: function () { setDate(MLB.shiftISODate(state.date, 1)); },
    today: function () { setDate(MLB.todayISO()); },
    pickDate: function () {
      /* The picker is the user's own choice; a ?date= deep link seeds the first
       * view but must not override a later pick. */
      var input = $('date-picker');
      var value = input && input.value;
      setDate(MLB.isValidISODate(value) ? value : state.date);
    },
    setDate: setDate,
    setFilter: setFilter,
    toggleSound: toggleSound,
    testSound: testSound,
    chime: chime,
    playRaindrop: playRaindrop,
    toggleNotify: toggleNotify,
    scan: scan,
    state: state,
    stateStrip: stateStrip,
    officialWordingHtml: officialWordingHtml,
    eventTimeHtml: eventTimeHtml,
    entrySortKey: entrySortKey,
    compareEntries: compareEntries,
    SCAN_MS: SCAN_MS,
    LIVE_REVIEW_MS: LIVE_REVIEW_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
