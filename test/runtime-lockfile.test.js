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

// a working copy of the shipped release-pins.json, with the two tarballs beside it
function setup({chLocal = {name: SELF.name, version: SELF.version}, countinghouse = {name: 'countinghouse', version: '8.0.0'}, pins = null, chLocalFiles = {}} = {}) {
  const dir = tmp('ch-runtime-lock-');
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'), 'utf8'));
  if (pins != null) doc.pins = Object.assign({}, doc.pins, pins);
  const releasePins = path.join(dir, 'release-pins.json');
  fs.writeFileSync(releasePins, JSON.stringify(doc, null, 2) + '\n');
  const ch = path.join(dir, 'countinghouse.tgz'); fs.writeFileSync(ch, packageTgz(countinghouse));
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
    assert.strictEqual(lock.packages['node_modules/countinghouse'].resolved, 'file:tarballs/countinghouse-8.0.0.tgz');
    assert.strictEqual(lock.packages[`node_modules/${SELF.name}`].version, SELF.version);
    delete after.runtime.lockfile; delete before.runtime.lockfile;
    assert.deepStrictEqual(after, before, 'only runtime.lockfile changes');
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(s.releasePins, 'utf8'))), Object.keys(JSON.parse(s.before)), 'the keys keep their order');
    assert.ok(fs.readFileSync(s.releasePins, 'utf8').endsWith('}\n'));
    // (npm is asked for a lockfile only: no install, no scripts, no optional dependencies)
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].args, ['install', '--package-lock-only', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund']);
    assert.ok(!fs.existsSync(calls[0].cwd), 'its working folder is removed');
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
});

test('ch-local\'s tarball bundles its dependencies, as the real one does, and is read all the same', async () => {
  // (ch-local 1.0.0's tarball holds package/node_modules/@sigstore/...: lib/tar.js refuses those members unless read as bundled)
  const s = setup({chLocal: {name: SELF.name, version: SELF.version, bundleDependencies: ['bundled']}, chLocalFiles: {'node_modules/bundled/package.json': '{"name":"bundled","version":"1.0.0"}'}});
  const err = sink();
  try {
    assert.strictEqual(await main(['--countinghouse', s.ch, '--ch-local', s.cl, '--print'], {stdout: sink(), stderr: err, releasePins: s.releasePins, npmIo: fakeNpm([])}), 0, err.text);
  } finally { fs.rmSync(s.dir, {recursive: true, force: true}); }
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
    [{countinghouse: {name: 'not-countinghouse', version: '8.0.0'}}, /names not-countinghouse, not countinghouse/],
    [{chLocal: {name: SELF.name, version: '9.9.9'}}, new RegExp(`is 9\\.9\\.9, not this checkout's ${SELF.version.replace(/\./g, '\\.')}`)],
    [{pins: {countinghouse: {version: '8.0.1', integrity: DEP}}}, /countinghouse is 8\.0\.0, not its pinned 8\.0\.1/],
    [{pins: {countinghouse: {version: '8.0.0', integrity: DEP}}}, /countinghouse's integrity is not its pin's/]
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

test('the arguments: both tarballs, nothing else', async () => {
  for (const argv of [[], ['--countinghouse', 'x.tgz'], ['--ch-local', 'x.tgz'], ['--countinghouse', 'a', '--ch-local', 'b', '--write'], ['--countinghouse']]) {
    const err = sink();
    assert.strictEqual(await main(argv, {stdout: sink(), stderr: err, npmIo: fakeNpm([])}), 1, JSON.stringify(argv));
    assert.match(err.text, /usage: node scripts\/runtime-lockfile\.js --countinghouse <tarball> --ch-local <tarball> \[--print\]/);
  }
});

test('it is a release step, not shipped: package.json\'s files leave scripts/ out', () => {
  const files = require('../package.json').files;
  assert.ok(Array.isArray(files) && !files.some((f) => f.replace(/\/$/, '') === 'scripts' || f.startsWith('scripts/')), JSON.stringify(files));
});
