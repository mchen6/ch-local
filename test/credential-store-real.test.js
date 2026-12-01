'use strict';
require('./tmp-dirs');
// lib/credential-store.js: the store resolves its home by the kernel's real path (realpathSync.native: a short or
// differently cased spelling on Windows names the same file; the JS one only where the kernel's call fails on a volume
// it can't answer for), and the file's removal (the last credential unbound) is made as a write is: through the real
// path, the home and the folder checked again, the lock last.
const test = require('node:test');
require('./keep-alive');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/credential-store');
const {tmp} = require('./fake-io');
const POSIX = {skip: process.platform === 'win32' && 'POSIX modes'};
const made = () => `t${crypto.randomBytes(12).toString('hex')}`;
const ORIGIN = 'https://api.example.invalid';

test('the store resolves a path by the kernel\'s real path; the JS one only as the fallback where that call fails', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'credential-store.js'), 'utf8');
  const calls = src.split('\n').filter((l) => /\bfs\.realpathSync\(/.test(l));
  assert.strictEqual(calls.length, 1, calls.join('\n'));
  // (the one plain call is realPath's fallback, after the kernel's)
  const fn = src.slice(src.indexOf('function realPath(p) {'));
  const end = fn.indexOf('\n}');
  assert.ok(fn.indexOf('fs.realpathSync.native(p)') < fn.indexOf('fs.realpathSync(p)') && fn.indexOf('fs.realpathSync(p)') < end);
});

const home = () => {
  const h = fs.realpathSync.native(tmp('ch-credreal-'));
  fs.chmodSync(h, 0o700);
  return h;
};
const bindOne = (h) => store.bind(h, 'my-mod', 'MY_TOKEN', {origin: ORIGIN, source: 'stored', value: made()}, {held: store.testOnlyHeld()});

test('unbinding the last credential through a home reached by a link removes the real file', POSIX, () => {
  const h = home();
  bindOne(h);
  const file = path.join(h, 'credentials', 'credentials.json');
  assert.ok(fs.existsSync(file));
  const link = `${h}-link`;
  fs.symlinkSync(h, link);
  try {
    assert.strictEqual(store.unbind(link, 'my-mod', {held: store.testOnlyHeld()}), true);
    assert.strictEqual(fs.existsSync(file), false, 'removed');
  } finally { fs.rmSync(link, {force: true}); }
});

test('the removal looks at the folder again: one opened between the read and the removal is refused, the file kept, the lock not yet checked', POSIX, () => {
  const h = home();
  bindOne(h);
  const dir = path.join(h, 'credentials');
  const file = path.join(dir, 'credentials.json');
  let checks = 0;
  const held = store.testOnlyHeld(() => { checks += 1; });
  // (the read's look at the folder is the first; the removal's the second: the folder opened just before it)
  const realLstat = fs.lstatSync;
  let looks = 0;
  fs.lstatSync = function(p, ...rest) {
    if (p === dir && ++looks === 2) fs.chmodSync(dir, 0o775);
    return realLstat.call(this, p, ...rest);
  };
  try {
    assert.throws(() => store.unbind(h, 'my-mod', {held}), (e) => e instanceof store.StoreProblem && /open to others/.test(e.message));
    assert.strictEqual(looks >= 2, true, 'looked again');
    assert.ok(fs.existsSync(file), 'kept');
    assert.strictEqual(checks, 0, 'the lock is checked last, after the folder');
  } finally {
    fs.lstatSync = realLstat;
    fs.chmodSync(dir, 0o700);
  }
});

test('a removal that fails is said as the store\'s problem, nothing changed (never a raw error)', POSIX, () => {
  const h = home();
  bindOne(h);
  const realRm = fs.rmSync;
  fs.rmSync = () => { throw Object.assign(new Error('busy'), {code: 'EBUSY'}); };
  try {
    assert.throws(() => store.unbind(h, 'my-mod', {held: store.testOnlyHeld()}), (e) => e instanceof store.StoreProblem && /could not be removed \(EBUSY\); nothing was changed/.test(e.message));
  } finally { fs.rmSync = realRm; }
});
