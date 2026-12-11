'use strict';
require('./tmp-dirs');
// lib/win-acl.js: a process's first PowerShell run is slower than the next
// (a cold start of PowerShell itself), so a run that starts before any has
// ended is bounded by FIRST_BOUND_MS; every run after that by BOUND_MS. The
// check is never skipped, and a run that outlasts its bound is refused as before.
// Both the synchronous and the asynchronous run, with an injected run and
// timer; runs everywhere.
const test = require('node:test');
const assert = require('node:assert');
const {EventEmitter} = require('node:events');
const winAcl = require('../lib/win-acl');
const {makeBounds, FIRST_BOUND_MS, BOUND_MS} = winAcl;

const timedOut = () => Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {code: 'ETIMEDOUT'});

test('the bounds: the first a cold start\'s, every later one 10 s', () => {
  assert.strictEqual(FIRST_BOUND_MS, 20000);
  assert.strictEqual(BOUND_MS, 10000);
});

test('the first bound stays under the daemon\'s cold-start budget, with room for the rest of its boot', () => {
  const {COLD_READY_MS} = require('../lib/daemon');
  assert.ok(Number.isInteger(COLD_READY_MS), 'lib/daemon.js exports COLD_READY_MS');
  assert.ok(FIRST_BOUND_MS <= COLD_READY_MS - 5000, `${FIRST_BOUND_MS} <= ${COLD_READY_MS} - 5000`);
});

test('synchronous: the first run gets the first bound, the next 10 s', () => {
  const bounds = makeBounds();
  const seen = [];
  const exec = (file, args, opts) => { seen.push(opts.timeout); return 'ok'; };
  assert.strictEqual(winAcl.runPowershell('x', {}, '', {exec, bounds}), 'ok');
  assert.strictEqual(winAcl.runPowershell('x', {}, '', {exec, bounds}), 'ok');
  assert.deepStrictEqual(seen, [FIRST_BOUND_MS, BOUND_MS]);
});

test('synchronous: a first run that outlasts its bound is still refused, and the next run gets 10 s', () => {
  const bounds = makeBounds();
  const seen = [];
  const exec = (file, args, opts) => { seen.push(opts.timeout); if (seen.length === 1) throw timedOut(); return 'ok'; };
  assert.throws(() => winAcl.runPowershell('x', {}, '', {exec, bounds}), (e) => e.code === 'ETIMEDOUT');
  assert.strictEqual(winAcl.runPowershell('x', {}, '', {exec, bounds}), 'ok');
  assert.deepStrictEqual(seen, [FIRST_BOUND_MS, BOUND_MS]);
});

// a child that answers only when told, and a timer that fires only when told
const fakeChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.kill = () => { child.killed = true; };
  return child;
};
const asyncRig = () => {
  const children = [];
  const timers = [];
  const spawn = () => { const c = fakeChild(); children.push(c); return c; };
  const setTimer = (fn, ms) => { const t = {fn, ms, cleared: false}; timers.push(t); return t; };
  const clearTimer = (t) => { if (t != null) t.cleared = true; };
  return {children, timers, opts: {spawn, setTimer, clearTimer}};
};
const answer = (child, out) => { child.stdout.emit('data', out); child.emit('close', 0); };

test('asynchronous: the first run gets the first bound, the next 10 s', async() => {
  const bounds = makeBounds();
  const r = asyncRig();
  const first = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  answer(r.children[0], 'one');
  assert.strictEqual(await first, 'one');
  const second = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  answer(r.children[1], 'two');
  assert.strictEqual(await second, 'two');
  assert.deepStrictEqual(r.timers.map((t) => t.ms), [FIRST_BOUND_MS, BOUND_MS]);
});

test('asynchronous: runs that start while the first has not ended all get the first bound', async() => {
  const bounds = makeBounds();
  const r = asyncRig();
  const a = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  const b = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  answer(r.children[0], 'a');
  answer(r.children[1], 'b');
  assert.deepStrictEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.deepStrictEqual(r.timers.map((t) => t.ms), [FIRST_BOUND_MS, FIRST_BOUND_MS]);
});

test('asynchronous: a first run that outlasts its bound is still refused, killed, and the next run gets 10 s', async() => {
  const bounds = makeBounds();
  const r = asyncRig();
  const first = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  r.timers[0].fn();
  await assert.rejects(first, /^Error: powershell did not answer within 20 s$/);
  assert.strictEqual(r.children[0].killed, true);
  const second = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  r.timers[1].fn();
  await assert.rejects(second, /^Error: powershell did not answer within 10 s$/);
  assert.deepStrictEqual(r.timers.map((t) => t.ms), [FIRST_BOUND_MS, BOUND_MS]);
});

test('the synchronous and asynchronous runs share one process\'s bounds', async() => {
  const bounds = makeBounds();
  const seen = [];
  winAcl.runPowershell('x', {}, '', {exec: (f, a, opts) => { seen.push(opts.timeout); return ''; }, bounds});
  const r = asyncRig();
  const p = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  answer(r.children[0], '');
  await p;
  assert.deepStrictEqual([...seen, ...r.timers.map((t) => t.ms)], [FIRST_BOUND_MS, BOUND_MS]);
});

test('asynchronous: a spawn that throws rejects with its own error, and ends the first run', async() => {
  const bounds = makeBounds();
  const r = asyncRig();
  const failed = Object.assign(new Error('spawn powershell.exe ENOENT'), {code: 'ENOENT'});
  await assert.rejects(winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts, {spawn: () => { throw failed; }})), (e) => e === failed);
  const next = winAcl.runPowershellAsync('x', {}, '', Object.assign({bounds}, r.opts));
  answer(r.children[0], '');
  await next;
  assert.deepStrictEqual(r.timers.map((t) => t.ms), [BOUND_MS]);
});
