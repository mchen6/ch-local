'use strict';
require('./tmp-dirs');
// run.json's homeSeen, the home's files as a start last applied them in full, and what status says of a session that
// hasn't applied them as they are now.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {layout} = require('../lib/home');
const {chLocal} = require('../lib/command-line');
const {setSetting, resetSettings} = require('../lib/settings');
const {status, addPack, removePack} = require('../lib/packs-command');
const {hostTag} = require('../lib/run-liveness');
const {homeStamps, statusLines} = require('../lib/home-applied');
const {install} = require('../lib/install');
const {installedHome, release, npm} = require('./install-helpers');
const {until, running, named, CI, ACCESS, bindAccess, optionalPart, twoWithout, stale, NEW_CODES} = require('./in-place-helpers');

// a running start's record
const readRun = (s) => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
async function applying(opts) {
  const s = await running(opts);
  const where = layout({COUNTINGHOUSE_HOME: s.home});
  const seenNow = () => { try { assert.deepStrictEqual(readRun(s).homeSeen, homeStamps(where)); return true; } catch (err) { return false; } };
  // (its first apply done)
  await until(() => readRun(s).ownAt != null && seenNow());
  return {s, where, seenNow};
}
const settled = () => new Promise((r) => setTimeout(r, 3000));

test('a change applied in full: homeSeen is the home as it is now, times and inode numbers alone', async () => {
  const h = await applying();
  try {
    const before = readRun(h.s).homeSeen;
    setSetting(h.where, `enabled.${CI}`, 'off', {by: 'cli'});
    await until(() => h.s.requests.some((m) => m.type === 'unload') && h.seenNow());
    const now = readRun(h.s).homeSeen;
    assert.notDeepStrictEqual(now, before);
    assert.deepStrictEqual(Object.keys(now), ['modules', 'settings', 'own', 'credentials']);
    for (const x of Object.values(now)) { assert.deepStrictEqual(Object.keys(x), ['at', 'ino']); assert.match(`${x.at} ${x.ino}`, /^[0-9]+ [0-9]+$/); }
  } finally { h.s.end(); await h.s.done; }
});

// what a start can't take in: {a file it can't look at, or can't read; its settings locked}
const AT_START = {'nothing': {}, 'modules.json can\'t be looked at': {look: 'modules.json'}, 'own.json can\'t be read': {read: 'own.json'},
  'the stored keys can\'t be read': {read: 'credentials.json'}, 'a raised limit is kept back, the settings locked': {locked: true}};
for (const [what, {look, read, locked}] of Object.entries(AT_START)) {
  test(`a session's homeSeen from its start, ${what === 'nothing' ? 'the home as it was before any of it was read' : `${what}: null, then the home as it is`}`, async (t) => {
    const at = (dir) => layout({COUNTINGHOUSE_HOME: dir});
    const real = {stat: fs.statSync, read: fs.readFileSync, open: fs.openSync};
    const refusal = () => Object.assign(new Error('EBUSY'), {code: 'EBUSY'});
    const is = (f, name) => name != null && typeof f === 'string' && path.basename(f) === name;
    let on = false;
    t.mock.method(fs, 'statSync', (f, ...o) => { if (on && is(f, look) && o[0] != null && o[0].bigint === true) throw refusal(); return real.stat(f, ...o); });
    t.mock.method(fs, 'readFileSync', (f, ...o) => { if (on && is(f, read)) throw refusal(); return real.read(f, ...o); });
    t.mock.method(fs, 'openSync', (f, ...o) => { if (on && is(f, read)) throw refusal(); return real.open(f, ...o); });
    const lock = (dir) => path.join(dir, 'settings.lock');
    let first;
    const s = await running({beforeStart: (dir) => {
      fs.writeFileSync(at(dir).settings, JSON.stringify({version: 1, values: {'pack.ci-failure-triage': false, ...(locked ? {requestTimeout: 90000} : {})}}));
      if (locked) fs.writeFileSync(lock(dir), JSON.stringify({pid: 1, host: 'x', at: new Date().toISOString()}));
      on = true;
    }, duringSpawn: (dir) => {
      on = false;
      if (locked) fs.rmSync(lock(dir));
      first = [JSON.parse(fs.readFileSync(path.join(dir, 'run', fs.readdirSync(path.join(dir, 'run'))[0], 'run.json'), 'utf8')).homeSeen, homeStamps(at(dir))];
    }});
    try {
      assert.deepStrictEqual(first[0], what === 'nothing' ? first[1] : null);
      await until(() => { try { assert.deepStrictEqual(readRun(s).homeSeen, homeStamps(at(s.home))); return true; } catch (err) { return false; } });
    } finally { s.end(); await s.done; }
  });
}
for (const [how, answer, n] of [['refused', {ok: false, code: 'CONTROL_BUSY', message: 'busy'}, 1], ['answered yes', {ok: true}, 0]]) {
  test(`settings reset once a session has read them, before its first apply, the set ${how}: not confirmed${n > 0 ? '' : ', until that apply, with no other change'}`, async () => {
    const at = (dir) => layout({COUNTINGHOUSE_HOME: dir});
    const says = (dir) => statusLines(at(dir), {runs: [JSON.parse(fs.readFileSync(path.join(dir, 'run', fs.readdirSync(path.join(dir, 'run'))[0], 'run.json'), 'utf8'))], unread: false, localTime: String, now: Date.now() + 11000}).length;
    let first;
    const s = await running({timeoutMs: 300, answer: (m) => (m.type === 'set' ? answer : {ok: true}),
      beforeStart: (dir) => fs.writeFileSync(at(dir).settings, JSON.stringify({version: 1, values: {requestTimeout: 90000}})), duringSpawn: (dir) => { resetSettings(at(dir)); first = says(dir); }});
    try {
      assert.strictEqual(fs.existsSync(at(s.home).settings), false, 'premise: the file is gone');
      await until(() => s.requests.some((m) => m.type === 'set'));
      await settled();
      assert.deepStrictEqual([first, says(s.home)], [1, n]);
    } finally { s.end(); await s.done; }
  });
}

const off = (h) => setSetting(h.where, `enabled.${CI}`, 'off', {by: 'cli'});
const keyGone = (h) => require('../lib/credential-store').unbind(h.s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
for (const [what, change, opts] of [['a module turned off', off, {}], ['a part\'s credential changed', keyGone, {}]]) {
  for (const [how, answer, codes] of [['refused', {ok: false, code: 'CONTROL_BUSY', message: 'busy'}], ['not answered', null]]) {
    test(`${what}, its unload ${how}: homeSeen stays at the home before it, and the unload is asked for again, until one is answered yes`, async () => {
      let no = true;
      const h = await applying({...opts, codes, timeoutMs: 300, answer: (m) => (no && m.type === 'unload' ? answer : {ok: true})});
      const unloads = () => h.s.requests.filter((m) => m.type === 'unload' && named(m) === CI).length;
      try {
        const before = readRun(h.s).homeSeen;
        change(h);
        await until(() => unloads() > 0);
        await settled();
        setSetting(h.where, 'upgradeCheck', 'weekly', {by: 'cli'});
        await settled();
        assert.deepStrictEqual(readRun(h.s).homeSeen, before);
        no = false;
        const asked = unloads();
        setSetting(h.where, 'upgradeCheck', 'daily', {by: 'cli'});
        await until(h.seenNow);
        assert.strictEqual(unloads(), asked + 1);
      } finally { h.s.end(); await h.s.done; }
    });
  }
}

const OTHER = '@countinghouse/ch-pack-other';
const BUSY = {ok: false, code: 'CONTROL_BUSY', message: 'busy'};
// any change that asks the runtime for nothing: what is wanted is looked at again
const nudge = (h, v) => setSetting(h.where, 'upgradeCheck', v, {by: 'cli'});
const says = (h) => statusLines(h.where, {runs: [readRun(h.s)], unread: false, localTime: String, now: Date.now() + 11000}).length;
const asks = (h, type, name) => h.s.requests.filter((m) => m.type === type && named(m) === name);
const turned = (dir, values) => fs.writeFileSync(layout({COUNTINGHOUSE_HOME: dir}).settings, JSON.stringify({version: 1, values}));
test('a pack turned on after a part\'s credential changed, another pack loaded: confirmed', async () => {
  const home = await twoWithout();
  turned(home, {'pack.other': false});
  const h = await applying({home});
  const keyed = () => asks(h, 'load', OTHER).map((m) => Object.keys(m.credentials || {}).includes(ACCESS));
  try {
    keyGone(h);
    await until(() => h.seenNow() && asks(h, 'load', CI).length === 1);
    assert.strictEqual(says(h), 0);
    turned(home, {});
    await until(() => keyed().length > 0);
    await settled();
    nudge(h, 'weekly');
    await until(h.seenNow);
    assert.deepStrictEqual(keyed(), [false]);
    assert.strictEqual(says(h), 0);
  } finally { h.s.end(); await h.s.done; }
});
for (const [how, answer, n] of [['refused', BUSY, 0], ['not answered', null, 1]]) {
  test(`a part's credential changed, the pack's unload ${how}: not confirmed, at a later change too; the same credential again: ${n ? 'not yet either, as it may have been unloaded' : 'confirmed'}`, async () => {
    const h = await applying({deep: true, beforeStart: optionalPart, timeoutMs: 300, answer: (m) => (m.type === 'unload' ? answer : {ok: true})});
    try {
      keyGone(h);
      await until(() => asks(h, 'unload', CI).length > 0);
      await settled();
      assert.strictEqual(says(h), 1);
      nudge(h, 'weekly');
      await settled();
      assert.strictEqual(says(h), 1);
      bindAccess(h.s.home);
      await (n ? settled() : until(h.seenNow));
      assert.strictEqual(says(h), n);
    } finally { h.s.end(); await h.s.done; }
  });
}
test('a pack\'s credential changed, its unload not answered, then the same credential again: not confirmed, as it may have been unloaded', async () => {
  const h = await applying({timeoutMs: 300, answer: (m) => (m.type === 'unload' ? null : {ok: true})});
  try {
    keyGone(h);
    await until(() => asks(h, 'unload', CI).length > 1);
    await settled();
    bindAccess(h.s.home);
    await settled();
    nudge(h, 'weekly');
    await settled();
    assert.strictEqual(says(h), 1);
  } finally { h.s.end(); await h.s.done; }
});
test('a module turned off, its unload not answered, then on again: not confirmed, at a later change too, until a request for it is answered yes', async () => {
  let no = true;
  const h = await applying({timeoutMs: 300, answer: (m) => (no && m.type === 'unload' ? null : {ok: true})});
  const on = (values = {}) => turned(h.s.home, values);
  try {
    off(h);
    await until(() => asks(h, 'unload', CI).length > 0);
    await settled();
    on();
    await settled();
    nudge(h, 'weekly');
    await settled();
    assert.strictEqual(says(h), 1);
    no = false;
    off(h);
    await until(h.seenNow);
    on({upgradeCheck: 'weekly'});
    await until(() => asks(h, 'load', CI).length === 1 && h.seenNow());
    assert.strictEqual(says(h), 0);
  } finally { h.s.end(); await h.s.done; }
});
for (const [how, then] of [['answered yes', {ok: true}], ['refused, so that it isn\'t loaded', {ok: false, code: 'LOAD_FAILED', message: 'refused'}]]) test(`a pack added, its load answered so that what runs can't be told: not confirmed, until a load of it is ${how}`, async () => {
  let reply = {ok: true, tools: [], kept: [{name: '@countinghouse/ch-step-redact', dir: path.join(path.parse(process.cwd()).root, 'not-ours', 'ch-step-redact'), heldBy: null}]};
  const h = await applying({codes: NEW_CODES, answer: (m) => (m.type === 'load' ? reply : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: h.s.r.from}, h.s.cmd(), h.s.r.allow), 0);
    await until(() => asks(h, 'load', OTHER).length > 0);
    await settled();
    assert.strictEqual(says(h), 1);
    reply = then;
    nudge(h, 'weekly');
    await until(h.seenNow);
    assert.strictEqual(says(h), 0);
  } finally { h.s.end(); await h.s.done; }
});
test('a new version of the runtime alone, which the next start runs: not confirmed', async () => {
  const h = await applying();
  try {
    const r2 = release({versions: {countinghouse: '8.0.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, h.s.cmd(), r2.allow), 0);
    await until(() => /a runtime update applies at the next start/.test(h.s.f.err));
    await settled();
    assert.strictEqual(says(h), 1);
  } finally { h.s.end(); await h.s.done; }
});
// the other pack alone on, at a version that calls the part with a credential, or one that doesn't
const otherAt = (version, part) => {
  const calls = ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go'];
  const github = 'ch-access-github/githubService.listRuns';
  return release({versions: {[OTHER]: version}, extra: {[OTHER]: {countinghouse: part ? {role: 'scenario', calls: [...calls, github], optionalCalls: [github], optionalWithout: {'ch-access-github': 'no run is read'}} : {role: 'scenario', calls}}}});
};
const otherAlone = async (r) => {
  const home = tmp('ch-home-');
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  assert.strictEqual(await addPack({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  bindAccess(home);
  turned(home, {'pack.ci-failure-triage': false});
  return home;
};
for (const [what, before, after, first] of [['a pack\'s new version with one part fewer, its reload answered yes', true, false, {ok: true}],
  ...[BUSY, {ok: false, code: 'LOAD_FAILED', message: 'refused'}].map((r) => [`a pack's new version with one part more, its reload refused (${r.code}), and the version before it again`, false, true, r])]) {
  test(`${what}, then a part's credential changed: confirmed`, async () => {
    const r1 = otherAt('0.3.0', before);
    const h = await applying({home: await otherAlone(r1), release: r1.allow, answer: (m) => (m.type === 'reload' ? first : {ok: true})});
    const given = () => asks(h, 'reload', OTHER).concat(h.s.requests.filter((m) => m.type === 'reload' && (m.names || []).includes(OTHER) && named(m) !== OTHER)).map((m) => Object.keys(m.credentials || {}).includes(ACCESS));
    try {
      const was = fs.readFileSync(h.where.modulesRecord);
      const r2 = otherAt('0.4.0', after);
      h.s.f.release = r2.allow;
      assert.strictEqual(await install({pack: 'other', from: r2.from}, h.s.cmd(), r2.allow), 0);
      await until(() => given().length > 0);
      assert.strictEqual(given()[0], after, 'premise: the credential goes with the reload of a version that calls the part');
      await settled();
      if (!first.ok) { h.s.f.release = r1.allow; fs.writeFileSync(h.where.modulesRecord, was); }
      keyGone(h);
      await settled();
      nudge(h, 'weekly');
      await until(h.seenNow);
      assert.strictEqual(asks(h, 'unload', OTHER).length, 0, 'premise: the pack stays loaded');
      assert.strictEqual(says(h), 0);
    } finally { h.s.end(); await h.s.done; }
  });
}

test('a part\'s credential changed, the pack\'s unload refused, then a new version of the pack, its reload answered yes: confirmed', async () => {
  const r1 = otherAt('0.3.0', true);
  const h = await applying({home: await otherAlone(r1), release: r1.allow, answer: (m) => (m.type === 'unload' ? BUSY : {ok: true})});
  const reloads = () => h.s.requests.filter((m) => m.type === 'reload');
  try {
    keyGone(h);
    await until(() => asks(h, 'unload', OTHER).length > 0);
    await settled();
    assert.strictEqual(says(h), 1);
    const r2 = otherAt('0.4.0', true);
    h.s.f.release = r2.allow;
    assert.strictEqual(await install({pack: 'other', from: r2.from}, h.s.cmd(), r2.allow), 0);
    await until(() => reloads().length > 0);
    assert.deepStrictEqual(Object.keys(reloads()[0].credentials || {}), [], 'premise: no credential goes with it');
    await until(h.seenNow);
    assert.strictEqual(says(h), 0);
  } finally { h.s.end(); await h.s.done; }
});

const settings = (h, values) => fs.writeFileSync(h.where.settings, JSON.stringify({version: 1, values}));
for (const [how, answer] of [['refused', BUSY], ['not answered', null]]) {
  for (const [what, type, one, two] of [['a limit changed, its set', 'set', {requestTimeout: 11000}, {requestTimeout: 12000}],
    ['a module\'s settings changed, their reread', 'reread', {'module.@countinghouse/ch-pack-ci-failure-triage.units': 'a'}, {'module.@countinghouse/ch-pack-ci-failure-triage.units': 'b'}]]) {
    test(`${what} ${how}: homeSeen stays at the home before it, none sent again by itself, until a later one is answered yes`, async () => {
      let no = true;
      const h = await applying({timeoutMs: 300, answer: (m) => (no && m.type === type ? answer : {ok: true})});
      const sent = () => h.s.requests.filter((m) => m.type === type).length;
      try {
        const before = readRun(h.s).homeSeen;
        settings(h, one);
        await until(() => sent() === 1);
        await settled();
        settings(h, {...one, upgradeCheck: 'weekly'});
        await settled();
        assert.deepStrictEqual([readRun(h.s).homeSeen, sent()], [before, 1]);
        no = false;
        settings(h, two);
        await until(h.seenNow);
        assert.strictEqual(sent(), 2);
      } finally { h.s.end(); await h.s.done; }
    });
  }
  test(`a limit's set ${how}, then the limit as it was, refused: ${answer == null ? 'not applied, as what the runtime has can\'t be told' : 'applied, as the runtime has it'}`, async () => {
    let reply = answer;
    const h = await applying({timeoutMs: 300, answer: (m) => (m.type === 'set' ? reply : {ok: true})});
    const sent = () => h.s.requests.filter((m) => m.type === 'set').length;
    try {
      const before = readRun(h.s).homeSeen;
      settings(h, {requestTimeout: 11000});
      await until(() => sent() === 1);
      await settled();
      reply = BUSY;
      settings(h, {});
      await until(() => sent() === 2);
      if (answer != null) { await until(h.seenNow); return; }
      await settled();
      assert.deepStrictEqual(readRun(h.s).homeSeen, before);
    } finally { h.s.end(); await h.s.done; }
  });
  test(`a pack's new version, its reload ${how}: homeSeen stays at the home before it, until a reload is answered yes`, async () => {
    let no = true;
    const h = await applying({timeoutMs: 300, answer: (m) => (no && m.type === 'reload' ? answer : {ok: true})});
    try {
      const before = readRun(h.s).homeSeen;
      const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
      assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, h.s.cmd(), r2.allow), 0);
      await until(() => h.s.requests.some((m) => m.type === 'reload'));
      await settled();
      assert.deepStrictEqual(readRun(h.s).homeSeen, before);
      no = false;
      nudge(h, 'weekly');
      await until(h.seenNow);
    } finally { h.s.end(); await h.s.done; }
  });
}
test('a pack\'s new version, its reload not answered, then the version before it again: homeSeen stays at the home before them', async () => {
  const h = await applying({timeoutMs: 300, answer: (m) => (m.type === 'reload' ? null : {ok: true})});
  try {
    const before = readRun(h.s).homeSeen;
    const was = fs.readFileSync(h.where.modulesRecord);
    const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, h.s.cmd(), r2.allow), 0);
    await until(() => h.s.requests.some((m) => m.type === 'reload'));
    await settled();
    fs.writeFileSync(h.where.modulesRecord, was);
    await settled();
    assert.deepStrictEqual(readRun(h.s).homeSeen, before);
  } finally { h.s.end(); await h.s.done; }
});
test('a pack added, its load not answered, then its next version\'s load refused: homeSeen stays at the home before that version, until a load of it is answered yes', async () => {
  let reply = null;
  const h = await applying({timeoutMs: 300, answer: (m) => (m.type === 'load' ? reply : {ok: true})});
  const loads = () => h.s.requests.filter((m) => m.type === 'load' && named(m) === OTHER).length;
  try {
    assert.strictEqual(await addPack({pack: 'other', from: h.s.r.from}, h.s.cmd(), h.s.r.allow), 0);
    await until(() => loads() > 0);
    await until(h.seenNow);
    const before = readRun(h.s).homeSeen;
    const asked = loads();
    reply = BUSY;
    const r2 = release({versions: {'@countinghouse/ch-step-other': '0.3.0'}});
    assert.strictEqual(await install({pack: 'other', from: r2.from}, h.s.cmd(), r2.allow), 0);
    await until(() => loads() > asked);
    await settled();
    assert.deepStrictEqual(readRun(h.s).homeSeen, before);
    reply = {ok: true};
    nudge(h, 'weekly');
    await until(h.seenNow);
  } finally { h.s.end(); await h.s.done; }
});
test('a limit raised while the settings are locked, then its set refused: homeSeen stays at the home before it, until a set is answered yes', async () => {
  let no = true;
  const h = await applying({timeoutMs: 300, answer: (m) => (no && m.type === 'set' ? BUSY : {ok: true})});
  const sent = () => h.s.requests.filter((m) => m.type === 'set').length;
  const lock = path.join(h.s.home, 'settings.lock');
  try {
    const before = readRun(h.s).homeSeen;
    fs.writeFileSync(lock, JSON.stringify({pid: 1, host: 'x', at: new Date().toISOString()}));
    settings(h, {requestTimeout: 90000});
    await until(() => /requestTimeout not loosened yet/.test(h.s.f.err));
    await settled();
    assert.deepStrictEqual([readRun(h.s).homeSeen, sent()], [before, 0]);
    fs.rmSync(lock);
    await until(() => sent() === 1);
    await settled();
    assert.deepStrictEqual(readRun(h.s).homeSeen, before);
    no = false;
    settings(h, {requestTimeout: 91000});
    await until(h.seenNow);
  } finally { h.s.end(); await h.s.done; }
});
test('an apply of the home as homeSeen has it, its unload refused: homeSeen is null, until what it was for is as before', async () => {
  const h = await applying({deep: true, beforeStart: optionalPart, answer: (m) => (m.type === 'unload' ? BUSY : {ok: true})});
  const store = require('../lib/module-credentials');
  const read = store.applyStates;
  try {
    // (the key's endpoint changed: its own file, beside the four homeSeen names)
    store.applyStates = (...a) => { const out = read(...a); out.set(ACCESS, {...out.get(ACCESS), state: 'changed'}); return out; };
    const beside = path.join(h.s.home, 'credentials', 'endpoints.seen');
    fs.writeFileSync(beside, fs.existsSync(beside) ? fs.readFileSync(beside) : '');
    await until(() => h.s.requests.some((m) => m.type === 'unload'));
    await until(() => readRun(h.s).homeSeen === null);
    store.applyStates = read;
    nudge(h, 'weekly');
    await until(h.seenNow);
  } finally { store.applyStates = read; h.s.end(); await h.s.done; }
});
test('a home file that can\'t be looked at through an apply: looked at again by itself, then homeSeen is the home as it is', async (t) => {
  const h = await applying();
  try {
    const stat = fs.statSync;
    let no = true;
    t.mock.method(fs, 'statSync', (f, ...o) => { if (no && f === h.where.modulesRecord && o[0] != null && o[0].bigint === true) throw Object.assign(new Error('EPERM'), {code: 'EPERM'}); return stat(f, ...o); });
    const before = readRun(h.s).homeSeen;
    settings(h, {requestTimeout: 11000});
    await until(() => h.s.requests.some((m) => m.type === 'set'));
    await settled();
    assert.deepStrictEqual(readRun(h.s).homeSeen, before);
    no = false;
    await until(h.seenNow);
    assert.strictEqual(h.s.requests.filter((m) => m.type === 'set').length, 1);
  } finally { h.s.end(); await h.s.done; }
});
test('a new version under a session on another ch-local, which loads it at its next start: homeSeen stays at the home before it', async () => {
  const h = await applying();
  try {
    const before = readRun(h.s).homeSeen;
    stale(h.s);
    const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, h.s.cmd(), r2.allow), 0);
    await settled();
    nudge(h, 'weekly');
    await settled();
    assert.deepStrictEqual(readRun(h.s).homeSeen, before);
  } finally { h.s.end(); await h.s.done; }
});
test('a pack added whose load is refused, and a setting that waits for the next start: homeSeen is the home as it is', async () => {
  const h = await applying({answer: (m) => (m.type === 'load' ? {ok: false, code: 'LOAD_FAILED', message: 'refused'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: h.s.r.from}, h.s.cmd(), h.s.r.allow), 0);
    await until(() => h.s.requests.some((m) => m.type === 'load' && named(m) === OTHER));
    await until(h.seenNow);
    settings(h, {autoUpgrade: false});
    await until(h.seenNow);
  } finally { h.s.end(); await h.s.done; }
});

test('settings that can\'t be used: homeSeen stays at the home before them', async () => {
  const h = await applying();
  try {
    const before = readRun(h.s).homeSeen;
    fs.writeFileSync(h.where.settings, 'not json');
    await until(() => /the settings in effect are kept/.test(h.s.f.err));
    await settled();
    assert.deepStrictEqual(readRun(h.s).homeSeen, before);
  } finally { h.s.end(); await h.s.done; }
});

// status, over runs written here
function home() {
  const dir = fs.realpathSync.native(tmp('ch-home-applied-'));
  fs.chmodSync(dir, 0o700);
  installedHome(dir, ['ci-failure-triage']);
  const where = layout({COUNTINGHOUSE_HOME: dir});
  const age = (file, ms) => { const at = new Date(Date.now() - ms); fs.utimesSync(file, at, at); };
  age(where.modulesRecord, 3600000);
  let n = 0;
  const run = (fields) => {
    n += 1;
    const d = path.join(where.run, `${hostTag('box-1')}-4242-0000000${n}`);
    fs.mkdirSync(d, {recursive: true});
    fs.writeFileSync(path.join(d, 'run.json'), typeof fields === 'string' ? fields : JSON.stringify({pid: 4242, host: hostTag('box-1'), startedAt: Date.now() - 1800000, loaded: {}, mayRun: {}, shared: false, ...fields}));
  };
  const io = (alive = true) => Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: dir, TZ: 'UTC'}}), {alive: (pid) => alive && pid === 4242, hostname: 'box-1'});
  const lines = async (alive) => {
    const f = io(alive);
    assert.strictEqual(await status({}, f), 0, f.err);
    return f.out.split('\n').filter((l) => l.startsWith('a running session has not confirmed'));
  };
  return {where, age, run, io, lines, restart: `run \`${chLocal(where, 'restart')}\``};
}
const line = (at, how) => `a running session has not confirmed the last change (at ${new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', '+00:00')}): it may still use what was there before. To be sure, ${how}.`;
// the record changed `ms` ago, after it was seen
const change = (h, ms) => { const seen = homeStamps(h.where); h.age(h.where.modulesRecord, ms); return {seen, at: fs.statSync(h.where.modulesRecord).mtimeMs}; };

test('status: a session that applied the home as it is, none', async () => {
  const h = home();
  h.run({homeSeen: homeStamps(h.where)});
  assert.deepStrictEqual(await h.lines(), []);
});

test('status: a change a session hasn\'t confirmed, said with its time and what makes sure, once it is 10 s old', async () => {
  for (const shared of [false, true]) {
    const h = home();
    const young = change(h, 3000);
    h.run({homeSeen: young.seen, shared});
    assert.deepStrictEqual(await h.lines(), [], 'the ordinary seconds between a change and its apply');
    h.age(h.where.modulesRecord, 60000);
    const at = fs.statSync(h.where.modulesRecord).mtimeMs;
    assert.deepStrictEqual(await h.lines(), [line(at, shared ? h.restart : 'restart its client')]);
    assert.deepStrictEqual(await h.lines(false), [], 'a session that has ended');
  }
});

test('status: a file put back with an earlier time is a change too', async () => {
  const h = home();
  const {seen, at} = change(h, 7200000);
  h.run({homeSeen: seen});
  assert.deepStrictEqual(await h.lines(), [line(at, 'restart its client')]);
});

test('status: a session that records no homeSeen: only a change made since it started', async () => {
  const h = home();
  h.run({});
  assert.deepStrictEqual(await h.lines(), []);
  const {at} = change(h, 60000);
  assert.deepStrictEqual(await h.lines(), [line(at, 'restart its client')]);
});

test('status: settings.json gone since a session applied it, each time status is asked', async () => {
  const h = home();
  fs.writeFileSync(h.where.settings, '{"version":1,"values":{}}');
  h.run({homeSeen: homeStamps(h.where)});
  fs.rmSync(h.where.settings);
  h.age(h.where.home, 60000);
  const at = fs.statSync(h.where.home).mtimeMs;
  for (let i = 0; i < 2; i++) assert.deepStrictEqual(await h.lines(), [line(at, 'restart its client')]);
});

test('status: a session whose homeSeen is null is not confirmed, whenever the last change was', async () => {
  const h = home();
  h.run({homeSeen: null});
  assert.deepStrictEqual(await h.lines(), [line(fs.statSync(h.where.modulesRecord).mtimeMs, 'restart its client')]);
});

test('status: the last stored key removed since a session started, its file gone with it', async () => {
  for (const seen of [(h) => homeStamps(h.where), () => undefined]) {
    const h = home();
    const dir = path.join(h.where.home, 'credentials');
    const file = path.join(dir, 'credentials.json');
    fs.mkdirSync(dir, {mode: 0o700, recursive: true});
    fs.writeFileSync(file, '{}');
    h.run({homeSeen: seen(h)});
    fs.rmSync(file);
    h.age(dir, 60000);
    assert.deepStrictEqual(await h.lines(), [line(fs.statSync(dir).mtimeMs, 'restart its client')]);
    // (none was there when it started)
    h.age(dir, 7200000);
    if (seen(h) == null) assert.deepStrictEqual(await h.lines(), []);
  }
});

test('status: the key store\'s folder gone too is a change, at the home\'s time', async () => {
  const h = home();
  const dir = path.join(h.where.home, 'credentials');
  fs.mkdirSync(dir, {mode: 0o700, recursive: true});
  fs.writeFileSync(path.join(dir, 'credentials.json'), '{}');
  const seen = homeStamps(h.where);
  fs.rmSync(dir, {recursive: true});
  const said = statusLines(h.where, {runs: [{homeSeen: seen, shared: false}], unread: false, localTime: String, now: Date.now() + 60000});
  assert.strictEqual(said.length, 1);
});

test('status: a session whose record can\'t be read is not confirmed, and both ways are said', async () => {
  const h = home();
  h.run('{"pid": 42');
  assert.deepStrictEqual((await h.lines()).length, 1);
  assert.match((await h.lines())[0], /it may still use what was there before\. To be sure, restart its client, or with the shared runtime run `.* restart`\.$/);
});

test('remove-pack: with a session open, what makes sure it stopped the pack; with none, nothing of it', async () => {
  for (const [alive, how] of [[true, 'restart its client'], [false, null]]) {
    const h = home();
    h.run({});
    const f = h.io(alive);
    assert.strictEqual(await removePack({pack: 'ci-failure-triage'}, f), 0, f.err);
    const said = f.out.split('\n').filter((l) => l.startsWith('An open session'));
    assert.deepStrictEqual(said, how == null ? [] : [`An open session normally stops it within seconds; to be sure, ${how}.`]);
  }
  const h = home();
  h.run({shared: true});
  const f = h.io();
  assert.strictEqual(await removePack({pack: 'ci-failure-triage'}, f), 0, f.err);
  assert.ok(f.out.includes(`An open session normally stops it within seconds; to be sure, ${h.restart}.`), f.out);
});

test('status: a home file that can\'t be told is not confirmed', async (t) => {
  const h = home();
  h.run({homeSeen: homeStamps(h.where)});
  h.run({});
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (f, ...o) => { if (f === h.where.modulesRecord) throw Object.assign(new Error('EPERM'), {code: 'EPERM'}); return stat(f, ...o); });
  const folder = new Date(Date.now() - 60000);
  fs.utimesSync(path.dirname(h.where.modulesRecord), folder, folder);
  assert.deepStrictEqual(await h.lines(), [line(stat(path.dirname(h.where.modulesRecord)).mtimeMs, 'restart its client')]);
});
test('a home file that can\'t be looked at once: its stamp is the next look\'s', (t) => {
  const h = home();
  const stamps = homeStamps(h.where);
  const stat = fs.statSync;
  let no = 1;
  t.mock.method(fs, 'statSync', (f, ...o) => { if (f === h.where.modulesRecord && no-- > 0) throw Object.assign(new Error('EBUSY'), {code: 'EBUSY'}); return stat(f, ...o); });
  assert.deepStrictEqual(homeStamps(h.where), stamps);
});
