'use strict';
require('./tmp-dirs');
// What an apply does when the settings lock is refused (lib/in-place.js
// recheckAfter), on every system: held, looked at again in 250 ms; a name
// being deleted on Windows, at the delay so far, doubling to 30 s, in the
// lock's own words; anything else is not looked at again before the next
// watcher event, and says start's words with its code, the same every time,
// so the notice is told once (never a random temp file's name).
const test = require('node:test');
const assert = require('node:assert');
const {recheckAfter} = require('../lib/in-place');

const pending = (message) => Object.assign(new Error(message), {code: 'EPERM', lockPending: true});

test('held: again in 250 ms, the back-off started over, nothing said of its own', () => {
  assert.deepStrictEqual(recheckAfter(Object.assign(new Error('busy'), {code: 'SETTINGS_BUSY'}), 4000), {delay: 250, next: 250, said: null});
});

test('a name being deleted: at the delay so far, doubling to 30 s, in the lock\'s words', () => {
  const said = 'EPERM: the settings lock C:\\home\\settings.lock could not be taken';
  assert.deepStrictEqual(recheckAfter(pending(said), 250), {delay: 250, next: 500, said});
  assert.deepStrictEqual(recheckAfter(pending(said), 20000), {delay: 20000, next: 30000, said});
  assert.deepStrictEqual(recheckAfter(pending(said), 30000), {delay: 30000, next: 30000, said});
});

test('any other error: no recheck of its own, start\'s words with its code, the same at every apply', () => {
  const full = Object.assign(new Error("ENOSPC: no space left on device, open '/home/u/.countinghouse/settings.lock.123.4f2a.tmp'"), {code: 'ENOSPC'});
  const again = Object.assign(new Error("ENOSPC: no space left on device, open '/home/u/.countinghouse/settings.lock.123.9c1b.tmp'"), {code: 'ENOSPC'});
  const a = recheckAfter(full, 500);
  assert.deepStrictEqual(a, {delay: null, next: 500, said: 'could not compare the settings with their history (ENOSPC)'});
  assert.strictEqual(recheckAfter(again, 500).said, a.said, 'the same words whatever temp file it names');
  // (no code at all: still words that do not change)
  assert.strictEqual(recheckAfter(new Error('odd'), 250).said, 'could not compare the settings with their history (an error)');
});
