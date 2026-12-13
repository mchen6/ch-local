'use strict';
require('./tmp-dirs');
// `ch-local status` after an upgrade that changed the session protocol: a client session opened before it keeps its old
// shim, whose attach the shared runtime refuses and counts (countinghouse's <run dir>/protocol-refusals.json, refusals
// never sessions), and a shared runtime still on an older release than the one installed. Business's words, passed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {layout} = require('../lib/home');
const {chLocal} = require('../lib/command-line');
const {installedHome} = require('./install-helpers');
const {editHome} = require('./store-helpers');
const {status} = require('../lib/packs-command');

function setup({shim = true} = {}) {
  const home = fs.realpathSync.native(tmp('ch-status-sessions-'));
  fs.chmodSync(home, 0o700);
  installedHome(home, ['ci-failure-triage'], {runtime: {countinghouse: '1.1.0'}});
  if (shim) editHome(home, (r) => ({...r, shim: {package: '@countinghouse/ch-shim-test', version: '0.6.0'}}));
  // (the run directory as the daemon makes it, private on every platform)
  const made = require('../lib/daemon').ensureRunDir(home);
  assert.ok(made.runDir != null, made.problem);
  return {home, runDir: made.runDir, where: layout({COUNTINGHOUSE_HOME: home})};
}
const statusOf = async (home) => {
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home, TZ: 'UTC'}}), {alive: () => false, hostname: 'box-1'});
  assert.strictEqual(await status({}, io), 0, io.err);
  return io.out;
};
const writeRefusals = (runDir, last, count = 7) => fs.writeFileSync(path.join(runDir, 'protocol-refusals.json'),
  JSON.stringify({v: 1, count, first: new Date(last - 60000).toISOString(), last: new Date(last).toISOString()}) + '\n', {mode: 0o600});
const STILL_TRYING = /^a client session started before the last upgrade is still trying to connect \(last at (.*)\): restart that client, or reconnect its countinghouse server \(in Claude Code, \/mcp\)$/m;

test('a refusal in the last 10 minutes: status says a client session is still trying, when it last did, and never a number', async () => {
  const {home, runDir} = setup();
  const last = Date.now() - 60000;
  writeRefusals(runDir, last, 4242);
  const out = await statusOf(home);
  const m = STILL_TRYING.exec(out);
  assert.ok(m != null, out);
  assert.strictEqual(m[1], new Date(Math.floor(last / 1000) * 1000).toISOString().replace(/\.000Z$/, '+00:00'));
  assert.ok(!out.includes('4242'), 'never a count');
});

test('the last refusal over 10 minutes ago, a file not of the shape, or none: no line', async () => {
  const {home, runDir} = setup();
  assert.doesNotMatch(await statusOf(home), /still trying to connect/);
  writeRefusals(runDir, Date.now() - 11 * 60000);
  assert.doesNotMatch(await statusOf(home), /still trying to connect/);
  fs.writeFileSync(path.join(runDir, 'protocol-refusals.json'), JSON.stringify({v: 2, count: 1, last: new Date().toISOString()}), {mode: 0o600});
  assert.doesNotMatch(await statusOf(home), /still trying to connect/);
  fs.writeFileSync(path.join(runDir, 'protocol-refusals.json'), 'not json', {mode: 0o600});
  assert.doesNotMatch(await statusOf(home), /still trying to connect/);
});

test('a refusal while no shim is recorded (set aside since): still said, the refusing runtime may still run', async () => {
  const {home, runDir} = setup({shim: false});
  writeRefusals(runDir, Date.now() - 1000);
  assert.match(await statusOf(home), STILL_TRYING);
});

test('the shared runtime serving an older countinghouse than the installed one: restart it, then reconnect', async () => {
  const {home, where} = setup();
  const OLDER = `countinghouse's runtime is an older release than this session: restart the shared runtime (\`${chLocal(where, 'restart')}\`), then reconnect`;
  const d = require('../lib/daemon');
  const real = d.daemonServing;
  try {
    d.daemonServing = async() => ({serving: true, pid: 4242, by: 'socket', runtimeVersion: '1.0.0'});
    assert.ok((await statusOf(home)).includes(`\n${OLDER}\n`), 'older: said');
    d.daemonServing = async() => ({serving: true, pid: 4242, by: 'pid', runtimeVersion: '1.0.0'});
    assert.ok((await statusOf(home)).includes(`\n${OLDER}\n`), 'restarting, still older: said');
    d.daemonServing = async() => ({serving: true, pid: 4242, by: 'socket', runtimeVersion: '1.1.0'});
    assert.ok(!(await statusOf(home)).includes(OLDER), 'the same release: not said');
    d.daemonServing = async() => ({serving: true, pid: 4242, by: 'socket', runtimeVersion: '1.2.0'});
    assert.ok(!(await statusOf(home)).includes(OLDER), 'a newer one: not said (not this line\'s case)');
    d.daemonServing = async() => ({serving: true, pid: 4242, by: 'socket', runtimeVersion: 'unknown'});
    assert.ok(!(await statusOf(home)).includes(OLDER), 'a version not known: not guessed');
    d.daemonServing = async() => ({serving: false, pid: 4242, runtimeVersion: '1.0.0'});
    assert.ok(!(await statusOf(home)).includes(OLDER), 'not running: nothing to restart');
  } finally {
    d.daemonServing = real;
  }
});

test('daemonServing names the countinghouse and ch-local versions daemon.json records', async () => {
  const {home, runDir} = setup();
  fs.writeFileSync(path.join(runDir, 'daemon.json'), JSON.stringify({pid: process.pid, socket: path.join(runDir, 'none.sock'), runtimeVersion: '1.0.0', daemonVersion: '1.0.3'}), {mode: 0o600});
  fs.writeFileSync(path.join(runDir, 'secret'), require('node:crypto').randomBytes(32).toString('hex') + '\n', {mode: 0o600});
  // (its socket proves the secret, or only its pid lives; the proof injected, as Windows' is)
  for (const [by, proves] of [['socket', true], ['pid', false]]) {
    const s = await require('../lib/daemon').daemonServing(home, {alive: () => true, platform: 'win32', probePipe: async () => proves});
    assert.deepStrictEqual(s, {serving: true, pid: process.pid, by, runtimeVersion: '1.0.0', daemonVersion: '1.0.3'});
  }
});
