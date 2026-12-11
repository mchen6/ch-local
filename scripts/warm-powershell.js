'use strict';
// The test runner's PowerShell warm-up (Windows only). A fresh CI runner's
// first PowerShell run is much slower than the next, and with several test
// files starting at once a file's first access-list read could
// pass the product's own 10 s bound (lib/win-acl.js) and be refused. One run
// here, before any file starts, takes that cost on its own, under a bound of
// its own. Only the TEST runner is warmed: the product's bound and its
// refusal of a read that times out are unchanged. A warm-up that fails is
// said and the tests run as they would have. Either way its elapsed time is
// one line of the log (CI diagnostics: how slow a cold first run is).
const path = require('node:path');
const {execFile} = require('node:child_process');
const winAcl = require('../lib/win-acl');

// pure .NET, no cmdlet (lib/win-acl.js says why: a cmdlet rebuilds the
// module analysis cache): loads the host and the access-list classes the
// product's scripts use
const WARM_SCRIPT = '[void][System.IO.Directory]::GetAccessControl([System.IO.Path]::GetTempPath())';
const WARM_TIMEOUT_MS = 120 * 1000;

// its stdin ended at once, as the product's runs end theirs (PowerShell with
// an open stdin pipe waits on it)
const runFile = (file, args, opts) => new Promise((resolve, reject) => {
  const child = execFile(file, args, opts, (err) => (err != null ? reject(err) : resolve()));
  if (child.stdin != null) {
    child.stdin.on('error', () => { /* it ended first: its exit says why */ });
    child.stdin.end();
  }
});

// -> Promise of whether it ran (Windows only); never rejects
async function warmPowershell({platform = process.platform, run = runFile, log = (l) => process.stderr.write(l + '\n'), now = Date.now} = {}) {
  if (platform !== 'win32') return false;
  const began = now();
  const took = () => `${((now() - began) / 1000).toFixed(1)} s`;
  try {
    // as lib/win-acl.js runPowershell runs it: in System32, with only
    // SystemRoot and windir, so the warmed path is the product's
    const root = winAcl.windowsDir();
    await run(winAcl.powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WARM_SCRIPT],
      {cwd: path.win32.join(root, 'System32'), env: {SystemRoot: root, windir: root}, timeout: WARM_TIMEOUT_MS, windowsHide: true});
    log(`(PowerShell warmed before the tests in ${took()})`);
  } catch (err) {
    // (execFile's bound kills the child: killed, no code)
    const why = err.killed === true ? 'ETIMEDOUT' : err.code != null ? String(err.code) : String(err.message).split('\n')[0];
    log(`(warming PowerShell before the tests failed after ${took()}: ${why}; the tests run as they are)`);
  }
  return true;
}

// the warm-up, then start (the runner's main)
async function warmThen(start, opts) {
  await warmPowershell(opts);
  return start();
}

module.exports = {warmPowershell, warmThen, WARM_SCRIPT, WARM_TIMEOUT_MS};
