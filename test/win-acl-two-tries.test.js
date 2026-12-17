'use strict';
require('./tmp-dirs');
// lib/win-acl.js: a read of access lists that took over its bound is tried once more, both tries within that one bound
// (4 s, then the 6 s left). Only a read, and only after a timeout; a process's first run keeps its 20 s in one piece. A run
// that writes is never made twice. With an injected run; runs everywhere.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const winAcl = require('../lib/win-acl');
const {makeBounds, FIRST_BOUND_MS, BOUND_MS, READ_TRIES_MS} = winAcl;

const timedOut = () => Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {code: 'ETIMEDOUT'});
const ACL = '{"user":"S-1-5-21-9","owner":"S-1-5-21-9","rules":[]}';
// a process past its first run; answers: what each run in turn does (an error thrown, a text returned)
function rig(answers, {first = false} = {}) {
  const bounds = makeBounds();
  if (!first) bounds.ended();
  const seen = [];
  const exec = (file, args, opts) => { const a = answers[seen.length]; seen.push(opts.timeout); if (a instanceof Error) throw a; return a; };
  return {seen, opts: {exec, bounds}};
}

test('the two tries fill the one bound, never more', () => {
  assert.deepStrictEqual(READ_TRIES_MS, [4000, 6000]);
  assert.strictEqual(READ_TRIES_MS.reduce((a, b) => a + b), BOUND_MS);
});

test('a read that timed out is tried once more, and its answer is the second try\'s', () => {
  const r = rig([timedOut(), ACL]);
  assert.strictEqual(winAcl.fileAcl('/x', r.opts).owner, 'S-1-5-21-9');
  assert.deepStrictEqual(r.seen, [4000, 6000]);
  const many = rig([timedOut(), `[${ACL},${ACL}]`]);
  assert.strictEqual(winAcl.fileAcls(['/x', '/y'], many.opts).length, 2);
  assert.deepStrictEqual(many.seen, [4000, 6000]);
});

test('a read that answers is made once', () => {
  const r = rig([ACL]);
  winAcl.fileAcl('/x', r.opts);
  assert.deepStrictEqual(r.seen, [4000]);
});

test('two timeouts are refused as a timeout, with no third try', () => {
  const r = rig([timedOut(), timedOut(), ACL]);
  assert.throws(() => winAcl.fileAcl('/x', r.opts), (e) => e.code === 'ETIMEDOUT' && e.tries === 2);
  assert.deepStrictEqual(r.seen, [4000, 6000]);
});

// (once: a caller whose time is nearly up, as a session after its first read, makes only the first of the two tries, and
// its error says it had one)
test('a read asked once makes only the first try, and its timeout says it had one', () => {
  const r = rig([timedOut(), ACL]);
  assert.throws(() => winAcl.fileAcl('/x', {...r.opts, once: true}), (e) => e.code === 'ETIMEDOUT' && e.tries === 1);
  assert.deepStrictEqual(r.seen, [4000]);
  const answered = rig([ACL]);
  assert.strictEqual(winAcl.fileAcl('/x', {...answered.opts, once: true}).owner, 'S-1-5-21-9');
  assert.deepStrictEqual(answered.seen, [4000]);
});

test('any other failure is refused at once', () => {
  const r = rig([Object.assign(new Error('Command failed'), {status: 1}), ACL]);
  assert.throws(() => winAcl.fileAcl('/x', r.opts), /Command failed/);
  assert.deepStrictEqual(r.seen, [4000]);
});

test('a process\'s first run keeps its whole bound in one piece, and is not tried again', () => {
  const r = rig([timedOut(), ACL], {first: true});
  assert.throws(() => winAcl.fileAcl('/x', r.opts), (e) => e.code === 'ETIMEDOUT');
  assert.deepStrictEqual(r.seen, [FIRST_BOUND_MS]);
  assert.strictEqual(winAcl.fileAcl('/x', r.opts).owner, 'S-1-5-21-9', 'the next read');
  assert.deepStrictEqual(r.seen, [FIRST_BOUND_MS, 4000]);
});

test('a run that writes, or any run not said to be a read, is made once with the whole bound', () => {
  const r = rig([timedOut(), 'ok']);
  assert.throws(() => winAcl.runPowershell('x', {}, '', r.opts), (e) => e.code === 'ETIMEDOUT');
  assert.deepStrictEqual(r.seen, [BOUND_MS]);
  const dirs = rig([timedOut(), `[${ACL}]`]);
  assert.throws(() => winAcl.makePrivateDirs(['/x'], ['/x'], dirs.opts), (e) => e.code === 'ETIMEDOUT');
  assert.deepStrictEqual(dirs.seen, [BOUND_MS]);
});

test('the read of several paths at once, each answered apart, has the two tries too', () => {
  const file = path.resolve('/x');
  const lstat = () => ({isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false});
  const r = rig([timedOut(), `[${ACL}]`]);
  const read = winAcl.prefetch([file], {lstat, single: () => assert.fail('no single read'), ...r.opts});
  assert.strictEqual(read(file).owner, 'S-1-5-21-9');
  assert.deepStrictEqual(r.seen, [4000, 6000]);
});
