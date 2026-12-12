'use strict';
require('./tmp-dirs');
// scripts/acceptance-pinned.js: the parts that run without a build. The whole
// run is by hand (docs/development/acceptance.md, "The pinned set").
const test = require('node:test');
const assert = require('node:assert');
const pinned = require('../scripts/acceptance-pinned');

const PACKS = {one: ['@x/scenario-1', '@x/shared', '@x/part-1'], two: ['@x/scenario-2', '@x/shared']};
const PINS = {'@x/scenario-1': {version: '1.0.0'}, '@x/shared': {version: '0.2.0'}, '@x/part-1': {version: '0.3.0'}, '@x/scenario-2': {version: '0.1.0'}};
// a home whose record is exactly the pins
function record() {
  const packs = {};
  const modules = {};
  for (const [p, list] of Object.entries(PACKS)) {
    packs[p] = {from: {release: '1.1.0'}, modules: {}};
    for (const m of list) { packs[p].modules[m] = PINS[m].version; modules[m] = {version: PINS[m].version, role: null}; }
  }
  return {v: 2, packs, modules};
}

test('pinnedSet: a record at exactly the pins has no problem, and the module both packs hold is shared at its one version', () => {
  const r = pinned.pinnedSet({record: record(), pins: PINS, packs: PACKS});
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.shared, {'@x/shared': '0.2.0'});
});

test('pinnedSet: a module active at another version than its pin is a problem, named with both versions', () => {
  const r0 = record();
  r0.modules['@x/part-1'].version = '0.3.1';
  assert.deepStrictEqual(pinned.pinnedSet({record: r0, pins: PINS, packs: PACKS}).problems, ['@x/part-1 is active at 0.3.1, pinned at 0.3.0']);
});

test('pinnedSet: a shared module two packs record at different versions is a problem, even when the active one is the pin', () => {
  const r0 = record();
  r0.packs.two.modules['@x/shared'] = '0.1.9';
  const r = pinned.pinnedSet({record: r0, pins: PINS, packs: PACKS});
  assert.deepStrictEqual(r.problems, ['two records @x/shared at 0.1.9, pinned at 0.2.0', '@x/shared is shared at more than one version: 0.2.0 (one), 0.1.9 (two)']);
  assert.deepStrictEqual(r.shared, {});
});

test('pinnedSet: a pack missing from the record, a module missing from a pack, and a module a pack holds but its list does not, are each a problem', () => {
  const r0 = record();
  delete r0.packs.two;
  delete r0.packs.one.modules['@x/part-1'];
  r0.packs.one.modules['@x/extra'] = '9.9.9';
  assert.deepStrictEqual(pinned.pinnedSet({record: r0, pins: PINS, packs: PACKS}).problems, [
    'one records no @x/part-1',
    'one records @x/extra, which its list does not hold',
    'two is not in the home\'s record']);
});

test('pinnedSet: a module with no pin is a problem, never a pass', () => {
  const pins = {...PINS};
  delete pins['@x/scenario-2'];
  assert.deepStrictEqual(pinned.pinnedSet({record: record(), pins, packs: PACKS}).problems, ['@x/scenario-2 has no pin']);
});

test('the script check says what it is, never the gate', () => {
  assert.match(pinned.SCRIPT_CHECK, /^script check, not the gate: /);
});

// the gate's mirror: npm's packument with exactly two named differences
const NPM = 'https://registry.npmjs.org/';
const MIRROR = 'http://127.0.0.1:4873/';
function packument() {
  const v = (n) => ({name: '@x/self', version: n, dist: {integrity: `sha512-${n}`, tarball: `${NPM}@x/self/-/self-${n}.tgz`,
    attestations: {url: `${NPM}-/npm/v1/attestations/@x/self@${n}`, provenance: {predicateType: 'https://slsa.dev/provenance/v1'}}}});
  return {name: '@x/self', 'dist-tags': {latest: '1.0.1', next: '1.1.0'}, versions: {'1.0.1': v('1.0.1'), '1.1.0': v('1.1.0')}, time: {'1.0.1': '2026-12-11T00:00:00.000Z'}};
}

test('the mirror changes only latest and each tarball URL\'s origin, the path kept', () => {
  const served = pinned.rewritePackument(packument(), {latest: '1.1.0', mirror: MIRROR});
  assert.strictEqual(served['dist-tags'].latest, '1.1.0');
  assert.strictEqual(served['dist-tags'].next, '1.1.0');
  assert.strictEqual(served.versions['1.0.1'].dist.tarball, `${MIRROR}@x/self/-/self-1.0.1.tgz`);
  assert.strictEqual(served.versions['1.1.0'].dist.attestations.url, `${NPM}-/npm/v1/attestations/@x/self@1.1.0`, 'the attestations URL is left as npm has it');
  assert.deepStrictEqual(pinned.packumentDiff({fresh: packument(), served, latest: '1.1.0', mirror: MIRROR}), []);
  // a package other than ch-local: its tags untouched
  const other = pinned.rewritePackument(packument(), {latest: null, mirror: MIRROR});
  assert.strictEqual(other['dist-tags'].latest, '1.0.1');
  assert.deepStrictEqual(pinned.packumentDiff({fresh: packument(), served: other, latest: null, mirror: MIRROR}), []);
});

test('the mirror\'s diff names any other difference', () => {
  const served = () => pinned.rewritePackument(packument(), {latest: '1.1.0', mirror: MIRROR});
  const changed = (edit) => { const s = served(); edit(s); return pinned.packumentDiff({fresh: packument(), served: s, latest: '1.1.0', mirror: MIRROR}); };
  assert.ok(changed((s) => { s.versions['1.1.0'].dist.integrity = 'sha512-other'; }).length > 0, 'an integrity');
  assert.ok(changed((s) => { s.versions['1.1.0'].dist.attestations.url = `${MIRROR}-/npm/v1/attestations/@x/self@1.1.0`; }).length > 0, 'the attestations URL');
  assert.ok(changed((s) => { s.versions['1.2.0'] = s.versions['1.1.0']; }).length > 0, 'a version added');
  assert.ok(changed((s) => { delete s.time; }).length > 0, 'a field dropped');
  assert.ok(changed((s) => { s['dist-tags'].next = '1.0.1'; }).length > 0, 'another tag');
  assert.ok(changed((s) => { s['dist-tags'].latest = '1.0.1'; }).length > 0, 'latest not the RC');
  assert.ok(changed((s) => { s.versions['1.1.0'].dist.tarball = `${MIRROR}@x/self/-/self-1.1.1.tgz`; }).length > 0, 'a tarball path');
  assert.ok(changed((s) => { s.versions['1.1.0'].dist.tarball = `${NPM}@x/self/-/self-1.1.0.tgz`; }).length > 0, 'a tarball left on npm');
  // latest asked for a package that is not ch-local: not changed
  const s = served();
  assert.ok(pinned.packumentDiff({fresh: packument(), served: s, latest: null, mirror: MIRROR}).length > 0, 'latest moved on a package that should keep it');
});

test('a tarball URL whose origin is not exactly npm\'s stops the gate', () => {
  for (const origin of ['http://registry.npmjs.org/', 'https://registry.npmjs.org.invalid/', 'https://registry.npmjs.com/', 'https://registry.yarnpkg.com/']) {
    const doc = packument();
    doc.versions['1.1.0'].dist.tarball = `${origin}@x/self/-/self-1.1.0.tgz`;
    assert.throws(() => pinned.rewritePackument(doc, {latest: '1.1.0', mirror: MIRROR}), /not .*registry\.npmjs\.org/, origin);
    const served = pinned.rewritePackument(packument(), {latest: '1.1.0', mirror: MIRROR});
    assert.ok(pinned.packumentDiff({fresh: doc, served, latest: '1.1.0', mirror: MIRROR}).length > 0, origin);
  }
});

// the gate's mirror, in front of a stand-in npm (fetchImpl)
const crypto = require('node:crypto');
function fakeNpm(tgz, {integrity} = {}) {
  const sri = integrity || `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  const doc = {name: '@x/self', 'dist-tags': {latest: '1.0.1'}, versions: {'1.1.0': {dist: {integrity: sri, tarball: 'https://registry.npmjs.org/@x/self/-/self-1.1.0.tgz'}}}};
  const asked = [];
  const fetchImpl = async (url, opts) => {
    asked.push({url, accept: opts.headers.accept});
    const body = url.endsWith('.tgz') ? tgz : url.includes('/-/npm/v1/attestations/') ? Buffer.from('{"attestations":[]}') : url === 'https://registry.npmjs.org/@x%2fself' ? Buffer.from(JSON.stringify(doc)) : null;
    return {status: body == null ? 404 : 200, headers: {get: () => 'application/octet-stream'}, arrayBuffer: async () => (body == null ? Buffer.from('') : body)};
  };
  return {fetchImpl, asked};
}
const get = async (url, accept = 'application/json') => { const r = await fetch(url, {headers: {accept}}); return {status: r.status, bytes: Buffer.from(await r.arrayBuffer())}; };

test('npmMirror: a packument is npm\'s with self\'s latest and each tarball origin the mirror\'s; a tarball and an attestation are npm\'s bytes', async () => {
  const tgz = Buffer.from('tarball bytes');
  const npm = fakeNpm(tgz);
  const m = await pinned.npmMirror({self: '@x/self', latest: '1.1.0', fetchImpl: npm.fetchImpl});
  try {
    const doc = JSON.parse((await get(`${m.url}@x%2fself`)).bytes.toString('utf8'));
    assert.strictEqual(doc['dist-tags'].latest, '1.1.0');
    assert.strictEqual(doc.versions['1.1.0'].dist.tarball, `${m.url}@x/self/-/self-1.1.0.tgz`);
    const t = await get(doc.versions['1.1.0'].dist.tarball, '*/*');
    assert.ok(t.status === 200 && t.bytes.equals(tgz));
    const a = await get(`${m.url}-/npm/v1/attestations/@x%2fself@1.1.0`);
    assert.strictEqual(a.bytes.toString('utf8'), '{"attestations":[]}');
    assert.deepStrictEqual(m.problems, []);
    assert.strictEqual(m.served.get('@x/self').accept, 'application/json');
    assert.deepStrictEqual(npm.asked.map((x) => x.url), ['https://registry.npmjs.org/@x%2fself', 'https://registry.npmjs.org/@x/self/-/self-1.1.0.tgz', 'https://registry.npmjs.org/-/npm/v1/attestations/@x%2fself@1.1.0']);
  } finally { await m.close(); }
});

test('npmMirror: another package\'s latest is left as npm has it', async () => {
  const npm = fakeNpm(Buffer.from('x'));
  const m = await pinned.npmMirror({self: '@x/other', latest: '9.9.9', fetchImpl: npm.fetchImpl});
  try {
    const doc = JSON.parse((await get(`${m.url}@x%2fself`)).bytes.toString('utf8'));
    assert.strictEqual(doc['dist-tags'].latest, '1.0.1');
  } finally { await m.close(); }
});

test('npmMirror: a tarball whose bytes do not match its served packument\'s integrity is named in problems', async () => {
  const npm = fakeNpm(Buffer.from('tarball bytes'), {integrity: `sha512-${crypto.createHash('sha512').update('other bytes').digest('base64')}`});
  const m = await pinned.npmMirror({self: '@x/self', latest: '1.1.0', fetchImpl: npm.fetchImpl});
  try {
    await get(`${m.url}@x%2fself`);
    await get(`${m.url}@x/self/-/self-1.1.0.tgz`, '*/*');
    assert.strictEqual(m.problems.length, 1);
    assert.match(m.problems[0], /^@x\/self@1\.1\.0: the tarball served does not match/);
  } finally { await m.close(); }
});

test('npmMirror: a tarball asked for before its packument is named in problems', async () => {
  const npm = fakeNpm(Buffer.from('tarball bytes'));
  const m = await pinned.npmMirror({self: '@x/self', latest: '1.1.0', fetchImpl: npm.fetchImpl});
  try {
    await get(`${m.url}@x/self/-/self-1.1.0.tgz`, '*/*');
    assert.strictEqual(m.problems.length, 1);
  } finally { await m.close(); }
});

// the gate's fixtures: a clone at the tag its pin names, at the commit its provenance names
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
function cloneAt(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-pinned-clone-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], {encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'}}).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a'), '1');
  git('add', 'a'); git('commit', '-q', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  git('tag', tag);
  fs.writeFileSync(path.join(dir, 'a'), '2');
  git('commit', '-q', '-am', 'two');
  git('remote', 'add', 'origin', 'https://github.com/o/repo.git');
  return {dir, first, second: git('rev-parse', 'HEAD'), git};
}
const PIN = {version: '0.7.7', repository: 'o/repo', tag: 'v0.7.7'};
const statementFor = (commit, {uri = 'git+https://github.com/o/repo@refs/tags/v0.7.7'} = {}) => ({predicate: {buildDefinition: {resolvedDependencies: [{uri, digest: {gitCommit: commit}}]}}});

test('cloneProblem: a clone whose tag is the commit the provenance names, from the pinned repository, has none', () => {
  const c = cloneAt('v0.7.7');
  try {
    assert.strictEqual(pinned.cloneProblem({dir: c.dir, name: '@x/p', pin: PIN, statement: statementFor(c.first)}), null);
  } finally { fs.rmSync(c.dir, {recursive: true, force: true}); }
});

test('cloneProblem: a tag at another commit, a missing tag, another origin, a statement naming another repository or tag, each fail', () => {
  const c = cloneAt('v0.7.7');
  try {
    const at = (over = {}) => pinned.cloneProblem({dir: c.dir, name: '@x/p', pin: PIN, statement: statementFor(c.first), ...over});
    assert.match(at({statement: statementFor(c.second)}), /tag v0\.7\.7 is .*, not /);
    assert.match(at({pin: {...PIN, tag: 'v0.7.8'}, statement: statementFor(c.first, {uri: 'git+https://github.com/o/repo@refs/tags/v0.7.8'})}), /tag v0\.7\.8 is missing/);
    assert.match(at({statement: statementFor(c.first, {uri: 'git+https://github.com/o/other@refs/tags/v0.7.7'})}), /provenance does not name o\/repo at v0\.7\.7/);
    assert.match(at({statement: statementFor(c.first, {uri: 'git+https://github.com/o/repo@refs/tags/v0.7.6'})}), /provenance does not name o\/repo at v0\.7\.7/);
    assert.match(at({statement: statementFor('not-a-commit')}), /provenance does not name/);
    c.git('remote', 'set-url', 'origin', 'https://github.com/o/repo-fork.git');
    assert.match(at(), /origin is .*, not o\/repo/);
    c.git('remote', 'set-url', 'origin', 'https://github.com/o/repoXgit');
    assert.match(at(), /origin is .*, not o\/repo/);
  } finally { fs.rmSync(c.dir, {recursive: true, force: true}); }
});

test('pinnedSet: a home with one pack only, recorded at exactly its pins, has no problem and shares nothing', () => {
  const r = record();
  delete r.packs.one;
  for (const m of ['@x/scenario-1', '@x/part-1']) delete r.modules[m];
  assert.deepStrictEqual(pinned.pinnedSet({record: r, pins: PINS, packs: {two: PACKS.two}}), {problems: [], shared: {}});
});

test('credentialAsks: the modules an output asks for credentials for, each once, in order of name', () => {
  const out = ['ch-access-sentry needs a credential: in your own terminal run `node "/h/bin/ch-local.js" credentials add ch-access-sentry`',
    'ch-access-linear needs linearTeam: in your own terminal run `node "/h/bin/ch-local.js" settings set ch-access-linear.linearTeam <key>`',
    'ch-access-linear needs a credential: in your own terminal run `node "/h/bin/ch-local.js" credentials add ch-access-linear`',
    'upgraded 1.0.1 -> 1.1.0; rollback undoes it; ch-access-sentry needs a credential: in your own terminal run `x credentials add ch-access-sentry`'].join('\n');
  assert.deepStrictEqual(pinned.credentialAsks(out), ['ch-access-linear', 'ch-access-sentry']);
  assert.deepStrictEqual(pinned.credentialAsks('added sentry-to-linear'), []);
});

test('versionFolders: each module two packs hold has exactly its one version folder in the store; another folder of it is named', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-store-'));
  const place = (name, version) => { fs.mkdirSync(path.join(store, ...name.split('/'), version), {recursive: true}); fs.writeFileSync(path.join(store, ...name.split('/'), `${version}.json`), '{}'); };
  place('@x/shared', '0.2.0');
  place('@x/part-1', '0.3.0');
  place('@x/part-1', '0.2.0');
  assert.deepStrictEqual(pinned.versionFolders({moduleStore: store, shared: {'@x/shared': '0.2.0'}}), []);
  place('@x/shared', '0.1.9');
  assert.deepStrictEqual(pinned.versionFolders({moduleStore: store, shared: {'@x/shared': '0.2.0'}}), ['@x/shared is placed in 2 folders (0.1.9, 0.2.0), not once at 0.2.0']);
  assert.deepStrictEqual(pinned.versionFolders({moduleStore: store, shared: {'@x/none': '1.0.0'}}), ['@x/none is placed in 0 folders (), not once at 1.0.0']);
  fs.rmSync(store, {recursive: true, force: true});
});
