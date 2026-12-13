'use strict';
require('./tmp-dirs');
// ch-local start in session mode, under the daemon and with --home: the shared
// runtime's start, restore and stop, and why a session runs its own runtime.
const {layout} = require('../lib/home');
const {unhomed} = require('./unhomed');
const test = require('node:test');
// (Node 22.16's runner: see test/keep-alive.js)
require('./keep-alive');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');
const {start} = require('../lib/start');
const {STORED, installedHome, io, valueOf, ghAnswers, ghLoggedIn, withExec} = require('./start-helpers');

// the shared runtime (session mode) is POSIX-only until C4c, the Windows daemon
// the session runtime's environment allowlist is POSIX's here (Windows has
// its own keys: lib/shim-config.js)
const POSIX_ENV = process.platform === 'win32' && 'the POSIX environment allowlist';

// C4b: ch-local daemon's runtime, start in session mode (countinghouse #236)
test('start in session mode: framework.js on --sessionSocket, never --stdio, and the same profile otherwise', async () => {
  const home = installedHome();
  const f = io(home);
  const socket = path.join(home, 'run', 'daemon', 'sessions.sock');
  assert.strictEqual(await start({passThrough: [], session: {socket, home}}, ghLoggedIn(f)), 0, f.err);
  const {args} = f.spawned[0];
  assert.strictEqual(args[0], path.join(home, 'app', 'node_modules', 'countinghouse', 'framework.js'));
  assert.strictEqual(valueOf(args, '--sessionSocket'), socket);
  assert.ok(!args.includes('--stdio') && !args.some((a) => /countinghouse-stdio/.test(a)), 'no stdio');
  assert.strictEqual(valueOf(args, '--store'), 'local');
  assert.strictEqual(valueOf(args, '--controlChannel'), 'ipc');
  assert.strictEqual(valueOf(args, '--storePath'), path.join(home, 'store'));
});

test('start in session mode refuses a path it would pass that resolves outside the home, and starts nothing', {skip: process.platform === 'win32'}, async () => {
  const home = installedHome();
  const outside = tmp('ch-local-outside-');
  // the app's countinghouse is a link out of the home
  const at = path.join(home, 'app', 'node_modules', 'countinghouse');
  fs.renameSync(at, path.join(outside, 'countinghouse'));
  fs.symlinkSync(path.join(outside, 'countinghouse'), at);
  // (a home still to be told, its runtime one that shows the setting: the refused start spends no tell -- #265's high, F3)
  const pj = path.join(outside, 'countinghouse', 'package.json');
  fs.chmodSync(pj, 0o644);
  fs.writeFileSync(pj, JSON.stringify({...JSON.parse(fs.readFileSync(pj, 'utf8')), version: require('../lib/auto-default').AUTO_FLAG_RUNTIME}));
  fs.rmSync(path.join(home, 'upgrade-check.json'), {force: true});
  const f = io(home);
  const code = await start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home}}, ghLoggedIn(f));
  assert.notStrictEqual(code, 0);
  assert.strictEqual(f.spawned.length, 0);
  assert.match(f.err, /outside the home/);
  assert.doesNotMatch(f.err, /automatic upgrades are now on/);
  const stamp = fs.existsSync(path.join(home, 'upgrade-check.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'upgrade-check.json'), 'utf8')) : {};
  assert.strictEqual(stamp.defaultOnTold, undefined, 'the tell is not spent on a start that stops');
});

// C-daemon-log: a shared runtime's stdout and stderr go to the daemon's
// log; a client's own runtime keeps the client's
test('C-daemon-log: start in session mode hands the runtime\'s output to the daemon\'s log; a client\'s start never does', async () => {
  const home = installedHome();
  const runDir = path.join(home, 'run', 'daemon');
  const log = {forward() {}, write() { return true; }};
  const f = io(home);
  f.runtimeOutput = log;
  assert.strictEqual(await start({passThrough: [], session: {socket: path.join(runDir, 'sessions.sock'), sessionDir: runDir, home}}, ghLoggedIn(f)), 0, f.err);
  assert.strictEqual(f.output, log, 'the shared runtime\'s output: the log');
  const g = io(home);
  g.runtimeOutput = log;
  assert.strictEqual(await start({passThrough: []}, ghLoggedIn(g)), 0, g.err);
  assert.strictEqual(g.output, null, 'a client\'s own runtime: its client\'s stdio');
});

// C-daemon-log: what ch-local itself writes to the shared runtime's log
// never carries a stored credential: it reaches the runtime in its slot, and
// the log has every line start wrote (the runtime's own lines name keys by
// fingerprint only: countinghouse test/auth/29-no-keys-in-logs.js)
test('C-daemon-log: a stored credential reaches the shared runtime in its slot, and never the log', async () => {
  const home = installedHome();
  const runDir = path.join(home, 'run', 'daemon');
  fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
  const log = require('../lib/runtime-log').openRuntimeLog(runDir, process.platform === 'win32'
    ? {platform: 'win32', acl: {createPrivate: (f, d) => fs.writeFileSync(f, d), fileAcl: () => ({}), privateProblem: () => null}} : {});
  const f = io(home);
  f.runtimeOutput = log;
  const plain = f.stderr;
  f.stderr = {write: (t) => { plain.write(t); log.write(t); return true; }};
  assert.strictEqual(await start({passThrough: [], session: {socket: path.join(runDir, 'sessions.sock'), sessionDir: runDir, home}}, ghLoggedIn(f)), 0, f.err);
  log.write('ch-local daemon: the end of the run');
  await log.close();
  assert.strictEqual(f.spawned[0].env.COUNTINGHOUSE_CREDENTIAL_1, STORED, 'it reached the runtime');
  const text = fs.readFileSync(log.file, 'utf8');
  assert.match(text, /the end of the run/, 'the log was written');
  assert.ok(!text.includes(STORED), 'never in the log');
  assert.ok(!f.err.includes(STORED));
});

// C4c: --sessionDir, and the one socket that may be outside the home
test('start in session mode passes --sessionDir, the daemon\'s run directory, after --sessionSocket', async () => {
  const home = installedHome();
  const f = io(home);
  const runDir = path.join(home, 'run', 'daemon');
  const socket = path.join(runDir, 'sessions.sock');
  assert.strictEqual(await start({passThrough: [], session: {socket, sessionDir: runDir, home}}, ghLoggedIn(f)), 0, f.err);
  assert.strictEqual(valueOf(f.spawned[0].args, '--sessionSocket'), socket);
  assert.strictEqual(valueOf(f.spawned[0].args, '--sessionDir'), runDir);
});

test('start in session mode: a --sessionDir outside the home is refused; so is a socket outside it, but for the daemon\'s own long-home fallback', {skip: process.platform === 'win32' && 'POSIX socket paths'}, async () => {
  const home = installedHome();
  const outside = tmp('ch-local-outside-');
  const refused = async(session) => {
    const f = io(home);
    const code = await start({passThrough: [], session: Object.assign({home}, session)}, ghLoggedIn(f));
    return {code, f};
  };
  const runDir = path.join(home, 'run', 'daemon');
  let r = await refused({socket: path.join(runDir, 'sessions.sock'), sessionDir: outside});
  assert.notStrictEqual(r.code, 0);
  assert.match(r.f.err, /--sessionDir .* resolves outside the home/);
  r = await refused({socket: path.join(outside, 'sessions.sock'), sessionDir: runDir});
  assert.notStrictEqual(r.code, 0);
  assert.match(r.f.err, /--sessionSocket .* resolves outside the home/);
  // the fallback the daemon picks from this same environment's TMPDIR
  const f = io(home);
  f.env.TMPDIR = outside;
  const fallback = require('../lib/session-socket').fallbackSocket({env: f.env});
  assert.strictEqual(await start({passThrough: [], session: {socket: fallback, sessionDir: runDir, home}}, ghLoggedIn(f)), 0, f.err);
  assert.strictEqual(valueOf(f.spawned[0].args, '--sessionSocket'), fallback);
});

test('start in session mode on Windows: a pipe of the daemon\'s form is the socket, and nothing else outside the home', {skip: process.platform !== 'win32' && 'Windows only'}, async () => {
  const home = installedHome();
  const runDir = path.join(home, 'run', 'daemon');
  const pipe = require('../lib/session-socket').newPipeName();
  const f = io(home);
  assert.strictEqual(await start({passThrough: [], session: {socket: pipe, sessionDir: runDir, home}}, ghLoggedIn(f)), 0, f.err);
  assert.strictEqual(valueOf(f.spawned[0].args, '--sessionSocket'), pipe);
  const g = io(home);
  assert.notStrictEqual(await start({passThrough: [], session: {socket: '\\\\.\\pipe\\other', sessionDir: runDir, home}}, ghLoggedIn(g)), 0);
  assert.match(g.err, /--sessionSocket .* resolves outside the home/);
});

// C4b's review: the session runtime's home, signals, group and environment
test('start in session mode takes its home from session.home, not the environment, which holds only the allowlist', {skip: POSIX_ENV}, async () => {
  const home = installedHome();
  const f = io(home, {env: {PATH: '/usr/bin', HOME: '/home/dev', NODE_OPTIONS: '--require /tmp/x.js', GITHUB_TOKEN: 'example-shell-token'}});
  delete f.env.COUNTINGHOUSE_HOME;   // the shim's cleared environment never carries it
  f.exec = async(cmd) => (cmd === 'gh' ? {status: 0, stdout: `gho_${'example'.repeat(3)}\n`} : {status: 0, stdout: ''});
  const socket = path.join(home, 'run', 'daemon', 'sessions.sock');
  assert.strictEqual(await start({passThrough: [], session: {socket, home}}, f), 0, f.err);
  const {args, env} = f.spawned[0];
  assert.strictEqual(valueOf(args, '--storePath'), path.join(home, 'store'), 'the home named, not ~/.countinghouse');
  assert.strictEqual(args[0], path.join(home, 'app', 'node_modules', 'countinghouse', 'framework.js'));
  // the runtime's environment: the allowlist, and the stored key's slot
  assert.deepStrictEqual(Object.keys(env).sort(), ['COUNTINGHOUSE_CREDENTIAL_1', 'HOME', 'PATH']);
  assert.strictEqual(env.COUNTINGHOUSE_CREDENTIAL_1, STORED);
});

test('start in session mode traps only SIGINT and SIGTERM, and runs the runtime in its own process group', async () => {
  const home = installedHome();
  const f = io(home);
  assert.strictEqual(await start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home}}, ghLoggedIn(f)), 0, f.err);
  assert.deepStrictEqual(f.trapped, ['SIGINT', 'SIGTERM']);
  assert.strictEqual(f.detached, true);
  const g = io(installedHome());
  await start({passThrough: []}, g);
  assert.strictEqual(g.trapped, undefined, 'a stdio start traps as before');
  assert.notStrictEqual(g.detached, true);
});

test('start in session mode: an aborted signal kills the runtime, and the start ends', async () => {
  const home = installedHome();
  const f = io(home);
  let finish = null;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: (sig) => { f.killed.push(sig); finish(143); }, exited: new Promise((r) => { finish = r; })}; };
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, ghLoggedIn(f));
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  assert.strictEqual(await done, 143);
  assert.deepStrictEqual(f.killed, ['SIGTERM']);
});

// (one owner of the stop: under the daemon (session.signal), a SIGTERM to the
// process reaches the daemon's own trap, which drains the runtime over its
// control channel and then aborts; start forwards nothing, or the runtime
// would get the signal now, the drain, and the abort's SIGTERM again later
// -- the review of ch-local #251, F1)
test('start under the daemon (session.signal) traps no signal: the daemon owns the stop, and a SIGTERM to the process sends the runtime nothing from start', async () => {
  const home = installedHome();
  const f = io(home);
  // (every handler kept, as the real trapSignals adds each with process.on)
  const handlers = [];
  f.trapSignals = (handler, signals) => { handlers.push({handler, signals}); return () => {}; };
  let finish = null;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGKILL' || f.ending) finish(143); }, exited: new Promise((r) => { finish = r; })}; };
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, ghLoggedIn(f));
  await new Promise((r) => setTimeout(r, 50));
  // (the process's SIGTERM, as every trapped handler sees it)
  for (const h of handlers) if (h.signals == null || h.signals.includes('SIGTERM')) h.handler('SIGTERM');
  assert.deepStrictEqual(f.killed, [], 'nothing forwarded to the runtime by start');
  // (the daemon's own stop: its abort, once its drain is done)
  f.ending = true;
  ac.abort();
  assert.strictEqual(await done, 143);
  assert.deepStrictEqual(f.killed, ['SIGTERM'], 'one SIGTERM, the abort\'s');
});

// (F2: the kill is said, with what it may lose)
test('start under the daemon: a runtime still there at the kill grace is killed, and that is said with what it may lose', async () => {
  const home = installedHome();
  const f = io(home);
  f.sessionKillMs = 50;
  let finish = null;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGKILL') finish(137); }, exited: new Promise((r) => { finish = r; })}; };
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, ghLoggedIn(f));
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  await done;
  assert.deepStrictEqual(f.killed, ['SIGTERM', 'SIGKILL']);
  assert.match(f.err, /the shared runtime did not end within 0\.05 s of its stop; it was killed: a call still running is cut, and a charge not yet written may be lost$/m);
});

// (Windows: a SIGTERM there ends the runtime outright, so the stop closes
// its control channel instead -- the runtime takes the disconnect as its
// drain and exits -- and kills it only at the grace; POSIX keeps the SIGTERM)
test('start under the daemon on Windows: the stop disconnects the runtime\'s control channel, never a SIGTERM; it ends by itself', async () => {
  const home = installedHome();
  const f = io(home);
  f.platform = 'win32';
  f.sessionKillMs = 5000;
  let finish = null;
  let disconnects = 0;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: (sig) => { f.killed.push(sig); finish(sig === 'SIGKILL' ? 137 : 143); }, disconnect: () => { disconnects++; setTimeout(() => finish(0), 20); }, exited: new Promise((r) => { finish = r; })}; };
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, ghLoggedIn(f));
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  assert.strictEqual(await done, 0);
  assert.strictEqual(disconnects, 1);
  assert.deepStrictEqual(f.killed, [], 'no signal: it drained and ended by itself');
});

test('start under the daemon on Windows: a runtime still there at the grace after its disconnect is killed, said', async () => {
  const home = installedHome();
  const f = io(home);
  f.platform = 'win32';
  f.sessionKillMs = 50;
  let finish = null;
  let disconnects = 0;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGKILL') finish(1); }, disconnect: () => { disconnects++; }, exited: new Promise((r) => { finish = r; })}; };
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, ghLoggedIn(f));
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  await done;
  assert.strictEqual(disconnects, 1);
  assert.deepStrictEqual(f.killed, ['SIGKILL']);
  assert.match(f.err, /the shared runtime did not end within 0\.05 s of its stop; it was killed/);
});

test('start in session mode passes on the runtime\'s listening message', async () => {
  const home = installedHome();
  const f = io(home);
  let deliver = null;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: () => {}, exited: new Promise(() => {}), send: () => {}, onMessage: (fn) => { deliver = fn; }}; };
  const heard = [];
  const socket = path.join(home, 'run', 'daemon', 'sessions.sock');
  start({passThrough: [], session: {socket, home, onListening: (m) => heard.push(m)}}, ghLoggedIn(f));
  for (let i = 0; i < 50 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
  deliver({type: 'listening', socket});
  deliver({type: 'listening', socket, id: 3});   // with an id it is a reply, not this
  assert.deepStrictEqual(heard, [{type: 'listening', socket}]);
});

// the shim's own-runtime hand-over (the review of ch-local #29):
// `start --stdio --own-runtime --home <abs> <pass-through>`
test('start --home names the home, over COUNTINGHOUSE_HOME; --own-runtime is taken; both before the pass-through', async () => {
  const {main} = require('../bin/ch-local');
  const home = installedHome();
  const other = installedHome();
  const f = io(other);   // COUNTINGHOUSE_HOME names another home
  assert.strictEqual(await main(['start', '--stdio', '--own-runtime', '--home', home, '--moduleSandbox', 'audit'], f), 0, f.err);
  const {args} = f.spawned[0];
  // --home is taken by the kernel's real path (macOS: /var is a link to /private/var; Windows: a short name spelled long)
  assert.strictEqual(valueOf(args, '--storePath'), path.join(fs.realpathSync.native(home), 'store'), 'the --home given, not COUNTINGHOUSE_HOME');
  assert.ok(!args.includes('--own-runtime') && !args.includes('--home'), 'neither reaches the runtime');
  assert.strictEqual(valueOf(args, '--moduleSandbox'), 'audit', 'the pass-through still does');
});

// what a start tells the client (notices over the control channel, which the
// runtime adds to the first result), with a runtime that answers every request
async function toldBy(argv, f) {
  const {main} = require('../bin/ch-local');
  const sent = [];
  let deliver = null;
  let end = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    return {kill: () => {}, exited: new Promise((r) => { end = r; }), onMessage: (fn) => { deliver = fn; setImmediate(() => fn({type: 'ready'})); },
      send: (m) => { sent.push(m); if (deliver != null) deliver({id: m.id, ok: true}); }};
  };
  const done = main(argv, f);
  for (let i = 0; i < 200 && (end == null || !sent.some((m) => m.type === 'notice')); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  if (end != null) end(0);
  assert.strictEqual(await done, 0, f.err);
  return sent.filter((m) => m.type === 'notice').map((m) => m.text);
}

// #236 section 5: a session the shim runs per-session says why, in its first
// result's notice; a credential is named, never its value
test('start --own-runtime tells why the session runs its own runtime: token, credential (per pack and variable), conditions-failed (with its why), or none given', async () => {
  const value = `example-${require('node:crypto').randomBytes(6).toString('hex')}`;
  const cases = [
    [['--own-runtime-reason', 'token'], /^this session chooses a GitHub token the shared runtime doesn't hold, so it runs its own runtime$/],
    // (no longer produced by this ch-local, still read from an older shim)
    [['--own-runtime-reason', 'credential'], /^a pack credential in this session's environment isn't the shared runtime's, so it runs its own runtime$/],
    [['--own-runtime-reason', 'conditions-failed', '--own-runtime-why', 'the conditions check timed out after 10 s\u202e\n\u2028'], /^the client checks could not run \(the conditions check timed out after 10 s   \), so this session runs its own runtime$/],
    [['--own-runtime-reason', 'conditions-failed', '--own-runtime-why', 'gh\u00ad hid\u{e0041}\u{e0042}den\ufff9 text'], /^the client checks could not run \(gh  hid  den  text\), so this session runs its own runtime$/],
    // (the shim's two time-outs, as it hands them over: its words end to end in the client's line)
    [['--own-runtime-reason', 'conditions-failed', '--own-runtime-why', "the check of the client's setup did not finish within 25 s"], /^the client checks could not run \(the check of the client's setup did not finish within 25 s\), so this session runs its own runtime$/],
    [['--own-runtime-reason', 'conditions-failed', '--own-runtime-why', "the check of the client's setup did not finish in the 10 s the shared runtime waits for it"], /^the client checks could not run \(the check of the client's setup did not finish in the 10 s the shared runtime waits for it\), so this session runs its own runtime$/],
    [['--own-runtime-reason', 'later-reason'], /^this session can't share the runtime \(later-reason\), so it runs its own$/],
    [['--own-runtime-reason', 'Bad Reason!'], /^this session can't share the runtime, so it runs its own$/]
  ];
  for (const [extra, want] of cases) {
    const home = installedHome({other: true});
    const f = io(home, {env: {GITHUB_TOKEN: 'example-shell-token', OTHER_TOKEN: value}});
    const told = await toldBy(['start', '--stdio', '--own-runtime', ...extra, '--home', home], f);
    assert.ok(told.some((t) => want.test(t)), `${extra.join(' ')}: ${told.join(' | ')}`);
    assert.ok(!told.some((t) => t.includes(value)) && !f.err.includes(value), 'never the value');
    const {args} = f.spawned[0];
    assert.ok(!args.some((a) => /own-runtime/.test(a)), 'none of it reaches the runtime');
  }
});

test('start --own-runtime with no reason (an older shim, or the startup and failed.json fallbacks) tells nothing of sharing', async () => {
  const home = installedHome({other: true});
  const told = await toldBy(['start', '--stdio', '--own-runtime', '--home', home], io(home, {env: {GITHUB_TOKEN: 'example-shell-token', OTHER_TOKEN: 'example-other'}}));
  assert.ok(!told.some((t) => /share the runtime|runs its own runtime/.test(t)), told.join(' | '));
});

test('--own-runtime-reason and --own-runtime-why only after --own-runtime, and never take an option as their value', async () => {
  const {main} = require('../bin/ch-local');
  const home = installedHome();
  for (const bad of [['--own-runtime-reason', 'token', '--home', home], ['--own-runtime', '--own-runtime-why', '--home', home], ['--own-runtime', '--own-runtime-reason']]) {
    const f = io(home);
    assert.strictEqual(await main(['start', '--stdio', ...bad], f), 2, `${bad.join(' ')}: ${f.err}`);
    assert.strictEqual(f.spawned.length, 0);
  }
});

// A8 (the final pass): the automatic upgrade check's lines went to start's
// stderr only, which in shared mode is the daemon's, so no client heard that
// an upgrade was applied, paused or failed. They are notices.
test('A8: what the automatic upgrade check says reaches the client as a notice, not stderr alone', async (t) => {
  t.mock.method(require('../lib/auto-upgrade'), 'autoCheck', async ({say}) => { say('upgraded ch-local 0.1.0 -> 0.1.1; a test line'); return {checked: true}; });
  const home = installedHome({other: true});
  const told = await toldBy(['start', '--stdio', '--home', home], io(home, {env: {GITHUB_TOKEN: 'example-shell-token', OTHER_TOKEN: 'example-other'}}));
  assert.ok(told.includes('upgraded ch-local 0.1.0 -> 0.1.1; a test line'), told.join(' | '));
});

test('A8: an upgrade line that comes after start ended is said on stderr alone, never as a notice no client gets', async (t) => {
  let late = null;
  t.mock.method(require('../lib/auto-upgrade'), 'autoCheck', ({say, signal}) => new Promise((r) => { late = () => { say('a late line'); r({checked: true}); }; signal.addEventListener('abort', () => setImmediate(late)); }));
  const home = installedHome({other: true});
  const f = io(home, {env: {GITHUB_TOKEN: 'example-shell-token', OTHER_TOKEN: 'example-other'}});
  const told = await toldBy(['start', '--stdio', '--home', home], f);
  for (let i = 0; i < 100 && !/a late line/.test(f.err); i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(f.err, /^ch-local: a late line$/m);
  assert.ok(!told.includes('a late line'));
  assert.doesNotMatch(f.err, /the client was not told: a late line/);
});

test('start without --own-runtime tells no such notice', async () => {
  const home = installedHome({other: true});
  const told = await toldBy(['start', '--stdio', '--home', home], io(home, {env: {GITHUB_TOKEN: 'example-shell-token', OTHER_TOKEN: 'example-other'}}));
  assert.ok(!told.some((t) => /runs its own runtime|so it runs its own/.test(t)), told.join(' | '));
});

test('start --home must be absolute and an existing directory, and is refused with exit 2 otherwise', async () => {
  const {main} = require('../bin/ch-local');
  const home = installedHome();
  for (const bad of [['--home'], ['--home', 'relative/home'], ['--home', path.join(home, 'missing')]]) {
    const f = io(home);
    assert.strictEqual(await main(['start', '--stdio', ...bad], f), 2, `${bad.join(' ')}: ${f.err}`);
    assert.strictEqual(f.spawned.length, 0);
  }
});

// the review of #32 (c7c6923): a runtime that ignores SIGTERM, and an abort
// before the spawn
test('start in session mode: a runtime that ignores SIGTERM gets SIGKILL after the bound', async () => {
  const home = installedHome();
  const f = ghLoggedIn(io(home));
  f.sessionKillMs = 200;
  let finish = null;
  f.spawn = (cmd, args) => { f.spawned.push({cmd, args}); return {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGKILL') finish(137); }, exited: new Promise((r) => { finish = r; })}; };
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, f);
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  assert.strictEqual(await done, 137);
  assert.deepStrictEqual(f.killed, ['SIGTERM', 'SIGKILL']);
});

test('start in session mode: an abort while it waits for the home\'s lock ends the wait, with nothing spawned', async () => {
  const home = installedHome();
  const f = ghLoggedIn(io(home));
  // a live holder on this host: the wait would go on
  const {lockHost} = require('../lib/lock');
  fs.writeFileSync(path.join(home, 'packs.lock'), JSON.stringify({pid: process.pid, host: lockHost(), at: new Date().toISOString()}) + '\n');
  const ac = new AbortController();
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, signal: ac.signal}}, f);
  await new Promise((r) => setTimeout(r, 300));
  ac.abort();
  const code = await Promise.race([done, new Promise((r) => setTimeout(() => r('still waiting'), 3000))]);
  assert.notStrictEqual(code, 'still waiting');
  assert.notStrictEqual(code, 0);
  assert.strictEqual(f.spawned.length, 0);
});

test('start --home must be owned by this user and not group- or world-writable', {skip: process.platform === 'win32'}, async () => {
  const {main} = require('../bin/ch-local');
  const home = installedHome();
  fs.chmodSync(home, 0o777);
  const f = io(home);
  assert.strictEqual(await main(['start', '--stdio', '--own-runtime', '--home', home], f), 2, f.err);
  assert.match(f.err, /writable/);
  assert.strictEqual(f.spawned.length, 0);
});

test('start\'s own runtime (--home) is given only paths under the home, as session mode is', {skip: process.platform === 'win32'}, async () => {
  const {main} = require('../bin/ch-local');
  const home = installedHome();
  const outside = tmp('ch-local-outside-');
  const at = path.join(home, 'app', 'node_modules', 'countinghouse');
  fs.renameSync(at, path.join(outside, 'countinghouse'));
  fs.symlinkSync(path.join(outside, 'countinghouse'), at);
  const f = io(home);
  assert.notStrictEqual(await main(['start', '--stdio', '--own-runtime', '--home', home], f), 0);
  assert.strictEqual(f.spawned.length, 0);
  assert.match(f.err, /outside the home/);
});

// C3a: the daemon's table and requests, through start's session mode
test('start in session mode sends the daemon\'s restore first, passes the table\'s tells on, and hands the daemon a request sender', async () => {
  const home = installedHome();
  const f = ghLoggedIn(io(home));
  const sent = [];
  let deliver = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    return {kill: () => {}, exited: new Promise(() => {}), send: (m) => { sent.push(m); if (m.type === 'restore' || m.type === 'idle-stop') deliver({id: m.id, ok: true}); }, onMessage: (fn) => { deliver = fn; }};
  };
  const told = [];
  let request = null;
  const progress = [];
  const table = {type: 'restore', sessions: [], declines: []};
  start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, restore: () => table, onTold: (m) => told.push(m), onControl: (fn) => { request = fn; }, onProgress: (w) => progress.push(w)}}, f);
  for (let i = 0; i < 100 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(progress, [], 'nothing before the runtime says it is ready');
  deliver({type: 'ready'});
  for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  // (its progress, for the daemon's wait past its plain bound: its control channel up, then its table taken -- Matt, 12-01)
  for (let i = 0; i < 100 && progress.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(progress, ['control', 'table']);
  assert.strictEqual(sent[0].type, 'restore', 'the restore is the first request');
  assert.deepStrictEqual(Object.assign({}, sent[0], {id: undefined}), Object.assign({}, table, {id: undefined}));
  for (const m of [{type: 'session-resume', session: 'a'.repeat(32), hash: 'f'.repeat(64)}, {type: 'session-state', session: 'a'.repeat(32), state: {}}, {type: 'session-gone', session: 'a'.repeat(32)}, {type: 'decline', kind: 'pack', at: 1}, {type: 'idle'}, {type: 'busy'}]) deliver(m);
  assert.deepStrictEqual(told.map((m) => m.type), ['session-resume', 'session-state', 'session-gone', 'decline', 'idle', 'busy']);
  assert.strictEqual(typeof request, 'function');
  const answer = await request({type: 'idle-stop'});
  assert.strictEqual(answer.ok, true);
});

// The restore is built when it goes, after the runtime's ready, with the
// optional row keys that ready names (restoreReads): the table sends its
// lost mark only to a runtime that reads it.
test('start in session mode builds the restore after the runtime\'s ready, with the keys it reads', async () => {
  const home = installedHome();
  const f = ghLoggedIn(io(home));
  const sent = [];
  let deliver = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    return {kill: () => {}, exited: new Promise(() => {}), send: (m) => { sent.push(m); if (m.type === 'restore') deliver({id: m.id, ok: true}); }, onMessage: (fn) => { deliver = fn; }};
  };
  const asked = [];
  start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home,
    restore: (reads) => { asked.push(reads); return {type: 'restore', sessions: [], declines: [], reset: []}; }}}, f);
  for (let i = 0; i < 100 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(asked, [], 'not built before the ready');
  deliver({type: 'ready', restoreReads: ['tighteningsLost']});
  for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(asked, [['tighteningsLost']]);
  assert.strictEqual(sent[0].type, 'restore');
});

// #54's diagnosis: with gh not logged in and no token, the daemon's shared
// runtime ended before it listened, and every client got only "no answer".
// Now it starts with no pack (ch-local's own tools), its restore first as
// ever, and the sessions are told which pack is not loaded and why.
test('start in session mode with no pack loadable: the shared runtime starts with no pack, and tells why', {skip: process.platform === 'win32' && 'a socket path: Windows names a pipe'}, async () => {
  const home = installedHome({bound: null});
  const f = withExec(io(home, {env: {}}), ghAnswers({status: 1, stdout: '', stderr: ''}));
  const sent = [];
  let deliver = null;
  let end = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    return {kill: () => {}, exited: new Promise((r) => { end = r; }), onMessage: (fn) => { deliver = fn; },
      send: (m) => { sent.push(m); if (deliver != null) deliver({id: m.id, ok: true}); }};
  };
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, restore: () => ({type: 'restore', sessions: [], declines: [], reset: []})}}, f);
  for (let i = 0; i < 100 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(deliver != null, `the shared runtime was spawned: ${f.err}`);
  assert.ok(!f.spawned[0].args.includes('--loadModule'), 'with no pack');
  deliver({type: 'ready'});
  for (let i = 0; i < 100 && !sent.some((m) => m.type === 'notice' && /no pack is loaded/.test(m.text)); i++) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(sent[0].type, 'restore', 'the restore is still the first request');
  const told = sent.filter((m) => m.type === 'notice').map((m) => m.text);
  // (fitted to a notice: a runner's long temp path cuts the words, never the command)
  assert.ok(told.includes(require('../lib/command-line').fitHeld(`not loading ch-pack-ci-failure-triage: it calls ch-access-github, which needs a credential: run \`${require('../lib/command-line').chLocal(layout({COUNTINGHOUSE_HOME: home}), 'credentials add ch-access-github')}\``, 'ch-pack-ci-failure-triage')), told.join(' | '));
  assert.ok(told.some((x) => x.endsWith('@countinghouse/ch-local credentials add ch-access-github`') && [...x].length <= 200), told.join(' | '));
  assert.ok(told.some((t) => /no module is loaded this start/.test(t)), told.join(' | '));
  end(0);
  await done;
});

test('start in session mode says how to add a missing credential, never to set a variable in a client\'s environment', {skip: process.platform === 'win32' && 'a socket path: Windows names a pipe'}, async () => {
  const home = installedHome({other: true});
  const f = io(home, {env: {}});
  const sent = [];
  let deliver = null;
  let end = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    return {kill: () => {}, exited: new Promise((r) => { end = r; }), onMessage: (fn) => { deliver = fn; },
      send: (m) => { sent.push(m); if (deliver != null) deliver({id: m.id, ok: true}); }};
  };
  const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, restore: () => ({type: 'restore', sessions: [], declines: [], reset: []})}}, f);
  for (let i = 0; i < 100 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
  deliver({type: 'ready'});
  for (let i = 0; i < 100 && !sent.some((m) => m.type === 'notice' && /credentials add ch-pack-other/.test(m.text)); i++) await new Promise((r) => setTimeout(r, 10));
  const told = sent.filter((m) => m.type === 'notice').map((m) => m.text);
  assert.ok(told.includes(require('../lib/command-line').fitHeld(`not loading ch-pack-other: it needs a credential (OTHER_TOKEN, sent to https://api.other.example): run \`${require('../lib/command-line').chLocal(layout({COUNTINGHOUSE_HOME: home}), 'credentials add ch-pack-other')}\``, 'ch-pack-other')), told.join(' | '));
  assert.ok(told.some((x) => x.endsWith('@countinghouse/ch-local credentials add ch-pack-other`') && [...x].length <= 200), told.join(' | '));
  assert.strictEqual(unhomed(f.err).split('not loading ch-pack-other: it needs a credential (OTHER_TOKEN, sent to https://api.other.example): run `npx @countinghouse/ch-local credentials add ch-pack-other`').length, 2, f.err);
  assert.ok(!told.some((t) => /environment/.test(t)), told.join(' | '));
  end(0);
  await done;
});

test('start in session mode: a runtime that ends during its restore never reports a refusal; only an explicit one does (the review of #34)', async () => {
  const runWith = async(answer) => {
    const home = installedHome();
    const f = ghLoggedIn(io(home));
    let deliver = null;
    let end = null;
    f.spawn = (cmd, args) => {
      f.spawned.push({cmd, args});
      return {kill: () => {}, exited: new Promise((r) => { end = r; }), onMessage: (fn) => { deliver = fn; },
        send: (m) => { if (m.type === 'restore') setTimeout(() => answer(m, deliver, end), 10); }};
    };
    let refused = 0;
    const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home, restore: () => ({type: 'restore', sessions: [], declines: []}), onRestoreRefused: () => { refused += 1; }}}, f);
    for (let i = 0; i < 100 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
    deliver({type: 'ready'});
    await new Promise((r) => setTimeout(r, 200));
    if (end != null) end(0);
    await done;
    await new Promise((r) => setTimeout(r, 50));
    return refused;
  };
  assert.strictEqual(await runWith((m, deliver, end) => end(1)), 0, 'a crash mid-restore is no refusal');
  assert.strictEqual(await runWith((m, deliver) => deliver({id: m.id, ok: false, code: 'CONTROL_NO_ANSWER'})), 0, 'nor is no answer');
  assert.strictEqual(await runWith((m, deliver) => deliver({id: m.id, ok: false, code: 'CONTROL_BAD_RESTORE'})), 1, 'an explicit refusal is');
  assert.strictEqual(await runWith((m, deliver) => deliver({id: m.id, ok: false, code: 'CONTROL_RESTORE_DONE'})), 1);
});

// Either refusal (the restore answered past the runtime's wait, or a row it
// won't take) comes after what the runtime told since its start, on the same
// channel: the daemon sees those tells first, so its table keeps them as the
// refusing runtime's own (test/daemon-upgrade.test.js, the generations)
test('start in session mode: either refusal of the restore reaches the daemon, with its code, after the tells the runtime sent before it', async () => {
  for (const code of ['CONTROL_RESTORE_DONE', 'CONTROL_BAD_RESTORE']) {
    const home = installedHome();
    const f = ghLoggedIn(io(home));
    let deliver = null;
    let end = null;
    f.spawn = (cmd, args) => {
      f.spawned.push({cmd, args});
      return {kill: () => {}, exited: new Promise((r) => { end = r; }), onMessage: (fn) => { deliver = fn; },
        send: (m) => {
          if (m.type !== 'restore') return;
          setTimeout(() => {
            deliver({type: 'session-resume', session: '2'.repeat(32), hash: 'e'.repeat(64)});
            deliver({id: m.id, ok: false, code});
          }, 10);
        }};
    };
    const seen = [];
    const done = start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home,
      restore: () => ({type: 'restore', sessions: [], declines: []}), onTold: (m) => seen.push(m.type), onRestoreRefused: (c) => seen.push(`refused ${c}`)}}, f);
    for (let i = 0; i < 100 && deliver == null; i++) await new Promise((r) => setTimeout(r, 10));
    deliver({type: 'ready'});
    for (let i = 0; i < 100 && !seen.some((x) => x.startsWith('refused')); i++) await new Promise((r) => setTimeout(r, 10));
    end(0);
    await done;
    assert.deepStrictEqual(seen, ['session-resume', `refused ${code}`], 'the code reaches the daemon, as an argument');
  }
});

// The shared runtime's kill grace (1.1): after its SIGTERM, a runtime
// with no call left still waits for its charges to be written, up to the
// local store's UPDATE_WAIT_MS (10 s) and its margins -- countinghouse's
// lib/shutdown.js, whose test pins that bound under 12 s. So SIGKILL comes
// at 13 s, still under STOP_MS, the daemon's wait for a stopped runtime.
test('the shared runtime is killed 13 s after its SIGTERM, under the daemon\'s STOP_MS', () => {
  const {SESSION_KILL_MS} = require('../lib/start');
  const {STOP_MS} = require('../lib/daemon');
  assert.strictEqual(SESSION_KILL_MS, 13000);
  assert.ok(SESSION_KILL_MS < STOP_MS, `${SESSION_KILL_MS} < ${STOP_MS}`);
});
