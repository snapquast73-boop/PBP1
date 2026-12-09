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
  var CaptureLog = global.CaptureLog;

  /* Cadence.  The 125 ms status sweep is the fastest official signal MLB
   * publishes for a review (it flips the game status the moment the crew chief
   * signal is recorded), so it stays the primary latency path; the full
   * play-by-play scan follows every 250 ms for everything else.  Neither number
   * is a measurement of MLB's own latency — see flagged.html §17 row LT-1. */
  var SCAN_MS = 250;
  var STATUS_SWEEP_MS = 125;
  var FETCH_CONCURRENCY = 6;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  /* Official challenge counters change only when a challenge is used — which
   * the 125 ms status sweep detects and force-fetches. Between those flips the
   * per-cycle counters request is throttled so each 250 ms cycle spends its
   * budget on play-by-play, the payload the alerts depend on. */
  var COUNTERS_MIN_MS = 3000;
  /* The raindrop graph runs ~3 s end to end (its master-envelope length). */
  var CHIME_MS = 3000;
  /* Alert chimes queue instead of cooldown-dropping: every qualifying event
   * sounds, spaced so the ~3 s raindrop tail of one never masks the next. */
  var CHIME_GAP_MS = 3200;
  var CHIME_QUEUE_MAX = 10;

  var PLAYBYPLAY_FIELDS = 'allPlays,about,atBatIndex,hasReview,isComplete,inning,halfInning,isTopInning,isScoringPlay,startTime,endTime,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,matchup,batter,id,fullName,pitcher,' +
    'playEvents,details,call,reviewDetails,isOverturned,inProgress,reviewType,challengeTeamId,runners,' +
    'isScoringEvent,playIndex,movement,index,isPitch,pitchNumber,type,startTime,endTime,hasOutcome';

  var COUNTERS_FIELDS = 'gameData,review,absChallenges,hasChallenges,away,home,used,remaining,usedSuccessful,usedFailed';

  /* Lean slate projection for the 250 ms scan cycle: status + teams + gameDate
   * plus the `review` hydrate (official challenge counters). Verified against
   * GET /api/v1/schedule?...&hydrate=review&fields=… (see flagged.html §19). */
  var SCAN_SCHEDULE_FIELDS = 'dates,date,games,gamePk,gameDate,officialDate,season,' +
    'status,abstractGameState,codedGameState,detailedState,statusCode,reason,startTimeTBD,abstractGameCode,' +
    'teams,away,home,team,id,name,abbreviation,review,hasChallenges,used,remaining';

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

  /* The separate Capture Log section (official-scoring pending + scoring
   * changes).  Deliberately NOT part of FILTERS and never rendered into the
   * alert feed: it is written/rendered by its own code path so a failure there
   * cannot disturb the alerts. */

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    filter: 'all',
    games: [],
    log: null,
    entries: [],
    snapshots: Object.create(null),
    irregularities: Object.create(null),
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
    lastCountersAt: Object.create(null),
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
    counterRequestSeq: Object.create(null),
    counterPending: Object.create(null),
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
    /* The official event clock is immutable: once the payload has published it,
     * a later poll (which may only project fewer fields) can never clear it.
     * This is what stops rows from moving. */
    merged.eventTime = entry.eventTime || prev.eventTime || null;
    merged.eventEndTime = entry.eventEndTime || prev.eventEndTime || null;
    merged.eventTimeBasis = entry.eventTimeBasis || prev.eventTimeBasis || '';
    /* Keep the first observed official state as "before" evidence. */
    merged.stateBefore = prev.stateBefore || entry.stateBefore || null;
    merged.restored = prev.restored === true ? true : entry.restored;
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

  /* Write one official fact to the SEPARATE capture log.  Guarded: a failure in
   * the capture log must never interrupt the alert scan. */
  function captureRecord(rec) {
    if (!CaptureLog || typeof CaptureLog.capture !== 'function') return;
    try {
      rec.officialDate = state.date;
      CaptureLog.capture(rec);
    } catch (e) {
      if (global.console && global.console.warn) global.console.warn('[capture-log] record skipped', e);
    }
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
    state.irregularities = Object.create(null);
    Object.keys(log.irregularities || {}).forEach(function (gamePk) {
      var notes = Array.isArray(log.irregularities[gamePk]) ? log.irregularities[gamePk] : [];
      /* Older logs persisted this no-longer-useful per-entry observation note.
       * Keep it out of the tracker after refresh while retaining other flags. */
      state.irregularities[gamePk] = notes.filter(function (note) {
        return typeof note !== 'string' || !/^Before-review score was not observed for /.test(note);
      });
    });
    /* Restored rows were not observed live: pre-mark runs-at-risk rows so the
     * warning state stays visible but the chime does not fire on restore. */
    state.entries.forEach(function (e) {
      if (e && e.review && e.review.runsAtRiskCount > 0) e.warned = true;
      /* Rows adopted from the log were observed in an earlier page load.  They
       * are already in state.entries, so the scan's `isNew` test is false for
       * them and the chime cannot replay; `restored` just records that. */
      if (e) e.restored = true;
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

  function fetchGame(game, forceCounters) {
    var status = (game.status && game.status.abstractGameState) || '';
    var pbpPromise = MLB.playByPlay(game.gamePk, { fields: PLAYBYPLAY_FIELDS, retries: 0 });
    /* Counters are fetched on the first observation (never requested before),
     * when the status sweep flags a review flip (forceCounters), and at most
     * every COUNTERS_MIN_MS per game — never on every 250 ms cycle. The
     * stamp is written when the request is issued so a failed payload cannot
     * re-open the throttle. */
    var age = Date.now() - (state.lastCountersAt[game.gamePk] || 0);
    var countersDue = forceCounters === true || age >= COUNTERS_MIN_MS;
    /* Counters ride alongside — never in line: the play-by-play payload is
     * ingested (and alerts fire) as soon as it lands, while the throttled
     * counters request resolves on its own. */
    var countersPromise = null;
    if (countersDue) {
      state.lastCountersAt[game.gamePk] = Date.now();
      countersPromise = MLB.gameFeed(game.gamePk, { fields: COUNTERS_FIELDS, retries: 0 })
        .catch(function () { return null; });
    }
    return pbpPromise
      .then(function (payload) {
        return { game: game, payload: payload, countersPromise: countersPromise };
      })
      .catch(function (err) {
        return { game: game, payload: null, countersPromise: null, error: err };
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

  function ingestCounters(game, pbpPayload, countersPayload, reviewCount, expectedSeq, expectedDate, requestSeq) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (requestSeq !== null && state.counterRequestSeq[game.gamePk] !== requestSeq) return;
    state.counterCache = state.counterCache || Object.create(null);
    var prevCached = state.counterCache[game.gamePk] || null;
    var gdCounters = (countersPayload && countersPayload.gameData) || null;
    var rawMgr = (gdCounters && gdCounters.review) || (pbpPayload && pbpPayload.review) || (game.review || null);
    var rawAbs = (gdCounters && gdCounters.absChallenges) || (pbpPayload && pbpPayload.absChallenges) || null;
    var teams = teamsOf(game);
    var reviewCounters = Reviews.managerCounters(rawMgr) || (prevCached && prevCached.manager) || null;
    var absCounters = Reviews.absCounters(rawAbs) || (prevCached && prevCached.abs) || null;
    state.absFetchedRevCount[game.gamePk] = reviewCount;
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
    persist(expectedSeq, expectedDate);
    renderIfChanged();
    updateChrome();
  }

  /* Official game-state snapshot for an alert entry: score, count, outs,
   * batter, pitcher and inning, stamped with the official event time (to the
   * second) plus the internal observation time. Captured only while the event
   * is observed live — a page opened after the fact records nothing here,
   * never an inferred state. */
  function gameStateSnapshot(fields) {
    fields = fields || {};
    return {
      score: fields.score || null,
      count: fields.count || null,
      outs: typeof fields.outs === 'number' ? fields.outs : null,
      batter: (fields.batter && fields.batter.name) || fields.batter || '',
      pitcher: (fields.pitcher && fields.pitcher.name) || fields.pitcher || '',
      inningLabel: fields.inningLabel || '',
      eventTime: fields.eventTime || null,
      observedAt: Date.now(),
    };
  }

  function ingestGame(result, expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (!result || !result.payload) {
      if (result && result.error && !(result.error && result.error.quiet)) {
        state.scanError = result.error;
      }
      return;
    }
    var game = result.game;
    var plays = Reviews.playsOf(result.payload);
    var teams = teamsOf(game);
    var meta = { gamePk: game.gamePk, teams: teams, feed: result.payload };

    /* ---- reviews */
    var reviews = Reviews.extractReviews(plays, meta);
    reviews.forEach(function (review) {
      var existing = state.entries.find(function (e) { return e.id === review.id; });

      var scoreTracker = {
        before: null,
        possible: null,
        actual: null,
      };

      if (review.inProgress) {
        /* Call-on-field score while the review is still open = the score the
         * review is deciding on.  Taken from the official linescore/result. */
        scoreTracker.before = review.score || null;
      } else {
        scoreTracker.actual = review.scoreAfter || null;
        /* A resolved review that was first observed after the ruling has no
         * observed pre-ruling score.  The tracker simply omits the "before"
         * line (rendered as "not observed"); nothing is inferred and nothing is
         * reported as an irregularity — a page opened after the play is the
         * normal case, not a data problem (requested 2026-12-09). */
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
        /* Official event clock (about.startTime / playEvents[i].startTime) — the
         * only clock the row shows or sorts on. */
        eventTime: review.eventTime || null,
        eventEndTime: review.eventEndTime || null,
        eventTimeBasis: review.eventTimeBasis || '',
        eventTimeSource: review.eventTimeSource || '',
        /* Observed official game state for this event. */
        stateBefore: review.stateBefore || null,
        stateAfter: review.stateAfter || null,
        firstSeenLabel: MLB.formatGameTime(game.gameDate),
      };

      var isNew = upsertEntry(entry);
      /* Always operate on the stored entry: upsertEntry merges into the
       * existing object, so flags like `warned` live there. */
      entry = state.entries.find(function (e) { return e.id === entry.id; }) || entry;

      /* Chime policy (uploaded reviews.html button title + the owner's
       * 2026-12-09 instruction): EVERY row new to this page alerts — challenges,
       * reviews, boundary calls, official-scorer pending rulings, official
       * scoring changes and ABS pitch challenges — plus a chime whenever an
       * active review could remove a run already on the scoreboard. Rows
       * restored from the log are not new (they are already in
       * state.entries), so a refresh never replays the chime.
       *
       * Live before/after game-state capture: the "before" state is recorded
       * the first poll the open review is seen; the "after" state the first
       * poll it is seen resolved. Both keep the official event time. */
      var chimeFired = false;
      if (review.inProgress && !entry.stateBefore) {
        entry.stateBefore = gameStateSnapshot(review);
      } else if (!review.inProgress && entry.stateBefore && !entry.stateAfter) {
        entry.stateAfter = gameStateSnapshot(Object.assign({}, review, {
          score: review.scoreAfter || review.score,
        }));
      }
      if (isNew) { chime('review'); chimeFired = true; }
      if (review.runsAtRiskCount > 0 && !entry.warned) {
        entry.warned = true;
        if (!chimeFired) chime('risk');
        notifyRunAtRisk(review, teams);
      }
    });

    /* ---- official-scorer pending rulings */
    var pending = Reviews.pendingRulings(plays, meta);
    pending.forEach(function (row) {
      var isNewPending = upsertEntry({
        id: row.id,
        kind: 'pending',
        state: row.state || null,
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        teams: teams,
        eventTime: row.eventTime || null,
        eventEndTime: row.eventEndTime || null,
        eventTimeBasis: row.eventTimeBasis || '',
        eventTimeSource: row.eventTimeSource || '',
        pending: row,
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
      /* Separate capture log: the official-scoring-pending ruling, second-stamped,
       * exactly as the payload publishes it (never inferred). */
      captureRecord({
        key: 'pending|' + row.id,
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        eventTime: row.eventTime || null,
        eventTimeBasis: row.eventTimeBasis || '',
        atBatIndex: row.atBatIndex,
        inningLabel: row.inningLabel,
        headline: 'Official Scorer Ruling Pending (' + row.eventType + ')',
        detail: row.description || '',
        before: row.state || null,
        after: null,
      });
      /* A pending row that is in the payload right now is being observed live:
       * capture its game state once, however old the tracked entry is. */
      var storedPending = state.entries.find(function (e) { return e.id === row.id; });
      if (storedPending && !storedPending.stateBefore) {
        storedPending.stateBefore = gameStateSnapshot(row);
      }
    });

    /* ---- official scoring changes */
    var snapshot = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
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
        /* The change belongs to the official clock of the play it changed. */
        eventTime: change.eventTime || null,
        eventTimeBasis: change.eventTimeBasis || '',
        eventTimeSource: change.eventTimeSource || '',
        stateBefore: change.stateBefore || null,
        stateAfter: change.stateAfter || null,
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
      /* The diff only fires while the change is being observed live, so the
       * first observation of it captures the official game state once. */
      var changeId = game.gamePk + ':' + change.atBatIndex + ':scoring-change';
      var storedChange = state.entries.find(function (e) { return e.id === changeId; });
      if (storedChange && !storedChange.stateBefore) {
        storedChange.stateBefore = gameStateSnapshot({
          score: change.scoreAfter || null,
          outs: (change.to && typeof change.to.outs === 'number') ? change.to.outs : null,
          batter: change.batter || '',
          pitcher: '',
          inningLabel: change.inningLabel || '',
          eventTime: change.eventTime || null,
        });
      }
      if (state.log) {
        state.log.grace = state.log.grace || {};
        state.log.grace[game.gamePk] = Date.now();
      }
      /* Separate capture log: exact before → after wording and state, stamped
       * with the official play clock.  Isolated from the alert feed on purpose. */
      captureRecord({
        key: 'scoring-change|' + game.gamePk + '|' + change.atBatIndex + '|' + (change.to && change.to.eventType) + '|' + (change.to && change.to.description),
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
        eventTime: change.eventTime || null,
        eventTimeBasis: change.eventTimeBasis || '',
        atBatIndex: change.atBatIndex,
        inningLabel: change.inningLabel,
        headline: 'Official scoring change — ' + (change.from && change.from.eventType) + ' → ' + (change.to && change.to.eventType),
        detail: 'Initial call: ' + ((change.from && change.from.description) || '') +
          ' · Final: ' + ((change.to && change.to.description) || ''),
        before: change.stateBefore || null,
        after: change.stateAfter || null,
      });
    });

    diff.edits.forEach(function (edit) {
      noteIrregularity(game.gamePk, 'Play ' + edit.atBatIndex + ' edited without reclassification (' +
        edit.inningLabel + ') — flagged, not corrected.');
    });
    diff.vanished.forEach(function (gone) {
      noteIrregularity(game.gamePk, 'Play ' + gone.atBatIndex + ' (' + gone.inningLabel +
        ') disappeared from the payload after being observed — flagged, not corrected.');
    });

    /* Counter payloads are independent, non-blocking enrichment: the alert
     * path above has already ingested the play-by-play by the time this
     * resolves, so a slow counters endpoint can never delay an alert. */
    state.absFetchedRevCount[game.gamePk] = reviews.length;
    if (result.countersPromise) {
      result.countersPromise.then(function (countersPayload) {
        if (!countersPayload) return;
        ingestCounters(game, result.payload, countersPayload, reviews.length,
          expectedSeq, expectedDate, null);
      }).catch(function () { /* optional counter enrichment never blocks PBP alerts */ });
    }
  }

  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(1000); return; }
    var scanSeq = state.dateSeq;
    var scanDate = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + SCAN_MS;

    /* Lean slate request: status + teams + gameDate + the official `review`
     * counters hydrate — no linescore/decisions/probablePitcher payload on a
     * 250 ms cycle (verified projection: flagged.html §19 / Q-4). */
    MLB.schedule(scanDate, {
      hydrate: 'review',
      fields: SCAN_SCHEDULE_FIELDS,
      ttl: 0,
      retries: 0,
    })
      .then(function (payload) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return null;
        state.games = flattenGames(payload);
        var now = Date.now();
        var due = state.games.filter(function (g) { return shouldFetch(g, now); });
        /* In-progress games are fetched first, so the game most likely to publish
         * a new review gets the earliest available connection slot. */
        due.sort(function (a, b) {
          function rank(g) {
            var st = (g.status && g.status.abstractGameState) || '';
            return st === 'Live' ? 0 : st === 'Final' ? 1 : 2;
          }
          return rank(a) - rank(b);
        });
        state.scanError = null;
        if (!due.length) {
          updateChrome();
          renderIfChanged();
          return null;
        }
        return runLimited(due, FETCH_CONCURRENCY, function (game) {
          if (scanSeq !== state.dateSeq || scanDate !== state.date) return Promise.resolve();
          return fetchGame(game).then(function (result) {
            ingestGame(result, scanSeq, scanDate);
          });
        }).then(function () {
          if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
          persist(scanSeq, scanDate);
          renderIfChanged();
          updateChrome();
        });
      })
      .catch(function (err) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
        state.scanError = err;
        updateChrome();
      })
      .then(function () {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return;
        state.scanning = false;
        state.lastScanAt = Date.now();
        scheduleScan(SCAN_MS);
      });
  }

  function scheduleScan(delay) {
    clearTimeout(state.timers.scan);
    state.nextScanAt = Date.now() + delay;
    state.timers.scan = setTimeout(scan, delay);
  }

  /* 125 ms official status sweep: catches a review the moment MLB flips it. */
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
            /* Out-of-band fetch: don't wait for the current scan to finish.
             * A status flip is exactly when the official counters move, so
             * this fetch always includes the counters payload. */
            fetchGame(g, true).then(function (result) {
              if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
              ingestGame(result, sweepSeq, sweepDate);
              persist(sweepSeq, sweepDate);
              renderIfChanged();
              updateChrome();
            });
          }
        }
      });
    }).catch(function () { /* the scan owns error reporting */ });
  }

  /* ------------------------------------------------------------- sound/notify */

  var audioCtx = null;
  var chimeQueue = [];
  var chimeTimer = null;
  var lastChimePlayedAt = 0;

  /* ---------------------------------------------------------------- alert sound
   *
   * A ~3 s "raindrop" chime: a handful of soft, water-like drips that fall in
   * pitch, each one a short sine blip with a fast attack and a long decay,
   * through a low-pass filter and a soft echo so it reads as water rather than
   * a bell or a beep.  It is intentionally quiet (peak ≈ 0.18 of full scale) and
   * all energy is below ~2.6 kHz, because this plays all season long.
   *
   * Nothing here can break the page: if WebAudio is missing or blocked (a
   * browser with no autoplay permission until a click), chime() silently does
   * nothing and the toggles still report their state.  The Sound button plays
   * the chime when switched on, which is the built-in "is it working?" test. */
  function dropAt(at, freq, dur, level, pan) {
    /* One drip: sine body + a tiny band of noise for the "plink" attack. */
    var osc = audioCtx.createOscillator();
    var gain = audioCtx.createGain();
    osc.type = 'sine';
    /* A drip falls in pitch as it lands — a small downward sweep. */
    osc.frequency.setValueAtTime(freq, at);
    osc.frequency.exponentialRampToValueAtTime(Math.max(120, freq * 0.62), at + dur * 0.9);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(level, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    var node = osc;
    if (pan !== undefined && audioCtx.createStereoPanner) {
      var p = audioCtx.createStereoPanner();
      p.pan.value = pan;
      osc.connect(gain);
      gain.connect(p);
      node = p;
    } else {
      osc.connect(gain);
    }
    node.connect(rainBus);
    osc.start(at);
    osc.stop(at + dur + 0.02);
  }

  var rainBus = null;

  /* One gentle ~3 s raindrop chime: soft sine drops with a short echo tail,
   * low master gain — designed to stay pleasant when heard all day. */
  function playRaindrop() {
    try {
      var Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();

      var t0 = audioCtx.currentTime;

      /* Rain bus: gentle low-pass + slow fade so the whole shower decays over
       * ~3 s instead of stopping dead. */
      var lowpass = audioCtx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.setValueAtTime(2600, t0);
      lowpass.frequency.exponentialRampToValueAtTime(900, t0 + CHIME_MS / 1000);
      lowpass.Q.value = 0.6;

      var master = audioCtx.createGain();
      master.gain.setValueAtTime(0.0001, t0);
      master.gain.exponentialRampToValueAtTime(0.18, t0 + 0.08);
      master.gain.setValueAtTime(0.18, t0 + 2.1);
      master.gain.exponentialRampToValueAtTime(0.0001, t0 + CHIME_MS / 1000);

      lowpass.connect(master);
      master.connect(audioCtx.destination);
      /* Soft echo like water off a surface. */
      var echo = audioCtx.createDelay(0.6);
      echo.delayTime.value = 0.28;
      var echoGain = audioCtx.createGain();
      echoGain.gain.value = 0.22;
      var echoFilter = audioCtx.createBiquadFilter();
      echoFilter.type = 'lowpass';
      echoFilter.frequency.value = 1200;
      master.connect(echo);
      echo.connect(echoFilter);
      echoFilter.connect(echoGain);
      echoGain.connect(audioCtx.destination);

      rainBus = lowpass;

      /* Water-like pattern: drips of different pitches and pans, densest at the
       * start, thinning out — about 3 seconds end to end. */
      var drips = [
        [0.00, 1480, 0.28, 0.55, -0.35],
        [0.14, 1180, 0.34, 0.42, 0.30],
        [0.30, 1760, 0.22, 0.30, -0.10],
        [0.46, 990, 0.40, 0.34, 0.45],
        [0.62, 1320, 0.30, 0.26, -0.50],
        [0.86, 1560, 0.26, 0.20, 0.15],
        [1.10, 880, 0.46, 0.20, -0.25],
        [1.42, 1400, 0.30, 0.14, 0.35],
        [1.80, 1040, 0.40, 0.11, -0.15],
        [2.24, 1240, 0.34, 0.08, 0.25],
        [2.60, 900, 0.32, 0.05, 0.0],
      ];
      drips.forEach(function (d) { dropAt(t0 + d[0], d[1], d[2], d[3], d[4]); });
    } catch (e) { /* audio is a nicety, never a failure path */ }
  }

  function drainChimeQueue() {
    if (chimeTimer !== null) return;
    if (!state.soundOn || !chimeQueue.length) { chimeQueue.length = 0; return; }
    var wait = Math.max(0, lastChimePlayedAt + CHIME_GAP_MS - Date.now());
    chimeTimer = setTimeout(function () {
      chimeTimer = null;
      if (!state.soundOn) { chimeQueue.length = 0; return; }
      if (!chimeQueue.length) return;
      chimeQueue.shift();
      playRaindrop();
      lastChimePlayedAt = Date.now();
      drainChimeQueue();
    }, wait);
  }

  /* Every qualifying alert event queues a chime — nothing is dropped by a
   * cooldown; overlapping events play back-to-back, spaced by CHIME_GAP_MS. */
  function chime(reason) {
    if (!state.soundOn) return;
    state.lastChimeAt = Date.now();
    if (chimeQueue.length >= CHIME_QUEUE_MAX) chimeQueue.shift();
    chimeQueue.push(reason || 'alert');
    drainChimeQueue();
  }

  /* 🔔 Test Sound: plays one chime immediately, independent of the toggle, so
   * the alert path can be verified at any time. */
  function testSound() {
    state.lastChimeAt = Date.now();
    playRaindrop();
    lastChimePlayedAt = Date.now();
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

  /* Newest event first — ordered by the OFFICIAL event clock (Reviews.compareEntries
   * in reviews.js), never by when the browser happened to poll.  Tie-breakers are
   * immutable, so two polls of unchanged data render byte-identical order and the
   * rows cannot jump. */
  function visibleEntries() {
    return state.entries
      .filter(function (e) { return entryMatches(e, state.filter); })
      .sort(Reviews.compareEntries);
  }

  /* Exposed for tests: order any list of rows exactly as the feed does. */
  function orderEntries(entries) {
    return (entries || []).slice().sort(Reviews.compareEntries);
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

  /* The time shown on a row is the time the EVENT happened, taken from the
   * official payload (about.startTime / playEvents[i].startTime).  The time this
   * browser first saw the row is deliberately separate, in small type, and is
   * never presented as the event time. */
  function eventTimeText(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  /* One <time> element carries the whole statement: the local clock face, the
   * machine-readable official instant in `datetime`, and the exact official field
   * the instant came from in `title`.  A missing official time says so; no
   * retrieval time is ever substituted. */
  function eventTimeCell(entry) {
    var iso = entry.eventTime || entry.eventEndTime || '';
    var text = eventTimeText(iso);
    if (!text) {
      return '<span class="feed-event-time event-time is-unavailable" ' +
        'title="The official payload published no start time for this event; the poll time is not substituted">' +
        'time not published</span>';
    }
    var basis = entry.eventTimeBasis || entry.eventTimeSource || 'about.startTime';
    var label = /^about\./.test(basis) ? 'Play time' : 'Event time';
    var utc = iso.slice(0, 19).replace('T', ' ') + ' UTC';
    return '<time class="feed-event-time event-time" data-event-time="' + UI.esc(iso) + '"' +
      ' datetime="' + UI.esc(iso) + '"' +
      ' title="Official MLB StatsAPI ' + UI.esc(basis) + ' · ' + UI.esc(utc) +
      ' (shown here in your local time zone)">' +
      UI.esc(label) + ' ' + UI.esc(text) + '</time>';
  }

  /* Full official game state for a captured row.  Only fields the payload
   * actually published are printed. */
  function stateLine(state0) {
    if (!state0) return '';
    var bits = [];
    /* Accept both official-state shapes: the payload play state (flat
     * awayScore/balls) and the live snapshot (nested score/count). */
    var score = state0.score ||
      (typeof state0.awayScore === 'number' && typeof state0.homeScore === 'number'
        ? { away: state0.awayScore, home: state0.homeScore } : null);
    if (score && typeof score.away === 'number' && typeof score.home === 'number') {
      bits.push(score.away + '–' + score.home);
    }
    var count = state0.count ||
      (typeof state0.balls === 'number' && typeof state0.strikes === 'number'
        ? { balls: state0.balls, strikes: state0.strikes } : null);
    if (count && typeof count.balls === 'number' && typeof count.strikes === 'number') {
      bits.push('count ' + count.balls + '-' + count.strikes);
    }
    if (typeof state0.outs === 'number') bits.push(state0.outs + ' out' + (state0.outs === 1 ? '' : 's'));
    if (state0.batter) bits.push(state0.batter);
    if (state0.pitcher) bits.push('vs ' + state0.pitcher);
    if (state0.eventType) bits.push(state0.eventType);
    return bits.join(' · ');
  }

  function scoreLine(label, score) {
    if (!score) return '';
    return '<dt>' + UI.esc(label) + '</dt><dd>' + UI.esc(score.away) + '–' + UI.esc(score.home) + '</dd>';
  }

  /* Live before/after game-state line: official values only, stamped with the
   * official event time to the second. No event time → no time is shown (the
   * internal observation time is never presented as the event's time). */
  function stateSnapLine(label, snap) {
    if (!snap) return '';
    var bits = [];
    if (snap.score && typeof snap.score.away === 'number') bits.push(snap.score.away + '–' + snap.score.home);
    if (snap.count && typeof snap.count.balls === 'number') bits.push('count ' + snap.count.balls + '-' + snap.count.strikes);
    if (typeof snap.outs === 'number') bits.push(snap.outs + ' out' + (snap.outs === 1 ? '' : 's'));
    var who = snap.batter || '';
    if (snap.pitcher) who += (who ? ' vs ' : '') + snap.pitcher;
    if (who) bits.push(who);
    if (snap.inningLabel) bits.push(snap.inningLabel);
    var when = '';
    if (snap.eventTime && isFinite(Date.parse(snap.eventTime))) {
      when = ' — ' + new Date(snap.eventTime).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    }
    return '<dt>' + UI.esc(label) + '</dt><dd>' + UI.esc(bits.join(' · ')) + UI.esc(when) + '</dd>';
  }

  function stateTrackHtml(entry) {
    if (!entry || (!entry.stateBefore && !entry.stateAfter)) return '';
    var html = '<dl class="score-track state-track">' +
      stateSnapLine('Game state observed live', entry.stateBefore);
    if (entry.stateAfter) html += stateSnapLine('Game state at resolution', entry.stateAfter);
    return html + '</dl>';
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

    /* Official game state around the event, captured from the payload.  The
     * "before" half is the state the reviewed play itself publishes; the
     * "after" half appears once a later poll publishes a different value (a
     * resolved ruling, a reclassification, a score correction).  Absent values
     * are omitted — never guessed, never narrated with a missing-data note. */
    var stateBefore = entry.stateBefore || null;
    var stateAfter = entry.stateAfter || null;
    var stateHtml = '';
    var hasTracker = entry.kind === 'review' &&
      (stateBefore || stateAfter || tracker.before || tracker.actual || r.isBoundary || tracker.possible);
    if (hasTracker) {
      stateHtml = '<dl class="score-track">' +
        (stateBefore ? '<dt>State at the event</dt><dd>' + UI.esc(stateLine(stateBefore)) + '</dd>' : '') +
        (stateAfter ? '<dt>State after</dt><dd>' + UI.esc(stateLine(stateAfter)) + '</dd>' : '') +
        (tracker.before ? scoreLine('Before review', tracker.before) : '') +
        (tracker.possible ? scoreLine('Possible after (conditional)', tracker.possible)
          : (r.isBoundary && !(r.runsAtRiskCount > 0) ? '<dt>Possible after (conditional)</dt><dd>score impact pending</dd>' : '')) +
        scoreLine('Actual after (official)', tracker.actual) +
        '</dl>';
    }

    var trackerHtml = stateHtml;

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

    return '<div class="' + cls + '" data-entry-id="' + UI.esc(entry.id || '') + '">' +
      '<div class="feed-avatar">' + avatar + '</div>' +
      '<div class="feed-body">' +
        '<div class="feed-top">' +
          '<a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) + '&date=' + encodeURIComponent(state.date) + '"><b>' + UI.esc(entry.matchupLabel || '') + '</b></a>' +
          '<span>' + UI.esc(r.inningLabel || '') + '</span>' +
          (r.challengerSide && r.challengerSide !== 'unknown' && r.challenger
            ? '<span>Challenged by ' + UI.esc(r.challenger) + (r.challengerRole ? ' (' + UI.esc(r.challengerRole) + ')' : '') + '</span>' : '') +
          eventTimeCell(entry) +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-title">' + UI.esc((r.batter && r.batter.name) || '') +
          (r.pitcher && r.pitcher.name ? ' vs ' + UI.esc(r.pitcher.name) : '') + '</div>' +
        (r.description ? '<div class="feed-sub">' + UI.esc(r.description) + '</div>' : '') +
        absLine + changeHtml + pendingHtml +
        (trackerHtml ? trackerHtml : '') +
        stateTrackHtml(entry) +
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

  function entriesSignature() {
    return state.filter + '|' + state.games.length + '|' + (state.lastGameDate || '') + '|' + state.entries.map(function (e) {
      /* NB: `lastSeen` is deliberately NOT in the signature.  It moves on every
       * poll, which used to force a re-render (and a row re-sort) every 250 ms.
       * The event clock and the observed state are what actually change. */
      return [e.id, e.eventTime || '', e.eventTimeSource || '',
        e.stateAfter ? stateLine(e.stateAfter) : '',
        e.review && e.review.outcome, e.review && e.review.inProgress,
        e.review && e.review.description,
        (e.stateBefore && e.stateBefore.observedAt) || '',
        (e.stateAfter && e.stateAfter.observedAt) || '',
        e.scoreTracker && e.scoreTracker.actual ? e.scoreTracker.actual.away + '-' + e.scoreTracker.actual.home : '',
        e.scoreTracker && e.scoreTracker.before ? e.scoreTracker.before.away + '-' + e.scoreTracker.before.home : ''].join(':');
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
        /* Rows exist for this date but none match the filter.  Say so and point
         * at the tab that holds them: an "All" tab that hides ABS pitch
         * challenges must not look like a broken feed. */
        var elsewhere = [];
        [['abs', 'ABS pitch challenge', 'isABS'], ['challenges', 'manager challenge', 'manager'], ['reviews', 'umpire review', 'umpire']]
          .forEach(function (t) {
            var n = state.entries.filter(function (e) {
              if (t[0] === 'abs') return e.review && e.review.isABS;
              if (t[0] === 'challenges') return e.review && e.review.family === 'manager';
              return e.review && (e.review.family === 'umpire' || e.review.family === 'replay');
            }).length;
            if (n) elsewhere.push(n + ' ' + t[1] + (n === 1 ? '' : 's'));
          });
        list.innerHTML = '<div class="feed-empty">' + UI.esc(emptyNote) +
          (elsewhere.length
            ? ' This date has ' + UI.esc(elsewhere.join(' · ')) +
              ' — open the matching tab above. (ABS pitch challenges have their own tab and are ' +
              'never mixed into All.)'
            : '') +
          '</div>';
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
    /* The capture log is a separate section with its own renderer and its own
     * storage.  It is called last and wrapped, so a failure there can never stop
     * an alert row from rendering. */
    try { renderCaptureLog(); } catch (e) {
      if (global.console && global.console.warn) global.console.warn('[capture-log] render skipped', e);
    }
  }

  /* ------------------------------------------------------- capture log (UI) */

  var CAPTURE_KIND_LABEL = {
    pending: '📝 Ruling pending',
    scoring_change: '✏️ Scoring change',
  };

  function renderCaptureLog() {
    var wrap = $('capture-log-body');
    if (!wrap || !CaptureLog) return;
    var records = CaptureLog.state.records.slice().sort(function (a, b) {
      var ta = Date.parse(a.eventTime || '') || 0;
      var tb = Date.parse(b.eventTime || '') || 0;
      if (tb !== ta) return tb - ta;
      return (b.capturedAt || 0) - (a.capturedAt || 0);
    });
    var head = $('capture-log-counts');
    if (head) {
      var c = CaptureLog.counts();
      head.textContent = records.length
        ? c.total + ' record' + (c.total === 1 ? '' : 's') + ' · ' + c.pending + ' ruling pending · ' +
          c.scoring_change + ' scoring change' + (c.scoring_change === 1 ? '' : 's') +
          ' · kept in this browser, survives a refresh'
        : 'No captured rulings yet for this date.';
    }
    if (!records.length) {
      wrap.innerHTML = '<div class="capture-empty">Official-scoring-pending rulings and scoring changes are logged ' +
        'here as they are observed — separately from the alert feed above. The log is kept per date in this ' +
        'browser, so it is still here after a refresh.</div>';
      return;
    }
    wrap.innerHTML = '<table class="capture-table"><thead><tr>' +
      '<th>Official event time</th><th>Type</th><th>Game</th><th>Inning</th><th>Captured</th>' +
      '<th>Official fact</th><th>Before → after (official)</th><th>Source</th>' +
      '</tr></thead><tbody>' +
      records.map(function (r) {
        var before = stateLine(r.before);
        var after = stateLine(r.after);
        return '<tr>' +
          '<td class="nowrap">' + (r.eventTime
            ? '<span title="' + UI.esc(r.eventTimeBasis) + ' · ' + UI.esc(r.eventTime) + '">' + UI.esc(eventTimeText(r.eventTime)) + '</span>'
            : '<span class="muted">not published</span>') + '</td>' +
          '<td class="nowrap">' + UI.esc(CAPTURE_KIND_LABEL[r.kind] || r.kind) + '</td>' +
          '<td class="nowrap"><a href="game.html?gamePk=' + encodeURIComponent(r.gamePk) + '&date=' + encodeURIComponent(state.date) + '">' + UI.esc(r.matchupLabel) + '</a></td>' +
          '<td class="nowrap">' + UI.esc(r.inningLabel || '') + '</td>' +
          '<td class="nowrap muted" title="When this browser observed the fact — not the event time">' + UI.esc(new Date(r.capturedAt || 0).toLocaleTimeString()) + '</td>' +
          '<td class="wrap"><b>' + UI.esc(r.headline) + '</b>' + (r.detail ? '<div class="capture-detail">' + UI.esc(r.detail) + '</div>' : '') + '</td>' +
          '<td class="wrap">' + (before || after ? UI.esc(before || '—') + (after ? ' → ' + UI.esc(after) : '') : '<span class="muted">—</span>') + '</td>' +
          '<td class="nowrap"><a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(r.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a></td>' +
          '</tr>';
      }).join('') + '</tbody></table>';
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
    state.irregularities = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.statusByPk = Object.create(null);
    state.counterCache = Object.create(null);
    /* Keep request ids monotonic across dates to reject late responses from an
     * earlier date while preventing concurrent enrichment requests per game. */
    state.counterPending = Object.create(null);
    state.absFetchedRevCount = Object.create(null);
    state.lastCountersAt = Object.create(null);
    state.lastGameDate = undefined;
    state.lookingForRecent = false;
    state.log = null;
    state.lastRenderSignature = '';
    syncNav();
    render();
    FeedLog.closeStream();
    if (CaptureLog && typeof CaptureLog.load === 'function') {
      try { CaptureLog.load(clean); } catch (e) { /* isolated by design */ }
    }
    FeedLog.load(clean).then(function (log) {
      if (seq !== state.dateSeq || state.date !== clean) return;
      adoptLog(log);
      render();
      FeedLog.openStream(clean);
      scan();
    });
  }

  function setFilter(filter) { state.filter = filter; render(); }

  function toggleSound() {
    state.soundOn = !state.soundOn;
    savePref('sound', state.soundOn);
    var btn = $('sound-toggle-btn');
    if (btn) {
      btn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      btn.classList.toggle('btn-on', state.soundOn);
    }
    if (state.soundOn) chime('preview');
    else chimeQueue.length = 0;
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

    /* Restore the separate capture log for this date before the first scan, so a
     * refreshed page shows the earlier rulings immediately. */
    if (CaptureLog && typeof CaptureLog.load === 'function') {
      try { CaptureLog.load(state.date); } catch (e) { /* isolated by design */ }
    }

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
    var notifyBtn = $('notify-toggle-btn');
    if (notifyBtn) {
      notifyBtn.textContent = state.notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      notifyBtn.classList.toggle('btn-on', state.notifyOn);
      notifyBtn.addEventListener('click', toggleNotify);
    }
    var testBtn = $('sound-test-btn');
    if (testBtn) testBtn.addEventListener('click', testSound);
    var testBtn2 = $('test-sound-btn');
    if (testBtn2) testBtn2.addEventListener('click', testSound);
    var clearLogBtn = $('capture-clear-btn');
    if (clearLogBtn) clearLogBtn.addEventListener('click', function () {
      if (!CaptureLog) return;
      try { CaptureLog.clear(); renderCaptureLog(); } catch (e) { /* isolated */ }
    });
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
    toggleNotify: toggleNotify,
    renderCaptureLog: renderCaptureLog,
    scan: scan,
    orderEntries: orderEntries,
    state: state,
    SCAN_MS: SCAN_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
    CHIME_MS: CHIME_MS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
