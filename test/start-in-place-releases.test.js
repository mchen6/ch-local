'use strict';
require('./tmp-dirs');
// Packs in place: a module the runtime stops or refuses to load, and a home
// upgraded or rolled back under a running start.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack} = require('../lib/packs-command');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm} = require('./install-helpers');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');
const {said, cmd, editRecord, ACCESS, GH_ORIGIN, STORED, bindAccess, until, NOTICE_MAX, running, notices,
  toldAs, loadsPack, SCENARIO, settled, otherRelease, stale, UPGRADED, NEW_CODES} = require('./in-place-helpers');

// module-stopped (#413 section 7.3; L2a): the runtime stopped a top-level
// module for good. Out of what is loaded and of run.json's loaded, recorded
// as stopped, told once, never loaded again in this start unless its active
// version changes; a fresh start tries it again (the Reviewer on L2a).
const STOPPED = 'ch-pack-ci-failure-triage stopped (MODULE_SUSPENDED); restart your client';
test('module-stopped: dropped, recorded in run.json, told once; not loaded again until its version changes', async () => {
  const s = await running();
  try {
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => notices(s).some(([, t]) => t === STOPPED));
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run().stopped, {[SCENARIO]: 'MODULE_SUSPENDED'});
    assert.deepStrictEqual(run().loaded, {});
    assert.ok(s.history().some((h) => h.module === SCENARIO && h.change === 'stopped' && h.when === 'restart'));
    // told again: said once only
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
    // another change: not loaded again at the same version
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === SCENARIO), 'not loaded again');
    assert.strictEqual(notices(s).filter(([, t]) => t === STOPPED).length, 1);
    // a new version of it: loaded again, and no longer stopped
    const r2 = release({versions: {[SCENARIO]: '0.1.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === SCENARIO));
    // run.json is written once the load is answered: wait on that write
    // (the stopped entry goes in an earlier one; CI's macOS and Windows
    // legs read between the two)
    await until(() => run().loaded[SCENARIO] === '0.1.1');
    assert.deepStrictEqual(run().stopped, {});
  } finally {
    s.end();
    await s.done;
  }
});

test('module-stopped at start (its plan refused): never loaded in place; a fresh start tries it again', async () => {
  const s = await running();
  s.ask({type: 'module-stopped', name: SCENARIO, code: 'TOOL_NAME_TAKEN', when: 'start'});
  await until(() => notices(s).some(([, t]) => t === 'ch-pack-ci-failure-triage is not loaded: its load failed (TOOL_NAME_TAKEN); restart your client to try it again'));
  assert.ok(s.history().some((h) => h.module === SCENARIO && h.change === 'stopped' && h.when === 'start'));
  fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
  await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
  assert.ok(!s.requests.some((m) => m.type === 'load'), 'not loaded in place');
  s.end();
  await s.done;
  // the client restarts: a fresh start, nothing stopped, the module loaded
  const again = await running({home: s.home});
  try {
    const loads = again.args().flatMap((a, i) => (again.args()[i - 1] === '--loadModule' ? [JSON.parse(fs.readFileSync(path.join(a, 'package.json'), 'utf8')).name] : []));
    assert.deepStrictEqual(loads, [SCENARIO]);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(again.runDir(), 'run.json'), 'utf8')).stopped, {});
  } finally {
    again.end();
    await again.done;
  }
});

// A module whose load failed at the runtime's start carries the runtime's own
// sentence (reason): said in the notice and kept in run.json for status, the
// part that failed named; one of another shape is not shown, and the code is
// said instead.
test('module-stopped at start with the runtime\'s sentence: the notice and run.json say why, the failed part named', async () => {
  const FAILED = 'handlers/svc/run.js: its load stopped (SyntaxError)';
  const PART = '@countinghouse/ch-step-dedupe';
  const CASES = [
    [`Module load failed: ${SCENARIO} ${FAILED}`, FAILED, {module: SCENARIO, why: FAILED}],
    [`Module load failed: ${PART} ${FAILED}`, `ch-step-dedupe ${FAILED}`, {module: PART, why: FAILED}],
    // (the runtime's own words where the error has no code)
    [`Module load failed: ${SCENARIO} api.json could not be read (not JSON)`, 'api.json could not be read (not JSON)', {module: SCENARIO, why: 'api.json could not be read (not JSON)'}],
    [`Module load failed: ${PART} its load stopped (no error code)`, 'ch-step-dedupe its load stopped (no error code)', {module: PART, why: 'its load stopped (no error code)'}],
    [undefined, 'its load failed (LOAD_MODULE_FAIL)', {}],
    // (of another shape, or longer than the runtime sends: the code)
    ['another sentence', 'its load failed (LOAD_MODULE_FAIL)', {}],
    [`Module load failed: ${SCENARIO} two\nlines`, 'its load failed (LOAD_MODULE_FAIL)', {}],
    [`Module load failed: ${SCENARIO} ${FAILED}; run another command`, 'its load failed (LOAD_MODULE_FAIL)', {}],
    [`Module load failed: ${SCENARIO} handlers/svc/a b.js: its load stopped (SyntaxError)`, 'its load failed (LOAD_MODULE_FAIL)', {}],
    [`Module load failed: No Name ${FAILED}`, 'its load failed (LOAD_MODULE_FAIL)', {}],
    [`Module load failed: ${SCENARIO} ${'x'.repeat(500)}`, 'its load failed (LOAD_MODULE_FAIL)', {}],
    [{text: FAILED}, 'its load failed (LOAD_MODULE_FAIL)', {}]
  ];
  for (const [reason, why, kept] of CASES) {
    const s = await running();
    try {
      s.ask({type: 'module-stopped', name: SCENARIO, code: 'LOAD_MODULE_FAIL', when: 'start', reason});
      const said = `ch-pack-ci-failure-triage is not loaded: ${why}; restart your client to try it again`;
      await until(() => notices(s).some(([, t]) => t === said));
      const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      assert.deepStrictEqual(run.stopped, {[SCENARIO]: 'LOAD_MODULE_FAIL'});
      assert.deepStrictEqual(run.notLoaded, {[SCENARIO]: {code: 'LOAD_MODULE_FAIL', ...kept}});
      assert.ok(s.history().some((h) => h.module === SCENARIO && h.change === 'stopped' && h.when === 'start' && h.notice === said));
    } finally {
      s.end();
      await s.done;
    }
  }
});

test('a pack that failed at the start stays so in run.json until a load of it lands: a new version refused in place says its own reason', async () => {
  const FAILED = 'handlers/svc/run.js: its load stopped (SyntaxError)';
  let next = {ok: false, code: 'LOAD_MODULE_FAIL', message: `Module load failed: ${SCENARIO} api.json could not be read (not JSON)`};
  const s = await running({answer: (m) => (m.type === 'load' ? next : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'LOAD_MODULE_FAIL', when: 'start', reason: `Module load failed: ${SCENARIO} ${FAILED}`});
    await until(() => (run().notLoaded || {})[SCENARIO] != null);
    const to = async (version) => {
      const r = release({versions: {[SCENARIO]: version}});
      assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, s.cmd(), r.allow), 0);
    };
    await to('0.1.1');
    await until(() => run().notLoaded[SCENARIO] != null && run().notLoaded[SCENARIO].why !== FAILED);
    assert.deepStrictEqual(run().notLoaded, {[SCENARIO]: {code: 'LOAD_MODULE_FAIL', module: SCENARIO, why: 'api.json could not be read (not JSON)'}});
    next = {ok: true};
    await to('0.1.2');
    await until(() => run().loaded[SCENARIO] === '0.1.2');
    assert.deepStrictEqual(run().notLoaded, {});
  } finally {
    s.end();
    await s.done;
  }
});

test('a pack added while running whose first load is refused: run.json says it is not loaded, and why; one the runtime did not take, or did not answer, says nothing', async () => {
  const OTHER = '@countinghouse/ch-pack-other';
  const WHY = 'api.json could not be read (not JSON)';
  const CASES = [
    [{ok: false, code: 'LOAD_MODULE_FAIL', message: `Module load failed: ${OTHER} ${WHY}`}, {[OTHER]: {code: 'LOAD_MODULE_FAIL', module: OTHER, why: WHY}}],
    [{ok: false, code: 'TOOL_NAME_TAKEN', message: 'another sentence'}, {[OTHER]: {code: 'TOOL_NAME_TAKEN'}}],
    [{ok: false, code: 'CONTROL_NO_ANSWER'}, {}],
    [{ok: false, code: 'CONTROL_BUSY'}, {}]
  ];
  for (const [answer, expected] of CASES) {
    const s = await running({answer: (m) => (m.type === 'load' ? answer : {ok: true})});
    try {
      assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
      await until(() => s.history().some((h) => h.module === OTHER && h.problem != null));
      // (a later change applied: what the load left in run.json is final)
      await settled(s);
      const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      assert.deepStrictEqual(run.notLoaded || {}, expected, answer.code);
    } finally {
      s.end();
      await s.done;
    }
  }
});

// (two answers of a runtime that speaks the codes mean it loaded nothing and changed nothing: the reason stays)
test('a pack that is not loaded keeps its reason when the runtime is busy with another operation or still unloading a part', async () => {
  for (const code of ['CONTROL_OPERATION_UNDER_WAY', 'CONTROL_STILL_UNLOADING']) {
    const s = await running({codes: NEW_CODES, answer: (m) => (m.type === 'load' ? {ok: false, code, message: 'x'} : {ok: true})});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      s.ask({type: 'module-stopped', name: SCENARIO, code: 'LOAD_MODULE_FAIL', when: 'start'});
      await until(() => (run().notLoaded || {})[SCENARIO] != null);
      const r = release({versions: {[SCENARIO]: '0.1.1'}});
      assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, s.cmd(), r.allow), 0);
      await until(() => s.history().some((h) => h.module === SCENARIO && h.problem != null));
      await settled(s);
      assert.deepStrictEqual(run().notLoaded, {[SCENARIO]: {code: 'LOAD_MODULE_FAIL'}}, code);
    } finally {
      s.end();
      await s.done;
    }
  }
});

test('a new version refused while the earlier one runs: run.json does not say the pack is not loaded', async () => {
  const s = await running({answer: (m) => (m.type === 'reload' || m.type === 'load' ? {ok: false, code: 'LOAD_MODULE_FAIL', message: `Module load failed: ${SCENARIO} its load stopped (Error)`} : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const was = run().loaded[SCENARIO];
    const r = release({versions: {[SCENARIO]: '0.1.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, s.cmd(), r.allow), 0);
    await until(() => s.history().some((h) => h.module === SCENARIO && h.problem != null));
    await settled(s);
    assert.strictEqual(run().loaded[SCENARIO], was);
    assert.deepStrictEqual(run().notLoaded || {}, {});
  } finally {
    s.end();
    await s.done;
  }
});

// (the runtime cuts a notice at 200 characters: what to do is never what goes)
test('a load that failed at the start, its sentence long: the notice is cut in the sentence, what to do whole', async () => {
  const FAILED = `handlers/${'s'.repeat(100)}/${'a'.repeat(100)}.js: its load stopped (SyntaxError)`;
  for (const shared of [false, true]) {
    const s = await running({shared, deep: true});
    try {
      s.ask({type: 'module-stopped', name: SCENARIO, code: 'LOAD_MODULE_FAIL', when: 'start', reason: `Module load failed: ${SCENARIO} ${FAILED}`});
      const act = shared ? `run \`${chLocal(layout({COUNTINGHOUSE_HOME: s.home}), 'restart')}\` to try it again` : 'restart your client to try it again';
      await until(() => notices(s).some(([, t]) => t.startsWith('ch-pack-ci-failure-triage') && t.endsWith(act)));
      const told = notices(s).map(([, t]) => t).find((t) => t.endsWith(act));
      assert.ok([...told].length <= 200, told);
      // (the history keeps the whole sentence)
      assert.ok(s.history().some((h) => h.change === 'stopped' && h.notice === `ch-pack-ci-failure-triage is not loaded: ${FAILED}; ${act}`));
    } finally {
      s.end();
      await s.done;
    }
  }
});

test('module-stopped at a restart: stopped, whatever else it carries', async () => {
  const s = await running();
  try {
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart', reason: `Module load failed: ${SCENARIO} its load stopped (Error)`});
    await until(() => notices(s).some(([, t]) => t === STOPPED));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8')).notLoaded, {});
  } finally {
    s.end();
    await s.done;
  }
});

// A record of another release (#413 section 9.8; L2a): a start running from
// the release before judges nothing by its own pins. It keeps what it
// loaded; unloads what the record withdrew or moved back, with the modules
// that call it; still unloads what is turned off or removed; loads and
// reloads nothing, and says so once.
test('another release\'s record: a module moved up is not reloaded, a new one not loaded; said once', async () => {
  const s = await running();
  try {
    stale(s);
    const r2 = otherRelease({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.f.err.includes(UPGRADED(s.home)));
    assert.strictEqual(await addPack({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.deepStrictEqual(s.requests.filter((m) => ['load', 'reload', 'unload'].includes(m.type)), [], 'nothing loaded or reloaded');
    assert.strictEqual(s.f.err.split(UPGRADED(s.home)).length - 1, 1, 'said once');
    assert.ok(s.history().some((h) => h.change === 'release changed' && h.notice === UPGRADED(s.home)));
  } finally {
    s.end();
    await s.done;
  }
});

test('another release\'s record: a module moved back is stopped with its callers; one turned off is still unloaded', async () => {
  const s = await running();
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    // the release just installed pins ch-access-github lower than this start loaded
    stale(s);
    const r2 = otherRelease({versions: {'@countinghouse/ch-access-github': '0.0.9'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    const back = 'ch-access-github was moved back to 0.0.9 by the release just installed; it is stopped here until this client restarts; ch-pack-ci-failure-triage calls it and is stopped with it';
    // the notice rides on the unload, once (the high review of L2a, 7)
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === SCENARIO && m.notice === back));
    assert.ok(!notices(s).some(([, t]) => t === back), 'not told a second time');
    // ch-pack-other does not call it: kept
    assert.ok(!s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    // turned off: still unloaded under the other release's record
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': false}}));
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other' && m.notice === 'ch-pack-other turned off'));
    assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === SCENARIO), 'the older version waits for the next start');
  } finally {
    s.end();
    await s.done;
  }
});

// the reviewer's high on #106, 4: under another release's record, a pack
// turned off is still unloaded, and the held-back file says so (it followed
// the unloads only outside a frozen home before)
test('another release\'s record: a pack turned off is unloaded, and the held-back file names it', async () => {
  const s = await running();
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    stale(s);
    const r2 = otherRelease({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.f.err.includes(UPGRADED(s.home)));
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': false}}));
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules, [{name: '@countinghouse/ch-pack-other', reason: 'off'}]);
  } finally {
    s.end();
    await s.done;
  }
});

// the reviewer's high on #106, 4: the file follows what ended up loaded. A
// module the runtime stopped is named stopped until another version loads;
// a pack wanted but not loaded in place (here: added under another
// release's record) is named restart
test('the held-back file names a stopped module stopped, until a new version loads', async () => {
  const s = await running();
  try {
    await until(() => s.args() != null);
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    const held = () => JSON.parse(fs.readFileSync(file, 'utf8')).modules;
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
    assert.deepStrictEqual(held(), [{name: SCENARIO, reason: 'stopped'}]);
    const r2 = release({versions: {[SCENARIO]: '0.1.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length === 2);
    assert.deepStrictEqual(held(), []);
  } finally {
    s.end();
    await s.done;
  }
});

test('another release\'s record: a pack added is not loaded in place, and the held-back file names it restart', async () => {
  const s = await running();
  try {
    stale(s);
    const r2 = otherRelease({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.f.err.includes(UPGRADED(s.home)));
    assert.strictEqual(await addPack({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules, [{name: '@countinghouse/ch-pack-other', reason: 'restart'}]);
    assert.ok(!s.requests.some((m) => m.type === 'load'), 'nothing loaded');
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of L2a, 3: a module without its credential is told in
// start's words, once, by start and the applier together (L5a: the
// credential is the called module's own, in the store)
test('a pack whose module has no credential stored is told once, in start\'s words, through a later change', async () => {
  const s = await running({bound: null});
  try {
    const line = `not loading ch-pack-ci-failure-triage: it calls ch-access-github, which needs a credential: run \`${said(s.home, 'credentials add ch-access-github')}\``;
    await until(() => notices(s).some(([, t]) => t === toldAs(line)));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.strictEqual(notices(s).filter(([, t]) => t.endsWith("credentials add ch-access-github`")).length, 1, JSON.stringify(notices(s)));
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a, 5, and its medium review, 7: a stop of a module
// this start never asked to run is kept at the version the record names
// then; with the record unreadable, until its content changes (an install
// after the stop), never by a timestamp's tick
test('module-stopped for a module never asked to run: kept out at the record\'s version until another is installed', async () => {
  const s = await running();
  try {
    const settings = path.join(s.home, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({version: 1, values: {'pack.other': false}}));
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    s.ask({type: 'module-stopped', name: '@countinghouse/ch-pack-other', code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.change === 'stopped'));
    // turned on: still out at 0.3.0
    await settled(s, {requestTimeout: 20000});
    assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'), 'kept out');
    // another version installed: loads
    const r2 = release({versions: {'@countinghouse/ch-pack-other': '0.3.1'}});
    assert.strictEqual(await install({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  } finally {
    s.end();
    await s.done;
  }
});

test('module-stopped while the record cannot be read: kept out at the last record read; a rewrite leaving it as it was keeps it out; another version loads', async () => {
  const s = await running();
  try {
    const settings = path.join(s.home, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({version: 1, values: {'pack.other': false}}));
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    // the apply after add-pack has read the record (other at 0.3.0)
    await settled(s, {'pack.other': false});
    const file = path.join(s.home, 'modules.json');
    const good = fs.readFileSync(file);
    fs.writeFileSync(file, '{');
    s.ask({type: 'module-stopped', name: '@countinghouse/ch-pack-other', code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.change === 'stopped'));
    // a failed read, then the record rewritten as it was, other turned on:
    // still out (the high review of L2a's medium round, 7)
    fs.writeFileSync(file, good);
    await settled(s);
    assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'), 'kept out');
    // another version installed: loads
    const r2 = release({versions: {'@countinghouse/ch-pack-other': '0.3.1'}});
    assert.strictEqual(await install({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a, 2: under another release's record a withdrawn
// module is unloaded as any withdrawn one is: tried twice, then "restart
// now", told once
test('another release\'s record: a withdrawn module refused twice is told "restart now" once', async () => {
  const s = await running({answer: (m) => (m.type === 'unload' ? {ok: false, code: 'CONTROL_BUSY'} : {ok: true})});
  try {
    stale(s);
    editRecord(s.home, (r) => ({...r, release: {version: '9.9.9', security: null}}), {release: {packs: {}}});
    await until(() => s.requests.filter((m) => m.type === 'unload' && m.name === SCENARIO).length === 2);
    await until(() => notices(s).some(([, t]) => /could not be stopped in place: restart your client now/.test(t)));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    await until(() => s.requests.filter((m) => m.type === 'unload' && m.name === SCENARIO).length >= 4);
    assert.strictEqual(notices(s).filter(([, t]) => /could not be stopped in place/.test(t)).length, 1);
    assert.ok(s.requests.some((m) => m.type === 'unload' && m.notice === 'module ch-pack-ci-failure-triage was withdrawn in the release just installed and is no longer served'));
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a, 6: a module still installed but no longer a
// pack's top-level module is never said to be removed
test('a loaded module that is no longer a pack\'s top-level module is unloaded as such, not as removed', async () => {
  const s = await running();
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    editRecord(s.home, (r) => {
      const {other, ...packs} = r.packs;
      return {...r, packs: {...packs, 'ci-failure-triage': {...packs['ci-failure-triage'], modules: {...packs['ci-failure-triage'].modules, ...other.modules}}}};
    });
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    const un = s.requests.find((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other');
    assert.strictEqual(un.notice, 'ch-pack-other unloaded: it is no longer a pack\'s top-level module');
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a, 4: a module stopped after a reload it crashed on
// is recorded at what it was asked to run, so it is never loaded again at
// that version in this start (no crash loop)
test('module-stopped after a refused reload: kept out at the version it was asked to run', async () => {
  const s = await running({answer: (m) => (m.type === 'reload' ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  try {
    const r2 = release({versions: {[SCENARIO]: '0.1.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'reload' && m.names.includes(SCENARIO)));
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => notices(s).some(([, t]) => t === STOPPED));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await settled(s, {requestTimeout: 20000});
    assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === SCENARIO), 'not loaded again at 0.1.1');
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the high round, 2: a reload the channel refused
// (busy) never ran, so a later stop of the old version is recorded at the
// old closure, and the new one loads at the next apply
test('module-stopped after a reload the channel refused: recorded at what ran, and the new version loads', async () => {
  let busy = true;
  const s = await running({answer: (m) => (m.type === 'reload' && busy ? {ok: false, code: 'CONTROL_BUSY'} : {ok: true})});
  try {
    const r2 = release({versions: {[SCENARIO]: '0.1.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'reload' && m.names.includes(SCENARIO)));
    busy = false;
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => notices(s).some(([, t]) => t === STOPPED));
    await settled(s);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === SCENARIO && m.dirs[SCENARIO].endsWith('0.1.1')));
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the high round, 4: under another release's record,
// a module no longer a pack's top-level module is still unloaded
test('another release\'s record: a module no longer a pack\'s top-level module is unloaded', async () => {
  const s = await running();
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    stale(s);
    editRecord(s.home, (r) => {
      const {other, ...packs} = r.packs;
      return {...r, release: {version: '9.9.9', security: null}, packs: {...packs, 'ci-failure-triage': {...packs['ci-failure-triage'], modules: {...packs['ci-failure-triage'].modules, ...other.modules}}}};
    });
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other' && m.notice === 'ch-pack-other unloaded: it is no longer a pack\'s top-level module'));
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the high round, 5: a caller stopped with a withdrawn
// part names the part and the release that withdrew it
test('another release\'s record: a caller of a withdrawn part refused twice names the part and the release just installed', async () => {
  const s = await running({answer: (m) => (m.type === 'unload' ? {ok: false, code: 'CONTROL_BUSY'} : {ok: true})});
  try {
    stale(s);
    editRecord(s.home, (r) => ({...r, release: {version: '9.9.9', security: null}}),
      {release: {packs: {'ci-failure-triage': {packages: [SCENARIO, '@countinghouse/ch-step-redact']}}}});
    await until(() => notices(s).some(([, t]) => /could not be stopped in place/.test(t)));
    assert.ok(notices(s).some(([, t]) => t === 'module ch-access-github was withdrawn in the release just installed, and ch-pack-ci-failure-triage, which calls it, could not be stopped in place: restart your client now to stop it'), JSON.stringify(notices(s)));
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a's medium round, 1: no answer (or a runtime gone)
// may follow a reload the runtime took and runs, so the new closure stands
test('module-stopped after a reload that got no answer: kept out at the new closure', async () => {
  const s = await running({answer: (m) => (m.type === 'reload' ? {ok: false, code: 'CONTROL_NO_ANSWER'} : {ok: true})});
  try {
    const r2 = release({versions: {[SCENARIO]: '0.1.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'reload' && m.names.includes(SCENARIO)));
    s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => notices(s).some(([, t]) => t === STOPPED));
    await settled(s);
    assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === SCENARIO), 'not loaded again at 0.1.1');
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a's medium round, 4 and 5: an older record is judged
// by this ch-local's pins and "run ch-local install" is said once, never
// "rolled back" or "restart"
test('a record older than this ch-local, while running: judged by this release, "run ch-local install" said once', async () => {
  const s = await running();
  try {
    editRecord(s.home, (r) => ({...r, release: {version: '0.0.1', security: null}}));
    const line = `this home's record is not this ch-local's release; run \`${said(s.home, 'install --pack ci-failure-triage')}\` to bring the home to ${require('../lib/allowlist').ALLOWLIST.release.version}`;
    await until(() => notices(s).some(([, t]) => t === toldAs(line)));
    // not frozen: a pack added loads
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    assert.strictEqual(notices(s).filter(([, t]) => t === toldAs(line)).length, 1);
    assert.ok(!/rolled back|upgraded to/.test(s.f.err), s.f.err);
  } finally {
    s.end();
    await s.done;
  }
});

// the high review of L2a's medium round, 6: under a newer record, a caller
// whose callee went for a reason no pins decide is unloaded with it
test('another release\'s record: a caller whose callee is turned off is unloaded too', async () => {
  const home = tmp('ch-home-');
  const r = release({extra: {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact', 'ch-pack-other/otherService.go']}}}});
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  // a call into a pack not installed is refused, naming what to install
  // first (the Reviewer's ruling on L5b: release 1 needs the callee's pack
  // installed; the description check reads no tarball it does not place)
  const refused = cmd();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, refused, r.allow), 1);
  assert.match(refused.err, /@countinghouse\/ch-pack-ci-failure-triage calls @countinghouse\/ch-pack-other, from pack other, which isn't installed; install other first; nothing was installed/);
  assert.ok(!/does not match/.test(refused.err), refused.err);
  // (other first: the scenario calls ch-pack-other)
  assert.strictEqual(await install({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  assert.strictEqual(await addPack({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  bindAccess(home);
  const s = await running({home});
  try {
    assert.ok(loadsPack(s), 'ci-failure-triage loads with other installed');
    stale(s);
    editRecord(home, (rec) => ({...rec, release: {version: '9.9.9', security: null}}));
    await settled(s, {'pack.other': false});
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === SCENARIO));
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the high round, 1: under a newer record, a caller
// whose callee is no longer installed goes with it (the callee removed)
test('another release\'s record: a caller whose callee is no longer installed is unloaded too', async () => {
  const home = tmp('ch-home-');
  const r = release({extra: {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact', 'ch-pack-other/otherService.go']}}}});
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  // (other first: the scenario calls ch-pack-other)
  assert.strictEqual(await install({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  assert.strictEqual(await addPack({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  bindAccess(home);
  const s = await running({home});
  try {
    assert.ok(loadsPack(s));
    stale(s);
    editRecord(home, (rec) => { const {other, ...packs} = rec.packs; return {...rec, release: {version: '9.9.9', security: null}, packs}; });
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === SCENARIO));
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the high round, 2: a module unloaded with its reason
// is never told that reason again once it is no longer loaded
test('a module unloaded for a reason is not told it again at the next apply', async () => {
  const s = await running();
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    // its files go missing: unloaded, with the reason on the unload
    fs.rmSync(path.join(s.home, 'module-store', '@countinghouse', 'ch-pack-other', '0.3.0.json'));
    await settled(s);
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other' && /its files are missing/.test(m.notice)));
    await settled(s);
    assert.ok(!notices(s).some(([, t]) => /^not loading ch-pack-other/.test(t)), JSON.stringify(notices(s)));
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the high round, 5: one ordering in the notices too,
// prereleases included
test('a reload to a prerelease of the version loaded says "rolled back"', async () => {
  const s = await running();
  try {
    const r2 = release({versions: {[SCENARIO]: '0.1.0-rc.1'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'reload' && m.notice === 'ch-pack-ci-failure-triage rolled back 0.1.0 → 0.1.0-rc.1'));
  } finally {
    s.end();
    await s.done;
  }
});

// the Reviewer on L2a: a release rollback under a running process makes it
// stale; frozen, it says so once and never unloads what the rollback
// brought back as pin mismatches
test('a home rolled back under a running start: "ch-local in this home is now <v> (rolled back)", once; nothing unloaded as a pin mismatch', async () => {
  const s = await running();
  try {
    // this process is the later release; the home's ch-local is the earlier
    s.f.selfVersion = '0.2.1';
    editRecord(s.home, (r) => ({...r, release: {version: '0.0.1', security: null}}));
    const line = 'ch-local in this home is now 0.2.0 (rolled back); restart your client to use it';
    await until(() => notices(s).some(([, t]) => t === line));
    await settled(s);
    assert.strictEqual(notices(s).filter(([, t]) => t === line).length, 1);
    assert.ok(!s.requests.some((m) => m.type === 'unload'), JSON.stringify(s.requests.filter((m) => m.type === 'unload')));
    assert.ok(!notices(s).some(([, t]) => new RegExp(`this release pins|run \`${cmd(s.home, 'install')}\``).test(t)));
  } finally {
    s.end();
    await s.done;
  }
});

// the medium review of the refinement, 4 and 9: a rollback under a running
// start stops the modules it moved back, naming the rollback, not an install
test('a home rolled back under a running start: a module moved back is stopped "by the rollback just made"', async () => {
  const s = await running();
  try {
    s.f.selfVersion = '0.2.1';
    editRecord(s.home, (r) => ({...r, release: {version: '0.0.1', security: null},
      packs: {...r.packs, 'ci-failure-triage': {...r.packs['ci-failure-triage'], modules: {...r.packs['ci-failure-triage'].modules, '@countinghouse/ch-step-redact': '0.0.9'}}}}));
    const back = 'ch-step-redact was moved back to 0.0.9 by the rollback just made; it is stopped here until this client restarts; ch-pack-ci-failure-triage calls it and is stopped with it';
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === SCENARIO && m.notice === back));
  } finally {
    s.end();
    await s.done;
  }
});

// (its key changed, so it is unloaded, and then removed before a restart: the
// line that says it is not loaded names the command, which is never cut)
test('shared mode: a held-back module\'s line keeps its command whole, with a long launcher path', async () => {
  const s = await running({shared: true, deep: 'long'});
  try {
    await until(() => s.args() != null);
    require('../lib/credential-store').bind(s.home, ACCESS, 'GITHUB_TOKEN', {origin: GH_ORIGIN, source: 'stored', value: `${STORED}-another`}, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.requests.some((m) => m.type === 'unload'));
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    const line = () => notices(s).map(([, t]) => t).find((t) => /^not loading .*credential removed|credentials add ch-access-github/.test(t));
    await until(() => line() != null);
    // (a runner's temp home can make the command alone longer than the cut: the
    // line then names none, never part of one)
    assert.ok([...line()].length <= NOTICE_MAX, `${[...line()].length}: ${line()}`);
    assert.ok(/`node "[^"]+ch-local\.js" credentials add ch-access-github`$/.test(line()) || !line().includes('`'), line());
  } finally {
    s.end();
    await s.done;
  }
});
