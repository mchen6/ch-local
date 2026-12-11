'use strict';
require('./tmp-dirs');
// The test runner warms PowerShell once on Windows before its first test
// file starts (scripts/warm-powershell.js): a fresh CI runner's first
// PowerShell run is slow, and with several files starting at once it could
// pass the product's own 10 s bound. Only the test runner is warmed; the
// product's bound and its refusal are unchanged. Runs everywhere, with an
// injected PowerShell run and platform.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {warmPowershell, warmThen, WARM_SCRIPT, WARM_TIMEOUT_MS} = require('../scripts/warm-powershell');
const winAcl = require('../lib/win-acl');

const recorder = () => {
  const order = [];
  const calls = [];
  const run = (file, args, opts) => { order.push('warm'); calls.push({file, args, opts}); return Promise.resolve(); };
  const start = () => { order.push('first file'); return Promise.resolve(); };
  return {order, calls, run, start};
};

test('on Windows: PowerShell is warmed once, before the first file starts', async() => {
  const r = recorder();
  await warmThen(r.start, {platform: 'win32', run: r.run, log: () => {}});
  assert.deepStrictEqual(r.order, ['warm', 'first file']);
  assert.strictEqual(r.calls.length, 1);
  assert.strictEqual(r.calls[0].file, winAcl.powershellPath());
  assert.deepStrictEqual(r.calls[0].args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WARM_SCRIPT]);
  assert.strictEqual(r.calls[0].opts.timeout, WARM_TIMEOUT_MS);
  // the product's own way of running it (lib/win-acl.js runPowershell): System32, only SystemRoot and windir
  const root = winAcl.windowsDir();
  assert.strictEqual(r.calls[0].opts.cwd, path.win32.join(root, 'System32'));
  assert.deepStrictEqual(r.calls[0].opts.env, {SystemRoot: root, windir: root});
});

test('elsewhere: no PowerShell run, and the first file starts as before', async() => {
  for (const platform of ['linux', 'darwin']) {
    const r = recorder();
    await warmThen(r.start, {platform, run: r.run, log: () => {}});
    assert.deepStrictEqual(r.order, ['first file'], platform);
  }
});

test('a warm-up that fails or times out is said, and the files still start', async() => {
  for (const err of [new Error('spawn failed'), Object.assign(new Error('timed out'), {code: 'ETIMEDOUT'})]) {
    const order = [];
    const said = [];
    await warmThen(() => { order.push('first file'); }, {platform: 'win32', run: () => Promise.reject(err), log: (l) => said.push(l)});
    assert.deepStrictEqual(order, ['first file']);
    assert.strictEqual(said.length, 1);
    assert.ok(said[0].startsWith('(warming PowerShell before the tests failed after '), said[0]);
  }
});

test('its elapsed time is one line of the log, to 0.1 s, whether it ran or failed', async() => {
  const clock = (ms) => { let t = 1000; return () => { const v = t; t += ms; return v; }; };
  const ok = [];
  await warmPowershell({platform: 'win32', run: () => Promise.resolve(), log: (l) => ok.push(l), now: clock(4830)});
  assert.deepStrictEqual(ok, ['(PowerShell warmed before the tests in 4.8 s)']);
  const failed = [];
  const err = Object.assign(new Error('timed out'), {code: 'ETIMEDOUT'});
  await warmPowershell({platform: 'win32', run: () => Promise.reject(err), log: (l) => failed.push(l), now: clock(120000)});
  assert.deepStrictEqual(failed, ['(warming PowerShell before the tests failed after 120.0 s: ETIMEDOUT; the tests run as they are)']);
  // execFile's own bound: the child killed, no code; a non-zero exit: its code; a message: its first line only
  const killed = Object.assign(new Error('Command failed: powershell.exe\nmore'), {killed: true, signal: 'SIGTERM', code: null});
  const exited = Object.assign(new Error('Command failed: powershell.exe\nmore'), {killed: false, code: 1});
  const plain = new Error('first line\nsecond line');
  for (const [e, why] of [[killed, 'ETIMEDOUT'], [exited, '1'], [plain, 'first line']]) {
    const said = [];
    await warmPowershell({platform: 'win32', run: () => Promise.reject(e), log: (l) => said.push(l), now: clock(0)});
    assert.deepStrictEqual(said, [`(warming PowerShell before the tests failed after 0.0 s: ${why}; the tests run as they are)`]);
  }
});

test('a SystemRoot that is not a drive path is said, never thrown, and the files still start', async() => {
  const saved = {SystemRoot: process.env.SystemRoot, windir: process.env.windir};
  process.env.SystemRoot = 'not a drive path';
  try {
    const order = [];
    const said = [];
    await warmThen(() => { order.push('first file'); }, {platform: 'win32', run: () => { order.push('warm'); return Promise.resolve(); }, log: (l) => said.push(l)});
    assert.deepStrictEqual(order, ['first file']);
    assert.ok(said.length === 1 && said[0].startsWith('(warming PowerShell before the tests failed after '), said[0]);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('the warm-up script calls no cmdlet: pure .NET, as the product\'s scripts are', () => {
  assert.ok(!/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/.test(WARM_SCRIPT), WARM_SCRIPT);
});

test('warmPowershell says whether it ran', async() => {
  const r = recorder();
  assert.strictEqual(await warmPowershell({platform: 'win32', run: r.run, log: () => {}}), true);
  assert.strictEqual(await warmPowershell({platform: 'linux', run: r.run, log: () => {}}), false);
  assert.strictEqual(r.calls.length, 1);
});

test('the runner and the upgrade chain both warm first', () => {
  const runner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'test.js'), 'utf8');
  assert.ok(/^warmThen\(main\);$/m.test(runner) && !/^main\(\);$/m.test(runner), 'scripts/test.js starts its files through warmThen');
  const chain = fs.readFileSync(path.join(__dirname, 'upgrade-chain.test.js'), 'utf8');
  assert.ok(/^test\.before\(\(\) => warmPowershell\(\)\);$/m.test(chain), 'upgrade-chain.test.js warms in a top-level before()');
});

test('on Windows, for real: the warm-up answers, and says so (an open stdin would hold it to its bound)', {skip: process.platform !== 'win32' && 'PowerShell runs on Windows only'}, async() => {
  const said = [];
  assert.strictEqual(await warmPowershell({log: (l) => said.push(l)}), true);
  assert.strictEqual(said.length, 1);
  assert.ok(said[0].startsWith('(PowerShell warmed before the tests in '), said[0]);
});
