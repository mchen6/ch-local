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
  assert.strictEqual(lines[1], `Since you added my-tool 1.0.0 (code ${old.tree.slice(0, 12)}): 2 files changed, 1 added, 1 removed: handlers/toolService/run.js, package.json, lib/c.js, lib/b.js`);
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
    + 'it now sends a key to https://api.two.invalid; it no longer sends a key to https://api.one.invalid; '
    + 'it now asks for the path /a (read and write), the network host h.invalid (any port); it no longer asks for the path /a (read), the environment variable OLD_VAR');
});

test('an origin that appears or disappears', async () => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'));
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, {remotes: ORIGIN('https://api.one.invalid')});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.strictEqual(linesOf(io.out)[2], 'What it can reach changed: it now reaches https://api.one.invalid; it now sends a key to https://api.one.invalid');
  writeModule(dir, {});
  const io2 = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io2, {where}), 0, io2.err);
  assert.strictEqual(linesOf(io2.out)[2], 'What it can reach changed: it no longer reaches https://api.one.invalid; it no longer sends a key to https://api.one.invalid');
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

// (the Reviewer's high on #259: "the same" is never said on a real change)
const reachOf = async (setupFirst, then) => {
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'), setupFirst);
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  writeModule(dir, then);
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  return {lines: linesOf(io.out), where, dir, home};
};

test('H1: another action of a module it already called is a change, by its address', async () => {
  const GH = 'ch-access-github/s.ch_access_github';
  const HIDDEN = 'ch-access-github/s.hidden';
  assert.strictEqual((await reachOf({calls: [GH]}, {calls: [GH, HIDDEN]})).lines[2], "What it can reach changed: it now also calls ch-access-github's s.hidden");
  assert.strictEqual((await reachOf({calls: [GH]}, {calls: [HIDDEN]})).lines[2],
    "What it can reach changed: it now also calls ch-access-github's s.hidden; it no longer calls ch-access-github's s.ch_access_github");
});

test('H1: with the copy gone, the calls the record keeps are compared by address too', async () => {
  const GH = 'ch-access-github/s.ch_access_github';
  const {base, home, where} = setup();
  const dir = writeModule(path.join(base, 'work', 'mine'), {calls: [GH]});
  assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
  removeCopy(path.join(where.own, 'my-tool', readOwnRecord(where).modules['my-tool'].tree));
  writeModule(dir, {calls: [GH, 'ch-access-github/s.hidden']});
  const io = ioWith(home, ['y']);
  assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
  assert.strictEqual(linesOf(io.out)[2], "What it calls changed: it now also calls ch-access-github's s.hidden. Its origin and permissions can't be compared without that copy.");
});

test('M1: a key on an origin it already reached is a change; so is the variable it reads', async () => {
  const plainRemote = [{name: 'api', url: 'https://api.one.invalid/mcp'}];
  const keyed = (v) => [{name: 'api', url: 'https://api.one.invalid/mcp', credential: v}];
  assert.strictEqual((await reachOf({remotes: plainRemote}, {remotes: keyed('MY_TOOL_KEY')})).lines[2], 'What it can reach changed: it now sends a key to https://api.one.invalid');
  assert.strictEqual((await reachOf({remotes: keyed('MY_TOOL_KEY')}, {remotes: keyed('OTHER_KEY')})).lines[2], 'What it can reach changed: it now sends the key from OTHER_KEY instead of MY_TOOL_KEY');
  assert.strictEqual((await reachOf({remotes: keyed('MY_TOOL_KEY')}, {remotes: plainRemote})).lines[2], 'What it can reach changed: it no longer sends a key to https://api.one.invalid');
});

test('M2: permissions are compared by their values, never by what is shown of them', async () => {
  const long = (end) => `/data/${'x'.repeat(90)}${end}`;
  assert.notStrictEqual((await reachOf({permissions: {fs: [{path: long('A'), access: 'r'}]}}, {permissions: {fs: [{path: long('B'), access: 'r'}]}})).lines[2], 'What it can reach is the same as before.');
  assert.notStrictEqual((await reachOf({permissions: {env: ['A\u200bB']}}, {permissions: {env: ['A\u200cB']}})).lines[2], 'What it can reach is the same as before.');
  assert.strictEqual((await reachOf({permissions: {net: [{host: 'h.invalid', ports: [443]}]}}, {permissions: {net: [{host: 'h.invalid'}]}})).lines[2],
    'What it can reach changed: it now asks for the network host h.invalid (any port); it no longer asks for the network host h.invalid (port 443)');
});

test('ports: past 8, the 8 and then "and <k> more"', async () => {
  const ports = [80, 443, 8080, 8443, 9000, 9090, 9443, 10000, 10001, 10002, 10003];
  assert.strictEqual((await reachOf({permissions: {net: [{host: 'h.invalid', ports: [443]}]}}, {permissions: {net: [{host: 'h.invalid', ports}]}})).lines[2],
    'What it can reach changed: it now asks for the network host h.invalid (ports 80, 443, 8080, 8443, 9000, 9090, 9443, 10000, and 3 more); '
    + 'it no longer asks for the network host h.invalid (port 443)');
});

test('N1: two different key declarations that can\'t be read, or one and none, are never "the same"', async () => {
  const keyed = (v) => [{name: 'api', url: 'https://api.one.invalid/mcp', credential: v}];
  const plainRemote = [{name: 'api', url: 'https://api.one.invalid/mcp'}];
  const CANT = "What it can reach changed: its key declaration can't be read, so what it sends can't be compared";
  assert.strictEqual((await reachOf({remotes: keyed('BAD-NAME')}, {remotes: keyed('OTHER-BAD')})).lines[2], CANT);
  assert.strictEqual((await reachOf({remotes: keyed('BAD-NAME')}, {remotes: plainRemote})).lines[2], CANT);
  // (the same declaration, unread on both sides, is no change: another version, the same remotes)
  assert.strictEqual((await reachOf({remotes: keyed('BAD-NAME')}, {remotes: keyed('BAD-NAME'), version: '1.0.1'})).lines[2], 'What it can reach is the same as before.');
});

test('N2: permissions that are not strings are compared by their values, never as "[object Object]"', async () => {
  const same = 'What it can reach is the same as before.';
  assert.notStrictEqual((await reachOf({permissions: {fs: [{path: {a: 1}, access: 'r'}]}}, {permissions: {fs: [{path: {b: 2}, access: 'r'}]}})).lines[2], same);
  assert.notStrictEqual((await reachOf({permissions: {net: [{host: {a: 1}}]}}, {permissions: {net: [{host: {b: 2}}]}})).lines[2], same);
  assert.notStrictEqual((await reachOf({permissions: {env: [{a: 1}]}}, {permissions: {env: [{b: 2}]}})).lines[2], same);
});

test('L5: a copy edited in place, or partly gone, is no longer whole', async () => {
  for (const harm of ['edit', 'remove']) {
    const {base, home, where} = setup();
    const dir = writeModule(path.join(base, 'work', 'mine'));
    assert.strictEqual(await addModule({dir}, ioWith(home, ['y']), {where}), 0);
    const copy = path.join(where.own, 'my-tool', readOwnRecord(where).modules['my-tool'].tree);
    const run = path.join(copy, 'handlers', 'toolService', 'run.js');
    fs.chmodSync(path.dirname(run), 0o700);
    fs.chmodSync(run, 0o600);
    if (harm === 'edit') fs.appendFileSync(run, '// edited in place\n'); else fs.rmSync(run);
    writeModule(dir, {version: '1.0.1'});
    const io = ioWith(home, ['y']);
    assert.strictEqual(await addModule({dir}, io, {where}), 0, io.err);
    assert.match(linesOf(io.out)[1], /^You added my-tool 1\.0\.0 \(code [0-9a-f]{12}\) before, but that copy is no longer whole here/, harm);
  }
});

test('L5: one file changed is said in the singular; the changed are named before the added', async () => {
  const many = Object.fromEntries(Array.from({length: 9}, (_, i) => [`lib/a${i}.js`, 'x']));
  const {lines} = await reachOf({}, {files: Object.assign({'handlers/toolService/run.js': 'module.exports = async () => ({output: {ok: 2}});\n'}, many)});
  // (the new lib/ folder counts as an added entry)
  assert.match(lines[1], /: 1 file changed, 10 added, 0 removed: handlers\/toolService\/run\.js, lib\/, lib\/a0\.js, /);
});

test('L5: a file name that would move the cursor is shown with ? in its place', {skip: process.platform === 'win32' && 'Windows forbids the name'}, async () => {
  const {lines} = await reachOf({}, {files: {'lib/\u001b[2Jx.js': 'x'}});
  assert.ok(!lines[1].includes('\u001b'), lines[1]);
  assert.match(lines[1], /lib\/\?\[2Jx\.js/);
});

