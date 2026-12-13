'use strict';
require('./tmp-dirs');
// Packs in place: what a runtime's answers to a load, an unload and a reload
// mean.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack} = require('../lib/packs-command');
const {release} = require('./install-helpers');
const {layout} = require('../lib/home');
const {named, TRIAGE_LOADED, until, running, NEW_CODES} = require('./in-place-helpers');
const ownTree = require('../lib/own-tree');
const {writeOwnRecord} = require('../lib/own-record');
const {placeOwn, ownAsks, OWN_SKIP, asksOf} = require('./in-place-own-helpers');

// The readd leftovers (countinghouse #627): a runtime that says it answers
// with the control codes (its ready names them) is read by them; one that
// doesn't (8.0.0) is read as the older runtime, never by what is installed on
// disk, which an upgrade changes under a runtime still running.
const UNCONFIRMED = 'ch-pack-other not loaded in place: the running runtime didn\'t confirm the reload; restart to load it (restart your client)';
const otherRefusedBy = (reply, opts = {}) => running(Object.assign({answer: (m) => (m.type === 'load' && m.name === '@countinghouse/ch-pack-other' ? reply : {ok: true})}, opts));
const loadsOf = (s, name) => s.requests.filter((m) => m.type === 'load' && m.name === name);

test('a runtime that speaks the codes: a load refused CONTROL_FAILED says the runtime\'s reason, cleaned, and promises no restart', async () => {
  const reason = '@countinghouse/ch-pack-other: the package at that directory is \u001b[2Jevil\u202ename';
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_FAILED', message: reason}, {codes: NEW_CODES});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.history().length === 1);
    const status = require('../lib/command-line').chLocal(layout({COUNTINGHOUSE_HOME: s.home}), 'status');
    const line = `ch-pack-other not loaded (CONTROL_FAILED): @countinghouse/ch-pack-other: the package at that directory is ?[2Jevil?name. A restart won't load it until that's fixed; \`${status}\` shows its state.`;
    assert.ok(s.f.err.includes(line), s.f.err.slice(-1500));
    assert.ok(!/[\u001b\u202e]/.test(s.f.err), 'the reason cleaned');
    assert.ok(!s.f.err.includes('ch-pack-other added 0.3.0: not applied in place'), 'no restart promise');
  } finally {
    s.end();
    await s.done;
  }
});

for (const code of ['CONTROL_OPERATION_UNDER_WAY', 'CONTROL_STILL_UNLOADING', 'CONTROL_SOMETHING_NEWER']) {
  test(`a runtime that speaks the codes: a load answered ${code} is the neutral line (a restart loads it), said once`, async () => {
    const s = await otherRefusedBy({ok: false, code, message: 'x'}, {codes: NEW_CODES});
    try {
      assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
      await until(() => loadsOf(s, '@countinghouse/ch-pack-other').length === 1 && s.f.err.includes(UNCONFIRMED));
      // (another apply: the load sent again, the line not said again)
      require('../lib/settings').setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'upgradeCheck', 'weekly', {by: 'cli'});
      await until(() => loadsOf(s, '@countinghouse/ch-pack-other').length === 2);
      // (its answer taken: the history has the second load's line)
      await until(() => s.history().filter((h) => h.module === '@countinghouse/ch-pack-other').length >= 2);
      assert.strictEqual(s.f.err.split(UNCONFIRMED).length - 1, 1, s.f.err.slice(-1500));
    } finally {
      s.end();
      await s.done;
    }
  });
}

// (countinghouse's CONTROL_KEPT_UNKNOWN: a load that would keep a module between runs, refused before anything loads --
// a passing state, read as a load that reached nothing and sent again shortly, said only if it still can't)
const KEPT_CODES = [...new Set([...NEW_CODES, 'CONTROL_KEPT_UNKNOWN'])].sort();
// (each kept retry handed to the test and run on the next turn of the loop: counted, never timed. One write may be
// seen twice on Windows -- two applies, each sending the load -- so no case counts loads against a fixed number)
const handedRetries = () => { const retries = []; return {retries, keptSchedule: (fn) => { retries.push(fn); setImmediate(fn); return {}; }}; };
// (30 s: 10 s can be too short on a slow runner. Past it, what the runtime was asked, the history and what start said
// are in the failure)
const untilShown = async (s, cond, ms = 30000) => {
  try { await until(cond, ms); } catch (err) {
    throw new Error(`${err.message}\nthe runtime was asked: ${JSON.stringify(s.requests.map((m) => [m.type, named(m)]))}\nthe history: ${JSON.stringify(s.history())}\nstart said: ${s.f.err.slice(-1500)}`);
  }
};
const loadedOther = (s) => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8')).loaded['@countinghouse/ch-pack-other'] != null;
test('a runtime that speaks CONTROL_KEPT_UNKNOWN: the load is sent again shortly, nothing said, and loads once it can', async () => {
  let n = 0;
  const h = handedRetries();
  const s = await otherRefusedBy(null, {codes: KEPT_CODES, keptSchedule: h.keptSchedule,
    answer: (m) => (m.type === 'load' && m.name === '@countinghouse/ch-pack-other' && (n += 1) <= 2 ? {ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await untilShown(s, () => loadedOther(s));
    assert.ok(h.retries.length >= 1 && h.retries.length <= 2, `retried by its own retries: ${h.retries.length}`);
    assert.ok(!/ch-pack-other[^\n]*not (applied|loaded) in place/.test(s.f.err), s.f.err.slice(-1500));
    assert.ok(!s.f.err.includes(UNCONFIRMED), 'never the unconfirmed line');
  } finally {
    s.end();
    await s.done;
  }
});

test('a runtime that speaks CONTROL_KEPT_UNKNOWN, answering it every time: after the tries, the not-applied line, once; never the refused or unconfirmed one', async () => {
  const h = handedRetries();
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'}, {codes: KEPT_CODES, keptSchedule: h.keptSchedule});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await untilShown(s, () => /ch-pack-other[^\n]*: not applied in place \(CONTROL_KEPT_UNKNOWN\)/.test(s.f.err));
    // (at most four of its own retries before the line -- fewer where another apply's load answered so after one came due)
    assert.ok(h.retries.length >= 1 && h.retries.length <= 4, `its own retries: ${h.retries.length}`);
    assert.ok(loadsOf(s, '@countinghouse/ch-pack-other').length >= 5, 'five tries at least');
    assert.strictEqual((s.f.err.match(/not applied in place \(CONTROL_KEPT_UNKNOWN\)/g) || []).length, 1, s.f.err.slice(-1500));
    assert.ok(!s.f.err.includes(UNCONFIRMED) && !s.f.err.includes('A restart won\'t load it'), s.f.err.slice(-1500));
    const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run.loaded, TRIAGE_LOADED, 'not taken as loaded');
  } finally {
    s.end();
    await s.done;
  }
});

// (each retry handed to the test, which runs it when it chooses: what is retried, and when, is counted, never timed)
test('CONTROL_KEPT_UNKNOWN: other applies meanwhile send the load but use no try; once the tries are used up, read as a busy load is, never retried on its own', async () => {
  const retries = [];
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'}, {codes: KEPT_CODES, keptSchedule: (fn) => { retries.push(fn); return {}; }});
  const LINE = /not applied in place \(CONTROL_KEPT_UNKNOWN\)/g;
  const loads = () => loadsOf(s, '@countinghouse/ch-pack-other').length;
  const refusals = () => s.history().filter((h) => h.module === '@countinghouse/ch-pack-other' && /^CONTROL_KEPT_UNKNOWN/.test(h.problem || '')).length;
  const edit = (v) => require('../lib/settings').setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'upgradeCheck', v, {by: 'cli'});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => retries.length === 1);
    // (other applies while that retry waits: each sends the load, answered so -- none is a try, none another retry)
    for (const v of ['weekly', 'daily', 'weekly', 'daily']) {
      const n = loads();
      edit(v);
      await until(() => loads() > n);
    }
    // (its own retries, run one by one until the line -- the applies run one at a time, so each retry's answer comes
    // after those applies' answers. Had they been tries, the line would come before any retry ran; it comes only after
    // at least three of its own -- four, unless another apply's load was answered just after one came due)
    let fired = 0;
    while ((s.f.err.match(LINE) || []).length === 0) {
      await until(() => retries.length > fired || (s.f.err.match(LINE) || []).length > 0);
      if ((s.f.err.match(LINE) || []).length > 0) break;
      retries[fired++]();
    }
    assert.ok(fired >= 3 && fired <= 4, `the line after its own retries, none from the other applies: ${fired}`);
    // (after the tries: an apply's load answered so is recorded, as a busy one's is; no retry of its own is armed)
    const handed = retries.length;
    const recorded = refusals();
    edit('weekly');
    await until(() => refusals() > recorded);
    assert.strictEqual(retries.length, handed, 'no retry of its own after the tries');
    assert.strictEqual((s.f.err.match(LINE) || []).length, 1, s.f.err.slice(-1500));
  } finally {
    s.end();
    await s.done;
  }
});

test('CONTROL_KEPT_UNKNOWN, then busy on its retry: still quiet, retried, and loads', async () => {
  let n = 0;
  const answers = [{ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'}, {ok: false, code: 'CONTROL_BUSY'}];
  const h = handedRetries();
  const s = await otherRefusedBy(null, {codes: KEPT_CODES, keptSchedule: h.keptSchedule,
    answer: (m) => (m.type === 'load' && m.name === '@countinghouse/ch-pack-other' && n < answers.length ? answers[n++] : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await untilShown(s, () => loadedOther(s));
    assert.strictEqual(n, answers.length, 'both answers given before it loaded');
    assert.ok(!/ch-pack-other[^\n]*not (applied|loaded) in place/.test(s.f.err), s.f.err.slice(-1500));
  } finally {
    s.end();
    await s.done;
  }
});

test('CONTROL_KEPT_UNKNOWN\'s retry ends with start: nothing sent after it ends', async () => {
  // (the retry handed over and held; run only after start ended: it sends nothing)
  const retries = [];
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'}, {codes: KEPT_CODES, keptSchedule: (fn) => { retries.push(fn); return {}; }});
  let sent;
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => retries.length >= 1);
  } finally {
    s.end();
    await s.done;
    sent = loadsOf(s, '@countinghouse/ch-pack-other').length;
  }
  for (const fn of retries) fn();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(loadsOf(s, '@countinghouse/ch-pack-other').length, sent, 'no retry after start ended');
});

test('a runtime that doesn\'t name CONTROL_KEPT_UNKNOWN among its codes: the code read as any other it doesn\'t speak (unconfirmed), never retried', async () => {
  const retries = [];
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'}, {codes: NEW_CODES.filter((c) => c !== 'CONTROL_KEPT_UNKNOWN'), keptSchedule: (fn) => { retries.push(fn); return {}; }});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes(UNCONFIRMED));
    assert.strictEqual(retries.length, 0, 'no retry armed');
  } finally {
    s.end();
    await s.done;
  }
});

// (the 8.0.0 pairing: a 1.0 start's runtime, which says no codes and answers
// CONTROL_FAILED for loaded already, busy and refused alike)
test('a runtime that says no codes (8.0.0): a load\'s CONTROL_FAILED is the neutral line, never the refused one; loaded already is never taken as loaded', async () => {
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_FAILED', message: '@countinghouse/ch-pack-other is loaded already; reload it'});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes(UNCONFIRMED));
    assert.ok(!s.f.err.includes('A restart won\'t load it'), s.f.err.slice(-1500));
    const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run.loaded, TRIAGE_LOADED, 'not taken as loaded');
  } finally {
    s.end();
    await s.done;
  }
});

// (the upgrade case: the user upgraded, so the home's countinghouse on disk is
// a newer one, while the start's 8.0.0 runtime runs on: still read as 8.0.0)
test('a newer countinghouse installed under a running runtime that says no codes: still the neutral line', async () => {
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_FAILED', message: 'x'});
  try {
    const pkg = path.join(layout({COUNTINGHOUSE_HOME: s.home}).app, 'node_modules', 'countinghouse', 'package.json');
    fs.mkdirSync(path.dirname(pkg), {recursive: true});
    fs.writeFileSync(pkg, JSON.stringify({name: 'countinghouse', version: '9.9.9'}));
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes(UNCONFIRMED));
    assert.ok(!s.f.err.includes('A restart won\'t load it'), s.f.err.slice(-1500));
  } finally {
    s.end();
    await s.done;
  }
});

// M2: a load answered by nothing may yet be done. Sent again, a runtime that
// speaks the codes says loaded already, with what runs of it: as asked, it is
// recorded loaded, as an ok load is (its addedAt too, so a later re-add is
// seen); at another closure, recorded at what runs, and swapped.
// (as a #627 runtime answers: each module by the directory it runs from, its real path)
const realDir = (d) => fs.realpathSync.native(d);
const heldOf = (m) => Object.fromEntries(Object.entries(m.dirs).map(([n, d]) => [n, realDir(d)]));
test('loaded already as asked, after a load not answered: recorded loaded, said once; a later re-add is seen', {skip: OWN_SKIP}, async () => {
  let reply = null;
  const s = await running({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (m.type === 'load' && named(m) === 'my-tool' ? (typeof reply === 'function' ? reply(m) : reply) : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    assert.strictEqual(run().ownSeen['my-tool'].state, 'waits', 'premise: its load not answered');
    // (sent again with the same entry: adopted, as an ok load; nothing more)
    reply = (m) => ({ok: false, code: 'CONTROL_LOADED_ALREADY', message: 'my-tool is loaded already; reload it', modules: heldOf(m)});
    const at0 = s.requests.length;
    require('../lib/settings').setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'upgradeCheck', 'weekly', {by: 'cli'});
    await until(() => run().ownSeen['my-tool'].state === 'loaded');
    assert.deepStrictEqual([asksOf(s, at0), run().loaded['my-tool']], [['load my-tool'], a.tree]);
    // (a re-add while a load is unanswered: adopted at the addedAt the landed
    // load was sent with, so the re-add is seen as one, and what runs is
    // loaded again)
    reply = null;
    const b = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': {...b.entry, addedAt: new Date(400).toISOString()}}});
    await until(() => asksOf(s, at0).includes('unload my-tool'));
    reply = (m) => ({ok: false, code: 'CONTROL_LOADED_ALREADY', message: 'my-tool is loaded already; reload it', modules: heldOf(m)});
    const at = s.requests.length;
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': {...b.entry, addedAt: new Date(500).toISOString()}}});
    await until(() => asksOf(s, at).length >= 3, 15000);
    assert.deepStrictEqual(asksOf(s, at).slice(0, 3), ['load my-tool', 'unload my-tool', 'load my-tool'], 'adopted at the earlier addedAt, then the re-add is seen');
  } finally {
    s.end();
    await s.done;
  }
});

test('loaded already at another closure: recorded at what runs, then swapped to what was asked', {skip: OWN_SKIP}, async () => {
  let reply = null;
  const s = await running({codes: NEW_CODES, timeoutMs: 300, answer: (m) => (m.type === 'load' && named(m) === 'my-tool' ? (typeof reply === 'function' ? reply(m) : reply) : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool');
    const b = placeOwn(s.home, 'my-tool', {body: '// edited\n'});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': b.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    // (what runs is a's code, a load the runtime took earlier and never answered)
    // (as a #627 runtime says it: the directory a's copy runs from)
    reply = {ok: false, code: 'CONTROL_LOADED_ALREADY', message: 'my-tool is loaded already; reload it', modules: {'my-tool': realDir(require('../lib/own-tree').copyDir(a.where, 'my-tool', a.tree))}};
    const at = s.requests.length;
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': {...b.entry, addedAt: new Date(500).toISOString()}}});
    await until(() => asksOf(s, at).includes('unload my-tool'));
    reply = {ok: true};
    await until(() => run().loaded['my-tool'] === b.tree);
    assert.deepStrictEqual(asksOf(s, at).slice(0, 3), ['load my-tool', 'unload my-tool', 'load my-tool']);
  } finally {
    s.end();
    await s.done;
  }
});

test('loaded already with no list of what runs: never taken as loaded; the neutral line', async () => {
  const s = await otherRefusedBy({ok: false, code: 'CONTROL_LOADED_ALREADY', message: 'x'}, {codes: NEW_CODES});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes(UNCONFIRMED));
    const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run.loaded, TRIAGE_LOADED);
  } finally {
    s.end();
    await s.done;
  }
});

// L1: an unload not answered may yet be done: the unit stays recorded, and the
// next apply sends the unload again. A runtime that speaks the codes answers
// CONTROL_NOT_LOADED where it was done: taken as done. One that says no codes
// (8.0.0) can't say it: its refusal stays a refusal.
for (const speaks of [true, false]) {
  test(`an unload not answered, sent again: CONTROL_NOT_LOADED is done${speaks ? '' : ' only from a runtime that speaks the codes'}`, {skip: OWN_SKIP}, async () => {
    let reply = {ok: true};
    const s = await running({codes: speaks ? NEW_CODES : undefined, timeoutMs: 300, answer: (m) => (m.type === 'unload' && named(m) === 'my-tool' ? reply : {ok: true})});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      const a = placeOwn(s.home, 'my-tool');
      const b = placeOwn(s.home, 'my-other');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null && run().ownSeen['my-tool'].state === 'loaded');
      reply = null;   // not answered
      writeOwnRecord(a.where, {v: 1, modules: {}});
      await until(() => ownAsks(s).filter((m) => m.type === 'unload').length === 1);
      await until(() => run().ownSeen != null && run().ownSeen['my-tool'] == null);
      assert.strictEqual(run().loaded['my-tool'], a.tree, 'premise: still recorded, as it may not be done');
      // (another apply: the unload sent again; done already)
      reply = {ok: false, code: 'CONTROL_NOT_LOADED', message: 'my-tool is not loaded'};
      writeOwnRecord(a.where, {v: 1, modules: {'my-other': b.entry}});
      await until(() => ownAsks(s).filter((m) => m.type === 'unload').length === 2);
      await until(() => run().ownSeen['my-other'] != null);
      assert.strictEqual(run().loaded['my-tool'], speaks ? undefined : a.tree, speaks ? 'taken as done' : 'from a runtime without the codes: not known');
    } finally {
      s.end();
      await s.done;
    }
  });
}

// (the reviewer's high review of #236, 2: CONTROL_NOT_LOADED is done only for an unload sent again after one that was
// not answered; a first unload refused so is a refusal: the unit stays recorded)
test('an unload refused CONTROL_NOT_LOADED with none unanswered before it: a refusal, still recorded', {skip: OWN_SKIP}, async () => {
  let reply = {ok: true};
  const s = await running({codes: NEW_CODES, answer: (m) => (m.type === 'unload' && named(m) === 'my-tool' ? reply : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null && run().ownSeen['my-tool'].state === 'loaded');
    reply = {ok: false, code: 'CONTROL_NOT_LOADED', message: 'my-tool is not loaded'};
    writeOwnRecord(a.where, {v: 1, modules: {}});
    await until(() => ownAsks(s).filter((m) => m.type === 'unload').length === 1);
    await until(() => s.history().some((h) => h.module === 'my-tool' && /CONTROL_NOT_LOADED/.test(String(h.problem))));
    assert.strictEqual(run().loaded['my-tool'], a.tree, 'not taken as done');
  } finally {
    s.end();
    await s.done;
  }
});

// (the reviewer's high review of #236, 4: what the runtime names comes back only as directories this ch-local placed;
// any other is not vouched for)
test('a load answered ok whose kept names a directory ch-local never placed: unconfirmed, never recorded as loaded', async () => {
  const s = await otherRefusedBy({ok: true, tools: [], kept: [{name: '@countinghouse/ch-step-redact', dir: path.join(path.parse(process.cwd()).root, 'not-ours', 'ch-step-redact'), heldBy: null}]}, {codes: NEW_CODES});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes(UNCONFIRMED));
    const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run.loaded, TRIAGE_LOADED);
  } finally {
    s.end();
    await s.done;
  }
});

// M1 (countinghouse #627's kept, {name, version, heldBy}): a swap's load can
// keep a module another unit holds, at its old code. The path that reaches it
// is ch-local's own record: a unit whose load was never answered, which the
// runtime did load, holds the module. A stand-in runtime that does what the
// real one does: each load held, answered or not; a load keeps what another
// held unit holds, saying the version it runs and who holds it.
function holdingRuntime({silent = new Set()} = {}) {
  const units = new Map();   // name -> dirs, as loaded
  // (as a #627 runtime: a unit it holds is loaded already, with the directories it runs from; a kept module named by
  // the directory it runs from, its real path)
  const answer = (m) => {
    if (m.type === 'unload') { const had = units.delete(named(m)); return had ? {ok: true} : {ok: false, code: 'CONTROL_NOT_LOADED', message: `${named(m)} is not loaded`}; }
    if (m.type !== 'load') return {ok: true};
    if (units.has(m.name)) return {ok: false, code: 'CONTROL_LOADED_ALREADY', message: `${m.name} is loaded already; reload it`, modules: Object.fromEntries(Object.entries(units.get(m.name)).map(([n, d]) => [n, realDir(d)]))};
    const kept = Object.keys(m.dirs).flatMap((n) => {
      const by = [...units].find(([u, d]) => u !== m.name && d[n] != null);
      return by == null ? [] : [{name: n, dir: realDir(by[1][n]), heldBy: by[0]}];
    });
    // (what it kept stays at the holder's code: the unit's closure as it runs)
    units.set(m.name, Object.assign({}, m.dirs, ...kept.map((k) => ({[k.name]: units.get(k.heldBy)[k.name]}))));
    if (silent.has(m.name)) { silent.delete(m.name); return null; }
    return {ok: true, kept};
  };
  return {units, answer};
}

// The reviewer's ruling on #236, (b): a unit whose load was never answered holds a callee whose code then changed. The
// swap can't be made in place while it holds the old code (each swap would keep it again), and what that holder holds is
// not known beyond the one module the kept answer names. So the callee stays recorded at the code that runs, nothing is
// recorded of the holder, the neutral line is said once, and the swap is not sent again: no loop.
test('M1, the real path: a callee whose code changed, held by a unit whose load was never answered: recorded at what runs, said once, no loop', {skip: OWN_SKIP}, async () => {
  const rt = holdingRuntime({silent: new Set(['my-c'])});
  const s = await running({codes: NEW_CODES, timeoutMs: 300, answer: rt.answer});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    const a = placeOwn(s.home, 'my-a', {calls: ['my-b/toolService.run']});
    const c = placeOwn(s.home, 'my-c', {calls: ['my-b/toolService.run']});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-a': a.entry, 'my-c': c.entry}});
    await until(() => run().ownSeen != null && ['my-a', 'my-b', 'my-c'].every((n) => run().ownSeen[n] != null));
    assert.strictEqual(run().ownSeen['my-c'].state, 'waits', 'premise: my-c\'s load not answered (the runtime holds it)');
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry}});
    const line = 'my-b keeps its earlier code for now: my-b is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    await until(() => s.f.err.includes(line));
    // (recorded at what runs, as the kept answer named it; nothing of the holder)
    assert.strictEqual(run().loaded['my-b'], b.tree, 'my-b recorded at its old code, which runs');
    assert.ok(!('my-c' in run().loaded), 'nothing recorded of my-c');
    // (no loop: two more applies, each seen by the load it sends of a module added, send no swap of my-b again)
    const swaps = () => s.requests.filter((m) => ['load', 'unload'].includes(m.type) && named(m) === 'my-b').length;
    const before = swaps();
    const more = {};
    for (const extra of ['my-d', 'my-e']) {
      more[extra] = placeOwn(s.home, extra).entry;
      writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry, ...more}});
      await until(() => s.requests.some((m) => m.type === 'load' && named(m) === extra));
    }
    assert.strictEqual(swaps(), before, 'the swap is not sent again');
    assert.strictEqual(s.f.err.split(line).length - 1, 1, 'said once');
    // (my-a, unloaded for the swap before its callee's load came back kept -- the kept answer comes only with that
    // load -- is loaded again at the closure it ran with, my-b at the old code that runs; never left out until a
    // restart, never the clash line, and not swapped again while my-c holds my-b's old code)
    const dark = 'my-a not loaded in place: it takes my-b ';
    assert.ok(!s.f.err.includes(dark), s.f.err.slice(-1500));
    await until(() => run().loaded['my-a'] != null);
    const aLoad = s.requests.filter((m) => m.type === 'load' && named(m) === 'my-a').pop();
    assert.strictEqual(realDir(aLoad.dirs['my-b']), realDir(require('../lib/own-tree').copyDir(b.where, 'my-b', b.tree)), 'my-b at its old code');
    const aSwaps = () => s.requests.filter((m) => ['load', 'unload'].includes(m.type) && named(m) === 'my-a').length;
    const aBefore = aSwaps();
    more['my-f'] = placeOwn(s.home, 'my-f').entry;
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry, ...more}});
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === 'my-f'));
    assert.strictEqual(aSwaps(), aBefore, 'my-a not swapped again while my-c holds my-b');
    // (my-c removed: the holder lets go, so my-b and my-a are swapped to my-b's new code)
    const {['my-c']: gone, ...rest} = {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry, ...more};
    writeOwnRecord(b.where, {v: 1, modules: rest});
    await until(() => run().loaded['my-b'] === b2.tree && run().loaded['my-a'] != null
      && realDir(s.requests.filter((m) => m.type === 'load' && named(m) === 'my-a').pop().dirs['my-b']) === realDir(require('../lib/own-tree').copyDir(b.where, 'my-b', b2.tree)), 10000);
  } finally {
    s.end();
    await s.done;
  }
});

// (my-b's old copy edited while the swap runs: the kept closure is not whole, so my-a gets the clash, said once, and
// apply doesn't loop on it)
test('M1, the callee\'s old copy edited during the swap: the caller is the clash, said once, its state restart, no loop', {skip: OWN_SKIP}, async () => {
  const rt = holdingRuntime({silent: new Set(['my-c'])});
  let bLoads = 0;
  let oldCopy = null;
  const answer = (m) => {
    if (m.type === 'load' && named(m) === 'my-b' && (bLoads += 1) === 2 && oldCopy != null) {
      fs.chmodSync(path.join(oldCopy, 'api.json'), 0o644);
      fs.appendFileSync(path.join(oldCopy, 'api.json'), '// edited\n');
    }
    return rt.answer(m);
  };
  const s = await running({codes: NEW_CODES, timeoutMs: 300, answer});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    const a = placeOwn(s.home, 'my-a', {calls: ['my-b/toolService.run']});
    const c = placeOwn(s.home, 'my-c', {calls: ['my-b/toolService.run']});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-a': a.entry, 'my-c': c.entry}});
    await until(() => run().ownSeen != null && ['my-a', 'my-b', 'my-c'].every((n) => run().ownSeen[n] != null));
    oldCopy = require('../lib/own-tree').copyDir(b.where, 'my-b', b.tree);
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry}});
    const dark = 'my-a not loaded in place: it takes my-b ';
    await until(() => s.f.err.includes(dark));
    await until(() => run().ownSeen['my-a'] != null && run().ownSeen['my-a'].state === 'restart');
    // (no loop: another apply sends no load of my-a, and the line isn't said again)
    const aLoads = () => s.requests.filter((m) => m.type === 'load' && named(m) === 'my-a').length;
    const before = aLoads();
    const d = placeOwn(s.home, 'my-d').entry;
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry, 'my-d': d}});
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === 'my-d'));
    assert.strictEqual(aLoads(), before, 'no load of my-a at the kept closure');
    assert.strictEqual(s.f.err.split('\n').filter((l) => l.includes(dark)).length, 1, s.f.err.slice(-1500));
  } finally {
    s.end();
    await s.done;
  }
});

// (the caller's load at the kept closure refused once: nothing left guarding it, and a later apply loads it there, its
// unloaded-for-the-swap record kept while its plan holds)
test('M1, a caller\'s load at the kept closure refused once: loaded there by a later apply', {skip: OWN_SKIP}, async () => {
  const rt = holdingRuntime({silent: new Set(['my-c'])});
  let aLoads = 0;
  const answer = (m) => {
    if (m.type === 'load' && named(m) === 'my-a' && (aLoads += 1) === 2) return {ok: false, code: 'CONTROL_FAILED', message: 'not now'};
    return rt.answer(m);
  };
  const s = await running({codes: NEW_CODES, timeoutMs: 300, answer});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    const a = placeOwn(s.home, 'my-a', {calls: ['my-b/toolService.run']});
    const c = placeOwn(s.home, 'my-c', {calls: ['my-b/toolService.run']});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-a': a.entry, 'my-c': c.entry}});
    await until(() => run().ownSeen != null && ['my-a', 'my-b', 'my-c'].every((n) => run().ownSeen[n] != null));
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry}});
    await until(() => aLoads === 2);
    // (the refused one: at the kept closure)
    const keptCopy = realDir(require('../lib/own-tree').copyDir(b.where, 'my-b', b.tree));
    assert.strictEqual(realDir(s.requests.filter((m) => m.type === 'load' && named(m) === 'my-a')[1].dirs['my-b']), keptCopy);
    await until(() => s.f.err.includes('my-a not loaded (CONTROL_FAILED)'));
    assert.ok(!('my-a' in run().loaded), 'not loaded');
    const d = placeOwn(s.home, 'my-d').entry;
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry, 'my-c': c.entry, 'my-d': d}});
    await until(() => run().loaded['my-a'] != null);
    const aLoad = s.requests.filter((m) => m.type === 'load' && named(m) === 'my-a').pop();
    assert.strictEqual(realDir(aLoad.dirs['my-b']), realDir(require('../lib/own-tree').copyDir(b.where, 'my-b', b.tree)), 'at the kept closure');
    assert.ok(!s.f.err.includes('my-a not loaded in place: it takes my-b '), s.f.err.slice(-1500));
  } finally {
    s.end();
    await s.done;
  }
});

test('M1, a holder ch-local never asked for: recorded at the code that runs, said once with no added beside it, not swapped again', {skip: OWN_SKIP}, async () => {
  let held = null;
  let firstDir = null;
  const s = await running({codes: NEW_CODES, answer: (m) => {
    if (m.type === 'load' && named(m) === 'my-b' && firstDir == null) firstDir = m.dirs['my-b'];
    return m.type === 'load' && named(m) === 'my-b' && held != null ? {ok: true, kept: [{name: 'my-b', dir: realDir(firstDir), heldBy: null}]} : {ok: true};
  }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry}});
    await until(() => run().loaded['my-b'] === b.tree);
    held = b.tree;   // (the runtime holds my-b's old code outside any unit)
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    const at = s.requests.length;
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry}});
    const line = 'my-b keeps its earlier code for now: my-b is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    await until(() => asksOf(s, at).includes('load my-b'));
    // (its answer taken: the kept line is said)
    await until(() => s.f.err.includes(line));
    assert.strictEqual(run().loaded['my-b'], b.tree, 'recorded at the code that runs');
    const then = s.requests.length;
    const d = placeOwn(s.home, 'my-d');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-d': d.entry}});
    await until(() => run().loaded['my-d'] != null);
    assert.deepStrictEqual(asksOf(s, then), ['load my-d'], 'not swapped again');
    assert.strictEqual(s.f.err.split(line).length - 1, 1, s.f.err.slice(-1500));
    // (a kept line stands alone: the load's "added" notice is not said beside it)
    assert.strictEqual(s.f.err.split('my-b added (own,').length - 1, 1, 'only the first load said added');
  } finally {
    s.end();
    await s.done;
  }
});

// (a load that kept two modules a loaded unit holds that ch-local's record of it doesn't: a holder of code ch-local doesn't
// know of, so the neutral line, once, and the swap not sent again; it looped before -- the medium on #236, 1)
test('M1, a load that kept two modules of a loaded unit whose record doesn\'t hold them: the neutral line, once, no loop', {skip: OWN_SKIP}, async () => {
  const first = {};
  const s = await running({codes: NEW_CODES, answer: (m) => {
    if (m.type === 'load' && m.dirs != null) for (const n of ['my-b', 'my-x']) if (m.dirs[n] != null && first[n] == null) first[n] = realDir(m.dirs[n]);
    // (my-a's load once the two callees changed: both kept, at their first code, which my-h holds)
    if (m.type === 'load' && named(m) === 'my-a' && first['my-b'] != null && realDir(m.dirs['my-b']) !== first['my-b']) {
      return {ok: true, kept: ['my-b', 'my-x'].map((n) => ({name: n, dir: first[n], heldBy: 'my-h'}))};
    }
    return {ok: true};
  }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    const x = placeOwn(s.home, 'my-x');
    const a = placeOwn(s.home, 'my-a', {calls: ['my-b/toolService.run', 'my-x/toolService.run']});
    const h = placeOwn(s.home, 'my-h');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-x': x.entry, 'my-a': a.entry, 'my-h': h.entry}});
    await until(() => ['my-a', 'my-b', 'my-x', 'my-h'].every((n) => run().loaded[n] != null));
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    const x2 = placeOwn(s.home, 'my-x', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-x': x2.entry, 'my-a': a.entry, 'my-h': h.entry}});
    const line = 'my-a keeps its earlier code for now: my-b is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    await until(() => s.f.err.includes(line));
    // (no loop: two more applies, each seen by the load it sends of a module added, send no load of my-a again)
    const loadsOfA = () => s.requests.filter((m) => m.type === 'load' && named(m) === 'my-a').length;
    const before = loadsOfA();
    const more = {};
    for (const extra of ['my-d', 'my-e']) {
      more[extra] = placeOwn(s.home, extra).entry;
      writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-x': x2.entry, 'my-a': a.entry, 'my-h': h.entry, ...more}});
      await until(() => s.requests.some((m) => m.type === 'load' && named(m) === extra));
    }
    assert.strictEqual(loadsOfA(), before, 'my-a is not swapped again');
    assert.strictEqual(s.f.err.split(line).length - 1, 1, 'said once');
  } finally {
    s.end();
    await s.done;
  }
});


// (a guarded unit changed again: the guard is released, the change applied, and the line said again where it comes back
// -- the medium on #236, 4 and 5)
test('M1, a unit kept with no holder known, then changed again: the change is sent, and the line said again when kept again', {skip: OWN_SKIP}, async () => {
  let firstDir = null;
  let holding = false;
  const s = await running({codes: NEW_CODES, answer: (m) => {
    if (m.type === 'load' && named(m) === 'my-b' && firstDir == null) firstDir = m.dirs['my-b'];
    return m.type === 'load' && named(m) === 'my-b' && holding ? {ok: true, kept: [{name: 'my-b', dir: realDir(firstDir), heldBy: null}]} : {ok: true};
  }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry}});
    await until(() => run().loaded['my-b'] === b.tree);
    holding = true;
    const line = 'my-b keeps its earlier code for now: my-b is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry}});
    await until(() => s.f.err.includes(line));
    // (changed again: sent, and kept again, said again)
    const at = s.requests.length;
    const b3 = placeOwn(s.home, 'my-b', {body: '// edited again\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b3.entry}});
    await until(() => asksOf(s, at).includes('load my-b'));
    await until(() => s.f.err.split(line).length - 1 === 2);
    assert.strictEqual(run().loaded['my-b'], b.tree, 'still recorded at the code that runs');
  } finally {
    s.end();
    await s.done;
  }
});

// (an unconfirmed load said once per plan: the unit changed, and unconfirmed again, is said again -- the medium on #236, 6)
test('an unconfirmed load, then the unit changed and unconfirmed again: said again', {skip: OWN_SKIP}, async () => {
  const s = await running({codes: NEW_CODES, answer: (m) => (m.type === 'load' && named(m) === 'my-b' ? {ok: false, code: 'CONTROL_OPERATION_UNDER_WAY', message: 'x'} : {ok: true})});
  try {
    const line = 'my-b not loaded in place: the running runtime didn\'t confirm the reload; restart to load it (restart your client)';
    const b = placeOwn(s.home, 'my-b');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry}});
    await until(() => s.f.err.includes(line));
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry}});
    await until(() => s.f.err.split(line).length - 1 === 2);
  } finally {
    s.end();
    await s.done;
  }
});

// The reviewer's re-check of #236, N1: a unit the runtime may run that ch-local couldn't record -- its load answered in a
// way ch-local can't vouch for, or not answered at all -- is sent an unload when it is no longer wanted, so removing it
// (or turning it off) is never lost; not loaded is done.
for (const [how, first] of [['answered CONTROL_NOT_KNOWN', {ok: false, code: 'CONTROL_NOT_KNOWN', message: 'x'}], ['never answered', null]]) {
  test(`N1: a load ${how}, then the module removed: an unload is sent, and not loaded ends it`, {skip: OWN_SKIP}, async () => {
    let unloads = 0;
    const s = await running({codes: NEW_CODES, timeoutMs: 300, answer: (m) => {
      if (m.type === 'load' && named(m) === 'my-b') return first;
      if (m.type === 'unload' && named(m) === 'my-b') { unloads += 1; return {ok: false, code: 'CONTROL_NOT_LOADED', message: 'my-b is not loaded'}; }
      return {ok: true};
    }});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      const b = placeOwn(s.home, 'my-b');
      const d = placeOwn(s.home, 'my-d');
      writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-d': d.entry}});
      await until(() => s.requests.some((m) => m.type === 'load' && named(m) === 'my-b') && run().loaded['my-d'] != null);
      assert.ok(!('my-b' in run().loaded), 'premise: my-b not recorded as loaded');
      writeOwnRecord(b.where, {v: 1, modules: {'my-d': d.entry}});
      await until(() => unloads >= 1);
      // (done: another apply sends it no unload again)
      const e = placeOwn(s.home, 'my-e');
      writeOwnRecord(b.where, {v: 1, modules: {'my-d': d.entry, 'my-e': e.entry}});
      await until(() => run().loaded['my-e'] != null);
      assert.strictEqual(unloads, 1, 'one unload, its not loaded taken as done');
    } finally {
      s.end();
      await s.done;
    }
  });
}

// (the reviewer's re-check of #236, nit: a code that is no code is said as "failed", never as the runtime sent it)
test('a load refused with a code that is no code: said as failed, the code never shown', async () => {
  const s = await otherRefusedBy({ok: false, code: 'bad \u001b[2J code', message: 'x'});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes('not applied in place ('));
    assert.ok(s.f.err.includes('not applied in place (failed)'), s.f.err.slice(-800));
    assert.ok(!s.f.err.includes('bad '), 'the code is never shown');
  } finally {
    s.end();
    await s.done;
  }
});

// (N4: a unit kept, then unloaded: what was kept of it goes with it -- added again and kept again, the line is said again)
test('N4: a unit kept with no holder known, removed, then added again and kept again: the line said again', {skip: OWN_SKIP}, async () => {
  let firstDir = null;
  let holding = false;
  const s = await running({codes: NEW_CODES, answer: (m) => {
    if (m.type === 'load' && named(m) === 'my-b' && firstDir == null) firstDir = m.dirs['my-b'];
    return m.type === 'load' && named(m) === 'my-b' && holding ? {ok: true, kept: [{name: 'my-b', dir: realDir(firstDir), heldBy: null}]} : {ok: true};
  }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const b = placeOwn(s.home, 'my-b');
    const d = placeOwn(s.home, 'my-d');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-d': d.entry}});
    await until(() => run().loaded['my-b'] === b.tree);
    holding = true;
    const line = 'my-b keeps its earlier code for now: my-b is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-d': d.entry}});
    await until(() => s.f.err.includes(line));
    writeOwnRecord(b.where, {v: 1, modules: {'my-d': d.entry}});
    await until(() => !('my-b' in run().loaded));
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-d': d.entry}});
    await until(() => s.f.err.split(line).length - 1 === 2);
  } finally {
    s.end();
    await s.done;
  }
});

// (N3: two loads never answered -- the first at one add, the second after the module was added again -- then one
// answered loaded-already as asked: what runs may be the first's, so it is adopted at the earliest add not known to have
// failed, and the next apply swaps it to the later add, unasked)
test('N3: two loads never answered, then loaded already: adopted at the earlier add, then swapped to the later one', {skip: OWN_SKIP}, async () => {
  let loads = 0;
  const s = await running({codes: NEW_CODES, timeoutMs: 300, answer: (m) => {
    if (m.type === 'load' && named(m) === 'my-b') {
      loads += 1;
      if (loads <= 2) return null;
      if (loads === 3) return {ok: false, code: 'CONTROL_LOADED_ALREADY', message: 'my-b is loaded already; reload it', modules: heldOf(m)};
    }
    return {ok: true};
  }});
  try {
    const b = placeOwn(s.home, 'my-b');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry}});
    await until(() => loads >= 1);
    // (added again: the same code, a later add; its load is not answered either)
    const again = {...placeOwn(s.home, 'my-b').entry, addedAt: new Date(1000).toISOString()};
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': again}});
    await until(() => loads >= 2);
    // (another apply: the third load, answered loaded already)
    const d = placeOwn(s.home, 'my-d');
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': again, 'my-d': d.entry}});
    await until(() => loads >= 3);
    await until(() => s.requests.some((m) => m.type === 'unload' && named(m) === 'my-b'));
  } finally {
    s.end();
    await s.done;
  }
});

// (the reviewer's re-check of #236, nits: a kept list over 256 entries, or one naming an own copy whose package is
// another module's, is not one ch-local can read -- unconfirmed, never recorded as loaded; and the clash line says an
// own module's trees short)
test('a kept answer over 256 entries, or naming an own copy that holds another package: unconfirmed', {skip: OWN_SKIP}, async () => {
  for (const how of ['long', 'renamed']) {
    let firstDir = null;
    let held = false;
    const s = await running({codes: NEW_CODES, answer: (m) => {
      if (m.type === 'load' && named(m) === 'my-b' && firstDir == null) firstDir = m.dirs['my-b'];
      if (!(m.type === 'load' && named(m) === 'my-b' && held)) return {ok: true};
      const one = {name: 'my-b', dir: realDir(firstDir), heldBy: null};
      return {ok: true, kept: how === 'long' ? Array.from({length: 257}, () => one) : [one]};
    }});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      const b = placeOwn(s.home, 'my-b');
      writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry}});
      await until(() => run().loaded['my-b'] === b.tree);
      if (how === 'renamed') {
        // (the copy's package.json now names another module)
        const pj = path.join(ownTree.copyDir(b.where, 'my-b', b.tree), 'package.json');
        const mode = fs.statSync(path.dirname(pj)).mode;
        fs.chmodSync(path.dirname(pj), 0o755); fs.chmodSync(pj, 0o644);
        fs.writeFileSync(pj, JSON.stringify({name: 'my-x', version: '1.0.0'}));
        fs.chmodSync(pj, 0o444); fs.chmodSync(path.dirname(pj), mode);
      }
      held = true;
      const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
      writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry}});
      await until(() => s.f.err.includes("my-b not loaded in place: the running runtime didn't confirm the reload"));
      assert.ok(run().loaded['my-b'] !== b2.tree, `${how}: never recorded at what was asked`);
    } finally {
      s.end();
      await s.done;
    }
  }
});

test('the clash line says an own module\'s trees short', {skip: OWN_SKIP}, async () => {
  const first = {};
  const s = await running({codes: NEW_CODES, answer: (m) => {
    if (m.type === 'load' && m.dirs != null) for (const n of ['my-b', 'my-x']) if (m.dirs[n] != null && first[n] == null) first[n] = realDir(m.dirs[n]);
    const changed = m.type === 'load' && m.dirs != null && m.dirs['my-b'] != null && first['my-b'] != null && realDir(m.dirs['my-b']) !== first['my-b'];
    if (changed && named(m) === 'my-h') return {ok: true, kept: ['my-b', 'my-x'].map((n) => ({name: n, dir: first[n], heldBy: null}))};
    return {ok: true};
  }});
  try {
    const b = placeOwn(s.home, 'my-b');
    const x = placeOwn(s.home, 'my-x');
    const h = placeOwn(s.home, 'my-h', {calls: ['my-b/toolService.run', 'my-x/toolService.run']});
    const a = placeOwn(s.home, 'my-a', {calls: ['my-h/toolService.run', 'my-b/toolService.run', 'my-x/toolService.run']});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-x': x.entry, 'my-a': a.entry, 'my-h': h.entry}});
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    await until(() => ['my-a', 'my-b', 'my-x', 'my-h'].every((n) => run().loaded[n] != null));
    const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
    const x2 = placeOwn(s.home, 'my-x', {body: '// edited\n'});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-x': x2.entry, 'my-a': a.entry, 'my-h': h.entry}});
    await until(() => s.f.err.includes('my-a not loaded in place: it takes '));
    const line = s.f.err.split('\n').find((l) => l.includes('my-a not loaded in place: it takes '));
    assert.ok(!/[0-9a-f]{13,}/.test(line), line);
    assert.match(line, /it takes my-b [0-9a-f]{12}, which my-h keeps at [0-9a-f]{12} for now/);
  } finally {
    s.end();
    await s.done;
  }
});

// (a load answered ok whose kept this ch-local can't read: not vouched for --
// unconfirmed, never recorded at what was asked)
test('a load answered ok with a kept that can\'t be read: the neutral line, never recorded as loaded', async () => {
  const s = await otherRefusedBy({ok: true, kept: [{name: '@countinghouse/ch-step-redact', version: '0.1.0'}]}, {codes: NEW_CODES});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.f.err.includes(UNCONFIRMED));
    const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run.loaded, TRIAGE_LOADED);
    assert.ok(!s.f.err.includes('ch-pack-other added'), 'no added beside it');
  } finally {
    s.end();
    await s.done;
  }
});

// A reload's kept (countinghouse #665), read as a load's: what it found running outside its units and did not switch,
// by the directory it runs from -- one this ch-local placed, so a different directory is a different version
// (versionOfDir), and one it didn't place is not vouched for.
const REDACT = '@countinghouse/ch-step-redact';
const TRIAGE = '@countinghouse/ch-pack-ci-failure-triage';
const storeDirOf = (home, v) => path.join(home, 'module-store', '@countinghouse', 'ch-step-redact', v);
const triageRun = (s) => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8')).loaded;
test('a reload that kept a part at its earlier version: recorded at what runs, the kept line once (as a load\'s)', async () => {
  let home = null;
  const s = await running({codes: NEW_CODES, answer: (m) => (m.type === 'reload' ? {ok: true, tools: [], kept: [{name: REDACT, dir: realDir(storeDirOf(home, '0.1.0')), heldBy: null}]} : {ok: true})});
  home = s.home;
  try {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    const line = 'ch-pack-ci-failure-triage keeps its earlier code for now: ch-step-redact is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    await until(() => s.f.err.includes(line));
    assert.strictEqual(triageRun(s)[REDACT], '0.1.0', 'recorded at the code that runs');
    assert.strictEqual(s.f.err.split(line).length - 1, 1, s.f.err.slice(-1500));
    assert.ok(!s.f.err.includes('ch-pack-ci-failure-triage updated'), 'the kept line stands alone');
  } finally {
    s.end();
    await s.done;
  }
});

test('a reload whose kept names a directory this ch-local didn\'t place is read as a reload not answered: the same record, the same line; both closures kept from collection', async () => {
  const outcome = async (answer, timeoutMs) => {
    const s = await running({codes: NEW_CODES, answer, timeoutMs});
    try {
      const r2 = release({versions: {[REDACT]: '0.2.0'}});
      assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
      await until(() => /ch-pack-ci-failure-triage[^\n]*not applied in place \(CONTROL_NO_ANSWER\)/.test(s.f.err));
      return {line: s.f.err.match(/[^\n]*ch-pack-ci-failure-triage[^\n]*not applied in place \(CONTROL_NO_ANSWER\)[^\n]*/)[0], loaded: triageRun(s)};
    } finally {
      s.end();
      await s.done;
    }
  };
  const foreign = await outcome((m) => (m.type === 'reload' ? {ok: true, tools: [], kept: [{name: REDACT, dir: path.join(path.parse(process.cwd()).root, 'not-ours', 'ch-step-redact'), heldBy: null}]} : {ok: true}), undefined);
  const silent = await outcome((m) => (m.type === 'reload' ? null : {ok: true}), 300);
  assert.strictEqual(foreign.line, silent.line);
  assert.deepStrictEqual(foreign.loaded, silent.loaded);
  // (recorded at what ran, and the closure asked kept from collection beside it)
  assert.deepStrictEqual([].concat(foreign.loaded[REDACT]).sort(), ['0.1.0', '0.2.0'], JSON.stringify(foreign.loaded));
});

test('a reload answered CONTROL_KEPT_UNKNOWN: sent again shortly, nothing said, and recorded once it goes through', async () => {
  let n = 0;
  const h = handedRetries();
  const s = await running({codes: KEPT_CODES, keptSchedule: h.keptSchedule,
    answer: (m) => (m.type === 'reload' && (n += 1) <= 2 ? {ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'} : {ok: true, tools: [], kept: []})});
  try {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await untilShown(s, () => triageRun(s)[REDACT] === '0.2.0');
    assert.ok(h.retries.length >= 1, `retried by its own retries: ${h.retries.length}`);
    assert.ok(!/not applied in place/.test(s.f.err), s.f.err.slice(-1500));
  } finally {
    s.end();
    await s.done;
  }
});

test('a reload of two units, one of them kept at earlier code: its kept line, and the other unit\'s own notice still said', async () => {
  const STEP = '@countinghouse/ch-step-other';
  let home = null;
  const s = await running({codes: NEW_CODES, answer: (m) => (m.type === 'reload'
    ? {ok: true, tools: [], kept: [{name: STEP, dir: realDir(path.join(home, 'module-store', '@countinghouse', 'ch-step-other', '0.2.0')), heldBy: null}]} : {ok: true})});
  home = s.home;
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    const r2 = release({versions: {[REDACT]: '0.2.0', [STEP]: '0.3.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    const line = 'ch-pack-other keeps its earlier code for now: ch-step-other is still in use in the running runtime, so the change takes effect at the next start; restart your client';
    await until(() => s.f.err.includes(line));
    const reloads = s.requests.filter((m) => m.type === 'reload');
    assert.deepStrictEqual(reloads[0].names.slice().sort(), [TRIAGE, '@countinghouse/ch-pack-other']);
    await until(() => s.f.err.includes('ch-pack-ci-failure-triage updated'));
    assert.ok(!s.f.err.includes('ch-pack-other updated'), 'the kept unit\'s line stands alone');
    assert.strictEqual(triageRun(s)[STEP], '0.2.0', 'recorded at the code that runs');
  } finally {
    s.end();
    await s.done;
  }
});

test('a reload answered CONTROL_KEPT_UNKNOWN, then busy every time: each answer a try, the not-applied line once its tries are used', async () => {
  let n = 0;
  const h = handedRetries();
  const s = await running({codes: KEPT_CODES, keptSchedule: h.keptSchedule,
    answer: (m) => (m.type !== 'reload' ? {ok: true} : (n += 1) === 1 ? {ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'} : {ok: false, code: 'CONTROL_BUSY', message: 'busy'})});
  try {
    const r2 = release({versions: {[REDACT]: '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await untilShown(s, () => /ch-pack-ci-failure-triage[^\n]*not applied in place \(CONTROL_BUSY\)/.test(s.f.err));
    assert.ok(h.retries.length <= 5, `its own retries, bounded: ${h.retries.length}`);
    const settled = h.retries.length;
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(h.retries.length, settled, 'no retry after the last');
  } finally {
    s.end();
    await s.done;
  }
});

test('a load answered CONTROL_KEPT_UNKNOWN, then busy every time: each answer a try, the not-applied line once its tries are used', async () => {
  let n = 0;
  const h = handedRetries();
  const s = await otherRefusedBy(null, {codes: KEPT_CODES, keptSchedule: h.keptSchedule,
    answer: (m) => (m.type === 'load' && m.name === '@countinghouse/ch-pack-other' ? ((n += 1) === 1 ? {ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'} : {ok: false, code: 'CONTROL_BUSY', message: 'busy'}) : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await untilShown(s, () => /ch-pack-other[^\n]*not applied in place \(CONTROL_BUSY\)/.test(s.f.err));
    assert.ok(h.retries.length <= 5, `its own retries, bounded: ${h.retries.length}`);
    const settled = h.retries.length;
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(h.retries.length, settled, 'no retry after the last');
  } finally {
    s.end();
    await s.done;
  }
});
