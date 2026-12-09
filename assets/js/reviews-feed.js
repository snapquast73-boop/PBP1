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

  var SCAN_MS = 250;
  var STATUS_SWEEP_MS = 125;
  var FETCH_CONCURRENCY = 6;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  var STATE_SAMPLE_LIMIT = 2000;
  var COUNTER_REFRESH_MS = 1000;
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
    irregularities: Object.create(null),
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    statusByPk: Object.create(null),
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
    counterNextDue: Object.create(null),
    absFetchedRevCount: Object.create(null),
    fetchSeqByPk: Object.create(null),
    statusSweepInFlight: false,
    stateHistory: Object.create(null),
    latestStates: Object.create(null),
    lastGameDate: undefined,
    lookingForRecent: false,
  };

  function $(id) { return document.getElementById(id); }

  function eventTimeForEntry(entry) {
    var review = entry && entry.review;
    var legacy = (review && review.eventTime) || (entry && entry.eventTime) || null;
    var source = (review && review.eventTimestamp) || entry && entry.eventTimestamp || (legacy && legacy.timestamp);
    var ms = (review && review.eventTimeMs) !== undefined && review && review.eventTimeMs !== null
      ? review.eventTimeMs : (entry && entry.eventTimeMs);
    if (ms === undefined || ms === null) ms = legacy && legacy.ms;
    if (source && !isNaN(Date.parse(String(source)))) {
      return { timestamp: String(source), ms: Date.parse(String(source)) };
    }
    if (typeof ms === 'number' && isFinite(ms)) {
      return { timestamp: new Date(ms).toISOString(), ms: ms };
    }
    return { timestamp: null, ms: null };
  }

  function formatEventTime(entry) {
    var eventTime = eventTimeForEntry(entry);
    if (!eventTime.timestamp) return 'Event time not published';
    var date = new Date(eventTime.ms);
    return 'Event ' + date.toLocaleTimeString(undefined, {
      hour: 'numeric', minute: '2-digit', second: '2-digit',
    });
  }

  function stateSignature(snapshot) {
    if (!snapshot) return '';
    var score = snapshot.score || {};
    var count = snapshot.count || {};
    var batter = snapshot.batter || {};
    var pitcher = snapshot.pitcher || {};
    var runners = (snapshot.runners || []).map(function (r) {
      return [r.name, r.start, r.end, r.isOut, r.isScoringEvent, r.playIndex].join(':');
    }).join(',');
    return [snapshot.eventTimestamp || '', snapshot.eventTimeMs || '', snapshot.inning,
      snapshot.halfInning || '', score.away, score.home, count.balls, count.strikes,
      count.outs, batter.id, pitcher.id, snapshot.status && snapshot.status.statusCode,
      runners].join('|');
  }

  /* Keep a compact history of distinct official state observations.  The
   * event time is the play's StatsAPI timestamp; observedAt is retained only
   * as audit metadata and is never used for feed ordering or the event label. */
  function recordGameState(gamePk, payload, observedAt) {
    var snapshot = Reviews.gameStateOf(payload);
    if (!snapshot) return;
    snapshot.gamePk = gamePk;
    snapshot.observedAt = new Date(observedAt).toISOString();
    snapshot.observedAtMs = observedAt;
    snapshot.signature = stateSignature(snapshot);
    state.latestStates[gamePk] = snapshot;
    var history = state.stateHistory[gamePk] || [];
    var previous = history[history.length - 1];
    if (!previous || previous.signature !== snapshot.signature) {
      history.push(snapshot);
      state.stateHistory[gamePk] = history.slice(-STATE_SAMPLE_LIMIT);
    }
  }

  function stateForEntry(entry, field) {
    return entry && entry.review && entry.review[field] ? entry.review[field] : null;
  }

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
      entry.observedAt = now;
      entry._order = state.entries.length ? Math.max.apply(null, state.entries.map(function (e) { return Number(e._order) || 0; })) + 1 : 1;
      state.entries.push(entry);
      return true;
    }
    var prev = state.entries[index];
    var merged = Object.assign({}, prev, entry);
    merged.firstSeen = prev.firstSeen || now;
    merged.lastSeen = now;
    merged.observedAt = now;
    merged._order = prev._order || index + 1;
    /* Preserve official event metadata once observed.  These fields are
     * immutable event facts, unlike lastSeen/observedAt retrieval metadata. */
    ['eventTimestamp', 'eventTimeMs', 'eventTimeSource', 'eventSequence'].forEach(function (key) {
      if (prev[key] !== undefined && prev[key] !== null &&
          (entry[key] === undefined || entry[key] === null || entry[key] === '')) {
        merged[key] = prev[key];
      }
    });
    if (prev.review && entry.review) {
      merged.review = Object.assign({}, prev.review, entry.review);
      ['stateBefore', 'beforeDescription'].forEach(function (key) {
        if (prev.review[key] && !entry.review[key]) merged.review[key] = prev.review[key];
      });
      if (prev.review.stateAfter && !entry.review.stateAfter) merged.review.stateAfter = prev.review.stateAfter;
    }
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
    state.log.stateHistory = state.stateHistory;
    state.log.latestStates = state.latestStates;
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
    state.stateHistory = log.stateHistory || Object.create(null);
    state.latestStates = log.latestStates || Object.create(null);
    state.irregularities = log.irregularities || Object.create(null);
    state.entries.forEach(function (e, index) {
      if (e && !e._order) e._order = index + 1;
      if (e && e.review && e.review.runsAtRiskCount > 0) e.warned = true;
    });
    /* Restored rows were not observed live: pre-mark runs-at-risk rows so the
     * warning state stays visible but the chime does not fire on restore. */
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

  function fetchGame(game, options) {
    options = options || {};
    var pk = game.gamePk;
    var requestSeq = (state.fetchSeqByPk[pk] || 0) + 1;
    state.fetchSeqByPk[pk] = requestSeq;
    var prevCount = state.absFetchedRevCount[pk];
    var status = (game.status && game.status.abstractGameState) || '';
    var now = Date.now();
    var counterDue = state.counterNextDue[pk] || 0;
    var shouldFetchCounters = options.forceCounters || prevCount === undefined || now >= counterDue;
    if (shouldFetchCounters) state.counterNextDue[pk] = now + COUNTER_REFRESH_MS;
    var pbpPromise = MLB.playByPlay(pk, { fields: PLAYBYPLAY_FIELDS, retries: 0 });
    var countersPromise = shouldFetchCounters
      ? MLB.gameFeed(pk, { fields: COUNTERS_FIELDS, retries: 0 }).catch(function () { return null; })
      : Promise.resolve(null);
    return Promise.all([pbpPromise, countersPromise])
      .then(function (parts) {
        return { game: game, payload: parts[0], countersPayload: parts[1], requestSeq: requestSeq };
      })
      .catch(function (err) {
        return { game: game, payload: null, countersPayload: null, requestSeq: requestSeq, error: err };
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

  function ingestGame(result, expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    if (result && result.game && result.requestSeq &&
        result.requestSeq !== state.fetchSeqByPk[result.game.gamePk]) return;
    if (!result || !result.payload) {
      if (result && result.error && !(result.error && result.error.quiet)) {
        state.scanError = result.error;
      }
      return;
    }
    var game = result.game;
    var observedAt = Date.now();
    var plays = Reviews.playsOf(result.payload);
    var teams = teamsOf(game);
    var meta = { gamePk: game.gamePk, teams: teams, feed: result.payload };
    recordGameState(game.gamePk, result.payload, observedAt);

    /* ---- reviews */
    var reviews = Reviews.extractReviews(plays, meta);
    reviews.forEach(function (review) {
      var statusPlaceholder = state.entries.find(function (entry) {
        return entry && entry.statusOnly && entry.gamePk === game.gamePk &&
          entry.review && entry.review.code === review.code;
      });
      var statusAlerted = !!statusPlaceholder;
      if (statusPlaceholder) {
        state.entries = state.entries.filter(function (entry) { return entry !== statusPlaceholder; });
      }
      var existing = state.entries.find(function (e) { return e.id === review.id; });
      var previousReview = existing && existing.review ? existing.review : null;
      var before = existing && existing.scoreTracker && existing.scoreTracker.before ? existing.scoreTracker.before : null;
      var beforeState = previousReview && previousReview.stateBefore ? previousReview.stateBefore : null;
      var afterState = previousReview && previousReview.stateAfter ? previousReview.stateAfter : null;

      if (review.inProgress && !beforeState) {
        beforeState = review.state ? Object.assign({}, review.state, {
          description: review.state.description || review.description || '',
        }) : null;
      }
      if (!review.inProgress && review.state) {
        afterState = Object.assign({}, review.state, {
          description: review.state.description || review.description || '',
        });
      }
      review.stateBefore = beforeState;
      review.stateAfter = afterState;
      review.beforeDescription = previousReview && previousReview.beforeDescription
        ? previousReview.beforeDescription
        : (review.inProgress ? review.description : null);
      review.afterDescription = !review.inProgress ? review.description :
        (previousReview && previousReview.afterDescription ? previousReview.afterDescription : null);

      var scoreTracker = {
        before: before,
        possible: null,
        actual: existing && existing.scoreTracker && existing.scoreTracker.actual ? existing.scoreTracker.actual : null,
      };

      if (review.inProgress) {
        /* Call-on-field score while the review is still open = the score the
         * review is deciding on.  Taken from the official linescore/result. */
        scoreTracker.before = review.score || before;
      } else {
        scoreTracker.actual = review.scoreAfter || scoreTracker.actual || null;
        if (!scoreTracker.before) {
          /* Retain the verification note in the persisted irregularity log,
           * but do not put this retrieval-context sentence in the user-facing
           * score tracker. */
          noteIrregularity(game.gamePk, 'Before-review score was not observed for ' + review.id + ' (page opened after the ruling).');
        }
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
      if (isNew && !review.isABS && !statusAlerted) chime('review');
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
          eventTimestamp: row.eventTimestamp,
          eventTimeMs: row.eventTimeMs,
          eventTimeSource: row.eventTimeSource,
          eventSequence: row.eventSequence,
          stateBefore: row.state || null,
          stateAfter: null,
        },
        eventTimestamp: row.eventTimestamp,
        eventTimeMs: row.eventTimeMs,
        eventTimeSource: row.eventTimeSource,
        eventSequence: row.eventSequence,
      });
      if (isNewPending) chime('pending');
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
          eventTimestamp: change.eventTimestamp,
          eventTimeMs: change.eventTimeMs,
          eventTimeSource: change.eventTimeSource,
          eventSequence: change.eventSequence,
          stateBefore: change.stateBefore || null,
          stateAfter: change.stateAfter || null,
        },
        eventTimestamp: change.eventTimestamp,
        eventTimeMs: change.eventTimeMs,
        eventTimeSource: change.eventTimeSource,
        eventSequence: change.eventSequence,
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
    diff.vanished.forEach(function (gone) {
      noteIrregularity(game.gamePk, 'Play ' + gone.atBatIndex + ' (' + gone.inningLabel +
        ') disappeared from the payload after being observed — flagged, not corrected.');
    });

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

  function scan() {
    if (state.scanning) return;
    if (document.hidden) { scheduleScan(1000); return; }
    var scanSeq = state.dateSeq;
    var scanDate = state.date;
    state.scanning = true;
    state.nextScanAt = Date.now() + SCAN_MS;

    MLB.schedule(scanDate, { ttl: 0, retries: 0 })
      .then(function (payload) {
        if (scanSeq !== state.dateSeq || scanDate !== state.date) return null;
        state.games = flattenGames(payload);
        var now = Date.now();
        var due = state.games.filter(function (g) { return shouldFetch(g, now); });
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

  function ingestStatusReview(game, review) {
    if (!game || !review) return false;
    var teams = teamsOf(game);
    var statusId = game.gamePk + ':status-review:' + review.code;
    var existing = state.entries.find(function (entry) { return entry.id === statusId; });
    var isNew = upsertEntry({
      id: statusId,
      kind: 'review',
      gamePk: game.gamePk,
      matchupLabel: UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home),
      teams: teams,
      statusOnly: true,
      review: {
        code: review.code,
        family: review.family,
        typeLabel: review.typeLabel,
        reason: review.reason,
        isABS: review.isABS,
        isBoundary: review.isBoundary,
        inningLabel: '',
        challengerSide: 'unknown',
        challenger: 'Not specified in payload',
        challengerRole: null,
        inProgress: true,
        isOverturned: null,
        outcome: 'Under review',
        description: review.detailedState || review.reason || 'Official game status reports a review in progress.',
        batter: { name: '' },
        pitcher: { name: '' },
        runsAtRiskCount: 0,
        eventTimestamp: null,
        eventTimeMs: null,
        eventTimeSource: null,
        eventSequence: null,
        stateBefore: null,
        stateAfter: null,
      },
    });
    if (isNew && !review.isABS) chime('status-review');
    return isNew || !!existing;
  }

  function settleStatusPlaceholder(gamePk, code) {
    var id = gamePk + ':status-review:' + code;
    var entry = state.entries.find(function (candidate) { return candidate.id === id; });
    if (!entry || !entry.statusOnly) return;
    entry.review.inProgress = false;
    entry.review.outcome = 'Details not published';
    entry.review.description = 'The official status review ended before matching play details were published.';
    entry.lastSeen = Date.now();
  }

  /* 125 ms official status sweep: catches a review the moment MLB flips it. */
  function sweep() {
    if (document.hidden || state.statusSweepInFlight) return;
    var sweepSeq = state.dateSeq;
    var sweepDate = state.date;
    if (!state.games.some(function (g) { return g.status && g.status.abstractGameState === 'Live'; })) return;
    state.statusSweepInFlight = true;
    MLB.slateStatus(sweepDate).then(function (payload) {
      if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
      var games = flattenGames(payload);
      games.forEach(function (g) {
        var review = Reviews.statusReview(g.status);
        var prev = state.statusByPk[g.gamePk];
        var nextKey = review ? review.code + '|' + review.reason : '';
        if (prev !== nextKey) {
          state.statusByPk[g.gamePk] = nextKey;
          if (!review && prev) {
            var previousCode = String(prev).split('|')[0];
            settleStatusPlaceholder(g.gamePk, previousCode);
          }
          if (review) {
            ingestStatusReview(g, review);
            /* Out-of-band fetch: don't wait for the current scan to finish. */
            fetchGame(g, { forceCounters: true }).then(function (result) {
              if (sweepSeq !== state.dateSeq || sweepDate !== state.date) return;
              ingestGame(result, sweepSeq, sweepDate);
              persist(sweepSeq, sweepDate);
              renderIfChanged();
              updateChrome();
            });
          }
        }
      });
    }).catch(function () { /* the scan owns error reporting */ })
      .then(function () { state.statusSweepInFlight = false; });
  }

  /* ------------------------------------------------------------- sound/notify */

  var audioCtx = null;

  function chime(reason) {
    if (!state.soundOn) return;
    var now = Date.now();
    if (now - state.lastChimeAt < SOUND_COOLDOWN_MS) return;
    state.lastChimeAt = now;
    try {
      var Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();
      var t0 = audioCtx.currentTime;
      var master = audioCtx.createGain();
      master.gain.value = 0.0001;
      master.connect(audioCtx.destination);
      master.gain.exponentialRampToValueAtTime(0.22, t0 + 0.05);
      /* A soft ~2.6 second tail keeps the alert pleasant over a full season
       * without requiring an audio asset or a network request. */
      master.gain.exponentialRampToValueAtTime(0.0001, t0 + 2.6);

      var echo = audioCtx.createDelay(0.8);
      echo.delayTime.value = 0.22;
      var echoGain = audioCtx.createGain();
      echoGain.gain.value = 0.28;
      master.connect(echo);
      echo.connect(echoGain);
      echoGain.connect(audioCtx.destination);

      function drop(at, freq, dur) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, at);
        osc.frequency.exponentialRampToValueAtTime(freq * 0.9, at + dur);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.6, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        osc.connect(gain);
        gain.connect(master);
        osc.start(at);
        osc.stop(at + dur + 0.05);
      }

      drop(t0 + 0.0, 1180, 0.18);
      drop(t0 + 0.16, 880, 0.22);
      drop(t0 + 0.34, 1320, 0.3);
      drop(t0 + 0.52, 660, 1.2);
      drop(t0 + 0.58, 990, 1.35);
    } catch (e) { /* audio is a nicety, never a failure path */ }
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

  function visibleEntries() {
    return state.entries.filter(function (e) { return entryMatches(e, state.filter); })
      .sort(function (a, b) {
        var at = eventTimeForEntry(a);
        var bt = eventTimeForEntry(b);
        if (at.ms !== null && bt.ms !== null && at.ms !== bt.ms) return bt.ms - at.ms;
        var as = a.eventSequence !== undefined && a.eventSequence !== null ? Number(a.eventSequence) : Number(a.review && a.review.eventSequence);
        var bs = b.eventSequence !== undefined && b.eventSequence !== null ? Number(b.eventSequence) : Number(b.review && b.review.eventSequence);
        if (isFinite(as) && isFinite(bs) && as !== bs) return bs - as;
        if (at.ms !== null && bt.ms === null) return -1;
        if (at.ms === null && bt.ms !== null) return 1;
        /* _order is assigned once, on first observation.  It is a stable
         * tie-breaker only; retrieval time never changes the feed order. */
        return (Number(b._order) || 0) - (Number(a._order) || 0);
      });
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

  function renderOfficialLog() {
    var panel = $('official-log-panel');
    var list = $('official-log-list');
    if (!panel || !list) return;
    var rows = state.entries.filter(function (entry) {
      return entry && (entry.kind === 'pending' || entry.kind === 'scoring_change');
    }).sort(function (a, b) {
      var at = eventTimeForEntry(a).ms;
      var bt = eventTimeForEntry(b).ms;
      if (at !== null && bt !== null && at !== bt) return bt - at;
      var as = a.eventSequence !== undefined && a.eventSequence !== null ? Number(a.eventSequence) : Number(a.review && a.review.eventSequence);
      var bs = b.eventSequence !== undefined && b.eventSequence !== null ? Number(b.eventSequence) : Number(b.review && b.review.eventSequence);
      if (isFinite(as) && isFinite(bs) && as !== bs) return bs - as;
      if (at !== null && bt === null) return -1;
      if (at === null && bt !== null) return 1;
      return (Number(b._order) || 0) - (Number(a._order) || 0);
    });
    var pendingCount = rows.filter(function (entry) { return entry.kind === 'pending'; }).length;
    var changeCount = rows.filter(function (entry) { return entry.kind === 'scoring_change'; }).length;
    var summary = $('official-log-summary');
    if (summary) summary.textContent = pendingCount + ' pending · ' + changeCount + ' scoring change' + (changeCount === 1 ? '' : 's');
    if (!rows.length) {
      panel.classList.add('is-empty');
      list.innerHTML = '<div class="official-log-empty">No official-scorer pending rulings or scoring changes have been observed for this date.</div>';
      return;
    }
    panel.classList.remove('is-empty');
    list.innerHTML = rows.map(function (entry) {
      var time = formatEventTime(entry);
      var source = 'https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay';
      var title = entry.kind === 'pending' ? 'Official Scorer Ruling Pending' : 'Official Scoring Change';
      var details = '';
      if (entry.kind === 'pending') {
        details = (entry.pending && entry.pending.description) || (entry.review && entry.review.description) || '';
      } else if (entry.change) {
        details = 'Initial: ' + ((entry.change.from && entry.change.from.description) || '') +
          ' · Final: ' + ((entry.change.to && entry.change.to.description) || '');
      }
      var stateAfter = stateForEntry(entry, 'stateAfter');
      var score = stateAfter && stateAfter.score ? stateAfter.score :
        (entry.change && entry.change.scoreAfter ? entry.change.scoreAfter : null);
      return '<article class="official-log-row">' +
        '<div class="official-log-row-head"><strong>' + UI.esc(title) + '</strong>' +
        '<span>' + UI.esc(entry.matchupLabel || '') + '</span>' +
        '<span>' + UI.esc(time) + '</span>' +
        '<a href="' + source + '" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a></div>' +
        '<div class="official-log-detail">' + UI.esc(details || 'Official wording not published in this payload.') + '</div>' +
        (score && score.away !== null && score.home !== null
          ? '<div class="official-log-score">Official score after event: ' + UI.esc(score.away) + '–' + UI.esc(score.home) + '</div>' : '') +
        (entry.kind === 'scoring_change'
          ? '<div class="official-log-note">Attribution not published in the StatsAPI payload; review the official scoring-change record.</div>' : '') +
      '</article>';
    }).join('');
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

  function stateCaptureLine(label, snapshot) {
    if (!snapshot) return '';
    var bits = [];
    if (snapshot.score && snapshot.score.away !== null && snapshot.score.home !== null) {
      bits.push('score ' + snapshot.score.away + '–' + snapshot.score.home);
    }
    if (snapshot.inning) bits.push((snapshot.halfInning === 'top' ? 'Top ' : snapshot.halfInning === 'bottom' ? 'Bot ' : '') + snapshot.inning);
    var count = snapshot.count || {};
    if (count.balls !== null && count.balls !== undefined && count.strikes !== null && count.strikes !== undefined) {
      bits.push('count ' + count.balls + '-' + count.strikes);
    }
    if (count.outs !== null && count.outs !== undefined) bits.push(count.outs + ' out' + (count.outs === 1 ? '' : 's'));
    if (snapshot.batter && snapshot.batter.name) bits.push('batter ' + snapshot.batter.name);
    if (snapshot.pitcher && snapshot.pitcher.name) bits.push('pitcher ' + snapshot.pitcher.name);
    if (snapshot.runners && snapshot.runners.length) {
      bits.push('runners ' + snapshot.runners.map(function (runner) {
        var path = (runner.start || '—') + '→' + (runner.end || '—');
        return (runner.name ? runner.name + ' ' : '') + path + (runner.isOut ? ' out' : '');
      }).join('; '));
    }
    var timestamp = snapshot.eventTimestamp ? ' · ' + formatEventTime({ eventTimestamp: snapshot.eventTimestamp, eventTimeMs: snapshot.eventTimeMs }) : '';
    var wording = snapshot.description ? ' — ' + snapshot.description : '';
    return '<div class="state-capture-line"><b>' + UI.esc(label) + '</b>' +
      (bits.length ? ': ' + UI.esc(bits.join(' · ')) : '') + UI.esc(timestamp) + UI.esc(wording) + '</div>';
  }

  function stateCaptureHtml(entry) {
    var before = stateForEntry(entry, 'stateBefore');
    var after = stateForEntry(entry, 'stateAfter');
    if (!before && !after) return '';
    return '<details class="state-capture"><summary>Official game state captured</summary>' +
      stateCaptureLine('Before', before) + stateCaptureLine('After', after) + '</details>';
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
        /* An unobserved pre-ruling score is an audit finding, not a tracker
         * value.  Leave it out rather than displaying retrieval-context bloat
         * or implying a score that the payload cannot confirm. */
        (tracker.before ? scoreLine('Before review', tracker.before) : '') +
        (tracker.possible ? scoreLine('Possible after (conditional)', tracker.possible)
          : (r.isBoundary && !(r.runsAtRiskCount > 0)
            /* README: "A boundary review with no currently credited run says
             * 'score impact pending' and does not invent an alternate score." */
            ? '<dt>Possible after (conditional)</dt><dd>score impact pending</dd>'
            : '')) +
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
        (entry.change.scoreAfter && entry.change.scoreAfter.away !== null && entry.change.scoreAfter.home !== null
          ? '<div class="feed-sub">Official score after the play: ' +
            UI.esc(entry.change.scoreAfter.away) + '–' + UI.esc(entry.change.scoreAfter.home) + '</div>' : '') +
        '<div class="feed-irregular">' + UI.esc(entry.change.attribution || entry.change.attributionNote || 'Attribution not published in the StatsAPI payload.') + '</div>';
    }

    var pendingHtml = '';
    if (entry.kind === 'pending' && entry.pending) {
      pendingHtml = entry.pending.description
        ? '<div class="feed-sub">' + UI.esc(entry.pending.description) + '</div>' : '';
    }

    /* Irregularity notes that name this entry's id belong on this row only —
     * never repeat a game's first note on every row. Game-level notes (no
     * entry id) render once as flagged rows in renderList. */
    var irregularity = '';
    (state.irregularities[entry.gamePk] || []).some(function (n) {
      /* This is retained in the persisted audit log, but the page-open-after-
       * ruling note is retrieval context rather than a tracker value. */
      if (n.indexOf('Before-review score was not observed') === 0) return false;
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
          '<span class="event-time"' + (!eventTimeForEntry(entry).timestamp ? ' title="MLB did not publish an event timestamp in this payload"' : '') + '>' + UI.esc(formatEventTime(entry)) + '</span>' +
          '<a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a>' +
        '</div>' +
        '<div class="feed-title">' + UI.esc((r.batter && r.batter.name) || '') +
          (r.pitcher && r.pitcher.name ? ' vs ' + UI.esc(r.pitcher.name) : '') + '</div>' +
        (r.description ? '<div class="feed-sub">' + UI.esc(r.description) + '</div>' : '') +
        absLine + changeHtml + pendingHtml +
        (trackerHtml ? trackerHtml : '') +
        stateCaptureHtml(entry) +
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
      var event = eventTimeForEntry(e);
      var beforeState = stateForEntry(e, 'stateBefore');
      var afterState = stateForEntry(e, 'stateAfter');
      return [e.id, event.timestamp || '', e.eventSequence || (e.review && e.review.eventSequence) || '',
        e.review && e.review.outcome, e.review && e.review.inProgress,
        e.kind, e.change && e.change.from && e.change.from.eventType, e.change && e.change.to && e.change.to.eventType,
        e.scoreTracker && e.scoreTracker.actual ? e.scoreTracker.actual.away + '-' + e.scoreTracker.actual.home : '',
        e.scoreTracker && e.scoreTracker.before ? e.scoreTracker.before.away + '-' + e.scoreTracker.before.home : '',
        beforeState && beforeState.eventTimestamp, beforeState && beforeState.description,
        afterState && afterState.eventTimestamp, afterState && afterState.description,
        afterState && afterState.score ? afterState.score.away + '-' + afterState.score.home : ''].join(':');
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
    renderOfficialLog();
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
    state.irregularities = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.statusByPk = Object.create(null);
    state.counterCache = Object.create(null);
    state.counterNextDue = Object.create(null);
    state.absFetchedRevCount = Object.create(null);
    state.fetchSeqByPk = Object.create(null);
    state.statusSweepInFlight = false;
    state.stateHistory = Object.create(null);
    state.latestStates = Object.create(null);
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

  function toggleSound() {
    state.soundOn = !state.soundOn;
    savePref('sound', state.soundOn);
    var btn = $('sound-toggle-btn');
    if (btn) {
      btn.textContent = state.soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      btn.classList.toggle('btn-on', state.soundOn);
    }
    if (state.soundOn) chime('preview');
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
    toggleNotify: toggleNotify,
    scan: scan,
    state: state,
    SCAN_MS: SCAN_MS,
    STATUS_SWEEP_MS: STATUS_SWEEP_MS,
    FETCH_CONCURRENCY: FETCH_CONCURRENCY,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
