'use strict';
require('./tmp-dirs');
// start's check of the home's access list, its read past its bound (Windows: a PowerShell run that hangs): nothing is
// started, for the shared runtime and for a session's own, and what each then shows. As it is today: the shared one's
// reason is only in the daemon's log, and restart says that the runtime never listened.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {tmpHome, daemonIo, runDirOf, stopLeftDaemons} = require('./daemon-fakes');

const PRELOAD = path.join(__dirname, 'home-check-timeout-preload.js');
const CLI = path.join(__dirname, '..', 'bin', 'ch-local.js');
// (the words for a home anyone could change, though only the time ran out)
const WHY = /'s access list could not be read \(ETIMEDOUT\), so another user could change what runs from it; nothing was started/;
test.afterEach(stopLeftDaemons);

test('the shared runtime: the daemon gives up at once as never-listened, with no runtime begun; the reason is in its log only', async() => {
  const home = tmpHome();
  const preload = require(PRELOAD);
  preload.arm();
  try {
    const io = daemonIo(home);
    io.spawn = () => assert.fail('no runtime is begun');
    // (the real start: no run is injected)
    assert.strictEqual(await require('../lib/daemon').daemon({home}, io), 1, io.err);
    assert.strictEqual(preload.calls(), 1);
    assert.match(io.err, WHY);
    assert.match(io.err, /the runtime ended before it listened \(exit 2\)/);
    const failed = JSON.parse(fs.readFileSync(path.join(runDirOf(home), 'failed.json'), 'utf8'));
    assert.deepStrictEqual([failed.reason, failed.exit], ['never-listened', 2]);
    assert.strictEqual(require('../lib/restart-command').readFailed(runDirOf(home)), 'it never listened', 'what restart says of it');
  } finally {
    preload.restore();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// What a client has of it: no answer to its initialize, the process gone with 2, the reason on its stderr.
// The shim's hand-over, once the shared runtime has failed (its stdout and stderr are the client's); and before any of
// it, the same check in what a client's entry runs, where neither the shim nor an own runtime is then tried
// (lib/session.js called as the home's launcher does, which only an installed home has).
const SESSION = `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'session.js'))}).session({home: process.argv[1]}, {env: process.env, platform: process.platform, homedir: require('node:os').homedir,
  execve: () => { throw new Error('the shim is run'); }, shimSpawn: () => { throw new Error('the shim is run'); }}).then((code) => { process.exitCode = code; })`;
for (const [what, args] of [['by the shim\'s hand-over', (home) => [CLI, 'start', '--stdio', '--own-runtime', '--home', home]], ['by a client\'s entry, before the shim', (home) => ['-e', SESSION, home]]]) {
  test(`a session, ${what}: the client gets no answer, and the reason on stderr only`, async() => {
    const home = tmpHome();
    try {
      const child = spawn(process.execPath, ['--require', PRELOAD, ...args(home)], {cwd: home, stdio: ['pipe', 'pipe', 'pipe']});
      const got = {stdout: '', stderr: ''};
      for (const name of ['stdout', 'stderr']) child[name].on('data', (d) => { got[name] += d; });
      child.stdin.on('error', () => { /* it ended first */ });
      child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'a-client', version: '1'}}})}\n`);
      const code = await new Promise((resolve) => child.on('close', resolve));
      assert.deepStrictEqual([code, got.stdout], [2, ''], got.stderr);
      assert.match(got.stderr, WHY);
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  });
}
