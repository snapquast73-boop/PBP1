/* ============================================================================
 * scoring-log.js — the Official Scoring section (scoring.html)
 *
 * A section on its own, deliberately separate from the alert system:
 *   - it renders two tables — Official Scoring Pending and Official Scoring
 *     Changes — from the per-date feed log, so a refresh restores them;
 *   - it runs its own lightweight real-time monitor (5 s live pass) against
 *     the public MLB StatsAPI, so the log keeps filling even when the Replay
 *     Feed page is closed;
 *   - it never plays a sound, never raises a notification and never touches
 *     the Replay Feed's rows — the alert system and this log can change
 *     independently.
 *
 * Entries use the same ids and shapes as assets/js/reviews-feed.js
 * (`<gamePk>:<atBatIndex>:pending` / `<gamePk>:<atBatIndex>:scoring-change`),
 * and every save merges into the stored log first, so nothing the Replay Feed
 * tracks is ever dropped by this page (FeedLog.mergePayloads).
 * =========================================================================*/
(function (global) {
  'use strict';

  var MLB = global.MLB;
  var UI = global.UI;
  var Reviews = global.Reviews;
  var FeedLog = global.FeedLog;

  var MONITOR_MS = 5000;
  var MONITOR_CONCURRENCY = 4;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  var FINAL_RETRY_MS = 15000;

  /* Lean slate projection: status + teams + gameDate only (no hydrations). */
  var SCHEDULE_FIELDS = 'dates,date,games,gamePk,gameDate,officialDate,season,' +
    'status,abstractGameState,codedGameState,detailedState,statusCode,reason,startTimeTBD,abstractGameCode,' +
    'teams,away,home,team,id,name,abbreviation';

  /* Play classification + pending-ruling fields (superset of what
   * Reviews.pendingRulings / snapshotPlays / diffSnapshots read). */
  var SCORING_FIELDS = 'allPlays,about,atBatIndex,isComplete,inning,halfInning,isTopInning,' +
    'result,eventType,description,isOut,rbi,awayScore,homeScore,count,balls,strikes,outs,' +
    'matchup,batter,id,fullName,pitcher,runners,details,playIndex,isScoringEvent,startTime,endTime';

  var state = {
    date: MLB.todayISO(),
    dateSeq: 0,
    games: [],
    entries: [],
    snapshots: Object.create(null),
    log: null,
    scanning: false,
    scanError: null,
    lastScanAt: 0,
    nextScanAt: 0,
    timer: null,
    finalSeen: Object.create(null),
    nextDue: Object.create(null),
    lastRenderSignature: '',
  };

  function $(id) { return document.getElementById(id); }

  function statusLine(text, isError) {
    var el = $('status-line');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }

  /* ------------------------------------------------------------ date / nav */

  function urlDate() {
    try {
      var params = new URLSearchParams(global.location.search || '');
      var d = params.get('date');
      return MLB.isValidISODate(d) ? d : null;
    } catch (e) { return null; }
  }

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
    var feedLink = document.querySelector('a.btn-feed[href^="reviews.html"]');
    if (feedLink) feedLink.setAttribute('href', 'reviews.html?date=' + encodeURIComponent(state.date));
    syncUrl();
  }

  function parseDate() {
    var fromUrl = urlDate();
    if (fromUrl) return fromUrl;
    var input = $('date-picker');
    var value = input && input.value;
    return MLB.isValidISODate(value) ? value : MLB.todayISO();
  }

  /* ------------------------------------------------------------- log layer */

  function isScoringEntry(entry) {
    return !!entry && (entry.kind === 'pending' || entry.kind === 'scoring_change');
  }

  function adoptLog(log) {
    if (!log) return;
    if (log.date && MLB.isValidISODate(log.date) && log.date !== state.date) return;
    state.log = log;
    state.entries = (Array.isArray(log.entries) ? log.entries : []).filter(function (e) {
      return isScoringEntry(e) && (!e.officialDate || e.officialDate === state.date);
    });
    state.snapshots = log.snapshots || Object.create(null);
  }

  /* Merge into the freshly stored log before saving so entries owned by the
   * Replay Feed (or another tab) are never dropped by this page. */
  function persist(expectedSeq, expectedDate) {
    if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
    if (expectedDate !== undefined && expectedDate !== state.date) return;
    FeedLog.load(state.date).then(function (cur) {
      if (expectedSeq !== undefined && expectedSeq !== state.dateSeq) return;
      if (expectedDate !== undefined && expectedDate !== state.date) return;
      var mine = FeedLog.emptyPayload(state.date);
      mine.entries = state.entries.slice();
      mine.snapshots = state.snapshots;
      var merged = FeedLog.mergePayloads(cur, mine, state.date);
      state.log = merged;
      FeedLog.save(state.date, merged);
    }).catch(function () { /* the local save below still runs */ });
  }

  /* ------------------------------------------------------------ monitoring */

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

  function shouldFetch(game, now) {
    var status = (game.status && game.status.abstractGameState) || '';
    var pk = game.gamePk;
    if (status === 'Live') return true;
    if (status === 'Final') {
      if (!state.finalSeen[pk]) state.finalSeen[pk] = now;
      if (now - state.finalSeen[pk] > FINAL_GRACE_MS) return false;
      var due = state.nextDue[pk] || 0;
      if (now < due) return false;
      state.nextDue[pk] = now + FINAL_RETRY_MS;
      return true;
    }
    return false;
  }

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

  function upsert(entry) {
    if (!entry || !entry.id) return false;
    for (var i = 0; i < state.entries.length; i += 1) {
      if (state.entries[i].id === entry.id) {
        var prev = state.entries[i];
        var merged = Object.assign({}, prev, entry);
        merged.firstSeen = prev.firstSeen || entry.firstSeen || Date.now();
        merged.lastSeen = Date.now();
        if (prev.eventTime && !entry.eventTime) merged.eventTime = prev.eventTime;
        if (prev.eventTimeSource && !entry.eventTimeSource) merged.eventTimeSource = prev.eventTimeSource;
        if (prev.stateBefore && !entry.stateBefore) merged.stateBefore = prev.stateBefore;
        if (prev.stateAfter && !entry.stateAfter) merged.stateAfter = prev.stateAfter;
        state.entries[i] = merged;
        return false;
      }
    }
    entry.firstSeen = entry.firstSeen || Date.now();
    entry.lastSeen = Date.now();
    state.entries.push(entry);
    return true;
  }

  function ingestGame(game, payload) {
    if (!payload) return;
    var plays = Reviews.playsOf(payload);
    var teams = teamsOf(game);
    var matchup = UI.abbr(teams.away) + ' @ ' + UI.abbr(teams.home);

    /* ---- official-scorer pending rulings ---- */
    Reviews.pendingRulings(plays, { gamePk: game.gamePk, teams: teams, feed: payload }).forEach(function (row) {
      var entry = {
        id: row.id,
        kind: 'pending',
        gamePk: game.gamePk,
        matchupLabel: matchup,
        teams: teams,
        eventTime: row.eventTime || null,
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
      };
      upsert(entry);
      var stored = state.entries.find(function (e) { return e.id === row.id; });
      /* The row is in the payload right now — a live observation — so its
       * game state is captured once. This page never alerts on it. */
      if (stored && !stored.stateBefore) stored.stateBefore = gameStateSnapshot(row);
    });

    /* ---- official scoring changes (classification diff between polls) ---- */
    var snapshot = Reviews.snapshotPlays(plays);
    var previous = state.snapshots[game.gamePk];
    var diff = Reviews.diffSnapshots(previous, snapshot);
    state.snapshots[game.gamePk] = snapshot;

    diff.changes.forEach(function (change) {
      var id = game.gamePk + ':' + change.atBatIndex + ':scoring-change';
      upsert({
        id: id,
        kind: 'scoring_change',
        gamePk: game.gamePk,
        matchupLabel: matchup,
        teams: teams,
        eventTime: change.eventTime || null,
        eventTimeSource: change.eventTimeSource || '',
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
        },
      });
      var stored = state.entries.find(function (e) { return e.id === id; });
      if (stored && !stored.stateBefore) {
        stored.stateBefore = gameStateSnapshot({
          score: change.scoreAfter || null,
          outs: (change.to && typeof change.to.outs === 'number') ? change.to.outs : null,
          batter: change.batter || '',
          pitcher: '',
          inningLabel: change.inningLabel || '',
          eventTime: change.eventTime || null,
        });
      }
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

  function monitor() {
    if (state.scanning) { scheduleMonitor(500); return; }
    if (document.hidden) { scheduleMonitor(MONITOR_MS); return; }
    var seq = state.dateSeq;
    var date = state.date;
    state.scanning = true;

    MLB.schedule(date, { hydrate: '', fields: SCHEDULE_FIELDS, ttl: 0, retries: 0 })
      .then(function (payload) {
        if (seq !== state.dateSeq || date !== state.date) return null;
        state.games = flattenGames(payload);
        var now = Date.now();
        var due = state.games.filter(function (g) { return shouldFetch(g, now); });
        state.scanError = null;
        if (!due.length) return null;
        return runLimited(due, MONITOR_CONCURRENCY, function (game) {
          if (seq !== state.dateSeq || date !== state.date) return Promise.resolve();
          return MLB.playByPlay(game.gamePk, { fields: SCORING_FIELDS, retries: 0 })
            .then(function (pbp) {
              if (seq !== state.dateSeq || date !== state.date) return;
              ingestGame(game, pbp);
            })
            .catch(function () { /* per-game miss: next pass retries */ });
        }).then(function () {
          if (seq !== state.dateSeq || date !== state.date) return;
          persist(seq, date);
          renderIfChanged();
          updateChrome();
        });
      })
      .catch(function (err) {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.scanError = err;
        updateChrome();
      })
      .then(function () {
        if (seq !== state.dateSeq || date !== state.date) return;
        state.scanning = false;
        state.lastScanAt = Date.now();
        scheduleMonitor(MONITOR_MS);
      });
  }

  function scheduleMonitor(delay) {
    clearTimeout(state.timer);
    state.nextScanAt = Date.now() + delay;
    state.timer = setTimeout(monitor, delay);
  }

  /* --------------------------------------------------------------- render */

  function eventTimeCell(entry) {
    var value = entry && entry.eventTime;
    var ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!isFinite(ms)) {
      return '<td class="wrap muted" title="No event timestamp was supplied by the official payload; retrieval time is not substituted">— (unverified)</td>';
    }
    var label = new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    var source = entry.eventTimeSource || 'StatsAPI play timestamp';
    var kind = /^about\./.test(source) ? 'Play time' : 'Event time';
    return '<td class="wrap" title="' + UI.esc(kind + ' from ' + source) + '">' +
      '<time datetime="' + UI.esc(value) + '">' + UI.esc(label) + '</time></td>';
  }

  function gameCell(entry) {
    return '<td class="wrap"><a href="game.html?gamePk=' + encodeURIComponent(entry.gamePk) +
      '&date=' + encodeURIComponent(state.date) + '">' + UI.esc(entry.matchupLabel || '') + '</a></td>';
  }

  function sourceCell(entry) {
    return '<td class="wrap"><a href="https://statsapi.mlb.com/api/v1/game/' + encodeURIComponent(entry.gamePk) +
      '/playByPlay" target="_blank" rel="noopener" title="Official MLB StatsAPI play-by-play source">MLB API ↗</a></td>';
  }

  function scoreText(score) {
    if (!score || typeof score.away !== 'number') return '';
    return score.away + '–' + score.home;
  }

  function byEventTime(a, b) {
    var at = a && a.eventTime ? Date.parse(a.eventTime) : NaN;
    var bt = b && b.eventTime ? Date.parse(b.eventTime) : NaN;
    if (isFinite(at) && isFinite(bt) && at !== bt) return bt - at;
    if (isFinite(at) && !isFinite(bt)) return -1;
    if (!isFinite(at) && isFinite(bt)) return 1;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  }

  function renderPending() {
    var wrap = $('pending-wrap');
    if (!wrap) return;
    var rows = state.entries.filter(function (e) { return e.kind === 'pending'; }).sort(byEventTime);
    var body = rows.length
      ? '<div class="table-scroll"><table class="verify"><thead><tr>' +
          '<th>Event time (official)</th><th>Game</th><th>Inning</th><th>Batter vs pitcher</th>' +
          '<th>Official wording</th><th>Score</th><th>Source</th>' +
        '</tr></thead><tbody>' +
        rows.map(function (e) {
          var p = e.pending || {};
          return '<tr>' +
            eventTimeCell(e) +
            gameCell(e) +
            '<td class="wrap">' + UI.esc(p.inningLabel || '') + '</td>' +
            '<td class="wrap">' + UI.esc(p.batter || '') + (p.pitcher ? ' vs ' + UI.esc(p.pitcher) : '') + '</td>' +
            '<td class="wrap">' + UI.esc(p.description || (e.review && e.review.description) || '') + '</td>' +
            '<td class="wrap">' + UI.esc(scoreText(p.score)) + '</td>' +
            sourceCell(e) +
          '</tr>';
        }).join('') +
        '</tbody></table></div>'
      : '<p class="feed-empty">No official-scorer pending rulings observed for this date yet. They are captured live as the API publishes <code>os_ruling_pending_primary</code> / <code>os_ruling_pending_prior</code> events.</p>';
    wrap.innerHTML = '<h2 class="panel-title">Official Scoring Pending <span class="tab-badge">' + rows.length + '</span></h2>' + body;
  }

  function renderChanges() {
    var wrap = $('changes-wrap');
    if (!wrap) return;
    var rows = state.entries.filter(function (e) { return e.kind === 'scoring_change'; }).sort(byEventTime);
    var body = rows.length
      ? '<div class="table-scroll"><table class="verify"><thead><tr>' +
          '<th>Event time (official)</th><th>Game</th><th>Inning</th><th>Batter</th>' +
          '<th>Initial call</th><th>Final ruling</th><th>Score after</th><th>Source</th>' +
        '</tr></thead><tbody>' +
        rows.map(function (e) {
          var c = e.change || {};
          return '<tr>' +
            eventTimeCell(e) +
            gameCell(e) +
            '<td class="wrap">' + UI.esc(c.inningLabel || '') + '</td>' +
            '<td class="wrap">' + UI.esc(c.batter || '') + '</td>' +
            '<td class="wrap">' + UI.esc((c.from && c.from.description) || '') + '</td>' +
            '<td class="wrap">' + UI.esc((c.to && c.to.description) || '') + '</td>' +
            '<td class="wrap">' + UI.esc(scoreText(c.scoreAfter)) + '</td>' +
            sourceCell(e) +
          '</tr>';
        }).join('') +
        '</tbody></table></div>'
      : '<p class="feed-empty">No official scoring changes observed for this date yet. A change is recorded the moment the official classification of a completed play differs between two live polls.</p>';
    wrap.innerHTML = '<h2 class="panel-title">Official Scoring Changes <span class="tab-badge">' + rows.length + '</span></h2>' + body;
  }

  function entriesSignature() {
    return state.date + '|' + state.entries.map(function (e) {
      return [e.id, e.eventTime, e.eventTimeSource || '',
        e.pending && e.pending.description, e.pending && e.pending.eventType,
        e.change && e.change.from && e.change.from.description,
        e.change && e.change.to && e.change.to.description].join(':');
    }).join('|');
  }

  function renderIfChanged() {
    var sig = entriesSignature();
    if (sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;
    render();
  }

  function render() {
    renderPending();
    renderChanges();
    updateChrome();
  }

  function updateChrome() {
    var label = $('countdown');
    if (label) {
      var left = Math.max(0, state.nextScanAt - Date.now());
      label.textContent = document.hidden ? 'paused' : (left / 1000).toFixed(1) + 's';
    }
    var dot = $('live-dot');
    if (dot) dot.style.opacity = state.scanError ? '0.3' : '1';
    var pending = state.entries.filter(function (e) { return e.kind === 'pending'; }).length;
    var changes = state.entries.filter(function (e) { return e.kind === 'scoring_change'; }).length;
    if (state.scanError) {
      statusLine('Monitoring problem: ' + (state.scanError.message || 'network error') + ' — retrying.', true);
    } else {
      statusLine(MLB.formatDateLabel(state.date) +
        ' · ' + pending + ' pending · ' + changes + ' scoring change' + (changes === 1 ? '' : 's') +
        ' · monitored ' + new Date(state.lastScanAt || Date.now()).toLocaleTimeString() +
        (FeedLog.state.available ? ' · shared log connected' : ' · local log only') +
        ' · no sounds — this section never alerts');
    }
  }

  /* ----------------------------------------------------------------- nav */

  function setDate(date) {
    var clean = MLB.isValidISODate(date) ? date : MLB.todayISO();
    if (clean === state.date) return;
    state.dateSeq += 1;
    clearTimeout(state.timer);
    state.scanning = false;
    state.date = clean;
    state.games = [];
    state.entries = [];
    state.snapshots = Object.create(null);
    state.finalSeen = Object.create(null);
    state.nextDue = Object.create(null);
    state.log = null;
    state.lastRenderSignature = '';
    syncNav();
    render();
    var seq = state.dateSeq;
    FeedLog.load(clean).then(function (log) {
      if (seq !== state.dateSeq || state.date !== clean) return;
      adoptLog(log);
      render();
      monitor();
    });
  }

  function refresh() { monitor(); }

  function init() {
    state.date = urlDate() || parseDate();
    syncNav();

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) monitor();
    });

    var initSeq = state.dateSeq;
    var initDate = state.date;
    FeedLog.load(initDate).then(function (log) {
      if (initSeq !== state.dateSeq || initDate !== state.date) return;
      adoptLog(log);
      render();
      monitor();
    });
  }

  global.ScoringLog = {
    init: init,
    prevDay: function () { setDate(MLB.shiftISODate(state.date, -1)); },
    nextDay: function () { setDate(MLB.shiftISODate(state.date, 1)); },
    today: function () { setDate(MLB.todayISO()); },
    pickDate: function () {
      var input = $('date-picker');
      var value = input && input.value;
      setDate(MLB.isValidISODate(value) ? value : state.date);
    },
    setDate: setDate,
    refresh: refresh,
    monitor: monitor,
    state: state,
    MONITOR_MS: MONITOR_MS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
