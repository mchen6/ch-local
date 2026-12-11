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
