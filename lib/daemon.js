'use strict';
// ch-local daemon --home <abs> (countinghouse's shared-runtime design, #236,
// section 6, "Starting"): the one runtime this user's sessions share. The
// native shim spawns it with the home as its working directory and a cleared
// environment (shim.json's), and releases start.lock at once.
//
// 1. SIGHUP is ignored from the first line, so the daemon outlives the shim's
//    parent ending.
// 2. --home must be absolute and name the working directory.
// 3. start.lock (<home>/run/daemon/start.lock, lib/lock.js's protocol) is
//    taken as the first act, waiting behind the shim's release.
// 4. daemon.json is checked again under the lock: a live pid whose socket
//    proves the secret is another daemon, and this one exits 0 at once.
//    Anything else there is stale.
// 5. The runtime starts on its session socket (start's session mode: the
//    home given, its environment shim.json's allowlist, its own process
//    group), and daemon.json ({pid, socket, runtimeVersion, daemonVersion,
//    started}, 0600) is written once the runtime has told this daemon it
//    listens on that socket AND the socket proves the secret, within
//    READY_MS. Then the lock is released, and the runtime runs on. A runtime
//    not adopted (no tell, a timeout, daemon.json not written) is stopped,
//    and its end awaited; a first one that never listened writes failed.json
//    after GRACE_MS of that wait, so the shim that started this daemon falls
//    back inside its 28 s.
// 6. Supervised (C3a): a runtime that ends unasked is restarted, under
//    start.lock, at once and then after 1, 5 and 30 s, each one handed the
//    session table; after 5 failures in 10 minutes, failed.json and an exit.
//    The idle stop, and a SIGINT or SIGTERM, stop it; then daemon.json goes,
//    under start.lock, if it is still this daemon's. failed.json's `signal`
//    is null: start's spawn reports a signal death as exit 1.
// Where it listens (C4c, lib/session-socket.js): on Windows a named pipe,
// its name random per runtime start, so daemon.json is rewritten at each
// restart; on POSIX <home>/run/daemon/sessions.sock, or the long-home
// fallback. The run directory is passed as --sessionDir (countinghouse C2).
// On Windows the home, <home>/run and <home>/run/daemon pass win-acl.js
// privateProblem, the two run directories made private by DACL first, and
// daemon.json and failed.json are created with an owner-only DACL.
//
// 7. Upgrades (C3b): <home>/run/daemon/requests (lib/daemon-requests.js),
//    which an install appends to. A runtime that changed is drained, and
//    restarted with the table under start.lock. A ch-local that changed is
//    drained; then, under start.lock, daemon.json goes, the runtime stops,
//    and a new daemon is started with the table on its fd 3 (never in argv
//    or env; the secret is never in it). This daemon exits once the new one
//    has written daemon.json. A failed handoff starts the new one empty.
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const {PROTOCOL} = require('./session-protocol');
const path = require('node:path');
const debug = require('node:util').debuglog('ch-local');
const {withLockFile} = require('./lock');
const {readPrivateIn} = require('./private-file');
const {createSessionTable, KEEPS} = require('./session-table');
const {readRequests, emptyRequests} = require('./daemon-requests');
const {SOCKET, isPipeName, socketFor, socketDirProblem, socketOk} = require('./session-socket');

// How long a runtime may take to listen. With the shim's longest retry gap
// (30 s) and one handshake (5 s), inside a restored session's 60 s reconnect
// window.
const READY_MS = 20000;
// A first start with provably nothing to restore may go on to this, counted
// from the daemon's own process start: inside the 28 s of the shim that
// started it (shim/src/attach.rs COLD_BUDGET), whose clock began before the
// spawn: at most 1 s of late spawn, then this, then 2 s for the last probe,
// daemon.json and the handshake, or, when it never listened, for GRACE_MS and
// failed.json (on a busy machine a cold start can outlast the plain 20 s
// budget). A cold start's first PowerShell run (lib/win-acl.js
// FIRST_BOUND_MS) is bounded well under this, so its refusal is said in
// time; raising this, or that, keeps the gap (test/win-acl-first-bound.test.js).
const COLD_READY_MS = 25000;
// A start that visibly makes progress -- its control channel up, its session table taken (start.js onProgress) -- is
// waited for past its plain bound: this long after its last progress, never past HARD_READY_MS from its own start. A
// silent one still fails at its plain bound. Meanwhile starting.json tells the shims to wait for it rather than start
// a runtime of their own
const PROGRESS_MS = 20000;
const HARD_READY_MS = 60000;
// The first runtime's wait. The longer one only when nothing can be waiting to
// resume: no handoff at all (not an empty one, nor a --handoff whose pipe
// could not be read: handedOver), an empty table,
// and no daemon.json left behind (a crashed daemon's, readable or not; an idle
// stop removes its own). Anything that can't be judged keeps `ready`, as does
// a daemon that has already used the time (never shorter than `ready`).
// elapsed: since this process began, on a monotonic clock (never read as
// less than 0, so the wait is never past `cold`).
// {handoff, handedOver, rows, leftover, ready, cold, elapsed} -> ms
function firstReadyMs({handoff, handedOver = false, rows, leftover, ready, cold, elapsed = 0}) {
  if (handoff != null || handedOver !== false || rows !== 0 || leftover !== false) return ready;
  return Math.max(ready, cold - Math.max(0, elapsed));
}
// a stopped runtime's end, awaited at most this long: start's SIGKILL comes
// at 13 s (SESSION_KILL_MS), so 2 s are left for the kill and the exit to be
// seen; kept at 15 s, as the restart's drain bound and the session window
// are counted from it (DRAIN_SESSION_MS)
const STOP_MS = 15000;
// a first runtime that never listened: its moment to end on the signal before
// failed.json is written
const GRACE_MS = 500;
// after the last session leaves (#236 section 6, daemonIdleMinutes)
const IDLE_MS = 10 * 60 * 1000;
// restarts: at once, then 1, 5 and 30 s; 5 failures in 10 minutes give up
const BACKOFF_MS = [0, 1000, 5000, 30000];
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
// the requests file's poll; a drain's wait for in-flight calls, unless the
// runtime says drained first: drainBoundMs
const POLL_MS = 1000;
// a refused read of the requests file is tried again after this (M2)
const REFUSED_RETRY_MS = 12000;
// (an answer's way back after its call's own timeout)
const DRAIN_MARGIN_MS = 2000;
// a repeat of the stop signal within this of the first is the same stop
const REPEAT_MS = 2000;
const PROBE_MS = 2000;
const SECRET_FORM = /^[0-9a-f]{64}\n?$/;

const hmac = (secret, ...parts) => crypto.createHmac('sha256', secret).update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const frame = (kind, obj) => { const b = Buffer.from(JSON.stringify(obj)); const h = Buffer.alloc(5); h.write(kind, 0, 'ascii'); h.writeUInt32BE(b.length, 1); return Buffer.concat([h, b]); };

// Whether the socket proves the secret (contract 2's HELLO and PROVE; AUTH is
// never sent, so no session opens) -> Promise<boolean>
// Used on a socket this daemon's own runtime has just told it listens on;
// a daemon.json's, read from disk, goes through probeRecorded.
function probe(socket, secret, ms = PROBE_MS, {platform = process.platform} = {}) {
  // its own runtime's unix socket, by absolute path, or on Windows its named
  // pipe and nothing else: never a host and port
  const ok = platform === 'win32' ? isPipeName(socket) : (typeof socket === 'string' && path.isAbsolute(socket));
  if (!ok) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    let buf = Buffer.alloc(0);
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); c.destroy(); resolve(v); } };
    const nc = crypto.randomBytes(32);
    const c = net.createConnection(socket);
    const timer = setTimeout(() => finish(false), ms);
    // (the protocol the runtime speaks: one it would refuse, and count as an old shim -- the Reviewer's H1 on #255)
    c.on('connect', () => c.write(frame('H', {protocol: PROTOCOL, nc: nc.toString('base64')})));
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 5) return;
      if (String.fromCharCode(buf[0]) !== 'P') return finish(false);
      const n = buf.readUInt32BE(1);
      if (n > 4096) return finish(false);
      if (buf.length < 5 + n) return;
      try {
        const prove = JSON.parse(buf.subarray(5, 5 + n).toString('utf8'));
        const ns = Buffer.from(String(prove.ns), 'base64');
        const ms2 = Buffer.from(String(prove.ms), 'base64');
        const want = hmac(secret, 'ch-server', Buffer.from([PROTOCOL]), nc, ns);
        return finish(ns.length === 32 && ms2.length === want.length && crypto.timingSafeEqual(ms2, want));
      } catch (e) {
        return finish(false);
      }
    });
    c.on('error', () => finish(false));
    c.on('close', () => finish(false));
  });
}

// A daemon.json's socket, which may be stale and on Windows taken by anyone:
// there, PowerShell's probe (lib/pipe-probe.js: Identification only, the
// pipe's owner this user, SYSTEM or Administrators, then the PROVE); on
// POSIX the socket is in the private run directory, and probe() serves.
const probeRecorded = (socket, secret, {platform = process.platform, probePipe = null} = {}) => (platform === 'win32'
  ? (probePipe || require('./pipe-probe').probePipe)(socket, secret, PROBE_MS)
  : probe(socket, secret, PROBE_MS, {platform}));

const readSecret = (runDir) => {
  try {
    const text = readPrivateIn(runDir, 'secret', 80).toString('utf8');
    return SECRET_FORM.test(text) ? Buffer.from(text.slice(0, 64), 'hex') : null;
  } catch (e) {
    return null;
  }
};
const daemonJsonOf = (runDir) => JSON.parse(readPrivateIn(runDir, 'daemon.json', 4096).toString('utf8'));
const readDaemonJson = (runDir) => {
  try {
    return daemonJsonOf(runDir);
  } catch (e) {
    return null;
  }
};

// daemon.json for a check from outside the daemon (daemonServing): one that is there but can't be read is looked at
// again after each of LOOK_AGAIN_MS, no look begun LOOK_BOUND_MS after the first has ended (a first read on Windows may
// itself take long: one that ran out of its time is looked at again too). A daemon handing over removes it, and the next
// one writes it once its runtime listens; a read on Windows waits for a PowerShell run, so the file can go within it.
// One found gone is looked for once more, while a look is left, before it is taken for gone. Never there at the first
// look: not waited for.
// -> {recorded}, the object | {never: true}, not there at the first look | {gone: true, why}, there and gone | {why},
// the last failed read's code (NODE_DEBUG=ch-local names each)
const LOOK_AGAIN_MS = [200, 500, 1000, 1500];
const LOOK_BOUND_MS = 5000;
async function lookAtDaemonJson(runDir, pause) {
  // (any other error is a file that can't be read, never one that isn't there)
  const there = () => {
    try { fs.lstatSync(path.join(runDir, 'daemon.json')); return true; } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; }
  };
  if (!there()) return {never: true};
  let until = null;
  let gone = false;
  let why = null;
  for (let i = 0; ; i++) {
    if (i > 0 && !there()) {
      if (gone) return {gone: true, why};
      gone = true;
      debug('daemon.json, look %d: gone', i + 1);
    } else {
      gone = false;
      try {
        const recorded = daemonJsonOf(runDir);
        if (recorded != null) return {recorded};
        why = 'empty';
      } catch (e) {
        why = e.code || e.name;
      }
      debug('daemon.json, look %d: not read (%s)', i + 1, why);
    }
    if (until == null) until = performance.now() + LOOK_BOUND_MS;
    // (no look left: one that has gone by now is gone, not a file that can't be read)
    if (i >= LOOK_AGAIN_MS.length || performance.now() + LOOK_AGAIN_MS[i] > until) return there() ? {why} : {gone: true, why};
    await pause(LOOK_AGAIN_MS[i]);
  }
}

// starting.json, as the shim reads it (shim/src/starting.rs): exactly {v: 1, pid, at, until}, read as daemon.json is;
// fresh while `until` is ahead (within the ceiling) and its daemon alive -> {at, until}, or null
const readStarting = (runDir, {now = Date.now(), alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }} = {}) => {
  let o;
  try { o = JSON.parse(readPrivateIn(runDir, 'starting.json', 512).toString('utf8')); } catch (e) { return null; }
  if (o == null || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).length !== 4 || o.v !== 1) return null;
  const whole = (n) => Number.isSafeInteger(n) && n > 0;
  if (!whole(o.pid) || !whole(o.at) || !whole(o.until)) return null;
  if (o.until <= now || o.until > now + HARD_READY_MS + 5000 || !alive(o.pid)) return null;
  return {at: o.at, until: o.until};
};

// daemon.json read plainly, for the daemon's identity check on its own file
// (writeMine, removeMine): a regular file under one name, never a link, at
// most 4096 bytes. Not the private read, whose Windows ACL check is a
// blocking PowerShell run, two more per restart while shims wait inside
// their attach (the closing pass, L3). -> the object, or null
const readOwnDaemonJson = (runDir) => {
  const file = path.join(runDir, 'daemon.json');
  let fd = null;
  try {
    // (a link refused on every platform: Windows has no O_NOFOLLOW)
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096) return null;
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    return null;
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (e) { /* closed */ }
  }
};

// <home>/run and <home>/run/daemon, made 0700 if missing. On Windows (C4c)
// neither may be a link or a junction; both get a protected DACL (this user
// and SYSTEM, inherited by what is made in them), and must then pass
// privateProblem, checked as directories (an inherit-only rule for anyone
// else flows into the files), in one PowerShell run. -> {runDir} or {problem}
function ensureRunDir(home, {platform = process.platform, winAcl = null} = {}) {
  const run = path.join(home, 'run');
  const runDir = path.join(run, 'daemon');
  const made = require('./private-write').ensurePrivateDirs([run, runDir], {platform, winAcl});
  return made.problem != null ? made : {runDir};
}

// (writePrivate: lib/private-write.js, shared with start's held-back file)
const {writePrivate} = require('./private-write');

// A drain's bound: the longest a call may still be inside its own timeout --
// the requestTimeout setting's largest value, which no start, live set or
// session's confirmed loosening goes past (lib/settings.js) -- and
// DRAIN_MARGIN_MS. Only a bound: the runtime says drained once its calls
// have ended, and a runtime that ends ends the wait too. Not what is stored
// now: the runtime may run with another value (set live since, a session's
// loosening, a file edited by hand or holding another key it can't read).
// The drain runs outside start.lock (the stop and the restart take it
// after), so the bound never makes that lock look stale.
// At most DRAIN_SESSION_MS, though: the runtime closes its idle sessions'
// connections as it drains, which starts each one's 60 s reconnect window,
// and their reattach is refused meanwhile; past 60 s the runtime ends them
// and their rows, with confirmed loosenings and locks, are lost at the
// restart. After the drain the restart still waits for start.lock and stops
// the old runtime (STOP_MS at most), all inside that window: so the drain
// takes 60 s less STOP_MS less 5 s for the lock and the restart, and a call
// longer than that is cut, as before A13, while every other session resumes
// (the final pass on #148, and its medium; the runtime keeping a session its
// own drain detached is a countinghouse row). -> ms
const SESSION_WINDOW_MS = 60000;
const DRAIN_SESSION_MS = SESSION_WINDOW_MS - STOP_MS - 5000;
function drainBoundMs() {
  return Math.min(require('./settings').entryOf('requestTimeout').max + DRAIN_MARGIN_MS, DRAIN_SESSION_MS);
}
// A final stop's drain (a stop signal): as long as a call may still run, and
// the margin. No session resumes into a runtime after it, so the restart's
// session-window cap doesn't apply, and a call longer than that cap is
// answered and billed rather than cut. -> ms
function stopDrainBoundMs() {
  return require('./settings').entryOf('requestTimeout').max + DRAIN_MARGIN_MS;
}
const {preloadForSwap} = require('./swap-preload');

const version = (file) => { try { return String(JSON.parse(fs.readFileSync(file, 'utf8')).version); } catch (e) { return 'unknown'; } };
// the version of the code this process runs, read once as daemon.js loads at
// the process's start: never the disk's later, which an install that swaps
// app/ meanwhile changes under it (A6, the final pass)
const RUNNING_VERSION = version(path.join(__dirname, '..', 'package.json'));

// the runtime, in start's session mode -> Promise<exit code>.
// opts: {socket, sessionDir, home, signal (abort stops the runtime), onListening(msg)}
// The re-exec handoff (C3b): the table, as one frame on the new daemon's fd
// 3, a 4-byte big-endian length and {v: 1, sessions, declines}. It never
// goes in argv or env, and the secret is never in it.
const MAX_HANDOFF = 32 * 1024 * 1024;
function encodeHandoff(restore) {
  const body = Buffer.from(JSON.stringify({v: 1, sessions: restore.sessions, declines: restore.declines}));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}
// -> {sessions, declines} or null
function decodeHandoff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const n = buf.readUInt32BE(0);
  if (n > MAX_HANDOFF || buf.length !== 4 + n) return null;
  try {
    const t = JSON.parse(buf.subarray(4).toString('utf8'));
    return t != null && t.v === 1 && Array.isArray(t.sessions) && Array.isArray(t.declines) ? t : null;
  } catch (e) {
    return null;
  }
}

// (onProgress too: a start that makes progress -- its control channel up,
// its session table taken -- is waited for past the plain bound)
function defaultRun({socket, sessionDir, home, signal, onListening, onTold, onProgress, onControl, restore, onRestoreRefused}, io) {
  return require('./start').start({passThrough: [], session: {socket, sessionDir, home, signal, onListening, onTold, onProgress, onControl, restore, onRestoreRefused}}, io);
}

// {home, handoff?} -> exit code. handoff: the bytes read from fd 3 when
// started with --handoff (C3b). run: the runtime's start, for the tests.
// (the shared runtime's log, closed once the daemon ends, its lines written:
// C-daemon-log)
async function daemon(args, io, opts) {
  const held = {log: null};
  try {
    return await daemonRun(args, io, opts, held);
  } catch (e) {
    // (an end no one said: in the log as well, before it goes)
    if (held.log != null) held.log.write(`ch-local daemon: ended by an error: ${(e && e.stack) || e}`);
    throw e;
  } finally {
    if (held.log != null) await held.log.close();
  }
}

async function daemonRun({home: given, handoff = null, handedOver = false}, io, {run = defaultRun} = {}, held = {}) {
  // (the home as given until it is checked; from then on its real path, the folder checked -- its run folder, log,
  // socket and failed.json all in it, never through a link that could be swapped since. Said as given)
  let home = given;
  if (typeof io.ignoreSignal === 'function') io.ignoreSignal('SIGHUP');
  const fail = (s, code = 1) => { io.stderr.write(`ch-local daemon: ${s}\n`); return code; };
  const say = (s) => io.stderr.write(`ch-local daemon: ${s}\n`);
  // failed.json as this process began (before its own checks, which take a
  // while on Windows), by what a new one changes
  const failedKey = () => { try { const st = fs.lstatSync(path.join(home, 'run', 'daemon', 'failed.json')); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch (e) { return null; } };
  const failedBefore = failedKey();
  const platform = io.platform || process.platform;
  let cwdReal = null;
  let homeReal = null;
  try {
    // (both by the kernel's real path: the same folder, spelled two ways, is one)
    cwdReal = fs.realpathSync.native(io.cwd);
    homeReal = fs.realpathSync.native(home);
  } catch (e) {
    return fail(`the home ${given} could not be read (${e.code || e.message})`, 2);
  }
  if (cwdReal !== homeReal) return fail(`--home ${given} is not the working directory`, 2);
  home = homeReal;
  const owned = require('./home').homeOwnershipProblem(homeReal, platform, {fileAcl: io.winAcl != null ? io.winAcl.fileAcl : undefined});
  if (owned != null) return fail(`--home ${given}: ${owned}`, 2);
  const made = ensureRunDir(home, {platform, winAcl: io.winAcl || null});
  if (made.problem != null) return fail(`--home ${given}: ${made.problem}`, 2);
  const runDir = made.runDir;
  // The shared runtime's log (C-daemon-log, lib/runtime-log.js): the shim
  // starts this daemon with its output discarded, so its own lines and its
  // runtime's go to <runDir>/runtime.log -- appended to as it is, and
  // rotated by size only by the daemon that has the home (own(), below;
  // never a second daemon that finds one serving). One
  // that can't be used is said where the daemon's lines go anyway, and the
  // daemon serves on.
  if (io.runtimeLog !== false) {
    const log = require('./runtime-log').openRuntimeLog(runDir, {platform, acl: io.winAcl || null, ...(io.runtimeLogOptions || {})});
    held.log = log;
    const plain = io.stderr;
    const tee = {write: (s) => { try { plain.write(s); } catch (e) { /* none */ } log.write(s); return true; }};
    io = new Proxy(io, {get: (t, k) => (k === 'stderr' ? tee : k === 'runtimeOutput' ? log : t[k]), set: (t, k, v) => { t[k] = v; return true; }});
    if (log.problem != null) say(`its log: ${log.problem}`);
  }
  // (this branch only: when each step of a start is reached, since this process began)
  globalThis.chStep = (what) => say(`step: ${what} at ${Math.round(process.uptime() * 1000)} ms`);
  globalThis.chStep('the daemon has its log');
  // (it outlives an install's swap of <home>/app: every module it may
  // require later is loaded from this release now, lib/swap-preload.js)
  try { preloadForSwap(); } catch (err) { return fail(`this ch-local could not be loaded whole (${err.code || err.message})`); }
  // the socket for one runtime start: on Windows a new pipe name each time;
  // on POSIX always the same path, its fallback directory checked once here
  const env = io.env || process.env;
  const pickSocket = () => socketFor(runDir, {platform, env}).socket;
  if (platform !== 'win32') {
    const {fallback} = socketFor(runDir, {platform, env});
    const why = fallback != null ? socketDirProblem(fallback) : null;
    if (why != null) return fail(`--home ${given}: ${why}`, 2);
  }
  const lockFile = path.join(runDir, 'start.lock');
  const readyMs = Number.isInteger(io.daemonReadyMs) ? io.daemonReadyMs : READY_MS;
  const progressMs = Number.isInteger(io.daemonProgressMs) ? io.daemonProgressMs : PROGRESS_MS;
  const hardReadyMs = Number.isInteger(io.daemonHardReadyMs) ? io.daemonHardReadyMs : HARD_READY_MS;
  // (a test's short ready wait is the cold one too, unless it names its own)
  const coldReadyMs = Number.isInteger(io.daemonColdReadyMs) ? io.daemonColdReadyMs : Number.isInteger(io.daemonReadyMs) ? io.daemonReadyMs : COLD_READY_MS;
  const stopMs = Number.isInteger(io.daemonStopMs) ? io.daemonStopMs : STOP_MS;
  const graceMs = Number.isInteger(io.daemonGraceMs) ? io.daemonGraceMs : GRACE_MS;
  const idleMs = Number.isInteger(io.daemonIdleMs) ? io.daemonIdleMs : IDLE_MS;
  const backoff = Array.isArray(io.daemonBackoffMs) ? io.daemonBackoffMs : BACKOFF_MS;

  // the session table, in memory only, across this daemon's runtimes, and
  // across a re-exec through the handoff
  const table = createSessionTable({warn: say});
  if (handoff != null) {
    const t = decodeHandoff(handoff);
    if (t == null) say('the handoff from the previous daemon could not be read: starting with an empty session table');
    else {
      const {kept, loosened} = table.seed(t);
      say(`the previous daemon handed over ${kept} session(s)${loosened > 0 ? `; ${loosened} session(s) lost loosenings, which a handover never carries` : ''}`);
    }
  }
  const pollMs = Number.isInteger(io.daemonPollMs) ? io.daemonPollMs : POLL_MS;
  const drainMs = Number.isInteger(io.daemonDrainMs) ? io.daemonDrainMs : drainBoundMs();
  // (a final stop's bound; io.daemonStopDrainMs, then io.daemonDrainMs, are the tests')
  const stopDrainMs = Number.isInteger(io.daemonStopDrainMs) ? io.daemonStopDrainMs : Number.isInteger(io.daemonDrainMs) ? io.daemonDrainMs : stopDrainBoundMs();
  let loopDone = false;     // the supervisor loop has ended (stopped, or gave up)
  const drainTimers = io.daemonDrainTimers || {setTimeout, clearTimeout};
  const selfPackage = typeof io.daemonPackage === 'string' ? io.daemonPackage : path.join(__dirname, '..', 'package.json');
  // (a test's own package stands in for the code, read at this start)
  const runningVersion = typeof io.daemonPackage === 'string' ? version(io.daemonPackage) : RUNNING_VERSION;
  const runtimePackage = path.join(home, 'app', 'node_modules', 'countinghouse', 'package.json');
  let drained = null;       // resolves the wait after a drain
  let current = null;       // the runtime now running
  const live = new Set();   // every runtime started and not yet ended: one replaced may outlive its stop
  // a runtime was started while one before it still ran: from then on the
  // rows can't be shown complete (that one's later tells are dropped, and it
  // may change its sessions past them) until a restore hands no session and
  // they go. Set at the start, never at the restore, which start.js builds
  // later, once the new runtime's channel is ready: the old one may have
  // ended by then. (One that never ends keeps it set at each start: fail
  // closed while it may still serve sessions)
  let untrusted = false;
  let stopping = false;     // an idle stop or a signal: its end is no failure
  let idleTimer = null;
  let isIdle = false;       // the runtime's last word: idle, or busy
  const armIdle = () => {
    if (idleTimer != null || stopping) return;
    idleTimer = setTimeout(() => { idleTimer = null; idleStop().catch((e) => say(`the idle stop failed (${e.message})`)); }, idleMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  // (only the current runtime's: startRuntime's handle passes on its own
  // tells while it is current, never once replaced)
  const onTold = (m) => {
    if (m.type === 'drained') { if (drained != null) drained(); return; }
    if (m.type === 'busy') { isIdle = false; clearTimeout(idleTimer); idleTimer = null; return; }
    if (m.type === 'idle') { isIdle = true; armIdle(); return; }
    table.told(m);
  };

  // one runtime, in start's session mode -> its handle
  let requestsAtStart = 0;
  // the main loop's wait, woken as a runtime starts: it then watches the new
  // one (its caller assigns current in the same tick, before the loop runs),
  // never only the one replaced, which may outlive its stop
  let swapWake = null;
  const startRuntime = () => {
    // (the requests file's size as this runtime starts: a restart asked
    // within it was written before this start read what is stored -- R3)
    try { requestsAtStart = fs.lstatSync(path.join(runDir, require('./daemon-requests').NAME)).size; } catch (e) { requestsAtStart = 0; }
    const h = {ended: null, told: false, request: null, stop: new AbortController(), socket: pickSocket(), progressAt: null, progress: null, boundMs: null};
    if (live.size > 0) untrusted = true;
    live.add(h);
    // (its generation starts here, the one place: no await from here to the
    // caller's `current = startRuntime()`, so no tell of the runtime before
    // it is stamped with this one's; h.gen: its own, for what it tells once
    // replaced)
    h.gen = table.nextGeneration();
    if (swapWake != null) { const wake = swapWake; swapWake = null; wake(); }
    // A runtime replaced is no longer this daemon's: one that outlived its
    // stop may still tell, and ask for the table, and no session word of it
    // reaches the table (a late session-resume would make a row the table
    // can't trust, a late restore spend another's reset or free its marked
    // rows). Its declines do: a decline only adds refusals. A runtime
    // started while one before it still runs is handed no session: that one
    // may still change what its sessions hold, past what the table was told,
    // so no row can be shown complete; each session resumes by its shim's
    // replay instead (declines are kept). The mark stays until a runtime is
    // handed no session, so a start between that died before asking leaves
    // it for the next
    // (a replaced runtime's decline is its own generation's: a bad restore
    // drops it with the earlier ones)
    const toldBy = (m) => { if (current === h) onTold(m); else if (m != null && m.type === 'decline') table.told(m, {gen: h.gen}); };
    const restoreFor = (reads) => {
      // (the usual shape, tells included, so a replaced runtime reads it as
      // one: no session, and the table's declines, since a runtime takes
      // declines it isn't handed as none; the table untouched)
      if (current !== h) return Object.assign({type: 'restore', sessions: [], declines: table.declines(), reset: []}, Array.isArray(reads) && reads.includes(KEEPS[0]) ? {tells: KEEPS.slice()} : {});
      if (!untrusted) return table.restore(reads);
      say('a runtime outlived its stop since the session table was last handed on: this runtime is handed no session; each session resumes by its shim\'s replay');
      const r = table.restore(reads, {sessions: false});
      // (cleared only once the table has dropped its rows: a throw before
      // leaves the mark with them)
      untrusted = false;
      return r;
    };
    // (its progress toward listening: the last kind and when)
    const onProgress = (what) => { globalThis.chStep(`progress ${what}`); if (what === 'control' || what === 'table') { h.progressAt = performance.now(); h.progress = what; } };
    const onListening = (m) => { if (m != null && m.type === 'listening' && m.socket === h.socket) h.told = true; };
    h.exited = Promise.resolve()
      .then(() => run({socket: h.socket, sessionDir: runDir, home, signal: h.stop.signal, onListening, onTold: toldBy, onProgress, onControl: (fn) => { h.request = fn; }, restore: restoreFor,
        // only the runtime still current: a late word from one that has been
        // replaced (it crashed during its restore) never clears the table
        onRestoreRefused: (code) => {
          if (current !== h) return;
          // (a line per code that refused() acts on as it says; a code not
          // known, none)
          const line = code === 'CONTROL_RESTORE_DONE' ? 'the runtime started without the session table (it arrived after the runtime stopped waiting): session state reported by earlier runtimes is dropped; this runtime\'s own sessions and every decline are kept, and dropped sessions resume through their shim\'s replay' : code === 'CONTROL_BAD_RESTORE' ? 'the runtime refused the session table (a row or decline it won\'t take): session state reported by earlier runtimes is dropped, their declines too; this runtime\'s own sessions and declines are kept, and dropped sessions resume through their shim\'s replay' : null;
          if (line != null) say(line);
          table.refused(code);
        }}, io))
      .then((c) => { h.ended = {code: c}; live.delete(h); return c; }, (err) => { h.ended = {code: 1, err}; live.delete(h); return 1; });
    // ready: our own runtime told us it listens on this socket (an older
    // runtime's socket can prove a secret too), AND the socket proves it
    // Past the plain bound, a start that made progress is waited for: PROGRESS_MS after its last, never past
    // HARD_READY_MS (or the plain bound, if longer) from the wait's start; said once, and starting.json written for the
    // shims, so they wait for it rather than start runtimes of their own. h.boundMs: how long it was waited for.
    h.ready = async(bound = readyMs) => {
      const began = performance.now();
      const ceiling = began + Math.max(bound, hardReadyMs);
      const untilNow = () => Math.min(ceiling, Math.max(began + bound, h.progressAt != null ? h.progressAt + progressMs : 0));
      let said = null;
      let ok = false;
      // (when starting.json was first written: the start's "since", never moved by a rewrite)
      let since = null;
      try {
        // (a stop meanwhile ends the wait: its caller says it, and no shim is told to wait for a daemon going away)
        while (h.ended == null && !stopping && performance.now() < untilNow()) {
          if (h.told) {
            const secret = readSecret(runDir);
            if (secret != null && await probe(h.socket, secret, 500)) { ok = true; return true; }
          }
          // (only once the plain bound has passed: a start inside it is no slower than usual, and says nothing)
          if (h.progressAt != null && performance.now() >= began + bound) {
            if (said !== h.progress) {
              said = h.progress;
              say(`the runtime is still starting (${h.progress === 'control' ? 'its control channel is up' : 'it took the session table'}): waiting up to ${Math.round(Math.max(bound, hardReadyMs) / 1000)} s`);
            }
            if (since == null) since = Date.now();
            writeStarting(since, Date.now() + Math.max(0, untilNow() - performance.now()));
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      } finally {
        h.boundMs = Math.round(untilNow() - began);
        if (since != null) removeStarting();
      }
    };
    // stopped (SIGTERM, then start's SIGKILL), and its end awaited within a
    // bound, so a hung one never holds start.lock -> whether it ended
    // ms: how long (the stop's bound), for a caller that waits in two parts
    h.abandon = async(ms = stopMs) => {
      h.stop.abort();
      let timer = null;
      const gone = await Promise.race([h.exited.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), ms); })]);
      clearTimeout(timer);
      return gone;
    };
    return h;
  };
  const exitOf = (h) => (h.ended != null && Number.isSafeInteger(h.ended.code) ? h.ended.code : null);
  // failed.json (#236 section 6): the shims fall back to their own runtimes
  // for 2 minutes (or until `ch-local restart`) instead of starting daemon after daemon
  // starting.json: a start making progress, for the shims (shim/src/attach.rs): {v: 1, pid, at, until} -- this daemon's
  // pid, and until when it waits; written as daemon.json is (private, atomic), rewritten only when `until` moves
  let startingUntil = null;
  // at: when the wait past the plain bound began; until rounded UP to the second, never before the daemon's own deadline
  const writeStarting = (at, until) => {
    const u = Math.ceil(until / 1000) * 1000;
    if (startingUntil === u) return;
    try { writePrivate(runDir, 'starting.json', `${JSON.stringify({v: 1, pid: io.pid, at, until: u})}\n`); startingUntil = u; } catch (e) { say(`starting.json could not be written (${e.code || e.message})`); }
  };
  const removeStarting = () => { startingUntil = null; try { fs.rmSync(path.join(runDir, 'starting.json'), {force: true}); } catch (e) { /* gone */ } };
  const writeFailed = (reason, exit) => {
    try {
      writePrivate(runDir, 'failed.json', `${JSON.stringify({v: 1, at: Date.now(), exit: Number.isSafeInteger(exit) ? exit : null, signal: null, reason})}\n`);
    } catch (e) {
      say(`failed.json could not be written (${e.code || e.message})`);
    }
  };
  let mine = null;
  let wake = null;          // ends a backoff's sleep at a stop signal
  const removeMine = () => {
    const now = platform === 'win32' ? readOwnDaemonJson(runDir) : readDaemonJson(runDir);
    if (mine != null && now != null && now.pid === mine.pid && now.started === mine.started) fs.rmSync(path.join(runDir, 'daemon.json'), {force: true});
  };
  // a SIGINT or SIGTERM to the daemon stops it, not a restart. The first
  // drains the runtime first, as an upgrade's does (drainWait, bounded by
  // stopDrainBoundMs): its calls answered and billed, its charges written,
  // then the stop. One that comes during a restart's or an upgrade's drain of
  // the same runtime joins that drain, within its bound, and stops after it
  // (a cancel never loses billing). A second signal, or one before the
  // runtime is adopted, stops it at once.
  let stopSignals = 0;
  let firstSignalAt = null;
  let drainFirst = null;    // drainWait, once it is defined below
  let drainOf = () => null; // the drain under way of a runtime, once defined below
  let drainingNow = false;  // a drainWait asking its runtime
  // A drain that ran out its bound: the stop then starts the runtime's own
  // drain (a SIGTERM on POSIX, its control channel closed on Windows), which
  // gives a call still running until start's kill (SESSION_KILL_MS)
  const ranOut = (ms, then) => `the drain reached its ${Math.round(ms / 1000)} s limit; ${then} (a call still running gets up to ${require('./start').SESSION_KILL_MS / 1000} s more, then is cut)`;
  // (a repeat within REPEAT_MS of the first signal is the same stop, as the
  // runtime takes it (countinghouse lib/shutdown.js): ignored, never the
  // second signal that stops at once; on a monotonic clock, io.daemonNow
  // the tests')
  const signalNow = () => (typeof io.daemonNow === 'function' ? io.daemonNow() : performance.now());
  if (typeof io.trapSignals === 'function') {
    io.trapSignals(() => {
      const at = signalNow();
      if (firstSignalAt != null && at - firstSignalAt < REPEAT_MS) return;
      if (firstSignalAt == null) firstSignalAt = at;
      stopSignals += 1;
      const h = current;
      // (only a runtime adopted and still running; a drain of it already
      // under way -- a restart's, an upgrade's -- is joined, never a second
      // one beside it, which would take the first one's answer)
      if (stopSignals === 1 && !stopping && drainFirst != null && h != null && h.ended == null && mine != null && typeof h.request === 'function') {
        stopping = true;
        if (wake != null) wake();
        const joined = drainOf(h);
        // (joined: whichever ends first, that drain's bound or this stop's own)
        const boundMs = joined != null ? Math.min(joined.ms, stopDrainMs) : stopDrainMs;
        say(joined != null
          ? `a stop signal during the shared runtime's drain: it stops when that drain ends, within ${Math.round(boundMs / 1000)} s (a second signal, ${REPEAT_MS / 1000} s or more later, stops it at once)`
          : `a stop signal: the shared runtime drains first, up to ${Math.round(boundMs / 1000)} s, then stops (another signal after ${REPEAT_MS / 1000} s stops it at once)`);
        // (a joined drain runs on its own bound and timers: raced with this
        // stop's bound on the real clock, so the stop never waits longer
        // than its own -- the review of #251, follow-up c)
        let ownBound = null;
        const own = joined == null ? null : new Promise((r) => { ownBound = setTimeout(() => r('own bound'), stopDrainMs); });
        const theDrain = Promise.resolve().then(() => drainFirst(h, stopDrainMs, {setTimeout, clearTimeout}));
        Promise.race(own == null ? [theDrain] : [theDrain, own]).catch(() => undefined).then((how) => {
          clearTimeout(ownBound);
          // (the stop first: a line that fails to be written never keeps it running)
          h.stop.abort();
          say(how === 'drained' ? 'the drain ended: its calls answered and billed; stopping the shared runtime'
            : how === 'ended' ? 'the shared runtime ended during the drain'
              : ranOut(how === 'own bound' ? stopDrainMs : (joined != null ? joined.ms : stopDrainMs), 'stopping the shared runtime'));
        }).catch(() => undefined);
        return;
      }
      stopping = true;
      if (current != null) current.stop.abort();
      if (wake != null) wake();
    }, ['SIGINT', 'SIGTERM']);
  }

  // The idle stop (#236 section 6): under start.lock, the runtime is asked
  // to drain only if no session is held and no handshake is under way, which
  // it checks in one step; then daemon.json goes and the runtime stops. A
  // shim arriving meanwhile is refused SHUTTING_DOWN, or waits on the lock,
  // and finds no daemon.json: it starts a new daemon.
  const idleStop = () => withLockFile(lockFile, runDir, io, async() => {
    const h = current;
    if (h == null || stopping || typeof h.request !== 'function') return 0;
    const reply = await h.request({type: 'idle-stop'});
    // a session or a handshake came: not idle. With no 'busy' after it (a
    // handshake in pre-auth that went away), the timer is armed again.
    if (reply != null && reply.code === 'CONTROL_BUSY') { if (isIdle) armIdle(); return 0; }
    // ok, or no answer or a failure: the runtime may drain later and refuse
    // every handshake, so it stops either way
    if (reply == null || reply.ok !== true) say(`the idle stop was answered ${reply != null ? reply.code : 'nothing'}: stopping anyway`);
    stopping = true;
    removeMine();
    say(`idle for ${idleMs / 1000} s: stopping`);
    if (!(await h.abandon())) say(`the runtime did not end within ${stopMs / 1000} s of its stop`);
    return 0;
  }, {wait: true, what: 'to finish the idle stop'});

  // The first runtime, under start.lock, from the shim's release on.
  // (a run directory removed while this waited -- an uninstall -- ends this
  // daemon, never a start without the lock: the medium on A9's round, 2)
  const first = await withLockFile(lockFile, runDir, io, async(release) => {
    // (a stop asked while this waited on the lock: a stop, never a runtime
    // served with the poller and the idle stop off -- the closing pass, L6)
    if (stopping) { say('stopped before it started'); return 0; }
    const info = readDaemonJson(runDir);
    // another daemon: a live pid, on a socket a daemon of this home would
    // have chosen (on POSIX this one, no other; on Windows a pipe of the
    // form), proving the secret
    if (info != null && Number.isInteger(info.pid) && io.alive(info.pid) && socketOk(info.socket, runDir, {platform, env})) {
      const secret = readSecret(runDir);
      if (secret != null && await probeRecorded(info.socket, secret, {platform, probePipe: io.probePipe || null})) {
        io.stderr.write(`ch-local daemon: another daemon (pid ${info.pid}) is running\n`);
        return 0;
      }
    }
    // another daemon gave up since this one began (it waited for the lock): no
    // second try, the sessions run their own runtimes for the file's 2
    // minutes, as they do after any give-up. A file there before this began is
    // the shim's to judge, which does just before it spawns. Never a
    // hand-over's daemon, whose sessions hold its table.
    const failedNow = handoff == null && handedOver === false ? failedKey() : null;
    if (failedNow != null && failedNow !== failedBefore && require('./failed-json').read(runDir) != null) {
      io.stderr.write('ch-local daemon: another daemon gave up while this one waited (failed.json): not starting\n');
      return 0;
    }
    // (judged before daemon.json is cleared: one left behind is a crash's)
    let leftover;
    try { fs.lstatSync(path.join(runDir, 'daemon.json')); leftover = true; } catch (e) { leftover = e.code === 'ENOENT' ? false : null; }
    const firstBound = firstReadyMs({handoff, handedOver, rows: table.size(), leftover, ready: readyMs, cold: coldReadyMs,
      elapsed: typeof io.daemonUptimeMs === 'function' ? io.daemonUptimeMs() : 0});
    fs.rmSync(path.join(runDir, 'daemon.json'), {force: true});
    // (this daemon has the home: it rotates its log at the cap)
    if (held.log != null) held.log.own();
    globalThis.chStep(`the runtime's start, waited for up to ${firstBound} ms`);
    current = startRuntime();
    if (!(await current.ready(firstBound))) {
      // a SIGINT or SIGTERM while it started: a stop, not a failure
      if (stopping) { if (current.ended == null) await current.abandon(); say('stopped while starting'); return 0; }
      const ended = current.ended != null;
      // failed.json before the rest of a hung runtime's stop (up to 15 s):
      // the shim that started this daemon gives up at 28 s, and one that
      // reads it goes to a runtime of its own (R-first-start-failed-json).
      // Only after a moment to end: one that is merely slow ends on the
      // signal, so the sessions' own runtimes don't start beside it. The
      // lock is held until it has ended, as before.
      const began = performance.now();
      const quick = ended || await current.abandon(Math.min(graceMs, stopMs));
      const rest = () => current.abandon(Math.max(0, stopMs - (performance.now() - began)));
      // (a stop meanwhile is a stop, not a failure, as above; one that comes
      // after the file is written leaves it)
      if (stopping) { if (!quick) await rest(); say('stopped while starting'); return 0; }
      writeFailed('never-listened', exitOf(current));
      const gone = quick || await rest();
      if (ended) return fail(`the runtime ended before it listened (exit ${current.ended.code})`);
      const within = Math.round((current.boundMs != null ? current.boundMs : firstBound) / 1000);
      return fail(gone ? `the runtime did not listen within ${within} s; it was stopped` : `the runtime did not listen within ${within} s; it was stopped, and did not end within ${stopMs / 1000} s`);
    }
    const body = {pid: io.pid, socket: current.socket, runtimeVersion: version(runtimePackage),
      daemonVersion: runningVersion, started: new Date().toISOString(), runtimeStarted: new Date().toISOString()};
    try {
      writePrivate(runDir, 'daemon.json', `${JSON.stringify(body)}\n`);
    } catch (e) {
      const gone = await current.abandon();
      return fail(`daemon.json could not be written (${e.code || e.message}); the runtime was stopped${gone ? '' : `, and did not end within ${stopMs / 1000} s`}`);
    }
    mine = body;
    // the shared mode works again: the shims' fallback ends
    fs.rmSync(path.join(runDir, 'failed.json'), {force: true});
    release();
    return null;
  }, {wait: true, what: 'to finish starting the shared runtime', missing: () => { io.stderr.write('ch-local daemon: the home\'s run directory was removed (an uninstall): not starting\n'); return 0; }});
  if (first !== null) return first;

  // Supervised: a runtime that ends unasked is restarted at once, then after
  // 1, 5 and 30 s, each handed the table. After 5 failures in 10 minutes the
  // daemon gives up: failed.json, daemon.json removed, exit 1.
  // Upgrades (#236 section 6): <home>/run/daemon/requests is read from where
  // it stood at adoption. A runtime that changed is drained and restarted
  // with the table; a ch-local that changed re-execs this daemon.
  let offset = readRequests(home, 0).offset;
  let seen = null;
  let upgrading = false;
  let replacing = null;     // a runtime upgrade swapping `current`: the loop waits for it
  let exitCode = 0;
  // drain, and wait for the in-flight calls: until the runtime says drained,
  // or the bound (which covers the drain request too). A drain refused or
  // left unanswered (an older runtime, a control channel that failed) waits
  // the bound too: how long its calls may run is not known, and only a
  // delay is lost, never a call. The
  // runtime's end -- a crash, the idle stop, a signal's abort -- ends the
  // wait, and the supervisor loop takes that end (counted, restarted, or
  // given up) before the caller goes on, as an end it was not asked for
  // (timers: the drain bound's clock; a final stop's is the real one, never
  // the restart's own, io.daemonDrainTimers being the tests'; a stop
  // signal that joins a restart's drain waits on that drain's timers, raced
  // with its own bound on the real clock)
  // -> how it ended: 'drained' (the runtime said so), 'ended' (the runtime
  // ended), 'bound' (it ran out), or undefined (no control channel). A
  // drain asked while one is under way joins it (the upgrade's and a stop
  // signal's): two would take one another's answer.
  // (keyed to its runtime: a drain of another one -- a runtime that crashed
  // during its drain, whose wait for the supervisor is still ending -- is
  // never joined, so a new runtime is never stopped undrained on its answer;
  // one still asking its runtime is waited for first, as two drains asking
  // at once would take one another's answer)
  let drainUnderWay = null;   // {h, ms, p}
  drainOf = (h) => (drainUnderWay != null && drainUnderWay.h === h ? drainUnderWay : null);
  const drainWait = (h, ms = drainMs, timers = drainTimers) => {
    const same = drainOf(h);
    if (same != null) return same.p;
    if (drainUnderWay != null && drainingNow) return drainUnderWay.p.then(() => drainWait(h, ms, timers));
    const entry = {h, ms, p: null};
    entry.p = runDrain(h, ms, timers).finally(() => { if (drainUnderWay === entry) drainUnderWay = null; });
    drainUnderWay = entry;
    return entry.p;
  };
  const runDrain = async(h, ms, timers) => {
    if (typeof h.request !== 'function') return undefined;
    drainingNow = true;
    let how = 'bound';
    let timer = null;
    const bound = new Promise((r) => { timer = timers.setTimeout(r, ms); });
    const said = new Promise((r) => { drained = r; });
    try {
      const asked = Promise.resolve().then(() => h.request({type: 'drain'})).then((reply) => {
        // (gone: the runtime's end, below; refused or unanswered: the bound)
        if (reply == null || reply.ok !== false) return said.then(() => { how = 'drained'; });
        return reply.code === 'CONTROL_GONE' ? h.exited : bound;
      });
      await Promise.race([asked, bound, h.exited.then(() => { if (how === 'bound') how = 'ended'; })]);
    } finally {
      // (a drained answer before the bound leaves no timer behind)
      timers.clearTimeout(timer);
      drained = null;
      drainingNow = false;
    }
    // (bounded: the loop takes an end within its longest backoff and a
    // stop; past that this caller goes on as the end's owner -- its locked
    // step finds the runtime ended and starts the next one, and the loop,
    // finding it replaced, watches that one -- said once)
    if (h.ended != null && current === h && !stopping && !loopDone) {
      let late = false;
      const lateTimer = drainTimers.setTimeout(() => { late = true; }, stopMs + Math.max(...backoff));
      try {
        while (h.ended != null && current === h && !stopping && !loopDone && !late) await new Promise((r) => setTimeout(r, 50));
      } finally {
        drainTimers.clearTimeout(lateTimer);
      }
      if (late && current === h && !stopping && !loopDone) say('the runtime ended during the drain and the supervisor has not taken that end; going on without it');
    }
    return how;
  };
  // (the first stop signal's drain: set now that drainWait exists)
  drainFirst = drainWait;

  // daemon.json after a restart: the runtime's version, and its socket (on
  // Windows a new pipe name at each start)
  // (only over this daemon's own file, or none: never another daemon's --
  // a successor's after a hand-over, or a second daemon's -- whatever this
  // one's state; said once, as removeMine leaves another's: A7, the final
  // pass)
  // (a file that can't be read is not taken for another's: writes run under
  // start.lock, so no other daemon writes it meanwhile -- the medium on A7,
  // 1. One that names another daemon ends this one: it can no longer be
  // found, and would act on requests meant for the recorded one -- the
  // medium, 2)
  let saidTheirs = false;
  // (the identity check reads plainly on Windows only, where a private read
  // is a blocking PowerShell run; POSIX keeps the private read -- L3 and
  // the medium on the closing pass, 5)
  const readMine = () => (platform === 'win32' ? readOwnDaemonJson(runDir) : readDaemonJson(runDir));
  // daemon.json another daemon's now: said once, and this daemon stops
  // (A7). Checked on its own wherever this daemon would go on, never only
  // as writeMine's side effect: a socket already null writes nothing (the
  // medium on the closing pass, 2). -> true when it stops
  const theirsNow = () => {
    const there = readMine();
    if (!(there != null && mine != null && (there.pid !== mine.pid || there.started !== mine.started))) return false;
    if (!saidTheirs) say('daemon.json is another daemon\'s now: not rewritten; this daemon stops');
    saidTheirs = true;
    stopping = true;
    if (current != null) current.stop.abort();
    if (wake != null) wake();
    return true;
  };
  const writeMine = (fields) => {
    if (theirsNow()) return;
    mine = Object.assign({}, mine, fields);
    try { writePrivate(runDir, 'daemon.json', `${JSON.stringify(mine)}\n`); } catch (e) { say(`daemon.json could not be rewritten (${e.code || e.message})`); }
  };
  // (runtimeStarted: when this runtime began listening, so `ch-local
  // restart` sees a restart happen -- A5)
  const writeVersion = () => writeMine({socket: current.socket, runtimeVersion: version(runtimePackage), runtimeStarted: new Date().toISOString()});
  // a runtime that ended, until its successor listens: daemon.json names no
  // socket, so nothing probes a name that is free for anyone to take (the
  // review of #39)
  const clearSocket = () => { if (mine != null && mine.socket != null) writeMine({socket: null}); };
  // the runtime drained, then stopped and started again on what is installed
  // and stored (an upgrade of the runtime; a credential added or removed:
  // the new runtime takes the token then), in one hold of start.lock
  const restartRuntime = async(why, what = 'the restarted runtime') => {
    say(`${why}: draining, then restarting the runtime`);
    const h = current;
    if ((await drainWait(h)) === 'bound' && !stopping) say(ranOut(drainMs, 'restarting the runtime'));
    // the stop and the restart in one hold of start.lock, as any restart:
    // a shim's daemon spawned meanwhile waits, then finds this daemon
    await withLockFile(lockFile, runDir, io, async() => {
      if (stopping) return 0;
      // it crashed during the drain, and the loop restarted it onto the
      // installed files already: nothing more to stop or start
      if (current !== h) { if (current.ended == null) writeVersion(); return 0; }
      let done = null;
      replacing = new Promise((r) => { done = r; });
      try {
        if (!(await h.abandon())) say(`the runtime did not end within ${stopMs / 1000} s of its stop`);
        clearSocket();
        // (a stop asked during the abandon, or daemon.json another daemon's,
        // checked whatever the socket was: no runtime started after it --
        // the closing pass, L2 and L6)
        if (stopping || theirsNow()) return 0;
        current = startRuntime();
        if (await current.ready()) writeVersion();
        else {
          if (current.ended == null) await current.abandon();
          if (!stopping) say(`${what} did not listen`);
        }
      } finally {
        replacing = null;
        done();
      }
      return 0;
    }, {wait: true, what: `to finish restarting ${what}`});
  };
  // (forRestart: entered only for a restart request, which says its own line)
  const takeUpInstalled = async(forRestart = false) => {
    const runtimeNow = version(runtimePackage);
    const selfNow = version(selfPackage);
    // (a version that couldn't be read is never compared: no hand-over on it
    // -- the medium, 6)
    if (selfNow !== mine.daemonVersion && selfNow !== 'unknown' && mine.daemonVersion !== 'unknown') {
      say(`ch-local ${mine.daemonVersion} -> ${selfNow}: draining, then handing over to a new daemon`);
      if ((await drainWait(current)) === 'bound' && !stopping) say(ranOut(drainMs, 'handing over'));
      // (a daemon stopped meanwhile -- the idle stop, a signal -- stays
      // stopped: nothing is handed over)
      let wasStopping = false;
      await withLockFile(lockFile, runDir, io, async() => {
        if (stopping) { wasStopping = true; return 0; }
        stopping = true;
        removeMine();
        // whichever runtime is running now: one that crashed during the drain
        // has been replaced by the loop
        if (!(await current.abandon())) say(`the runtime did not end within ${stopMs / 1000} s of its stop`);
        // (one still running may change its sessions past what the table
        // was told: the next daemon is handed no session, as a runtime
        // started beside it would be)
        const whole = live.size === 0 && !untrusted;
        if (!whole) say('a runtime outlived its stop since the session table was last handed on: the new daemon is handed no session; each resumes by its shim\'s replay');
        const started = typeof io.spawnDaemon === 'function'
          ? io.spawnDaemon(['daemon', '--home', home, '--handoff'], {handoff: encodeHandoff(table.restore(KEEPS, {sessions: whole}))})
          : false;
        if (!started) { exitCode = 1; say('the new daemon could not be started; the next session starts one, with an empty table'); }
        return 0;
      }, {wait: true, what: 'to hand over to the new daemon'});
      if (wasStopping) return 'nothing';
      if (exitCode !== 0) return 'handed over';
      // this daemon goes once the new one has written its daemon.json (its runtime's start, waited for up to the hard
      // bound when it makes progress)
      const until = performance.now() + Math.max(readyMs, hardReadyMs) + stopMs;
      for (;;) {
        const now = readDaemonJson(runDir);
        if (now != null && now.pid !== mine.pid) return 'handed over';
        if (performance.now() > until) { say('the new daemon did not write daemon.json in time; leaving'); return 'handed over'; }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    // (a version that can't be read now is never a change; one readable now
    // against one that couldn't be read at the start is: N4, and the medium
    // on #147's last round, 4)
    if (runtimeNow !== mine.runtimeVersion && runtimeNow !== 'unknown') {
      await restartRuntime(`countinghouse ${mine.runtimeVersion} -> ${runtimeNow}`, 'the upgraded runtime');
      return 'restarted';
    }
    if (!forRestart) say('an upgrade request, and nothing changed');
    return 'nothing';
  };
  // (a refused read is tried again after REFUSED_RETRY_MS, counted in
  // polls, no clock read -- the closing pass, M2)
  const refusedRetryPolls = Math.max(1, Math.ceil((Number.isInteger(io.daemonRefusedRetryMs) ? io.daemonRefusedRetryMs : REFUSED_RETRY_MS) / pollMs));
  // (a refusal that lasts -- a file too big, of another mode or owner, a
  // link -- is said once per reason, by its code, never its content, and
  // tried again less often each time it is refused at the same size, up to
  // 10 times the first wait; a read that works, or a size that changes,
  // starts again at the first -- the medium on the closing pass, 3 and 4)
  let refusedWait = 0;
  let refusedRun = 0;
  let refusedSize = null;
  const refusedSaid = new Set();
  const poller = setInterval(() => {
    if (upgrading || stopping) return;
    if (refusedWait > 0) { refusedWait -= 1; return; }
    const r = readRequests(home, offset, seen);
    if (r.refused === true) {
      seen = null;
      if (!refusedSaid.has(r.why)) { refusedSaid.add(r.why); say(`the requests file could not be read (${r.why}); trying again`); }
      refusedRun = r.size === refusedSize ? refusedRun + 1 : 1;
      refusedSize = r.size;
      refusedWait = refusedRetryPolls * Math.min(2 ** (refusedRun - 1), 10);
      return;
    }
    refusedRun = 0;
    refusedSize = null;
    // (a read that made no progress on a partial line isn't made again
    // until the size changes; one that did forgets it, since the next
    // request line is likely the same length -- A2. A refused read is not
    // such a read: tried again above)
    seen = r.offset === offset ? r.size : null;
    if (r.offset === offset) return;
    offset = r.offset;
    upgrading = true;
    // (a restart asked before the runtime last started is served by that
    // start, which read what was stored then: never a second restart after
    // "restarted" was said -- the reviewer's high on #147, R3. Judged as
    // read, before the file is emptied)
    const restartAsked = r.requests.some((q) => q.op === 'restart' && (r.replaced || !(q.end <= requestsAtStart)));
    (async() => {
      // every whole line read: the file is emptied under start.lock, which an
      // appender takes too, so nothing written meanwhile is lost
      await withLockFile(lockFile, runDir, io, async() => {
        // (emptied: what follows was written after the runtime now running
        // started, unless a start comes after it -- R3)
        if (emptyRequests(home, offset)) { offset = 0; requestsAtStart = 0; }
        return 0;
      }, {wait: true, what: 'to finish reading its requests'});
      // -> 'restarted' | 'handed over' | 'nothing'
      // (a restart takes up what is installed first, so a changed ch-local
      // is handed over to, as the stale line's "restart" promises -- the
      // reviewer's high on #147, L1)
      const upgradeAsked = r.requests.some((q) => q.op === 'upgrade');
      const upgraded = upgradeAsked || restartAsked ? await takeUpInstalled(!upgradeAsked) : 'nothing';
      // a credential stored or removed (ch-local credentials): the runtime
      // takes the token only at its start, so it restarts, unless the
      // upgrade just did (or handed over to a new daemon, which starts one)
      if (restartAsked && upgraded === 'nothing' && !stopping) await restartRuntime('a restart was asked for (a stored credential changed, or the restart command)');
    })().catch((e) => say(`the upgrade failed (${e.message})`)).finally(() => { upgrading = false; });
  }, pollMs);
  if (typeof poller.unref === 'function') poller.unref();

  // The runtimes still in the live set when the loop stops or gives up,
  // waited for before the daemon returns: a replaced one whose stop ran out
  // (start's SIGKILL already sent, 13 s under STOP_MS), or the current one,
  // stopped and past its bound. Each is waited for within its bound, said
  // past it, then until it ends, as the loop once waited on a replaced one.
  // Only a wait: its stop was already asked, and a second abort dispatches
  // nothing (start.js's stop listener is once). What it changes is when the
  // daemon returns and its log closes, not who may start: daemon.json goes
  // before it (on give-up too, in that path's lock), as a new daemon stands
  // down only for a socket that proves the secret, and one left with a null
  // socket would hold each new session at "not yet". Not every return: the
  // first start's own (stopped while starting, not listening, daemon.json
  // not written) and a throw out of the loop leave a runtime abandoned past
  // its bound unwaited, as on main.
  const endAll = async() => {
    for (;;) {
      let h = null;
      for (const one of live) { h = one; break; }
      if (h == null) return;
      if (!(await h.abandon())) { say(`the runtime did not end within ${stopMs / 1000} s of its stop`); await h.exited; }
    }
  };
  const failures = [];
  for (;;) {
    const watched = current;
    // (its end, or a successor started: a restart's stop may run out with
    // the old one still running, and the new one must not wait on it)
    const code = await Promise.race([watched.exited, new Promise((r) => { swapWake = r; })]);
    swapWake = null;
    if (stopping) break;
    // (woken by a start, the watched one still running: watch the current
    // one; never the restart below, which is for an end -- belt and braces:
    // today only a restart, which sets replacing first, starts a runtime
    // while the loop waits)
    if (watched.ended == null) continue;
    // the upgrade already swapped in a successor: watch that one
    if (replacing == null && current !== watched) continue;
    // a runtime upgrade stopped it on purpose, and is starting its successor
    if (replacing != null) { await replacing; if (stopping) break; continue; }
    // start.lock from the unasked end until the restarted runtime is ready,
    // or the daemon gives up: a shim that reattaches meanwhile, or the daemon
    // it would spawn, waits on the lock and then finds this daemon, never a
    // second one beside it, and never a failed.json written behind its back
    const gaveUp = await withLockFile(lockFile, runDir, io, async() => {
      // an upgrade may have swapped in a runtime while this waited on the
      // lock: that one runs, and nothing is restarted over it
      if (stopping || current !== watched) return null;
      clearSocket();
      // (daemon.json another daemon's, checked whatever the socket was: this
      // daemon stops now, never saying "restarting" and sleeping a backoff
      // with start.lock held -- the closing pass, L2)
      if (stopping || theirsNow()) return null;
      const now = Date.now();
      while (failures.length > 0 && now - failures[0] > FAILURE_WINDOW_MS) failures.shift();
      failures.push(now);
      if (failures.length >= MAX_FAILURES) {
        // (only while daemon.json is this daemon's: never turning shared mode
        // off under another, healthy one -- the medium, 5)
        if (!saidTheirs) writeFailed('restarts-exhausted', code);
        removeMine();
        return fail(`the shared runtime failed ${MAX_FAILURES} times in 10 minutes (last exit ${code}); the sessions run their own runtimes for now`);
      }
      const wait = backoff[Math.min(failures.length - 1, backoff.length - 1)];
      say(`the shared runtime ended (exit ${code}); restarting${wait > 0 ? ` in ${wait / 1000} s` : ''}`);
      if (wait > 0) await new Promise((r) => { wake = r; setTimeout(r, wait); });
      wake = null;
      if (stopping) return null;
      current = startRuntime();
      if (await current.ready()) {
        writeVersion();
      } else {
        if (current.ended == null) await current.abandon();
        if (!stopping) say('the restarted runtime did not listen');
      }
      return null;
    }, {wait: true, what: 'to finish restarting the shared runtime'});
    // (given up: an upgrade waiting on its drain restarts nothing and hands
    // nothing over -- stopping, as any stop)
    if (gaveUp != null) { loopDone = true; stopping = true; clearTimeout(idleTimer); clearInterval(poller); await endAll(); return gaveUp; }
    if (stopping) break;
  }
  loopDone = true;
  clearTimeout(idleTimer);
  clearInterval(poller);
  // an upgrade's handover in progress: it finishes, then this daemon goes
  while (upgrading) await new Promise((r) => setTimeout(r, 50));
  // stopped: daemon.json goes if it is still this daemon's (the idle stop
  // and the handover have removed it already), under start.lock; then the
  // runtimes still running are waited for
  await withLockFile(lockFile, runDir, io, async() => { removeMine(); return 0; }, {wait: true, what: 'to finish stopping the shared runtime'});
  await endAll();
  return exitCode;
}

// Whether a daemon may be serving this home now, for uninstall (A9), under
// start.lock. Failing closed: the socket daemon.json names proves the
// secret, OR daemon.json's pid is alive -- a daemon draining for an upgrade,
// or between a crash and its restart, answers no handshake but lives (the
// medium on A9's round, 1). A live pid only ever adds a refusal; it never
// permits a removal, so a reused one costs a refusal (with the way out),
// never a home. Only a daemon.json whose pid is gone is stale: no clock is
// read, since a clock stepped after boot would call a live daemon stale
// (the final medium on A9, 1).
// ({platform, probePipe, alive, pause}) -> Promise<{serving, pid, by}>. A daemon.json that was there, couldn't be read and
// then went is by: 'unreadable' with gone: true: a daemon handing over may have a successor coming
async function daemonServing(home, {platform = process.platform, probePipe = null, alive = pidAlive, pause = (ms) => new Promise((r) => setTimeout(r, ms))} = {}) {
  const runDir = path.join(home, 'run', 'daemon');
  const {recorded, never, gone, why} = await lookAtDaemonJson(runDir, pause);
  if (never) return {serving: false, pid: null};
  // (there but not readable, at every look: a check that can't be made, said as such)
  if (recorded == null) return {serving: true, pid: null, by: 'unreadable', why, ...(gone ? {gone: true} : {})};
  const pid = Number.isSafeInteger(recorded.pid) && recorded.pid > 0 ? recorded.pid : null;
  // (the countinghouse and ch-local releases it runs, as it recorded them: status says when the first is older than the
  // one installed)
  const runtimeVersion = typeof recorded.runtimeVersion === 'string' ? recorded.runtimeVersion : null;
  const daemonVersion = typeof recorded.daemonVersion === 'string' ? recorded.daemonVersion : null;
  const secret = readSecret(runDir);
  if (secret != null && typeof recorded.socket === 'string' && await probeRecorded(recorded.socket, secret, {platform, probePipe})) return {serving: true, pid, by: 'socket', runtimeVersion, daemonVersion};
  return pid != null && alive(pid) ? {serving: true, pid, by: 'pid', runtimeVersion, daemonVersion} : {serving: false, pid};
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

module.exports = {PROGRESS_MS, HARD_READY_MS, readStarting, daemon, probe, daemonServing, readDaemonJson, ensureRunDir, encodeHandoff, decodeHandoff, drainBoundMs, stopDrainBoundMs, firstReadyMs, SESSION_WINDOW_MS, READY_MS, COLD_READY_MS, SOCKET, BACKOFF_MS, STOP_MS, GRACE_MS};
