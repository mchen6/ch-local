'use strict';
// For test/start-home-check-timeout.test.js, loaded with --require before ch-local, or in the test's own process: Windows'
// read of the home's access list takes over its bound, once, in the next check of the home, on any system. The answer is
// lib/home.js's own for such a read, never one written here.
const home = require('../lib/home');

const real = home.homeOpenProblem;
const late = () => { throw Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {code: 'ETIMEDOUT'}); };
let calls = 0;
const arm = () => { calls = 0; home.homeOpenProblem = (dir, ...rest) => (++calls === 1 ? real(dir, {platform: 'win32', fileAcl: late}) : real(dir, ...rest)); };
arm();
module.exports = {arm, calls: () => calls, restore: () => { home.homeOpenProblem = real; }};
