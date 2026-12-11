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
