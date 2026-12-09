#!/usr/bin/env node
/* tests/dup-key-check.mjs — fail if any shipped script builds an object literal
 * with the same key twice.
 *
 *   node tests/dup-key-check.mjs
 *
 * Why this exists: the Replay Feed work on 2026-12-09 was implemented twice in
 * parallel (two sessions, two branches). Merging them textually produced files
 * that parsed fine but silently lost data — e.g.
 *
 *     eventTime: review.eventTime || null,      // from one session
 *     eventTime: change.eventTime || null,      // from the other
 *
 * where the second wins and the first is dead. `node --check` cannot see this,
 * and neither can a DOM test that only reads the surviving value. Every consumer
 * of a duplicated key is reading a coin flip, so treat it as an error.
 *
 * The check is deliberately dependency-free: it scans balanced `{ … }` blocks and
 * counts top-level `key:` pairs at one nesting level, skipping strings, templates
 * and comments. It is a lint heuristic, not a parser — it only has to catch
 * "same key twice in one literal", which was the real defect.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Blank out comments and string/template literals so brace matching is honest. */
function strip(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (c === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      out += '  ';
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += ' ';
      i += 1;
      while (i < n) {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        if (src[i] === quote) { out += ' '; i += 1; break; }
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Index just past the block that opens at `open`. */
function matchBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Top-level keys of the object literal starting at `open`. */
function keysOf(text, open, close) {
  const keys = [];
  let depth = 0;
  let segmentStart = open + 1;
  const push = (end) => {
    const segment = text.slice(segmentStart, end);
    const m = segment.match(/^\s*([A-Za-z_$][\w$]*)\s*:/);
    if (m) keys.push({ key: m[1], at: segmentStart });
  };
  for (let i = open + 1; i < close; i += 1) {
    const c = text[i];
    if (c === '{' || c === '(' || c === '[') depth += 1;
    else if (c === '}' || c === ')' || c === ']') depth -= 1;
    else if (c === ',' && depth === 0) { push(i); segmentStart = i + 1; }
  }
  push(close);
  return keys;
}

const targets = [
  ...readdirSync(path.join(ROOT, 'assets/js')).filter((f) => f.endsWith('.js')).map((f) => `assets/js/${f}`),
  'server.mjs',
];

let problems = 0;
let scanned = 0;
for (const rel of targets) {
  const raw = readFileSync(path.join(ROOT, rel), 'utf8');
  const text = strip(raw);
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    const close = matchBrace(text, i);
    if (close === -1) continue;
    scanned += 1;
    const seen = new Map();
    for (const { key, at } of keysOf(text, i, close)) {
      if (seen.has(key)) {
        const line = raw.slice(0, at).split('\n').length;
        const firstLine = raw.slice(0, seen.get(key)).split('\n').length;
        console.log(`✗ ${rel}:${line} — duplicate key "${key}" in one object literal (first set on line ${firstLine}); the later value silently wins`);
        problems += 1;
      } else {
        seen.set(key, at);
      }
    }
  }
}

console.log(`dup-key-check: ${scanned} object literal(s) scanned across ${targets.length} file(s)`);
if (problems) {
  console.log(`dup-key-check: ${problems} duplicate key(s) FOUND`);
  process.exit(1);
}
console.log('dup-key-check: OK');
