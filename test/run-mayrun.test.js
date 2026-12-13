'use strict';
require('./tmp-dirs');
// run.json's mayRun: the module versions the runtime may have open though `loaded` doesn't name them. What reads it
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const {heldBy} = require('../lib/run-liveness');
const gc = require('../lib/gc');
const store = require('../lib/module-store');
const rec = require('../lib/module-record');
const {inUseFor} = require('../lib/install-plan');
const {layout} = require('../lib/home');
const {packageTgz} = require('./tgz');
const {tmp} = require('./fake-io');

test('heldBy: the versions a run may have open, loaded\'s and mayRun\'s, each once; none is not held', () => {
  const run = {loaded: {a: '1.0.0', b: ['1.0.0', '2.0.0']}, mayRun: {a: '1.1.0', b: '2.0.0', c: ['3.0.0', '3.1.0']}};
  assert.deepStrictEqual(heldBy(run, 'a'), ['1.0.0', '1.1.0']);
  assert.deepStrictEqual(heldBy(run, 'b'), ['1.0.0', '2.0.0']);
  assert.deepStrictEqual(heldBy(run, 'c'), ['3.0.0', '3.1.0']);
  assert.deepStrictEqual(heldBy(run, 'd'), []);
  assert.deepStrictEqual(heldBy(run, 'constructor'), []);
  assert.deepStrictEqual(heldBy(run).sort(), ['a', 'b', 'c']);
  assert.deepStrictEqual(heldBy({loaded: {}, mayRun: {}}), []);
});

test('heldBy: can\'t be told is null, never none: no mayRun, one that isn\'t names and versions, or a version not known', () => {
  for (const run of [null, {}, {loaded: {}}, {loaded: {a: '1.0.0'}}, {loaded: {}, mayRun: null}, {loaded: {}, mayRun: []}, {loaded: {}, mayRun: 'a'}, {loaded: {}, mayRun: {a: 1}}, {loaded: {}, mayRun: {a: [2]}}, {mayRun: {}}, {loaded: [], mayRun: {}}]) {
    assert.strictEqual(heldBy(run, 'a'), null, JSON.stringify(run));
    assert.strictEqual(heldBy(run), null, JSON.stringify(run));
  }
  // (it may run, at a version that isn't known: its name is, another module's versions are)
  const run = {loaded: {b: '1.0.0'}, mayRun: {a: ['1.0.0', null]}};
  assert.strictEqual(heldBy(run, 'a'), null);
  assert.deepStrictEqual(heldBy(run, 'b'), ['1.0.0']);
  assert.deepStrictEqual(heldBy(run).sort(), ['a', 'b']);
});

const RELEASE = {packs: {a: {packages: ['@t/ch-pack-a', '@t/ch-step-x']}}};
const roleOf = (name) => (/ch-pack-/.test(name) ? 'scenario' : 'part');
function home(run) {
  const w = layout({COUNTINGHOUSE_HOME: tmp('ch-mayrun-')});
  for (const [name, version] of [['@t/ch-pack-a', '1.0.0'], ['@t/ch-step-x', '1.0.0'], ['@t/ch-step-x', '0.9.0'], ['@t/ch-step-x', '0.8.0']]) {
    const bytes = packageTgz({name, version, countinghouse: {role: roleOf(name)}});
    store.placeModule(w, name, bytes, {version, integrity: require('../lib/integrity').integrityOf(bytes)}, {inUse: () => false});
  }
  rec.writeModulesRecord(w, {runtime: {versions: {}}, release: {version: '0.9.0', security: null}, unreleased: false, packs: {a: {from: {release: '0.9.0'}, modules: {'@t/ch-pack-a': '1.0.0', '@t/ch-step-x': '1.0.0'}}}}, {roleOf, release: RELEASE});
  const dir = path.join(w.run, 'here-1-0a1b2c3d');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({host: 'here', pid: 1, startedAt: Date.now(), ...run}));
  return w;
}
const AT = {alive: (pid) => pid === 1, hostname: 'here'};
const left = (w) => fs.readdirSync(path.join(w.moduleStore, '@t', 'ch-step-x')).filter((n) => store.VERSION.test(n)).sort();

test('collection keeps the versions a live start may have open, and an install takes them for used', () => {
  const w = home({loaded: {'@t/ch-pack-a': '1.0.0'}, mayRun: {'@t/ch-step-x': '0.9.0'}});
  assert.strictEqual(inUseFor(w, AT)('@t/ch-step-x', '0.9.0'), true);
  assert.strictEqual(inUseFor(w, AT)('@t/ch-step-x', '0.8.0'), false);
  assert.strictEqual(gc.collectStore(w, AT).problem, undefined);
  assert.deepStrictEqual(left(w), ['0.9.0', '1.0.0']);
});

test('collection keeps every version of a module a live start may have open at a version not known, whole or not, and no other module\'s', () => {
  const w = home({loaded: {'@t/ch-pack-a': '1.0.0'}, mayRun: {'@t/ch-step-x': ['0.9.0', null]}});
  // (cut short: its marker is gone)
  fs.rmSync(path.join(w.moduleStore, '@t', 'ch-step-x', '0.8.0.json'));
  for (const [name, version] of [['@t/ch-pack-a', '0.9.0'], ['@t/ch-step-x', '0.7.0']]) {
    const bytes = packageTgz({name, version, countinghouse: {role: roleOf(name)}});
    store.placeModule(w, name, bytes, {version, integrity: require('../lib/integrity').integrityOf(bytes)}, {inUse: () => false});
  }
  // (an install goes by the versions named: it replaces an incomplete one that isn't)
  assert.strictEqual(inUseFor(w, AT)('@t/ch-step-x', '0.8.0'), false);
  const r = gc.collectStore(w, AT);
  assert.strictEqual(r.problem, undefined);
  assert.deepStrictEqual(left(w), ['0.7.0', '0.8.0', '0.9.0', '1.0.0']);
  // (the word remove-pack goes by: "its files go once no running client uses them")
  assert.strictEqual(r.kept.find((k) => k.dir === path.join(w.moduleStore, '@t', 'ch-step-x', '0.7.0')).why, 'running');
  assert.deepStrictEqual(r.removed, [path.join(w.moduleStore, '@t', 'ch-pack-a', '0.9.0')]);
});

// ch-local 1.0.2's own collection, its code as released (the comment lines left out): a home both versions use
test('ch-local 1.0.2\'s collection reads a run.json with mayRun as it reads one without', () => {
  const file = path.join(__dirname, '..', 'lib', 'gc.js');
  const old = new Module(file, module);
  old.filename = file;
  old.paths = module.paths;
  old._compile(fs.readFileSync(path.join(__dirname, 'fixtures', 'gc-1.0.2', 'gc.js'), 'utf8'), file);
  const of = (run) => {
    const w = home(run);
    const r = old.exports.collectStore(w, AT);
    const under = (d) => path.relative(w.home, d).split(path.sep).join('/');
    return {problem: r.problem, removed: r.removed.map(under).sort(), kept: r.kept.map((k) => `${under(k.dir)} ${k.why}`).sort(), left: left(w), aside: old.exports.keepOldTreesAside(w, AT)};
  };
  const loaded = {'@t/ch-pack-a': '1.0.0', '@t/ch-step-x': '0.9.0'};
  const without = of({loaded});
  assert.deepStrictEqual([without.problem, without.left], [undefined, ['0.9.0', '1.0.0']]);
  for (const mayRun of [{}, {'@t/ch-step-x': '0.8.0'}, {'@t/ch-step-x': ['0.8.0', null], 'my-tool': 'a'.repeat(64)}]) assert.deepStrictEqual(of({loaded, mayRun}), without, JSON.stringify(mayRun));
  // (and one with homeSeen, lib/home-applied.js)
  const at = {at: '1765612345000000000', ino: '4242'};
  for (const homeSeen of [null, {modules: at, settings: at, own: {at: '0', ino: '0'}, credentials: at}]) assert.deepStrictEqual(of({loaded, mayRun: {}, homeSeen}), without, JSON.stringify(homeSeen));
});
