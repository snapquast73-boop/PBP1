/* ============================================================================
 * scoring-log.js — the OFFICIAL SCORING LOG (scoring-log.html)
 *
 * A section of its own, deliberately separate from the alert feed.
 *
 * What it records
 *   - OFFICIAL SCORER RULING PENDING — plays whose eventType is
 *     `os_ruling_pending_primary` / `os_ruling_pending_prior`, i.e. an at-bat
 *     that has NOT been scored yet.  Source of the codes:
 *     GET /api/v1/eventTypes, description "Official Scorer Ruling Pending".
 *   - OFFICIAL SCORING CHANGE — a completed play whose official
 *     classification changed between two observations (a hit charged as an
 *     error, an error charged as a hit, an out changed to a hit, a single
 *     changed to a double, and so on).  The StatsAPI publishes no marker for
 *     these, so they are found by diffing each completed play's official
 *     classification on every poll and keeping both the wording that was seen
 *     before and the wording in force after.
 *
 * Each record keeps, verbatim from the payload:
 *   official wording before · official wording after · score before · score
 *   after · outs · count · batter · pitcher · inning · the official time the
 *   PLAY happened · the moment this page first observed the record.
 *
 * Why it is separate
 *   It has its own poll loop, its own storage key namespace and its own error
 *   surface.  Nothing here can stop, slow or throw inside the Replay Feed: a
 *   failure in this module sets this page's status line and nothing else.
 *
 * Persistence across refreshes
 *   1. localStorage (`mlbp.scoringlog.<date>`, one log per date) — always
 *      present, survives a refresh or a browser restart.
 *   2. the optional shared server store (`POST /api/scoring-log`,
 *      `GET /api/scoring-log?date=`, SSE tail at `/api/scoring-log/stream`,
 *      all in server.mjs) — so a record observed by one browser shows up in
 *      every browser.  On static GitHub Pages the endpoints simply do not
 *      exist and layer 1 keeps working; the page says which layer is live.
 *
 * Records are append-only: an existing id is merged field-by-field and never
 * removed, and a `pending` record keeps its first-observed wording even after
 * the ruling lands.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;
  var UI = global.UI;
  var Reviews = global.Reviews;

  /* Poll cadence: the scoring log watches the same games the feed does, but on
   * its own timer so its traffic and its latency are independent. */
  var SCAN_MS = 5000;
  var LIVE_SCAN_MS = 2000;
  var FETCH_CONCURRENCY = 4;
  var KEY_PREFIX = 'mlbp.scoringlog.';
  var KEEP_DATES = 14;
  var MAX_RECORDS = 2000;

  var PLAY_FIELDS = 'allPlays,about,atBatIndex,startTime,endTime,isComplete,inning,halfInning,result,eventType,' +
    'description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,matchup,batter,pitcher,fullName,id,' +
    'playEvents,index,isPitch,details,call,runners,isScoringEvent,playIndex,movement';

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    games: [],
    records: [],
    snapshots: Object.create(null),
    scanning: false,
    scanError: null,
    serverAvailable: null,
    lastScanAt: 0,
    lastRenderSignature: '',
    timer: null,
    nextScanAt: 0,
    filter: 'all',
    source: 'local',
  };

  function $(id) { return document.getElementById(id); }

  function statusLine(text, isError) {
    var el = $('status-line');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }

  /* ------------------------------------------------------------- persistence */

  function storageGet(key) {
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { global.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  function emptyLog(date) {
    return { v: 1, date: date, savedAt: 0, records: [] };
  }

  function normalizeLog(raw, date) {
    if (!raw || typeof raw !== 'object') return emptyLog(date);
    var records = Array.isArray(raw.records) ? raw.records.filter(function (r) {
      return r && r.id && r.kind;
    }) : [];
    return {
      v: 1,
      date: date,
      savedAt: Number(raw.savedAt) || 0,
      records: records.slice(-MAX_RECORDS),
    };
  }

  function readIndex() {
    try {
      var parsed = JSON.parse(storageGet(KEY_PREFIX + 'index') || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  }

  function writeIndex(dates) {
    var sorted = dates.slice().sort();
    while (sorted.length > KEEP_DATES) {
      var drop = sorted.shift();
      try { global.localStorage.removeItem(KEY_PREFIX + drop); } catch (e) { /* ignore */ }
    }
    storageSet(KEY_PREFIX + 'index', JSON.stringify(sorted));
  }

  function saveLocal(date, log) {
    var ok = storageSet(KEY_PREFIX + date, JSON.stringify(log));
    if (ok) {
      var index = readIndex();
      if (index.indexOf(date) === -1) { index.push(date); writeIndex(index); }
    }
    return ok;
  }

  function loadLocal(date) {
    var raw = storageGet(KEY_PREFIX + date);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1) return null;
      return normalizeLog(parsed, date);
    } catch (e) {
      global.console && global.console.warn && global.console.warn('[scoring-log] dropping malformed local log for ' + date);
      return null;
    }
  }

  function isStaticHost() {
    var host = (global.location && global.location.hostname) || '';
    return /\.github\.io$/i.test(host);
  }

  function loadServer(date) {
    if (isStaticHost() || typeof global.fetch !== 'function') {
      state.serverAvailable = false;
      return Promise.resolve(null);
    }
    return global.fetch('/api/scoring-log?date=' + encodeURIComponent(date), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        state.serverAvailable = true;
        return res.json();
      })
      .then(function (data) { return data ? normalizeLog(data, date) : null; })
      .catch(function () {
        state.serverAvailable = false;
        return null;
      });
  }

  function postServer(date, log) {
    if (isStaticHost() || state.serverAvailable === false || typeof global.fetch !== 'function') return;
    try {
      global.fetch('/api/scoring-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(log),
      }).then(function (res) {
        state.serverAvailable = !!res.ok;
      }).catch(function () { state.serverAvailable = false; });
    } catch (e) { /* ignore */ }
  }

  /* Merge two logs, keeping every record and the FIRST value of each field
   * (a record is append-only: later polls may fill blanks, never rewrite what
   * was already observed). */
  function mergeLogs(base, add) {
    var byId = Object.create(null);
    var order = [];
    function take(rec) {
      if (!rec || !rec.id) return;
      if (!byId[rec.id]) { byId[rec.id] = rec; order.push(rec.id); return; }
      var prev = byId[rec.id];
      var merged = Object.assign({}, rec, prev);
      /* Only fill fields that were empty before. */
      Object.keys(rec).forEach(function (k) {
        if (merged[k] === null || merged[k] === undefined || merged[k] === '') merged[k] = rec[k];
      });
      merged.firstObservedAt = Math.min(Number(prev.firstObservedAt) || Infinity, Number(rec.firstObservedAt) || Infinity);
      if (!isFinite(merged.firstObservedAt)) merged.firstObservedAt = Date.now();
      merged.lastObservedAt = Math.max(Number(prev.lastObservedAt) || 0, Number(rec.lastObservedAt) || 0);
      byId[rec.id] = merged;
    }
    ((base && base.records) || []).forEach(take);
    ((add && add.records) || []).forEach(take);
    return {
      v: 1,
      date: (base && base.date) || (add && add.date),
      savedAt: Date.now(),
      records: order.map(function (id) { return byId[id]; })
        .sort(function (a, b) { return (Number(a.firstObservedAt) || 0) - (Number(b.firstObservedAt) || 0); })
        .slice(-MAX_RECORDS),
    };
  }

  function persist() {
    var log = { v: 1, date: state.date, savedAt: Date.now(), records: state.records.slice(-MAX_RECORDS) };
    saveLocal(state.date, log);
    postServer(state.date, log);
  }

  /* ------------------------------------------------------------------ capture */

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

  function addRecord(record) {
    if (!record || !record.id) return false;
    var existing = null;
    for (var i = 0; i < state.records.length; i += 1) {
      if (state.records[i].id === record.id) { existing = state.records[i]; break; }
    }
    if (!existing) {
      record.firstObservedAt = record.firstObservedAt || Date.now();
      record.lastObservedAt = Date.now();
      state.records.push(record);
      if (state.records.length > MAX_RECORDS) state.records = state.records.slice(-MAX_RECORDS);
      return true;
    }
    /* Fill only blanks; never rewrite an observation.  A pending record that
     * has since been ruled keeps its "pending" wording for the log. */
    Object.keys(record).forEach(function (key) {
      if (existing[key] === null || existing[key] === undefined || existing[key] === '') {
        existing[key] = record[key];
      }
    });
    existing.lastObservedAt = Date.now();
    return false;
  }

  function captureGame(game, payload) {
    var plays = Reviews.playsOf(payload);
    var teams = teamsOf(game);
    var matchup = UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home);

    /* ---- pending rulings: an at-bat that is not scored yet */
    Reviews.pendingRulings(plays, { gamePk: game.gamePk, teams: teams, feed: payload }).forEach(function (row) {
      addRecord({
        id: game.gamePk + ':' + row.atBatIndex + ':pending',
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: matchup,
        inningLabel: row.inningLabel,
        atBatIndex: row.atBatIndex,
        eventType: row.eventType,
        wordingBefore: row.description,
        wordingAfter: '',
        scoreBefore: row.stateBefore ? row.stateBefore.score : null,
        scoreBeforeBasis: row.stateBefore ? row.stateBefore.basis : '',
        scoreAfter: row.stateAfter ? row.stateAfter.score : null,
        scoreAfterBasis: row.stateAfter ? row.stateAfter.basis : '',
        outs: row.state ? row.state.outs : null,
        balls: row.state ? row.state.balls : null,
        strikes: row.state ? row.state.strikes : null,
        batter: row.batter,
        pitcher: row.pitcher,
        eventTimeIso: row.eventTime ? row.eventTime.iso : null,
        eventTimeBasis: row.eventTime ? row.eventTime.basis : '',
        eventTimeField: row.eventTime ? row.eventTime.field : '',
        source: row.source,
      });
    });

    /* ---- official scoring changes: classification diff per completed play */
    var fresh = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
    var diff = Reviews.diffSnapshots(previous, fresh);
    state.snapshots[game.gamePk] = fresh;

    diff.changes.forEach(function (change) {
      addRecord({
        id: game.gamePk + ':' + change.atBatIndex + ':change',
        kind: 'change',
        gamePk: game.gamePk,
        matchupLabel: matchup,
        inningLabel: change.inningLabel,
        atBatIndex: change.atBatIndex,
        eventTypeBefore: change.from.eventType,
        eventTypeAfter: change.to.eventType,
        wordingBefore: change.from.description,
        wordingAfter: change.to.description,
        scoreBefore: change.scoreBefore,
        scoreBeforeBasis: 'result.awayScore/homeScore at the previous observation',
        scoreAfter: change.scoreAfter,
        scoreAfterBasis: 'result.awayScore/homeScore now',
        outs: change.to.outs,
        balls: null,
        strikes: null,
        batter: change.batter,
        pitcher: '',
        eventTimeIso: change.playEndTime,
        eventTimeBasis: change.playEndTime ? 'play end' : '',
        eventTimeField: change.playEndTime ? 'about.endTime' : '',
        source: 'GET /api/v1/game/{gamePk}/playByPlay — result.eventType / result.isOut / count.outs diffed between polls',
      });
    });

    /* ---- observed-but-not-changed rulings: a pending record whose play has
     * since been scored is closed out with the wording now in force. */
    diff.vanished.forEach(function (gone) {
      addRecord({
        id: game.gamePk + ':' + gone.atBatIndex + ':vanished',
        kind: 'review-note',
        gamePk: game.gamePk,
        matchupLabel: matchup,
        inningLabel: gone.inningLabel,
        atBatIndex: gone.atBatIndex,
        eventType: gone.eventType,
        wordingBefore: gone.description,
        wordingAfter: '',
        scoreBefore: null,
        scoreAfter: { away: gone.awayScore, home: gone.homeScore },
        batter: gone.batter,
        eventTimeIso: gone.playEndTime,
        eventTimeBasis: gone.playEndTime ? 'play end' : '',
        eventTimeField: gone.playEndTime ? 'about.endTime' : '',
        source: 'GET /api/v1/game/{gamePk}/playByPlay — play no longer present in the payload after being observed',
      });
    });
  }

  /* ------------------------------------------------------------------- scan */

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
          worker(item).then(function () { active -= 1; next(); });
        }
      }
      next();
    });
  }

  function scan() {
    if (state.scanning) return;
    if (global.document.hidden) { schedule(SCAN_MS); return; }
    var seq = state.dateSeq;
    var date = state.date;
    state.scanning = true;

    MLB.schedule(date, { ttl: 0, retries: 0 })
      .then(function (payload) {
        if (seq !== state.dateSeq || date !== state.date) return null;
        state.games = flattenGames(payload);
        state.scanError = null;
        /* Only games that are live or recently final can produce a ruling. */
        var wanted = state.games.filter(function (g) {
          var s = (g.status && g.status.abstractGameState) || '';
          return s === 'Live' || s === 'Final';
        });
        return runLimited(wanted, FETCH_CONCURRENCY, function (game) {
          return MLB.playByPlay(game.gamePk, { fields: PLAY_FIELDS, retries: 0 })
            .then(function (pbp) {
              if (seq !== state.dateSeq || date !== state.date) return;
              if (pbp) captureGame(game, pbp);
            })
            .catch(function () { /* a single game's failure is not the log's failure */ });
        });
      })
      .then(function () {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.lastScanAt = Date.now();
        persist();
        renderIfChanged();
      })
      .catch(function (err) {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.scanError = err;
      })
      .then(function () {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.scanning = false;
        updateChrome();
        schedule(liveCount() ? LIVE_SCAN_MS : SCAN_MS);
      });
  }

  function liveCount() {
    return state.games.filter(function (g) { return g.status && g.status.abstractGameState === 'Live'; }).length;
  }

  function schedule(delay) {
    clearTimeout(state.timer);
    state.nextScanAt = Date.now() + delay;
    state.timer = setTimeout(scan, delay);
  }

  /* ---------------------------------------------------------------- rendering */

  function shownRecords() {
    var rows = state.records.slice();
    if (state.filter === 'pending') rows = rows.filter(function (r) { return r.kind === 'pending'; });
    if (state.filter === 'change') rows = rows.filter(function (r) { return r.kind === 'change'; });
    if (state.filter === 'notes') rows = rows.filter(function (r) { return r.kind === 'review-note'; });
    /* Newest first, by the official time of the play; records with no official
     * time fall to the bottom in first-observed order. */
    return rows.sort(function (a, b) {
      var am = a.eventTimeIso ? Date.parse(a.eventTimeIso) : NaN;
      var bm = b.eventTimeIso ? Date.parse(b.eventTimeIso) : NaN;
      if (!isNaN(am) && !isNaN(bm) && am !== bm) return bm - am;
      if (!isNaN(am) && isNaN(bm)) return -1;
      if (isNaN(am) && !isNaN(bm)) return 1;
      return (Number(b.firstObservedAt) || 0) - (Number(a.firstObservedAt) || 0);
    });
  }

  function scoreText(score) {
    if (!score || typeof score.away !== 'number' || typeof score.home !== 'number') {
      return '<span class="state-missing">not published</span>';
    }
    return UI.esc(score.away + '–' + score.home);
  }

  function rowHtml(record) {
    var kindLabel = record.kind === 'pending' ? '📝 Official Scorer Ruling Pending'
      : record.kind === 'change' ? '✏️ Official Scoring Change'
      : '⚠️ Play vanished from payload';
    var timeCell = record.eventTimeIso
      ? '<span title="' + UI.esc(MLB.eventTimeIso(record.eventTimeIso)) + '">' +
        UI.esc(MLB.formatEventTime(record.eventTimeIso, { date: true })) + '</span>' +
        (record.eventTimeField ? '<div class="log-cell-note">' + UI.esc(record.eventTimeField) + ' · ' + UI.esc(record.eventTimeBasis) + '</div>' : '')
      : '<span class="state-missing">not published</span>';
    var observedCell = record.firstObservedAt
      ? UI.esc(MLB.formatEventTime(new Date(record.firstObservedAt).toISOString(), { date: true }))
      : '<span class="state-missing">—</span>';

    return '<tr>' +
      '<td class="log-kind">' + kindLabel + '</td>' +
      '<td><a href="game.html?gamePk=' + encodeURIComponent(record.gamePk) + '&date=' + encodeURIComponent(state.date) + '">' +
        UI.esc(record.matchupLabel || '') + '</a><div class="log-cell-note">' + UI.esc(record.inningLabel || '') +
        (record.eventType || record.eventTypeAfter ? ' · <code>' + UI.esc(record.eventType || record.eventTypeAfter) + '</code>' : '') + '</div></td>' +
      '<td>' + timeCell + '</td>' +
      '<td class="wrap">' + (record.wordingBefore ? UI.esc(record.wordingBefore) : '<span class="state-missing">not published</span>') + '</td>' +
      '<td class="wrap">' + (record.wordingAfter ? UI.esc(record.wordingAfter) : '<span class="state-missing">not yet published</span>') + '</td>' +
      '<td>' + scoreText(record.scoreBefore) + (record.scoreBeforeBasis ? '<div class="log-cell-note">' + UI.esc(record.scoreBeforeBasis) + '</div>' : '') + '</td>' +
      '<td>' + scoreText(record.scoreAfter) + (record.scoreAfterBasis ? '<div class="log-cell-note">' + UI.esc(record.scoreAfterBasis) + '</div>' : '') + '</td>' +
      '<td>' + (record.outs === null || record.outs === undefined ? '<span class="state-missing">—</span>' : UI.esc(record.outs)) + '</td>' +
      '<td>' + UI.esc(record.batter || '—') + '</td>' +
      '<td>' + observedCell + '</td>' +
      '<td><a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(record.gamePk) + '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play — ' + UI.esc(record.source || '') + '">MLB API ↗</a></td>' +
    '</tr>';
  }

  function render() {
    var body = $('log-body');
    if (!body) return;
    var rows = shownRecords();
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="11" class="log-empty">' +
        'No official-scorer records captured for this date and filter yet. The log watches every live and ' +
        'recently finished game on its own poll; a pending ruling or a scoring change is written here the ' +
        'moment it is observed, and it stays after a refresh.' +
        '</td></tr>';
    } else {
      body.innerHTML = rows.map(rowHtml).join('');
    }
    var counts = $('log-counts');
    if (counts) {
      var pending = state.records.filter(function (r) { return r.kind === 'pending'; }).length;
      var changes = state.records.filter(function (r) { return r.kind === 'change'; }).length;
      var notes = state.records.filter(function (r) { return r.kind === 'review-note'; }).length;
      counts.textContent = state.records.length + ' record(s): ' + pending + ' pending ruling(s), ' +
        changes + ' scoring change(s), ' + notes + ' payload note(s)';
    }
  }

  function renderIfChanged() {
    var sig = state.date + '|' + state.filter + '|' + state.records.map(function (r) {
      return [r.id, r.wordingAfter, r.scoreAfter && r.scoreAfter.away, r.scoreAfter && r.scoreAfter.home,
        r.eventTimeIso].join(':');
    }).join('|');
    if (sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;
    render();
  }

  function updateChrome() {
    var label = $('countdown');
    if (label) {
      var left = Math.max(0, state.nextScanAt - Date.now());
      label.textContent = global.document.hidden ? 'paused' : (left / 1000).toFixed(1) + 's';
    }
    if (state.scanError) {
      statusLine('Scoring log problem: ' + (state.scanError.message || 'network error') + ' — retrying.', true);
      return;
    }
    var storage = state.serverAvailable === true
      ? 'shared log connected (records reach every browser)'
      : 'saved in this browser’s storage (survives a refresh)';
    statusLine(state.games.length + ' game(s) on ' + MLB.formatDateLabel(state.date) +
      ' · ' + liveCount() + ' live · ' + state.records.length + ' record(s) · ' + storage +
      ' · last scan ' + new Date(state.lastScanAt || Date.now()).toLocaleTimeString());
  }

  /* ---------------------------------------------------------------------- nav */

  function syncNav() {
    var picker = $('date-picker');
    if (picker && picker.value !== state.date) picker.value = state.date;
    var label = $('date-label');
    if (label) label.textContent = MLB.formatDateLabel(state.date);
    try {
      var url = new URL(global.location.href);
      if (url.searchParams.get('date') !== state.date) {
        url.searchParams.set('date', state.date);
        global.history.replaceState(null, '', url.toString());
      }
    } catch (e) { /* ignore */ }
  }

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date) return;
    state.dateSeq += 1;
    state.date = clean;
    state.records = [];
    state.snapshots = Object.create(null);
    state.lastRenderSignature = '';
    clearTimeout(state.timer);
    syncNav();
    render();
    var localLog = loadLocal(clean);
    if (localLog) adopt(localLog);
    loadServer(clean).then(function (remote) {
      if (!state.date || state.date !== clean) return;
      if (remote) adopt(mergeLogs(remote, { v: 1, date: clean, records: state.records }));
      render();
      scan();
    });
  }

  function adopt(log) {
    if (!log) return;
    if (log.date && log.date !== state.date) return;
    state.records = log.records.slice();
  }

  function setFilter(filter) {
    state.filter = filter;
    var nav = $('log-tabs');
    if (nav) {
      Array.prototype.forEach.call(nav.querySelectorAll('[data-filter]'), function (btn) {
        btn.classList.toggle('tab-on', btn.getAttribute('data-filter') === filter);
      });
    }
    render();
  }

  function init() {
    var fromUrl = null;
    try {
      var params = new URLSearchParams(global.location.search || '');
      var d = params.get('date');
      if (MLB.isValidISODate(d)) fromUrl = d;
    } catch (e) { /* ignore */ }
    state.date = fromUrl || MLB.todayISO();
    syncNav();
    var picker = $('date-picker');
    if (picker) picker.value = state.date;

    var tabs = $('log-tabs');
    if (tabs) {
      tabs.addEventListener('click', function (evt) {
        var btn = evt.target.closest('[data-filter]');
        if (btn) setFilter(btn.getAttribute('data-filter'));
      });
    }
    var refresh = $('refresh-btn');
    if (refresh) refresh.addEventListener('click', function () { scan(); });

    var local = loadLocal(state.date);
    if (local) adopt(local);
    render();
    loadServer(state.date).then(function (remote) {
      if (remote) {
        adopt(mergeLogs(remote, { v: 1, date: state.date, records: state.records }));
        render();
      }
      scan();
    });

    global.document.addEventListener('visibilitychange', function () {
      if (!global.document.hidden) scan();
    });
    setInterval(updateChrome, 250);
  }

  global.ScoringLog = {
    init: init,
    scan: scan,
    setDate: setDate,
    setFilter: setFilter,
    prevDay: function () { setDate(MLB.shiftISODate(state.date, -1)); },
    nextDay: function () { setDate(MLB.shiftISODate(state.date, 1)); },
    today: function () { setDate(MLB.todayISO()); },
    pickDate: function () {
      var input = $('date-picker');
      setDate(input && MLB.isValidISODate(input.value) ? input.value : state.date);
    },
    mergeLogs: mergeLogs,
    state: state,
    SCAN_MS: SCAN_MS,
    LIVE_SCAN_MS: LIVE_SCAN_MS,
    KEY_PREFIX: KEY_PREFIX,
  };

  if (global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
