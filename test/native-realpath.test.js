'use strict';
require('./tmp-dirs');
// A path that decides identity or confinement -- a home, a file written through a link, a runtime path kept under the
// home -- is taken by the kernel's real path (fs.realpathSync.native), never the JS one, which spells some Windows paths
// otherwise (a short name, another case) and so can call one folder two. Pinned once in code (no plain realpathSync in
// lib/, bin/ or clients/), and at each place by running it with the JS realpath made to throw: it works only on the
// kernel's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp, fakeIo} = require('./fake-io');
// (loaded before any test: the module loader itself uses the JS realpath)
const {writeAtomic} = require('../lib/atomic');
const {layout} = require('../lib/home');
const {homeSelfDir, runsFromHome} = require('../lib/packs');
const {ownerProblem} = require('../lib/session');
const {pathsOutside} = require('../lib/start');
const {daemon} = require('../lib/daemon');
require('../lib/session-socket');
// (every module the daemon requires, loaded before any test: the module loader itself uses the JS realpath)
require('../lib/daemon-requests');
require('../lib/failed-json');
require('../lib/home');
require('../lib/lock');
require('../lib/pipe-probe');
require('../lib/private-file');
require('../lib/private-write');
require('../lib/runtime-log');
require('../lib/session-protocol');
require('../lib/session-socket');
require('../lib/session-table');
require('../lib/settings');
require('../lib/start');
require('../lib/swap-preload');
require('../lib/win-acl');

const ROOT = path.join(__dirname, '..');
// (a directory link: a junction on Windows, which needs no privilege)
const LINK = process.platform === 'win32' ? 'junction' : 'dir';
function files(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), {withFileTypes: true})) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...files(rel));
    else if (/\.[cm]?js$/.test(e.name)) out.push(rel);
  }
  return out;
}

test('no plain realpathSync in lib/, bin/ or clients/: the kernel\'s real path everywhere', () => {
  const found = [];
  for (const rel of [...files('lib'), ...files('bin'), ...files('clients')]) {
    fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').forEach((l, n) => {
      // (any use of the JS one -- called, passed or kept -- outside a comment; the one kept fallback named below)
      const bare = l.replace(/\/\/.*$/, '').replace(/realpathSync\.native\b/g, '');
      // (the JS one by name: realpathSync without .native, or fs.realpath / fs.promises.realpath -- a parameter named
      // realpath, as lib/home.js takes the kernel's answer, is none of it)
      if (/^\s*\*/.test(l) || !/\brealpathSync\b|\bfs\.(?:promises\.)?realpath\b/.test(bare)) return;
      if (rel === 'lib/atomic.js' && /target = fs\.realpathSync\(file\);/.test(l)) return;
      found.push(`${rel}:${n + 1}: ${l.trim()}`);
    });
  }
  assert.deepStrictEqual(found, []);
});

// the JS realpath throws for the length of fn, for any path but the repository's own; the kernel's is left as it is
async function withoutJs(fn) {
  const js = fs.realpathSync;
  // (for every path outside this repository: the module loader's own, inside it, still resolve)
  fs.realpathSync = Object.assign((p, ...rest) => { if (String(p).startsWith(ROOT)) return js(p, ...rest); throw new Error('the JS realpath was used'); }, {native: js.native});
  try { return await fn(); } finally { fs.realpathSync = js; }
}

test('a file written through a link: the file it names, by the kernel\'s real path', async () => {
  const dir = tmp('ch-native-atomic-');
  const real = path.join(dir, 'real.json');
  fs.writeFileSync(real, '{}', {mode: 0o600});
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(real, link);
  await withoutJs(() => writeAtomic(link, '{"a":1}'));
  assert.strictEqual(fs.readFileSync(real, 'utf8'), '{"a":1}');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link kept');
});

test('whether this process runs the home\'s own ch-local: compared by the kernel\'s real paths', async () => {
  const where = layout({COUNTINGHOUSE_HOME: tmp('ch-native-self-')});
  fs.mkdirSync(homeSelfDir(where), {recursive: true});
  // (the same folder, spelled another way, so the plain comparison doesn't decide it)
  const spelled = path.join(homeSelfDir(where), '.');
  assert.strictEqual(await withoutJs(() => runsFromHome(where, `${spelled}${path.sep}`)), true);
});

test('a session home\'s owner is read at the kernel\'s real path', {skip: process.platform === 'win32' && 'POSIX owner'}, async () => {
  const home = tmp('ch-native-owner-');
  assert.strictEqual(await withoutJs(() => ownerProblem(home, process.platform)), null);
});

test('start keeps a runtime path under the home by the kernel\'s real paths', async () => {
  const home = fs.realpathSync.native(tmp('ch-native-under-'));
  fs.mkdirSync(path.join(home, 'app'), {recursive: true});
  assert.strictEqual(await withoutJs(() => pathsOutside([path.join(home, 'app', 'x.js'), '--storePath', path.join(home, 'store')], home)), null);
  assert.match(await withoutJs(() => pathsOutside([path.join(home, 'app', 'x.js'), '--storePath', path.join(tmp('ch-native-else-'), 'store')], home)), /^--storePath /);
});

test('a file written through a link, where the kernel can\'t answer for its volume: still written through the link, never the link replaced', {skip: process.platform === 'win32' && 'file links'}, async () => {
  const dir = tmp('ch-native-atomic2-');
  const real = path.join(dir, 'real.json');
  fs.writeFileSync(real, '{}', {mode: 0o600});
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(real, link);
  const native = fs.realpathSync.native;
  fs.realpathSync.native = () => { throw Object.assign(new Error('EISDIR'), {code: 'EISDIR'}); };
  try { writeAtomic(link, '{"b":2}'); } finally { fs.realpathSync.native = native; }
  assert.strictEqual(fs.readFileSync(real, 'utf8'), '{"b":2}');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link kept');
});

test('the daemon: one folder spelled two ways (through a link) is its working directory', async () => {
  const home = fs.realpathSync.native(tmp('ch-native-daemon2-'));
  const link = `${home}-link`;
  fs.symlinkSync(home, link, LINK);
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
  io.cwd = link;
  let ran = false;
  try {
    await withoutJs(() => daemon({home}, io, {run: async () => { ran = true; return 0; }})).catch(() => {});
  } finally { fs.rmSync(link, {force: true}); }
  assert.ok(ran, `the daemon's run was reached: ${io.err}`);
});

test('a runtime path through a link inside the home that leads nowhere is never under the home', () => {
  const home = fs.realpathSync.native(tmp('ch-native-dangling-'));
  fs.mkdirSync(path.join(home, 'app'), {recursive: true});
  fs.symlinkSync(path.join(tmp('ch-native-away-'), 'not-yet'), path.join(home, 'x'), LINK);
  assert.strictEqual(pathsOutside([path.join(home, 'app', 'x.js'), '--storePath', path.join(home, 'x', 'store')], home), `--storePath ${path.join(home, 'x', 'store')}`);
  // (a path not made yet, through folders that are there, is still under it)
  assert.strictEqual(pathsOutside([path.join(home, 'app', 'x.js'), '--storePath', path.join(home, 'new', 'store')], home), null);
});

test('the daemon works in the home it checked: its real path, never the link it was named by', async () => {
  const real = fs.realpathSync.native(tmp('ch-native-dhome-'));
  const link = `${real}-named`;
  fs.symlinkSync(real, link, LINK);
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: link}});
  io.cwd = real;
  let ran = null;
  try {
    await daemon({home: link}, io, {run: async (o) => { ran = o.home; return 0; }}).catch(() => {});
  } finally { fs.rmSync(link, {force: true}); }
  assert.strictEqual(ran, real, io.err);
});

test('the daemon\'s home and working directory compared by the kernel\'s real paths', async () => {
  const home = tmp('ch-native-daemon-');
  const other = tmp('ch-native-other-');
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
  io.cwd = other;
  const code = await withoutJs(() => daemon({home}, io, {run: async () => 0}));
  assert.strictEqual(code, 2);
  // (compared, not refused as unreadable: both were read by the kernel's real path)
  assert.match(io.err, /is not the working directory/);
});

// (a home 1.0 wrote by one spelling, used by 1.1 by its kernel's real path: what a 1.0 shim or daemon still names it
// by is the same home -- the shared runtime starts on it, nothing refused, its state found in the one run folder)
test('a home named by another spelling (as a 1.0 shim or daemon still names it): the daemon works in the real home, and start takes its session folder as under it', async () => {
  const real = fs.realpathSync.native(tmp('ch-native-old-'));
  fs.mkdirSync(path.join(real, 'app'), {recursive: true});
  const old = `${real}-old-spelling`;
  fs.symlinkSync(real, old, LINK);
  try {
    // (start, on the home by its real path, given the session folder by the old spelling)
    assert.strictEqual(pathsOutside([path.join(real, 'app', 'x.js'), '--sessionDir', path.join(old, 'run', 'daemon')], real), null);
    // (the daemon started by the old spelling: its run folder, and what it hands start, in the real home)
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: old}});
    io.cwd = old;
    let given = null;
    await daemon({home: old}, io, {run: async (o) => { given = o; return 0; }}).catch(() => {});
    assert.ok(given != null, io.err);
    assert.strictEqual(given.home, real);
    assert.ok(given.sessionDir.startsWith(real + path.sep), given.sessionDir);
    assert.strictEqual(pathsOutside([path.join(real, 'app', 'x.js'), '--sessionDir', given.sessionDir], real), null);
  } finally { fs.rmSync(old, {force: true}); }
});

test('ch-local loaded through the home\'s other spelling (a launcher 1.0 wrote) runs from the home', () => {
  const realHome = fs.realpathSync.native(tmp('ch-native-launcher-'));
  const where = layout({COUNTINGHOUSE_HOME: realHome});
  fs.mkdirSync(homeSelfDir(where), {recursive: true});
  const old = `${realHome}-1.0`;
  fs.symlinkSync(realHome, old, LINK);
  try {
    const selfOld = path.join(old, path.relative(realHome, homeSelfDir(where)));
    assert.strictEqual(runsFromHome(where, selfOld), true);
  } finally { fs.rmSync(old, {force: true}); }
});

test('session --home is the kernel\'s real path of the folder given', async () => {
  const {main} = require('../bin/ch-local');
  const sessionLib = require('../lib/session');
  const real = fs.realpathSync.native(tmp('ch-native-session-'));
  const link = `${real}-link`;
  fs.symlinkSync(real, link, LINK);
  const was = sessionLib.session;
  let got = null;
  sessionLib.session = async ({home}) => { got = home; return 0; };
  // (the kernel's answer spelled apart from the JS one, which never gives "<dir>/.": what session gets is the kernel's)
  const realNative = fs.realpathSync.native;
  fs.realpathSync.native = (p, ...rest) => (p === link ? `${realNative(p, ...rest)}${path.sep}.` : realNative(p, ...rest));
  try {
    // (as the home's own launcher runs it, handed the session -- this process's pid on POSIX, its parent's on Windows --
    // so no hand-over: what is pinned here is the home's path as session gets it)
    const handed = String(process.platform === 'win32' ? process.ppid : process.pid);
    assert.strictEqual(await main(['session', '--home', link], fakeIo({env: {CH_LOCAL_HANDED_TO_HOME: handed}})), 0);
  } finally { fs.realpathSync.native = realNative; sessionLib.session = was; fs.rmSync(link, {force: true}); }
  assert.strictEqual(got, `${real}${path.sep}.`);
});

test('the installed shim\'s home is checked at the kernel\'s real path', {skip: process.platform === 'win32' && 'the POSIX owner check'}, async () => {
  const {installedShim, exeOf} = require('../lib/shim-binary');
  const home = tmp('ch-native-shim-');
  fs.mkdirSync(path.join(home, 'shim'), {mode: 0o700});
  fs.writeFileSync(path.join(home, 'shim', exeOf(process.platform)), '', {mode: 0o700});
  const got = await withoutJs(() => installedShim(home));
  assert.ok(got == null || !/could not be read/.test(String(got.problem)), JSON.stringify(got));
});
