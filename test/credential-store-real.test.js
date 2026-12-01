'use strict';
require('./tmp-dirs');
// lib/credential-store.js: the store resolves its home by the kernel's real path (realpathSync.native: a short or
// differently cased spelling on Windows names the same file), and the file's removal (the last credential unbound) is
// made as a write is: through the real path, the home and the folder checked again just before.
const test = require('node:test');
require('./keep-alive');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/credential-store');
const {tmp} = require('./fake-io');
const POSIX = {skip: process.platform === 'win32' && 'POSIX modes'};

test('the store resolves a path only by the kernel\'s real path (realpathSync.native), never the JS one', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'credential-store.js'), 'utf8');
  const plain = src.split('\n').filter((l) => /realpathSync\(/.test(l) && !/realpathSync\.native\(/.test(l));
  assert.deepStrictEqual(plain, []);
});

test('the removal: through a home reached by a link, the real file goes; a folder opened since is refused, the file kept', POSIX, () => {
  const h = fs.realpathSync.native(tmp('ch-credreal-'));
  fs.chmodSync(h, 0o700);
  const dir = path.join(h, 'credentials');
  fs.mkdirSync(dir, {mode: 0o700});
  const file = path.join(dir, 'credentials.json');
  fs.writeFileSync(file, '{}', {mode: 0o600});
  // (a folder opened to others since the read: refused, nothing removed)
  fs.chmodSync(dir, 0o775);
  assert.throws(() => store.removeChecked(h), (e) => e instanceof store.StoreProblem && /open to others/.test(e.message));
  assert.ok(fs.existsSync(file), 'kept');
  fs.chmodSync(dir, 0o700);
  // (a home reached by a link: the real one's file goes)
  const link = `${h}-link`;
  fs.symlinkSync(h, link);
  try {
    store.removeChecked(link);
    assert.strictEqual(fs.existsSync(file), false, 'removed');
  } finally { fs.rmSync(link, {force: true}); }
  // (no folder at all: nothing to remove, no error)
  fs.rmSync(dir, {recursive: true, force: true});
  store.removeChecked(h);
});
