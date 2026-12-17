'use strict';
// ch-local restart (A5, the final pass): the shared runtime takes what is
// stored now, its sessions asked to resume. A client's restart only attaches
// again to the same running runtime, which stops 10 minutes after its last
// session; so a change that "applies at the next start" needs the runtime
// itself restarted. Through the daemon's requests (lib/daemon-requests.js
// requestRestart: a changed ch-local handed over to, else drained and
// started again with its session table), never a signal. A restart reads
// exactly what any daemon start reads: what is stored, the ceiling's bounds
// applied as at any start.
// Said only as seen:
// - restarted: daemon.json's runtimeStarted changed from the baseline read
//   under start.lock right after the request, AND its socket proves the
//   secret;
// - failed: daemon.json gone and a failed.json there;
// - stopped: daemon.json gone, no failed.json, and no successor within the
//   bound;
// - never "goes on as before" while daemon.json names no socket (it is
//   still restarting).
const fs = require('node:fs');
const path = require('node:path');
const {layout} = require('./home');
const {chLocal, hintCommand} = require('./command-line');

// how long the command watches for the restart: a drain, a runtime's start,
// an old runtime's stop, and 20 s
// the restart's drain bound in whole seconds, as its lines say it
const drainS = () => Math.round(require('./daemon').drainBoundMs() / 1000);
// (a start that makes progress is waited for up to HARD_READY_MS: the longest ready wait, a restart's included)
const restartBoundMs = () => { const d = require('./daemon'); return d.drainBoundMs() + d.HARD_READY_MS + d.STOP_MS + 20000; };
// after a stop, how long a successor is waited for: its runtime's start, a
// stop, and 10 s for its own boot and its wait on start.lock. A fresh daemon's
// start ends within HARD_READY_MS (a silent one within COLD_READY_MS), inside
// those 10 s
const successorWaitMs = () => { const d = require('./daemon'); return d.HARD_READY_MS + d.STOP_MS + 10000; };

// An older client session the shared runtime refuses, said after restart's own result in status's words. It is seen only
// when it tries again. Shim 1.0.0 pauses 30 s at most between tries (relay.rs RETRIES), and one try takes 20 s at most
// (attach.rs BUDGET): with the shared runtime up, a live session is not silent for GAP_MS:
// - refused less than GAP_MS before the restart, or since: said at once;
// - else, where the last upgrade or rollback moved the shim at most MOVED_MS ago, its first try is waited for, up to
//   AFTER_MS; none by then, nothing is said;
// - else nothing, and no wait.
const GAP_MS = 60 * 1000;
const AFTER_MS = 5 * 1000;
const RETRY_MS = 1000;
const MOVED_MS = 10 * 60 * 1000;
// (io.clock: a test's)
const clockOf = (io) => io.clock || {now: () => Date.now(), pause: (ms) => new Promise((r) => setTimeout(r, ms))};
async function sayStillTrying(where, runDir, io, askedAt, say) {
  const clock = clockOf(io);
  const {read, recent, FILE} = require('./protocol-refusals');
  // (read only when its stat changed, as daemon.json is below: on Windows each read is a blocking PowerShell run. A
  // read that failed is made again, RETRY_MS later at the earliest and only where one as long still ends within the wait,
  // but never one that ran past its bound (win-acl); one that worked is kept, whatever it found)
  let lastKey = null;
  let failed = null;
  let until = 0;
  const refused = () => {
    let st;
    try { st = fs.lstatSync(path.join(runDir, FILE)); } catch (e) { return null; }
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (key === lastKey) return null;
    const began = clock.now();
    if (failed != null && failed.key === key && (began < failed.again || began + failed.took > until)) return null;
    let found;
    try { found = read(runDir); } catch (e) {
      if (e.code === 'ETIMEDOUT') lastKey = key;
      else failed = {key, again: clock.now() + RETRY_MS, took: clock.now() - began};
      return null;
    }
    lastKey = key;
    const at = recent(found, clock.now());
    return at != null && askedAt - Date.parse(at) < GAP_MS ? at : null;
  };
  let at = refused();
  if (at == null && shimMovedLately(where, clock.now())) {
    until = clock.now() + AFTER_MS;
    while (at == null && clock.now() < until) {
      await clock.pause(Math.min(200, until - clock.now()));
      at = refused();
    }
  }
  if (at != null) say(require('./packs-command').stillTryingLine(at, io));
}

// (<home>/previous keeps the release from before: its record's shim is the one to compare. An upgrade and a rollback each
// move entries in and out of that folder, so the folder's time is the last release change's, or later where a withdrawn
// pack's removal wrote the kept record anew: a wait for nothing at worst. The record's own time is not used: a copy
// keeps the older one on macOS and Windows. Not read: not known to have moved)
function shimMovedLately(where, now) {
  try {
    const ago = now - fs.statSync(where.previous).mtimeMs;
    if (!(ago <= MOVED_MS && ago > -60 * 1000)) return false;
    const shimOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).shim;
    return require('./shim-install').shimMoved(shimOf(where.previousModulesRecord), shimOf(where.modulesRecord));
  } catch (e) {
    return false;
  }
}

// io.restartWaitMs: a test's bound. -> 0 restarted (or asked of a daemon
// that can't show it, or stopped) | 1 not (said)
async function restart(_, io) {
  const say = (s) => io.stdout.write(s + '\n');
  const fail = (s) => io.stderr.write(`ch-local restart: ${s}\n`);
  const where = layout(io.env, io.homedir);
  if (!fs.existsSync(where.home)) { fail(`nothing is installed: ${where.home} does not exist`); return 1; }
  const d = require('./daemon');
  const runDir = path.join(where.home, 'run', 'daemon');
  const opts = {platform: io.platform, probePipe: io.probePipe || null, ...(typeof io.alive === 'function' ? {alive: io.alive} : {})};
  // (with nothing installed no session can start one: said in place of what comes next. Not known: as any)
  const install = hintCommand(where, 'install --pack <name>', io.platform);
  const nothing = `nothing to restart: no pack is installed; run ${install}`;
  const ended = `the shared runtime stopped and won't start again until a pack is installed; run ${install}`;
  const noneInstalled = () => { try { return require('./packs').nothingToStart(where, undefined, io); } catch (e) { return false; } };
  // it ends with no shared runtime -> the exit code. instead: the line where nothing is installed by now
  const over = (as, line, code, instead) => {
    if (noneInstalled()) { fail(instead); return 1; }
    as(line);
    return code;
  };
  let before = await d.daemonServing(where.home, opts);
  // (there, then gone: a daemon that hands over removes daemon.json before its successor is up, so the successor is
  // waited for)
  if (before.gone === true) {
    before = await successorOf(where, runDir, io, {say, opts});
    if (before.failed != null) return over(fail, cantStartAgain(runDir, before.failed), 1, nothing);
  }
  // (nothing installed: none is started. One that runs is asked all the same: what it took at its start, its sandbox and
  // its certificates too, ends only with it, and a pack added to it would run under that)
  if (!before.serving && noneInstalled()) { fail(nothing); return 1; }
  // (none running: one is started, a gave-up record cleared first -- Matt, 12-01)
  if (!before.serving) {
    const code = await startOne(where, runDir, io, {say, fail, opts});
    if (code !== ANOTHER) return code;
    // (another daemon serves: restarted as any running one, this once; one gone by then is said as such below)
    before = {serving: true, by: 'socket'};
  }
  if (before.by !== 'socket' && before.by !== 'pid') {
    fail(`whether the shared runtime runs can't be told (${path.join(runDir, 'daemon.json')} can't be read); nothing changed`);
    return 1;
  }
  // (a settings file a start refuses would fail every restart, the shared
  // mode then off: refused now, nothing asked -- the reviewer's high, M1)
  const settings = require('./settings').readSettings(where);
  if (settings.error != null) {
    fail(`${settings.error}: a restart would not start; fix it first (\`${chLocal(where, 'settings reset')}\` resets every setting); nothing changed`);
    return 1;
  }
  const bound = Number.isInteger(io.restartWaitMs) ? io.restartWaitMs : restartBoundMs();
  // (a private read only when daemon.json's stat changed: on Windows each is
  // a blocking PowerShell run, and this waits up to minutes -- the
  // closing pass, L3. A read that gave nothing is never kept)
  const file = path.join(runDir, 'daemon.json');
  let lastKey = null;
  let lastJson = null;
  const read = () => {
    let st;
    try { st = fs.lstatSync(file); } catch (e) { lastKey = null; return null; }
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (key === lastKey) return lastJson;
    lastJson = d.readDaemonJson(runDir);
    lastKey = lastJson == null ? null : key;
    return lastJson;
  };
  // (the baseline read under start.lock, right after the request: a restart
  // already under way is not taken for this one -- M2)
  let was;
  const askedAt = clockOf(io).now();
  const asked = await require('./daemon-requests').requestRestart(where.home, {io, platform: io.platform, signal: AbortSignal.timeout(bound),
    underLock: () => { const j = read(); was = j == null ? undefined : (j.runtimeStarted || null); }});
  if (!asked) {
    fail(`the restart could not be asked for (${runDir} is not this user's private folder, its requests file could not be written, or another start held it past ${bound / 1000} s); nothing changed`);
    return 1;
  }
  // (a baseline that can't be known is never taken for a change: asked for,
  // and said as what it is -- M2, N2)
  if (was === null) {
    say(`the restart is asked for; whether the shared runtime has restarted can't be seen here (it was started by an earlier ch-local). It restarts after its running calls finish (up to ${drainS()} s), and its sessions are asked to resume`);
    return 0;
  }
  if (was === undefined && !fs.existsSync(path.join(runDir, 'daemon.json'))) {
    // (gone between the check and the request: an idle stop -- the medium
    // on #147's last round, 7)
    return over(say, 'the shared runtime stopped before the restart was asked for; the next session starts it, with what is stored', 0, nothing);
  }
  if (was === undefined) {
    say(`the restart is asked for; whether the shared runtime has restarted can't be seen here (${path.join(runDir, 'daemon.json')} couldn't be read just now). It restarts after its running calls finish (up to ${drainS()} s), and its sessions are asked to resume`);
    return 0;
  }
  // (the time to watch starts now, the request written: the lock's wait
  // never eats it -- R1. A successor after "gone" is waited for only as long
  // as a daemon takes to start -- N1)
  const until = Date.now() + bound;
  // (said before the wait, which can be long: the runtime lets its calls
  // finish first, within the drain's bound -- a call past it is cut -- the
  // review of ch-local #251, F5 and L4)
  say(`restart requested: the shared runtime lets its running calls finish, for up to ${drainS()} s, then restarts (waiting up to ${Math.round(bound / 1000)} s)`);
  // (with a margin for the successor's own boot and its wait on start.lock:
  // the medium on #147's last round, 6)
  const successorMs = Number.isInteger(io.successorWaitMs) ? io.successorWaitMs : successorWaitMs();
  let goneUntil = null;
  for (;;) {
    const now = read();
    if (now == null && !fs.existsSync(path.join(runDir, 'daemon.json'))) {
      const failed = readFailed(runDir);
      if (failed != null) return over(fail, cantStartAgain(runDir, failed), 1, ended);
      if (goneUntil == null) {
        goneUntil = Date.now() + successorMs;
        say(waitingLine(successorMs));
      }
      if (Date.now() >= Math.min(goneUntil, until)) {
        return over(say, 'the shared runtime stopped and has not started again; the next session starts it, with what is stored', 0, ended);
      }
    } else if (now != null && now.runtimeStarted != null && now.runtimeStarted !== was) {
      const after = await d.daemonServing(where.home, opts);
      if (after.serving && after.by === 'socket') {
        say('the shared runtime restarted; its sessions are asked to resume');
        await sayStillTrying(where, runDir, io, askedAt, say);
        return 0;
      }
    }
    if (Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const last = read();
  if (last != null && last.socket == null) {
    fail(`the shared runtime is still restarting after ${bound / 1000} s (${path.join(runDir, 'daemon.json')} names no socket yet); it serves again once its runtime listens`);
    return 1;
  }
  // (a daemon gone without removing daemon.json -- killed -- serves no
  // request: said, exit 1 -- the medium on #147's last round, 5)
  const still = await d.daemonServing(where.home, opts);
  if (!still.serving) {
    return over(fail, 'the shared runtime\'s daemon has gone without restarting it; the next session starts it, with what is stored', 1, ended);
  }
  // (asked, written, and not yet seen: never "run it again", the request
  // stands -- R1; and no promise it will happen, as status can't show when
  // the runtime restarted -- business's words)
  say(`restart requested; it hasn't happened yet after ${bound / 1000} s. The request stands, and the next restart serves it: there's no need to run \`${chLocal(where, 'restart')}\` again.`);
  return 0;
}

const waitingLine = (ms) => `the shared runtime stopped; waiting up to ${ms / 1000} s for its successor`;
const cantStartAgain = (runDir, failed) => (require('./home').saysNoAnswer(failed) ? require('./home').noAnswer(homeOf(runDir), 'the shared runtime wasn\'t started') : `the shared runtime could not start again (${failed}), so the sessions run their own runtimes for now; ${path.join(runDir, 'failed.json')} records it`);
// <home>/run/daemon -> <home>
const homeOf = (runDir) => path.dirname(path.dirname(runDir));

// The daemon that comes after one that went, waited for as after a restart's stop -> what daemonServing says of it (none
// by then: serving false; a daemon.json that still can't be read: that) | {failed: failed.json's reason}
async function successorOf(where, runDir, io, {say, opts}) {
  const d = require('./daemon');
  const bound = Number.isInteger(io.successorWaitMs) ? io.successorWaitMs : successorWaitMs();
  const until = Date.now() + bound;
  say(waitingLine(bound));
  for (;;) {
    const now = await d.daemonServing(where.home, opts);
    if (now.serving && (now.by === 'socket' || now.by === 'pid')) return now;
    const failed = readFailed(runDir);
    if (failed != null) return {failed};
    // (gone again at the bound: looked at once more, so it is said as none there)
    if (Date.now() >= until && now.gone !== true) return now;
    await new Promise((r) => setTimeout(r, 200));
  }
}

// Sessions on their own runtimes stay there until they reconnect (the shim falls back for the session's life): said
// whenever a shared runtime is started for them (business's words)
const MOVE = 'sessions running their own runtime now move to it when they reconnect (in Claude Code, /mcp) or restart';

// No shared runtime running: start one, as a session would, a gave-up record (failed.json) cleared first, so a start
// is never blocked for its 2 minutes by the one that gave up. Said as seen: started (daemon.json with a socket that
// proves the secret), or gave up again (failed.json back), or not within the bound. Started is this one's daemon
// only. -> 0 | 1 | ANOTHER: another daemon serves, or whose it is can't be told; nothing said
const ANOTHER = 'another';
async function startOne(where, runDir, io, {say, fail, opts}) {
  const d = require('./daemon');
  const failedFile = path.join(runDir, 'failed.json');
  const askedAt = clockOf(io).now();
  // (what it had said, read by the shims' own rule: a record they ignore is none)
  const had = readFailedRecord(runDir);
  if (had != null) {
    try { fs.rmSync(failedFile, {force: true}); } catch (e) { fail(`${failedFile} could not be removed (${e.code || e.message}); nothing changed`); return 1; }
  }
  const spawned = typeof io.spawnDaemon === 'function' ? io.spawnDaemon(['daemon', '--home', where.home], {handoff: ''}) : false;
  if (!spawned) { fail('the shared runtime could not be started: no daemon was spawned; a new session starts one'); return 1; }
  const bound = Number.isInteger(io.restartWaitMs) ? io.restartWaitMs : successorWaitMs();
  const until = Date.now() + bound;
  for (;;) {
    const now = await d.daemonServing(where.home, opts);
    // (only a socket that proves the secret: a live pid or a daemon.json not read is still starting, waited for)
    if (now.serving && now.by === 'socket') {
      if (!(Number.isSafeInteger(spawned) && now.pid === spawned)) return ANOTHER;
      const when = had != null ? require('./packs-command').localIso(had.at, io.env != null ? io.env.TZ : undefined) : null;
      say(had != null ? `the shared runtime had given up (${had.words}, ${when}); that record is cleared, and the shared runtime started; ${MOVE}`
        : `the shared runtime started; ${MOVE}`);
      await sayStillTrying(where, runDir, io, askedAt, say);
      return 0;
    }
    const again = readFailed(runDir);
    if (again != null && require('./home').saysNoAnswer(again)) { fail(cantStartAgain(runDir, again)); return 1; }
    if (again != null) { fail(`the shared runtime could not start (${again}), so the sessions run their own runtimes for now; ${failedFile} records it`); return 1; }
    if (Date.now() > until) { fail(`the shared runtime did not start within ${Math.round(bound / 1000)} s; \`${chLocal(where, 'status')}\` shows how it is`); return 1; }
    await new Promise((r) => setTimeout(r, 200));
  }
}

// failed.json as the shims read it, with when it was written -> {words, at} | null
function readFailedRecord(runDir) {
  const words = readFailed(runDir);
  if (words == null) return null;
  let at = null;
  try { at = JSON.parse(fs.readFileSync(path.join(runDir, 'failed.json'), 'utf8')).at; } catch (e) { at = null; }
  return {words, at: Number.isSafeInteger(at) ? at : Date.now()};
}

// failed.json's reason, if this run directory holds one -> text | null
function readFailed(runDir) {
  // (by the shim's own rule, lib/failed-json.js: a file a session ignores --
  // stale, from the future, of another shape -- is none, so "gave up" is
  // said only while a session would act on it -- the medium on the closing
  // pass, 1; restart's own use was the same gap)
  const {readRecord, NO_ANSWER_EXIT} = require('./failed-json');
  const j = readRecord(runDir);
  const reason = j != null ? j.reason : null;
  // (its runtime got no answer in time about who can change the home: that, not that it never listened)
  if (reason === 'never-listened' && j.exit === NO_ANSWER_EXIT) return require('./home').unanswered(homeOf(runDir));
  const words = {'restarts-exhausted': 'it failed 5 times in 10 minutes', 'never-listened': 'it never listened'};
  return reason == null ? null : words[reason];
}

module.exports = {restart, readFailed, restartBoundMs, successorWaitMs};
