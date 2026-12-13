'use strict';
// Whether each session open now has applied the home's files as they are: `status` says so of one that hasn't, some
// seconds after the change.
// run.json's homeSeen: {modules, settings, own, credentials: {at, ino}}: those files as they were just before the last
// apply that read every one of them and had a yes to each unload, reload, set and reread it needed (lib/in-place.js):
// times and inode numbers, nothing else. From the start, those it took before it read any of them. null: not confirmed
// (one couldn't be told or read at the start, or the same files missed something since); absent from an older ch-local's.
// Compared as equal or not: a clock set back, or a file put back from a copy, is a change as any other.
const fs = require('node:fs');
const path = require('node:path');
const {chLocal} = require('./command-line');

// a change is applied within seconds: none of it is said before
const QUIET_MS = 10 * 1000;
const FILES = (where) => ({modules: where.modulesRecord, settings: where.settings, own: where.ownRecord, credentials: path.join(where.home, 'credentials', 'credentials.json')});
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

// one file as it is now: {at, ino}, strings (bigints as JSON has them), zeros with none; null: it can't be told
function stampOf(file) {
  // (a few times, with a pause: Windows refuses one while the file is being replaced)
  for (let i = 0; i < 5; i++) {
    if (i > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    try {
      const st = fs.statSync(file, {bigint: true});
      return {at: String(st.mtimeNs), ino: String(st.ino)};
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return {at: '0', ino: '0'};
    }
  }
  return null;
}
const same = (a, b) => isObject(a) && isObject(b) && a.at === b.at && a.ino === b.ino;
// -> {modules, settings, own, credentials}, or null when one can't be told
function homeStamps(where) {
  const out = Object.fromEntries(Object.entries(FILES(where)).map(([k, f]) => [k, stampOf(f)]));
  return Object.values(out).includes(null) ? null : out;
}
const sameHome = (a, b) => isObject(a) && isObject(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => same(a[k], b[k]));

// when a file was changed, ms: one that is gone, its folder's time, or the home's where that is gone too
function changedAt(file, home) {
  for (const f of [file, path.dirname(file), home]) { try { return fs.statSync(f).mtimeMs; } catch (err) { /* the next */ } }
  return null;
}
// one run -> when the last change it hasn't confirmed was made (ms), or null: none. A file that can't be told is not
// confirmed, at its folder's time. A run that doesn't record homeSeen (an older ch-local's) read the home as it
// started, so only a change since counts, a file gone by its folder's time: the key store's alone, as the home's own
// changes with much else. One that doesn't say when it started may have read none of it
function unconfirmedSince(where, run) {
  const times = [];
  for (const [k, file] of Object.entries(FILES(where))) {
    const now = stampOf(file);
    const at = changedAt(file, where.home);
    if (at == null) continue;
    if (isObject(run) && isObject(run.homeSeen)) { if (!same(run.homeSeen[k], now)) times.push(at); continue; }
    const older = isObject(run) && run.homeSeen === undefined;
    if (now != null && now.at === '0' && !(older && k === 'credentials' && fs.existsSync(path.dirname(file)))) continue;
    if (!(older && at <= run.startedAt)) times.push(at);
  }
  return times.length > 0 ? Math.max(...times) : null;
}

// the sessions open now (lib/gc.js liveRuns): {runs: [run], unread: whether this machine has one whose run.json can't
// be read}. Each is read once, and again only after a read that failed
async function openRuns(where, io) {
  const {liveRuns} = require('./gc');
  const {hostTag} = require('./run-liveness');
  for (let i = 0; ; i++) {
    let unread = false;
    let runs = [];
    try {
      runs = liveRuns(where, {alive: io.alive, hostname: io.hostname, unreadable: (name) => {
        const m = /^(.+)-([0-9]{1,10})-[0-9a-f]{8}$/.exec(name);
        if (m != null && m[1] === hostTag(io.hostname) && io.alive(Number(m[2]))) unread = true;
      }});
    } catch (err) { unread = true; }
    // (a few times: Windows refuses a read while the file is being replaced)
    if (!unread || i >= 4) return {runs, unread};
    await new Promise((r) => setTimeout(r, 50));
  }
}
// what makes sure of it: restart its client, the shared runtime, or either where it can't be told
const restartFor = (where, {shared, own}) => (shared && !own ? `run \`${chLocal(where, 'restart')}\``
  : own && !shared ? 'restart its client' : `restart its client, or with the shared runtime run \`${chLocal(where, 'restart')}\``);

// status's lines, one for each way to make sure; runs, unread: this machine's (openRuns)
function statusLines(where, {runs, unread, localTime, now = Date.now()}) {
  const last = new Map();
  for (const run of [...runs, ...(unread ? [null] : [])]) {
    const at = unconfirmedSince(where, run);
    if (at == null || (at <= now && now - at < QUIET_MS)) continue;
    const how = restartFor(where, {shared: run == null || run.shared === true, own: run == null || run.shared !== true});
    last.set(how, Math.max(at, last.get(how) || 0));
  }
  return [...last].map(([how, at]) => `a running session has not confirmed the last change (at ${localTime(at)}): it may still use what was there before. To be sure, ${how}.`);
}
// remove-pack's line, only where a session is open or it can't be told
function removedLine(where, io) {
  let runs = null;
  try { runs = require('./gc').liveRuns(where, {alive: io.alive, hostname: io.hostname}); } catch (err) { /* can't be told */ }
  if (runs != null && runs.length === 0) return null;
  const how = restartFor(where, {shared: runs == null || runs.some((r) => r.shared === true), own: runs == null || runs.some((r) => r.shared !== true)});
  return `An open session normally stops it within seconds; to be sure, ${how}.`;
}

module.exports = {stampOf, homeStamps, sameHome, openRuns, statusLines, removedLine, QUIET_MS};
