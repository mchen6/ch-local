'use strict';
require('./tmp-dirs');
// The start-in-place tests' shared installs (test/in-place-helpers.js): one that fails names the install's own error in
// the assertion, so a run's log says why.
const test = require('node:test');
const assert = require('node:assert');
// (the npm stub answers as an npm that failed; set before in-place-helpers takes it)
const helpers = require('./install-helpers');
helpers.npm = () => async () => ({status: 1, stdout: '', stderr: 'npm error the test\'s own failure'});
const {running, twoWithout} = require('./in-place-helpers');

for (const [name, run] of [['running', () => running()], ['twoWithout', () => twoWithout()]]) {
  test(`${name}: an install that fails says why`, async () => {
    await assert.rejects(run(), (e) => {
      assert.strictEqual(e.code, 'ERR_ASSERTION');
      assert.strictEqual(e.actual, 1);
      assert.match(e.message, /the test's own failure/);
      return true;
    });
  });
}
