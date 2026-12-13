'use strict';
require('./tmp-dirs');
// run.json's mayRun while a start runs: written before the runtime is asked to open a module version, gone once the
// answer is recorded; a load whose versions can't be written there waits, and an unload never does
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack, removePack} = require('../lib/packs-command');
const {layout} = require('../lib/home');
const {writeOwnRecord} = require('../lib/own-record');
const {release} = require('./install-helpers');
const {running, notices, named, until, NEW_CODES, TRIAGE_LOADED, NOTICE_MAX, ACCESS, optionalPart} = require('./in-place-helpers');
const {placeOwn, OWN_SKIP} = require('./in-place-own-helpers');

const OTHER = '@countinghouse/ch-pack-other';
const CI = '@countinghouse/ch-pack-ci-failure-triage';
const REDACT = '@countinghouse/ch-step-redact';
const runOf = (s) => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
// run.json as it is when the runtime is asked, for each load and reload
async function asking(opts = {}) {
  const seen = [];
  let s = null;
  const {answer = () => ({ok: true}), ...rest} = opts;
  s = await running({...rest, answer: (m) => { if (['load', 'reload'].includes(m.type) && s != null) seen.push({type: m.type, name: named(m), run: runOf(s)}); return answer(m); }});
  return {s, seen};
}
const add = async(s) => assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
const ended = async(s, body) => { try { await body(); } finally { s.end(); await s.done; } };
// any change applied: what is wanted is looked at again
let nudges = 0;
const nudge = async(s) => {
  const secs = 5 + ((nudges += 1) % 20);
  const file = path.join(s.home, 'settings.json');
  const was = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {version: 1, values: {}};
  fs.writeFileSync(file, JSON.stringify({...was, values: {...was.values, requestTimeout: secs * 1000}}));
  await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout' && m.value === secs));
};
// run.json refused, as a full disk does, until the end
const refused = (t, code = 'ENOSPC') => {
  const rename = fs.renameSync;
  const state = {on: true, tries: 0};
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (state.on && path.basename(to) === 'run.json') { state.tries += 1; throw Object.assign(new Error(code), {code}); }
    return rename(from, to);
  });
  return state;
};
// a waiting load's tries, each made at once and its delay noted
const tried = () => { const delays = []; return {delays, recordSchedule: (fn, ms) => { delays.push(ms); return setTimeout(fn, 20); }}; };
const sent = (s, type, name) => s.requests.filter((m) => m.type === type && named(m) === name).length;

test('a start names what may run: nothing yet, beside what it loads', async () => {
  const {s} = await asking();
  await ended(s, async() => {
    assert.deepStrictEqual([runOf(s).loaded, runOf(s).mayRun], [TRIAGE_LOADED, {}]);
  });
});

test('a pack loaded while running: its versions are in run.json before the runtime is asked, then in loaded alone', async () => {
  const {s, seen} = await asking();
  await ended(s, async() => {
    await add(s);
    await until(() => seen.length === 1 && runOf(s).loaded[OTHER] != null && runOf(s).mayRun[OTHER] === undefined);
    assert.strictEqual(seen[0].run.loaded[OTHER], undefined);
    assert.strictEqual(seen[0].run.mayRun[OTHER], '0.3.0');
    // (every module of it, one loaded already too)
    assert.deepStrictEqual(Object.keys(seen[0].run.mayRun).sort(), Object.keys(s.requests.find((m) => m.type === 'load').dirs).sort());
    assert.deepStrictEqual([runOf(s).loaded[OTHER], runOf(s).mayRun], ['0.3.0', {}]);
  });
});

test('a reload: the versions it moves to are in run.json before the runtime is asked, beside those it ran', async () => {
  const {s, seen} = await asking();
  await ended(s, async() => {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => runOf(s).loaded[REDACT] === '0.2.0' && JSON.stringify(runOf(s).mayRun) === '{}');
    assert.deepStrictEqual([seen[0].type, seen[0].run.loaded[REDACT], seen[0].run.mayRun[REDACT]], ['reload', '0.1.0', '0.2.0']);
  });
});

for (const [how, reply, left] of [
  ['refused by the runtime', {ok: false, code: 'PART_VERSION_CONFLICT', message: 'x'}, undefined],
  ['refused as failed', {ok: false, code: 'CONTROL_FAILED', message: 'x'}, undefined],
  ['never taken', {ok: false, code: 'CONTROL_BUSY', message: 'x'}, undefined],
  ['not answered', null, '0.3.0'],
  ['answered in a way that doesn\'t say what runs', {ok: false, code: 'CONTROL_SOMETHING_NEWER', message: 'x'}, ['0.3.0', null]]
]) {
  test(`a load ${how}: ${left === undefined ? 'no longer named' : 'named as long as it may run, until its unload is done'}`, async () => {
    let answer = reply;
    const {s} = await asking({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (m.name === OTHER ? answer : {ok: true})});
    await ended(s, async() => {
      await add(s);
      await until(() => s.history().some((h) => h.module === OTHER && h.problem != null));
      await until(() => JSON.stringify(runOf(s).mayRun[OTHER]) === JSON.stringify(left));
      assert.strictEqual(runOf(s).loaded[OTHER], undefined);
      if (left === undefined) { assert.deepStrictEqual(runOf(s).mayRun, {}); return; }
      answer = {ok: false, code: 'CONTROL_NOT_LOADED', message: 'x'};
      assert.strictEqual(await removePack({pack: 'other'}, s.cmd()), 0);
      await until(() => JSON.stringify(runOf(s).mayRun) === '{}');
      assert.strictEqual(sent(s, 'unload', OTHER), 1);
    });
  });
}

test('a reload not answered: both what it ran and what it was asked to run, until an answer settles it', async () => {
  let answer = null;
  const {s} = await asking({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (m.type === 'reload' ? answer : {ok: true})});
  await ended(s, async() => {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.history().some((h) => h.module === CI && h.problem != null));
    assert.deepStrictEqual([[].concat(runOf(s).loaded[REDACT]).sort(), runOf(s).mayRun[REDACT]], [['0.1.0', '0.2.0'], '0.2.0']);
    answer = {ok: true};
    await nudge(s);
    await until(() => JSON.stringify(runOf(s).mayRun) === '{}');
    assert.strictEqual(runOf(s).loaded[REDACT], '0.2.0');
  });
});

test('two reloads in a row not answered: every version it may run is named, until an answer settles it', async () => {
  let answer = null;
  const {s} = await asking({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (m.type === 'reload' ? answer : {ok: true})});
  await ended(s, async() => {
    for (const v of ['0.2.0', '0.3.0']) {
      const next = release({versions: {[REDACT]: v}});
      assert.strictEqual(await install({pack: 'ci-failure-triage', from: next.from}, s.cmd(), next.allow), 0);
      // (`loaded` names it only once its reload is over, not answered)
      await until(() => [].concat(runOf(s).loaded[REDACT]).includes(v));
    }
    const run = runOf(s);
    assert.deepStrictEqual([[].concat(run.mayRun[REDACT]).sort(), [].concat(run.loaded[REDACT]).sort()], [['0.2.0', '0.3.0'], ['0.1.0', '0.2.0', '0.3.0']]);
    answer = {ok: true};
    await nudge(s);
    await until(() => JSON.stringify(runOf(s).mayRun) === '{}');
    assert.strictEqual(runOf(s).loaded[REDACT], '0.3.0');
  });
});

test('a reload done, its kept one this ch-local can\'t read: named, at a version not known too, until an answer settles it', async () => {
  let answer = {ok: true, kept: [{name: REDACT, dir: path.join(path.parse(process.cwd()).root, 'not-ours', 'ch-step-redact'), heldBy: null}]};
  const {s} = await asking({codes: NEW_CODES, answer: (m) => (m.type === 'reload' ? answer : {ok: true})});
  await ended(s, async() => {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => JSON.stringify(runOf(s).mayRun[REDACT]) === JSON.stringify(['0.2.0', null]));
    answer = {ok: true};
    await nudge(s);
    await until(() => JSON.stringify(runOf(s).mayRun) === '{}');
    assert.strictEqual(runOf(s).loaded[REDACT], '0.2.0');
  });
});

for (const [how, codes, code, left] of [
  ['left uncertain', NEW_CODES, 'CONTROL_MODULE_UNCERTAIN', ['0.2.0', null]],
  ['answered in a way this ch-local doesn\'t know', NEW_CODES, 'CONTROL_SOMETHING_NEWER', ['0.2.0', null]],
  ['failed, by a runtime that answers everything so', undefined, 'CONTROL_FAILED', ['0.2.0', null]],
  ['refused as failed', NEW_CODES, 'CONTROL_FAILED', undefined]
]) {
  test(`a reload ${how}: ${left === undefined ? 'no longer named' : 'named, at a version not known too, until an answer settles it'}`, async () => {
    let answer = {ok: false, code, message: 'x'};
    const {s} = await asking({...(codes === undefined ? {} : {codes}), answer: (m) => (m.type === 'reload' ? answer : {ok: true})});
    await ended(s, async() => {
      const r2 = release({versions: {[REDACT]: '0.2.0'}});
      assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
      await until(() => s.history().some((h) => h.module === CI && h.problem != null));
      await until(() => JSON.stringify(runOf(s).mayRun[REDACT]) === JSON.stringify(left));
      assert.strictEqual(runOf(s).loaded[REDACT], '0.1.0');
      answer = {ok: true};
      await nudge(s);
      await until(() => runOf(s).loaded[REDACT] === '0.2.0');
      assert.deepStrictEqual(runOf(s).mayRun, {});
    });
  });
}

test('a load not answered, then unloaded as its credential is gone: no longer named, and not unloaded again', async () => {
  let answer = {ok: true};
  const {s} = await asking({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (m.type === 'load' && named(m) === CI ? answer : {ok: true})});
  await ended(s, async() => {
    assert.strictEqual(await removePack({pack: 'ci-failure-triage'}, s.cmd()), 0);
    await until(() => sent(s, 'unload', CI) === 1 && runOf(s).loaded[CI] === undefined);
    answer = null;
    assert.strictEqual(await addPack({pack: 'ci-failure-triage', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => runOf(s).mayRun[CI] != null && s.history().some((h) => h.module === CI && h.change === 'added' && h.problem != null));
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => sent(s, 'unload', CI) === 2);
    await until(() => JSON.stringify(runOf(s).mayRun) === '{}');
    await nudge(s);
    assert.strictEqual(sent(s, 'unload', CI), 2);
  });
});

test('run.json can\'t be written: a new pack is not sent, said once, tried again by itself, and loaded once it can be', async (t) => {
  for (const shared of [false, true]) {
    const {delays, recordSchedule} = tried();
    const {s, seen} = await asking({shared, recordSchedule});
    const disk = refused(t);
    await ended(s, async() => {
      const line = `ch-pack-other: the change is not applied here yet: ${path.join(s.runDir(), 'run.json')} could not be written (ENOSPC); trying again`;
      const lines = () => (shared ? notices(s).map(([, n]) => n) : s.f.err.split('\n')).filter((l) => l.includes('the change is not applied here yet'));
      await add(s);
      await until(() => lines().length > 0);
      if (line.length <= NOTICE_MAX) assert.ok(lines()[0].endsWith(line), lines()[0]);
      // (by itself: nothing changes in the home meanwhile)
      await until(() => delays.length > 7, 20000);
      assert.deepStrictEqual(delays.slice(0, 8), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
      assert.deepStrictEqual([lines().length, seen.length], [1, 0]);
      // (never named as held back until a restart: it is tried again by itself)
      const held = s.args()[s.args().indexOf('--heldBackFile') + 1];
      assert.ok(!fs.readFileSync(held, 'utf8').includes('ch-pack-other'), fs.readFileSync(held, 'utf8'));
      disk.on = false;
      await until(() => runOf(s).loaded[OTHER] === '0.3.0', 20000);
      assert.strictEqual(seen[0].run.mayRun[OTHER], '0.3.0');
      assert.deepStrictEqual([lines().length, sent(s, 'load', OTHER)], [1, 1]);
      assert.match(s.f.err, /ch-pack-other added 0\.3\.0/);
    });
    t.mock.restoreAll();
  }
});

test('run.json can\'t be written: a new version is not sent, and what runs goes on; said of it as of a new pack', async (t) => {
  const {s, seen} = await asking({shared: true});
  const disk = refused(t, 'EDQUOT');
  await ended(s, async() => {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    const lines = () => notices(s).filter(([, n]) => n.includes('the change is not applied here yet'));
    await until(() => lines().length > 0);
    assert.match(lines()[0][1], /^ch-pack-ci-failure-triage: the change is not applied here yet: .* could not be written \(EDQUOT\); trying again$/);
    await nudge(s);
    assert.deepStrictEqual([seen.length, lines().length], [0, 1]);
    disk.on = false;
    await until(() => runOf(s).loaded[REDACT] === '0.2.0', 20000);
    assert.deepStrictEqual([seen.map((x) => x.type), lines().length], [['reload'], 1]);
  });
});

test('a long home: the line fits a notice, its path shortened in the middle, the code and "trying again" whole', async (t) => {
  const {s} = await asking({shared: true, deep: 'far'});
  refused(t);
  await ended(s, async() => {
    await add(s);
    const line = () => notices(s).map(([, n]) => n).find((n) => n.includes('the change is not applied here yet'));
    await until(() => line() != null);
    assert.ok([...line()].length <= NOTICE_MAX, line());
    assert.match(line(), /^ch-pack-other: the change is not applied here yet: [^…]+…[^…]+run\.json could not be written \(ENOSPC\); trying again$/);
  });
});

test('the pack removed while its load waits: the tries end, and nothing more is said of it', async (t) => {
  const {s, seen} = await asking({shared: true});
  const disk = refused(t);
  await ended(s, async() => {
    await add(s);
    const told = () => notices(s).filter(([, n]) => n.includes('ch-pack-other'));
    await until(() => told().length > 0);
    assert.strictEqual(await removePack({pack: 'other'}, s.cmd()), 0);
    await nudge(s);
    disk.on = false;
    // (past the next try it had set: 1 s, then 2 s)
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepStrictEqual([seen.length, told().length, sent(s, 'unload', OTHER)], [0, 1, 0]);
  });
});

test('run.json can\'t be written: an unload is sent at once', async (t) => {
  const {s} = await asking();
  await ended(s, async() => {
    await add(s);
    await until(() => runOf(s).loaded[OTHER] === '0.3.0');
    refused(t);
    assert.strictEqual(await removePack({pack: 'other'}, s.cmd()), 0);
    await until(() => sent(s, 'unload', OTHER) === 1);
    // (and still named: the file is of before)
    assert.strictEqual(runOf(s).loaded[OTHER], '0.3.0');
  });
});

// only what is new has to be written first: a pack loaded again without a removed key must not wait for a full disk
test('run.json can\'t be written, and every version of a load is named in it: sent at once', async (t) => {
  const {s} = await asking({beforeStart: optionalPart});
  await ended(s, async() => {
    await until(() => s.args() != null);
    refused(t);
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => sent(s, 'load', CI) === 1);
    const load = s.requests.find((m) => m.type === 'load' && named(m) === CI);
    assert.ok(load.credentials == null || load.credentials[ACCESS] == null, JSON.stringify(load.credentials));
    assert.deepStrictEqual([sent(s, 'unload', CI), s.f.err.includes('not applied here yet')], [1, false]);
  });
});

test('an upgrade waits as run.json can\'t be written, and its optional part\'s credential is removed: it is unloaded at once, and loaded without the part once the file can be', async (t) => {
  const {delays, recordSchedule} = tried();
  const {s} = await asking({beforeStart: optionalPart, recordSchedule});
  await ended(s, async() => {
    const disk = refused(t);
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    optionalPart(s.home);
    await until(() => s.f.err.includes('ch-pack-ci-failure-triage: the change is not applied here yet'));
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => sent(s, 'unload', CI) === 1);
    const at = delays.length;
    await until(() => delays.length > at + 1, 20000);
    assert.strictEqual(sent(s, 'load', CI), 0);
    disk.on = false;
    await until(() => runOf(s).loaded[REDACT] === '0.2.0', 20000);
    const load = s.requests.find((m) => m.type === 'load' && named(m) === CI);
    assert.match(load.dirs[REDACT], /[\\/]0\.2\.0$/);
    assert.ok(load.credentials == null || load.credentials[ACCESS] == null, JSON.stringify(load.credentials));
    assert.strictEqual(s.f.err.split('the change is not applied here yet').length - 1, 1);
  });
});

test('a load waits as run.json can\'t be written: each try is of the file alone, and nothing else is sent again', {skip: OWN_SKIP}, async (t) => {
  const retries = [];
  const {s} = await asking({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (named(m) === OTHER ? null : {ok: true}), recordSchedule: (fn) => { retries.push(fn); return {}; }});
  await ended(s, async() => {
    await add(s);
    await until(() => s.history().some((h) => h.module === OTHER && h.problem != null));
    const disk = refused(t);
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => s.f.err.includes('my-tool: the change is not applied here yet'));
    // (nothing asked for longer than the home is looked at again: no apply is left but a try's own)
    let last = [0, 0];
    await until(() => { if (s.requests.length !== last[0]) last = [s.requests.length, Date.now()]; return Date.now() - last[1] > 3000; }, 30000);
    for (let i = 1; i <= 3; i++) {
      const at = disk.tries;
      assert.strictEqual(retries.length, i);
      await retries[i - 1]();
      assert.ok(disk.tries > at);
      assert.strictEqual(s.requests.length, last[0], JSON.stringify(s.requests.slice(last[0])));
    }
    disk.on = false;
    retries[3]();
    await until(() => runOf(s).loaded['my-tool'] === a.tree, 20000);
  });
});

test('an own module whose code changed, and run.json can\'t be written: the old code goes on until the new can be loaded', {skip: OWN_SKIP}, async (t) => {
  const {s} = await asking();
  await ended(s, async() => {
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => runOf(s).loaded['my-tool'] === a.tree);
    const disk = refused(t);
    const b = placeOwn(s.home, 'my-tool', {body: '// edited\n'});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': b.entry}});
    await until(() => s.f.err.includes('my-tool: the change is not applied here yet'));
    assert.strictEqual(sent(s, 'unload', 'my-tool'), 0);
    disk.on = false;
    await until(() => runOf(s).loaded['my-tool'] === b.tree, 20000);
    assert.deepStrictEqual([sent(s, 'unload', 'my-tool'), sent(s, 'load', 'my-tool')], [1, 2]);
  });
});

test('the start ended while a load waits: no try after it', async (t) => {
  const {s} = await asking({shared: true});
  const disk = refused(t);
  await add(s);
  await until(() => notices(s).some(([, n]) => n.includes('the change is not applied here yet')));
  s.end();
  await s.done;
  const n = disk.tries;
  await new Promise((r) => setTimeout(r, 2500));
  assert.strictEqual(disk.tries, n);
});
