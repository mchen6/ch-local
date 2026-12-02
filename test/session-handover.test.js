'use strict';
// `ch-local session` run from outside the home -- npx, as the MCP Registry's listing starts it, or a checkout -- hands
// over to the home's own launcher, <home>/bin/ch-local.js, as the Claude Code plugin's launcher does: the same checks
// first (one rule, clients/claude-code/bin/launch.js's), stdio inherited, the exit code and a stop passed through, its
// arguments `session --home <the home>`. The home decides from there, even when it is an older release than the copy
// that started (the home is the truth). No home: today's line, nothing handed over; a home that fails a check, or one
// without its launcher: refused with the plugin launcher's words, never a run of this copy as if it were the home.
require('./tmp-dirs');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'ch-local.js');
const LAUNCH = path.join(__dirname, '..', 'clients', 'claude-code', 'bin', 'launch.js');
const POSIX = process.platform !== 'win32';

// A home as install makes it (private), with a stand-in launcher: an "older release" that records what it was given
// (its arguments, its pid and its parent's, the trust marker) and answers one line read on stdin
function homeWith({launcher = true, mode = 0o700} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-handover-'));
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, 'bin'), {recursive: true, mode: 0o700});
  if (launcher) {
    fs.writeFileSync(path.join(home, 'bin', 'ch-local.js'), [
      '\'use strict\';',
      '// the home\'s launcher, an older release than the one that started',
      'const fs = require(\'node:fs\');',
      'const path = require(\'node:path\');',
      'const seen = {argv: process.argv.slice(2), pid: process.pid, ppid: process.ppid, release: \'0.0.1-older\',',
      '  marker: process.env.CH_LOCAL_TRUST_IGNORED == null ? null : process.env.CH_LOCAL_TRUST_IGNORED, ca: process.env.NODE_EXTRA_CA_CERTS == null ? null : process.env.NODE_EXTRA_CA_CERTS};',
      'fs.writeFileSync(path.join(__dirname, \'..\', \'seen.json\'), JSON.stringify(seen));',
      'process.on(\'SIGTERM\', () => { fs.writeFileSync(path.join(__dirname, \'..\', \'term\'), \'1\'); process.exit(0); });',
      'let line = \'\';',
      'process.stdin.on(\'data\', (d) => { line += d; if (line.includes(\'\\n\')) { process.stdout.write(`older home got ${line}`); if (line.startsWith(\'exit\')) process.exit(7); } });',
      ''].join('\n'), {mode: 0o600});
  }
  fs.chmodSync(path.join(home, 'bin'), 0o700);
  fs.chmodSync(home, mode);
  return {base, home, seen: () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')); } catch (e) { return null; } }};
}
// -> {child, done: Promise<{code, signal, out, err}>}
function run(file, args, env, input = null) {
  const child = spawn(process.execPath, [file, ...args], {env: {...process.env, ...env}, stdio: ['pipe', 'pipe', 'pipe']});
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  if (input != null) child.stdin.write(input);
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({code, signal, out, err})));
  return {child, done};
}
const realOf = (p) => fs.realpathSync.native(p);
const cleanup = (h) => fs.rmSync(h.base, {recursive: true, force: true});
const bounded = (p, ms = 20000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`no exit within ${ms} ms`)), ms))]);

test('session from outside the home hands over to the home\'s launcher, an older release: stdio, its exit code, --home', async() => {
  const h = homeWith();
  try {
    const {child, done} = run(BIN, ['session'], {COUNTINGHOUSE_HOME: h.home});
    child.stdin.write('exit please\n');
    const r = await bounded(done);
    assert.strictEqual(r.code, 7, r.err);
    assert.match(r.out, /^older home got exit please\n$/, 'stdout is the home launcher\'s, through');
    const seen = h.seen();
    assert.ok(seen != null, `the home's launcher ran: ${r.err}`);
    assert.strictEqual(seen.release, '0.0.1-older', 'the home decides, older than this copy');
    assert.deepStrictEqual(seen.argv, ['session', '--home', realOf(h.home)]);
    // (POSIX: it became the launcher, the same process; elsewhere its child)
    if (POSIX && typeof process.execve === 'function') assert.strictEqual(seen.pid, child.pid);
    else assert.strictEqual(seen.ppid, child.pid);
  } finally { cleanup(h); }
});

test('session --home <home> from outside it hands over the same', async() => {
  const h = homeWith();
  try {
    const {child, done} = run(BIN, ['session', '--home', h.home], {COUNTINGHOUSE_HOME: ''});
    child.stdin.write('exit\n');
    const r = await bounded(done);
    assert.strictEqual(r.code, 7, r.err);
    assert.deepStrictEqual(h.seen().argv, ['session', '--home', realOf(h.home)]);
  } finally { cleanup(h); }
});

test('a stop reaches the home\'s launcher, and the session ends the way it ended', {skip: !POSIX && 'signals'}, async() => {
  const h = homeWith();
  try {
    const {child, done} = run(BIN, ['session'], {COUNTINGHOUSE_HOME: h.home});
    const until = Date.now() + 15000;
    while (h.seen() == null && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(h.seen() != null, 'the home\'s launcher started');
    child.kill('SIGTERM');
    const r = await bounded(done);
    assert.ok(fs.existsSync(path.join(h.home, 'term')), 'the home\'s launcher got the stop');
    assert.strictEqual(r.code, 0);
  } finally { cleanup(h); }
});

test('a client\'s NODE_EXTRA_CA_CERTS never reaches the home\'s launcher; it is told, once, by the marker', async() => {
  const h = homeWith();
  try {
    const {child, done} = run(BIN, ['session'], {COUNTINGHOUSE_HOME: h.home, NODE_EXTRA_CA_CERTS: path.join(h.base, 'client-ca.pem')});
    child.stdin.write('exit\n');
    const r = await bounded(done);
    assert.strictEqual(r.code, 7, r.err);
    const seen = h.seen();
    assert.strictEqual(seen.ca, null);
    const m = /^(\d+):(.*)$/.exec(String(seen.marker));
    assert.ok(m != null, `the marker: ${seen.marker}`);
    assert.ok(Number(m[1]) === seen.pid || Number(m[1]) === seen.ppid, 'the launcher\'s own pid, or its parent\'s');
    assert.ok(m[2].split(',').includes('NODE_EXTRA_CA_CERTS'));
  } finally { cleanup(h); }
});

test('no home: today\'s line, nothing handed over', async() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-handover-'));
  try {
    const home = path.join(base, 'none');
    const r = await bounded(run(BIN, ['session'], {COUNTINGHOUSE_HOME: home}, '').done);
    assert.notStrictEqual(r.code, 0);
    assert.match(r.err, /install/);
    assert.ok(!fs.existsSync(home), 'nothing made');
  } finally { fs.rmSync(base, {recursive: true, force: true}); }
});

test('a home that fails a check, or one without its launcher: refused in the plugin launcher\'s words, nothing run', {skip: !POSIX && 'POSIX modes'}, async() => {
  const open = homeWith({mode: 0o755});
  const bare = homeWith({launcher: false});
  try {
    const r = await bounded(run(BIN, ['session'], {COUNTINGHOUSE_HOME: open.home}, '').done);
    assert.strictEqual(r.code, 2, r.err);
    assert.match(r.err, /is open to group or others \(mode 0755\)/);
    assert.strictEqual(open.seen(), null, 'nothing of the home ran');
    // (the plugin's launcher says the same of the same home: one rule)
    const p = await bounded(run(LAUNCH, ['session'], {COUNTINGHOUSE_HOME: open.home}, '').done);
    assert.strictEqual(p.code, 2);
    const words = (s) => s.replace(/^ch-(?:packs|local session): /, '').trim();
    assert.strictEqual(words(r.err), words(p.err));
    const b = await bounded(run(BIN, ['session'], {COUNTINGHOUSE_HOME: bare.home}, '').done);
    assert.strictEqual(b.code, 1, b.err);
    assert.match(b.err, /the launcher is not installed at /);
  } finally { cleanup(open); cleanup(bare); }
});

test('a hand-over marker the client set (not this process\'s own pid, nor its parent\'s) is not believed: handed over all the same', async() => {
  const h = homeWith();
  try {
    const {child, done} = run(BIN, ['session'], {COUNTINGHOUSE_HOME: h.home, CH_LOCAL_HANDED_TO_HOME: '1'});
    child.stdin.write('exit\n');
    const r = await bounded(done);
    assert.strictEqual(r.code, 7, r.err);
    assert.deepStrictEqual(h.seen().argv, ['session', '--home', realOf(h.home)]);
  } finally { cleanup(h); }
});

test('a home whose launcher runs this same code takes the session once: never handed on again, no loop', async() => {
  const h = homeWith({launcher: false});
  try {
    // (the home's launcher re-enters bin/ch-local.js: the guard -- as each platform hands over -- stops a second hand-over)
    fs.writeFileSync(path.join(h.home, 'bin', 'ch-local.js'), `require(${JSON.stringify(BIN)}).run();\n`, {mode: 0o600});
    const r = await bounded(run(BIN, ['session'], {COUNTINGHOUSE_HOME: h.home}, '').done);
    // (today's session in the home: no pack is installed there, said; never a "launcher" line, never a loop)
    assert.doesNotMatch(r.err, /the launcher is not installed/);
    assert.match(r.err, /no pack is installed|install/, r.err);
  } finally { cleanup(h); }
});

test('POSIX: a direct parent naming itself as the hand-over is not believed (a hand-over there is an execve)', {skip: !POSIX && 'POSIX hands over by execve'}, async() => {
  const h = homeWith();
  try {
    const {child, done} = run(BIN, ['session'], {COUNTINGHOUSE_HOME: h.home, CH_LOCAL_HANDED_TO_HOME: String(process.pid)});
    child.stdin.write('exit\n');
    const r = await bounded(done);
    assert.strictEqual(r.code, 7, r.err);
    assert.ok(h.seen() != null, 'handed over all the same');
  } finally { cleanup(h); }
});

test('a home without its launcher is told the install command for that home, its COUNTINGHOUSE_HOME included', async() => {
  const bare = homeWith({launcher: false});
  try {
    const r = await bounded(run(BIN, ['session'], {COUNTINGHOUSE_HOME: bare.home}, '').done);
    assert.strictEqual(r.code, 1, r.err);
    assert.match(r.err, /the launcher is not installed at .*; install it with: .*COUNTINGHOUSE_HOME.*install --pack ci-failure-triage/);
  } finally { cleanup(bare); }
});
