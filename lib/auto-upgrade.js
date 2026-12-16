'use strict';
// The opt-in automatic upgrade check (packs in place, part 2, plan Task B4;
// the spec's "easy, opt-in automatic, never silent"): run by start in the
// background when autoUpgrade is on, at most once a day (or a week, as
// upgradeCheck says), never when it is off or upgradeCheck is never. Its last
// run is stamped in <home>/upgrade-check.json, shared by every start. What it
// finds is said and recorded in <home>/history.jsonl, a failure too.
// When a check is due it runs `<home>/bin/ch-local.js upgrade --apply-auto`
// (lib/auto-apply.js) in a child of its own, with shim.json's environment
// allowlist and the home (no npm_execpath, NODE_OPTIONS, npm_config_*, proxy
// or CA variable: docs/development/auto-upgrade.md), and says the one line
// the child prints. The child re-checks everything itself and keeps its own
// fields in upgrade-check.json (lib/upgrade-stamp.js); this check merges
// lastCheck into them.
// A development override (CH_LOCAL_DEV, CH_LOCAL_REMOTE_MAP, an unreleased
// install) is checked here, before the child: the allowlist drops the two
// variables, so the child could not see them (the review of #48). It is
// announced and recorded, and no child runs.
const fs = require('node:fs');
const path = require('node:path');
const {allowedEnv} = require('./shim-config');
const {readSettings, valueOf} = require('./settings');
const {readStamp, updateStamp} = require('./upgrade-stamp');
const {appendHistory} = require('./history');

const PERIOD_MS = {daily: 24 * 60 * 60 * 1000, weekly: 7 * 24 * 60 * 60 * 1000};

// -> {checked: false, why} or {checked: true, newer: [{name, have, latest}]}
// the child fetches, verifies and may install: minutes, not seconds
const TIMEOUT_MS = 15 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;   // a failed check is tried again an hour later
// longer than the child may run, so a check still running is never taken for a stale one
const LOCK_STALE_MS = TIMEOUT_MS + 5 * 60 * 1000;

// signal: start's end; the child is not stopped by it (an install in progress
// finishes, or is abandoned whole: install swaps its app atomically)
// tellOnly: the first part alone, before start decides the runtime's --autoUpgrade (the first start after an upgrade): a home
// still to be told is told now (recorded, not said: lines carries the notice, which start hands its notices at once),
// so the runtime starts on; anything else checks nothing. A tell that can't be recorded throws, and nothing is told.
// eslint-disable-next-line no-unused-vars
async function autoCheck({where, io, say, host, now = Date.now(), signal = null, timeoutMs = TIMEOUT_MS, tellOnly = false}) {
  const began = performance.now();
  const settings = readSettings(where);
  const {autoState, runtimeShowsAuto, defaultOnLine, markTold, overridden} = require('./auto-default');
  // (stored off, or settings that can't be read: off, said nothing; never set: on by default, once told, with a runtime
  // that can show it)
  const runtimeShows = runtimeShowsAuto(where);
  if (autoState(settings, null, {runtimeShows}) === 'off') return {checked: false, why: 'off'};
  // the operator's ceiling: forbidden, or a ceiling that cannot be trusted, is off
  const {ceilingRefusal, ceilingFor} = require('./ceiling');
  if (ceilingRefusal(ceilingFor(where, {platform: io.platform, env: io.env}), 'autoUpgrade', true) != null) return {checked: false, why: 'ceiling'};
  const period = PERIOD_MS[valueOf(settings, 'upgradeCheck')];
  if (period == null) return {checked: false, why: 'never'};
  const read = readStamp(where.home, {now, platform: io.platform});
  const stamp = read.stamp;
  // not private: not read, so it starts again (recorded)
  // (recorded once a start: by the background check, or by the first part when that is all that runs -- it tells)
  const stampReset = () => { if (read.problem != null) appendHistory(where, {by: 'auto-upgrade', change: 'upgrade check', outcome: 'stamp-reset', reason: read.problem}, {host, pid: io.pid, now}); };
  if (!tellOnly) stampReset();
  // one start checks (or tells) at a time: the others, starting at once, leave it
  const lock = path.join(where.home, 'upgrade-check.lock');
  const takeLock = () => {
    try {
      fs.writeFileSync(lock, String(now), {flag: 'wx'});
    } catch (err) {
      let at = 0;
      try { at = Number(fs.readFileSync(lock, 'utf8')) || 0; } catch (e) { at = 0; }
      if (now - at < LOCK_STALE_MS) return false;
      fs.writeFileSync(lock, String(now));
    }
    return true;
  };
  // never set and not yet told: told now, once (under the lock, so two starts at once don't both tell), and nothing
  // checked; on from the next check. In a home another user could change nothing is written, so nothing is said:
  // the child pauses there, with install's own line.
  if (autoState(settings, stamp, {runtimeShows}) === 'tell') {
    if (require('./install').unsafeHomeLine(where.home) != null) return {checked: false, why: 'off'};
    // (under a development override: off, and nothing said, as a never-set home always was)
    if (overridden(where, io.env) != null) return {checked: false, why: 'override'};
    if (!takeLock()) return {checked: false, why: 'another start is checking'};
    try {
      if (tellOnly) stampReset();
      const notice = defaultOnLine(where);
      // (another start told it first: nothing to say here)
      if (!markTold(where.home, {now, platform: io.platform})) return {checked: false, why: 'already told'};
      appendHistory(where, {by: 'auto-upgrade', change: 'upgrade check', outcome: 'told', notice}, {host, pid: io.pid, now});
      if (!tellOnly) say(notice);
      return {checked: false, why: 'told', lines: [notice]};
    } finally {
      // (a lock that can't be removed -- a sharing violation on Windows -- goes stale, never replacing a tell already
      // recorded with a throw, which would start the runtime on with no one told: #265's high, F1)
      try { fs.rmSync(lock, {force: true}); } catch (e) { /* goes stale */ }
    }
  }
  if (tellOnly) return {checked: false, why: 'nothing to tell'};
  const last = stamp.lastCheck || 0;
  // the child's fields kept: only lastCheck is this check's. The child saves its own times (when it first saw a version,
  // the last check that reached npm), each later than this check's start: `now` goes on from there until the write
  const writeStamp = (lastCheck) => updateStamp(where.home, (s) => { s.lastCheck = lastCheck; }, {now: now + Math.ceil(performance.now() - began), platform: io.platform});
  if (now - last < period) return {checked: false, why: 'not due'};
  if (!takeLock()) return {checked: false, why: 'another start is checking'};
  const history = (entry) => appendHistory(where, {by: 'auto-upgrade', ...entry}, {host, pid: io.pid, now});
  let record = null;
  try { record = require('./module-record').readModulesRecord(where); } catch (err) { record = null; }
  const override = require('./upgrade').devOverride(io.env, record);
  if (override != null) {
    const notice = `automatic upgrades are off while a development override is set (${override})`;
    try { writeStamp(now); } finally { fs.rmSync(lock, {force: true}); }
    history({change: 'upgrade check', notice, reason: override});
    say(notice);
    return {checked: false, why: 'override', lines: [notice]};
  }
  try {
    const env = Object.assign(allowedEnv(io.env, io.platform), {COUNTINGHOUSE_HOME: where.home});
    // (loaded before the child, which moves <home>/app: this process's own files, when it runs from the home)
    const {OPEN_SESSIONS} = require('./shim-install');
    const {notAskedLine} = require('./daemon-requests');
    const r = await io.exec(io.node, [where.launcher, 'upgrade', '--apply-auto'], {cwd: where.home, env, timeout: timeoutMs});
    if (r.status !== 0) throw new Error(r.status == null ? `no answer within ${timeoutMs / 1000} s` : `exit ${r.status}: ${String(r.stderr).trim().split('\n').pop() || 'no output'}`);
    writeStamp(now);
    // the child prints one line, only that said; and before an upgrade line, up to two more (lib/auto-apply.js,
    // bin/ch-local.js: before it, so a start of an older release, which keeps only the last line, keeps the upgrade
    // line): a shared runtime not asked to restart, and the open sessions' line. Those two, and only those, are said
    // after the upgrade line, in their order. Only the upgrade line is recorded: status replays the last record to a
    // session that opened later, which needs the way back, not advice for the sessions open at the upgrade
    const all = String(r.stdout).split('\n').map((l) => l.trim()).filter(Boolean);
    const last = all.pop();
    const more = [];
    if (last != null && last.startsWith('upgraded ch-local ')) {
      for (const known of [OPEN_SESSIONS, notAskedLine(where)]) {
        if (all[all.length - 1] === known) more.unshift(all.pop());
      }
    }
    // (recorded as the other outcomes are, so status can say the last one to
    // a session that opened after it was told: the reviewer on #136)
    const lines = last != null ? [last, ...more] : [];
    for (const line of lines) {
      if (line === last) history({change: 'upgrade check', notice: line});
      say(line);
    }
    return {checked: true, lines};
  } catch (err) {
    // tried again an hour later, not a whole period
    writeStamp(now - period + RETRY_MS);
    const notice = `automatic upgrade check failed (${err.message}); nothing changed`;
    history({change: 'upgrade check', notice, problem: err.message});
    say(notice);
    return {checked: true, failed: err.message, lines: []};
  } finally {
    fs.rmSync(lock, {force: true});
  }
}

// The first part alone (start, before the runtime's --autoUpgrade): the module's own autoCheck, never a stand-in
// a test put on the exports for the background check
const autoTell = ({where, io, host, now = Date.now()}) => autoCheck({where, io, say: () => {}, host, now, tellOnly: true});

module.exports = {autoCheck, PERIOD_MS, autoTell};
