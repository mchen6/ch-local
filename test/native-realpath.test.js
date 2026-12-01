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

const ROOT = path.join(__dirname, '..');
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
      if (/\brealpath(?:Sync)?\s*\(/.test(l.replace(/realpathSync\.native\s*\(/g, '')) && !/^\s*\/\//.test(l)) found.push(`${rel}:${n + 1}: ${l.trim()}`);
    });
  }
  assert.deepStrictEqual(found, []);
});

// the JS realpath throws for the length of fn (nothing is required inside it); the kernel's is left as it is
async function withoutJs(fn) {
  const js = fs.realpathSync;
  fs.realpathSync = Object.assign(() => { throw new Error('the JS realpath was used'); }, {native: js.native});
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
