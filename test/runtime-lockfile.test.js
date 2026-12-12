'use strict';
require('./tmp-dirs');
// scripts/runtime-lockfile.js: the release step that writes lib/release-pins.json's runtime.lockfile from the release's runtime
// tarballs. npm is a fake here: it writes the v3 lockfile npm would, from the manifest the step gives it, so no test reaches the
// registry.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {packageTgz} = require('./tgz');
const {tmp} = require('./fake-io');
const {integrityOf} = require('../lib/integrity');
const {main} = require('../scripts/runtime-lockfile');

const SELF = require('../package.json');
const DEP = 'sha512-' + 'A'.repeat(86) + '==';
const sink = () => { const out = {text: '', write: (s) => { out.text += s; return true; }}; return out; };

// a pin as the release page's step 2 writes it (lib/release-pins.js: exactly these seven)
const pinOf = (version, integrity) => ({version, integrity, repository: 'mchen6/countinghouse', repositoryId: 1, ownerId: 1, workflow: '.github/workflows/publish.yml', tag: `v${version}`});

// a working copy of the release base (test/release-base.js: the shipped document, no pins yet), countinghouse pinned to its
// tarball (the step runs after the pins are written)
// unless `pins` says otherwise, with the two tarballs beside it
function setup({chLocal = {name: SELF.name, version: SELF.version}, countinghouse = {name: 'countinghouse', version: '8.0.1'}, pins = null, chLocalFiles = {}, countinghouseTgz = null} = {}) {
  const dir = tmp('ch-runtime-lock-');
  // (the shipped document as a base, what only a release writes cleared: test/release-base.js)
  const doc = require('./release-base').releaseBase();
  const chBytes = countinghouseTgz || packageTgz(countinghouse);
  doc.pins = Object.assign({}, pins != null ? pins : {countinghouse: pinOf(countinghouse.version, integrityOf(chBytes))});
  for (const [k, v] of Object.entries(doc.pins)) if (v === null) delete doc.pins[k];
  const releasePins = path.join(dir, 'release-pins.json');
  fs.writeFileSync(releasePins, JSON.stringify(doc, null, 2) + '\n');
  const ch = path.join(dir, 'countinghouse.tgz'); fs.writeFileSync(ch, chBytes);
  const cl = path.join(dir, 'ch-local.tgz'); fs.writeFileSync(cl, packageTgz(chLocal, chLocalFiles));
  return {dir, releasePins, ch, cl, before: fs.readFileSync(releasePins, 'utf8')};
}

// npm install --package-lock-only, faked: the lockfile npm writes for the manifest in cwd, each runtime package from its tarball
// with that tarball's integrity, and one dependency from the registry. `bad` changes it the way a wrong lockfile would be wrong.
function fakeNpm(calls, bad = null) {
  return {node: process.execPath, exec: async (cmd, args, {cwd}) => {
    calls.push({args: args.slice(1), cwd});
    const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const packages = {'': {name: manifest.name, dependencies: manifest.dependencies}};
    for (const [name, spec] of Object.entries(manifest.dependencies)) {
      const file = spec.replace(/^file:/, '');
      packages[`node_modules/${name}`] = {version: manifest.chLocal.runtime[name], resolved: spec, integrity: integrityOf(fs.readFileSync(path.join(cwd, file)))};
    }
    packages['node_modules/dep'] = {version: '1.0.0', resolved: 'https://registry.npmjs.org/dep/-/dep-1.0.0.tgz', integrity: DEP};
    if (bad === 'host') packages['node_modules/dep'].resolved = 'https://elsewhere.invalid/dep-1.0.0.tgz';
    // (ch-local bundling `bundled`, as the real one bundles @sigstore: npm writes the entry inBundle, the parent's bundleDependencies)
    if (bad === 'bundled') { packages[`node_modules/${SELF.name}`].bundleDependencies = ['bundled']; packages[`node_modules/${SELF.name}/node_modules/bundled`] = {version: '1.0.0', inBundle: true}; }
    if (bad != null && typeof bad === 'object') Object.assign(packages, bad);
    if (bad === 'huge') for (let i = 0; i < 9000; i++) packages[`node_modules/dep${i}`] = {version: '1.0.0', resolved: `https://registry.npmjs.org/dep${i}/-/dep${i}-1.0.0.tgz`, integrity: DEP};
    fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({name: manifest.name, lockfileVersion: 3, requires: true, packages}));
    return {status: 0, stdout: '', stderr: ''};
  }};
}

test('it writes runtime.lockfile from the two tarballs, and nothing else of the file', async () => {
  const s = setup(); const calls = []; const out = sink(); const err = sink();
  try {
    const code = await main(['--countinghouse', s.ch, '--ch-local', s.cl], {stdout: out, stderr: err, releasePins: s.releasePins, npmIo: fakeNpm(calls)});
    assert.strictEqual(code, 0, err.text);
    const before = JSON.parse(s.before); const after = JSON.parse(fs.readFileSync(s.releasePins, 'utf8'));
    assert.strictEqual(before.runtime.lockfile, null, 'the shipped file has no lockfile yet');
    const lock = after.runtime.lockfile;
    assert.strictEqual(lock.lockfileVersion, 3);
    assert.strictEqual(lock.packages['node_modules/countinghouse'].integrity, integrityOf(fs.readFileSync(s.ch)), "countinghouse's entry carries its tarball's integrity");
    assert.strictEqual(lock.packages['node_modules/countinghouse'].resolved, 'file:tarballs/countinghouse-8.0.1.tgz');
    assert.strictEqual(lock.packages[`node_modules/${SELF.name}`].version, SELF.version);
    delete after.runtime.lockfile; delete before.runtime.lockfile;
    assert.deepStrictEqual(after, before, 'only runtime.lockfile changes');
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(s.releasePins, 'utf8'))), Object.keys(JSON.parse(s.before)), 'the keys keep their order');
    assert.ok(fs.readFileSync(s.releasePins, 'utf8').endsWith('}\n'));
    // (npm is asked for a lockfile only: no install, no scripts, no optional dependencies)
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].args, ['install', '--package-lock-only', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--strict-ssl=true']);
    assert.ok(!fs.existsSync(calls[0].cwd), 'its working folder is removed');
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
});

test('ch-local\'s tarball bundles its dependencies, as the real one does, and is read all the same', async () => {
  // (ch-local 1.0.0's tarball holds package/node_modules/@sigstore/...: lib/tar.js refuses those members unless read as bundled)
  // (and the lockfile's bundled entry is held to the tarball: one it doesn't hold is refused)
  for (const [files, code] of [[{'node_modules/bundled/package.json': '{"name":"bundled","version":"1.0.0"}'}, 0], [{'lib/x.js': ''}, 1]]) {
    const s = setup({chLocal: {name: SELF.name, version: SELF.version, bundleDependencies: ['bundled']}, chLocalFiles: files});
    const err = sink();
    try {
      assert.strictEqual(await main(['--countinghouse', s.ch, '--ch-local', s.cl, '--print'], {stdout: sink(), stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([], 'bundled')}), code, err.text);
      if (code === 1) assert.match(err.text, /bundled is bundled by @countinghouse\/ch-local, but not in the tarball/);
    } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
  }
});

test('--print writes nothing and prints the lockfile', async () => {
  const s = setup(); const out = sink(); const err = sink();
  try {
    const code = await main(['--countinghouse', s.ch, '--ch-local', s.cl, '--print'], {stdout: out, stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([])});
    assert.strictEqual(code, 0, err.text);
    assert.strictEqual(fs.readFileSync(s.releasePins, 'utf8'), s.before);
    assert.strictEqual(JSON.parse(out.text).lockfileVersion, 3);
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
});

test('it refuses, and writes nothing, for a tarball of another package, a ch-local not this checkout\'s version, or a countinghouse not its pin', async () => {
  const cases = [
    [{countinghouse: {name: 'not-countinghouse', version: '8.0.1'}}, /names not-countinghouse, not countinghouse/],
    [{chLocal: {name: SELF.name, version: '9.9.9'}}, new RegExp(`is 9\\.9\\.9, not this checkout's ${SELF.version.replace(/\./g, '\\.')}`)],
    [{pins: {countinghouse: pinOf('8.0.2', DEP)}}, /countinghouse is 8\.0\.1, not its pinned 8\.0\.2/],
    [{pins: {countinghouse: pinOf('8.0.1', DEP)}}, /countinghouse's integrity is not its pin's/],
    [{pins: {countinghouse: null}}, /countinghouse is not pinned in .*: write the pins first, then the lockfile/],
    [{countinghouseTgz: require('./tgz').tgz(require('./tgz').member('package/README.md', {data: 'x'}))}, /holds no package\.json with a name and a version/]
  ];
  for (const [opts, why] of cases) {
    const s = setup(opts); const calls = []; const out = sink(); const err = sink();
    try {
      const code = await main(['--countinghouse', s.ch, '--ch-local', s.cl], {stdout: out, stderr: err, releasePins: s.releasePins, npmIo: fakeNpm(calls)});
      assert.strictEqual(code, 1, JSON.stringify(opts));
      assert.match(err.text, why); assert.match(err.text, /nothing was written/);
      assert.strictEqual(fs.readFileSync(s.releasePins, 'utf8'), s.before);
      assert.strictEqual(calls.length, 0, 'npm is not asked before the tarballs are checked');
    } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
  }
});

test('a lockfile that breaks the runtime lockfile rules is refused before anything is written', async () => {
  const s = setup(); const out = sink(); const err = sink();
  try {
    const code = await main(['--countinghouse', s.ch, '--ch-local', s.cl], {stdout: out, stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([], 'host')});
    assert.strictEqual(code, 1);
    assert.match(err.text, /node_modules\/dep must come from https:\/\/registry\.npmjs\.org\//);
    assert.strictEqual(fs.readFileSync(s.releasePins, 'utf8'), s.before);
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
});

test('a qs below the lowest version its line may have is refused, wherever it is in the tree, and nothing is written', async () => {
  const at = (version, more = {}) => Object.assign({version, resolved: `https://registry.npmjs.org/qs/-/qs-${version}.tgz`, integrity: DEP}, more);
  const top = 'node_modules/qs'; const nested = 'node_modules/dep/node_modules/qs';
  const cases = [
    // [the qs entries, the entry refused and its lowest version, or null]
    [{[top]: at('6.16.3'), [nested]: at('6.14.4')}, null],
    [{[top]: at('6.15.5')}, null], [{[top]: at('6.16.1')}, null], [{[top]: at('6.17.0')}, null], [{[top]: at('7.0.0')}, null],
    [{[top]: at('6.16.3'), [nested]: at('6.14.3')}, [nested, '6.14.3', '6.14.4']],
    [{[top]: at('6.15.4')}, [top, '6.15.4', '6.15.5']],
    [{[top]: at('6.16.0')}, [top, '6.16.0', '6.16.1']],
    [{[top]: at('6.13.9')}, [top, '6.13.9', '6.16.1']],
    [{[top]: at('6.16.1-rc.1')}, [top, '6.16.1-rc.1', '6.16.1']],
    // (an alias: the entry names the package it holds)
    [{'node_modules/other': at('6.14.3', {name: 'qs'})}, ['node_modules/other', '6.14.3', '6.14.4']],
    [{[top]: at('1.0.0', {name: 'not-qs'})}, null],
    [{[top]: at('latest')}, [top, 'latest', null]]
  ];
  for (const [entries, refused] of cases) {
    for (const print of [false, true]) {
      const s = setup(); const out = sink(); const err = sink();
      try {
        const code = await main(['--countinghouse', s.ch, '--ch-local', s.cl, ...(print ? ['--print'] : [])], {stdout: out, stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([], entries)});
        assert.strictEqual(code, refused == null ? 0 : 1, `${JSON.stringify(entries)}: ${err.text}`);
        if (refused != null) {
          const [key, version, lowest] = refused;
          assert.ok(err.text.includes(lowest != null ? `has ${key} at ${version}, below ${lowest}` : `has ${key} at "${version}", not a version`), err.text);
          assert.match(err.text, /nothing was written/);
          assert.strictEqual(out.text, '');
          assert.strictEqual(fs.readFileSync(s.releasePins, 'utf8'), s.before);
        }
      } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
    }
  }
});

test('the file as written is held to lib/release-pins.js: its size limit, and the floors', async () => {
  // (a lockfile past 1 MiB: the file is refused as every command reads it, a Buffer, so nothing is written)
  let s = setup(); let err = sink();
  try {
    assert.strictEqual(await main(['--countinghouse', s.ch, '--ch-local', s.cl], {stdout: sink(), stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([], 'huge')}), 1);
    assert.match(err.text, /release-pins\.json is over 1048576 bytes/); assert.strictEqual(fs.readFileSync(s.releasePins, 'utf8'), s.before);
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
  // (a countinghouse pinned and given below its floor, 8.0.1)
  s = setup({countinghouse: {name: 'countinghouse', version: '7.9.9'}}); err = sink();
  try {
    assert.strictEqual(await main(['--countinghouse', s.ch, '--ch-local', s.cl], {stdout: sink(), stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([])}), 1);
    assert.match(err.text, /floor/); assert.strictEqual(fs.readFileSync(s.releasePins, 'utf8'), s.before);
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
});

test('the arguments: both tarballs, nothing else, each once', async () => {
  for (const argv of [[], ['--countinghouse', 'x.tgz'], ['--ch-local', 'x.tgz'], ['--countinghouse', 'a', '--ch-local', 'b', '--write'], ['--countinghouse'], ['--countinghouse', 'a', '--countinghouse', 'b', '--ch-local', 'c']]) {
    const err = sink();
    assert.strictEqual(await main(argv, {stdout: sink(), stderr: err, npmIo: fakeNpm([])}), 1, JSON.stringify(argv));
    assert.match(err.text, /usage: node scripts\/runtime-lockfile\.js --countinghouse <tarball> --ch-local <tarball> \[--print\]/);
  }
});

test('it is a release step, not shipped: package.json\'s files leave scripts/ out', () => {
  const files = require('../package.json').files;
  assert.ok(Array.isArray(files) && !files.some((f) => f.replace(/\/$/, '') === 'scripts' || f.startsWith('scripts/')), JSON.stringify(files));
});
