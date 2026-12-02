'use strict';
require('./tmp-dirs');
// The home's identity on Windows (lib/home.js identity): the kernel's real path, taken once where every command finds
// its home, so one folder has one spelling. A mapped network drive is the share it is (refused), a subst drive the
// folder it names, a home not made yet its nearest folder's real path and the rest; a drive the kernel can't answer for
// is refused. Run on every system with the kernel's answers given (platform win32), and on Windows for real.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {layout, home} = require('../lib/home');
const {tmp} = require('./fake-io');

const gone = () => Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
// a kernel that knows these folders: path -> its real path; anything else, not there
const kernel = (known) => (p) => { if (Object.prototype.hasOwnProperty.call(known, p)) return known[p]; throw gone(); };
const W = {platform: 'win32'};

test('a mapped network drive is the share it is: refused, the value named as it was set', () => {
  const realpath = kernel({'Z:\\ch': '\\\\fs\\users\\ch'});
  assert.throws(() => layout({COUNTINGHOUSE_HOME: 'Z:\\ch'}, () => 'C:\\Users\\u', {...W, realpath}),
    (e) => e.code === 'HOME_ON_SHARE' && e.message === 'COUNTINGHOUSE_HOME is on a network share ("Z:\\ch"): countinghouse runs code from its home, so the home must be on this computer. Point COUNTINGHOUSE_HOME at a local folder, or unset it.');
  const viaLocal = kernel({'Z:\\AppData\\Local\\countinghouse': '\\\\fs\\users\\AppData\\Local\\countinghouse'});
  assert.throws(() => layout({LOCALAPPDATA: 'Z:\\AppData\\Local'}, () => 'C:\\Users\\u', {...W, realpath: viaLocal}),
    (e) => e.code === 'HOME_ON_SHARE' && /^LOCALAPPDATA is on a network share \("Z:\\AppData\\Local"\)/.test(e.message));
});

test('a subst drive is the folder it names: every path of the home in one spelling', () => {
  const realpath = kernel({'Z:\\ch': 'C:\\x\\ch'});
  const where = layout({COUNTINGHOUSE_HOME: 'Z:\\ch'}, () => 'C:\\Users\\u', {...W, realpath});
  assert.strictEqual(where.home, 'C:\\x\\ch');
  assert.strictEqual(where.run, path.join('C:\\x\\ch', 'run'));
  // (the same folder by its own name: the same home)
  assert.strictEqual(layout({COUNTINGHOUSE_HOME: 'C:\\x\\ch'}, () => 'C:\\Users\\u', {...W, realpath: kernel({'C:\\x\\ch': 'C:\\x\\ch'})}).home, where.home);
});

test('a home not made yet: its nearest folder\'s real path, and the rest as given', () => {
  const realpath = kernel({'Z:\\': 'C:\\x\\'});
  assert.strictEqual(home({COUNTINGHOUSE_HOME: 'Z:\\ch\\new'}, () => 'C:\\Users\\u', 'win32', {realpath}), 'C:\\x\\ch\\new');
});

test('a drive the kernel can\'t answer for: refused, never taken by another spelling', () => {
  const realpath = () => { throw Object.assign(new Error('EISDIR'), {code: 'EISDIR'}); };
  assert.throws(() => layout({COUNTINGHOUSE_HOME: 'R:\\countinghouse'}, () => 'C:\\Users\\u', {...W, realpath}),
    (e) => e.code === 'HOME_UNRESOLVED' && e.message === 'the home folder (R:\\countinghouse) can\'t be resolved on this drive (EISDIR): install ch-local with its home on a local drive (set COUNTINGHOUSE_HOME to a folder there, then run install)');
});

test('a drive with nothing there (not mapped), or a link that leads nowhere: refused; a folder this user can\'t read: as given, for the home\'s own checks', () => {
  const opts = (realpath, lstat = () => { throw gone(); }) => ({...W, realpath, lstat});
  assert.throws(() => layout({COUNTINGHOUSE_HOME: 'Z:\\ch'}, () => 'C:\\Users\\u', opts(kernel({}))), (e) => e.code === 'HOME_UNRESOLVED' && /\(ENOENT\)/.test(e.message), 'not mapped');
  // (the junction is there -- lstat finds it -- but its target is gone)
  const dangling = opts(kernel({'C:\\': 'C:\\'}), (p) => { if (p === 'C:\\j') return {}; throw gone(); });
  assert.throws(() => layout({COUNTINGHOUSE_HOME: 'C:\\j\\ch'}, () => 'C:\\Users\\u', dangling), (e) => e.code === 'HOME_UNRESOLVED', 'a link to nothing');
  const denied = () => { throw Object.assign(new Error('EPERM'), {code: 'EPERM'}); };
  assert.strictEqual(layout({COUNTINGHOUSE_HOME: 'C:\\locked\\ch'}, () => 'C:\\Users\\u', opts(denied)).home, 'C:\\locked\\ch', 'EPERM: as given');
});

test('elsewhere, the home as given: no real path taken', () => {
  let asked = 0;
  const where = layout({COUNTINGHOUSE_HOME: '/srv/ch'}, () => '/home/u', {platform: 'linux', realpath: () => { asked += 1; return '/x'; }});
  assert.deepStrictEqual([where.home, asked], [path.normalize('/srv/ch'), 0]);
});

test('a command on a home whose drive can\'t be resolved says so in one line, exit 2', {skip: process.platform !== 'win32' && 'the home is taken by the kernel on Windows only'}, async () => {
  const {main} = require('../bin/ch-local');
  const {fakeIo} = require('./fake-io');
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: 'R:\\countinghouse'}});
  io.platform = 'win32';
  const realNative = fs.realpathSync.native;
  fs.realpathSync.native = (p, ...rest) => (/^R:/.test(String(p)) ? (() => { throw Object.assign(new Error('EISDIR'), {code: 'EISDIR'}); })() : realNative(p, ...rest));
  let code;
  try { code = await main(['status'], io); } finally { fs.realpathSync.native = realNative; }
  assert.deepStrictEqual([code, /can't be resolved on this drive \(EISDIR\)/.test(io.err)], [2, true], io.err);
});

test('on Windows, for real: a home named through a junction is its target\'s real path', {skip: process.platform !== 'win32' && 'Windows junctions'}, () => {
  const target = tmp('ch-identity-target-');
  const junction = `${target}-j`;
  fs.symlinkSync(target, junction, 'junction');
  try {
    assert.strictEqual(layout({COUNTINGHOUSE_HOME: junction}).home, fs.realpathSync.native(target));
  } finally { fs.rmSync(junction, {force: true}); }
});

test('session and start --home on a drive the kernel can\'t answer for: one line, exit 2, never a stack', async () => {
  const {main} = require('../bin/ch-local');
  const {fakeIo} = require('./fake-io');
  const dir = tmp('ch-identity-drive-');
  const realNative = fs.realpathSync.native;
  for (const argv of [['session', '--home', dir], ['start', '--stdio', '--home', dir]]) {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: dir}});
    fs.realpathSync.native = (p, ...rest) => (p === dir ? (() => { throw Object.assign(new Error('EISDIR'), {code: 'EISDIR'}); })() : realNative(p, ...rest));
    let code;
    try { code = await main(argv, io); } finally { fs.realpathSync.native = realNative; }
    assert.strictEqual(code, 2, `${argv[0]}: ${io.err}`);
    assert.match(io.err, new RegExp(`^ch-local ${argv[0]}: the home folder \\(.*\\) can't be resolved on this drive \\(EISDIR\\)`), io.err);
  }
});

test('the open-home check: a home whose real path is a share is refused, in the check\'s own form', () => {
  const {homeOpenProblem, openHomeLine} = require('../lib/home');
  const home = tmp('ch-identity-open-');
  const realNative = fs.realpathSync.native;
  fs.realpathSync.native = (p, ...rest) => (p === home ? '\\\\fs\\users\\ch' : realNative(p, ...rest));
  try {
    const got = homeOpenProblem(home, {platform: 'win32', fileAcl: () => ({})});
    assert.ok(got != null && /^it is on a network share \(\\\\fs\\users\\ch\): countinghouse runs code from its home, so the home must be on this computer$/.test(got.why), JSON.stringify(got));
    assert.strictEqual(openHomeLine(home, {platform: 'win32', fileAcl: () => ({})}), `${home} is on a network share (\\\\fs\\users\\ch): countinghouse runs code from its home, so the home must be on this computer; point COUNTINGHOUSE_HOME at a local folder`);
  } finally { fs.realpathSync.native = realNative; }
});

test('the daemon\'s run folders: a link for either is refused, never followed', {skip: process.platform === 'win32' && 'the Windows branch has its own pin'}, () => {
  const {ensureRunDir} = require('../lib/daemon');
  for (const which of ['run', 'run/daemon']) {
    const home = tmp('ch-identity-run-');
    const elsewhere = tmp('ch-identity-elsewhere-');
    if (which === 'run/daemon') fs.mkdirSync(path.join(home, 'run'), {mode: 0o700});
    fs.chmodSync(elsewhere, 0o755);
    fs.symlinkSync(elsewhere, path.join(home, ...which.split('/')), 'dir');
    const got = ensureRunDir(home);
    assert.match(String(got.problem), /is not a directory \(a link or a junction is refused\)$/, which);
    assert.strictEqual(fs.statSync(elsewhere).mode & 0o777, 0o755, 'the link\'s target untouched');
  }
});
