'use strict';
require('./tmp-dirs');
// A check of who can change the home that gets no answer in time (Windows: a PowerShell run that hangs). Nothing is
// started, installed or changed, as for a home another user could change, but it is said as what it is: no answer, never
// that someone could change the home. For the shared runtime restart says it too, from failed.json's exit (75): the file's
// shape and reasons are the released shims' own, which ignore any other.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {tmpHome, daemonIo, runDirOf, stopLeftDaemons} = require('./daemon-fakes');

const PRELOAD = path.join(__dirname, 'home-check-timeout-preload.js');
const CLI = path.join(__dirname, '..', 'bin', 'ch-local.js');
const NO_ANSWER = (home, so) => `Windows didn't answer in time when ch-local checked who can change ${home}, so ${so}. Nothing is known to be wrong with the folder. Try again; if it keeps happening, restart Windows.`;
const REPORT = (home) => `Windows didn't answer in time when ch-local checked who can change ${home}. Nothing is known to be wrong with the folder. Try again.`;
const late = () => { throw Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {code: 'ETIMEDOUT'}); };
test.afterEach(stopLeftDaemons);

test('the shared runtime: the daemon gives up at once, with no runtime begun, and restart says why', async() => {
  const home = tmpHome();
  const preload = require(PRELOAD);
  preload.arm();
  try {
    const io = daemonIo(home);
    io.spawn = () => assert.fail('no runtime is begun');
    // (the real start: no run is injected)
    assert.strictEqual(await require('../lib/daemon').daemon({home}, io), 1, io.err);
    assert.strictEqual(preload.calls(), 1);
    assert.ok(io.err.includes(`ch-local: ${NO_ANSWER(home, 'nothing was started')}\n`), io.err);
    assert.match(io.err, /the runtime ended before it listened \(exit 75\)/);
    const failed = JSON.parse(fs.readFileSync(path.join(runDirOf(home), 'failed.json'), 'utf8'));
    assert.deepStrictEqual([failed.reason, failed.exit], ['never-listened', 75]);
    const {restart, readFailed} = require('../lib/restart-command');
    assert.strictEqual(readFailed(runDirOf(home)), `Windows didn't answer in time when ch-local checked who can change ${home}`, 'what status says of it');
    // (restart clears the record and starts one, which gives up the same way: the record back as the daemon wrote it)
    const bytes = fs.readFileSync(path.join(runDirOf(home), 'failed.json'));
    fs.writeFileSync(path.join(home, 'modules.json'), '{');
    const out = {stdout: '', stderr: ''};
    const rio = {env: {COUNTINGHOUSE_HOME: home}, homedir: () => home, platform: process.platform, restartWaitMs: 5000,
      stdout: {write: (x) => { out.stdout += x; }}, stderr: {write: (x) => { out.stderr += x; }},
      spawnDaemon: () => { require('../lib/private-write').writePrivate(runDirOf(home), 'failed.json', bytes); return 1; }};
    assert.strictEqual(await restart(null, rio), 1);
    assert.strictEqual(out.stderr, `ch-local restart: ${NO_ANSWER(home, 'the shared runtime wasn\'t started')}\n`);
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
      // (bounded: a session that never ends is killed and said, never left to the runner's own limit)
      const code = await new Promise((resolve) => {
        const bound = setTimeout(() => { child.kill('SIGKILL'); resolve('did not end within 60 s'); }, 60000);
        child.on('close', (c) => { clearTimeout(bound); resolve(c); });
      });
      assert.deepStrictEqual([code, got.stdout], [2, ''], got.stderr);
      assert.ok(got.stderr.endsWith(`: ${NO_ANSWER(home, 'nothing was started')}\n`), got.stderr);
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  });
}

// Windows judges the owner first in a client's entry, by the same access list. The session's first read, of several
// paths, had a process's first bound whole (20 s): one more try of 4 s, never the two of 10 s, so the client's 30 s hold
test('a client\'s entry on Windows: the owner\'s check says the same; a first read that timed out is tried once more, for 4 s', async() => {
  const {sessionAcl, ownerProblem, ownerRefusal} = require('../lib/session');
  const home = tmpHome();
  try {
    const acl = {owner: 'S-1-5-21-9', user: 'S-1-5-21-9', otherAces: false, rules: []};
    const at = (tries, then) => {
      const seen = [];
      const w = require('../lib/win-acl');
      const real = {fileAcl: w.fileAcl, fileAcls: w.fileAcls};
      w.fileAcls = () => { seen.push('several'); throw Object.assign(new Error('late'), {code: 'ETIMEDOUT', tries}); };
      w.fileAcl = (p, opts) => { seen.push(opts); return then(); };
      try { return {why: ownerProblem(home, 'win32', {acl: sessionAcl({platform: 'win32'}, {home})}), seen}; } finally { Object.assign(w, real); }
    };
    assert.deepStrictEqual(at(1, () => acl), {why: null, seen: ['several', {once: true}]});
    const twice = at(1, late);
    assert.deepStrictEqual(twice.seen, ['several', {once: true}]);
    assert.strictEqual(ownerRefusal(home, twice.why), NO_ANSWER(home, 'nothing was started'));
    // (a read that had its two tries gets no third)
    const done = at(2, () => assert.fail('no third try'));
    assert.deepStrictEqual(done.seen, ['several']);
    assert.strictEqual(ownerRefusal(home, done.why), NO_ANSWER(home, 'nothing was started'));
    assert.strictEqual(ownerRefusal(home, 'it is owned by S-1-5-21-7, not this user'), `${home}: it is owned by S-1-5-21-7, not this user; nothing was started`);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('the plugin\'s entry, and ch-local session from outside the home: the same, before anything of the home runs', () => {
  const {homeProblem} = require('../clients/claude-code/bin/launch');
  const home = tmpHome();
  try {
    const launcher = path.join(home, 'bin', 'ch-local.js');
    fs.mkdirSync(path.dirname(launcher));
    fs.writeFileSync(launcher, '');
    assert.deepStrictEqual(homeProblem(home, launcher, {platform: 'win32', fileAcls: late}), {whole: true, problem: NO_ANSWER(home, 'nothing was started')});
    const other = homeProblem(home, launcher, {platform: 'win32', fileAcls: () => { throw Object.assign(new Error('x'), {code: 'EPOWERSHELL'}); }});
    assert.deepStrictEqual(other, {problem: `the access lists of ${home} could not be read (EPOWERSHELL), so another user could change what runs from it`}, 'any other failure as before');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('start --home, as the shim runs it: its own first check says the same; any other why as before', () => {
  const homeLib = require('../lib/home');
  const {startOptions} = require('../bin/ch-local');
  const home = tmpHome();
  const real = homeLib.homeOwnershipProblem;
  const said = () => startOptions(['--stdio', '--own-runtime', '--home', home]).problem;
  try {
    homeLib.homeOwnershipProblem = (dir) => real(dir, 'win32', {fileAcl: late});
    assert.strictEqual(said(), NO_ANSWER(home, 'nothing was started'));
    homeLib.homeOwnershipProblem = () => 'it is owned by S-1-5-21-7, not this user';
    assert.strictEqual(said(), `--home ${home}: it is owned by S-1-5-21-7, not this user`);
  } finally {
    homeLib.homeOwnershipProblem = real;
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('the daemon\'s own first check: said the same, and nothing is written into a home not yet found this user\'s', async() => {
  const home = tmpHome();
  try {
    const io = Object.assign(daemonIo(home), {platform: 'win32', winAcl: {fileAcl: late}});
    assert.strictEqual(await require('../lib/daemon').daemon({home}, io, {run: () => assert.fail('no runtime is begun')}), 2);
    assert.ok(io.err.includes(`ch-local daemon: ${NO_ANSWER(home, 'the shared runtime wasn\'t started')}\n`), io.err);
    assert.deepStrictEqual(fs.readdirSync(home), []);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('install, and the commands that only report: said as no answer, with no repair and nothing about another user', () => {
  const {unsafeHomeLine, nothingInstalled} = require('../lib/install');
  const {openHomeLine, withOutcome, asClause} = require('../lib/home');
  const home = tmpHome();
  try {
    const line = unsafeHomeLine(home, 'win32', {fileAcl: late});
    assert.strictEqual(line, REPORT(home));
    assert.deepStrictEqual(nothingInstalled(line), [`${REPORT(home)} Nothing was installed.`]);
    assert.deepStrictEqual(nothingInstalled('this home is open'), ['this home is open', 'nothing was installed']);
    assert.strictEqual(openHomeLine(home, {platform: 'win32', fileAcl: late}), REPORT(home));
    assert.strictEqual(asClause(REPORT(home), home), `Windows didn't answer in time when ch-local checked who can change ${home}`);
    assert.strictEqual(asClause('the home is open', home), 'the home is open');
    assert.strictEqual(withOutcome(REPORT(home), 'nothing was changed'), REPORT(home));
    assert.strictEqual(withOutcome('the home is open', 'nothing was changed'), 'the home is open; nothing was changed');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
