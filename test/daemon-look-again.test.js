'use strict';
require('./tmp-dirs');
// lib/daemon.js daemonServing, when daemon.json is there but can't be read: it is looked at again, a few times within a
// fixed bound, before "can't be told" or "nothing runs" is said. (Each change is made in the wait between two looks)
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {daemonServing, ensureRunDir} = require('../lib/daemon');
const requests = require('../lib/daemon-requests');
const {restart} = require('../lib/restart-command');
const {uninstall} = require('../lib/uninstall');
const {writeHome} = require('./store-helpers');

const LIVE = {pid: process.pid, socket: null, runtimeVersion: '1.0.0', daemonVersion: '1.0.3'};
const SERVES = {serving: true, pid: process.pid, by: 'pid', runtimeVersion: '1.0.0', daemonVersion: '1.0.3'};
// (something installed, so restart has something to start)
const PACK = {'ci-failure-triage': {'@countinghouse/ch-pack-ci-failure-triage': '1.0.0'}};
function setup() {
  const home = fs.realpathSync.native(tmp('ch-look-again-'));
  fs.chmodSync(home, 0o700);
  const made = ensureRunDir(home);
  assert.ok(made.runDir != null, made.problem);
  return {home, runDir: made.runDir};
}
// the file's text, or null for none, put in place in one step as the daemon does
function put(runDir, text) {
  const file = path.join(runDir, 'daemon.json');
  if (text == null) return fs.rmSync(file, {force: true});
  fs.writeFileSync(`${file}.new`, text, {mode: 0o600});
  fs.renameSync(`${file}.new`, file);
}
// looks at a home whose daemon.json starts as `first`, each wait putting the next of `then` -> {said, waits}
async function look(first, then = [], alive = () => true) {
  const {home, runDir} = setup();
  put(runDir, first);
  const waits = [];
  const said = await daemonServing(home, {alive, pause: async (ms) => { if (then.length > waits.length) put(runDir, then[waits.length]); waits.push(ms); }});
  return {said, waits};
}
const BROKEN = '{';

test('a daemon.json that can\'t be read at the first look and can at the second is judged by what it says', async () => {
  const {said, waits} = await look(BROKEN, [JSON.stringify(LIVE)]);
  assert.deepStrictEqual([said, waits.length], [SERVES, 1]);
  const gone = await look(BROKEN, [JSON.stringify(LIVE)], () => false);
  assert.deepStrictEqual([gone.said, gone.waits.length], [{serving: false, pid: process.pid}, 1]);
});

test('one that can never be read stays "can\'t be told", with why, after a few looks within a few seconds', async () => {
  const {said, waits} = await look(BROKEN);
  assert.deepStrictEqual(said, {serving: true, pid: null, by: 'unreadable', why: 'SyntaxError'});
  assert.ok(waits.length >= 2 && waits.length <= 5, `${waits.length} waits`);
  assert.ok(waits.reduce((a, b) => a + b, 0) <= 5000, waits.join());
});

test('one gone between two looks is looked for once more: back, it is read; still gone, that is said, and whether one runs can\'t be told', async () => {
  const back = await look(BROKEN, [null, JSON.stringify(LIVE)]);
  assert.deepStrictEqual([back.said, back.waits.length], [SERVES, 2]);
  const gone = await look(BROKEN, [null]);
  assert.deepStrictEqual([gone.said, gone.waits.length], [{serving: true, pid: null, by: 'unreadable', why: 'SyntaxError', gone: true}, 2]);
});

test('one gone by the last look the bound allows is said to be gone, however the looks ended', async (t) => {
  const last = await look(BROKEN, [BROKEN, BROKEN, BROKEN, null]);
  assert.deepStrictEqual([last.said, last.waits.length], [{serving: true, pid: null, by: 'unreadable', why: 'SyntaxError', gone: true}, 4]);
  // (gone within a read that used up the bound)
  const {home, runDir} = setup();
  put(runDir, BROKEN);
  let at = 0;
  let reads = 0;
  t.mock.method(performance, 'now', () => at);
  const real = JSON.parse;
  t.mock.method(JSON, 'parse', (text, ...more) => {
    if (text === BROKEN && ++reads === 2) { at += 4900; put(runDir, null); }
    return real(text, ...more);
  });
  const said = await daemonServing(home, {alive: () => true, pause: async (ms) => { at += ms; }});
  t.mock.restoreAll();
  assert.deepStrictEqual([said, reads], [{serving: true, pid: null, by: 'unreadable', why: 'SyntaxError', gone: true}, 2]);
});

test('a daemon.json that can no longer be looked at is one that can\'t be read, never one that isn\'t there', {skip: process.platform === 'win32' || process.getuid() === 0}, async () => {
  const {home, runDir} = setup();
  put(runDir, '{');
  try {
    const said = await daemonServing(home, {pause: async () => fs.chmodSync(runDir, 0o000)});
    assert.deepStrictEqual([said.serving, said.by, said.gone], [true, 'unreadable', undefined]);
  } finally { fs.chmodSync(runDir, 0o700); }
});

test('one never there, or read at once, is not waited for', async () => {
  const none = await look(null);
  assert.deepStrictEqual([none.said, none.waits], [{serving: false, pid: null}, []]);
  const there = await look(JSON.stringify(LIVE));
  assert.deepStrictEqual([there.said, there.waits], [SERVES, []]);
});

test('no look is begun past the bound, which starts when the first look has ended', async (t) => {
  const {home, runDir} = setup();
  put(runDir, BROKEN);
  // (every look at the file takes `took`, by the clock it is measured with; a read on Windows looks twice)
  const real = fs.lstatSync;
  for (const [took, want] of [[0, [4]], [2500, [1, 2]], [20000, [1]]]) {
    let at = 0;
    const clock = t.mock.method(performance, 'now', () => at);
    const reads = t.mock.method(fs, 'lstatSync', (p, ...more) => { if (path.basename(String(p)) === 'daemon.json') at += took; return real(p, ...more); });
    const waits = [];
    const said = await daemonServing(home, {alive: () => true, pause: async (ms) => { waits.push(ms); at += ms; }});
    clock.mock.restore();
    reads.mock.restore();
    assert.strictEqual(said.by, 'unreadable');
    assert.ok(want.includes(waits.length), `${took}: ${waits.length} waits`);
  }
});

// What a command does when daemon.json goes while it looks, as at a handover: the daemon removes it, and its successor
// writes it once its runtime listens. (The file goes at the first look's read; what follows is made in `during`)
// (its socket proves the secret by the injected probe, as on Windows)
const SERVING = {...LIVE, socket: 'the-socket'};
async function during(t, cmd, after, extra = {}) {
  const {home, runDir} = setup();
  writeHome(home, PACK);
  fs.writeFileSync(path.join(runDir, 'secret'), `${crypto.randomBytes(32).toString('hex')}\n`, {mode: 0o600});
  put(runDir, JSON.stringify({...SERVING, runtimeStarted: 'r0'}));
  const real = JSON.parse;
  let went = false;
  t.mock.method(JSON, 'parse', (text, ...more) => {
    if (!went && String(text).includes('"r0"')) { went = true; put(runDir, null); after(runDir); throw Object.assign(new Error('gone'), {code: 'ENOENT'}); }
    return real(text, ...more);
  });
  const spawned = [];
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, answers: ['yes']}), {platform: 'win32', alive: () => true, probePipe: async () => true, spawnDaemon: (args) => { spawned.push(args); return true; }, restartWaitMs: 3000, successorWaitMs: 3000, ...extra});
  const code = await cmd(home, io);
  t.mock.restoreAll();
  assert.ok(went, 'the file went at the first look');
  return {code, io, spawned, home};
}
const WAITING = /^the shared runtime stopped; waiting up to [0-9.]+ s for its successor$/m;

test('restart, daemon.json gone at a handover: the successor is waited for and then restarted, and no daemon is started beside it', async (t) => {
  const asked = [];
  t.mock.method(requests, 'requestRestart', async (h, o) => { o.underLock(); asked.push(h); put(path.join(h, 'run', 'daemon'), JSON.stringify({...SERVING, runtimeStarted: 'r2'})); return true; });
  const {code, io, spawned, home} = await during(t, (h, i) => restart({}, i), (runDir) => setTimeout(() => put(runDir, JSON.stringify({...SERVING, runtimeStarted: 'r1'})), 1200));
  assert.strictEqual(code, 0, io.out + io.err);
  assert.match(io.out, WAITING);
  assert.deepStrictEqual([asked, spawned], [[home], []]);
});

test('restart, no successor within its bound: a daemon is started, as when none runs', async (t) => {
  const {io, spawned} = await during(t, (h, i) => restart({}, i), () => {}, {successorWaitMs: 400, restartWaitMs: 400});
  assert.match(io.out, WAITING);
  assert.strictEqual(spawned.length, 1);
});

test('restart, the successor gave up: said, and no daemon is started', async (t) => {
  const {code, io, spawned} = await during(t, (h, i) => restart({}, i),
    (runDir) => fs.writeFileSync(path.join(runDir, 'failed.json'), JSON.stringify({v: 1, at: Date.now(), exit: 1, signal: null, reason: 'restarts-exhausted'}), {mode: 0o600}));
  assert.deepStrictEqual([code, spawned], [1, []]);
  assert.match(io.err, /the shared runtime could not start again \(it failed 5 times in 10 minutes\)/);
});

// With no daemon.json at the first look one is started, and another daemon may be the one that serves: that one is
// restarted. (`ours`: what spawnDaemon says; each of `then` is daemon.json as it
// is from 250 ms on, one after the other; `goes`: the daemon has gone when the restart is asked for)
const OURS = 4242;
async function starting(t, ours, then, {answers = [{...SERVING, runtimeStarted: 'r2'}], goes = false} = {}) {
  const {home, runDir} = setup();
  writeHome(home, PACK);
  fs.writeFileSync(path.join(runDir, 'secret'), `${crypto.randomBytes(32).toString('hex')}\n`, {mode: 0o600});
  const asked = [];
  t.mock.method(requests, 'requestRestart', async (h, o) => { if (goes) put(runDir, null); o.underLock(); if (!goes) put(runDir, JSON.stringify(answers[asked.length])); asked.push(h); return true; });
  let spawns = 0;
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {platform: 'win32', alive: () => true, probePipe: async () => true, restartWaitMs: 20000, successorWaitMs: 3000,
    spawnDaemon: () => { spawns++; then.forEach((json, i) => setTimeout(() => put(runDir, JSON.stringify(json)), 250 * (i + 1))); return ours; }});
  const code = await restart({}, io);
  t.mock.restoreAll();
  return {code, io, asked: asked.length, spawns};
}
// the normal restart's lines, in order, and no line that says one was started
function restartedOnce({code, io, asked, spawns}, why) {
  assert.deepStrictEqual([code, asked, spawns], [0, 1, 1], `${why}: ${io.out}${io.err}`);
  const lines = io.out.trim().split('\n');
  assert.deepStrictEqual([lines.length, io.err], [2, ''], `${why}: ${io.out}${io.err}`);
  assert.match(lines[0], /^restart requested: the shared runtime lets its running calls finish/, why);
  assert.match(lines[1], /^the shared runtime restarted; its sessions are asked to resume$/, why);
}

test('restart, the daemon it started is the one that serves: said as started, and no restart is asked for', async (t) => {
  const {code, io, asked, spawns} = await starting(t, OURS, [{...SERVING, pid: OURS, runtimeStarted: 'r1'}]);
  assert.deepStrictEqual([code, asked, spawns], [0, 0, 1], io.out + io.err);
  assert.match(io.out, /^the shared runtime started; /);
});

test('restart, another daemon serves than the one it started: that one is restarted, once, and never said as started', async (t) => {
  restartedOnce(await starting(t, OURS, [{...SERVING, runtimeStarted: 'r1'}]), 'another daemon');
  // (whatever serves after that one restart is said as it is)
  restartedOnce(await starting(t, OURS, [{...SERVING, runtimeStarted: 'r1'}], {answers: [{...SERVING, pid: 4343, runtimeStarted: 'r2'}]}), 'a third one after it');
});

test('restart, the other daemon stops before it is asked: that is said, and nothing more is started', async (t) => {
  const {code, io, asked, spawns} = await starting(t, OURS, [{...SERVING, runtimeStarted: 'r1'}], {goes: true});
  assert.deepStrictEqual([code, asked, spawns, io.err], [0, 1, 1, ''], io.out + io.err);
  assert.match(io.out, /^the shared runtime stopped before the restart was asked for; the next session starts it, with what is stored$/m);
  assert.doesNotMatch(io.out, /the shared runtime started/);
});

test('restart, whose daemon serves can\'t be told: it is restarted, once, and never said as started', async (t) => {
  restartedOnce(await starting(t, true, [{...SERVING, runtimeStarted: 'r1'}]), 'no pid from the start');
  const {pid, ...noPid} = SERVING;
  restartedOnce(await starting(t, OURS, [{...noPid, runtimeStarted: 'r1'}]), 'a daemon.json with no pid');
  restartedOnce(await starting(t, true, [{...noPid, runtimeStarted: 'r1'}]), 'neither');
});

test('restart, the daemon it started hands over before it serves: its successor is restarted, once', async (t) => {
  // (ours has written daemon.json and its runtime does not listen yet)
  restartedOnce(await starting(t, OURS, [{...SERVING, pid: OURS, socket: null, runtimeStarted: 'r0'}, {...SERVING, runtimeStarted: 'r1'}]), 'handed over');
});

test('restart, no successor within its bound, and another daemon serves than the one then started: the stop is said first, then the restart', async (t) => {
  const asked = [];
  t.mock.method(requests, 'requestRestart', async (h, o) => { o.underLock(); asked.push(h); put(path.join(h, 'run', 'daemon'), JSON.stringify({...SERVING, runtimeStarted: 'r2'})); return true; });
  let dir;
  const {code, io} = await during(t, (h, i) => restart({}, i), (runDir) => { dir = runDir; }, {successorWaitMs: 400,
    spawnDaemon: () => { put(dir, JSON.stringify({...SERVING, runtimeStarted: 'r1'})); return OURS; }});
  assert.deepStrictEqual([code, asked.length, io.err], [0, 1, ''], io.out + io.err);
  const lines = io.out.trim().split('\n');
  assert.strictEqual(lines.length, 3, io.out);
  assert.match(lines[0], WAITING);
  assert.match(lines[1], /^restart requested: /);
  assert.match(lines[2], /^the shared runtime restarted; /);
});

test('uninstall, daemon.json gone while it looks: nothing is removed, and no successor is waited for', async (t) => {
  const t0 = Date.now();
  const {code, io, home} = await during(t, async (h, i) => {
    writeHome(h, {'ci-failure-triage': {'@countinghouse/ch-pack-ci-failure-triage': '1.0.0'}});
    return uninstall({}, i);
  }, () => {}, {platform: process.platform, interactive: true, release: {packs: {}, modules: {}}});
  assert.strictEqual(code, 1, io.out + io.err);
  assert.match(io.err, /the shared runtime is still serving; nothing was removed/);
  assert.ok(fs.existsSync(path.join(home, 'modules.json')));
  assert.ok(Date.now() - t0 < 30000);
});
