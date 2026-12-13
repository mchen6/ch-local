'use strict';
require('./tmp-dirs');
// C3b: ch-local daemon's upgrades (#236 section 6, "Upgrade"). It watches
// <home>/run/daemon/requests. On an upgrade request:
// - the runtime changed: drain, stop it, start the new one with the table
//   (no failure counted);
// - ch-local changed: drain; under start.lock remove daemon.json, stop the
//   runtime, and start a new daemon handed the table over a pipe (fd 3),
//   never argv or env; exit once the new daemon has written daemon.json;
// - nothing changed: nothing happens.
// A daemon started with a handoff seeds its table from it; a bad one starts
// empty.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {daemon, encodeHandoff} = require('../lib/daemon');
const {KEEPS} = require('../lib/session-table');
const {requestUpgrade, requestRestart} = require('../lib/daemon-requests');
const {ADOPT_MS, fakeRuntime, daemonIo, tmpHome, runDirOf, stopLeftDaemons} = require('./daemon-fakes');
// a test that fails before it stops its daemon leaves none running
test.afterEach(() => stopLeftDaemons());

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const ID = (n) => n.toString(16).padStart(32, '0');
const HASH = 'f'.repeat(64);

function scripted(home) {
  const r = {calls: []};
  r.run = async(opts) => {
    // a stale socket file (POSIX); a pipe leaves none
    if (!require('../lib/session-socket').isPipeName(opts.socket)) fs.rmSync(opts.socket, {force: true});
    const rt = await fakeRuntime(runDirOf(home), opts.socket);
    let end = null;
    const exited = new Promise((res) => { end = res; });
    // (r.lateRestore: the nth runtime (from 1) asks for the table only when its test says, call.askRestore(), as
    // start.js builds it once the control channel is ready)
    // (one nth, or a list of them; askRestore(reads): the row keys it names, as its ready would)
    const late = [].concat(r.lateRestore).includes(r.calls.length + 1);
    const call = {opts, restore: late ? null : opts.restore(), requests: [], ended: false};
    call.askRestore = (reads) => { call.restore = opts.restore(reads); return call.restore; };
    call.exit = async(code) => { if (call.ended) return; call.ended = true; await rt.close(); if (typeof r.onEnd === 'function') r.onEnd(call); end(code); };
    call.tell = (m) => opts.onTold(m);
    // (r.hangDrain: this runtime never answers a drain request; r.drainReply:
    // what it answers one with)
    opts.onControl((msg) => {
      call.requests.push(msg);
      if (msg.type === 'drain' && r.hangDrain) return new Promise(() => {});
      if (msg.type === 'drain' && r.drainReply != null) return Promise.resolve(r.drainReply);
      // (r.drainHold: a drain answered once this promise settles)
      if (msg.type === 'drain' && r.drainHold != null) return r.drainHold.then(() => ({ok: true}));
      return Promise.resolve({ok: true});
    });
    // (r.ignoresStop: the nth runtime (from 1), or a list of them, outlives its stop, ended only by its test)
    const nth = r.calls.length + 1;
    opts.signal.addEventListener('abort', () => { if (![].concat(r.ignoresStop).includes(nth)) call.exit(143); });
    r.calls.push(call);
    // r.delay: this runtime is slow to listen (ms)
    const delay = typeof r.delay === 'function' ? r.delay(r.calls.length) : 0;
    const listen = () => { call.listenedAt = Date.now(); opts.onListening({type: 'listening', socket: opts.socket}); };
    // (unref'd: a runtime that never listens keeps no test file running past its tests)
    if (delay > 0) { const timer = setTimeout(() => { if (!call.ended) listen(); }, delay); if (typeof timer.unref === 'function') timer.unref(); }
    else listen();
    return exited;
  };
  r.nth = async(n, ms = ADOPT_MS) => {
    const until = Date.now() + ms;
    while (r.calls.length <= n && Date.now() < until) await tick();
    assert.ok(r.calls.length > n, `runtime ${n + 1} never started`);
    return r.calls[n];
  };
  return r;
}
const daemonJson = (home) => path.join(runDirOf(home), 'daemon.json');
const adopted = async(home) => {
  const until = Date.now() + ADOPT_MS;
  while (!fs.existsSync(daemonJson(home)) && Date.now() < until) await tick();
  assert.ok(fs.existsSync(daemonJson(home)), `adopted: daemon.json never appeared in ${runDirOf(home)} within ${ADOPT_MS / 1000} s`);
};
// a home with an installed runtime and a ch-local package.json of known versions
// (a pack in the home's record: with nothing installed, restart starts no shared runtime)
const installed = (home) => require('./store-helpers').writeHome(home, {'ci-failure-triage': {'@countinghouse/ch-pack-ci-failure-triage': '1.0.0'}});
function setup() {
  const home = tmpHome();
  const rt = path.join(home, 'app', 'node_modules', 'countinghouse');
  fs.mkdirSync(rt, {recursive: true});
  fs.writeFileSync(path.join(rt, 'package.json'), JSON.stringify({name: 'countinghouse', version: '8.0.0'}));
  const self = path.join(home, 'self-package.json');
  fs.writeFileSync(self, JSON.stringify({name: '@countinghouse/ch-local', version: '1.0.0'}));
  const io = daemonIo(home);
  io.daemonPackage = self;
  io.daemonPollMs = 30;
  io.daemonDrainMs = 60;
  // (a test's own final stop: drained briefly, on a real clock, whatever the restart's timers)
  io.daemonStopDrainMs = 2000;
  io.daemonBackoffMs = [0, 20, 40, 60];
  io.daemonIdleMs = 60000;
  const set = (file, version) => { const p = JSON.parse(fs.readFileSync(file, 'utf8')); p.version = version; fs.writeFileSync(file, JSON.stringify(p)); };
  return {home, io, runtimePkg: path.join(rt, 'package.json'), self, set};
}

test('the runtime changed: drained, stopped, and the new one started with the table; daemon.json names its version', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(1), hash: HASH});
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    const two = await s.nth(1);
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'drained first');
    assert.strictEqual(one.ended, true);
    assert.deepStrictEqual(two.restore.sessions.map((r) => r.session), [ID(1)], 'handed the table');
    const until = Date.now() + 3000;
    while (JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).runtimeVersion !== '8.1.0' && Date.now() < until) await tick();
    assert.strictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).runtimeVersion, '8.1.0');
    assert.ok(!fs.existsSync(path.join(runDirOf(home), 'failed.json')));
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A9 (the medium on its round, 2): a daemon waiting on start.lock while an
// uninstall removes the run directory starts nothing, and makes no home again
test('A9: a daemon whose run directory goes while it waits on start.lock starts nothing, and makes no run directory again', async() => {
  const {home, io} = setup();
  try {
    const {withLockFile} = require('../lib/lock');
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    let release = null;
    const held = withLockFile(path.join(dir, 'start.lock'), dir, io, () => new Promise((r) => { release = r; }), {wait: true});
    while (release == null) await tick();
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await tick(200);
    fs.rmSync(path.join(home, 'run'), {recursive: true, force: true});
    release(0);
    await held;
    assert.strictEqual(await done, 0);
    assert.strictEqual(s.calls.length, 0, 'no runtime started');
    assert.match(io.err, /the home's run directory was removed \(an uninstall\): not starting/);
    assert.ok(!fs.existsSync(path.join(home, 'run')), 'no run directory made again');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('an upgrade request with nothing changed does nothing', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestUpgrade(home);
    await tick(300);
    assert.strictEqual(s.calls.length, 1);
    assert.deepStrictEqual(one.requests.filter((m) => m.type === 'drain'), []);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// a credential stored or removed (ch-local credentials): the runtime takes
// the token at its start, so it is drained and started again, even when an
// upgrade request with nothing changed came in the same read
test('a restart request (a credential changed): drained and started again, also beside an upgrade request that changed nothing', async() => {
  for (const withUpgrade of [false, true]) {
    const {home, io} = setup();
    try {
      const s = scripted(home);
      const done = daemon({home}, io, {run: s.run});
      const one = await s.nth(0);
      await adopted(home);
      if (withUpgrade) await requestUpgrade(home);
      await requestRestart(home);
      await s.nth(1);
      assert.ok(one.requests.some((m) => m.type === 'drain'), 'drained first');
      assert.strictEqual(s.calls.length, 2, `withUpgrade ${withUpgrade}`);
      assert.match(io.err, /a restart was asked for \(a stored credential changed, or the restart command\): draining, then restarting the runtime/);
      io.signal('SIGTERM');
      assert.strictEqual(await done, 0);
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  }
});

test('ch-local changed: a new daemon is started with the table on its handoff pipe, never in argv or env; this one exits once it runs', async() => {
  const {home, io, self, set} = setup();
  try {
    const s = scripted(home);
    let spawned = null;
    io.spawnDaemon = (args, {handoff, env}) => {
      spawned = {args, handoff, env, daemonJsonThen: fs.existsSync(daemonJson(home))};
      // the new daemon takes over: its daemon.json, its own pid
      setTimeout(() => fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600}), 100);
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(7), hash: HASH});
    set(self, '2.0.0');
    await requestUpgrade(home);
    assert.strictEqual(await done, 0, io.err);
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'drained first');
    assert.strictEqual(one.ended, true, 'its runtime stopped before the new daemon starts');
    assert.deepStrictEqual(spawned.args, ['daemon', '--home', home, '--handoff']);
    assert.strictEqual(spawned.daemonJsonThen, false, 'daemon.json removed before the spawn');
    const n = spawned.handoff.readUInt32BE(0);
    const body = JSON.parse(spawned.handoff.subarray(4, 4 + n).toString('utf8'));
    assert.strictEqual(body.v, 1);
    assert.deepStrictEqual(body.sessions.map((r) => [r.session, r.resume]), [[ID(7), HASH]]);
    const outside = JSON.stringify(spawned.args) + JSON.stringify(spawned.env || {});
    assert.ok(!outside.includes(HASH) && !outside.includes(ID(7)), 'the table never in argv or env');
    assert.strictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).pid, 999999, 'the new daemon\'s daemon.json is left alone');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a daemon started with a handoff seeds its table from it; a bad handoff starts empty, saying so', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const handoff = encodeHandoff({type: 'restore', sessions: [{session: ID(3), resume: HASH, state: {overrides: [], locks: ['pack'], formsLeft: 1}}], declines: [{kind: 'pack', at: Date.now()}]});
    const done = daemon({home, handoff}, io, {run: s.run});
    const one = await s.nth(0);
    // (the kind pack stays pack until M5b: the runtime refuses any other)
    assert.deepStrictEqual(one.restore.sessions, [{session: ID(3), resume: HASH, state: {overrides: [], locks: ['pack'], formsLeft: 1}}]);
    assert.strictEqual(one.restore.declines.length, 1);
    // stopped while it was still starting: a stop, not a failure
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
    assert.ok(!fs.existsSync(path.join(runDirOf(home), 'failed.json')), 'no failed.json for a stop');
    const io2 = setup().io;
    io2.cwd = home;
    const t = scripted(home);
    const done2 = daemon({home, handoff: Buffer.from('not a handoff')}, io2, {run: t.run});
    const first = await t.nth(0);
    assert.deepStrictEqual(first.restore.sessions, []);
    assert.match(io2.err, /handoff/);
    io2.signal('SIGTERM');
    assert.strictEqual(await done2, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('the CLI: daemon --handoff reads the table from fd 3 (io.readHandoff), and without it reads nothing', async() => {
  const {main} = require('../bin/ch-local');
  const seen = [];
  const io = daemonIo(tmpHome());
  // a --home that is not the working directory: the daemon returns 2 at
  // once, so only the CLI's reading is under test
  const other = tmpHome();
  io.readHandoff = async() => { seen.push('read'); return Buffer.alloc(0); };
  assert.strictEqual(await main(['daemon', '--home', other, '--handoff'], io), 2);
  assert.deepStrictEqual(seen, ['read']);
  assert.strictEqual(await main(['daemon', '--home', other], io), 2);
  assert.deepStrictEqual(seen, ['read'], 'no --handoff: fd 3 is not read');
  fs.rmSync(io.cwd, {recursive: true, force: true});
  fs.rmSync(other, {recursive: true, force: true});
});

// the review of #35 --------------------------------------------------------------

test('(1) a runtime upgrade holds start.lock from the stop until the new runtime is ready: a daemon spawned meanwhile finds this one', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    const s = scripted(home);
    s.delay = (n) => (n === 2 ? 600 : 0);   // the upgraded runtime is slow to listen
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    // a shim's daemon arrives the moment the old runtime has ended, before the
    // upgraded one starts
    const other = scripted(home);
    let second = null;
    s.onEnd = (c) => {
      if (c !== s.calls[0] || second != null) return;
      const io2 = daemonIo(home);
      io2.daemonPackage = io.daemonPackage;
      second = daemon({home}, io2, {run: other.run}).then((code) => ({code, at: Date.now()}));
    };
    await requestUpgrade(home);
    const two = await s.nth(1);
    const until2 = Date.now() + ADOPT_MS;
    while (second == null && Date.now() < until2) await tick();
    const got = await second;
    assert.strictEqual(got.code, 0, 'it waited on the lock, then found this daemon');
    assert.ok(two.listenedAt != null && got.at >= two.listenedAt, 'still waiting until the upgraded runtime listened');
    assert.strictEqual(other.calls.length, 0, 'and started no runtime');
    assert.strictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).pid, process.pid, 'this daemon\'s daemon.json kept');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('(2) a crash during a runtime upgrade\'s drain: the crash\'s restart stands, no second restart, and the next crash still counts', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    io.daemonDrainMs = 400;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    const until = Date.now() + 3000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    await one.exit(1);   // it crashes while draining
    const two = await s.nth(1);
    // the upgrade's restart finds the crash's runtime already on the new
    // files and writes its version once it holds start.lock: polled, since
    // on Windows the lock's ACL work takes PowerShell's time (#39's first
    // Windows run read it after a fixed 800 ms, too soon)
    const versionBy = Date.now() + 10000;
    while (JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).runtimeVersion !== '8.1.0' && Date.now() < versionBy) await tick();
    assert.strictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).runtimeVersion, '8.1.0');
    await tick(400);
    assert.strictEqual(s.calls.length, 2, 'the upgrade did not stop the restarted runtime too');
    assert.strictEqual(two.ended, false);
    await two.exit(1);   // a real crash: counted, restarted after the backoff
    await s.nth(2);
    assert.strictEqual((io.err.match(/the shared runtime ended \(exit 1\)/g) || []).length, 2, 'both crashes counted');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('(2) a crash during a ch-local upgrade\'s drain: the runtime running then is the one stopped before the new daemon starts', async() => {
  const {home, io, self, set} = setup();
  try {
    io.daemonDrainMs = 400;
    const s = scripted(home);
    let runningAtSpawn = null;
    io.spawnDaemon = () => {
      runningAtSpawn = s.calls.filter((c) => !c.ended).length;
      setTimeout(() => fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600}), 100);
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(self, '2.0.0');
    await requestUpgrade(home);
    const until = Date.now() + 3000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    await one.exit(1);
    const two = await s.nth(1);
    assert.strictEqual(await done, 0, io.err);
    assert.strictEqual(two.ended, true, 'the restarted runtime was stopped');
    assert.strictEqual(runningAtSpawn, 0, 'no runtime of this daemon\'s left when the new daemon starts');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('(3) a handoff never restores a loosening: confirmed loosenings are dropped; stale pack.* overrides handed on for the runtime to drop and tell; tightenings, locks (the kind pack as it is, until M5b) and forms left are kept', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const state = {overrides: [
      {name: 'requestTimeout', value: 120000, loosening: true, over: 30000, version: null},
      {name: 'maxOutputBytes', value: 1048576, loosening: false, over: null, version: null},
      {name: 'pack.extra', value: true, loosening: true, over: null, version: '1.0.0'},
      {name: 'pack.hidden', value: false, loosening: false, over: null, version: '1.0.0'}
    ], locks: ['pack'], formsLeft: 1};
    const handoff = encodeHandoff({type: 'restore', sessions: [{session: ID(5), resume: HASH, state}], declines: []});
    const done = daemon({home, handoff}, io, {run: s.run});
    const one = await s.nth(0);
    // (L3, #413 section 10: the kind pack stays pack until M5b; a pack override of the
    // pack form's shape, on or off, is handed on: the runtime drops it at the
    // restore, never applying it, and tells the session naming the packs)
    assert.deepStrictEqual(one.restore.sessions[0].state, {overrides: [state.overrides[1], state.overrides[2], state.overrides[3]], locks: ['pack'], formsLeft: 1});
    assert.match(io.err, /1 session\(s\) lost loosenings/);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('(5) the requests file is emptied once read, under start.lock, and a request written meanwhile is never lost', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    await requestUpgrade(home);
    const file = path.join(runDirOf(home), 'requests');
    const until = Date.now() + 3000;
    while (fs.statSync(file).size > 0 && Date.now() < until) await tick();
    assert.strictEqual(fs.statSync(file).size, 0, 'emptied');
    await requestUpgrade(home);
    const until2 = Date.now() + 3000;
    while (!/nothing changed[\s\S]*nothing changed/.test(io.err) && Date.now() < until2) await tick();
    assert.match(io.err, /nothing changed[\s\S]*nothing changed/, 'the second request was read too');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('(2b) a crash at the drain itself: still one restart, never a second runtime over the first (the re-check of #35)', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    io.daemonDrainMs = 200;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    // the drain is the runtime's last act: it crashes as it is asked
    const answered = one.requests.push.bind(one.requests);
    one.requests.push = (m) => { answered(m); if (m.type === 'drain') setTimeout(() => one.exit(1), 0); return one.requests.length; };
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await s.nth(1);
    await tick(1200);
    assert.strictEqual(s.calls.length, 2, 'one runtime after the crash, not two');
    assert.strictEqual(s.calls.filter((c) => !c.ended).length, 1, 'and exactly one running');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A13: a drain waits as long as a call may still be inside its own timeout --
// the requestTimeout setting's largest value, 120 s, whatever is stored now,
// and 2 s for the answer's way back; it ends once the runtime says drained
// (its timer cleared), once the runtime ends, or at the bound even when the
// drain request is never answered; and a drain holds no start.lock (the stop
// and the restart take it after).
const {drainBoundMs} = require('../lib/daemon');
const storeTimeout = (home, ms) => fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: ms}}));
// the drain's timers, counted, and never firing by themselves
const heldTimers = () => {
  const c = {set: [], cleared: 0, fired: 0};
  c.setTimeout = (fn, ms) => { const t = {ms, fn}; c.set.push(t); return t; };
  c.clearTimeout = (t) => { if (c.set.includes(t)) c.cleared++; };
  return c;
};
const drainSeen = async(call) => {
  const until = Date.now() + 5000;
  while (!call.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
  assert.ok(call.requests.some((m) => m.type === 'drain'), 'asked to drain');
};

test('A13: the drain bound is the longest requestTimeout and 2 s, under the sessions\' reconnect window (40 s, with the stop after it), whatever is stored', () => {
  // (with the stop and the restart after it, under the sessions' 60 s
  // reconnect window: the final pass on #148)
  assert.strictEqual(drainBoundMs(), 40000);
  // (the sessions' window is the runtime's 60 s, and the stop after the drain
  // ch-local's: both read from here, so a longer stop fails this)
  assert.ok(drainBoundMs() + require('../lib/daemon').STOP_MS + 5000 <= 60000, 'the drain and the stop after it inside the 60 s window');
  assert.strictEqual(require('../lib/daemon').STOP_MS, 15000);
});

test('A13: an upgrade waiting on its drain when the loop gives up restarts nothing', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    io.daemonDrainMs = 60000;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    let call = await s.nth(0);
    await adopted(home);
    // four ends counted, each restarted
    for (let i = 1; i <= 4; i++) { await call.exit(1); call = await s.nth(i); }
    // (the last restart has written its version: the upgrade is one)
    const by = Date.now() + 5000;
    while (JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).socket !== call.opts.socket && Date.now() < by) await tick();
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(call);
    await call.exit(1);   // the fifth, during the drain: given up
    assert.strictEqual(await done, 1);
    await tick(300);
    assert.strictEqual(s.calls.length, 5, 'nothing started after giving up');
    assert.ok(fs.existsSync(path.join(runDirOf(home), 'failed.json')));
    assert.strictEqual(fs.existsSync(daemonJson(home)), false, 'no daemon.json written after giving up');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('A13: a restart\'s drain waits up to the bound, with a low timeout stored; ends when the runtime says drained, its timer cleared', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    delete io.daemonDrainMs;
    const timers = heldTimers();
    io.daemonDrainTimers = timers;
    // (a stored value the runtime may not run with: not the bound)
    storeTimeout(home, 5000);
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    await tick(100);
    assert.strictEqual(s.calls.length, 1, 'still draining: its bound has not passed');
    one.tell({type: 'drained'});
    await s.nth(1);
    assert.deepStrictEqual(timers.set.map((x) => x.ms), [40000], 'one drain timer, the bound');
    assert.strictEqual(timers.cleared, 1, 'cleared: the restart came from drained, the timer never fired');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (the drain also waits for the loop to take that end before its caller
// goes on; in one process the loop, waiting on the same end first, always
// takes it first, so that order is guaranteed there, not tested here)
test('A13: a runtime that ends during the drain ends the wait; that end counted once, and restarted once', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    delete io.daemonDrainMs;
    const timers = heldTimers();
    io.daemonDrainTimers = timers;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    await one.exit(1);
    await s.nth(1);
    const until = Date.now() + 10000;
    while (JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).runtimeVersion !== '8.1.0' && Date.now() < until) await tick();
    // (the wait ended on the runtime's end: its bound cleared, never fired)
    assert.strictEqual(timers.cleared, 1, 'the drain\'s wait ended');
    assert.strictEqual((io.err.match(/the shared runtime ended \(exit 1\)/g) || []).length, 1, 'the end counted by the loop');
    await tick(300);
    assert.strictEqual(s.calls.length, 2, 'restarted once: the upgrade found the loop\'s restart');
    // (and the daemon reads requests again: the upgrade ended)
    set(runtimePkg, '8.2.0');
    await requestUpgrade(home);
    const two = s.calls[1];
    await drainSeen(two);
    two.tell({type: 'drained'});
    await s.nth(2);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('A13: a loop that does not take a runtime\'s end during the drain: the wait for it is bounded, said, and one runtime follows', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    delete io.daemonDrainMs;
    const timers = heldTimers();
    io.daemonDrainTimers = timers;
    // (the loop holds start.lock through a long backoff before it replaces
    // the ended runtime: it has not taken the end when the bound fires)
    io.daemonBackoffMs = [3000, 3000, 3000, 3000];
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    await one.exit(1);
    const by = Date.now() + 3000;
    while (timers.set.length < 2 && Date.now() < by) await tick();
    assert.strictEqual(timers.set.length, 2, 'the wait for the loop is bounded');
    assert.strictEqual(timers.set[1].ms, 15000 + 3000, 'a stop and the longest backoff');
    timers.set[1].fn();   // the bound passes, the loop still in its backoff
    const said = Date.now() + 3000;
    while (!/the supervisor has not taken that end/.test(io.err) && Date.now() < said) await tick();
    assert.match(io.err, /the runtime ended during the drain and the supervisor has not taken that end; going on without it/);
    await s.nth(1, 10000);
    await tick(500);
    assert.strictEqual(s.calls.length, 2, 'one runtime after the end, never two');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('A13: a drain the runtime answers refused waits the bound, never cut short: how long its calls run is not known', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    delete io.daemonDrainMs;
    const timers = heldTimers();
    io.daemonDrainTimers = timers;
    const s = scripted(home);
    s.drainReply = {ok: false, code: 'CONTROL_NO_ANSWER'};
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    await tick(300);
    assert.strictEqual(s.calls.length, 1, 'still waiting after the refusal');
    assert.deepStrictEqual(timers.set.map((x) => x.ms), [40000], 'the bound, and no other timer');
    timers.set[0].fn();   // the bound passes
    await s.nth(1);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (a stop signal during that drain joins it -- the review of #251, M2: its
// calls answered and billed -- and the daemon stops after it)
test('A13: a daemon stopped during a ch-local upgrade\'s drain stays stopped once it is drained: nothing handed over', async() => {
  const {home, io, self, set} = setup();
  try {
    delete io.daemonDrainMs;
    io.daemonDrainTimers = heldTimers();
    let spawned = 0;
    io.spawnDaemon = () => { spawned++; return true; };
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(self, '1.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    io.signal('SIGTERM');
    await tick(200);
    assert.strictEqual(one.ended, false, 'the drain joined, not cut');
    one.tell({type: 'drained'});
    assert.strictEqual(await done, 0);
    assert.strictEqual(spawned, 0, 'no new daemon');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('A13: a drain request never answered still ends at the bound', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    io.daemonDrainMs = 300;
    const s = scripted(home);
    s.hangDrain = true;
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    await s.nth(1);
    assert.strictEqual(one.ended, true);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('A13: a drain holds no start.lock: the lock is taken for the stop and the restart after it', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    io.daemonDrainMs = 600;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(runtimePkg, '8.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    // (inside the drain's 600 ms, the runtime not having said drained)
    await tick(100);
    assert.strictEqual(fs.existsSync(path.join(runDirOf(home), 'start.lock')), false, 'no start.lock while it drains');
    assert.strictEqual(s.calls.length, 1, 'still draining');
    await s.nth(1);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A6 (the final pass): the daemon's version is the code it runs, read once at
// its start, never the disk's later. An install that swaps app/ between the
// daemon's start and its adoption recorded the NEW version for OLD code, so
// it never handed over
test('A6: daemon.json names the version the daemon runs, not one installed after it started; it hands over on the next upgrade', async() => {
  const {home, io, self, set} = setup();
  try {
    const s = scripted(home);
    // (slow to listen: the install lands while it starts)
    s.delay = (n) => (n === 1 ? 400 : 0);
    let spawned = null;
    io.spawnDaemon = (args) => {
      spawned = args;
      setTimeout(() => fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600}), 100);
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    set(self, '2.0.0');
    await adopted(home);
    assert.strictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).daemonVersion, '1.0.0', 'the version it runs');
    await requestUpgrade(home);
    assert.strictEqual(await done, 0, io.err);
    assert.deepStrictEqual(spawned && spawned.slice(0, 1), ['daemon'], 'handed over to the new ch-local');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A7 (the final pass): a daemon never rewrites another daemon's daemon.json
// -- a successor's, or a second one's -- whatever its own state
test('A7: a running daemon meeting another daemon\'s daemon.json never rewrites it, and says so once', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    const theirs = {pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '9.9.9', started: 'z'};
    fs.writeFileSync(daemonJson(home), JSON.stringify(theirs), {mode: 0o600});
    // (a restart's clearSocket, from a daemon that is not stopping: since the
    // closing pass's L2 it stops there, starting no runtime after it)
    await requestRestart(home);
    for (let i = 0; i < 100 && !/another daemon's now/.test(io.err); i++) await tick();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')), theirs, 'never rewritten');
    assert.strictEqual(io.err.split("daemon.json is another daemon's now: not rewritten; this daemon stops").length - 1, 1, 'said once');
    // (and it stops: it can no longer be found -- the medium, 2)
    assert.strictEqual(await done, 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')), theirs, 'and its own stop leaves the other\'s file');
    assert.strictEqual(s.calls.length, 1, 'no runtime started after it decided to stop (L2)');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A5 (the final pass): `ch-local restart` makes the shared runtime take what
// is stored, its sessions resuming. Said only once seen: daemon.json's
// runtimeStarted changed AND its socket proving the secret
test('A5: ch-local restart restarts the shared runtime over its requests, and says so only once the new one answers', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    const {fakeIo} = require('./fake-io');
    const {restart} = require('../lib/restart-command');
    const r = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
    const code = restart({}, r);
    const two = await s.nth(1);
    assert.strictEqual(await code, 0, r.err);
    assert.match(r.out, /^the shared runtime restarted; its sessions are asked to resume$/m);
    // (the wait said before it, bounded: a call past the drain's bound is cut, never "finishes" -- the review of #251, L4)
    const drainS = Math.round(require('../lib/daemon').drainBoundMs() / 1000);
    assert.match(r.out, new RegExp(`^restart requested: the shared runtime lets its running calls finish, for up to ${drainS} s, then restarts \\(waiting up to \\d+ s\\)$`, 'm'));
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'drained first');
    assert.ok(two != null, 'a new runtime');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// a client session opened before an upgrade of the protocol is refused, and is seen only once it tries again: restart
// says it as its last line, in status's words, from a refusal a live session could have made, and waits a few seconds
// for one only where the last upgrade or rollback moved the shim minutes ago (an injected clock: nothing here waits)
test('ch-local restart names an older client session the shared runtime refuses, after its own result: one refused lately at once, one that tries within 5 s of a restart after the shim moved, else none and no wait', async(t) => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const d = require('../lib/daemon');
  const rq = require('../lib/daemon-requests');
  const {home} = setup();
  const RESTARTED = 'the shared runtime restarted; its sessions are asked to resume';
  const MIN = 60 * 1000;
  try {
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, 'protocol-refusals.json');
    const before = path.join(home, 'previous', 'modules.json');
    fs.mkdirSync(path.dirname(before), {recursive: true});
    const refused = (at) => {
      fs.writeFileSync(`${file}.new`, JSON.stringify({v: 1, count: 3, first: new Date(at - 1000).toISOString(), last: new Date(at).toISOString()}) + '\n', {mode: 0o600});
      fs.renameSync(`${file}.new`, file);
    };
    // (a private read is a blocking PowerShell run on Windows: made only where the file is there, and once per change)
    const priv = require('../lib/private-file');
    const {readPrivateIn} = priv;
    let reads = 0;
    let failing = 0;
    let failure = null;
    let pass = null;
    let asking = null;
    t.mock.method(priv, 'readPrivateIn', (...a) => {
      if (a[1] !== path.basename(file)) return readPrivateIn(...a);
      reads += 1;
      if (failing > 0) { failing -= 1; pass(); throw Object.assign(new Error('not read'), {code: failure}); }
      return readPrivateIn(...a);
    });
    const plant = (runtimeStarted) => fs.writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({pid: process.pid, socket: path.join(dir, 'sessions.sock'), started: 's', runtimeStarted}), {mode: 0o600});
    t.mock.method(d, 'daemonServing', async() => ({serving: true, pid: process.pid, by: 'socket'}));
    t.mock.method(rq, 'requestRestart', async(h, o) => { o.underLock(); plant('r1'); asking(); return true; });
    const line = (at) => `a client session started before the last upgrade is still trying to connect (last at ${new Date(Math.floor(at / 1000) * 1000).toISOString().replace(/\.000Z$/, '+00:00')}): restart that client, or reconnect its countinghouse server (in Claude Code, /mcp)`;
    const SHIM = (version) => ({package: '@countinghouse/ch-shim-sample', version});
    const T = Date.parse('2026-12-01T10:00:00.000Z');
    // ago: the refusal on file, ms before the restart, or none; moved: the last upgrade or rollback, ms before it, or
    // none; from, to: its shims; comes: a refusal ms after the restart; fails: how many reads fail
    // first, code: their error's, and takes: how long each is; other: a file there of another shape; read: how often it is
    // read, where that is not once a change; asks: how long the request takes -> what is printed, and how long it waited
    const run = async({asks = 0, ago = null, moved = null, from = SHIM('0.5.0'), to = SHIM('0.6.0'), comes = null, fails = 0, code = null, takes = 0, other = false, read = null}) => {
      fs.rmSync(file, {force: true});
      fs.rmSync(before, {force: true});
      if (ago != null) refused(T - ago);
      const put = (f, shim) => fs.writeFileSync(f, JSON.stringify(shim != null ? {shim} : {}), {mode: 0o600});
      put(path.join(home, 'modules.json'), to);
      // (the kept record's own time is the older record's: a copy keeps it on macOS and Windows. The folder's is the move's)
      if (moved != null) { put(before, from); const old = new Date(T - 90 * 24 * 60 * MIN); fs.utimesSync(before, old, old); }
      const when = new Date(T - (moved != null ? moved : 0));
      fs.utimesSync(path.dirname(before), when, when);
      plant('r0');
      let at = T;
      if (other) fs.writeFileSync(file, '{"v": 2}\n', {mode: 0o600});
      reads = 0;
      failing = fails;
      failure = code;
      pass = () => { at += takes; };
      asking = () => { at += asks; };
      const clock = {now: () => at, pause: async(ms) => { at += ms; if (comes != null && at >= T + comes && at - ms < T + comes) refused(T + comes); }};
      const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home, TZ: 'UTC'}}), {restartWaitMs: 5000, clock});
      assert.strictEqual(await restart({}, r), 0, r.err);
      const lines = r.out.trim().split('\n');
      const i = lines.indexOf(RESTARTED);
      assert.ok(i >= 0, r.out);
      assert.strictEqual(reads, read != null ? read : (ago != null ? 1 : 0) + (comes != null && at >= T + comes ? 1 : 0), JSON.stringify({ago, moved, comes, fails, code, takes, other}));
      return {after: lines.slice(i + 1), waited: at - T};
    };
    const is = async(how, after, waited) => {
      const x = await run(how);
      assert.deepStrictEqual(x.after, after, JSON.stringify(how));
      assert.ok(typeof waited === 'function' ? waited(x.waited) : x.waited === waited, `${JSON.stringify(how)} waited ${x.waited}`);
    };
    // 1. refused less than 60 s before: at once
    await is({ago: 59999}, [line(T - 59999)], 0);
    await is({ago: 1000, moved: MIN}, [line(T - 1000)], 0);
    // (before the command, however long its request takes)
    await is({ago: 30000, asks: 40000}, [line(T - 30000)], 40000);
    // 2. longer ago: a live session would have tried since, so it is not named; a new one within the wait is
    await is({ago: 60000}, [], 0);
    await is({ago: 60000, moved: MIN}, [], 5000);
    await is({ago: 60000, moved: MIN, comes: 1400}, [line(T + 1400)], (w) => w >= 1400 && w < 2000);
    // 3. none on file, the shim moved minutes ago: up to 5 s, ended by the first
    await is({moved: 1000, comes: 1400}, [line(T + 1400)], (w) => w >= 1400 && w < 2000);
    await is({moved: 10 * MIN, comes: 4900}, [line(T + 4900)], (w) => w >= 4900 && w <= 5000);
    await is({moved: 1000}, [], 5000);
    await is({moved: 1000, comes: 5400}, [], 5000);
    // (set aside: the sessions open then still hold it)
    await is({moved: 1000, to: null, comes: 1400}, [line(T + 1400)], (w) => w < 2000);
    // (a read that failed is made again, the file unchanged, a second apart and within the wait; one that worked is not,
    // whatever it found: an old refusal above, nothing of the runtime's here)
    await is({ago: 1000, moved: MIN, fails: 1, read: 2}, [line(T - 1000)], 1000);
    await is({ago: 1000, moved: MIN, fails: 99, read: 6}, [], 5000);
    await is({moved: MIN, other: true, read: 1}, [], 5000);
    // (nor is one made again that would end after the wait, which starts once the first is done)
    await is({ago: 1000, moved: MIN, fails: 99, takes: 3000, read: 2}, [], 8000);
    // (the file written anew after a failed read is read at once; and one read past its bound on Windows is never read
    // again, only what is written after it)
    await is({ago: 1000, moved: MIN, fails: 1, comes: 400}, [line(T + 400)], 400);
    await is({ago: 1000, moved: MIN, fails: 1, code: 'ETIMEDOUT', comes: 1400}, [line(T + 1400)], 1400);
    // 4. anything else: no wait. The same shim, longer ago, a time more than 60 s ahead, no shim before, no release before
    await is({moved: 1000, to: SHIM('0.5.0')}, [], 0);
    await is({moved: 10 * MIN + 1000}, [], 0);
    await is({moved: -MIN - 1000}, [], 0);
    await is({moved: 1000, from: null}, [], 0);
    await is({}, [], 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// Matt (12-01): with no shared runtime running, `ch-local restart` starts one, a gave-up record (failed.json) cleared
// first; the sessions on their own runtimes move to it when they reconnect (business's words)
test('restart with no shared runtime starts one, a gave-up record cleared first; said, and how sessions move to it', async() => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const move = 'sessions running their own runtime now move to it when they reconnect (in Claude Code, /mcp) or restart';
  for (const gaveUp of [false, true]) {
    const w = setup();
    installed(w.home);
    const daemons = [];
    try {
      const runDir = path.join(w.home, 'run', 'daemon');
      if (gaveUp) {
        fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
        fs.writeFileSync(path.join(runDir, 'failed.json'), `${JSON.stringify({v: 1, at: Date.parse('2026-12-01T10:00:00Z'), exit: 1, signal: null, reason: 'never-listened'})}\n`, {mode: 0o600});
      }
      const s = scripted(w.home);
      const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: w.home, TZ: 'UTC'}}), {restartWaitMs: 20000,
        spawnDaemon: (args) => { assert.deepStrictEqual(args.slice(0, 3), ['daemon', '--home', w.home]); daemons.push(daemon({home: w.home}, w.io, {run: s.run})); return w.io.pid; }});
      const now = Date.now;
      if (gaveUp) Date.now = () => Date.parse('2026-12-01T10:01:00Z');
      let code;
      try { code = await restart({}, r); } finally { Date.now = now; }
      assert.strictEqual(code, 0, r.out + r.err);
      assert.strictEqual(daemons.length, 1, 'one daemon started');
      assert.ok(!fs.existsSync(path.join(runDir, 'failed.json')), 'the record cleared');
      assert.match(r.out, gaveUp
        ? new RegExp(`^the shared runtime had given up \\(it never listened, 2026-12-01T10:00:00\\+00:00\\); that record is cleared, and the shared runtime started; ${move.replace(/[()/]/g, '\\$&')}$`, 'm')
        : new RegExp(`^the shared runtime started; ${move.replace(/[()/]/g, '\\$&')}$`, 'm'));
      assert.doesNotMatch(r.out, /still trying to connect/);
      w.io.signal('SIGTERM');
      await Promise.all(daemons);
    } finally {
      fs.rmSync(w.home, {recursive: true, force: true});
    }
  }
});

// (a shared runtime stops when its last session ends, an older client session it refused still trying)
test('restart with no shared runtime, an older client session refused lately: said after "started", as the last line', async() => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const w = setup();
  installed(w.home);
  const daemons = [];
  try {
    const runDir = path.join(w.home, 'run', 'daemon');
    fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
    // (30 s before the command, and the start takes 40 s on restart's clock)
    let passed = 0;
    const clock = {now: () => Date.now() + passed, pause: async() => { throw new Error('nothing is waited for'); }};
    const at = new Date(Date.now() - 30000).toISOString();
    fs.writeFileSync(path.join(runDir, 'protocol-refusals.json'), JSON.stringify({v: 1, count: 2, first: at, last: at}) + '\n', {mode: 0o600});
    const s = scripted(w.home);
    const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: w.home, TZ: 'UTC'}}), {restartWaitMs: 20000, clock,
      spawnDaemon: () => { passed = 40000; daemons.push(daemon({home: w.home}, w.io, {run: s.run})); return w.io.pid; }});
    assert.strictEqual(await restart({}, r), 0, r.out + r.err);
    const lines = r.out.trim().split('\n');
    assert.match(lines[lines.length - 2], /^the shared runtime started; /);
    assert.match(lines[lines.length - 1], /^a client session started before the last upgrade is still trying to connect \(last at /);
    w.io.signal('SIGTERM');
    await Promise.all(daemons);
  } finally {
    fs.rmSync(w.home, {recursive: true, force: true});
  }
});

// (the medium on the start-timeout fix) "started" only when the socket proves the secret: a daemon.json whose pid is
// alive but whose socket doesn't answer yet is still starting, waited for, never said as started
test('restart with no shared runtime: a daemon.json whose socket does not answer is not said as started', async() => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const w = setup();
  installed(w.home);
  try {
    const runDir = path.join(w.home, 'run', 'daemon');
    // (its pid alive: fakeIo's own alive says no pid is)
    const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: w.home}}), {restartWaitMs: 900, alive: (pid) => pid === process.pid,
      spawnDaemon: () => {
        fs.mkdirSync(runDir, {recursive: true, mode: 0o700});
        fs.writeFileSync(path.join(runDir, 'daemon.json'), `${JSON.stringify({pid: process.pid, socket: path.join(runDir, 'nothing-listens.sock')})}\n`, {mode: 0o600});
        return true;
      }});
    assert.strictEqual(await restart({}, r), 1, r.out + r.err);
    assert.doesNotMatch(r.out, /started/);
    assert.match(r.err, /the shared runtime did not start within 1 s/);
  } finally {
    fs.rmSync(w.home, {recursive: true, force: true});
  }
});

test('A5: ch-local restart with a shared runtime that does not restart in time says so', async(t) => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const w = setup();
  try {
    const s = scripted(w.home);
    const done = daemon({home: w.home}, w.io, {run: s.run});
    await s.nth(0);
    await adopted(w.home);
    // (a restart asked for that never happens: never said as one)
    t.mock.method(require('../lib/daemon-requests'), 'requestRestart', async(h, o) => { o.underLock(); return true; });
    const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: w.home}}), {restartWaitMs: 400});
    // (asked and written, not yet seen: said as standing, never "run it again" -- R1)
    assert.strictEqual(await restart({}, r), 0);
    assert.match(r.out, /^restart requested; it hasn't happened yet after 0\.4 s\. The request stands, and the next restart serves it: there's no need to run `.*restart` again\.$/m);
    assert.doesNotMatch(r.out + r.err, /again in a minute|go on as before/);
    assert.doesNotMatch(r.out, /restarted/);
    t.mock.restoreAll();
    w.io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(w.home, {recursive: true, force: true});
  }
});

test('A5: ch-local restart said only as seen: asked of an earlier ch-local\'s daemon; failed, stopped, still restarting and not-restarted each as such; a pid-only daemon asked; never restarted without the proving socket', async(t) => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const d = require('../lib/daemon');
  const rq = require('../lib/daemon-requests');
  const {home} = setup();
  installed(home);
  try {
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, 'daemon.json');
    const plant = (extra = {}) => fs.writeFileSync(file, JSON.stringify({pid: process.pid, socket: path.join(dir, 'sessions.sock'), started: 's', runtimeStarted: 'r0', ...extra}), {mode: 0o600});
    const run = async(wait = 600) => { const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: wait}); return {code: await restart({}, r), r}; };
    let serving = {serving: true, pid: process.pid, by: 'socket'};
    t.mock.method(d, 'daemonServing', async() => serving);
    let then = () => {};
    t.mock.method(rq, 'requestRestart', async(h, o) => { o.underLock(); then(); return true; });
    // (an earlier ch-local's daemon: no runtimeStarted -- asked, never "restarted")
    plant({runtimeStarted: undefined});
    let x = await run();
    assert.strictEqual(x.code, 0);
    assert.match(x.r.out, /the restart is asked for; whether the shared runtime has restarted can't be seen here/);
    assert.doesNotMatch(x.r.out, /restarted;/);
    // (a pid-only daemon, draining: asked too, and a restart seen with the proving socket)
    plant();
    serving = {serving: true, pid: process.pid, by: 'pid'};
    then = () => setTimeout(() => { plant({runtimeStarted: 'r1'}); serving = {serving: true, pid: process.pid, by: 'socket'}; }, 100);
    x = await run(3000);
    assert.strictEqual(x.code, 0, x.r.err);
    assert.match(x.r.out, /^the shared runtime restarted; its sessions are asked to resume$/m);
    // (a changed stamp without the proving socket is no restart)
    plant();
    serving = {serving: true, pid: process.pid, by: 'socket'};
    then = () => { plant({runtimeStarted: 'r2'}); serving = {serving: true, pid: process.pid, by: 'pid'}; };
    x = await run(500);
    assert.strictEqual(x.code, 0);
    assert.match(x.r.out, /restart requested; it hasn't happened yet after 0\.5 s/);
    assert.doesNotMatch(x.r.out, /restarted;/);
    // (still restarting at the bound: daemon.json names no socket -- never "as before")
    plant();
    serving = {serving: true, pid: process.pid, by: 'socket'};
    then = () => plant({socket: null});
    x = await run(500);
    assert.strictEqual(x.code, 1);
    assert.match(x.r.err, /is still restarting after 0\.5 s \(.*daemon\.json names no socket yet\); it serves again once its runtime listens$/m);
    assert.doesNotMatch(x.r.err, /`[^`]*status`/, 'status reads neither file: not named -- R2');
    // (failed: daemon.json gone, failed.json there -- exit 1, never "stopped")
    plant();
    then = () => { fs.rmSync(file); fs.writeFileSync(path.join(dir, 'failed.json'), JSON.stringify({v: 1, at: Date.now(), exit: 1, signal: null, reason: 'restarts-exhausted'}), {mode: 0o600}); };
    x = await run(500);
    assert.strictEqual(x.code, 1);
    assert.match(x.r.err, /could not start again \(it failed 5 times in 10 minutes\), so the sessions run their own runtimes for now; .*failed\.json records it$/m);
    // (a reason the daemon never writes: ignored, as the shim ignores it --
    // read by its rule, lib/failed-json.js -- and never printed: N5, and
    // the medium on the closing pass, 1)
    plant();
    then = () => { fs.rmSync(file); fs.writeFileSync(path.join(dir, 'failed.json'), JSON.stringify({v: 1, at: Date.now(), exit: 1, signal: null, reason: '\u001b[31mplanted'}), {mode: 0o600}); };
    x = await run(500);
    assert.doesNotMatch(x.r.out + x.r.err, /planted|could not start again/);
    assert.match(x.r.out, /stopped and has not started again/);
    fs.rmSync(path.join(dir, 'failed.json'));
    // (stopped: gone, no failed.json, no successor within the bound)
    plant();
    then = () => fs.rmSync(file);
    x = await run(500);
    assert.strictEqual(x.code, 0);
    assert.match(x.r.out, /the shared runtime stopped; waiting up to 85 s for its successor/);
    assert.match(x.r.out, /the shared runtime stopped and has not started again; the next session starts it, with what is stored/);
    // (an idle stop waits only a daemon's start for a successor, not the
    // whole bound -- N1; and a successor seen after "gone" is a restart -- L5)
    plant();
    then = () => { fs.rmSync(file); setTimeout(() => plant({runtimeStarted: 'r3'}), 150); };
    let t0 = Date.now();
    x = await (async() => { const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 5000, successorWaitMs: 1000}); return {code: await restart({}, r), r}; })();
    assert.strictEqual(x.code, 0, x.r.err);
    assert.match(x.r.out, /^the shared runtime restarted; its sessions are asked to resume$/m);
    plant();
    then = () => fs.rmSync(file);
    t0 = Date.now();
    x = await (async() => { const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 60000, successorWaitMs: 300}); return {code: await restart({}, r), r}; })();
    assert.match(x.r.out, /stopped and has not started again/);
    assert.ok(Date.now() - t0 < 30000, 'answered within the successor wait, not the bound');
    // (a daemon.json that can't be read just after the request: asked, and
    // said as what it is -- N2)
    plant();
    t.mock.method(d, 'readDaemonJson', () => null);
    then = () => {};
    x = await run();
    assert.strictEqual(x.code, 0);
    assert.match(x.r.out, /can't be seen here \(.*daemon\.json couldn't be read just now\)/);
    assert.doesNotMatch(x.r.out, /earlier ch-local/);
    d.readDaemonJson.mock.restore();
    // (a daemon.json that can't be read: nothing asked)
    serving = {serving: true, pid: null, by: 'unreadable'};
    let asked = 0;
    then = () => { asked += 1; };
    x = await run();
    assert.strictEqual(x.code, 1);
    assert.match(x.r.err, /whether the shared runtime runs can't be told .*; nothing changed/);
    assert.strictEqual(asked, 0);
    // (a settings file a start refuses: nothing asked -- M1)
    serving = {serving: true, pid: process.pid, by: 'socket'};
    plant();
    fs.writeFileSync(path.join(home, 'settings.json'), '{not json');
    x = await run();
    assert.strictEqual(x.code, 1);
    assert.match(x.r.err, /a restart would not start; fix it first/);
    assert.strictEqual(asked, 0);
  } finally {
    t.mock.restoreAll();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the reviewer's high on #147, R3: a restart asked during another's drain
// is served by the start that follows (it reads what is stored after the
// request), never repeated after "restarted" was said
test('A5: a restart asked during another restart\'s drain is served by that restart, never a second one', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    let release = null;
    s.drainHold = new Promise((r) => { release = r; });
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const until = Date.now() + ADOPT_MS;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'draining');
    await requestRestart(home);
    s.drainHold = null;
    release();
    await s.nth(1);
    // (a request after it, read once the second restart's has been handled)
    await requestUpgrade(home);
    const file = path.join(runDirOf(home), 'requests');
    const until2 = Date.now() + ADOPT_MS;
    while (fs.existsSync(file) && fs.statSync(file).size > 0 && Date.now() < until2) await tick();
    assert.strictEqual(fs.statSync(file).size, 0, 'every request read');
    await tick(300);
    assert.strictEqual(s.calls.length, 2, 'one restart, never a second');
    assert.strictEqual((io.err.match(/a restart was asked for/g) || []).length, 1);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// N4: a version that can't be read is never a change
test('A5: an upgrade request while the runtime\'s version can\'t be read restarts nothing', async() => {
  const {home, io, runtimePkg} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    fs.writeFileSync(runtimePkg, '{half');
    await requestUpgrade(home);
    await tick(300);
    assert.strictEqual(s.calls.length, 1);
    assert.deepStrictEqual(one.requests.filter((m) => m.type === 'drain'), []);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// L1 (L5's test): a restart op with ch-local changed hands over to the new
// one, never restarts the runtime under the old ch-local
test('A5: a restart request with ch-local changed hands over to the new ch-local', async() => {
  const {home, io, self, set} = setup();
  try {
    const s = scripted(home);
    let spawned = null;
    io.spawnDaemon = (args) => {
      spawned = args;
      setTimeout(() => fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600}), 100);
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    set(self, '2.0.0');
    await requestRestart(home);
    assert.strictEqual(await done, 0, io.err);
    assert.deepStrictEqual(spawned, ['daemon', '--home', home, '--handoff']);
    assert.strictEqual(s.calls.length, 1, 'no runtime restarted under the old ch-local');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// L5: the lock wait is bounded -- another start holding start.lock past the
// bound refuses, nothing written
test('A5: ch-local restart while another start holds start.lock past its bound: refused, nothing asked', async() => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const {withLockFile} = require('../lib/lock');
  const {home, io} = setup();
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    const dir = runDirOf(home);
    let free = null;
    const held = new Promise((r) => { free = r; });
    let inside = false;
    const holding = withLockFile(path.join(dir, 'start.lock'), dir, io, async() => { inside = true; await held; });
    while (!inside) await tick();
    const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 500});
    assert.strictEqual(await restart({}, r), 1);
    assert.match(r.err, /the restart could not be asked for \(.*another start held it past 0\.5 s\); nothing changed/);
    free();
    await holding;
    assert.strictEqual(s.calls.length, 1);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the medium on #147's last round, 4: a version unreadable at the daemon's
// start and readable now is a change, so an upgrade is taken up
test('A5: a runtime version unreadable at the daemon\'s start and readable at the upgrade restarts onto it', async() => {
  const {home, io, runtimePkg, set} = setup();
  try {
    fs.writeFileSync(runtimePkg, '{half');
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    fs.writeFileSync(runtimePkg, JSON.stringify({name: 'countinghouse', version: '8.1.0'}));
    await requestUpgrade(home);
    await s.nth(1);
    assert.match(io.err, /countinghouse unknown -> 8\.1\.0/);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the medium on #147's last round, 5 and 7: a daemon killed with its
// daemon.json left, and one gone before the request, are never a promise
test('A5: ch-local restart with the daemon gone at the bound, or before the request, promises nothing', async(t) => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const d = require('../lib/daemon');
  const rq = require('../lib/daemon-requests');
  const {home} = setup();
  installed(home);
  try {
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, 'daemon.json');
    fs.writeFileSync(file, JSON.stringify({pid: process.pid, socket: path.join(dir, 'sessions.sock'), started: 's', runtimeStarted: 'r0'}), {mode: 0o600});
    let serving = {serving: true, pid: process.pid, by: 'socket'};
    t.mock.method(d, 'daemonServing', async() => serving);
    let then = () => {};
    t.mock.method(rq, 'requestRestart', async(h, o) => { then(); o.underLock(); return true; });
    // (killed: daemon.json left, nothing serves at the bound. Set as the
    // request is written, never by a timer: on Windows each private read is
    // a synchronous PowerShell run, the bound can pass before the loop
    // first yields, and a timer would not have run by the last check)
    then = () => { serving = {serving: false, pid: null, by: 'pid'}; };
    let r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 400});
    assert.strictEqual(await restart({}, r), 1, r.out + r.err);
    assert.match(r.err, /the shared runtime's daemon has gone without restarting it; the next session starts it/);
    assert.doesNotMatch(r.out, /it hasn't happened yet/);
    // (gone between the check and the request)
    serving = {serving: true, pid: process.pid, by: 'socket'};
    then = () => fs.rmSync(file);
    r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 400});
    assert.strictEqual(await restart({}, r), 0, r.out + r.err);
    assert.match(r.out, /^the shared runtime stopped before the restart was asked for; the next session starts it, with what is stored$/m);
  } finally {
    t.mock.restoreAll();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (no session can start a shared runtime in a home with nothing installed: never said that one does, or that sessions run
// their own. One it asked to restart has stopped; one gone before that left nothing to restart)
test('ch-local restart, the last pack removed while it runs and the shared runtime gone: said so, and no more is promised; with a module of the user\'s own there, as any', async(t) => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const d = require('../lib/daemon');
  const rq = require('../lib/daemon-requests');
  const {home} = setup();
  try {
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, 'daemon.json');
    const SERVES = {serving: true, pid: process.pid, by: 'socket'};
    const NONE = {serving: false, pid: null, by: 'pid'};
    const removed = () => require('./store-helpers').editHome(home, (record) => ({...record, packs: {}}));
    const gaveUp = () => fs.writeFileSync(path.join(dir, 'failed.json'), JSON.stringify({v: 1, at: Date.now(), exit: 1, signal: null, reason: 'restarts-exhausted'}), {mode: 0o600});
    let serving; let before; let after;
    t.mock.method(d, 'daemonServing', async() => { const now = serving; if (now.gone) serving = NONE; return now; });
    t.mock.method(rq, 'requestRestart', async(h, o) => { before(); o.underLock(); after(); return true; });
    const none = () => {};
    const NOTHING = /^ch-local restart: nothing to restart: no pack is installed; run `/;
    const STOPPED = /^ch-local restart: the shared runtime stopped and won't start again until a pack is installed; run `/;
    const {writeOwnRecord} = require('../lib/own-record');
    const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
    const own = () => writeOwnRecord(where, {v: 1, modules: {'my-tool': {tree: 'a'.repeat(64), version: '1.0.0', friendlyName: 'my-tool', addedAt: '2026-01-01T00:00:00.000Z', from: home, calls: []}}});
    for (const [what, c] of Object.entries({
      'killed, at the bound': {after: () => { removed(); serving = NONE; }},
      'stopped before the request': {none: NOTHING, before: () => { removed(); fs.rmSync(file); }},
      'stopped after the request, none since': {after: () => { removed(); fs.rmSync(file); }},
      'stopped after the request, and gave up': {after: () => { removed(); fs.rmSync(file); gaveUp(); }},
      'gone at the first look, and gave up': {none: NOTHING, serving: {serving: true, pid: null, by: 'unreadable', gone: true}, first: () => { removed(); fs.rmSync(file); gaveUp(); }}
    })) {
      // (with the pack there, or an own module, the same end promises what it did)
      for (const left of ['the pack', 'an own module', 'nothing']) {
        const pack = left === 'the pack';
        fs.rmSync(where.ownRecord, {force: true});
        if (left === 'an own module') own();
        fs.rmSync(path.join(dir, 'failed.json'), {force: true});
        installed(home);
        fs.writeFileSync(file, JSON.stringify({pid: process.pid, socket: path.join(dir, 'sessions.sock'), started: 's', runtimeStarted: 'r0'}), {mode: 0o600});
        serving = c.serving || SERVES; before = c.before || none; after = c.after || none;
        if (c.first) c.first();
        if (pack) { const [b, a] = [before, after]; before = () => { b(); installed(home); }; after = () => { a(); installed(home); }; installed(home); }
        const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 400, successorWaitMs: 300});
        const code = await restart({}, r);
        const said = r.out + r.err;
        if (left !== 'nothing') {
          assert.match(said, /the next session starts it|the sessions run their own runtimes for now/, `${what}, ${left}`);
          assert.doesNotMatch(said, /no pack is installed|until a pack is installed/, `${what}, ${left}`);
        } else {
          assert.strictEqual(code, 1, `${what}: ${said}`);
          assert.match(r.err, c.none || STOPPED, what);
          assert.doesNotMatch(said, /the next session starts it|run their own runtimes/, what);
        }
      }
    }
  } finally {
    t.mock.restoreAll();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// C-daemon-log: the daemon's own lines go to <run>/runtime.log as well as
// where they went; a hand-over's daemon and a later start append to the same
// file (rotation is by size only). On Windows the log alone gets a fake ACL:
// the daemon's home and run directories are judged by the real one
const logAcl = () => (process.platform === 'win32' ? {acl: {createPrivate: (f, d) => fs.writeFileSync(f, d), fileAcl: () => ({}), privateProblem: () => null}} : {});
test('C-daemon-log: the daemon\'s own lines land in runtime.log; a handed-over daemon and a later start go on in it', async() => {
  const {home, io} = setup();
  try {
    io.runtimeLog = true;
    io.runtimeLogOptions = logAcl();
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await one.exit(1);   // a crash: the daemon says so
    await s.nth(1);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
    const file = path.join(runDirOf(home), 'runtime.log');
    const first = fs.readFileSync(file, 'utf8');
    assert.match(first, /^\d{4}-[^ ]+ ch-local daemon: the shared runtime ended \(exit 1\)/m, 'its own lines, stamped');
    assert.ok(io.err.includes('ch-local daemon: '), 'and still where they went');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    // a hand-over's daemon: the same file
    const s2 = scripted(home);
    const two = daemon({home, handoff: encodeHandoff([])}, io, {run: s2.run});
    await s2.nth(0);
    io.signal('SIGTERM');
    assert.strictEqual(await two, 0);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(first), 'appended to, not started anew');
    assert.strictEqual(fs.existsSync(`${file}.1`), false);
    // a later start: the same file still (by size only)
    const s3 = scripted(home);
    const three = daemon({home}, io, {run: s3.run});
    await s3.nth(0);
    io.signal('SIGTERM');
    assert.strictEqual(await three, 0);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(first), 'appended to');
    assert.strictEqual(fs.existsSync(`${file}.1`), false, 'nothing rotated at a start');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('C-daemon-log: a second daemon that finds one serving leaves its log as it is; the daemon\'s run is handed the log', async() => {
  const {home, io} = setup();
  try {
    io.runtimeLog = true;
    io.runtimeLogOptions = logAcl();
    const s = scripted(home);
    let handed = null;
    const done = daemon({home}, io, {run: (opts, runIo) => { handed = runIo.runtimeOutput; return s.run(opts, runIo); }});
    const one = await s.nth(0);
    await adopted(home);
    assert.ok(handed != null && typeof handed.forward === 'function' && handed.file === path.join(runDirOf(home), 'runtime.log'), 'the run gets the log');
    await one.exit(1);   // a line in the serving daemon's log
    await s.nth(1);
    const file = path.join(runDirOf(home), 'runtime.log');
    const before = fs.readFileSync(file, 'utf8');
    // a second daemon on the same home: another one serves, it goes
    const io2 = daemonIo(home);
    io2.runtimeLog = true;
    io2.runtimeLogOptions = logAcl();
    assert.strictEqual(await daemon({home}, io2, {run: scripted(home).run}), 0);
    assert.match(io2.err, /another daemon \(pid \d+\) is running/);
    assert.strictEqual(fs.existsSync(`${file}.1`), false, 'not rotated by the second daemon');
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(before), 'the serving daemon\'s log as it was');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('C-daemon-log: an error that ends the daemon reaches its log before it goes', async() => {
  const {home, io} = setup();
  try {
    io.runtimeLog = true;
    io.runtimeLogOptions = logAcl();
    const boom = Object.assign(new Error('a failure no one said'), {code: 'EBOOM'});
    // (a read the daemon makes once its log is open throws)
    Object.defineProperty(io, 'daemonPollMs', {get() { throw boom; }, configurable: true});
    await assert.rejects(daemon({home}, io, {run: scripted(home).run}), /a failure no one said/);
    assert.match(fs.readFileSync(path.join(runDirOf(home), 'runtime.log'), 'utf8'), /ch-local daemon: ended by an error: Error: a failure no one said/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The closing pass on the lifecycle, M2: a private read of the requests file
// refused once (on Windows, a PowerShell timeout just after an install) is
// tried again, never skipped until the file's size changes -- a request
// written once is never silently ignored
test('M2: a refused read of the requests file is tried again, and its request is acted on', async(t) => {
  const {home, io} = setup();
  try {
    io.daemonRefusedRetryMs = 150;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    const pf = require('../lib/private-file');
    const real = pf.readPrivateIn;
    let refusals = 0;
    t.mock.method(pf, 'readPrivateIn', (dir, name, ...rest) => {
      if (name === 'requests' && refusals === 0) { refusals += 1; throw Object.assign(new Error('refused once'), {code: 'EPERM'}); }
      return real(dir, name, ...rest);
    });
    await requestRestart(home);
    await s.nth(1);
    assert.strictEqual(refusals, 1, 'the first read was refused');
    assert.match(io.err, /a restart was asked for/);
    assert.strictEqual((io.err.match(/the requests file could not be read \(EPERM\); trying again/g) || []).length, 1, 'said once, by its code');
    t.mock.restoreAll();
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The closing pass on the lifecycle, L2: a daemon that finds another
// daemon's daemon.json as it clears its socket stops there -- never "restarting
// in N s" holding start.lock through the backoff, and never a runtime
// started after it decided to stop
const plantOther = (home) => fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '9.9.9', started: 'other'}), {mode: 0o600});
test('L2: a runtime that ends while daemon.json is another daemon\'s: this daemon stops at once, never sleeping its backoff', async() => {
  const {home, io} = setup();
  try {
    io.daemonBackoffMs = [5000, 5000, 5000, 5000];
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    plantOther(home);
    const t0 = Date.now();
    await one.exit(1);
    assert.strictEqual(await done, 0, io.err);
    assert.ok(Date.now() - t0 < 4000, 'ended without sleeping the 5 s backoff');
    assert.match(io.err, /daemon\.json is another daemon's now: not rewritten; this daemon stops/);
    assert.doesNotMatch(io.err, /restarting in 5 s/);
    assert.strictEqual(s.calls.length, 1, 'nothing restarted');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('L2: a restart that finds daemon.json another daemon\'s after its drain starts no runtime', async() => {
  const {home, io} = setup();
  try {
    const s = scripted(home);
    let release = null;
    s.drainHold = new Promise((r) => { release = r; });
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const until = Date.now() + ADOPT_MS;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    plantOther(home);
    s.drainHold = null;
    release();
    assert.strictEqual(await done, 0, io.err);
    assert.match(io.err, /this daemon stops/);
    assert.strictEqual(s.calls.length, 1, 'no runtime started after it decided to stop');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The closing pass on the lifecycle, L6: a stop asked while the first start
// waits on start.lock is a stop -- never a runtime started and served with
// the poller and the idle stop off for good
test('L6: a stop signal while the daemon waits on start.lock for its first start starts no runtime', async() => {
  const {withLockFile} = require('../lib/lock');
  const {home, io} = setup();
  try {
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    let free = null;
    const held = new Promise((r) => { free = r; });
    let inside = false;
    const holding = withLockFile(path.join(dir, 'start.lock'), dir, io, async() => { inside = true; await held; });
    while (!inside) await tick();
    // (the signal sent once the daemon has trapped signals, never after a
    // fixed sleep: before or inside the lock wait, the same stop -- the
    // medium on the closing pass, 9)
    let trapped = false;
    const trap = io.trapSignals;
    io.trapSignals = (...a) => { trapped = true; return trap(...a); };
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    while (!trapped) await tick();
    io.signal('SIGTERM');
    free();
    await holding;
    // (bounded: a daemon that served on after the stop is ended here, so the
    // failure is said, never a hung run)
    const ended = await Promise.race([done.then(() => true), tick(3000).then(() => false)]);
    if (!ended) { for (const c of s.calls) await c.exit(0); await done; }
    assert.ok(ended, 'the daemon ended at the stop, serving nothing');
    assert.strictEqual(s.calls.length, 0, 'no runtime started after the stop');
    assert.strictEqual(fs.existsSync(daemonJson(home)), false, 'no daemon.json written');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The closing pass on the lifecycle, L3: restart's wait reads daemon.json
// privately only when its stat changed (on Windows each private read is two
// blocking PowerShell runs, while shims wait inside their attach)
test('L3: ch-local restart re-reads daemon.json only when it changed', async(t) => {
  const {fakeIo} = require('./fake-io');
  const {restart} = require('../lib/restart-command');
  const d = require('../lib/daemon');
  const rq = require('../lib/daemon-requests');
  const {home} = setup();
  try {
    const dir = runDirOf(home);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({pid: process.pid, socket: path.join(dir, 'sessions.sock'), started: 's', runtimeStarted: 'r0'}), {mode: 0o600});
    t.mock.method(d, 'daemonServing', async() => ({serving: true, pid: process.pid, by: 'socket'}));
    t.mock.method(rq, 'requestRestart', async(h, o) => { o.underLock(); return true; });
    const real = d.readDaemonJson;
    let reads = 0;
    t.mock.method(d, 'readDaemonJson', (...a) => { reads += 1; return real(...a); });
    const r = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {restartWaitMs: 1500});
    assert.strictEqual(await restart({}, r), 0, r.err);
    assert.match(r.out, /hasn't happened yet/);
    assert.ok(reads <= 3, `${reads} private reads of an unchanged daemon.json over 1.5 s`);
  } finally {
    t.mock.restoreAll();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the medium on the closing pass, 2: with the socket already null (a
// restart that never listened), clearSocket writes nothing, so the identity
// check runs on its own: another daemon's daemon.json still stops this one
test('L2: with the socket already null, a later end still finds daemon.json another daemon\'s and stops, never sleeping the backoff', async() => {
  const {home, io} = setup();
  try {
    io.daemonBackoffMs = [0, 5000, 5000, 5000];
    io.daemonReadyMs = 300;
    const s = scripted(home);
    s.delay = (n) => (n === 2 ? 60000 : 0);   // runtime 2 never listens
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await one.exit(1);
    await s.nth(1);
    plantOther(home);
    const t0 = Date.now();
    const ended = await Promise.race([done.then(() => true), tick(4000).then(() => false)]);
    if (!ended) { io.signal('SIGTERM'); for (const c of s.calls) await c.exit(0); await done; }
    assert.ok(ended && Date.now() - t0 < 4000, `ended without sleeping the 5 s backoff: ${io.err}`);
    assert.doesNotMatch(io.err, /restarting in 5 s/);
    assert.match(io.err, /another daemon's now/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the medium on the closing pass, 3: a refusal that lasts is said once and
// tried less often each time, never every retry for the daemon's life
test('M2: a refusal that lasts is said once and retried less often each time', async(t) => {
  const {home, io} = setup();
  try {
    io.daemonRefusedRetryMs = 100;
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    const pf = require('../lib/private-file');
    const real = pf.readPrivateIn;
    let reads = 0;
    t.mock.method(pf, 'readPrivateIn', (dir, name, ...rest) => {
      if (name === 'requests') { reads += 1; throw Object.assign(new Error('refused'), {code: 'EACCES'}); }
      return real(dir, name, ...rest);
    });
    await requestRestart(home);
    await tick(2000);
    // (100, 200, 400, 800 ms between tries: about 5 reads in 2 s, never
    // the 20 a fixed 100 ms retry would make)
    assert.ok(reads >= 2 && reads <= 7, `${reads} reads in 2 s`);
    assert.strictEqual((io.err.match(/the requests file could not be read \(EACCES\); trying again/g) || []).length, 1);
    assert.strictEqual(s.calls.length, 1, 'nothing acted on while it cannot be read');
    t.mock.restoreAll();
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The cold start (the dry run, 11-22): COLD_READY_MS for a runtime to listen ONLY when
// there is provably nothing to restore: no handoff at all, an empty table, and
// no daemon.json left behind (a crashed daemon's, readable or not; an idle stop
// removes its own). Everything else keeps READY_MS, so a restored session's
// worst case stays what it was: READY_MS for the runtime to listen, the shim's
// longest retry gap, one handshake, inside the runtime's 60 s window.
test('cold start: the longer wait only with provably nothing to restore; the bounds that follow; a restored session inside its 60 s', () => {
  const d = require('../lib/daemon');
  const {restartBoundMs, successorWaitMs} = require('../lib/restart-command');
  const {uninstallLockBoundMs} = require('../lib/uninstall');
  assert.deepStrictEqual([d.READY_MS, d.COLD_READY_MS], [20000, 25000]);
  const bound = (o) => d.firstReadyMs({handoff: null, handedOver: false, rows: 0, leftover: false, ready: 20000, cold: 25000, ...o});
  assert.strictEqual(bound({}), 25000, 'nothing to restore');
  assert.strictEqual(bound({elapsed: 3000}), 22000, 'counted from the daemon\'s process start');
  assert.strictEqual(bound({elapsed: -3600000}), 25000, 'never past the cold bound, whatever the elapsed');
  assert.strictEqual(bound({handedOver: true}), 20000, '--handoff whose pipe could not be read');
  assert.strictEqual(bound({elapsed: 15000}), 20000, 'never shorter than READY_MS');
  assert.strictEqual(bound({handoff: Buffer.alloc(0)}), 20000, 'a handoff, even an empty or unreadable one');
  assert.strictEqual(bound({handoff: Buffer.from('not a frame')}), 20000);
  assert.strictEqual(bound({rows: 1}), 20000, 'a table with a row');
  assert.strictEqual(bound({rows: null}), 20000, 'a table that can\'t be judged');
  assert.strictEqual(bound({leftover: true}), 20000, 'a daemon.json left behind');
  assert.strictEqual(bound({leftover: null}), 20000, 'whether one was left can\'t be told');
  // (a start that makes progress is waited for up to HARD_READY_MS, a restart's own runtime and a hand-over's too: each
  // bound that waits on a start counts the longest)
  assert.strictEqual(d.HARD_READY_MS, 60000);
  assert.strictEqual(restartBoundMs(), 135000);
  // (after a stop, a shim may start a fresh daemon: its start ends within
  // HARD_READY_MS, a silent one within COLD_READY_MS, inside the 10 s for a boot)
  assert.strictEqual(successorWaitMs(), 85000);
  assert.ok(d.COLD_READY_MS <= d.HARD_READY_MS);
  // (the longest hold of start.lock is still a restart's: backoff, the longest ready wait, stop)
  assert.strictEqual(uninstallLockBoundMs(), 125000);
  assert.ok(Math.max(...d.BACKOFF_MS) + d.READY_MS + d.STOP_MS >= d.COLD_READY_MS + d.STOP_MS, 'a first start\'s hold is inside it');
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'shim', 'src', f), 'utf8');
  const retries = /const RETRIES: \[u64; \d+\] = \[([\d, ]+)\];/.exec(src('relay.rs'))[1].split(',').map(Number);
  const handshake = Number(/const HANDSHAKE_LIMIT: Duration = Duration::from_secs\((\d+)\);/.exec(src('attach.rs'))[1]);
  const cold = Number(/pub const COLD_BUDGET: Duration = Duration::from_secs\((\d+)\);/.exec(src('attach.rs'))[1]);
  assert.strictEqual(d.READY_MS + Math.max(...retries) * 1000 + handshake * 1000, 55000, 'a restored session\'s worst case, as before');
  assert.ok(55000 < d.SESSION_WINDOW_MS);
  assert.ok(d.COLD_READY_MS + 3000 <= cold * 1000, 'inside the shim\'s: at most 1 s of late spawn, and 2 s to answer');
  // (a first runtime that never listened has its moment to end before
  // failed.json is written: at most 1 s of late spawn, then that, and 1.5 s
  // for the write and the shim's next look)
  assert.ok(d.GRACE_MS > 0 && 1000 + d.COLD_READY_MS + d.GRACE_MS + 1500 <= cold * 1000, 'failed.json inside the shim\'s');
  assert.ok(cold * 1000 < 30000, 'under Claude Code\'s 30 s for a stdio server');
});

// the same rule through a real first start: a runtime that listens between the
// two bounds is served from an empty start, and not after a crash's leftover
// daemon.json or a handoff
test('cold start: a runtime listening between the two bounds is served only when there is nothing to restore', async() => {
  const start = async(prepare, {handoff = null, handedOver = false, uptime = null} = {}) => {
    const {home, io} = setup();
    try {
      io.daemonReadyMs = 250;
      io.daemonColdReadyMs = 1500;
      io.daemonBackoffMs = [0, 0, 0, 0];
      prepare(home);
      const s = scripted(home);
      s.delay = (n) => (n === 1 ? 700 : 60000);   // the first runtime listens at 700 ms
      if (uptime != null) io.daemonUptimeMs = uptime;
      const done = daemon({home, handoff, handedOver}, io, {run: s.run});
      const one = await s.nth(0);
      const until = Date.now() + 1400;
      while (one.listenedAt == null && Date.now() < until) await tick();
      await tick(200);
      const adoptedIt = !one.ended;
      io.signal('SIGTERM');
      for (const c of s.calls) await c.exit(0);
      await done;
      return adoptedIt;
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  };
  assert.strictEqual(await start(() => {}), true, 'nothing to restore: it waits for the runtime');
  const leftover = (home) => {
    fs.mkdirSync(runDirOf(home), {recursive: true, mode: 0o700});
    fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: 'z', started: 'crashed'}), {mode: 0o600});
  };
  assert.strictEqual(await start(leftover), false, 'a crashed daemon\'s daemon.json: READY_MS');
  assert.strictEqual(await start(() => {}, {handoff: encodeHandoff({sessions: [], declines: []})}), false, 'a handoff, even of an empty table: READY_MS');
  assert.strictEqual(await start(() => {}, {handedOver: true}), false, 'a --handoff whose pipe could not be read: READY_MS');
  assert.strictEqual(await start(() => {}, {uptime: () => 1400}), false, 'a process that has already used the time: READY_MS');
});

// the wait for the first runtime is on a monotonic clock: a wall-clock step
// forward (an NTP correction, a VM resumed) doesn't end it
test('cold start: a wall-clock step does not end the wait for the first runtime', async() => {
  const {home, io} = setup();
  const realNow = Date.now;
  try {
    io.daemonReadyMs = 1500;
    io.daemonColdReadyMs = 1500;
    io.daemonBackoffMs = [0, 0, 0, 0];
    const s = scripted(home);
    s.delay = (n) => (n === 1 ? 400 : 60000);
    const done = daemon({home, handoff: null}, io, {run: s.run});
    const one = await s.nth(0);
    Date.now = () => realNow() + 3600000;
    const until = performance.now() + 1400;
    while (one.listenedAt == null && performance.now() < until) await tick();
    await tick(200);
    const stayed = !one.ended && one.listenedAt != null;
    Date.now = realNow;
    io.signal('SIGTERM');
    for (const c of s.calls) await c.exit(0);
    await done;
    assert.strictEqual(stayed, true, 'it waited for the runtime through the step');
  } finally {
    Date.now = realNow;
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the bound of a first start is a remainder (cold - this process's uptime), so
// the line that names it says whole seconds
test('cold start: the give-up line says the bound in whole seconds', async() => {
  const {home, io} = setup();
  try {
    io.daemonReadyMs = 100;
    io.daemonColdReadyMs = 1500;
    io.daemonStopMs = 500;
    io.daemonBackoffMs = [0, 0, 0, 0];
    io.daemonUptimeMs = () => 123.4567;
    const said = [];
    io.stderr = {write: (x) => { said.push(String(x)); return true; }};
    const s = scripted(home);
    s.delay = () => 60000;   // it never listens
    assert.strictEqual(await daemon({home, handoff: null}, io, {run: s.run}), 1);
    const line = said.join('').split('\n').find((l) => l.includes('did not listen within'));
    assert.ok(line != null, said.join(''));
    assert.match(line, /did not listen within 1 s; it was stopped/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The daemon's own stop signal (1.1): its runtime drains first, as an
// upgrade's does -- its calls answered and billed, bounded by drainBoundMs --
// then stops; a second signal stops it at once. (Before, the first signal
// stopped it at once: a call running then went unbilled.)
test('a stop signal: the runtime is asked to drain first, and stopped once it says drained', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 5000;
  try {
    const s = scripted(home);
    let answer = null;
    s.drainHold = new Promise((r) => { answer = r; });
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    io.signal('SIGTERM');
    const until = Date.now() + 2000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'asked to drain');
    await tick(100);
    assert.strictEqual(one.ended, false, 'not stopped while it drains');
    answer();
    await tick(50);
    assert.strictEqual(one.ended, false, 'nor once the drain is answered: it says drained when its calls end');
    one.tell({type: 'drained'});
    assert.strictEqual(await done, 0);
    assert.strictEqual(one.ended, true, 'stopped after it drained');
    // (the path that names itself: never the 2 s bound passing for it -- the review of #251, M1b)
    await tick(50);
    assert.match(io.err, /the drain ended: its calls answered and billed; stopping the shared runtime/);
    assert.doesNotMatch(io.err, /reached its/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a second stop signal during the drain stops the runtime at once', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 5000;
  let clock = 1000;
  io.daemonNow = () => clock;
  try {
    const s = scripted(home);
    s.hangDrain = true;
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    io.signal('SIGTERM');
    const until = Date.now() + 2000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'the drain asked for before the second signal');
    assert.strictEqual(one.ended, false, 'draining');
    // (past the repeat window: a second signal of its own, not the same one again)
    clock += 3000;
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
    assert.strictEqual(one.ended, true);
    await tick(50);
    assert.match(io.err, /the shared runtime ended during the drain/);
    assert.doesNotMatch(io.err, /reached its/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (the review of ch-local #251, F3: a repeat within 2 s of the first signal
// is the same stop -- a group's signal, or the shim's and a terminal's --
// as the runtime takes it; only a later one stops at once)
test('a repeat of the stop signal within 2 s is the same stop: still draining; one after it stops at once', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 5000;
  let clock = 1000;
  io.daemonNow = () => clock;
  try {
    const s = scripted(home);
    s.hangDrain = true;
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    io.signal('SIGTERM');
    const until = Date.now() + 2000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    clock += 500;
    io.signal('SIGTERM');
    await tick(100);
    assert.strictEqual(one.ended, false, 'a repeat within 2 s: still draining');
    clock += 2000;
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
    assert.strictEqual(one.ended, true);
    assert.strictEqual(one.requests.filter((m) => m.type === 'drain').length, 1, 'one drain');
    await tick(50);
    assert.match(io.err, /the shared runtime ended during the drain/);
    assert.doesNotMatch(io.err, /reached its/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (F4: a restart read while a stop signal's drain is under way joins that
// drain -- never a second one taking its answer -- and, stopping, restarts
// nothing. The upgrade request is read before the signal, its work held on
// start.lock, so the restart reaches its drain after the signal's began:
// the review of #251, M1a)
test('a restart reaching its drain during a stop signal\'s drain joins it: one drain, no new runtime, and the daemon stops once it is drained', async() => {
  const {home, io, runtimePkg, set} = setup();
  io.daemonDrainMs = 5000;
  // (no bound passing for the path: the drain ends when it is told -- M1c)
  io.daemonStopDrainMs = 20000;
  try {
    const {withLockFile} = require('../lib/lock');
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    const dir = runDirOf(home);
    let release = null;
    const held = withLockFile(path.join(dir, 'start.lock'), dir, io, () => new Promise((r) => { release = r; }), {wait: true});
    while (release == null) await tick();
    set(runtimePkg, '8.1.0');
    fs.appendFileSync(path.join(dir, 'requests'), `${JSON.stringify({op: 'upgrade', at: Date.now()})}\n`, {mode: 0o600});
    // (read by the poller, every 30 ms; its work waits on the lock)
    await tick(300);
    io.signal('SIGTERM');
    const until = Date.now() + 2000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'the signal\'s drain asked');
    release(0);
    await held;
    const until2 = Date.now() + 3000;
    while (!/draining, then restarting the runtime/.test(io.err) && Date.now() < until2) await tick();
    assert.match(io.err, /countinghouse 8\.0\.0 -> 8\.1\.0: draining, then restarting the runtime/);
    await tick(200);
    assert.strictEqual(one.requests.filter((m) => m.type === 'drain').length, 1, 'one drain, joined');
    assert.strictEqual(one.ended, false, 'still draining');
    one.tell({type: 'drained'});
    assert.strictEqual(await done, 0);
    assert.strictEqual(s.calls.length, 1, 'no new runtime');
    await tick(50);
    assert.match(io.err, /the drain ended: its calls answered and billed; stopping the shared runtime/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (M2: a stop signal during a restart's drain joins it, within its bound, and
// stops after it: a call being drained is answered and billed, never cut by
// the signal. Before, it stopped the runtime at once.)
test('a stop signal during a restart\'s own drain joins it: no second drain, not stopped until it is drained, then no new runtime', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 20000;
  io.daemonStopDrainMs = 20000;
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const until = Date.now() + ADOPT_MS;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    assert.ok(one.requests.some((m) => m.type === 'drain'), 'the restart drains');
    io.signal('SIGTERM');
    await tick(300);
    assert.strictEqual(one.ended, false, 'not stopped while its calls drain');
    assert.match(io.err, /a stop signal during the shared runtime's drain: it stops when that drain ends, within 20 s \(a second signal, 2 s or more later, stops it at once\)/);
    one.tell({type: 'drained'});
    assert.strictEqual(await done, 0);
    assert.strictEqual(one.requests.filter((m) => m.type === 'drain').length, 1, 'no second drain on the same runtime');
    assert.strictEqual(s.calls.length, 1, 'no new runtime');
    await tick(50);
    assert.match(io.err, /the drain ended: its calls answered and billed; stopping the shared runtime/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (L1: a drain is joined only by its own runtime's: a signal reaching the
// runtime that replaced one which crashed during its drain -- that drain's
// wait for the supervisor still ending -- drains the new one, never stops it
// on the old drain's answer)
test('a stop signal to a runtime that replaced one crashed during its drain drains the new one', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 20000;
  io.daemonStopDrainMs = 20000;
  try {
    const s = scripted(home);
    s.hangDrain = true;
    const asked = [];
    let two = null;
    const run = s.run;
    s.run = (opts) => {
      if (s.calls.length === 1) {
        // (the second runtime: its control in place and the signal sent in
        // the same turn the daemon starts it, before the old drain's wait
        // for the supervisor can see the new runtime and end)
        two = opts;
        opts.onControl((msg) => { asked.push(msg); return Promise.resolve({ok: true}); });
        io.signal('SIGTERM');
        return new Promise((resolve) => { opts.signal.addEventListener('abort', () => resolve(143)); });
      }
      return run(opts);
    };
    const done = daemon({home}, io, {run: (o) => s.run(o)});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const until = Date.now() + ADOPT_MS;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    await one.exit(1);
    const until2 = Date.now() + 3000;
    while (!asked.some((m) => m.type === 'drain') && Date.now() < until2) await tick();
    assert.ok(asked.some((m) => m.type === 'drain'), 'the new runtime asked to drain, never stopped on the old drain\'s answer');
    two.onTold({type: 'drained'});
    const ended = await Promise.race([done.then(() => true), tick(5000).then(() => false)]);
    assert.ok(ended);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (L2: a restart's drain that runs out its bound is said, per platform)
test('a restart whose drain runs out its bound says so, and what happens to a call still running', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 1000;
  try {
    const s = scripted(home);
    s.hangDrain = true;
    const done = daemon({home}, io, {run: s.run});
    await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    await s.nth(1);
    assert.match(io.err, /the drain reached its 1 s limit; restarting the runtime \(a call still running gets up to 13 s more, then is cut\)/);
    s.hangDrain = false;
    io.signal('SIGTERM');
    const two = s.calls[1];
    await tick(100);
    two.tell({type: 'drained'});
    assert.strictEqual(await done, 0);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (L5: the stop before its line -- a line that fails to be written, a closed
// stderr, never keeps the runtime running)
test('a stop signal\'s drain whose line can\'t be written still stops the runtime', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 5000;
  try {
    const write = io.stderr.write.bind(io.stderr);
    let thrown = 0;
    io.stderr.write = (x) => { if (/the drain ended/.test(String(x))) { thrown++; throw Object.assign(new Error('write EPIPE'), {code: 'EPIPE'}); } return write(x); };
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    io.signal('SIGTERM');
    const until = Date.now() + 2000;
    while (!one.requests.some((m) => m.type === 'drain') && Date.now() < until) await tick();
    one.tell({type: 'drained'});
    const ended = await Promise.race([done.then(() => true), tick(5000).then(() => false)]);
    assert.ok(ended, 'stopped');
    assert.strictEqual(one.ended, true);
    assert.strictEqual(thrown, 1, 'its line was tried, and failed');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (the review of #251, follow-up a: a test that fails while a drain on held
// timers is open leaves its daemon joined to that drain; the cleanup's second
// signal, past the repeat window, stops it, never the file's watchdog)
test('stopLeftDaemons stops a daemon whose stop signal joined a drain on held timers', async() => {
  const {home, io, self, set} = setup();
  delete io.daemonDrainMs;
  io.daemonDrainTimers = heldTimers();
  // (only the cleanup's second signal can end it: no stop bound inside the wait)
  io.daemonStopDrainMs = 60000;
  io.spawnDaemon = () => true;
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(self, '1.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    stopLeftDaemons();
    const ended = await Promise.race([done.then(() => true), tick(5000).then(() => false)]);
    assert.ok(ended, 'stopped by the cleanup alone');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (follow-up c: a stop signal joined to a drain on another bound still stops within its own)
test('a stop signal joined to a restart\'s drain on held timers stops within its own bound on the real clock', async() => {
  const {home, io, self, set} = setup();
  delete io.daemonDrainMs;
  io.daemonDrainTimers = heldTimers();
  io.daemonStopDrainMs = 1000;
  io.spawnDaemon = () => true;
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    set(self, '1.1.0');
    await requestUpgrade(home);
    await drainSeen(one);
    io.signal('SIGTERM');
    const ended = await Promise.race([done.then(() => true), tick(5000).then(() => false)]);
    assert.ok(ended, 'stopped at its own bound');
    assert.strictEqual(one.ended, true);
    // (and said as that bound, never the joined drain's)
    await tick(50);
    assert.match(io.err, /a stop signal during the shared runtime's drain: it stops when that drain ends, within 1 s/);
    assert.match(io.err, /the drain reached its 1 s limit; stopping the shared runtime/);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a stop signal before the runtime is adopted stops it at once, with no drain asked', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 20000;
  try {
    const s = scripted(home);
    s.delay = () => 60000;   // (it never listens within the test: not adopted)
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    io.signal('SIGTERM');
    const ended = await Promise.race([done.then(() => true), tick(5000).then(() => false)]);
    assert.ok(ended, 'stopped while starting, at once');
    assert.ok(!one.requests.some((m) => m.type === 'drain'), 'no drain asked of a runtime not adopted');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a stop signal during the backoff after the runtime ended sends no drain to it', async() => {
  const {home, io} = setup();
  io.daemonDrainMs = 20000;
  // (a long backoff: the signal comes while the supervisor waits to restart)
  io.daemonBackoffMs = [3000, 3000, 3000, 3000];
  try {
    const s = scripted(home);
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await one.exit(1);
    // (its end seen by the daemon before the signal)
    await tick(200);
    io.signal('SIGTERM');
    const ended = await Promise.race([done.then(() => true), tick(5000).then(() => false)]);
    assert.ok(!one.requests.some((m) => m.type === 'drain'), 'no drain to the runtime that ended');
    assert.ok(ended);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a final stop\'s drain waits as long as a call may run (the requestTimeout setting\'s largest value), not the restart\'s session-window cap', () => {
  const d = require('../lib/daemon');
  const max = require('../lib/settings').entryOf('requestTimeout').max;
  assert.ok(d.stopDrainBoundMs() >= max, `${d.stopDrainBoundMs()} < ${max}`);
  assert.ok(d.stopDrainBoundMs() > d.drainBoundMs(), 'longer than a restart\'s');
});

test('the handoff carries every key the table keeps: a refused session\'s marked row goes to the new daemon', async() => {
  const {home, io, self, set} = setup();
  try {
    const s = scripted(home);
    let spawned = null;
    io.spawnDaemon = (args, {handoff}) => {
      spawned = {handoff};
      setTimeout(() => fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600}), 100);
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    const marked = {overrides: [], locks: [], formsLeft: 3, tighteningsLost: true};
    one.tell({type: 'session-resume', session: ID(7), hash: HASH});
    one.tell({type: 'session-state', session: ID(7), state: marked});
    set(self, '2.0.0');
    await requestUpgrade(home);
    assert.strictEqual(await done, 0, io.err);
    const n = spawned.handoff.readUInt32BE(0);
    const body = JSON.parse(spawned.handoff.subarray(4, 4 + n).toString('utf8'));
    assert.deepStrictEqual(body.sessions, [{session: ID(7), resume: HASH, state: marked}]);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A runtime the daemon has replaced is no longer its runtime: one that
// outlived its stop (the bound ran out) may still tell, and still ask for
// the table, and neither reaches it. A runtime started while the one before
// is still running is handed no session (declines kept): that one may still
// change what its sessions hold, past what the table was told. So is the
// next daemon, on a handoff.
const decoded = (buf) => JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString('utf8'));

test('a runtime replaced while still running (its stop ran out): its later session tells never reach the table; its declines do', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const two = await s.nth(1);
    assert.strictEqual(one.ended, false, 'the first outlived its stop');
    one.tell({type: 'session-resume', session: ID(9), hash: HASH});
    one.tell({type: 'session-state', session: ID(2), state: {overrides: [], locks: [], formsLeft: 3}});
    one.tell({type: 'session-gone', session: ID(2)});
    one.tell({type: 'decline', kind: 'pack', at: Date.now()});
    two.tell({type: 'session-resume', session: ID(2), hash: HASH});
    await one.exit(137);   // (its stop's SIGKILL, at last: it leaves the live set; the loop has watched the second since its start)
    await two.exit(1);   // a crash: the next one is handed the table
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.sessions.map((r) => r.session), [ID(2)], 'its resume, state and gone never reach the table');
    assert.deepStrictEqual(three.restore.declines.map((d) => d.kind), ['pack'], 'a decline only adds refusals: kept, from any runtime');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// (the table seeded with what a wrong answer would spend: a handoff's row
// with a pending reset, a marked row, a decline; and a trace of a state not
// kept. The replaced runtime asks after the current one started, and before it
// asks: what the current one is handed shows the table untouched)
const SEEDED = () => encodeHandoff({type: 'restore', declines: [{kind: 'pack', at: Date.now()}], sessions: [
  {session: ID(3), resume: HASH, state: {overrides: [{name: 'requestTimeout', value: 120000, loosening: true, over: 30000, version: null}], locks: [], formsLeft: 3}},
  {session: ID(5), resume: HASH, state: {overrides: [], locks: ['pack'], formsLeft: 1, tighteningsLost: true}}]});
async function replacedAsks(answer) {
  const {home, io} = setup();
  const s = scripted(home);
  s.lateRestore = [1, 2];
  try {
    const done = daemon({home, handoff: SEEDED()}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-state', session: ID(7), state: {overrides: 'x', locks: [], formsLeft: 3}});
    await requestRestart(home);
    const two = await s.nth(1);
    await answer(one.opts.restore(KEEPS.slice()), one.opts.restore([]));
    two.tell({type: 'session-resume', session: ID(7), hash: HASH});
    const r = two.askRestore(KEEPS.slice());
    assert.deepStrictEqual(r.sessions.map((x) => x.session), [ID(3), ID(5)], 'both rows kept; the trace still holds ID(7) back');
    assert.strictEqual(r.sessions[1].state.tighteningsLost, true);
    assert.deepStrictEqual(r.reset, [ID(3)], 'the reset still pending');
    assert.deepStrictEqual(r.declines.map((d) => d.kind), ['pack']);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
}

test('a replaced runtime asking for the table late is handed no session, and the table is untouched: its reset, marked row, trace and declines', async() => {
  await replacedAsks((late) => assert.deepStrictEqual(late.sessions, []));
});

test('a replaced runtime asking late is answered in the usual shape, with the table\'s declines (an empty list would read looser), tells for one that reads the mark', async() => {
  await replacedAsks((marks, plain) => {
    assert.deepStrictEqual(Object.keys(marks).sort(), ['declines', 'reset', 'sessions', 'tells', 'type']);
    assert.deepStrictEqual([marks.sessions, marks.reset, marks.tells], [[], [], KEEPS]);
    assert.deepStrictEqual(marks.declines.map((d) => Object.keys(d).sort().join() + ':' + d.kind), ['at,kind:pack']);
    assert.deepStrictEqual(Object.keys(plain).sort(), ['declines', 'reset', 'sessions', 'type']);
    assert.deepStrictEqual(plain.declines.map((d) => d.kind), ['pack']);
  });
});

test('a restart whose old runtime outlived its stop: the new one is handed no session, declines kept, and it is said', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(1), hash: HASH});
    one.tell({type: 'decline', kind: 'pack', at: Date.now()});
    await requestRestart(home);
    const two = await s.nth(1);
    assert.deepStrictEqual(two.restore.sessions, []);
    assert.strictEqual(two.restore.declines.length, 1);
    assert.match(io.err, /a runtime outlived its stop since the session table was last handed on: this runtime is handed no session; each session resumes by its shim's replay/);
    await one.exit(137);   // (its stop's SIGKILL, at last)
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a handoff whose runtime outlived its stop hands the next daemon no session, declines kept', async() => {
  const {home, io, self, set} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    let spawned = null;
    io.spawnDaemon = (args, {handoff}) => {
      // (the handoff is built before this is called: the old runtime ends after it, as start's SIGKILL would end it)
      spawned = {handoff, aliveThen: s.calls[0].ended === false};
      setImmediate(() => s.calls[0].exit(137));
      fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600});
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(7), hash: HASH});
    one.tell({type: 'decline', kind: 'pack', at: Date.now()});
    set(self, '2.0.0');
    await requestUpgrade(home);
    assert.strictEqual(await done, 0, io.err);
    assert.strictEqual(spawned.aliveThen, true, 'it outlived its stop: still running at the handoff');
    const body = decoded(spawned.handoff);
    assert.deepStrictEqual(body.sessions, []);
    assert.strictEqual(body.declines.length, 1);
    assert.match(io.err, /a runtime outlived its stop since the session table was last handed on: the new daemon is handed no session; each resumes by its shim's replay/);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a restart whose old runtime outlived its stop, its new one asking for the table only after the old one ended: still handed no session', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  s.lateRestore = 2;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(1), hash: HASH});
    await requestRestart(home);
    const two = await s.nth(1);
    // the old one's tells after it was replaced are dropped; then it ends, and only then does the new one ask
    one.tell({type: 'session-gone', session: ID(1)});
    await one.exit(137);
    await new Promise((r) => setImmediate(r));   // (the daemon has seen it end: its handle's own then has run)
    const r = two.askRestore();
    assert.deepStrictEqual(r.sessions, [], 'what the table holds missed the old one\'s last tells: no row is shown complete');
    assert.match(io.err, /a runtime outlived its stop since the session table was last handed on: this runtime is handed no session; each session resumes by its shim's replay/);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a start beside a running runtime that dies before asking for the table leaves the mark: the next start is handed no session, and it is said', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  s.lateRestore = 2;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(1), hash: HASH});
    await requestRestart(home);
    const two = await s.nth(1);
    await one.exit(137);
    await two.exit(1);   // (it never asked)
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.sessions, [], 'no runtime runs beside it now, but the rows are still the ones the first may have outrun');
    assert.match(io.err, /a runtime outlived its stop since the session table was last handed on: this runtime is handed no session; each session resumes by its shim's replay/);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a third runtime started while the first still outlives its stop is handed no session either', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const two = await s.nth(1);
    assert.deepStrictEqual(two.restore.sessions, []);
    two.tell({type: 'session-resume', session: ID(2), hash: HASH});
    await requestRestart(home);
    const three = await s.nth(2);
    assert.strictEqual(one.ended, false, 'the first still runs');
    assert.deepStrictEqual(three.restore.sessions, [], 'the first may still change its sessions: none is handed');
    assert.strictEqual(io.err.split('this runtime is handed no session').length - 1, 2, io.err);
    await one.exit(137);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a handoff after a start beside a running runtime, before that start asked for the table, hands the next daemon no session, though no runtime runs then', async() => {
  const {home, io, self, set} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  s.lateRestore = 2;
  try {
    let spawned = null;
    io.spawnDaemon = (args, {handoff}) => {
      spawned = {handoff, live: s.calls.filter((c) => !c.ended).length};
      fs.writeFileSync(daemonJson(home), JSON.stringify({pid: 999999, socket: 'x', runtimeVersion: 'y', daemonVersion: '2.0.0', started: 'z'}), {mode: 0o600});
      return true;
    };
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(7), hash: HASH});
    await requestRestart(home);
    await s.nth(1);
    // (the second ready, daemon.json naming its socket again, before the first
    // ends: the fakes share the socket path, and the first's close unlinks it)
    const until = Date.now() + ADOPT_MS;
    const named = () => { try { return JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).socket != null; } catch { return false; } };
    while (!named() && Date.now() < until) await tick();
    assert.ok(named(), 'the second runtime was taken up');
    await one.exit(137);
    set(self, '2.0.0');
    await requestUpgrade(home);
    assert.strictEqual(await done, 0, io.err);
    assert.strictEqual(spawned.live, 0, 'every runtime had ended by the handoff');
    assert.deepStrictEqual(decoded(spawned.handoff).sessions, [], 'the mark alone keeps it from handing the rows');
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A restore the current runtime refused (CONTROL_RESTORE_DONE: the daemon
// answered past its wait; CONTROL_BAD_RESTORE: a row it won't take, both
// mapped to onRestoreRefused by start.js, pinned in test/start-session.test.js) drops
// what runtimes before it told, never what it told itself since its start:
// each runtime started is a generation of the table
test('a refusal by the current runtime drops what earlier runtimes told; its own rows since its start, and the declines, stay', async() => {
  const {home, io} = setup();
  const s = scripted(home);
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(1), hash: HASH});
    one.tell({type: 'decline', kind: 'pack', at: Date.now()});
    await one.exit(1);
    const two = await s.nth(1);
    two.tell({type: 'session-resume', session: ID(2), hash: HASH});
    two.tell({type: 'session-state', session: ID(2), state: {overrides: [], locks: ['pack'], formsLeft: 1}});
    two.tell({type: 'decline', kind: 'enabled', at: Date.now()});
    two.opts.onRestoreRefused('CONTROL_RESTORE_DONE');
    await two.exit(1);
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.sessions, [{session: ID(2), resume: HASH, state: {overrides: [], locks: ['pack'], formsLeft: 1}}], 'the refusing runtime\'s own session stays; the earlier one\'s goes');
    assert.deepStrictEqual(three.restore.declines.map((d) => d.kind), ['pack', 'enabled'], 'a late restore: every decline is kept');
    assert.match(io.err, /ch-local daemon: the runtime started without the session table \(it arrived after the runtime stopped waiting\): session state reported by earlier runtimes is dropped; this runtime's own sessions and every decline are kept, and dropped sessions resume through their shim's replay/);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a row an earlier runtime told and the current one told a state of is its own: a refusal keeps it; a resume alone does not make it so', async() => {
  const {home, io} = setup();
  const s = scripted(home);
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    for (const n of [1, 2, 3]) one.tell({type: 'session-resume', session: ID(n), hash: HASH});
    // (a restart asked for: the generation is the start's, whichever path starts it)
    await requestRestart(home);
    const two = await s.nth(1);
    two.tell({type: 'session-state', session: ID(1), state: {overrides: [], locks: [], formsLeft: 2}});
    two.tell({type: 'session-resume', session: ID(2), hash: HASH});
    two.opts.onRestoreRefused('CONTROL_RESTORE_DONE');
    await two.exit(1);
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.sessions.map((r) => r.session), [ID(1)], 'its state told again stays; a resume alone, or nothing, goes');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a handoff\'s rows are an earlier generation: the new daemon\'s first runtime refusing its restore drops them, and keeps its own', async() => {
  const {home, io} = setup();
  const s = scripted(home);
  try {
    const handoff = encodeHandoff({type: 'restore', sessions: [{session: ID(3), resume: HASH, state: {overrides: [], locks: ['pack'], formsLeft: 1}}], declines: [{kind: 'pack', at: Date.now()}]});
    const done = daemon({home, handoff}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'session-resume', session: ID(4), hash: HASH});
    one.opts.onRestoreRefused('CONTROL_RESTORE_DONE');
    await one.exit(1);
    const two = await s.nth(1);
    assert.deepStrictEqual(two.restore.sessions.map((r) => r.session), [ID(4)]);
    assert.strictEqual(two.restore.declines.length, 1, 'the handoff\'s decline is kept');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A runtime that won't take a decline the table holds (one older than the
// kind, after a downgrade) refuses the restore: that decline goes with the
// earlier generations' rows, so the next runtime's restore no longer holds it.
// Kept, it would refuse every restart, and drop every session, until it aged
// out an hour later
test('a bad restore over a decline the runtime won\'t take is refused once: the next restore no longer holds it', async() => {
  const {home, io} = setup();
  const s = scripted(home);
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.tell({type: 'decline', kind: 'zKindLater', at: Date.now()});
    await one.exit(1);
    const two = await s.nth(1);
    assert.deepStrictEqual(two.restore.declines.map((d) => d.kind), ['zKindLater']);
    two.opts.onRestoreRefused('CONTROL_BAD_RESTORE');
    assert.match(io.err, /ch-local daemon: the runtime refused the session table \(a row or decline it won't take\): session state reported by earlier runtimes is dropped, their declines too; this runtime's own sessions and declines are kept, and dropped sessions resume through their shim's replay/);
    two.tell({type: 'decline', kind: 'pack', at: Date.now()});
    await two.exit(1);
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.declines.map((d) => d.kind), ['pack'], 'the earlier decline gone; the refusing runtime\'s own kept');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a session an earlier runtime left unkept is out of reach once that runtime is replaced: its resume, told by the replaced runtime, makes no row', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    // (not kept: its trace is the first runtime's, forgotten at the next restore)
    one.tell({type: 'session-state', session: ID(7), state: {overrides: 'x', locks: [], formsLeft: 3}});
    await requestRestart(home);
    const two = await s.nth(1);
    one.tell({type: 'session-resume', session: ID(7), hash: HASH});
    two.tell({type: 'session-resume', session: ID(2), hash: HASH});
    await one.exit(137);
    await two.exit(1);
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.sessions.map((r) => r.session), [ID(2)], 'the only runtime that held ID(7) is no longer heard');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a decline told by a replaced runtime is its own generation\'s: the current runtime refusing a bad restore drops it with the earlier ones, and keeps its own', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  s.lateRestore = 2;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const two = await s.nth(1);
    const at = Date.now();
    // (after the swap: the first, still running, tells a decline of a kind the second, an older runtime, won't take)
    one.tell({type: 'decline', kind: 'zKindLater', at});
    two.tell({type: 'decline', kind: 'pack', at});
    assert.deepStrictEqual(two.askRestore(KEEPS.slice()).declines.map((d) => d.kind), ['zKindLater', 'pack']);
    two.opts.onRestoreRefused('CONTROL_BAD_RESTORE');
    await one.exit(137);
    await two.exit(1);
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.declines.map((d) => d.kind), ['pack'], 'refused once: the next restore no longer holds it');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a decline a replaced runtime tells after the current one\'s restore went out is kept through that runtime\'s bad restore: never handed, never refused', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  s.lateRestore = 2;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const two = await s.nth(1);
    const at = Date.now();
    one.tell({type: 'decline', kind: 'zKindLater', at});
    two.askRestore(KEEPS.slice());
    one.tell({type: 'decline', kind: 'pack', at});
    two.opts.onRestoreRefused('CONTROL_BAD_RESTORE');
    await one.exit(137);
    await two.exit(1);
    const three = await s.nth(2);
    assert.deepStrictEqual(three.restore.declines.map((d) => d.kind), ['pack']);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a refusal with a code the daemon doesn\'t know says neither refusal line: neither says what refused() did', async() => {
  const {home, io} = setup();
  const s = scripted(home);
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    one.opts.onRestoreRefused('CONTROL_SOMETHING_LATER');
    assert.doesNotMatch(io.err, /the runtime (refused|started without) the session table/);
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a restarted runtime that crashes while the one it replaced still outlives its stop is restarted at once, not when the old one ends', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const two = await s.nth(1);
    // (the second ready: daemon.json names its socket again, before it crashes)
    const until = Date.now() + ADOPT_MS;
    const named = () => { try { return JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).socket != null; } catch { return false; } };
    while (!named() && Date.now() < until) await tick();
    assert.ok(named(), 'the second runtime was taken up');
    two.tell({type: 'session-resume', session: ID(2), hash: HASH});
    await two.exit(1);
    const three = await s.nth(2);
    assert.match(io.err, /the shared runtime ended \(exit 1\); restarting/);
    assert.deepStrictEqual(three.restore.sessions, [], 'started beside the first: ID(2) withheld');
    assert.strictEqual(io.err.split('this runtime is handed no session').length - 1, 2, 'said for the second and the third');
    // (the first's late end: out of the live set, never a crash to restart)
    await one.exit(137);
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(s.calls.length, 3, 'no fourth runtime');
    assert.strictEqual(io.err.split('the shared runtime ended').length - 1, 1, 'the crash restarted once; the first\'s end is no crash');
    io.signal('SIGTERM');
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a stop while a replaced runtime still outlives its stop waits for it: abandoned at its bound, and the daemon returns only once it has ended', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    let returned = false;
    done.then(() => { returned = true; }, () => { returned = true; });
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const two = await s.nth(1);
    const until = Date.now() + ADOPT_MS;
    const named = () => { try { return JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).socket != null; } catch { return false; } };
    while (!named() && Date.now() < until) await tick();
    assert.ok(named(), 'the second runtime was taken up');
    io.signal('SIGTERM');
    // (the restart's line, then the stop's own for the first)
    const said = () => io.err.split('the runtime did not end within 0.2 s of its stop').length - 1;
    while (said() < 2 && Date.now() < until + ADOPT_MS) await tick();
    assert.strictEqual(said(), 2, io.err);
    assert.strictEqual(two.ended, true);
    assert.strictEqual(returned, false, 'the first still runs: the daemon has not returned');
    // (gone before the wait: a new daemon stands down only for a socket that proves the secret, so daemon.json holds
    // nothing back, and one left with a null socket would hold every new session at "not yet")
    assert.ok(!fs.existsSync(daemonJson(home)), 'daemon.json gone while it waits');
    await one.exit(137);
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a daemon that gives up while a replaced runtime still outlives its stop returns only once that runtime has ended', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 1;
  try {
    const done = daemon({home}, io, {run: s.run});
    let returned = false;
    done.then(() => { returned = true; }, () => { returned = true; });
    const one = await s.nth(0);
    await adopted(home);
    await requestRestart(home);
    const until = Date.now() + ADOPT_MS;
    const named = () => { try { return JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).socket != null; } catch { return false; } };
    await s.nth(1);
    while (!named() && Date.now() < until) await tick();
    assert.ok(named(), 'the second runtime was taken up');
    // (every runtime after the first crashes, until the daemon gives up)
    for (let i = 1; i <= 5; i++) await (await s.nth(i)).exit(1);
    while (!/failed 5 times in 10 minutes/.test(io.err) && Date.now() < until + ADOPT_MS) await tick();
    assert.match(io.err, /failed 5 times in 10 minutes/);
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(returned, false, 'the first still runs: the daemon has not returned');
    await one.exit(137);
    assert.strictEqual(await done, 1);
    assert.strictEqual(s.calls.length, 6, 'no runtime after the give-up');
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a stop during a crash restart whose new runtime never listens and outlives its stop: the daemon waits for that current runtime before it returns', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = 2;
  s.delay = (n) => (n === 2 ? 600000 : 0);
  try {
    const done = daemon({home}, io, {run: s.run});
    let returned = false;
    done.then(() => { returned = true; }, () => { returned = true; });
    const one = await s.nth(0);
    await adopted(home);
    await one.exit(1);
    const two = await s.nth(1);
    io.signal('SIGTERM');
    const until = Date.now() + ADOPT_MS;
    const said = () => io.err.split('the runtime did not end within 0.2 s of its stop').length - 1;
    // (the ready wait's own abandon says no line: the one said is the wait before the daemon returns)
    while (said() < 1 && Date.now() < until) await tick();
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(said(), 1, io.err);
    assert.strictEqual(returned, false, 'the current runtime still runs: the daemon has not returned');
    assert.ok(!fs.existsSync(daemonJson(home)), 'daemon.json gone while it waits');
    await two.exit(137);
    assert.strictEqual(await done, 0);
    assert.strictEqual(s.calls.length, 2, 'no runtime after the stop');
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a stop with two replaced runtimes still outliving their stops waits for both, each past its bound, before it returns', async() => {
  const {home, io} = setup();
  io.daemonStopMs = 200;
  const s = scripted(home);
  s.ignoresStop = [1, 2];
  try {
    const done = daemon({home}, io, {run: s.run});
    let returned = false;
    done.then(() => { returned = true; }, () => { returned = true; });
    const one = await s.nth(0);
    await adopted(home);
    const until = Date.now() + ADOPT_MS;
    const socketOf = () => { try { return JSON.parse(fs.readFileSync(daemonJson(home), 'utf8')).socket; } catch { return null; } };
    const takenUp = async(c) => { while (socketOf() !== c.opts.socket && Date.now() < until) await tick(); assert.strictEqual(socketOf(), c.opts.socket); };
    await requestRestart(home);
    const two = await s.nth(1);
    await takenUp(two);
    await requestRestart(home);
    const three = await s.nth(2);
    await takenUp(three);
    io.signal('SIGTERM');
    const said = () => io.err.split('the runtime did not end within 0.2 s of its stop').length - 1;
    // (the two restarts' lines, then the stop's own for each of the two: the first's, and the second's only once the
    // first has ended)
    const later = Date.now() + ADOPT_MS;
    while (said() < 3 && Date.now() < later) await tick();
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(said(), 3, `the stop waits on the first until it ends, before the second's bound: ${io.err}`);
    assert.strictEqual(three.ended, true);
    assert.strictEqual(returned, false);
    await one.exit(137);
    const last = Date.now() + ADOPT_MS;
    while (said() < 4 && Date.now() < last) await tick();
    assert.strictEqual(said(), 4, io.err);
    for (let i = 0; i < 10; i++) await tick();
    assert.strictEqual(returned, false, 'the second still runs: the daemon has not returned');
    await two.exit(137);
    assert.strictEqual(await done, 0);
  } finally {
    for (const c of s.calls) await c.exit(0);
    fs.rmSync(home, {recursive: true, force: true});
  }
});
