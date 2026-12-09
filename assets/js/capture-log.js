/* ============================================================================
 * capture-log.js — the separate Official Scoring Capture Log (reviews.html)
 *
 * This module is deliberately INDEPENDENT of the alert feed:
 *   - it has its own storage key prefix (`mlbp.capturelog.<date>`), its own
 *     in-memory list and its own DOM section (`#capture-log`)
 *   - it is append-only and idempotent (one record per observed official fact)
 *   - it never chimes, never notifies and never touches `#feed-list`, so a bug
 *     in the alert feed cannot corrupt the log and a bug here cannot silence an
 *     alert
 *   - it survives a page refresh: every record is written to localStorage
 *     immediately (and, when the optional server store is running, posted to
 *     `/api/capture-log` as well)
 *
 * What it records (all read verbatim from the MLB StatsAPI payload):
 *   pending          — an at-bat whose official scoring ruling is still pending
 *                      (`result.eventType` = os_ruling_pending_primary/prior,
 *                      the API's own event-type registry)
 *   scoring_change   — an at-bat the payload reclassified between two polls
 *                      (hit↔error, out↔hit, extra base …), with the exact
 *                      wording and full state before and after
 *
 * Review outcomes are NOT logged here: they belong to the alert feed above, and
 * keeping this section to the two official-scoring cases is what makes it easy
 * to review.
 *
 * Every record carries the OFFICIAL event clock (the play's `about.startTime`,
 * millisecond precision) and the local time the record was captured, kept as
 * two separate fields so they can never be confused.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var KEY_PREFIX = 'mlbp.capturelog.';
  var INDEX_KEY = 'mlbp.capturelog.index';
  var KEEP_DATES = 14;
  var MAX_RECORDS = 2000;

  var state = {
    date: null,
    records: [],
    available: true,
    lastError: null,
  };

  function storageGet(key) {
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { global.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  function readIndex() {
    try {
      var raw = storageGet(INDEX_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  }

  function writeIndex(dates) {
    var sorted = dates.slice().sort();
    while (sorted.length > KEEP_DATES) {
      var drop = sorted.shift();
      try { global.localStorage.removeItem(KEY_PREFIX + drop); } catch (e) { /* ignore */ }
    }
    storageSet(INDEX_KEY, JSON.stringify(sorted));
  }

  function empty() {
    return { v: 1, date: state.date, records: [], savedAt: 0 };
  }

  function isValidRecord(rec) {
    return !!(rec && typeof rec.key === 'string' && rec.key &&
      typeof rec.kind === 'string' && rec.kind);
  }

  function load(date) {
    state.date = date;
    state.records = [];
    var raw = storageGet(KEY_PREFIX + date);
    if (!raw) { syncFromServer(date); return empty(); }
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.records)) return empty();
      /* Malformed rows are dropped by the same validity rule used on write. */
      state.records = parsed.records.filter(isValidRecord);
      return { v: 1, date: date, records: state.records, savedAt: Number(parsed.savedAt) || 0 };
    } catch (e) {
      state.lastError = e;
      syncFromServer(date);
      return empty();
    }
  }

  /* Optional shared store: merge anything the server has for this date into the
   * local log (server records are never dropped, local ones never overwritten).
   * Absent on GitHub Pages — every request fails quietly. */
  function syncFromServer(date) {
    if (typeof global.fetch !== 'function') return;
    try {
      global.fetch('/api/capture-log?date=' + encodeURIComponent(date), { cache: 'no-store' })
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .then(function (payload) {
          if (!payload || !Array.isArray(payload.records) || state.date !== date) return;
          var changed = false;
          payload.records.filter(isValidRecord).forEach(function (r) {
            var known = state.records.some(function (x) {
              return x && (x.fingerprint === (r.fingerprint || r.key));
            });
            if (!known) { state.records.push(r); changed = true; }
          });
          if (changed) persist();
        })
        .catch(function () { /* the local log keeps working */ });
    } catch (e) { /* ignore */ }
  }

  function persist() {
    if (!state.date) return false;
    var trimmed = state.records.slice(-MAX_RECORDS);
    var payload = { v: 1, date: state.date, records: trimmed, savedAt: Date.now() };
    var ok = storageSet(KEY_PREFIX + state.date, JSON.stringify(payload));
    if (ok) {
      var index = readIndex();
      if (index.indexOf(state.date) === -1) {
        index.push(state.date);
        writeIndex(index);
      }
    }
    /* Optional shared store (server.mjs).  Absent on GitHub Pages — fails quietly. */
    if (state.available && typeof global.fetch === 'function') {
      try {
        global.fetch('/api/capture-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          credentials: 'same-origin',
          cache: 'no-store',
        }).then(function (res) {
          if (!res || !res.ok) state.available = false;
        }).catch(function () { state.available = false; });
      } catch (e) { state.available = false; }
    }
    return ok;
  }

  /* Add one observed official fact.  Idempotent: the same key is only recorded
   * once, and a record whose detail changed keeps BOTH versions (the log is
   * append-only evidence, never rewritten). */
  function capture(rec) {
    if (!isValidRecord(rec)) return null;
    var datePart = rec.officialDate || state.date;
    if (datePart && state.date && datePart !== state.date) return null;
    var fingerprint = rec.key + '|' + (rec.headline || '') + '|' + (rec.detail || '');
    var exists = state.records.some(function (r) { return r && r.fingerprint === fingerprint; });
    if (exists) return null;
    var row = {
      key: rec.key,
      fingerprint: fingerprint,
      kind: rec.kind,
      gamePk: rec.gamePk || null,
      matchupLabel: rec.matchupLabel || '',
      atBatIndex: rec.atBatIndex === undefined ? null : rec.atBatIndex,
      inningLabel: rec.inningLabel || '',
      headline: rec.headline || '',
      detail: rec.detail || '',
      /* Official clock of the event (StatsAPI about.startTime, ms precision). */
      eventTime: rec.eventTime || null,
      eventTimeBasis: rec.eventTimeBasis || '',
      /* Full official game state before / after, verbatim. */
      before: rec.before || null,
      after: rec.after || null,
      /* When THIS browser first observed the fact — never shown as event time. */
      capturedAt: Date.now(),
    };
    state.records.push(row);
    persist();
    return row;
  }

  function forDate(date) {
    return state.records.filter(function (r) {
      return r && (!r.officialDate || r.officialDate === date);
    });
  }

  function counts() {
    var out = { pending: 0, scoring_change: 0, total: state.records.length };
    state.records.forEach(function (r) {
      if (r && out[r.kind] !== undefined) out[r.kind] += 1;
    });
    return out;
  }

  function clear() {
    state.records = [];
    if (state.date) {
      try { global.localStorage.removeItem(KEY_PREFIX + state.date); } catch (e) { /* ignore */ }
      var index = readIndex().filter(function (d) { return d !== state.date; });
      writeIndex(index);
    }
    persist();
  }

  global.CaptureLog = {
    load: load,
    syncFromServer: syncFromServer,
    capture: capture,
    forDate: forDate,
    counts: counts,
    clear: clear,
    state: state,
    KEY_PREFIX: KEY_PREFIX,
    KEEP_DATES: KEEP_DATES,
    MAX_RECORDS: MAX_RECORDS,
  };
}(window));
