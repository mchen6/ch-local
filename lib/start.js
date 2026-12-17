'use strict';
// ch-local start --stdio (plan Task 11): runs the installed runtime over stdio
// with every installed pack whose credential is present. The profile is LM1's
// single-identity one: the local store in the one per-user store directory,
// the sandbox enforced (audit may be asked for, off never), no auth file, no
// usage directory and no port. stdout is the client's MCP channel, so start
// writes only to stderr. What one start writes for its runtime (the remote
// credentials and the device configs) lives in <home>/run/<host>-<pid>-<random>,
// so starts from several clients at once never see each other's.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {layout} = require('./home');
const {writeAtomic} = require('./atomic');
const {ALLOWED_ORIGINS} = require('./allowlist');
const {ghToken} = require('./github-token');
const moduleCredentials = require('./module-credentials');
const heldBack = require('./held-back');
const {allowedEnv, runtimeEnv} = require('./shim-config');
const {installedPacks, nothingToStart, withdrawnNames, releaseOf, recordRelease, staleLine, installLine, runsFromHome, homeSelfDir} = require('./packs');
const {readModulesRecord: readRecord} = require('./module-record');
const {availability, short} = require('./availability');
const {readOwnRecord} = require('./own-record');
const {moduleSeams} = require('./module-seams');
const {UNRELEASED_LINE} = require('./pins');
const {chLocal, hintCommand} = require('./command-line');

// The pass-through is an allowlist (reviewer, 2026-11-12): only options known
// safe, each with its accepted values. Anything else is refused by name.
const PASS_THROUGH = {
  // enforce where the installed runtime can run it (lib/sandbox-support.js)
  '--moduleSandbox': (v, platform, enforceOk) => (enforceOk ? v === 'enforce' || v === 'audit' : v === 'audit')
};
const SIGNALS = {SIGINT: 2, SIGHUP: 1, SIGTERM: 15};
// A runtime older than countinghouse#195 refuses --moduleSandbox enforce on
// Windows: said here before anything starts, with what to do (where: the
// home's layout, for the command's launcher form: lib/command-line.js).
const windowsEnforce = (where) => `--moduleSandbox enforce needs a countinghouse that runs it on Windows (https://github.com/mchen6/countinghouse/issues/195), and the installed one is older: run \`${chLocal(where, 'upgrade')}\`, or use --moduleSandbox audit until then.`;
// What audit does (the maintainer's decision): countinghouse lets a pack
// read, and logs it, but refuses its writes outside its own area. Said once
// whenever the runtime runs under audit.
// (one notice each, within the runtime's 200-character notice cut at a
// user's home: the final pass on #134, L2; the runtime's own words for what
// audit does not stop, L5)
const AUDIT_LINE = 'under audit, countinghouse logs what a pack reads and refuses its file writes outside its own area; it does not stop a module that starts a process, a thread or native code: enforce refuses those';
const windowsAudit = (where) => `this countinghouse is older than countinghouse#195: it cannot enforce the sandbox on Windows, so it runs audit; \`${chLocal(where, 'upgrade')}\` installs one that can`;
// a shared runtime's forms when the home's ch-local has no locales folder inside the home, with a language set
const LOCALES_OUT_LINE = 'countinghouse\'s own forms stay in English this start: the home\'s ch-local has no locales folder inside the home';
// Acceptance runs only (reviewer, 2026-11-12): CH_LOCAL_REMOTE_MAP, a comma
// list of <allowed origin>=<http://127.0.0.1:port | http://[::1]:port>, under
// CH_LOCAL_DEV=1, becomes the runtime's --remoteOriginMap: the pack's calls
// to that origin go to a local stand-in. Never from a client's options. The
// runtime honours it only with COUNTINGHOUSE_ACCEPTANCE=1 in its environment,
// which start passes through as it is and never sets. Under a map, only a
// credential that is an acceptance token (chacc_...) is sent (start, below).
// -> {problem} or {args, notes}.
function remoteMap(env) {
  const raw = env.CH_LOCAL_REMOTE_MAP;
  if (raw == null || raw === '') return {args: [], notes: []};
  if (env.CH_LOCAL_DEV !== '1') return {problem: 'CH_LOCAL_REMOTE_MAP needs CH_LOCAL_DEV=1: it is for acceptance runs only'};
  const args = [];
  const notes = [];
  for (const item of raw.split(',')) {
    const m = /^(https:\/\/[^=]+)=(.*)$/.exec(item.trim());
    if (m == null) return {problem: `CH_LOCAL_REMOTE_MAP ${JSON.stringify(item)} must be <origin>=<http://127.0.0.1:port>`};
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_ORIGINS, m[1])) return {problem: `CH_LOCAL_REMOTE_MAP: ${m[1]} is not an origin this launcher allows`};
    if (!/^http:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(m[2])) return {problem: `CH_LOCAL_REMOTE_MAP: the target must be http://127.0.0.1:<port> or http://[::1]:<port>, not ${m[2]}`};
    args.push('--remoteOriginMap', `${m[1]}=${m[2]}`);
    notes.push(`acceptance: ${m[1]} is sent to ${m[2]} (CH_LOCAL_REMOTE_MAP)`);
  }
  return {args, notes};
}

// GitHub's rules: an owner is 1-39 letters, digits or single inner hyphens; a
// repository name is 1-100 letters, digits, '.', '_' or '-', and not . or ..
const OWNER = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const NAME = /^(?=.{1,100}$)[A-Za-z0-9._-]+$/;

// owner/name from a GitHub remote URL (https, git, ssh or scp form), else null.
function repoFromRemote(url) {
  const s = String(url || '').trim();
  const host = '(?:www\\.)?github\\.com';
  const m = new RegExp(`^(?:(?:https?|git|ssh)://(?:[^@/]+@)?${host}(?::\\d+)?/|[^@/\\s]+@${host}:)([^/\\s]+)/([^/\\s]+?)(?:\\.git)?/?$`, 'i').exec(s);
  if (m == null) return null;
  const [, owner, name] = m;
  if (!OWNER.test(owner) || !NAME.test(name) || name === '.' || name === '..') return null;
  return `${owner}/${name}`;
}

// The url of [remote "origin"] in a git config's text, or null. Section and
// key names are case-insensitive; values may be quoted; ; and # start comments.
function originUrl(text) {
  let inOrigin = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section != null) { inOrigin = section[1].toLowerCase() === 'remote' && section[2] === 'origin'; continue; }
    if (!inOrigin) continue;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (kv == null || kv[1].toLowerCase() !== 'url') continue;
    let value = kv[2];
    if (value.startsWith('"')) {
      const q = /^"((?:[^"\\]|\\.)*)"/.exec(value);
      value = q == null ? '' : q[1].replace(/\\(.)/g, '$1');
    } else {
      value = value.replace(/\s[;#].*$/, '').trim();
    }
    return value === '' ? null : value;
  }
  return null;
}

// The origin URL of the repository holding `cwd`, read from its config file;
// no git process runs (reviewer, 2026-11-12: a git.exe in an untrusted
// repository would run with the user's environment). A worktree's .git is a
// file naming its gitdir, whose commondir names the directory with the config.
function readOrigin(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  const read = (file) => {
    try {
      const st = fs.statSync(file);
      return st.isFile() && st.size <= 1024 * 1024 ? fs.readFileSync(file, 'utf8') : null;
    } catch (err) { return null; }
  };
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    let gitDir = null;
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) gitDir = dotGit;
      else if (st.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(read(dotGit) || '');
        if (m != null) gitDir = path.resolve(dir, m[1]);
      }
    } catch (err) { /* not here */ }
    if (gitDir != null) {
      const common = (read(path.join(gitDir, 'commondir')) || '').trim();
      const configDir = common !== '' ? path.resolve(gitDir, common) : gitDir;
      return originUrl(read(path.join(configDir, 'config')) || '');
    }
    if (path.dirname(dir) === dir) return null;
  }
}

// -> {problem} or {options}: the pass-through, each option known safe with
// an accepted value, in `--x v` or `--x=v` form. where: the home's layout, for
// the command a refusal names.
function checkPassThrough(passThrough, platform = process.platform, enforceOk = platform !== 'win32', where = null) {
  const options = [];
  for (let i = 0; i < passThrough.length; i++) {
    const a = passThrough[i];
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    const check = Object.prototype.hasOwnProperty.call(PASS_THROUGH, name) ? PASS_THROUGH[name] : null;
    if (check == null) return {problem: `${name} cannot be passed to ch-local start; only ${Object.keys(PASS_THROUGH).join(' and ')} can`};
    const value = eq === -1 ? passThrough[++i] : a.slice(eq + 1);
    if (value === undefined || !check(value, platform, enforceOk)) {
      if (value === 'enforce' && !enforceOk) return {problem: windowsEnforce(where)};
      return {problem: !enforceOk
        ? `--moduleSandbox ${value || '(no value)'} is not allowed; with the installed countinghouse a pack runs under audit on Windows (countinghouse#195)`
        : `--moduleSandbox ${value || '(no value)'} is not allowed; a pack runs under enforce, or audit to diagnose`};
    }
    options.push(...(eq === -1 ? [name, value] : [a]));
  }
  return {options, sandbox: options.includes('--moduleSandbox') || options.some((o) => o.startsWith('--moduleSandbox='))};
}

const {hostTag, HEARTBEAT_MS} = require('./run-liveness');
const {machineId} = require('./machine');
const {withLock} = require('./lock');
const {controlClient, teller} = require('./control');
const {conditionsService} = require('./client-conditions');
const {enforceAvailable} = require('./sandbox-support');
const {watchFiles} = require('./watch');
const {inPlace} = require('./in-place');
const {readSettings, valueOf, runtimeValue, withSettingsLock} = require('./settings');
const {ceilingFor, ceilingRefusal, forbiddenBy, startUnderCeiling} = require('./ceiling');
const {reportOutsideEdits, outsideEdits} = require('./outside-edits');

// Settings the runtime takes as options at start.
//
// The two caps are passed always: the stored value, or ch-local's own
// default when nothing is stored, as the ceiling left them
// (startUnderCeiling). So the runtime's own default never governs under
// ch-local, and the two defaults drifting apart cannot leave a ceiling that
// bounds nothing (countinghouse #283: the runtime at 16 MiB, ch-local at
// 8 MiB, a ceiling between them).
function settingArgs(settings, {autoOn = false} = {}) {
  // in the runtime's unit (runtimeValue: --requestTimeout in seconds); the
  // sandbox is decided once, in sandboxArgs; automatic upgrades as ch-local
  // runs them (autoUpgradeOn), which the runtime's settings tool shows
  const arg = (name) => [`--${name}`, String(runtimeValue(name, valueOf(settings, name)))];
  return [...arg('maxOutputBytes'), ...arg('requestTimeout'), '--autoUpgrade', autoOn ? 'on' : 'off'];
}

// Automatic upgrades as ch-local runs them this start, for the runtime's
// settings tool to show (countinghouse --autoUpgrade): one source of truth,
// ch-local's. On only where lib/auto-default.js autoState says on (stored on,
// or never set and the person told), never under a development override, and
// off where the operator's ceiling forbids them or can't be trusted; anything
// that can't be read is off.
function autoUpgradeOn(where, settings, ceiling, io, {now = Date.now()} = {}) {
  try {
    const {autoState, overridden, runtimeShowsAuto} = require('./auto-default');
    if (overridden(where, io.env) != null) return false;
    // (the ceiling's own rule: forbidden, or not trusted, is off)
    if (ceilingRefusal(ceiling, 'autoUpgrade', true) != null) return false;
    const stamp = require('./upgrade-stamp').readStamp(where.home, {now, platform: io.platform}).stamp;
    return autoState(settings, stamp, {runtimeShows: runtimeShowsAuto(where)}) === 'on';
  } catch (err) {
    return false;
  }
}

// The sandbox option the runtime gets, decided in one place: one passed
// through wins (checked.sandbox: it is in the pass-through already);
// otherwise the setting (audit, or enforce by default), except audit where
// the installed runtime cannot run enforce (Windows before countinghouse#195).
function sandboxArgs(checked, settings, enforceOk) {
  if (checked.sandbox) return [];
  if (!enforceOk) return ['--moduleSandbox', 'audit'];
  return ['--moduleSandbox', valueOf(settings, 'moduleSandbox') === 'audit' ? 'audit' : 'enforce'];
}
// the sandbox the runtime runs, as sandboxArgs and a pass-through decide it:
// 'enforce' or 'audit' (an own module loads only under enforce: B-own-add)
function sandboxModeOf(checked, settings, enforceOk) {
  if (!checked.sandbox) return sandboxArgs(checked, settings, enforceOk)[1];
  const o = checked.options;
  return o.some((a, i) => a === '--moduleSandbox=audit' || (a === '--moduleSandbox' && o[i + 1] === 'audit')) ? 'audit' : 'enforce';
}

// Removes this host's run directories whose start has died (a SIGKILL leaves
// one) and whose runtime has too (run.json's childPid, as lib/gc.js liveRuns
// reads it: a runtime that outlives its start still reads its copy of the
// extra certificate authorities there), and this host's npm calls' copies of
// them whose process has died (lib/extra-ca.js CALL_COPY). Other hosts' (a
// home on a shared disk) and names ch-local never made stay; one that can't
// be removed is left for the next sweep.
function sweepRuns(runDir, host, alive) {
  let names = [];
  try { names = fs.readdirSync(runDir); } catch (err) { return; }
  const {CALL_COPY} = require('./extra-ca');
  const childAlive = (dir) => {
    try { const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')); return Number.isInteger(r.childPid) && alive(r.childPid); } catch (err) { return false; }
  };
  for (const name of names) {
    const m = /^(.+)-(\d+)-[0-9a-f]{8}$/.exec(name);
    if (m != null && m[1] === host && !alive(Number(m[2]))) {
      const dir = path.join(runDir, name);
      if (!childAlive(dir)) try { fs.rmSync(dir, {recursive: true, force: true}); } catch (err) { /* the next sweep's */ }
      continue;
    }
    const c = CALL_COPY.exec(name);
    if (c != null && c[1] === host && !alive(Number(c[2]))) {
      // (a file only, never a folder or a link of that name)
      try { if (fs.lstatSync(path.join(runDir, name)).isFile()) fs.rmSync(path.join(runDir, name), {force: true}); } catch (err) { /* gone */ }
    }
  }
}


// what the shared runtime tells ch-local daemon's table (countinghouse #255,
// #262 and the idle stop)
// the runtime's explicit refusals of a restore (countinghouse restore.js)
const RESTORE_REFUSALS = ['CONTROL_BAD_RESTORE', 'CONTROL_RESTORE_DONE'];
const TABLE_TELLS = ['session-resume', 'session-state', 'session-gone', 'decline', 'idle', 'busy', 'drained'];

// a stopped session runtime's SIGTERM, then SIGKILL after this: past the
// runtime's own wait, after its SIGTERM with no call left, for its charges
// to be written (countinghouse lib/shutdown.js: the local store's
// UPDATE_WAIT_MS, 10 s, and its margins, pinned there under 12 s), and still
// under the daemon's STOP_MS. A stop signal drains the runtime's calls
// before this SIGTERM (lib/daemon.js stopDrainBoundMs: the longest a call
// may run; one that comes during a restart's drain joins it). A call still
// running here -- past that bound, or on a path with no drain first (a
// second stop signal, the runtime not yet adopted) -- has the runtime's own drain
// after this SIGTERM, and is cut at this kill if it runs past it; the kill
// is said. On Windows, where a SIGTERM ends the process outright, the stop
// closes the runtime's control channel instead, which starts the same drain
// (countinghouse's route-manager: a daemon gone, then drainThenExit), cut
// at the same kill. (The daemon there takes no stop signal of its own: the
// shim starts it detached, with no console.)
const SESSION_KILL_MS = 13000;
// A runtime start runs (not the daemon's), stopped by a signal start
// forwards: SIGKILL after this, said, for a runtime whose exit is held (a
// call blocked in the system, which it can't end from inside; or one that
// ignores the signal). Its own drain comes first, so the bound is the
// longest a call may run and the drain's margin (lib/daemon.js
// stopDrainBoundMs), then the same grace as a session runtime's after its
// drain (SESSION_KILL_MS). Not on Windows: there the forwarded signal ends
// the runtime outright. -> ms
const ownKillMs = () => require('./daemon').stopDrainBoundMs() + SESSION_KILL_MS;

// The path options a session runtime is given, and its entry: the first one
// whose real path (its nearest existing ancestor's, for one not made yet)
// is not under the home's, or null. The one exception (C4c,
// lib/session-socket.js): --sessionSocket may instead be a named pipe of the
// daemon's form (Windows has no socket path), or exactly the long-home
// fallback's socket the daemon picks ($TMPDIR/ch-<uid>/sessions.sock).
const PATH_OPTIONS = ['--sessionSocket', '--sessionDir', '--storePath', '--modulePath', '--moduleDataPath', '--remoteCredentials', '--deviceConfigPath',
  '--loadModule', '--modulesRoot', '--partDir', '--settingsFile', '--localesPath'];
// A path by the kernel's real path of it, or of its nearest folder that is there and the rest as given (a path not made
// yet); null where it can't be placed: a link or junction that is there but leads nowhere (its target could be made
// anywhere later), any other error, or nothing there at all
function realOrAncestor(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...rest.slice().reverse()); } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return null;
      let there = false;
      // (only a component that is not there walks up; any other answer is that it is there)
      try { fs.lstatSync(cur); there = true; } catch (l) { there = l.code !== 'ENOENT' && l.code !== 'ENOTDIR'; }
      if (there) return null;
    }
    const up = path.dirname(cur);
    if (up === cur) return null;
    rest.push(path.basename(cur));
    cur = up;
  }
}
// whether a path resolves under the home (one that can't be placed never does)
function underHome(p, home) {
  const root = realOrAncestor(home);
  const r = realOrAncestor(p);
  return root != null && r != null && (r === root || r.startsWith(root + path.sep));
}
function pathsOutside(args, home, {env = process.env} = {}) {
  const under = (p) => underHome(p, home);
  const {isPipeName, fallbackSocket} = require('./session-socket');
  const socketElsewhere = (p) => (process.platform === 'win32' ? isPipeName(p) : p === fallbackSocket({env}));
  if (!under(args[0])) return `entry ${args[0]}`;
  for (let i = 1; i < args.length - 1; i++) {
    if (args[i] === '--sessionSocket' && socketElsewhere(args[i + 1])) continue;
    if (PATH_OPTIONS.includes(args[i]) && !under(args[i + 1])) return `${args[i]} ${args[i + 1]}`;
  }
  return null;
}

// session: {socket, home, signal?, onListening?} runs the shared runtime for
// ch-local daemon (countinghouse #236): framework.js on --sessionSocket
// instead of --stdio. Its clients' own inputs (the client checks, the
// repository) come per session from the native shim, so this start reads
// none of its own. In this mode (the review of ch-local #32):
// - the home is session.home, never COUNTINGHOUSE_HOME or ~/.countinghouse;
// - the runtime's environment is shim.json's allowlist of io.env and, from
//   gh, COUNTINGHOUSE_GITHUB_TOKEN, nothing else;
// - under the daemon (session.signal) start traps no signal: the daemon's
//   own trap owns the stop (drain, then abort). A session without it traps
//   only SIGINT and SIGTERM (the daemon ignores SIGHUP). The runtime runs
//   in its own process group, so a terminal's hang-up never reaches it;
// - session.signal's abort stops the runtime (SIGTERM), and the start ends
//   with its exit;
// - the runtime's {type: 'listening', socket} goes to session.onListening;
// - its progress toward that -- 'control' (its control channel up), 'table'
//   (its session table taken) -- goes to session.onProgress;
// - session.restore(reads) is sent as the first control request, built
//   when it goes, after the runtime's ready or its wait's timeout, with the
//   optional row keys that ready names (restoreReads; none from an older
//   runtime; null, unknown, when no ready came); the table's
//   tells go to session.onTold, and session.onControl is handed a sender
//   for the daemon's own requests (C3a).
// home: the home `--home` named (absolute, real), over COUNTINGHOUSE_HOME
// ownRuntime: {reason?, why?} when the native shim handed this session over
// because it can't share the daemon's runtime (bin/ch-local.js)
async function start({passThrough, session = null, home = null, ownRuntime = null}, io) {
  const fail = (s, code = 1) => { io.stderr.write(`ch-local: ${s}\n`); return code; };
  const say = (s) => io.stderr.write(`ch-local: ${s}\n`);

  // Before anything is written: a signal now cleans up and exits; once the
  // runtime runs, each signal is forwarded to it once. Under the daemon
  // (session.signal) start traps nothing: the daemon owns the stop -- it
  // drains the runtime over its control channel, then aborts, and that
  // abort's SIGTERM is the one the runtime gets (lib/daemon.js). A forward
  // here too would reach the runtime first, then again at the abort.
  let child = null;
  let runDir = null;
  let stopped = null;
  const forwarded = new Set();
  const daemonOwnsStop = session != null && session.signal != null;
  // (armed once, by the first signal forwarded: a later one never re-arms or
  // shortens it. Its bound is read before the runtime is spawned: a signal
  // handler loads nothing, since an upgrade may have swapped <home>/app by
  // then (lib/swap-preload.js). Only for a runtime start runs itself)
  let killMs = null;
  let killArmed = false;
  const armKill = () => {
    if (killArmed || killMs == null || (io.platform || process.platform) === 'win32') return;
    killArmed = true;
    const held = child;
    const t = setTimeout(() => {
      say(`this session's own runtime did not end within ${Math.ceil(killMs / 1000)} s of its stop; it was killed: a call still running is cut, and a charge not yet written may be lost`);
      try { held.kill('SIGKILL'); } catch (e) { /* already gone */ }
    }, killMs);
    if (typeof t.unref === 'function') t.unref();
    if (held.exited != null && typeof held.exited.then === 'function') held.exited.then(() => clearTimeout(t), () => clearTimeout(t));
  };
  const untrap = daemonOwnsStop ? () => {} : io.trapSignals(...[(signal) => {
    if (child != null) {
      if (!forwarded.has(signal)) { forwarded.add(signal); child.kill(signal); }
      armKill();
      return;
    }
    if (stopped != null) return;
    stopped = 128 + (SIGNALS[signal] || 15);
    if (runDir != null) fs.rmSync(runDir, {recursive: true, force: true});
    io.exit(stopped);
  }, ...(session != null ? [['SIGINT', 'SIGTERM']] : [])]);
  try {
    // one platform for every decision of this start
    const platform = io.platform || process.platform;
    const where = layout(session != null ? {COUNTINGHOUSE_HOME: session.home} : home != null ? {...io.env, COUNTINGHOUSE_HOME: home} : io.env, io.homedir);
    // (before any of its files is read; null once one of them can't be)
    let homeSeen = require('./home-applied').homeStamps(where);
    // a home another user could change starts nothing: its app is loaded and
    // every stored key given to it (the reviewer's pre-work high,
    // A-home-check, 3; with --home the command line checked it too)
    {
      const {homeOpenProblem, andSo, homeSays, noAnswer} = require('./home');
      // (on this machine's own filesystem, by its own platform: never one a
      // caller simulates, whose rule would judge the wrong kind of folder)
      const open = homeOpenProblem(where.home, {fileAcl: process.platform === 'win32' && io.winAcl != null ? io.winAcl.fileAcl : null, principalNames: process.platform === 'win32' && io.winAcl != null ? io.winAcl.principalNames : null});
      // (a check that got no answer in time: the daemon's runtime ends with NO_ANSWER_EXIT, which its failed.json keeps, so
      // restart and status can say it)
      if (open != null && open.timedOut) return fail(noAnswer(where.home, 'nothing was started'), session != null ? require('./failed-json').NO_ANSWER_EXIT : 2);
      if (open != null) return fail(`${homeSays(where.home, open.why)}${andSo(open)}${open.fix != null ? `; ${open.fix}${open.final ? '' : ', then start again'}` : ''}; nothing was started`, 2);
    }
    // whether the installed runtime runs enforce here (Windows: from countinghouse#195)
    const enforceOk = enforceAvailable(where, platform);
    const checked = checkPassThrough(passThrough, platform, enforceOk, where);
    if (checked.problem != null) return fail(checked.problem, 2);
    const mapped = remoteMap(io.env);
    if (mapped.problem != null) return fail(mapped.problem, 2);

    // The run directory and its run.json come first, the record read and
    // run.json written under the home's lock, which collection holds: no tree
    // this start reads can be collected before run.json names it (the review
    // of ch-local #13). The lock is waited for; a wait given up on (another
    // host's lock, or one that can't be read, or a holder here that stopped
    // renewing it: lib/lock.js waitRemoteMs) fails the start, which never
    // goes on without the lock (the medium on post-rel packs.lock, 1).
    const host = hostTag(io.hostname);
    runDir = path.join(where.run, `${host}-${io.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const runFile = path.join(runDir, 'run.json');
    // chLocal: this start's own ch-local, so status can name a running client
    // still on another one (#413 section 9.9); null for one not run from the
    // home (a checkout), as recordRelease takes it: never called stale
    // shared, ownSeen, ownAt: what add-module and remove-module wait for
    // (lib/own-applied.js; the applier writes ownSeen); homeSeen: what status compares (lib/home-applied.js)
    let run = {host, machine: machineId(), pid: io.pid, childPid: null, startedAt: Date.now(), loaded: {}, mayRun: {}, shared: session != null, ownSeen: null, ownAt: null, homeSeen,
      chLocal: io.selfVersion !== undefined ? io.selfVersion : (runsFromHome(where) ? require('../package.json').version : null)};
    const writeRunFile = () => writeAtomic(runFile, JSON.stringify(run) + '\n');
    let record;
    let recordProblem = null;
    let runProblem = null;
    let locked = false;
    await withLock(where, io, async () => {
      locked = true;
      try { record = readRecord(where); } catch (err) { recordProblem = err.message; return 1; }
      if (record == null) return 0;
      // (<home>/run owner-only, made so if missing, never a link: as the daemon makes it -- this start's folder, and the
      // runtime's copy of the extra certificate authorities, are in it. On this machine's own filesystem, by its own
      // platform, as the home's check above: never one a caller simulates. On Windows the DACL is set only on a run/
      // made now -- one PowerShell run on a first start, none after, and none under the daemon, which made it
      // already -- one there already is in a home checked private, and checked as not a link)
      const acl = io.winAcl != null && typeof io.winAcl.makePrivateDirs === 'function' ? io.winAcl : null;
      const made = require('./private-write').ensurePrivateDirs([where.run], {platform: process.platform, winAcl: acl, onlyMissing: true});
      if (made.problem != null) { runProblem = made.problem; return 1; }
      fs.mkdirSync(runDir);
      // every installed module version (#413 section 9.8): none of what this
      // start may load is collected meanwhile (lib/gc.js collectStore)
      run.loaded = Object.assign({}, ...installedPacks(where, record, io).map((p) => p.modules));
      writeRunFile();
      return 0;
    }, {wait: true, signal: session != null ? session.signal : null});
    if (session != null && session.signal != null && session.signal.aborted) return fail('stopped before the shared runtime started');
    // (the held line said why)
    if (!locked) return fail('the home\'s lock could not be taken; nothing was started');
    if (recordProblem != null) return fail(recordProblem);
    if (runProblem != null) return fail(`${where.home}: ${runProblem}; nothing was started`);
    // nothing installed: no runtime to start, whatever own.json holds (the
    // reviewer's high on #113, 3)
    // (the npx form, before an install: the home in words on Windows -- the
    // closing pass, L3)
    if (record == null) return fail(`no pack is installed; run ${hintCommand(where, 'install --pack <name>', platform)}`);
    const installed = installedPacks(where, record, io);
    // withdrawn packs (#413 section 9.7): one this release does not list, or
    // one the record's withdrawn list names (an upgrade's own pins wrote
    // it); never started, said once the client can be told (below); nothing
    // of them is removed
    // (a home whose every pack was removed starts for its own modules alone:
    // B-own-add, the reviewer's ruling (b); one own.json can't be read for
    // counts as none here, and its line is said below when there are packs)
    const none = (() => { try { return nothingToStart(where, record, io); } catch (e) { return true; } })();
    if (none) return fail(`no pack is installed; run ${hintCommand(where, 'install --pack <name>', platform)}`);
    const gone = withdrawnNames(record, installed, releaseOf(io));
    const withdrawn = installed.filter((p) => gone.has(p.name));
    const packs = installed.filter((p) => !withdrawn.includes(p));
    if (record.unreleased) say(UNRELEASED_LINE);

    // The runtime's environment, an allowlist either way: a session runtime
    // (the daemon's) gets the daemon's keys (lib/shim-config.js allowedEnv),
    // a runtime of its own those and the locale, the CA bundle and the
    // runtime's own switches (runtimeEnv), never the client's whole
    // environment. Every credential comes from the store, bound to its
    // module, in a slot of its own (#413 section 6.4; L5a:
    // lib/module-credentials.js forStart, below), never from a client's
    // environment (section 6.9; the Reviewer's high review of L5a, 1).
    const env = session != null ? allowedEnv(io.env, platform) : runtimeEnv(io.env, platform);
    // (TLS trust: the setting extraCaCerts's only, decided now for this home -- a private copy of its file, or the OS
    // store -- never a client's variable, which neither allowlist carries: lib/extra-ca.js childEnv; the code review of
    // #260, I3 and I4)
    // (a private copy that can't be written refuses the start: never a runtime without the trust the setting asks for)
    // (its own copy, in this start's run folder, written once here and gone with it: nothing else rewrites it while the
    // runtime runs)
    try { Object.assign(env, require('./extra-ca').childEnv(where, {copy: path.join(runDir, 'extra-ca.pem'), platform, env: io.env, nodeIsSelf: io.node === process.execPath})); } catch (err) {
      if (err && err.code === 'EXTRA_CA_COPY') return fail(err.message);
      throw err;
    }

    // settings (packs in place, part 2): a pack turned off is not loaded
    // A settings file that is not valid stops the start: its defaults would
    // load a pack the user turned off and loosen a limit the user tightened
    // (the review of ch-local #13).
    // Part 3, section 5, never silent: what start says about the settings and
    // the operator's ceiling (an outside edit, a clamp, a refusal) goes on
    // stderr and, once the runtime is up, to the client as notices (the next
    // result of any tool, and notifications/message): the model relays them,
    // so stderr and the history stay the record it cannot edit.
    const notices = teller(say);
    // (a client's environment that carried TLS-trust variables: they are not used, named once for this home --
    // business's words; lib/extra-ca.js, 1.1)
    if (io.extraCa != null) require('./extra-ca').tellIgnoredOnce(where, io.extraCa.dropped, notices.tell, {platform});
    const tell = notices.tell;
    const settings = readSettings(where);
    if (settings.error != null) return fail(`${settings.error}: not starting; fix it (\`${chLocal(where, 'settings reset')}\` replaces every setting with its default, asking first if that loosens one)`);
    if (settings.warning != null) say(settings.warning);
    // part 3, section 5: a setting changed outside the tools is said and
    // recorded (under the settings lock: a change under way is not one)
    // part 3, section 4: the operator's ceiling binds the values and flags
    // this start passes; one that cannot be trusted refuses a start that
    // loosens. An outside loosening it refuses (a pack turned on, say) is not
    // applied.
    const ceiling = ceilingFor(where, {platform, env: io.env});
    try {
      const edits = withSettingsLock(where, () => reportOutsideEdits(where, readSettings(where), {say: (line, notice) => tell(line, {fit: false, notice}), host, pid: process.pid, refusal: forbiddenBy(ceiling)}));
      for (const e of edits) {
        if (e.refused == null) continue;
        if (valueOf({values: {}}, e.setting) === e.old) delete settings.values[e.setting]; else settings.values[e.setting] = e.old;
      }
    } catch (err) {
      // a lock held (by another writer, or kept fresh on purpose) never
      // turns the checks off: a loosening the history has not recorded is
      // not applied this start, the recorded value is
      const kept = [];
      for (const e of outsideEdits(where, settings)) {
        if (!e.loosened) continue;
        if (valueOf({values: {}}, e.setting) === e.old) delete settings.values[e.setting]; else settings.values[e.setting] = e.old;
        kept.push(e.setting);
      }
      if (kept.length > 0) homeSeen = null;
      tell(`could not compare the settings with their history (${err.code || err.message})${kept.length > 0 ? `: ${kept.join(', ')} not loosened this start` : ''}`);
    }
    const bounded = startUnderCeiling(settings, ceiling, {
      where,
      forcedAudit: !enforceOk,
      passedAudit: checked.options.some((o, i) => o === '--moduleSandbox=audit' || (o === '--moduleSandbox' && checked.options[i + 1] === 'audit'))
    });
    if (bounded.problem != null) return fail(bounded.problem);
    // (the outcome first, its command in the middle: cut at the end)
    for (const note of bounded.notes) tell(note, {fit: false});
    let auditSaid = false;
    if (!enforceOk && !checked.sandbox && valueOf(settings, 'moduleSandbox') !== 'audit') { tell(windowsAudit(where)); tell(AUDIT_LINE); auditSaid = true; }
    settings.values = bounded.values;
    // What loads, by module (#413 section 5.2; L2a): each available top-level
    // module, once, with the closure it needs; every unavailable one said
    // once, with its reason. On/off, the ceiling and the credential stay
    // today's, behind the seams L2b replaces (by the pack whose scenario the
    // module is: pack.<p>, the ceiling's packs, the release's version 1
    // credentials).
    // each installed module's credential, from the store (section 6.7): its
    // state is availability's rule 5, and a usable one gets its slot
    // the modules whose "sends" line was said (the applier says one loaded later)
    const sendsSaid = new Set();
    const decls = moduleCredentials.declarations(where, record);
    // a key read from GitHub's earlier name, said once a start; never
    // rewritten here (the Reviewer's cut on #98's round 3)
    const read = moduleCredentials.bindings(where, record, {platform, decls});
    if (read.problem != null && read.transient === true) homeSeen = null;
    moduleCredentials.carriedLines(read, where).forEach((line, i) => tell(line, {about: short(read.carried[i].module)}));
    const creds = await moduleCredentials.forStart(where, record, {env, ghToken: () => ghToken(io, where.home, where), platform, shared: session != null, acceptanceMap: mapped.args.length > 0, decls, read});
    // (an old key narrowed to the tools its module declares now: recorded once, never asked -- 2b. One whose record
    // can't be written is kept back this start, and said: given unrecorded, the next start would narrow it afresh to
    // whatever is declared then -- the Fable high on step 3)
    for (const nw of creds.narrowed || []) {
      const got = await moduleCredentials.recordNarrowed(where, io, nw);
      if (got !== true) moduleCredentials.withhold(creds, nw.module, moduleCredentials.keptBack(where, nw.module, {failed: got.failed}));
    }
    // #413 section 10: a GitHub token a client's configuration still sets is
    // not moved and not read; said once per start (a session runtime never
    // sees a client's environment)
    const oldToken = session == null && io.env != null ? io.env.COUNTINGHOUSE_GITHUB_TOKEN : null;
    if (typeof oldToken === 'string' && oldToken.trim() !== '') {
      const gh = [...creds.decls].find(([, d]) => d.problem == null && d.origin === moduleCredentials.GH_ORIGIN);
      tell(`COUNTINGHOUSE_GITHUB_TOKEN in this client's environment is no longer read: run \`${chLocal(where, `credentials add ${gh != null ? gh[0].replace(/^@[^/]+\//, '') : '<module>'}`)}\``);
    }
    // a record of another release (a ch-local older than the record: a
    // daemon or binary still running from before an upgrade) is judged by
    // none of this start's pins, as the applier judges it (section 9.8; the
    // high review of L2a, 3)
    // whose record this is: one rule with the applier (lib/packs.js
    // recordRelease); each case said once, the applier never repeating it
    const whose = recordRelease(record, io, where);
    if (whose.state === 'stale') tell(staleLine(whose.installed, whose.how, where, session != null));
    if (whose.state === 'other') tell(installLine(whose.ours, where, record, whose.fromHome));
    // the user's own modules (B-own-add; the own-modules design §2.2): an
    // own.json that can't be read loads none of them, said; the packs load.
    // Each loads only under enforce, decided once for this start (a change
    // of the sandbox applies at the next one).
    let ownRecord = null;
    try { ownRecord = readOwnRecord(where); } catch (err) {
      if (err.code === 'OWN_RECORD_IO') homeSeen = null;
      // (the record by its name: its problem is what must fit)
      tell(err.reason != null ? `your own modules are not loaded: ${err.reason.replace(where.ownRecord, path.basename(where.ownRecord))}; \`${chLocal(where, 'status')}\` shows them` : `your own modules are not loaded this start: ${err.message}`);
    }
    const ownSandboxOk = sandboxModeOf(checked, settings, enforceOk) === 'enforce';
    const av = availability(where, record, {release: releaseOf(io), pins: whose.state !== 'stale', seams: Object.assign(moduleSeams({settings, ceiling, record, where}), {credential: moduleCredentials.credentialSeam(creds.states)}),
      own: {record: ownRecord, sandboxOk: ownSandboxOk}});
    // one turned off is the user's own doing: said here, never told
    for (const [m, u] of av.unavailable) if (u.kind === 'off') say(u.line); else tell(u.line, {about: short(m)});
    for (const [m, u] of av.shadowed) tell(u.line, {about: short(m)});
    // an optional part loaded without its credential: told once a start, business's words, the command kept whole
    for (const u of av.units) {
      for (const p of Object.keys(u.modules).filter((x) => av.withoutCredential != null && av.withoutCredential.has(x))) {
        const w = av.withoutCredential.get(p);
        const loses = require('./availability').losesIn(av, u, p);
        if (loses == null) continue;
        const gh = w.state === 'gh-gave-none';
        const {addCredentialNotice} = require('./command-line');
        tell(optionalStartLine(short(u.name), short(p), loses, gh ? null : addCredentialNotice(where, record, short(p), platform, Infinity), gh), {about: short(u.name),
          ...(gh ? {} : {notice: optionalStartNotices(short(u.name), short(p), loses, addCredentialNotice(where, record, short(p), platform))})});
      }
    }
    // (one loaded so because the gh login gave no token: gh's own reason, once for the part, so a broken login is heard of)
    const ghSaid = new Set();
    for (const u of av.units) {
      for (const p of Object.keys(u.modules)) {
        const w = av.withoutCredential != null ? av.withoutCredential.get(p) : null;
        if (w == null || w.state !== 'gh-gave-none' || ghSaid.has(p) || require('./availability').losesIn(av, u, p) == null) continue;
        ghSaid.add(p);
        tell(`${short(p)}: ${w.reason}`, {about: short(p)});
      }
    }
    // the modules held back, and why, for the runtime's overview: a private
    // file it reads at start, and again on the applier's reread
    // (lib/held-back.js; A-firstrun d1). Written whatever the record; the
    // applier rewrites it after each apply, from what ended up loaded, under
    // another release's record too. If it can't be written, no flag is passed
    // and the overview has no reasons to give.
    const heldText = heldBack.contentOf(where, av.unavailable, platform);
    let heldBackFile = null;
    try { heldBackFile = heldBack.write(runDir, heldText); } catch (e) { say(`the overview will not say which modules are held back this start (${e.code || e.message})`); }
    // the withdrawn modules this start has told about (the applier's own
    // unload never repeats one)
    const withdrawnTold = new Set([...av.unavailable].filter(([, u]) => u.withdrawn).map(([m]) => m));
    let load = av.units;
    // a session the shim handed over: told why it runs its own runtime, in
    // its first result's notice (#236 section 5), never a credential's value
    if (ownRuntime != null) {
      // (token and credential: no longer produced by this ch-local's
      // conditions check, #413 section 6.9; still read from an older shim)
      if (ownRuntime.reason === 'token') tell('this session chooses a GitHub token the shared runtime doesn\'t hold, so it runs its own runtime');
      else if (ownRuntime.reason === 'credential') tell('a pack credential in this session\'s environment isn\'t the shared runtime\'s, so it runs its own runtime');
      else if (ownRuntime.reason === 'conditions-failed') tell(`the client checks could not run${ownRuntime.why ? ` (${ownRuntime.why})` : ''}, so this session runs its own runtime`);
      // a reason the shim passed that this ch-local doesn't know; with none
      // (an older shim, or the startup and failed.json fallbacks, where no
      // shared runtime refused anything) nothing is told
      else if (ownRuntime.reason != null) tell(`this session can't share the runtime${ownRuntime.reason !== 'unknown' ? ` (${ownRuntime.reason})` : ''}, so it runs its own`);
    }
    // (a module whose files are not all placed is not available: its reason
    // was said above, and the healthy ones load)
    if (load.length === 0) tell('no module is loaded this start; only ch-local\'s own tools (settings, the usage report) are served');

    // the runtime's environment, every inherited COUNTINGHOUSE_CREDENTIAL_*
    // removed and each usable binding's slot added; its --remoteCredentials,
    // version 2: per module, origin and variable, the slot (section 6.4).
    // Under an acceptance run's map only an acceptance token has a slot
    // (forStart): a real key never reaches whatever listens on the mapped port.
    const childEnv = creds.env;
    const chosen = creds.file;

    const configDir = path.join(runDir, 'config');
    const remoteCredentials = path.join(runDir, 'remote-credentials.json');
    try {
      fs.mkdirSync(configDir, {recursive: true});
      writeAtomic(remoteCredentials, JSON.stringify(chosen, null, 2) + '\n');
      // (no device config: the scenario's defaultRepo is its own setting since
      // #413 rev 3's P1 and P3; --deviceConfigPath names this empty
      // directory, so the runtime reads none from anywhere else)
      sweepRuns(where.run, host, io.alive);
      // what this start's runtime loads, for collection (lib/gc.js): a
      // version a live start names is never removed under it. Every installed
      // version was named under the home's lock above, so none of these can
      // have been collected since
      run = {...run, loaded: Object.assign({}, ...load.map((p) => p.modules)), stopped: {}, homeSeen};
      writeRunFile();
      if (stopped != null) return stopped;
      for (const p of load) if (p.own !== true) say(`loading ${p.short}`);
      const ownLoading = load.filter((p) => p.own === true);
      if (ownLoading.length > 0) say(`own modules: ${ownLoading.map((p) => `${p.short} ${p.version.slice(0, 12)}`).join(', ')}`);
      // the own modules' root, there for one added while this start runs
      // (private to this user -- the copies are the user's own code -- made
      // so, or kept so when an earlier one made it otherwise: C's upgrade
      // test, the reviewer; the medium on B-own-settings, 8)
      fs.mkdirSync(where.own, {recursive: true, mode: 0o700});
      if (platform !== 'win32') require('./own-tree').chmodNoFollow(where.own, 0o700);
      // (only for a module this start loads: a slot given for one turned on
      // later is said when it loads; the Reviewer's high review of L5a, 6)
      const loading = new Set(load.flatMap((p) => Object.keys(p.modules)));
      for (const [m, id] of creds.identities) {
        if (loading.has(m)) sendsSaid.add(m);
        if (loading.has(m)) say(`sends ${id.variable} to ${id.origin} for ${m.replace(/^@[^/]+\//, '')}${id.source === 'gh' ? ' (your gh login\'s token, held in memory)' : ''}`);
      }
      for (const note of mapped.notes) say(note);
      // (a home still to be told that automatic upgrades are on is told just before the spawn, after every check that
      // can end this start: recorded, handed to the notices at once (said on stderr now, and to the client once the
      // runtime is up, as every notice before it is), and the runtime starts on. A tell that can't be recorded is
      // neither said nor followed: the runtime starts off. One answer either way (the 1.0.1 -> 1.1 gate run). After a
      // tell, a throw, another start's tell or a lost lock this start checks nothing more, so no later tell sits beside
      // a runtime started off; otherwise the background check runs as before)
      let toldNow = null;
      // the words for countinghouse's own forms: the locales folder of the ch-local
      // in the home's app. A shared runtime's or a hand-over's paths all resolve
      // under the home, so one linked from outside it isn't given: the forms stay
      // in English, said once (an older runtime ignores the flag)
      const localesDir = path.join(homeSelfDir(where), 'locales');
      const localesOut = (session != null || home != null) && !underHome(localesDir, where.home);
      const args = [
        ...(session != null
          // --sessionDir (countinghouse C2): the secret's directory, which a
          // Windows pipe has none of, and the long-home fallback's apart from it
          ? [path.join(where.app, 'node_modules', 'countinghouse', 'framework.js'), '--sessionSocket', session.socket,
            ...(session.sessionDir != null ? ['--sessionDir', session.sessionDir] : [])]
          : [path.join(where.app, 'node_modules', 'countinghouse', 'bin', 'countinghouse-stdio.js')]),
        '--workerThread',
        '--store', 'local',
        '--storePath', where.store,
        ...sandboxArgs(checked, settings, enforceOk),
        '--modulePath', where.modules,
        '--moduleDataPath', where.moduleData,
        '--remoteCredentials', remoteCredentials,
        '--deviceConfigPath', configDir,
        ...load.flatMap((p) => ['--loadModule', p.dir]),
        // each part one of them needs, by its store directory (#413 section
        // 9.8): the runtime looks for a part among these only
        ...[...new Set(load.flatMap((p) => p.packages.filter((m) => m !== p.scenario).map((m) => p.dirs[m])))].flatMap((d) => ['--partDir', d]),
        // the settings the runtime takes at start
        // (as the home stands now; a start that tells, below, sets it on just before the spawn)
        ...settingArgs(settings, {autoOn: autoUpgradeOn(where, settings, ceiling, io)}),
        // packs in place (part 2): the runtime's control channel; a runtime
        // older than the channel ignores the flag, and changes then need a
        // restart (lib/control.js)
        '--controlChannel', 'ipc',
        // where every module the start and the channel load lies (#413
        // section 7.2): the runtime refuses a directory whose real path is
        // outside it, or that has a link leading out
        '--modulesRoot', where.moduleStore,
        // and the user's own modules' copies (B-own-add)
        '--modulesRoot', where.own,
        // the file countinghouse_settings changes, by the protocol in
        // docs/development/settings.md; an older runtime ignores the flag
        '--settingsFile', where.settings,
        // the words for countinghouse's own forms in the user's language,
        // from the ch-local installed in the home's app; an older runtime
        // ignores the flag
        ...(localesOut ? [] : ['--localesPath', localesDir]),
        // what this start held back (lib/held-back.js); an older runtime
        // ignores the flag
        ...(heldBackFile != null ? ['--heldBackFile', heldBackFile] : []),
        // acceptance runs only: the stand-in's origin map (CH_LOCAL_REMOTE_MAP)
        ...mapped.args,
        ...checked.options
      ];
      // under audit, however it came to be: what audit does, once
      const underAudit = args.some((a, k) => a === '--moduleSandbox=audit' || (a === '--moduleSandbox' && args[k + 1] === 'audit'));
      if (underAudit && !auditSaid) tell(AUDIT_LINE);
      // the client's conditions for a dialog, scanned at this start (a hook
      // seen now holds for the whole start)
      // (in the background: the client's ancestry takes seconds on Windows)
      const conditionArgs = {home: typeof io.homedir === 'function' ? io.homedir() : io.homedir, cwd: io.cwd, env: io.env, platform};
      // a session runtime's conditions are each session's (the shim's
      // `conditions` child); this start has no one client to scan
      const conditions = session != null
        ? {check: async() => ({mayElicit: false, why: 'a shared runtime asks each session'})}
        : conditionsService(conditionArgs, io.clientAncestry !== undefined ? {ancestry: io.clientAncestry} : {});
      // a session runtime (ch-local daemon, from the shim's shim.json), or
      // the shim's own-runtime hand-over (--home): every path it is given
      // must resolve under the home, so a link or a config can't point the
      // runtime elsewhere
      if (session != null || home != null) {
        const outside = pathsOutside(args, where.home, {env: io.env});
        if (outside != null) return fail(`the shared runtime's ${outside} resolves outside the home; nothing was started`);
      }
      if (session != null && session.signal != null && session.signal.aborted) return fail('stopped before the shared runtime started');
      // (said only where the user set a language this ch-local has, other than
      // English: there the forms would have been in it)
      const language = valueOf(settings, 'language');
      if (localesOut && language !== 'en' && require('./locale').LANGUAGES.includes(language)) tell(LOCALES_OUT_LINE);
      // (the tell, after every check that can end this start before its runtime exists, so the once-only tell is
      // never spent on a start that then stops: #265's high, F3. A tell that throws leaves it off and says nothing)
      try { toldNow = await require('./auto-upgrade').autoTell({where, io, host}); } catch (err) { toldNow = null; }
      if (toldNow != null && toldNow.why === 'told' && Array.isArray(toldNow.lines)) {
        const at = args.indexOf('--autoUpgrade');
        if (at >= 0) args[at + 1] = 'on';
        for (const line of toldNow.lines) tell(line, {fit: false});
      }
      // (a shared runtime's stdout and stderr to the daemon's log: under
      // --sessionSocket MCP is on the session socket, its stdout only its
      // log -- C-daemon-log. A client's own runtime keeps the client's)
      if (session == null) killMs = Number.isInteger(io.ownKillMs) ? io.ownKillMs : ownKillMs();
      child = io.spawn(io.node, args, {env: childEnv, control: true, ...(session != null ? {detached: true, ...(io.runtimeOutput != null ? {output: io.runtimeOutput} : {})} : {})});
      // stopped: SIGTERM, then SIGKILL after the bound, for a runtime that
      // is hung and ignores SIGTERM. On Windows a SIGTERM ends the process
      // outright, with no drain: there the stop closes the runtime's control
      // channel instead, which the runtime takes as its drain (its calls
      // answered and billed, its charges written) before it exits; the kill
      // after the bound is the same.
      if (session != null && session.signal != null) {
        session.signal.addEventListener('abort', () => {
          if (platform === 'win32' && typeof child.disconnect === 'function') child.disconnect();
          else child.kill('SIGTERM');
          const killMs = Number.isInteger(io.sessionKillMs) ? io.sessionKillMs : SESSION_KILL_MS;
          // (said at the kill, with what it may lose: never a silent SIGKILL)
          const t = setTimeout(() => {
            say(`the shared runtime did not end within ${killMs / 1000} s of its stop; it was killed: a call still running is cut, and a charge not yet written may be lost`);
            child.kill('SIGKILL');
          }, killMs);
          if (typeof t.unref === 'function') t.unref();
          child.exited.then(() => clearTimeout(t), () => clearTimeout(t));
        }, {once: true});
      }
      // the runtime's pid too: collection keeps this start's trees while
      // either lives; and a heartbeat, for a start on another machine
      if (Number.isInteger(child.pid)) { run = {...run, childPid: child.pid}; writeRunFile(); }
      const heartbeat = setInterval(() => { try { const t = new Date(); fs.utimesSync(runFile, t, t); } catch (err) { /* ending */ } }, HEARTBEAT_MS);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
      let watcher = null;
      // the in-place applier, closed when this start ends
      let applier = null;
      let credentialsWatcher = null;
      if (typeof child.send === 'function' && typeof child.onMessage === 'function') {
        const loaded = new Map(load.map((p) => [p.name, {version: p.version, scenario: p.scenario, modules: p.modules, ...(p.own === true ? {own: true, added: p.added} : {})}]));
        const control = controlClient(child, {timeoutMs: io.controlTimeoutMs, readyMs: io.controlReadyMs});
        if (session != null && typeof session.onListening === 'function') {
          control.onTold('listening', (m) => session.onListening({type: 'listening', socket: m.socket}));
        }
        // the daemon's table (C3a): its restore is the first request, sent
        // as soon as the channel is ready; the table's tells go to it; and the
        // daemon gets a sender for its own requests (the idle stop)
        // a runtime that ends settles its pending requests at once
        child.exited.then(() => control.close(), () => control.close());
        if (session != null) {
          if (typeof session.onTold === 'function') {
            for (const type of TABLE_TELLS) control.onTold(type, (m) => session.onTold(m));
          }
          if (typeof session.restore === 'function') {
            // (built when it goes, after the ready or its timeout: the row keys the runtime reads, or null)
            control.request(() => session.restore(control.reads())).then((reply) => {
              // (the table taken: a start making progress, which the daemon waits on past its plain bound -- Matt, 12-01)
              if (reply != null && reply.ok === true && typeof session.onProgress === 'function') session.onProgress('table');
              if (reply == null || reply.ok !== true) {
                say(`the shared runtime did not take the session table (${reply != null ? reply.code : 'no answer'})`);
                // only the runtime's own refusal: no answer, or a runtime that
                // ended (CONTROL_GONE), says nothing about the table
                if (reply != null && RESTORE_REFUSALS.includes(reply.code) && typeof session.onRestoreRefused === 'function') session.onRestoreRefused(reply.code);
              }
            });
          }
          if (typeof session.onControl === 'function') session.onControl((msg) => control.request(msg));
          // (its control channel up: progress too)
          if (typeof session.onProgress === 'function') control.onReady(() => session.onProgress('control'));
        }
        notices.attach(control);
        // may the client be asked to confirm a loosening in a dialog
        // (countinghouse part 3 P2, Task 4)? Scanned now, latching a hook
        // seen for this whole start, and again on every request.
        control.onRequest('may-elicit', async (m) => {
          const client = m.client != null && typeof m.client.name === 'string' ? {name: m.client.name, version: String(m.client.version)} : null;
          return conditions.check(client);
        });
        applier = inPlace({where, io, runDir, shared: session != null, identities: creds.identities, credentialStates: creds.states, credentialSeen: creds.seen, credentialDecls: creds.decls, waivedAtStart: new Set(load.flatMap((u) => Object.keys(u.modules)).filter((p) => av.withoutCredential.has(p))), sendsSaid, control, loaded, say, host, withdrawnTold, homeSeen,
          tell, told: notices.told, settings, runtimeVersions: record.runtime.versions, record, ownSandboxOk, sandboxPassed: checked.sandbox,
          // the held-back file's text start wrote (null: none was written)
          heldBack: heldBackFile != null ? heldText : null});
        // a module the runtime stopped for good (#413 section 7.3)
        control.onTold('module-stopped', (m) => { applier.moduleStopped(m).catch(() => {}); });
        watcher = watchFiles(where.home, ['modules.json', 'settings.json', 'own.json'], () => { applier.apply(); });
        // and the credential store (#413 section 6.4): a removed or changed
        // key unloads its module at once; a new one is said
        // (and the endpoints beside it: a key added again for other tools is written there after: the medium on 2b)
        credentialsWatcher = watchFiles(path.join(where.home, 'credentials'), ['credentials.json', 'endpoints.json', 'endpoints.seen', 'endpoints.key'], () => { applier.apply(); });
        // a change made between reading the home and watching it
        applier.apply();
      }
      // the opt-in automatic upgrade check, at most daily (or weekly), in the
      // background: never in the way of the runtime, and abandoned when start
      // ends (a registry that never answers cannot keep start alive)
      const checking = new AbortController();
      // (its lines are notices: in shared mode start's stderr is the
      // daemon's, which no client reads -- A8; one that comes after this
      // start ended is said on stderr alone, with no client to tell: the
      // medium on A8, 3)
      if (toldNow != null && !['told', 'already told', 'another start is checking'].includes(toldNow.why)) {
        require('./auto-upgrade').autoCheck({where, io, say: (line) => (checking.signal.aborted ? say(line) : tell(line, {fit: false})), host, signal: checking.signal}).catch(() => {});
      }
      try {
        // (75 is this start's own exit for a check of the home that got no answer in time, which failed.json keeps and
        // restart and status say as that: a runtime that itself ends with it is not that case, so it is said as 1)
        const code = await child.exited;
        return code === require('./failed-json').NO_ANSWER_EXIT ? 1 : code;
      } finally {
        // (no applier timer outlives this start: the reviewer's high on #106, 1)
        if (applier != null) applier.close();
        clearInterval(heartbeat);
        checking.abort();
        if (watcher != null) watcher.stop();
        if (credentialsWatcher != null) credentialsWatcher.stop();
      }
    } finally {
      fs.rmSync(runDir, {recursive: true, force: true});
    }
  } finally {
    untrap();
    if (runDir != null) fs.rmSync(runDir, {recursive: true, force: true});
  }
}

// The terminal's lines for an optional part loaded without its credential, in ch-local's fixed wording: what the pack loses, then
// the command, whole (the terminal has no cut; the client is told optionalStartNotices). gh: the part's gh login gave no
// token, whose own reason is said with the part's name, once -- one notice, fitted (phrase first, so the cut takes the
// part's name, never what the pack loses)
// (add: the terminal's "To add the credential: `<command>`", as lib/command-line.js addCredentialNotice builds it with no
// cut, or null where no command would act on this home as it is)
function optionalStartLine(pack, part, loses, add, gh = false) {
  if (gh) return require('./command-line').fitNotice(`${pack}: on; ${loses}, since its optional part ${part} got no token from your gh login`, ` (see ${part})`);
  return [optionalMeaning(pack, part, loses), ...(add != null ? [add] : [])].join('\n');
}
function optionalMeaning(pack, part, loses) {
  return `${pack}: on; ${loses}, since its optional part ${part} has no credential.`;
}
// What the client is told of such a part, in the same wording: what the pack loses, whole and
// with no path, and on a notice of its own the command, when one fits whole (lib/command-line.js addCredentialNotice);
// the terminal has the lines above, whole. (Past the cut, as only names near their longest reach it: what the pack
// loses is cut, never the part's name or that it has no credential)
function optionalStartNotices(pack, part, loses, add) {
  const meaning = require('./command-line').fitNotice(`${pack}: on; ${loses}`, `, since its optional part ${part} has no credential.`, undefined, pack);
  return [meaning, ...(add != null ? [add] : [])];
}

module.exports = {start, repoFromRemote, originUrl, readOrigin, checkPassThrough, optionalStartLine, optionalStartNotices, SESSION_KILL_MS, ownKillMs, pathsOutside};
