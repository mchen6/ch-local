'use strict';
require('./tmp-dirs');
// `ch-local restart` where no pack is installed: a shared runtime can't start there, so none is started. One that runs is
// asked to restart as any is, whatever it has open: what it took at its start (its sandbox, its certificates) ends with it
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {ensureRunDir} = require('../lib/daemon');
const {layout} = require('../lib/home');
const {hintCommand} = require('../lib/command-line');
const requests = require('../lib/daemon-requests');
const {restart} = require('../lib/restart-command');
const {removePack} = require('../lib/packs-command');
const {writeOwnRecord} = require('../lib/own-record');
const {writeHome} = require('./store-helpers');
const {until, bindAccess} = require('./in-place-helpers');

const PACK = {'ci-failure-triage': {'@countinghouse/ch-pack-ci-failure-triage': '1.0.0'}};
const LOADED = {'@countinghouse/ch-pack-ci-failure-triage': '1.0.0', '@countinghouse/ch-step-redact': '0.2.0'};
const DAEMON = 4242;
// (neither of the two lines of a home with nothing installed)
const NEITHER = /nothing to restart|no pack is installed|until a pack is installed/;
const SERVING = {pid: DAEMON, socket: 'the-socket', runtimeVersion: '1.0.0', daemonVersion: '1.0.3'};

// A home and what is in it: `packs` (null: no record at all), `own` (one module of the user's own; a text: own.json as it is), `run` (the shared
// runtime's run.json: its fields, a text as it is, or null for none), `serves` (a shared runtime runs). `during(ms, h)` is
// called at every wait of the command's own clock, with how long it has waited -> what the command did
async function restarted({packs = {}, own = false, run = {}, serves = true, during = () => {}, more = () => {}}, t) {
  const home = fs.realpathSync.native(tmp('ch-no-pack-'));
  fs.chmodSync(home, 0o700);
  const {runDir} = ensureRunDir(home);
  const where = layout({COUNTINGHOUSE_HOME: home});
  const put = (file, value) => { fs.writeFileSync(`${file}.new`, typeof value === 'string' ? value : JSON.stringify(value), {mode: 0o600}); fs.renameSync(`${file}.new`, file); };
  const h = {
    home, where, put,
    daemonJson: path.join(runDir, 'daemon.json'),
    // (a run.json as start writes it, by the daemon's own process)
    writeRun(fields, pid = DAEMON) {
      const dir = path.join(where.run, `box-1-${pid}-0a1b2c3d`);
      fs.mkdirSync(dir, {recursive: true});
      put(path.join(dir, 'run.json'), typeof fields === 'string' ? fields
        : {host: 'box-1', pid, childPid: null, startedAt: 1, loaded: {}, mayRun: {}, shared: true, stopped: {}, ownSeen: null, ownAt: null, ...fields});
    }
  };
  if (packs != null) writeHome(home, packs);
  if (typeof own === 'string') fs.writeFileSync(where.ownRecord, own, {mode: 0o600});
  else if (own) {
    writeOwnRecord(where, {v: 1, modules: {'my-tool': {tree: 'a'.repeat(64), version: '1.0.0', friendlyName: 'my-tool', addedAt: '2026-01-01T00:00:00.000Z', from: home, calls: []}}});
  }
  fs.writeFileSync(path.join(runDir, 'secret'), `${crypto.randomBytes(32).toString('hex')}\n`, {mode: 0o600});
  if (serves) put(h.daemonJson, {...SERVING, runtimeStarted: 'r1'});
  if (run != null) h.writeRun(run);
  more(h);
  let asked = 0;
  t.mock.method(requests, 'requestRestart', async (_, o) => { asked++; o.underLock(); put(h.daemonJson, {...SERVING, runtimeStarted: 'r2'}); return true; });
  let waited = 0;
  const began = Date.now();
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {platform: 'win32', hostname: 'box-1', alive: (pid) => pid === DAEMON && !h.gone, probePipe: async () => !h.gone, restartWaitMs: 5000,
    clock: {now: () => began + waited, pause: async (ms) => { waited += ms; during(waited, h); }},
    spawned: 0, spawnDaemon: () => { io.spawned++; put(h.daemonJson, {...SERVING, runtimeStarted: 'r1'}); return DAEMON; }});
  const code = await restart({}, io);
  t.mock.restoreAll();
  return {h, io, code, asked, spawned: io.spawned, waited, line: `nothing to restart: no pack is installed; run ${hintCommand(where, 'install --pack <name>', 'win32')}`};
}
// refused: the line, nothing asked and nothing started
function refused(r, why) {
  assert.deepStrictEqual([r.code, r.asked, r.spawned, r.io.out], [1, 0, 0, ''], `${why}: ${r.io.out}${r.io.err}`);
  assert.strictEqual(r.io.err, `ch-local restart: ${r.line}\n`, why);
}
// as any restart of a running one, and never the line
function asAnyRestart(r, why) {
  assert.deepStrictEqual([r.code, r.asked, r.spawned], [0, 1, 0], `${why}: ${r.io.out}${r.io.err}`);
  assert.match(r.io.out, /^the shared runtime restarted; its sessions are asked to resume$/m, why);
  assert.doesNotMatch(r.io.out + r.io.err, NEITHER, why);
  assert.strictEqual(r.waited, 0, `${why}: at once`);
}

test('restart, no pack installed and a shared runtime that runs: a restart, at once, whatever it has open or can be told of it', async (t) => {
  for (const [c, why] of [[{}, 'nothing open'], [{packs: null}, 'no record of any pack'], [{run: {loaded: LOADED}}, 'two modules loaded'], [{run: null}, 'no run.json'], [{run: '{'}, 'not JSON']]) asAnyRestart(await restarted(c, t), why);
});

test('restart, no pack installed and own.json can\'t be read: whether there is a module of the user\'s own isn\'t known, so it is as any restart', async (t) => {
  for (const own of ['{', '{"v":2}']) {
    asAnyRestart(await restarted({own}, t), own);
    const none = await restarted({own, serves: false, run: null}, t);
    assert.deepStrictEqual([none.code, none.asked, none.spawned], [0, 0, 1], none.io.out + none.io.err);
    assert.doesNotMatch(none.io.out + none.io.err, NEITHER, own);
  }
});

test('restart, no pack installed and no shared runtime: said, and none is started', async (t) => {
  refused(await restarted({serves: false, run: null}, t), 'none runs');
  refused(await restarted({packs: null, serves: false, run: null}, t), 'none runs, and no record of any pack');
});

test('restart with a module of the user\'s own and no pack: as any restart', async (t) => {
  asAnyRestart(await restarted({own: true}, t), 'an own module and no pack');
  const none = await restarted({own: true, serves: false, run: null}, t);
  assert.deepStrictEqual([none.code, none.asked, none.spawned], [0, 0, 1], none.io.out + none.io.err);
  assert.match(none.io.out, /^the shared runtime started; /);
});

// The daemon, start, restart, settings and the packs' commands as they are, in one home; only the runtime's own process
// is a stand-in, which listens, proves the secret and takes every control request
async function lab(t, before = () => {}) {
  const {daemon} = require('../lib/daemon');
  const {daemonIo, fakeRuntime, stopLeftDaemons, runDirOf, tmpHome, ADOPT_MS} = require('./daemon-fakes');
  const {install} = require('../lib/install');
  const {addPack} = require('../lib/packs-command');
  const {release, npm} = require('./install-helpers');
  const home = tmpHome();
  const r = release();
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  const first = cmd();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, first, r.allow), 0, first.err);
  require('../lib/auto-default').markTold(home);
  bindAccess(home, 'stored');
  const where = layout({COUNTINGHOUSE_HOME: home});
  before(where);
  const runDir = runDirOf(home);
  const runtimes = [];
  const daemons = [];
  const io = daemonIo(home);
  Object.assign(io, {daemonPollMs: 30, daemonDrainMs: 60, daemonStopDrainMs: 2000, daemonBackoffMs: [0, 20, 40, 60], daemonIdleMs: 60000, daemonReadyMs: ADOPT_MS, selfVersion: '0.2.0',
    clientAncestry: Promise.resolve({lines: null, policyPresent: false}), exit: () => {}});
  // (its environment names no home, so the release that lists the home's packs is the commands')
  Object.defineProperty(io, 'release', {get: () => cmd().release});
  io.spawn = (_, args, o = {}) => {
    const socket = args[args.indexOf('--sessionSocket') + 1];
    const sandbox = args[args.indexOf('--moduleSandbox') + 1];
    const ca = o.env.NODE_EXTRA_CA_CERTS;
    const rt = {args, sandbox, certs: ca != null ? fs.readFileSync(ca, 'utf8') : null, requests: [], ended: false};
    let deliver = () => {};
    let finish;
    const exited = new Promise((resolve) => { finish = resolve; });
    rt.end = (code) => { if (rt.ended) return; rt.ended = true; rt.up.then((x) => x.close()).then(() => finish(code)); };
    if (process.platform !== 'win32') fs.rmSync(socket, {force: true});
    rt.up = fakeRuntime(runDir, socket);
    runtimes.push(rt);
    return {kill: () => rt.end(143), disconnect: () => rt.end(0), exited,
      send: (m) => { rt.requests.push(m); if (m.id !== undefined) setImmediate(() => deliver({id: m.id, ok: true})); },
      onMessage: (fn) => { deliver = fn; setImmediate(() => fn({type: 'ready'})); rt.up.then(() => { fn({type: 'listening', socket}); }); }};
  };
  const serving = () => { try { return JSON.parse(fs.readFileSync(path.join(runDir, 'daemon.json'), 'utf8')).socket != null; } catch (e) { return false; } };
  const h = {
    home, where, runDir, runtimes,
    // what a session does where none runs: it starts the daemon
    async session() { const done = daemon({home}, io); daemons.push(done); const n = runtimes.length; await until(() => runtimes.length > n && serving(), ADOPT_MS * 4); return runtimes[runtimes.length - 1]; },
    // (a command sees which processes live, as at a terminal)
    async run(what) { const c = Object.assign(cmd(), {alive: io.alive, hostname: io.hostname}); const code = await what(c); return {code, out: c.out, err: c.err}; },
    remove: () => h.run((c) => removePack({pack: 'ci-failure-triage'}, c)),
    add: () => h.run((c) => addPack({pack: 'ci-failure-triage', from: r.from}, c, r.allow)),
    set: (name, value) => h.run((c) => require('../lib/settings-command').settings({action: 'set', name, value}, c)),
    restart: () => h.run((c) => restart({}, c)),
    ended: () => daemons[daemons.length - 1],
    // the modules a runtime was started with, or asked to load since
    async has(rt, name) { await until(() => rt.args.some((a) => a.includes(name)) || rt.requests.some((m) => m.type === 'load' && m.name.includes(name))); }
  };
  t.after(async () => { stopLeftDaemons(); for (const rt of runtimes) rt.end(0); await Promise.all(daemons); fs.rmSync(home, {recursive: true, force: true}); });
  return h;
}
const TRIAGE = 'ch-pack-ci-failure-triage';
// the only pack removed while a runtime has it
async function removed(h, rt) {
  await h.has(rt, TRIAGE);
  const r = await h.remove();
  assert.strictEqual(r.code, 0, r.err);
  await until(() => rt.requests.some((m) => m.type === 'unload' && m.name.includes(TRIAGE)));
}
// restart ended the shared runtime of a home with nothing installed: the line, 1, and no runtime of any kind left
async function reallyEnded(h, rt) {
  const asked = await h.restart();
  assert.deepStrictEqual([rt.ended, h.runtimes.every((x) => x.ended)], [true, true], `the runtime from before goes on: ${asked.out}${asked.err}`);
  assert.strictEqual(asked.code, 1, asked.out + asked.err);
  assert.strictEqual(asked.err, `ch-local restart: the shared runtime stopped and won't start again until a pack is installed; run ${hintCommand(h.where, 'install --pack <name>', process.platform)}\n`);
  assert.doesNotMatch(asked.out, /the next session starts it|run their own runtimes/);
  await h.ended();
}

test('the last pack removed under audit, the sandbox set to enforce, restart, a pack added: the new pack runs under enforce', async (t) => {
  const h = await lab(t, (where) => fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {moduleSandbox: 'audit'}})));
  const one = await h.session();
  assert.strictEqual(one.sandbox, 'audit', 'premise: started under audit');
  await removed(h, one);
  const set = await h.set('moduleSandbox', 'enforce');
  assert.strictEqual(set.code, 0, set.err);
  await reallyEnded(h, one);
  const added = await h.add();
  assert.strictEqual(added.code, 0, added.err);
  assert.ok(!fs.existsSync(path.join(h.runDir, 'failed.json')), 'the next session starts one at once');
  const two = await h.session();
  await h.has(two, TRIAGE);
  assert.strictEqual(two.sandbox, require('../lib/sandbox-support').enforceAvailable(h.where, process.platform) ? 'enforce' : 'audit');
  assert.ok(!one.requests.some((m) => m.type === 'load'), 'never loaded into the one from before');
});

test('the last pack removed, only the content of the certificate file changed, restart, a pack added: the new pack runs with the new content', async (t) => {
  const [was, is] = require('node:tls').rootCertificates;
  const file = path.join(fs.realpathSync.native(tmp('ch-ca-')), 'ca.pem');
  fs.writeFileSync(file, `${was}\n`, {mode: 0o600});
  const h = await lab(t, (where) => fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: file}})));
  const one = await h.session();
  assert.ok(one.certs != null && one.certs.includes(was), 'premise: started with the file\'s content');
  await removed(h, one);
  fs.writeFileSync(file, `${is}\n`, {mode: 0o600});
  await reallyEnded(h, one);
  assert.strictEqual((await h.add()).code, 0);
  const two = await h.session();
  await h.has(two, TRIAGE);
  assert.deepStrictEqual([two.certs.includes(is), two.certs.includes(was)], [true, false]);
});

test('every pack removed, restart: it ends the shared runtime that runs, and says that none starts again until a pack is installed; once more, that there is nothing to restart', async (t) => {
  const h = await lab(t);
  const one = await h.session();
  await removed(h, one);
  await reallyEnded(h, one);
  const again = await h.restart();
  assert.deepStrictEqual([again.code, again.out, again.err], [1, '', `ch-local restart: nothing to restart: no pack is installed; run ${hintCommand(h.where, 'install --pack <name>', process.platform)}\n`]);
});

// status in the same home: what keeps the shared runtime from running there is that nothing is installed
test('status, no pack installed and no shared runtime: says that, never that it gave up or that a session starts it', async () => {
  const {status} = require('../lib/packs-command');
  const home = fs.realpathSync.native(tmp('ch-no-pack-'));
  fs.chmodSync(home, 0o700);
  const {runDir} = ensureRunDir(home);
  const where = layout({COUNTINGHOUSE_HOME: home});
  const withShim = (packs) => { writeHome(home, packs); const r = JSON.parse(fs.readFileSync(where.modulesRecord, 'utf8')); fs.writeFileSync(where.modulesRecord, JSON.stringify({...r, shim: {package: '@countinghouse/ch-shim-linux-x64', version: '1.0.0'}})); };
  const line = async () => { const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}}); await status({}, io); return /^the shared runtime: (.*)$/m.exec(io.out)[1]; };
  const gaveUp = () => fs.writeFileSync(path.join(runDir, 'failed.json'), JSON.stringify({v: 1, at: Date.now(), exit: 1, signal: null, reason: 'restarts-exhausted'}), {mode: 0o600});
  withShim({});
  assert.strictEqual(await line(), 'not running; no pack is installed');
  gaveUp();
  assert.strictEqual(await line(), 'not running; no pack is installed');
  withShim(PACK);
  if (process.platform !== 'win32') assert.match(await line(), /^gave up \(it failed 5 times in 10 minutes\); /);
  fs.rmSync(path.join(runDir, 'failed.json'));
  assert.strictEqual(await line(), 'not running; the next session starts it');
  withShim({});
  writeOwnRecord(where, {v: 1, modules: {'my-tool': {tree: 'a'.repeat(64), version: '1.0.0', friendlyName: 'my-tool', addedAt: '2026-01-01T00:00:00.000Z', from: home, calls: []}}});
  assert.strictEqual(await line(), 'not running; the next session starts it', 'an own module is started');
  fs.writeFileSync(where.ownRecord, '{');
  assert.strictEqual(await line(), 'not running; the next session starts it', 'own modules not known');
});
