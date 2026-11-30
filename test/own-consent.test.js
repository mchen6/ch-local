'use strict';
require('./tmp-dirs');
// R1, informed consent (the smaller form): `ch-local add-module` compares a re-add with the earlier add the home records
// (its stored copy and own.json's entry). After the question line come two lines: the code against that copy, by file
// hashes, and what it can reach against the earlier package (calls, origin, permissions). Then the existing reach lines,
// then "Add it? [y/N]". With no earlier add recorded, one line says so. Every line is business's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {layout} = require('../lib/home');
const {installedHome} = require('./install-helpers');
const {addModule, removeModule} = require('../lib/own-command');
const {readOwnRecord} = require('../lib/own-record');

const SVC = 'urn:countinghouse-test:serviceID:toolService';
function writeModule(dir, {name = 'my-tool', version = '1.0.0', calls = [], remotes = undefined, permissions = undefined, files = {}} = {}) {
  fs.mkdirSync(path.join(dir, 'handlers', 'toolService'), {recursive: true});
  const ch = {role: 'scenario', calls};
  if (remotes !== undefined) ch.remotes = remotes;
  if (permissions !== undefined) ch.permissions = permissions;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version, countinghouse: ch}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name, serviceList: {[SVC]: {actionList: [{name: 'run'}]}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'toolService', 'run.js'), 'module.exports = async () => ({output: {ok: true}});\n');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    if (text == null) fs.rmSync(path.join(dir, rel)); else fs.writeFileSync(path.join(dir, rel), text);
  }
  return fs.realpathSync.native(dir);
}
const enforceFile = (where) => path.join(where.app, 'node_modules', 'countinghouse', 'lib', 'fs-broker', 'virtual-drive.js');
function setup() {
  const base = fs.realpathSync.native(tmp('ch-consent-'));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  fs.chmodSync(home, 0o700);
  installedHome(home, ['ci-failure-triage']);
  const where = layout({COUNTINGHOUSE_HOME: home});
  fs.mkdirSync(path.join(where.app, 'node_modules', 'countinghouse', 'lib', 'fs-broker'), {recursive: true});
  fs.writeFileSync(enforceFile(where), '');
  return {base, home, where};
}
const ioWith = (home, answers) => Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, answers}), {interactive: true, stdoutTTY: true});
// (no liveness check given: a runtime may be running, so the same code is asked again, as add-module does then)
const ioAsked = (home, answers) => Object.assign(ioWith(home, answers), {alive: undefined});
// the question's lines: the first, then the two summary lines, in order
const linesOf = (out) => out.split('\n');
// a stored copy is read-only: made writable before it is taken away, as a hand deletion would
function removeCopy(dir) {
  const open = (p) => { const st = fs.lstatSync(p); fs.chmodSync(p, st.isDirectory() ? 0o700 : 0o600); if (st.isDirectory()) for (const e of fs.readdirSync(p)) open(path.join(p, e)); };
  open(dir);
  fs.rmSync(dir, {recursive: true, force: true});
}
const NONE = "No earlier add of my-tool is recorded in this home, so there's nothing to compare it with.";
const ORIGIN = (o) => [{name: 'api', url: `${o}/mcp`, credential: 'MY_TOOL_KEY'}];

test('first add: one line says there is no earlier add, right after the question line', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  const lines = linesOf(io.out);
  assert.match(lines[0], /^Add your own module my-tool 1\.0\.0 \(code [0-9a-f]{12}, 3 files\)\?$/);
  assert.strictEqual(lines[1], NONE);
  assert.strictEqual(lines[2], 'It runs inside the same countinghouse runtime as your packs.');
});

test('re-add unchanged: the code and what it can reach are the same as before', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  // (answered no: the same code stays added, and nothing waits on a runtime)
  const io = ioAsked(home, ['n']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  const lines = linesOf(io.out);
  assert.strictEqual(lines[1], 'The code is the same as the copy you added before.');
  assert.strictEqual(lines[2], 'What it can reach is the same as before.');
  assert.strictEqual(lines[3], 'It runs inside the same countinghouse runtime as your packs.');
});

test('code changed: files changed, added and removed, named, from the stored record (never the new package)', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'), {files: {'lib/a.js': 'a', 'lib/b.js': 'b'}});
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  const old = readOwnRecord(where).modules['my-tool'];
  // a new version: run.js changed, lib/b.js removed, lib/c.js added (package.json changes too: its version)
  writeModule(dir, {version: '1.1.0', files: {'lib/b.js': null, 'lib/c.js': 'c', 'handlers/toolService/run.js': 'module.exports = async () => ({output: {ok: false}});\n'}});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  const lines = linesOf(io.out);
  assert.match(lines[0], /^Add your own module my-tool 1\.1\.0 /);
  assert.strictEqual(lines[1], `Since you added my-tool 1.0.0 (code ${old.tree.slice(0, 12)}): 2 files changed, 1 added, 1 removed: handlers/toolService/run.js, lib/b.js, lib/c.js, package.json`);
  assert.strictEqual(lines[2], 'What it can reach is the same as before.');
});

test('code changed in more than 8 files: 8 named, and how many more', async () => {
  const {base, home, where} = setup();
  const many = Object.fromEntries(Array.from({length: 12}, (_, i) => [`lib/f${String(i).padStart(2, '0')}.js`, 'x']));
  const dir = writeModule(path.join(base, 'work', 'mine'), {files: many});
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, {files: Object.fromEntries(Object.keys(many).map((k) => [k, 'y']))});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.match(linesOf(io.out)[1], /: 12 files changed, 0 added, 0 removed: lib\/f00\.js, lib\/f01\.js, lib\/f02\.js, lib\/f03\.js, lib\/f04\.js, lib\/f05\.js, lib\/f06\.js, lib\/f07\.js, and 4 more$/);
});

test('reach widened and narrowed: calls, the origin, permissions, each named, in order', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'), {calls: ['ch-access-github/s.ch_access_github'],
    remotes: ORIGIN('https://api.one.invalid'), permissions: {fs: [{path: '/a', access: 'r'}], env: ['OLD_VAR']}});
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, {calls: ['ch-step-redact/s.ch_step_redact'], remotes: ORIGIN('https://api.two.invalid'),
    permissions: {fs: [{path: '/a', access: 'rw'}], net: [{host: 'h.invalid'}]}});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.strictEqual(linesOf(io.out)[2], 'What it can reach changed: it now also calls ch-step-redact; it no longer calls ch-access-github; it now reaches https://api.two.invalid instead of https://api.one.invalid; '
    + 'it now asks for the path /a (read and write), the network host h.invalid; it no longer asks for the path /a (read), the environment variable OLD_VAR');
});

test('an origin that appears or disappears', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, {remotes: ORIGIN('https://api.one.invalid')});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.strictEqual(linesOf(io.out)[2], 'What it can reach changed: it now reaches https://api.one.invalid');
  writeModule(dir, {});
  const io2 = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io2, {where}), 0, io2.err);
  assert.strictEqual(linesOf(io2.out)[2], 'What it can reach changed: it no longer reaches https://api.one.invalid');
});

test('re-add after remove-module: no earlier add is recorded', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  assert.strictEqual(await removeModule({name: 'my-tool'}, ioWith(home, []), {where}), 0);
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.strictEqual(linesOf(io.out)[1], NONE);
});

test('an earlier add whose stored copy is no longer whole: the code can\'t be compared; the calls only, said so', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'), {calls: ['ch-access-github/s.ch_access_github']});
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  const old = readOwnRecord(where).modules['my-tool'];
  removeCopy(path.join(where.own, 'my-tool', old.tree));
  // (a new version, the same calls; the same tree would be the same code, copy or not)
  writeModule(dir, {calls: ['ch-access-github/s.ch_access_github'], version: '1.0.1'});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  const lines = linesOf(io.out);
  assert.strictEqual(lines[1], `You added my-tool 1.0.0 (code ${old.tree.slice(0, 12)}) before, but that copy is no longer whole here, so the code can't be compared.`);
  assert.strictEqual(lines[2], 'It calls the same modules as before. Its origin and permissions can\'t be compared without that copy.');
  writeModule(dir, {calls: ['ch-step-redact/s.ch_step_redact']});
  removeCopy(path.join(where.own, 'my-tool', readOwnRecord(where).modules['my-tool'].tree));
  const io2 = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io2, {where}), 0, io2.err);
  assert.strictEqual(linesOf(io2.out)[2], 'What it calls changed: it now also calls ch-step-redact; it no longer calls ch-access-github. Its origin and permissions can\'t be compared without that copy.');
});

test('the same tree with its copy gone is still the same code (the hash says so)', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  removeCopy(path.join(where.own, 'my-tool', readOwnRecord(where).modules['my-tool'].tree));
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.deepStrictEqual(linesOf(io.out).slice(1, 3), ['The code is the same as the copy you added before.', 'What it can reach is the same as before.']);
});

test('a remote with no credential is compared too: never "the same" while it reaches somewhere new', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, {remotes: [{name: 'x', url: 'https://plain.invalid/mcp'}]});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.strictEqual(linesOf(io.out)[2], 'What it can reach changed: it now reaches https://plain.invalid');
});

test('a tree that differs only in a folder says so, never "the same code"', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  fs.mkdirSync(path.join(dir, 'extra'));
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.match(linesOf(io.out)[1], /: 0 files changed, 1 added, 0 removed: extra\/$/);
});

test('what it can reach is listed 8 at a time, then how many more', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, {permissions: {env: Array.from({length: 11}, (_, i) => `VAR_${String(i).padStart(2, '0')}`)}});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.match(linesOf(io.out)[2], /^What it can reach changed: it now asks for the environment variable VAR_00, .*the environment variable VAR_07, and 3 more$/);
});

