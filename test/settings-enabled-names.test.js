'use strict';
require('./tmp-dirs');
// The name in `ch-local settings set enabled.<name> on|off`: the full or short name of an installed module, one's own
// included, or of the main module of a pack this ch-local can install or the home holds back. Stored by its full name.
// Any other name is refused, nothing changed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {main} = require('../bin/ch-local');
const {readSettings, setSetting, isOn} = require('../lib/settings');
const {layout} = require('../lib/home');
const {readModulesRecord} = require('../lib/module-record');
const {writeOwnRecord} = require('../lib/own-record');
const {install} = require('../lib/install');
const {addPack, removePack, status} = require('../lib/packs-command');
const {rollback} = require('../lib/rollback');
const {resolve} = require('../lib/module-values');
const {chLocal} = require('../lib/command-line');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm} = require('./install-helpers');

const CI = '@countinghouse/ch-pack-ci-failure-triage';
const OTHER = '@countinghouse/ch-pack-other';
const PART = '@countinghouse/ch-access-github';
const short = (m) => m.replace(/^@[^/]+\//, '');

async function installed({packs = ['ci-failure-triage']} = {}) {
  const home = tmp('ch-home-');
  const r = release();
  r.allow.release = {version: '0.2.0', security: null};
  const io = (extra = {}) => Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm(), ...extra}), {release: r.allow});
  assert.strictEqual(await install({pack: packs[0], from: r.from}, io(), r.allow), 0);
  for (const pack of packs.slice(1)) assert.strictEqual(await addPack({pack, from: r.from}, io(), r.allow), 0);
  const where = layout({COUNTINGHOUSE_HOME: home}, () => '/nowhere');
  const file = path.join(home, 'settings.json');
  const h = {
    home, r, where, io, file,
    // a command, at a terminal that answers yes, or (headless) without one
    async run(argv, {headless = false} = {}) {
      const o = Object.assign(io(), {interactive: !headless});
      o.ask = async (q) => { o.asked.push(q); return 'y'; };
      return {code: await main(argv, o), out: o.out, err: o.err, asked: o.asked};
    },
    set: (name, value, opts) => h.run(['settings', 'set', `enabled.${name}`, value], opts),
    values: () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).values : null),
    write: (values) => fs.writeFileSync(file, JSON.stringify({version: 1, values})),
    history: () => { try { return fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => /^enabled\./.test(l.setting)); } catch (e) { return []; } },
    own: (...names) => writeOwnRecord(where, {v: 1, modules: Object.fromEntries(names.map((n) => [n, {tree: 'a'.repeat(64), version: '1.0.0', friendlyName: short(n), addedAt: '2026-01-01T00:00:00.000Z', from: home, calls: []}]))}),
    cmd: (args) => chLocal(where, args),
    on: (m) => isOn(readSettings(where), readModulesRecord(where), m)
  };
  return h;
}
// refused: exit 2, why said, the settings and the history as they were
async function refused(h, name, value, why, opts) {
  const [values, history] = [h.values(), h.history()];
  const r = await h.set(name, value, opts);
  assert.strictEqual(r.code, 2, `${name} ${value}: ${r.out}${r.err}`);
  assert.ok(r.err.includes(why), `${name} ${value}: ${r.err}`);
  assert.deepStrictEqual([h.values(), h.history(), r.asked, r.out], [values, history, [], ''], `${name} ${value}: nothing changed, nothing asked`);
}

test('an installed module by its short name: its full name is stored and recorded, and the module is off', async () => {
  const h = await installed();
  const off = await h.set(short(CI), 'off', {headless: true});
  assert.strictEqual(off.code, 0, off.err);
  assert.deepStrictEqual(h.values(), {[`enabled.${CI}`]: false});
  assert.ok(off.out.startsWith(`enabled.${CI}: on -> off; `), off.out);
  assert.strictEqual(h.on(CI), false);
  // (on by the short name past an off by the full one is the loosening it is)
  const headless = await h.set(short(CI), 'on', {headless: true});
  assert.strictEqual(headless.code, 2, headless.out);
  assert.ok(headless.err.includes(`changing enabled.${CI} to on loosens a guarding setting`) && headless.err.includes(h.cmd(`settings set enabled.${CI} on`)), headless.err);
  assert.deepStrictEqual(h.values(), {[`enabled.${CI}`]: false});
  const on = await h.set(short(CI), 'on');
  assert.strictEqual(on.code, 0, on.err);
  assert.strictEqual(on.asked.length, 1);
  assert.deepStrictEqual(h.history().map((l) => [l.setting, l.old, l.new]), [[`enabled.${CI}`, true, false], [`enabled.${CI}`, false, true]]);
});

test('a module of the user\'s own, by its full and its short name', async () => {
  const h = await installed();
  h.own('my-tool', '@me/helper');
  for (const [given, full] of [['my-tool', 'my-tool'], ['@me/helper', '@me/helper'], ['helper', '@me/helper']]) {
    h.write({});
    const r = await h.set(given, 'off');
    assert.strictEqual(r.code, 0, r.err);
    assert.deepStrictEqual(h.values(), {[`enabled.${full}`]: false}, given);
    assert.doesNotMatch(r.out + r.err, /not checked/);
  }
});

test('a name nothing has is refused, on and off, full and short; so is a part of a pack that isn\'t installed', async () => {
  const h = await installed();
  for (const name of [`${CI}e`, `${short(CI)}e`, '@acme/nosuch', 'constructor', '@countinghouse/ch-step-other', 'ch-step-other']) {
    for (const value of ['off', 'on']) await refused(h, name, value, `no module that can be turned on or off is named ${name}; `);
  }
  assert.throws(() => setSetting(h.where, 'enabled.@acme/nosuch', 'off'), (e) => e.code === 'SETTING_UNKNOWN', 'from code too');
});

test('a short name more than one module has is refused with their full names, an exact full name wins', async () => {
  const h = await installed();
  h.own('@me/ch-pack-other', '@me/helper', '@you/helper', short(CI));
  // (two of one's own; one's own and a pack that can be installed)
  await refused(h, 'helper', 'off', 'more than one module is named helper: @me/helper, @you/helper; give the full name; nothing was changed');
  await refused(h, short(OTHER), 'off', `more than one module is named ${short(OTHER)}: @me/ch-pack-other, ${OTHER}; give the full name; nothing was changed`);
  // (the full name of one's own module is another's short name)
  const r = await h.set(short(CI), 'off');
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(h.values(), {[`enabled.${short(CI)}`]: false});
});

test('the module asked about removed before the answer: another one of that short name is not turned on in its place', async () => {
  const h = await installed();
  h.own('helper', '@me/helper');
  const off = {'enabled.helper': false, 'enabled.@me/helper': false};
  h.write(off);
  const io = Object.assign(h.io(), {interactive: true});
  io.ask = async (q) => { io.asked.push(q); h.own('@me/helper'); return 'y'; };
  assert.strictEqual(await main(['settings', 'set', 'enabled.helper', 'on'], io), 1, io.out);
  assert.ok(io.asked.length === 1 && io.asked[0].includes('enabled.helper '), io.asked.join('|'));
  assert.match(io.err, /enabled\.helper was changed by another writer meanwhile; nothing was changed; run it again/);
  assert.deepStrictEqual([h.values(), h.history()], [off, []]);
});

test('a part, by its short name too, is refused as a part, naming the modules that call it', async () => {
  const h = await installed();
  for (const name of [PART, short(PART)]) {
    await refused(h, name, 'off', 'ch-access-github is a part: it runs while a module that calls it is on (ch-pack-ci-failure-triage). Turn that module off instead.');
  }
});

test('a pack this ch-local can install is turned off before its install, and stays off after it', async () => {
  for (const name of [OTHER, short(OTHER)]) {
    const h = await installed();
    const off = await h.set(name, 'off');
    assert.strictEqual(off.code, 0, off.err);
    assert.deepStrictEqual(h.values(), {[`enabled.${OTHER}`]: false});
    assert.strictEqual(await addPack({pack: 'other', from: h.r.from}, h.io(), h.r.allow), 0);
    assert.deepStrictEqual(h.values(), {[`enabled.${OTHER}`]: false});
    assert.strictEqual(h.on(OTHER), false, name);
  }
});

test('a pack turned off, removed and added again as before: removed, it is turned off once more by either name', async () => {
  const h = await installed({packs: ['ci-failure-triage', 'other']});
  assert.strictEqual(await removePack({pack: 'other'}, h.io()), 0);
  assert.strictEqual((await h.set(short(OTHER), 'off')).code, 0);
  assert.strictEqual(await addPack({pack: 'other', from: h.r.from}, h.io(), h.r.allow), 0);
  assert.strictEqual(h.on(OTHER), false);
});

test('a pack\'s own name is no module\'s: refused with the setting to use, unless a module of the user\'s own has that name', async () => {
  const h = await installed();
  // (installed, and one that can be)
  for (const [pack, module] of [['ci-failure-triage', CI], ['other', OTHER]]) {
    for (const value of ['off', 'on']) await refused(h, pack, value, `${pack} is a pack, not a module: run \`${h.cmd(`settings set enabled.${module} ${value}`)}\`; nothing was changed`);
  }
  h.own('other');
  assert.strictEqual((await h.set('other', 'off')).code, 0);
  assert.deepStrictEqual(h.values(), {'enabled.other': false});
});

// A pack the release returned to doesn't have: recorded, not loaded, and back with the newer release
async function heldBack() {
  const h = await installed();
  const r2 = release();
  r2.allow.release = {version: '0.3.0', security: null};
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, h.io(), r2.allow), 0);
  assert.strictEqual(await addPack({pack: 'other', from: r2.from}, h.io(), r2.allow), 0);
  assert.strictEqual(await rollback({}, h.io()), 0);
  assert.deepStrictEqual(Object.keys(readModulesRecord(h.where).held), ['other']);
  // (the release returned to ships no such pack)
  h.r.allow.packs = {'ci-failure-triage': h.r.allow.packs['ci-failure-triage']};
  return {...h, newer: r2.allow};
}

test('a pack a rollback holds back is turned off by either name, and stays off when the newer release is returned to', async () => {
  for (const name of [OTHER, short(OTHER)]) {
    const h = await heldBack();
    const off = await h.set(name, 'off', {headless: true});
    assert.strictEqual(off.code, 0, off.err);
    assert.deepStrictEqual(h.values(), {[`enabled.${OTHER}`]: false});
    assert.strictEqual(await rollback({}, h.io()), 0);
    assert.deepStrictEqual(Object.keys(readModulesRecord(h.where).packs).sort(), ['ci-failure-triage', 'other']);
    assert.strictEqual(h.on(OTHER), false, 'not loaded');
    const st = Object.assign(h.io(), {release: h.newer});
    await status({}, st);
    assert.match(st.out, /ch-pack-other .*not loaded: turned off/);
  }
});

test('a pack held back is turned on again only as a loosening, which loads nothing; its short name counts among the others', async () => {
  const h = await heldBack();
  assert.strictEqual((await h.set(short(OTHER), 'off')).code, 0);
  assert.strictEqual((await h.set(short(OTHER), 'on', {headless: true})).code, 2);
  assert.deepStrictEqual(h.values(), {[`enabled.${OTHER}`]: false});
  const on = await h.set(short(OTHER), 'on');
  assert.deepStrictEqual([on.code, on.asked.length], [0, 1], on.err);
  assert.deepStrictEqual(Object.keys(readModulesRecord(h.where).held), ['other'], 'still held');
  await refused(h, 'other', 'off', 'other is a pack, not a module: ');
  h.own('@me/ch-pack-other');
  await refused(h, short(OTHER), 'off', `more than one module is named ${short(OTHER)}: `);
});

test('what is installed can\'t be read: off by a full name is stored and said as not checked, on and a short name are refused', async () => {
  for (const which of ['modulesRecord', 'ownRecord']) {
    const h = await installed();
    fs.writeFileSync(h.where[which], '{');
    for (const name of ['@acme/nosuch', 'my-tool']) {
      h.write({});
      const r = await h.set(name, 'off', {headless: true});
      assert.strictEqual(r.code, 0, `${which}: ${r.err}`);
      assert.deepStrictEqual(h.values(), {[`enabled.${name}`]: false});
      assert.match(r.out, new RegExp(`^whether a module is named ${name} was not checked: what is installed can't be read \\(.*\\)${name.includes('/') ? '' : `; if ${name} is a short name, nothing is turned off: give the full name`}$`, 'm'), which);
      await refused(h, name, 'on', 'what is installed can\'t be read (');
    }
    h.write({});
    // (the command a line gives is taken from it and run as it stands: it must not be refused in turn)
    const given = async (name, value) => {
      const r = await h.set(name, value);
      const m = /^ch-local: what is installed can't be read \(.*\): run `(.*)`; nothing was changed\n$/.exec(r.err);
      assert.ok(r.code === 2 && m != null, `${which}: ${name} ${value}: ${r.out}${r.err}`);
      assert.strictEqual(m[1], h.cmd(`settings set enabled.${CI} ${value}`));
      const ran = await h.run(m[1].slice(h.cmd('').trimEnd().length).trim().split(' '));
      assert.strictEqual(ran.code, 0, ran.err);
      assert.deepStrictEqual(h.values(), {[`enabled.${CI}`]: value === 'on'});
    };
    await given(short(CI), 'off');
    // (on: a command only where it would be taken)
    if (which === 'ownRecord') await given(short(CI), 'on');
    else await refused(h, short(CI), 'on', `), so ${short(CI)} can't be turned on; nothing was changed`);
    h.write({});
    await refused(h, short(OTHER), 'on', `), so ${short(OTHER)} can't be turned on; nothing was changed`);
    if (which === 'ownRecord') await refused(h, short(PART), 'off', 'ch-access-github is a part: ');
    const full = await h.set(CI, 'off', {headless: true});
    assert.strictEqual(full.code, 0, full.err);
    assert.deepStrictEqual(h.values(), {[`enabled.${CI}`]: false});
    // (on by its full name: only where modules.json, which lists it, was read)
    if (which === 'modulesRecord') await refused(h, CI, 'on', 'what is installed can\'t be read (');
    else assert.deepStrictEqual([(await h.set(CI, 'on')).code, h.values()], [0, {[`enabled.${CI}`]: true}]);
  }
});

test('an entry in the file that names no installed module is kept, and said by settings get and status', async () => {
  const h = await installed();
  h.own('my-tool');
  const dead = {[`enabled.${short(CI)}`]: false, 'enabled.@acme/gone': false, 'enabled.gone-too': true, [`enabled.${OTHER}`]: false, 'enabled.my-tool': false, [`enabled.${CI}`]: true};
  h.write(dead);
  const lines = [
    `enabled.${short(CI)} has no effect: the module's full name is ${CI}. To turn it off, run \`${h.cmd(`settings set enabled.${CI} off`)}\``,
    'enabled.@acme/gone has no effect while no installed module has this name',
    'enabled.gone-too has no effect while no installed module has this name',
    `enabled.${OTHER} has no effect while no installed module has this name`
  ];
  for (const argv of [['settings', 'get'], ['status']]) {
    const r = await h.run(argv);
    assert.strictEqual(r.code, 0, r.err);
    assert.deepStrictEqual(r.out.split('\n').filter((l) => l.includes('has no effect')), lines, argv.join(' '));
  }
  assert.deepStrictEqual(h.values(), dead, 'kept as they are');
  // (one that says on: no command to turn it off)
  h.write({[`enabled.${short(CI)}`]: true});
  assert.match((await h.run(['settings', 'get'])).out, new RegExp(`^enabled\\.${short(CI)} has no effect: the module's full name is ${CI}$`, 'm'));
  // (a part's short name: no switch to name)
  h.write({[`enabled.${short(PART)}`]: false});
  assert.match((await h.run(['settings', 'get'])).out, /^enabled\.ch-access-github has no effect while no installed module has this name$/m);
  // (on by the short name, the module on already: no loosening, so nothing is asked)
  h.write({[`enabled.${short(CI)}`]: false});
  assert.strictEqual((await h.set(short(CI), 'on', {headless: true})).code, 0);
  assert.deepStrictEqual(h.values(), {[`enabled.${short(CI)}`]: false, [`enabled.${CI}`]: true});
  // (the same short name set off again: the full name is stored, and the module is off)
  h.write({[`enabled.${short(CI)}`]: false});
  assert.strictEqual((await h.set(short(CI), 'off')).code, 0);
  assert.deepStrictEqual(h.values(), {[`enabled.${short(CI)}`]: false, [`enabled.${CI}`]: false});
  assert.strictEqual(h.on(CI), false);
  // (off already: no command to turn it off)
  assert.match((await h.run(['settings', 'get'])).out, new RegExp(`^enabled\\.${short(CI)} has no effect: the module's full name is ${CI}$`, 'm'));
  // (what is installed can't be read: not said of any)
  fs.writeFileSync(h.where.ownRecord, '{');
  assert.doesNotMatch((await h.run(['settings', 'get'])).out, /has no effect/);
});

test('a value that is neither on nor off is named as that, whatever the name is, and no command is suggested', async () => {
  const h = await installed();
  const each = async (which) => {
    for (const name of [CI, short(CI), 'ci-failure-triage', 'nothing-of-the-kind']) for (const value of ['OFF', 'false', 'of']) {
      const r = await h.set(name, value);
      assert.strictEqual(r.code, 2, `${which}: ${name} ${value}: ${r.out}`);
      assert.ok(r.err.startsWith(`ch-local: the value ${value} for enabled.${name} is outside the allowed range (`) && !r.err.includes('settings set'), `${which}: ${name} ${value}: ${r.err}`);
      assert.deepStrictEqual([h.values(), h.history(), r.asked], [null, [], []]);
    }
  };
  await each('all can be read');
  fs.writeFileSync(h.where.ownRecord, '{');
  await each('own.json unreadable');
  fs.writeFileSync(h.where.modulesRecord, '{');
  await each('modules.json unreadable too');
});

test('only an enabled.* looks the release\'s packs up: any other setting is set without them', async (t) => {
  const h = await installed();
  t.mock.method(require('../lib/packs'), 'releaseOf', () => { throw new Error('the release was looked up'); });
  const r = await h.run(['settings', 'set', 'moduleSandbox', 'enforce']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(h.values(), {moduleSandbox: 'enforce'});
});

test('a credential and a module\'s own setting still take installed modules only', async () => {
  const h = await installed();
  const key = await h.run(['credentials', 'add', OTHER]);
  assert.notStrictEqual(key.code, 0);
  assert.match(key.err, /that is not an installed module that declares a credential/);
  for (const name of [`${short(OTHER)}.repo`, `module.${OTHER}.repo`, `${OTHER}.repo`]) {
    assert.throws(() => resolve(readModulesRecord(h.where), name, h.where), (e) => e.code === 'SETTING_UNKNOWN' && /^no installed module is named /.test(e.message), name);
  }
});
