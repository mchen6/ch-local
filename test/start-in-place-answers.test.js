'use strict';
require('./tmp-dirs');
// Packs in place: credentials and modules changed while a start runs, the
// held-back list, the user's own modules, and what a runtime's answers mean.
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
const {said, named, ACCESS, GH_ORIGIN, STORED, bindAccess, TRIAGE_LOADED, until, NOTICE_MAX, running,
  ceilingReader, notices, sentAs, withOtherOff, moduleMessageProblem, holdsToTheVectors, toldAs, loadsPack,
  SCENARIO, settled, otherRelease, stale, NEW_CODES} = require('./in-place-helpers');

// #413 section 6.4; the /code-review medium on L5a, 5: a binding removed
// while running unloads its module and its callers, told in the state's own
// words, once
test('a credential removed while running unloads the callers of its module, said as removed, once', async () => {
  const s = await running();
  try {
    await until(() => s.args() != null);
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    const line = 'ch-pack-ci-failure-triage unloaded: it calls ch-access-github, which has had its credential removed: add the key it started with again, or another and restart your client';
    await until(() => s.requests.some((m) => m.type === 'unload' && named(m) === '@countinghouse/ch-pack-ci-failure-triage' && m.notice === line));
    // a later change sends no second unload
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.strictEqual(s.requests.filter((m) => m.type === 'unload').length, 1, JSON.stringify(s.requests));
    assert.strictEqual(s.history().filter((h) => h.notice === line).length, 1);
  } finally {
    s.end();
    await s.done;
  }
});

// A-firstrun d1 (countinghouse #490): what is held back changes while
// running; the file is rewritten and the runtime asked to read it again,
// once per change, so its overview says what start would now
test('a credential removed while running: the held-back file names the pack and why, and the runtime is asked to read it again, once', async () => {
  const s = await running();
  try {
    await until(() => s.args() != null);
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules, [], 'everything loaded at start');
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules,
      [{name: '@countinghouse/ch-pack-ci-failure-triage', reason: 'calls', root: 'credential', via: '@countinghouse/ch-access-github'}]);
    // a later change that holds back nothing new sends no second reread
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.strictEqual(s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length, 1, JSON.stringify(s.requests));
  } finally {
    s.end();
    await s.done;
  }
});

// the reviewer's high on #106, 1: an applier ends with its start. A held-back
// reread that keeps failing leaves a retry armed; after start ends nothing
// is applied again (no request, no history line, nothing said)
test('the applier ends with start: a pending held-back retry never runs after it', async () => {
  const busy = (m) => (m.type === 'reread' && m.what === 'held-back' ? {ok: false, code: 'CONTROL_BUSY'} : {ok: true});
  const s = await running({answer: busy});
  await until(() => s.args() != null);
  require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
  await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
  s.end();
  await s.done;
  const [requests, history, said] = [s.requests.length, s.history().length, s.f.err.length];
  // (a stop the runtime reports as it ends is not recorded or said either:
  // the medium on round 1, 2)
  s.ask({type: 'module-stopped', name: SCENARIO, code: 'MODULE_SUSPENDED', when: 'restart'});
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepStrictEqual([s.requests.length, s.history().length, s.f.err.length], [requests, history, said], 'nothing after start ended');
});

// the medium on #106's round 1, 1: CONTROL_FAILED is any failed read (a
// passing one on Windows too), so it is tried again
test('a held-back list whose read failed is sent again, and taken', async () => {
  let failed = 0;
  const once = (m) => (m.type === 'reread' && m.what === 'held-back' && failed++ === 0 ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true});
  const s = await running({answer: once});
  try {
    await until(() => s.args() != null);
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length === 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length, 2, 'taken the second time: no third');
  } finally {
    s.end();
    await s.done;
  }
});

// the reviewer's round 2 on #106, 1 and 2: a retry sends only the reread
// (never a whole apply, which would send a refused load again and say it
// again), and a reread that keeps failing is given up after 5 tries, said
// once, until what is held back changes
test('a failing held-back reread is retried alone, 5 times at most, then given up until the list changes', async () => {
  const s = await running({heldRetryMs: 20, answer: (m) => (m.type === 'reread' && m.what === 'held-back' ? {ok: false, code: 'CONTROL_FAILED'} : m.type === 'load' ? {ok: false, code: 'MODULE_INVALID'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null));
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    const rereads = () => s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length;
    // (any apply sends the pending load again, as every change does, and a
    // file watcher may fire twice for one change -- Windows did, a third
    // load in CI. A retry that ran an apply, as round 1's did, would send
    // one per retry: four. So the loads after the first reread are fewer
    // than the retries.)
    await until(() => rereads() >= 1);
    const loads = s.requests.filter((m) => m.type === 'load').length;
    const lines = s.history().filter((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null).length;
    await until(() => s.f.err.includes('the runtime did not take the held-back list after 5 tries (CONTROL_FAILED)'));
    // (given up: a later apply finds the text given up and sends no reread,
    // so the count is final whenever it is read)
    assert.strictEqual(rereads(), 5, 'five tries');
    const retries = rereads() - 1;
    assert.ok(s.requests.filter((m) => m.type === 'load').length - loads < retries, 'the refused load is not sent again by each retry');
    assert.ok(s.history().filter((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null).length - lines < retries, 'nor recorded again by each');
    assert.strictEqual(s.f.err.split('\n').filter((l) => l.includes('did not take the held-back list')).length, 1, 'said once');
  } finally {
    s.end();
    await s.done;
  }
});

// the medium on round 2, 1: a reread that reached the runtime and failed
// leaves its list empty, so after a give-up the list it once took is sent
// again when what is held back returns to it
test('after a held-back list is given up, a return to the list the runtime once took is sent again', async () => {
  let failing = false;
  const s = await running({heldRetryMs: 20, answer: (m) => (m.type === 'reread' && m.what === 'held-back' && failing ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  try {
    await until(() => s.args() != null);
    const rereads = () => s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length;
    failing = true;
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.f.err.includes('the runtime did not take the held-back list after 5 tries (CONTROL_FAILED)'));
    assert.strictEqual(rereads(), 5);
    failing = false;
    bindAccess(s.home);
    await until(() => rereads() === 6);
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules, [], 'the list it took at start, sent again');
  } finally {
    s.end();
    await s.done;
  }
});

// the medium on round 2, 4: a pack whose load the runtime refused, then not
// sent a load at all (here: another release's record), is named again
test('a refused pack not sent a load in a later apply is named restart again', async () => {
  const s = await running({answer: (m) => (m.type === 'load' ? {ok: false, code: 'MODULE_INVALID'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null));
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    stale(s);
    const r2 = otherRelease({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other'));
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other' && e.reason === 'restart'));
  } finally {
    s.end();
    await s.done;
  }
});

// round 2, 3: a load that never reached the runtime (CONTROL_BUSY) left it
// unloaded: named restart
test('a pack whose load never reached the runtime is named restart', async () => {
  const s = await running({answer: (m) => (m.type === 'load' ? {ok: false, code: 'CONTROL_BUSY'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules, [{name: '@countinghouse/ch-pack-other', reason: 'restart'}]);
  } finally {
    s.end();
    await s.done;
  }
});

// the medium on #106's round 1, 5: a load the runtime refused is not named
// restart (whether a restart loads it is not known)
test('a pack whose load the runtime refused is not named restart in the held-back file', async () => {
  const s = await running({answer: (m) => (m.type === 'load' ? {ok: false, code: 'MODULE_INVALID'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules, []);
  } finally {
    s.end();
    await s.done;
  }
});

// the reviewer's high on #106, 2: a refusal that won't change is not sent
// again until the list changes; a busy one is retried, backing off
test('a held-back list the runtime refuses for good is not sent again until it changes', async () => {
  const refused = (m) => (m.type === 'reread' && m.what === 'held-back' ? {ok: false, code: 'CONTROL_UNKNOWN'} : {ok: true});
  const s = await running({answer: refused});
  try {
    await until(() => s.args() != null);
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.strictEqual(s.requests.filter((m) => m.type === 'reread' && m.what === 'held-back').length, 1, 'not retried');
    // (final at its first try: one line, the give-up's: the medium on round 2, 10)
    assert.strictEqual(s.f.err.split('\n').filter((l) => l.includes('the runtime did not take the held-back list after 1 try (CONTROL_UNKNOWN)')).length, 1, 'said once');
    assert.ok(!s.f.err.includes('the overview may not say which modules are held back'), 'not said as passing');
  } finally {
    s.end();
    await s.done;
  }
});

// the Reviewer's high review of L5a, 3: a store that cannot be read for a
// moment decides nothing; only a read that succeeds and differs unloads
// (a read that fails, EACCES here; a file read and found wrong is a read,
// and decides)
test('a credential store that cannot be read keeps what is loaded, says so once, and is read again', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const s = await running();
  try {
    await until(() => s.args() != null);
    const file = path.join(s.home, 'credentials', 'credentials.json');
    fs.chmodSync(file, 0o000);
    await until(() => /the stored credentials could not be read/.test(s.f.err));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.ok(!s.requests.some((m) => m.type === 'unload'), JSON.stringify(s.requests));
    fs.chmodSync(file, 0o600);
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(!s.requests.some((m) => m.type === 'unload'), 'the good read matches: nothing unloaded');
    assert.strictEqual(s.f.err.split('the stored credentials could not be read').length - 1, 1, s.f.err);
  } finally {
    s.end();
    await s.done;
  }
});

// the Fable pass on L5a, F3: a binding present at start that got no slot
// (gh gave nothing) keeps start's reason; it is never told "restart your
// client" as if it were added since
test('a gh binding gh gave no token for at start is not told to restart on a later change; it says how to provide it', async () => {
  const s = await running({bound: 'gh'});
  try {
    await until(() => notices(s).some(([, t]) => /`[^`]+credentials add ch-access-github`/.test(t)));
    assert.match(s.f.err, /has no gh token: run `[^`]+credentials add ch-access-github`/);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!notices(s).some(([, t]) => /was not started with/.test(t)), JSON.stringify(notices(s)));
    assert.ok(!/was not started with/.test(s.f.err), s.f.err);
  } finally {
    s.end();
    await s.done;
  }
});

// the Fable pass on L5a, F4: a credential unload the runtime refuses is
// retried, then the sessions are told to restart now; never silent
test('a credential unload the runtime refuses is retried, then told: restart your client now', async () => {
  const s = await running({answer: (m) => (m.type === 'unload' ? {ok: false, code: 'BUSY'} : {ok: true})});
  try {
    await until(() => s.args() != null);
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.requests.filter((m) => m.type === 'unload').length >= 2);
    await until(() => notices(s).some(([, t]) => /could not be stopped in place after a credential was removed or changed: restart your client now to stop it/.test(t)));
  } finally {
    s.end();
    await s.done;
  }
});

// A home with both packs installed, ch-step-other (in other's closure)
// declaring a credential of its own, and both modules' keys stored.
const OTHER_STEP = '@countinghouse/ch-step-other';
const OTHER_ORIGIN = 'https://api.other.example';
// otherTools: the tools ch-step-other's remote names (every remote names its tools -- step 3)
async function twoCredentialed({otherOff = false, otherTools = ['search']} = {}) {
  const home = tmp('ch-home-');
  const r = release();
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  assert.strictEqual(await addPack({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home}, () => '/nowhere');
  const record = require('../lib/module-record').readModulesRecord(where);
  const manifestOf = (m) => path.join(require('../lib/store-paths').versionDir(where, m, record.modules[m].version), 'package.json');
  const edit = (m, fn) => { const f = manifestOf(m); const p = JSON.parse(fs.readFileSync(f, 'utf8')); fn(p); fs.writeFileSync(f, JSON.stringify(p)); };
  edit(OTHER_STEP, (p) => { p.countinghouse.remotes = [{name: 'o', url: `${OTHER_ORIGIN}/mcp/`, credential: 'OTHER_TOKEN', tools: otherTools}]; });
  bindAccess(home);
  require('../lib/credential-store').bind(home, OTHER_STEP, 'OTHER_TOKEN', {origin: OTHER_ORIGIN, source: 'stored', value: 'test-stored-value-2'}, {held: require('./store-helpers').FIXTURE_HELD});
  if (otherOff) fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': false}}));
  return {home, r, edit};
}

// the Reviewer's high review of L5a's round 2: while the store cannot be
// read, a module whose declaration is unchanged keeps its key; one whose
// declaration changed meanwhile is not usable (the medium on the high
// round, 2)
test('an unreadable store: an unchanged declaration keeps its key, a changed one is unloaded with its callers', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const t = await twoCredentialed();
  const s = await running({home: t.home});
  try {
    await until(() => s.args() != null);
    assert.ok(s.args().filter((a) => a === '--loadModule').length === 2, s.args().join(' '));
    fs.chmodSync(path.join(t.home, 'credentials', 'credentials.json'), 0o000);
    // ch-access-github now names another variable: its last good state no
    // longer stands; ch-step-other's declaration is untouched
    t.edit(ACCESS, (p) => { p.countinghouse.remotes[0].credential = {env: 'RENAMED_TOKEN', header: 'Authorization', scheme: 'Bearer'}; });
    fs.writeFileSync(path.join(t.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'unload' && named(m) === SCENARIO));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.ok(!s.requests.some((m) => m.type === 'unload' && named(m) === '@countinghouse/ch-pack-other'), JSON.stringify(s.requests));
    const why = s.requests.find((m) => m.type === 'unload' && named(m) === SCENARIO).notice;
    // (whole at a user's home; at a long temp home cut at the end, no command in it)
    if (/…/.test(why)) assert.ok(/^ch-pack-ci-failure-triage unloaded: /.test(why) && [...why].length <= 200, why);
    else assert.match(why, /the stored credentials are not used \(.*could not be read/);
  } finally {
    fs.chmodSync(path.join(t.home, 'credentials', 'credentials.json'), 0o600);
    s.end();
    await s.done;
  }
});

// the medium on 2b: a module loaded after start carries the binding exactly as the start's file gave it, its endpoint
// and tools with its slot (the runtime refuses a later one wider than the start's, and a bare slot is wider)
test('a module turned on while running carries the start\'s binding with its endpoint and tools', async () => {
  const t = await twoCredentialed({otherOff: true, otherTools: ['search']});
  const s = await running({home: t.home});
  try {
    await until(() => s.args() != null);
    fs.writeFileSync(path.join(t.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': true}}));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-other'));
    const load = s.requests.find((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-other');
    assert.deepStrictEqual(load.credentials, {[OTHER_STEP]: {[OTHER_ORIGIN]: {OTHER_TOKEN: {slot: 'COUNTINGHOUSE_CREDENTIAL_2', url: `${OTHER_ORIGIN}/mcp/`, headers: {}, tools: ['search']}}}});
  } finally {
    s.end();
    await s.done;
  }
});

// the medium on the high round, 5: a module loaded after start gets its
// "sends" line when its key first goes, once
test('a module turned on while running says where its key goes, once, when it loads', async () => {
  const t = await twoCredentialed({otherOff: true});
  const s = await running({home: t.home});
  try {
    await until(() => s.args() != null);
    const line = 'sends OTHER_TOKEN to https://api.other.example for ch-step-other';
    assert.ok(!s.f.err.includes(line), 'not said at start: it does not load');
    assert.match(s.f.err, /sends GITHUB_TOKEN to https:\/\/api\.githubcopilot\.com for ch-access-github/);
    fs.writeFileSync(path.join(t.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': true}}));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-other'));
    const load = s.requests.find((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-other');
    // (the binding as the start's file gives it: the slot with its endpoint and tools, never a bare slot -- step 3)
    assert.deepStrictEqual(load.credentials, {[OTHER_STEP]: {[OTHER_ORIGIN]: {OTHER_TOKEN: {slot: 'COUNTINGHOUSE_CREDENTIAL_2', url: `${OTHER_ORIGIN}/mcp/`, headers: {}, tools: ['search']}}}});
    await until(() => s.f.err.includes(line));
    // a later change says it no more
    fs.writeFileSync(path.join(t.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': true, requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.strictEqual(s.f.err.split(line).length - 1, 1, s.f.err);
  } finally {
    s.end();
    await s.done;
  }
});

// L3 (#413 section 4.3): a module's setting changed while running (a
// terminal set writes module.<package>.<setting>) has the runtime read them
// again; a change to anything else sends no reread
test('a module setting changed while running sends the runtime one reread; another change sends none', async () => {
  const s = await running();
  try {
    await until(() => s.args() != null);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.ok(!s.requests.some((m) => m.type === 'reread'), 'no module setting changed');
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000, 'module.@countinghouse/ch-pack-ci-failure-triage.units': 'imperial'}}));
    await until(() => s.requests.some((m) => m.type === 'reread'));
    assert.deepStrictEqual(s.requests.filter((m) => m.type === 'reread').map((m) => ({type: m.type, what: m.what})), [{type: 'reread', what: 'module-settings'}]);
    const problem = moduleMessageProblem(s.requests.find((m) => m.type === 'reread'));
    assert.strictEqual(problem, null, problem);
  } finally {
    s.end();
    await s.done;
  }
});

// M5b and M6 (#455): the runtime sends no load-pack or unload-pack ask any
// more, and the applier answers none (L6): one that came would be the control
// channel's unknown request, said to no one, and nothing loaded or unloaded
test('L6: a load-pack or unload-pack is no request the applier answers: CONTROL_UNKNOWN, nothing said, nothing loaded or unloaded', async () => {
  const {s, reply} = await withOtherOff();
  try {
    const before = s.requests.length;
    const said = notices(s).length;
    assert.deepStrictEqual(await reply({id: 'r1', type: 'load-pack', name: 'other', version: '0.3.0'}), {id: 'r1', ok: false, code: 'CONTROL_UNKNOWN'});
    assert.deepStrictEqual(await reply({id: 'r2', type: 'unload-pack', name: 'ci-failure-triage'}), {id: 'r2', ok: false, code: 'CONTROL_UNKNOWN'});
    // (ordered, never timed: an apply after the asks, its request awaited;
    // anything the asks set going would have come before it: the medium on
    // L6, 2)
    await settled(s, {'pack.other': false});
    assert.ok(!s.requests.slice(before).some((m) => m.type === 'load' || m.type === 'unload'), JSON.stringify(s.requests.slice(before)));
    assert.ok(!notices(s).slice(said).some(([, t]) => /turned (on|off)|cannot be turned on|enabled\./.test(t)), JSON.stringify(notices(s).slice(said)));
    holdsToTheVectors(s.requests);
  } finally {
    s.end();
    await s.done;
  }
});

// A-reason (#449's moduleMessages id 10): a caller unloaded with the module
// turned off that it calls carries reason calls and because, that module
test('a caller of a module turned off: its unload carries reason calls and because, the module turned off', async () => {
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
    await settled(s, {'pack.other': false});
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === SCENARIO));
    const caller = s.requests.find((m) => m.type === 'unload' && m.name === SCENARIO);
    assert.strictEqual(caller.reason, 'calls');
    assert.strictEqual(caller.because, '@countinghouse/ch-pack-other');
    // (said directly, its way back whole at the end; the explanation cut
    // first at a deep test home: the closing pass's second medium)
    const full = `ch-pack-ci-failure-triage unloaded: it calls ch-pack-other, which is turned off: \`${chLocal(layout({COUNTINGHOUSE_HOME: s.home}), 'settings set enabled.@countinghouse/ch-pack-other on')}\``;
    assert.ok(sentAs(caller.notice, full), caller.notice);
    assert.ok([...caller.notice].length <= 200);
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    assert.strictEqual(s.requests.find((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other').reason, 'off');
    holdsToTheVectors(s.requests);
  } finally {
    s.end();
    await s.done;
  }
});

// its command goes with it: the failure line is built on the explanation
test('in shared mode a refused unload of a caller of a module turned off: its failure line has no part of a command', async () => {
  const home = tmp('ch-home-');
  const r = release({extra: {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact', 'ch-pack-other/otherService.go']}}}});
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  assert.strictEqual(await addPack({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  bindAccess(home);
  const s = await running({home, shared: true, answer: (m) => (m.type === 'unload' && m.name === SCENARIO ? {ok: false, code: 'NO'} : {ok: true})});
  try {
    await settled(s, {'pack.other': false});
    await until(() => notices(s).some(([, t]) => /not applied in place \(NO\)/.test(t)));
    const [, t] = notices(s).find(([, x]) => /not applied in place \(NO\)/.test(x));
    assert.strictEqual(t, 'ch-pack-ci-failure-triage unloaded: it calls ch-pack-other, which is turned off: not applied in place (NO); it applies when the shared runtime restarts');
  } finally {
    s.end();
    await s.done;
  }
});

// A-reason, the Reviewer: a module the operator's ceiling refuses sends no
// reason (it may still be turned on), and its notice says why it can't
// simply be turned back on
test('a module the ceiling refuses: its unload carries no reason, and says the operator\'s settings don\'t allow it', async () => {
  const s = await running();
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
    const {layout} = require('../lib/home');
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    // the operator's list: the triage pack's modules only
    ceilingReader(s.home, {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: true,
      modules: ['@countinghouse/ch-pack-ci-failure-triage', '@countinghouse/ch-access-github', '@countinghouse/ch-step-redact']}});
    fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {requestTimeout: 61000}}));
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
    const unload = s.requests.find((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other');
    assert.strictEqual(unload.notice, 'ch-pack-other turned off: the operator\'s settings don\'t allow it');
    assert.ok(!('reason' in unload) && !('because' in unload), JSON.stringify(unload));
    holdsToTheVectors(s.requests);
  } finally {
    s.end();
    await s.done;
  }
});

// The Reviewer's cut on #98's round 3: a key stored under GitHub's earlier
// name is read under the declared one, said once a start, and never
// rewritten at start (only `credentials add` changes the stored name)
test('a key stored under COUNTINGHOUSE_GITHUB_TOKEN: the pack loads, the start says it once, and the store keeps it as it was', async () => {
  const s = await running({bound: null, beforeStart: (home) => require('../lib/credential-store').bind(home, ACCESS, 'COUNTINGHOUSE_GITHUB_TOKEN', {origin: GH_ORIGIN, source: 'stored', value: STORED}, {held: require('./store-helpers').FIXTURE_HELD})});
  try {
    assert.ok(loadsPack(s), 'loaded with the key read under GITHUB_TOKEN');
    const line = `ch-access-github's key is read from its earlier name; \`${said(s.home, 'credentials add ch-access-github')}\` stores it again under GITHUB_TOKEN`;
    assert.strictEqual(s.f.err.split('\n').filter((l) => l.includes(line)).length, 1, s.f.err);
    assert.deepStrictEqual([...require('../lib/credential-store').readStore(s.home).modules.get(ACCESS).keys()], ['COUNTINGHOUSE_GITHUB_TOKEN'], 'never rewritten');
  } finally {
    s.end();
    await s.done;
  }
});

// B-own-add: the user's own modules in place (the own-modules design §2.2).
// own.json is watched: one added is loaded from its copy with its callees'
// dirs; one re-added with changed code is unloaded, then loaded (the
// runtime's reload switches a module only when its version changes, and an
// own module's may not); one removed is unloaded; an own.json that can't be
// read unloads them all, said once.
const ownTree = require('../lib/own-tree');
const {writeOwnRecord} = require('../lib/own-record');
function placeOwn(home, name, {calls = [], body = '', remotes = undefined} = {}) {
  const where = layout({COUNTINGHOUSE_HOME: home});
  const src = path.join(fs.realpathSync.native(tmp('ch-ownsrc-')), name);
  fs.mkdirSync(path.join(src, 'handlers', 'toolService'), {recursive: true});
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({name, version: '1.0.0', countinghouse: {role: 'scenario', calls, ...(remotes != null ? {remotes} : {})}}));
  fs.writeFileSync(path.join(src, 'api.json'), JSON.stringify({device: {friendlyName: name, serviceList: {'urn:countinghouse-test:serviceID:toolService': {actionList: [{name: 'run'}]}}}}));
  fs.writeFileSync(path.join(src, 'handlers', 'toolService', 'run.js'), `module.exports = async () => ({output: {}});\n${body}`);
  const c = ownTree.checkFolder(src, home);
  assert.strictEqual(c.problems, undefined, JSON.stringify(c.problems));
  const tree = ownTree.treeHash(c.real, c.entries);
  ownTree.placeCopy(where, name, c.real, c.entries, tree);
  return {where, tree, entry: {tree, version: '1.0.0', friendlyName: name, addedAt: new Date(0).toISOString(), from: c.real, calls}};
}
const ownAsks = (s, name = 'my-tool') => s.requests.filter((m) => ['load', 'unload', 'reload'].includes(m.type) && named(m) === name);
const OWN_SKIP = process.platform === 'win32' && 'own modules run only under enforce (Windows: countinghouse#195)';

test('an own module added while start runs loads from its copy; changed code: unloaded, then loaded; removed: unloaded', {skip: OWN_SKIP}, async () => {
  const s = await running();
  const a = placeOwn(s.home, 'my-tool', {calls: ['ch-access-github/githubService.listRuns']});
  writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
  await until(() => ownAsks(s).length === 1);
  const load = ownAsks(s)[0];
  assert.strictEqual(load.type, 'load');
  assert.strictEqual(load.dirs['my-tool'], ownTree.copyDir(a.where, 'my-tool', a.tree));
  assert.ok(typeof load.dirs[ACCESS] === 'string' && load.dirs[ACCESS].startsWith(path.join(s.home, 'module-store')), JSON.stringify(load.dirs));
  assert.strictEqual(load.notice, `my-tool added (own, ${a.tree.slice(0, 12)})`);
  // re-added with changed code
  const b = placeOwn(s.home, 'my-tool', {calls: ['ch-access-github/githubService.listRuns'], body: '// edited\n'});
  writeOwnRecord(a.where, {v: 1, modules: {'my-tool': b.entry}});
  await until(() => ownAsks(s).length === 3);
  assert.deepStrictEqual(ownAsks(s).map((m) => m.type), ['load', 'unload', 'load']);
  assert.strictEqual(ownAsks(s)[1].notice, 'my-tool unloaded: its code changed; loading the new code');
  assert.strictEqual(ownAsks(s)[2].dirs['my-tool'], ownTree.copyDir(a.where, 'my-tool', b.tree));
  // removed
  writeOwnRecord(a.where, {v: 1, modules: {}});
  await until(() => ownAsks(s).length === 4);
  assert.deepStrictEqual([ownAsks(s)[3].type, ownAsks(s)[3].notice], ['unload', 'my-tool removed']);
  s.end();
  await s.done;
});

// An own module's on/off is a top-level module's (enabled.<module>): turned off while start runs, it is unloaded with
// reason off; turned on again, loaded again
test('an own module turned off while start runs is unloaded, as off; turned on again, or its switch removed, loaded again', {skip: OWN_SKIP}, async () => {
  const s = await running();
  try {
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    const a = placeOwn(s.home, 'my-tool', {calls: ['ch-access-github/githubService.listRuns']});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => ownAsks(s).length === 1);
    assert.strictEqual(ownAsks(s)[0].type, 'load');
    const loadedAs = (m) => {
      assert.strictEqual(m.type, 'load');
      assert.strictEqual(m.dirs['my-tool'], ownTree.copyDir(a.where, 'my-tool', a.tree));
      assert.ok(typeof m.dirs[ACCESS] === 'string' && m.dirs[ACCESS].startsWith(path.join(s.home, 'module-store')), JSON.stringify(m.dirs));
    };
    // (off: unloaded with reason off, said as a pack's own off is, and held back as off)
    await settled(s, {'enabled.my-tool': false});
    await until(() => ownAsks(s).length === 2);
    assert.deepStrictEqual([ownAsks(s)[1].type, ownAsks(s)[1].reason], ['unload', 'off']);
    assert.strictEqual(ownAsks(s)[1].notice, 'my-tool turned off');
    await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back') && JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((h) => h.name === 'my-tool'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).modules.filter((h) => h.name === 'my-tool'), [{name: 'my-tool', reason: 'off'}]);
    // (on again: the same copy, its callee with it)
    await settled(s, {'enabled.my-tool': true});
    await until(() => ownAsks(s).length === 3);
    loadedAs(ownAsks(s)[2]);
    // (off, then its switch removed -- the default, on: loaded again)
    await settled(s, {'enabled.my-tool': false});
    await until(() => ownAsks(s).length === 4);
    await settled(s, {});
    await until(() => ownAsks(s).length === 5);
    loadedAs(ownAsks(s)[4]);
  } finally {
    s.end();
    await s.done;
  }
});

// R-add-module-says-early: run.json's ownSeen is own.json as the applier last
// applied it, written once each load and unload was answered: what
// add-module and remove-module wait for (lib/own-applied.js).
test('ownSeen: null at the start; an own module\'s entry only once its load is answered; gone once removed', {skip: OWN_SKIP}, async () => {
  let held = null;
  const s = await running({answer: (m) => (m.type === 'load' && named(m) === 'my-tool' ? {ok: true, delayMs: 400} : {ok: true}),
    duringSpawn: (home) => { held = JSON.parse(fs.readFileSync(path.join(home, 'run', fs.readdirSync(path.join(home, 'run'))[0], 'run.json'), 'utf8')); }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual([held.ownSeen, held.shared], [null, false], 'before its first apply');
    await until(() => run().ownSeen != null);
    assert.deepStrictEqual(run().ownSeen, {}, 'no own module');
    const stampOf = require('../lib/own-applied').stampOf;
    const none = run().ownAt;
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => ownAsks(s).length === 1);
    assert.deepStrictEqual(run().ownSeen, {}, 'the load not answered yet');
    await until(() => run().ownSeen['my-tool'] != null);
    assert.deepStrictEqual(run().ownSeen, {'my-tool': {addedAt: a.entry.addedAt, state: 'loaded'}});
    assert.strictEqual(run().loaded['my-tool'], a.tree);
    assert.notDeepStrictEqual(run().ownAt, none);
    assert.deepStrictEqual(run().ownAt, stampOf(a.where), 'own.json as it was read');
    writeOwnRecord(a.where, {v: 1, modules: {}});
    await until(() => Object.keys(run().ownSeen).length === 0);
    assert.deepStrictEqual(run().ownAt, stampOf(a.where));
    assert.strictEqual(run().loaded['my-tool'], undefined);
  } finally {
    s.end();
    await s.done;
  }
});

test('ownSeen: refused with the runtime\'s code; one kept out (its copy changed) is kept; a code of another form, or the channel\'s own, is loaded by a restart', {skip: OWN_SKIP}, async () => {
  const codes = {'my-refused': {ok: false, code: 'MODULE_INVALID'}, 'my-busy': {ok: false, code: 'CONTROL_BUSY'}, 'my-odd': {ok: false, code: 'not a code'}, 'my-passing': {ok: false, code: 'CONTROL_FAILED'}};
  const s = await running({answer: (m) => (m.type === 'load' && codes[named(m)]) || {ok: true}});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const modules = {};
    for (const name of [...Object.keys(codes), 'my-changed', 'my-tool']) modules[name] = placeOwn(s.home, name);
    const changed = path.join(ownTree.copyDir(modules['my-tool'].where, 'my-changed', modules['my-changed'].tree), 'api.json');
    fs.chmodSync(changed, 0o644);
    fs.appendFileSync(changed, ' ');
    writeOwnRecord(modules['my-tool'].where, {v: 1, modules: Object.fromEntries(Object.entries(modules).map(([n, m]) => [n, m.entry]))});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    const at = new Date(0).toISOString();
    assert.deepStrictEqual(run().ownSeen, {'my-refused': {addedAt: at, state: 'refused', code: 'MODULE_INVALID'}, 'my-busy': {addedAt: at, state: 'restart'},
      'my-odd': {addedAt: at, state: 'restart'}, 'my-passing': {addedAt: at, state: 'restart'}, 'my-changed': {addedAt: at, state: 'kept', kind: 'changed'}, 'my-tool': {addedAt: at, state: 'loaded'}});
  } finally {
    s.end();
    await s.done;
  }
});

// (paths made long here, on every platform: a held-back module's line ends in
// the command that adds it again, which the runtime's notice cut never cuts)
for (const [what, commandLength] of [['room for its name', 160], ['room for the command alone', 178], ['the folder passes the notice', 200], ['the folder is far past it', 260]]) {
  test(`a held-back own module's notice keeps its command whole: ${what}`, {skip: OWN_SKIP}, async () => {
    const {chLocal} = require('../lib/command-line');
    const s = await running({});
    try {
      const own = placeOwn(s.home, 'my-changed');
      const changed = path.join(ownTree.copyDir(own.where, 'my-changed', own.tree), 'api.json');
      fs.chmodSync(changed, 0o644);
      fs.appendFileSync(changed, ' ');
      const bare = [...chLocal(own.where, 'add-module ""')].length;
      const root = path.join(path.parse(s.home).root, 'w');
      const from = path.join(root, 'x'.repeat(Math.max(1, commandLength - 2 - bare - root.length - 1)));
      writeOwnRecord(own.where, {v: 1, modules: {'my-changed': {...own.entry, from}}});
      const told = () => s.requests.filter((m) => m.type === 'notice').map((m) => m.text).find((t) => /add-module/.test(t));
      await until(() => told() != null);
      const whole = `\`${chLocal(own.where, `add-module "${from}"`)}\``;
      if ([...whole].length <= NOTICE_MAX - ' again'.length) assert.ok(told().endsWith(`${whole} again`), told());
      else assert.ok(told().endsWith(`\`${chLocal(own.where, 'add-module "<its folder>"')}\` again`), told());
      assert.ok([...told()].length <= NOTICE_MAX, `${[...told()].length}: ${told()}`);
      if (commandLength === 160) assert.match(told(), /^not loading my-ch/);
      // (stderr has the line whole)
      assert.ok(s.f.err.includes(`not loading my-changed: its files changed since you added it: run ${whole} again`), s.f.err);
    } finally {
      s.end();
      await s.done;
    }
  });
}

test('an own module unloaded as its copy changed: the unload\'s notice keeps its command whole; stderr and the history have the line whole', {skip: OWN_SKIP}, async () => {
  const s = await running({});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const own = placeOwn(s.home, 'my-changed');
    const from = path.join(path.parse(s.home).root, 'w', 'x'.repeat(240));
    writeOwnRecord(own.where, {v: 1, modules: {'my-changed': {...own.entry, from}}});
    await until(() => run().loaded['my-changed'] != null);
    const changed = path.join(ownTree.copyDir(own.where, 'my-changed', own.tree), 'api.json');
    fs.chmodSync(changed, 0o644);
    fs.appendFileSync(changed, ' ');
    writeOwnRecord(own.where, {v: 1, modules: {'my-changed': {...own.entry, from, addedAt: new Date(1000).toISOString()}}});
    const unload = () => s.requests.find((m) => m.type === 'unload');
    await until(() => unload() != null);
    assert.ok([...unload().notice].length <= NOTICE_MAX, unload().notice);
    assert.ok(unload().notice.endsWith(`\`${said(s.home, 'add-module "<its folder>"')}\` again`), unload().notice);
    const line = `my-changed unloaded: its files changed since you added it: run \`${said(s.home, `add-module "${from}"`)}\` again`;
    await until(() => s.history().some((h) => h.notice === line));
    assert.ok(s.f.err.includes(line), s.f.err);
  } finally {
    s.end();
    await s.done;
  }
});

test('a module held back at the start: its notice keeps its command whole too', {skip: OWN_SKIP}, async () => {
  const {chLocal} = require('../lib/command-line');
  let where = null;
  const s = await running({beforeStart: (home) => {
    const own = placeOwn(home, 'my-changed');
    where = own.where;
    const changed = path.join(ownTree.copyDir(where, 'my-changed', own.tree), 'api.json');
    fs.chmodSync(changed, 0o644);
    fs.appendFileSync(changed, ' ');
    writeOwnRecord(where, {v: 1, modules: {'my-changed': {...own.entry, from: path.join(path.parse(home).root, 'w', 'x'.repeat(240))}}});
  }});
  try {
    const told = () => s.requests.filter((m) => m.type === 'notice').map((m) => m.text).find((t) => /add-module/.test(t));
    await until(() => told() != null);
    assert.ok(told().endsWith(`\`${chLocal(where, 'add-module "<its folder>"')}\` again`), told());
  } finally {
    s.end();
    await s.done;
  }
});

// (nothing in place tries them again but another change)
test('ownSeen: a load not answered may yet be done: waits; new code whose old could not be unloaded: a restart', {skip: OWN_SKIP}, async () => {
  let refuse = false;
  let answered = false;
  const s = await running({timeoutMs: 300, answer: (m) => (m.type === 'load' && named(m) === 'my-slow' ? (answered ? {ok: false, code: 'CONTROL_FAILED'} : null) : m.type === 'unload' && refuse ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const slow = placeOwn(s.home, 'my-slow');
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-slow': slow.entry, 'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    assert.deepStrictEqual([run().ownSeen['my-slow'].state, run().ownSeen['my-tool'].state], ['waits', 'loaded']);
    // (another apply: the load is sent again and refused as under way, or
    // loaded already; what it did is as unknown as before)
    answered = true;
    writeOwnRecord(a.where, {v: 1, modules: {'my-slow': {...slow.entry, addedAt: new Date(500).toISOString()}, 'my-tool': a.entry}});
    await until(() => run().ownSeen['my-slow'].addedAt === new Date(500).toISOString());
    assert.strictEqual(run().ownSeen['my-slow'].state, 'waits');
    refuse = true;
    const b = placeOwn(s.home, 'my-tool', {body: '// edited\n'});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': {...b.entry, addedAt: new Date(1000).toISOString()}}});
    await until(() => run().ownSeen['my-tool'].addedAt === new Date(1000).toISOString());
    assert.strictEqual(run().ownSeen['my-tool'].state, 'restart');
    assert.strictEqual(run().loaded['my-tool'], a.tree, 'the old code still served');
  } finally {
    s.end();
    await s.done;
  }
});

// (a key stored while the runtime runs: only its next start is given it)
test('ownSeen: a module whose stored key this runtime was not started with is loaded by a restart', {skip: OWN_SKIP}, async () => {
  const s = await running();
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool', {remotes: [{name: 'mine', transport: 'streamable-http', url: 'https://api.mine.example/mcp/', credential: {env: 'MY_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['search']}]});
    require('../lib/credential-store').bind(s.home, 'my-tool', 'MY_TOKEN', {origin: 'https://api.mine.example', source: 'stored', value: STORED}, {held: require('./store-helpers').FIXTURE_HELD});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    assert.deepStrictEqual(run().ownSeen['my-tool'], {addedAt: a.entry.addedAt, state: 'restart'});
    // and one with none stored at all is kept out: status says so
    const b = placeOwn(s.home, 'my-other', {remotes: [{name: 'mine', transport: 'streamable-http', url: 'https://api.other.example/mcp/', credential: {env: 'OTHER_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['search']}]});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry, 'my-other': b.entry}});
    await until(() => run().ownSeen['my-other'] != null);
    assert.deepStrictEqual(run().ownSeen['my-other'], {addedAt: b.entry.addedAt, state: 'kept', kind: 'credential'});
  } finally {
    s.end();
    await s.done;
  }
});

// (said to load on a restart only where the restart would load it)
test('ownSeen: a changed key is a restart only where the next start is given one; a caller only where nothing else keeps it out', {skip: OWN_SKIP}, async () => {
  const remote = (origin) => [{name: 'mine', transport: 'streamable-http', url: `${origin}/mcp/`, credential: {env: 'MY_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['search']}];
  const held = {held: require('./store-helpers').FIXTURE_HELD};
  const store = require('../lib/credential-store');
  let a = null;
  const s = await running({bound: null, beforeStart: (home) => {
    a = placeOwn(home, 'my-tool', {remotes: remote('https://api.a.example')});
    store.bind(home, 'my-tool', 'MY_TOKEN', {origin: 'https://api.a.example', source: 'stored', value: STORED}, held);
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
  }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const put = async (modules) => { writeOwnRecord(a.where, {v: 1, modules}); await until(() => run().ownSeen != null && Object.entries(modules).every(([n, e]) => run().ownSeen[n] != null && run().ownSeen[n].addedAt === e.addedAt)); return run().ownSeen; };
    const added = (m, n) => ({...m.entry, addedAt: new Date(n).toISOString()});
    await until(() => run().ownSeen != null);
    // its declared address changed: the stored key is the old address's
    const b = placeOwn(s.home, 'my-tool', {remotes: remote('https://api.b.example')});
    const bySelf = await put({'my-tool': added(b, 1000)});
    assert.deepStrictEqual([bySelf['my-tool'].state, bySelf['my-tool'].kind], ['kept', 'credential']);
    // the same declaration, another key stored: the next start is given it
    store.bind(s.home, 'my-tool', 'MY_TOKEN', {origin: 'https://api.b.example', source: 'stored', value: `${STORED}-2`}, held);
    assert.strictEqual((await put({'my-tool': added(b, 2000)}))['my-tool'].state, 'restart');
    // a caller whose own key is missing: the new key of what it calls is not enough
    store.bind(s.home, ACCESS, 'GITHUB_TOKEN', {origin: GH_ORIGIN, source: 'stored', value: STORED}, held);
    const c = placeOwn(s.home, 'my-caller', {calls: ['ch-access-github/githubService.listRuns'], remotes: [{...remote('https://api.c.example')[0], credential: {env: 'C_TOKEN', header: 'Authorization', scheme: 'Bearer'}}]});
    const d = placeOwn(s.home, 'my-plain', {calls: ['ch-access-github/githubService.listRuns']});
    const callers = await put({'my-caller': added(c, 3000), 'my-plain': added(d, 3000)});
    assert.strictEqual(callers['my-caller'].state, 'kept', JSON.stringify(callers));
    assert.strictEqual(callers['my-plain'].state, 'restart', JSON.stringify(callers));
  } finally {
    s.end();
    await s.done;
  }
});

// (the sandbox the settings name now is the next start's, not this one's)
test('ownSeen: a new key is not a restart where the settings turn the next start to audit', {skip: OWN_SKIP}, async () => {
  const s = await running();
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    await until(() => run().ownSeen != null);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {moduleSandbox: 'audit'}}));
    const a = placeOwn(s.home, 'my-tool', {remotes: [{name: 'mine', transport: 'streamable-http', url: 'https://api.mine.example/mcp/', credential: {env: 'MY_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['search']}]});
    require('../lib/credential-store').bind(s.home, 'my-tool', 'MY_TOKEN', {origin: 'https://api.mine.example', source: 'stored', value: STORED}, {held: require('./store-helpers').FIXTURE_HELD});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen['my-tool'] != null);
    assert.deepStrictEqual(run().ownSeen['my-tool'], {addedAt: a.entry.addedAt, state: 'kept', kind: 'credential'});
  } finally {
    s.end();
    await s.done;
  }
  // (a client that passes the option itself passes it to its next start too)
  const p = await running({passThrough: ['--moduleSandbox', 'enforce']});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(p.runDir(), 'run.json'), 'utf8'));
    await until(() => run().ownSeen != null);
    fs.writeFileSync(path.join(p.home, 'settings.json'), JSON.stringify({version: 1, values: {moduleSandbox: 'audit'}}));
    const a = placeOwn(p.home, 'my-tool', {remotes: [{name: 'mine', transport: 'streamable-http', url: 'https://api.mine.example/mcp/', credential: {env: 'MY_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['search']}]});
    require('../lib/credential-store').bind(p.home, 'my-tool', 'MY_TOKEN', {origin: 'https://api.mine.example', source: 'stored', value: STORED}, {held: require('./store-helpers').FIXTURE_HELD});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen['my-tool'] != null);
    assert.strictEqual(run().ownSeen['my-tool'].state, 'restart');
  } finally {
    p.end();
    await p.done;
  }
});

test('ownSeen: an own module refused while the runtime runs carries the runtime\'s sentence; one of another shape, or none, only the code', {skip: OWN_SKIP}, async () => {
  const WHY = 'handlers/svc/run.js: its load stopped (SyntaxError)';
  for (const [message, kept] of [[`Module load failed: my-tool ${WHY}`, {module: 'my-tool', why: WHY}], [`Module load failed: my-tool ${WHY}; run another command`, {}], [undefined, {}]]) {
    const s = await running({answer: (m) => (m.type === 'load' && named(m) === 'my-tool' ? {ok: false, code: 'LOAD_MODULE_FAIL', message} : {ok: true})});
    try {
      const seen = () => (JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8')).ownSeen || {})['my-tool'];
      const a = placeOwn(s.home, 'my-tool');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => seen() != null);
      assert.deepStrictEqual(seen(), {addedAt: a.entry.addedAt, state: 'refused', code: 'LOAD_MODULE_FAIL', ...kept}, String(message));
    } finally {
      s.end();
      await s.done;
    }
  }
});

// (each apply sends a refused load again: one the runtime did not take says nothing new of it, so the refusal stands;
// the same module added again is not the one it refused)
test('ownSeen: an own module refused, then its next load not taken: still refused, until it is added again', {skip: OWN_SKIP}, async () => {
  for (const code of ['CONTROL_BUSY', 'CONTROL_SEND_FAILED', 'CONTROL_OPERATION_UNDER_WAY']) {
    let next = {ok: false, code: 'LOAD_MODULE_FAIL', message: 'x'};
    const s = await running({codes: NEW_CODES, answer: (m) => (m.type === 'load' && named(m) === 'my-tool' ? next : {ok: true})});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      const seen = () => (run().ownSeen || {})['my-tool'] || {};
      const a = placeOwn(s.home, 'my-tool');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => seen().state === 'refused');
      next = {ok: false, code, message: 'x'};
      const asks = ownAsks(s).length;
      await settled(s);
      await until(() => ownAsks(s).length > asks);
      await settled(s);
      assert.deepStrictEqual(seen(), {addedAt: a.entry.addedAt, state: 'refused', code: 'LOAD_MODULE_FAIL'}, code);
      const later = new Date(Date.parse(a.entry.addedAt) + 1000).toISOString();
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': {...a.entry, addedAt: later}}});
      await until(() => seen().addedAt === later);
      assert.deepStrictEqual(seen(), {addedAt: later, state: 'restart'}, code);
    } finally {
      s.end();
      await s.done;
    }
  }
});

// (the refusal was this runtime's: once the home holds another release, the next start decides)
test('ownSeen: an own module the runtime refused, then another release installed: one a restart loads', {skip: OWN_SKIP}, async () => {
  const s = await running({answer: (m) => (m.type === 'load' && named(m) === 'my-tool' ? {ok: false, code: 'MODULE_INVALID'} : {ok: true})});
  try {
    const seen = () => (JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8')).ownSeen || {})['my-tool'] || {};
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => seen().state === 'refused');
    stale(s);
    const r2 = otherRelease({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
    await until(() => seen().state !== 'refused');
    assert.deepStrictEqual(seen(), {addedAt: a.entry.addedAt, state: 'restart'});
  } finally {
    s.end();
    await s.done;
  }
});

test('ownSeen: a load not answered, then refused: no longer one that may yet be done', {skip: OWN_SKIP}, async () => {
  let answer = null;
  const s = await running({timeoutMs: 300, answer: (m) => (m.type === 'load' && named(m) === 'my-slow' ? answer : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const slow = placeOwn(s.home, 'my-slow');
    const again = async (n) => { writeOwnRecord(slow.where, {v: 1, modules: {'my-slow': {...slow.entry, addedAt: new Date(n).toISOString()}}}); await until(() => run().ownSeen != null && run().ownSeen['my-slow'] != null && run().ownSeen['my-slow'].addedAt === new Date(n).toISOString()); return run().ownSeen['my-slow'].state; };
    assert.strictEqual(await again(1000), 'waits');
    answer = {ok: false, code: 'MODULE_INVALID'};
    assert.strictEqual(await again(2000), 'refused');
    answer = {ok: false, code: 'CONTROL_BUSY'};
    assert.strictEqual(await again(3000), 'restart');
  } finally {
    s.end();
    await s.done;
  }
});

// (the runtime says nothing of when its start's plan has loaded, and may yet
// refuse one of it: never said to be loaded by this)
test('ownSeen: an own module of the start\'s own plan is not said loaded until a request of it is answered', {skip: OWN_SKIP}, async () => {
  let a = null;
  const s = await running({beforeStart: (home) => { a = placeOwn(home, 'my-tool'); writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}}); }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    await until(() => run().ownSeen != null);
    assert.deepStrictEqual(run().ownSeen, {'my-tool': {addedAt: a.entry.addedAt, state: 'waits'}});
    const b = placeOwn(s.home, 'my-tool', {body: '// edited\n'});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': b.entry}});
    await until(() => run().ownSeen['my-tool'].state === 'loaded');
  } finally {
    s.end();
    await s.done;
  }
});

test('ownSeen: a run.json that can\'t be written is written again', {skip: OWN_SKIP}, async () => {
  const s = await running();
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    await until(() => run().ownSeen != null);
    const a = placeOwn(s.home, 'my-tool');
    const rename = fs.renameSync;
    let failed = 0;
    // (as Windows refuses a rename over a file another process has open)
    fs.renameSync = (from, to) => { if (path.basename(to) === 'run.json' && failed < 3) { failed += 1; throw Object.assign(new Error('EPERM'), {code: 'EPERM'}); } return rename(from, to); };
    try {
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => run().ownSeen['my-tool'] != null);
    } finally {
      fs.renameSync = rename;
    }
    assert.ok(failed >= 2, `${failed} refused`);
    assert.strictEqual(run().ownSeen['my-tool'].state, 'loaded');
  } finally {
    s.end();
    await s.done;
  }
});

test('ownSeen: an own.json that can\'t be read leaves the last one; a shared start says it is', {skip: OWN_SKIP}, async () => {
  const s = await running({shared: true});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    assert.strictEqual(run().shared, true);
    fs.writeFileSync(a.where.ownRecord, '{');
    await until(() => ownAsks(s).some((m) => m.type === 'unload'));
    await until(() => run().loaded['my-tool'] === undefined);
    assert.deepStrictEqual(run().ownSeen, {'my-tool': {addedAt: a.entry.addedAt, state: 'loaded'}}, 'not said seen');
  } finally {
    s.end();
    await s.done;
  }
});

// F9 (the feature audit): an own module this release's runtime refuses to
// load is held back with its own reason, refused, and the runtime's code;
// its notice says it is the user's own and where to look, never the generic
// "stopped (<CODE>)".
test('an own module the runtime refuses: held back as refused with its code, its own notice; a pack\'s stays stopped', {skip: OWN_SKIP}, async () => {
  const s = await running();
  try {
    await until(() => s.args() != null);
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    const held = () => JSON.parse(fs.readFileSync(file, 'utf8')).modules;
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => ownAsks(s).length === 1);
    // (a stop at a restart is a stop like any other's)
    s.ask({type: 'module-stopped', name: 'my-tool', code: 'MODULE_SUSPENDED', when: 'restart'});
    await until(() => notices(s).some(([, t]) => t === 'my-tool stopped (MODULE_SUSPENDED); restart your client'));
    await until(() => held().some((m) => m.name === 'my-tool'));
    assert.deepStrictEqual(held().find((m) => m.name === 'my-tool'), {name: 'my-tool', reason: 'stopped'});
    // (refused as it was started: this release's runtime refuses it)
    const b = placeOwn(s.home, 'my-tool', {body: '// another copy\n'});
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': b.entry}});
    await until(() => ownAsks(s).filter((m) => m.type === 'load').length === 2);
    s.ask({type: 'module-stopped', name: 'my-tool', code: 'MODULE_INVALID', when: 'start'});
    const said = `my-tool, your own module, is not loaded: this release's runtime refuses it (MODULE_INVALID); \`${chLocal(layout({COUNTINGHOUSE_HOME: s.home}), 'status')}\` says why and how to remove it`;
    await until(() => notices(s).some(([, t]) => sentAs(t, said)));
    await until(() => held().some((m) => m.name === 'my-tool'));
    assert.deepStrictEqual(held().find((m) => m.name === 'my-tool'), {name: 'my-tool', reason: 'refused', code: 'MODULE_INVALID'});
    assert.ok(s.history().some((h) => h.module === 'my-tool' && h.change === 'stopped' && sentAs(h.notice, said)));
    const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    assert.deepStrictEqual(run.refused, {'my-tool': {code: 'MODULE_INVALID', tree: b.tree}});
  } finally {
    s.end();
    await s.done;
  }
});

test('an own module whose load failed at the runtime\'s start: its notice and run.json say the runtime\'s sentence, or the code', {skip: OWN_SKIP}, async () => {
  const FAILED = 'handlers/svc/run.js: its load stopped (SyntaxError)';
  for (const [reason, why, kept] of [[`Module load failed: my-tool ${FAILED}`, FAILED, {module: 'my-tool', why: FAILED}], [undefined, 'its load failed (LOAD_MODULE_FAIL)', {}]]) {
    const s = await running();
    try {
      const a = placeOwn(s.home, 'my-tool');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => ownAsks(s).length === 1);
      s.ask({type: 'module-stopped', name: 'my-tool', code: 'LOAD_MODULE_FAIL', when: 'start', reason});
      const said = `my-tool, your own module, is not loaded: ${why}; \`${chLocal(layout({COUNTINGHOUSE_HOME: s.home}), 'status')}\` says how to add it again or remove it`;
      await until(() => notices(s).some(([, t]) => sentAs(t, said)));
      const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      assert.deepStrictEqual(run.refused, {'my-tool': {code: 'LOAD_MODULE_FAIL', tree: a.tree, ...kept}});
    } finally {
      s.end();
      await s.done;
    }
  }
});

test('an own.json that can\'t be read, at a home whose command passes the notice\'s cut: what is wrong is told', {skip: OWN_SKIP}, async () => {
  const s = await running({deep: 'far'});
  try {
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => ownAsks(s).length === 1);
    fs.writeFileSync(a.where.ownRecord, '{');
    await until(() => notices(s).some(([, t]) => /^your own modules are not loaded: /.test(t)));
    const [, t] = notices(s).find(([, x]) => /^your own modules are not loaded: /.test(x));
    assert.ok([...t].length <= 200 && !/`/.test(t), t);
    // (the history has it whole)
    assert.match(String(s.history().find((h) => /your own modules are not loaded: /.test(String(h.notice))).notice), /; `[^`]+ status` shows them$/);
  } finally {
    s.end();
    await s.done;
  }
});

test('the held-back writer: refused only with a code it can name, else stopped', () => {
  const where = layout({COUNTINGHOUSE_HOME: tmp('ch-held-')});
  const text = require('../lib/held-back').contentOf(where, new Map([['my-a', {kind: 'refused', code: 'MODULE_INVALID'}], ['my-b', {kind: 'refused', code: 'not a code'}], ['my-c', {kind: 'refused'}]]));
  assert.deepStrictEqual(JSON.parse(text).modules, [{name: 'my-a', reason: 'refused', code: 'MODULE_INVALID'}, {name: 'my-b', reason: 'stopped'}, {name: 'my-c', reason: 'stopped'}]);
});

test('an own.json that can\'t be read while start runs: its modules unloaded, said once; the pack stays', {skip: OWN_SKIP}, async () => {
  const s = await running();
  const a = placeOwn(s.home, 'my-tool');
  writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
  await until(() => ownAsks(s).length === 1);
  fs.writeFileSync(a.where.ownRecord, '{');
  await until(() => ownAsks(s).length === 2);
  assert.strictEqual(ownAsks(s)[1].type, 'unload');
  assert.ok(!s.requests.some((m) => m.type === 'unload' && /ch-pack-ci-failure-triage/.test(String(m.name))), 'the pack stays');
  await until(() => s.history().some((h) => /your own modules are not loaded: /.test(String(h.notice))));
  assert.strictEqual(s.history().filter((h) => /your own modules are not loaded: /.test(String(h.notice))).length, 1);
  s.end();
  await s.done;
});

// the reviewer's high on #113, 5: own A calls own B; B's code changes. A is
// never left calling B's old code: A is unloaded before B's swap and loaded
// after it, callers out first, callees in first.
test('an own module whose own callee\'s code changed is unloaded around the callee\'s swap, and loaded after it', {skip: OWN_SKIP}, async () => {
  const s = await running();
  const b = placeOwn(s.home, 'my-b');
  const a = placeOwn(s.home, 'my-a', {calls: ['my-b/toolService.run']});
  writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-a': a.entry}});
  await until(() => ownAsks(s, 'my-a').length === 1 && ownAsks(s, 'my-b').length === 1);
  const b2 = placeOwn(s.home, 'my-b', {body: '// edited\n'});
  const at = s.requests.length;
  writeOwnRecord(b.where, {v: 1, modules: {'my-b': b2.entry, 'my-a': a.entry}});
  await until(() => s.requests.slice(at).filter((m) => ['load', 'unload', 'reload'].includes(m.type)).length === 4);
  const seq = s.requests.slice(at).filter((m) => ['load', 'unload', 'reload'].includes(m.type)).map((m) => `${m.type} ${named(m)}`);
  assert.deepStrictEqual(seq, ['unload my-a', 'unload my-b', 'load my-b', 'load my-a']);
  const loadA = s.requests.slice(at).find((m) => m.type === 'load' && m.name === 'my-a');
  assert.strictEqual(loadA.dirs['my-b'], ownTree.copyDir(b.where, 'my-b', b2.tree), 'A loads with B\'s new code');
  s.end();
  await s.done;
});

// An entry added again (its addedAt) is what the user confirmed now: what runs
// is loaded again from its copy, though its code is the same. The copy may have
// changed since it was loaded, and a worker that started again ran that.
const asksOf = (s, at = 0) => s.requests.slice(at).filter((m) => ['load', 'unload', 'reload'].includes(m.type)).map((m) => `${m.type} ${named(m)}`);
const again = (m, n) => ({...m.entry, addedAt: new Date(n).toISOString()});
for (const shared of [false, true]) {
  test(`an own module added again at the same code is unloaded and loaded again${shared ? ', in shared mode' : ''}; own.json written with the same entry is not`, {skip: OWN_SKIP}, async () => {
    const s = await running({shared});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      const a = placeOwn(s.home, 'my-tool');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
      // the copy changed where it is, then the folder added again: the same tree
      const copy = path.join(ownTree.copyDir(a.where, 'my-tool', a.tree), 'handlers', 'toolService', 'run.js');
      fs.chmodSync(copy, 0o644);
      fs.appendFileSync(copy, '// not confirmed\n');
      const b = placeOwn(s.home, 'my-tool');
      assert.strictEqual(b.tree, a.tree);
      assert.doesNotMatch(fs.readFileSync(copy, 'utf8'), /not confirmed/, 'add-module restores the copy');
      const at = s.requests.length;
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': again(b, 1000)}});
      await until(() => run().ownSeen['my-tool'].addedAt === new Date(1000).toISOString());
      assert.deepStrictEqual(asksOf(s, at), ['unload my-tool', 'load my-tool']);
      assert.deepStrictEqual([run().ownSeen['my-tool'].state, run().loaded['my-tool']], ['loaded', a.tree]);
      assert.strictEqual(s.requests.slice(at).find((m) => m.type === 'unload').notice, 'my-tool unloaded: you added it again; loading it again');
      // the same entry, the file written again: nothing sent
      const then = s.requests.length;
      const c = placeOwn(s.home, 'my-other');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': again(b, 1000), 'my-other': c.entry}});
      await until(() => run().ownSeen['my-other'] != null);
      assert.deepStrictEqual(asksOf(s, then), ['load my-other']);
    } finally {
      s.end();
      await s.done;
    }
  });
}

test('an own module of the start\'s plan added again at the same code is loaded again; its own caller around it', {skip: OWN_SKIP}, async () => {
  let a = null;
  let b = null;
  const s = await running({beforeStart: (home) => {
    b = placeOwn(home, 'my-b');
    a = placeOwn(home, 'my-a', {calls: ['my-b/toolService.run']});
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': b.entry, 'my-a': a.entry}});
  }});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    await until(() => run().ownSeen != null);
    const at = s.requests.length;
    writeOwnRecord(b.where, {v: 1, modules: {'my-b': again(b, 1000), 'my-a': a.entry}});
    await until(() => run().ownSeen['my-b'].addedAt === new Date(1000).toISOString());
    assert.deepStrictEqual(asksOf(s, at), ['unload my-a', 'unload my-b', 'load my-b', 'load my-a']);
    assert.strictEqual(s.requests.slice(at).find((m) => m.type === 'unload').notice, 'my-a unloaded: my-b, which it calls, was added again; loading it again');
  } finally {
    s.end();
    await s.done;
  }
});

test('an own module added again whose unload is refused: a restart, though its code is loaded', {skip: OWN_SKIP}, async () => {
  let refuse = false;
  const s = await running({answer: (m) => (m.type === 'unload' && refuse ? {ok: false, code: 'CONTROL_BUSY'} : {ok: true})});
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    refuse = true;
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': again(a, 1000)}});
    await until(() => run().ownSeen['my-tool'].addedAt === new Date(1000).toISOString());
    assert.deepStrictEqual(run().ownSeen['my-tool'], {addedAt: new Date(1000).toISOString(), state: 'restart', again: true});
    // (tried again at the next apply)
    refuse = false;
    const b = placeOwn(s.home, 'my-other');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': again(a, 1000), 'my-other': b.entry}});
    await until(() => run().ownSeen['my-other'] != null);
    assert.strictEqual(run().ownSeen['my-tool'].state, 'loaded');
  } finally {
    s.end();
    await s.done;
  }
});

for (const gone of [false, true]) {
  test(`an own module whose copy ${gone ? 'went' : 'changed'} while it was being unloaded is not loaded, and said so, to the overview too`, {skip: OWN_SKIP}, async () => {
    let copy = null;
    const s = await running({answer: (m) => {
      if (m.type === 'unload' && copy != null && fs.existsSync(copy)) {
        if (gone) { fs.chmodSync(path.dirname(copy), 0o755); fs.renameSync(copy, `${copy}-away`); } else { fs.chmodSync(path.join(copy, 'api.json'), 0o644); fs.appendFileSync(path.join(copy, 'api.json'), '// not confirmed\n'); }
      }
      return {ok: true};
    }});
    try {
      const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
      const held = () => JSON.parse(fs.readFileSync(s.args()[s.args().indexOf('--heldBackFile') + 1], 'utf8')).modules.filter((m) => m.name === 'my-tool').map((m) => m.reason);
      const a = placeOwn(s.home, 'my-tool');
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
      await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
      const at = s.requests.length;
      // (each state the overview was given, and each the line waits on, from here)
      const seen = [];
      const told = setInterval(() => { try { const x = `${JSON.stringify(held())} ${run().ownSeen['my-tool'].state}`; if (seen.at(-1) !== x) seen.push(x); } catch (e) { /* being written */ } }, 1);
      copy = ownTree.copyDir(a.where, 'my-tool', a.tree);
      writeOwnRecord(a.where, {v: 1, modules: {'my-tool': again(a, 1000)}});
      const line = `not loading my-tool: ${gone ? 'its copy is gone' : 'its files changed since you added it'}: run \`${said(s.home, `add-module "${a.entry.from}"`)}\` again`;
      await until(() => notices(s).some(([, t]) => t === toldAs(line)));
      clearInterval(told);
      assert.deepStrictEqual(asksOf(s, at), ['unload my-tool']);
      assert.deepStrictEqual([run().ownSeen['my-tool'].addedAt, run().ownSeen['my-tool'].state, run().ownSeen['my-tool'].kind, run().loaded['my-tool']], [new Date(1000).toISOString(), 'kept', gone ? 'gone' : 'changed', undefined]);
      assert.ok(!seen.some((x) => /restart/.test(x)), seen.join(' | '));
    } finally {
      s.end();
      await s.done;
    }
  });
}

test('an own module stopped for good is loaded again once it is added again', {skip: OWN_SKIP}, async () => {
  const s = await running();
  try {
    const run = () => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
    const a = placeOwn(s.home, 'my-tool');
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
    await until(() => run().ownSeen != null && run().ownSeen['my-tool'] != null);
    s.ask({type: 'module-stopped', name: 'my-tool', code: 'MODULE_CRASHED', when: 'restart'});
    await until(() => run().stopped['my-tool'] != null);
    const at = s.requests.length;
    writeOwnRecord(a.where, {v: 1, modules: {'my-tool': again(a, 1000)}});
    await until(() => run().ownSeen['my-tool'].addedAt === new Date(1000).toISOString());
    assert.deepStrictEqual(asksOf(s, at), ['load my-tool']);
    assert.deepStrictEqual([run().ownSeen['my-tool'].state, run().stopped['my-tool']], ['loaded', undefined]);
  } finally {
    s.end();
    await s.done;
  }
});

// the medium on #113's round 1: a callee that moves between own and a pack
// is a code change on either side
test('ownCodeChanged: a callee whose version is a tree on either side, and differs', () => {
  const {ownCodeChanged} = require('../lib/in-place');
  const t1 = 'a'.repeat(64);
  const t2 = 'b'.repeat(64);
  assert.strictEqual(ownCodeChanged({x: t1}, {x: t2}), 'x');
  assert.strictEqual(ownCodeChanged({x: t1}, {x: '1.2.0'}), 'x');
  assert.strictEqual(ownCodeChanged({x: '1.2.0'}, {x: t1}), 'x');
  assert.strictEqual(ownCodeChanged({x: '1.2.0'}, {x: '1.3.0'}), null);
  assert.strictEqual(ownCodeChanged({x: t1}, {x: t1}), null);
});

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
const loadedOther = (s) => JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8')).loaded['@countinghouse/ch-pack-other'] != null;
test('a runtime that speaks CONTROL_KEPT_UNKNOWN: the load is sent again shortly, nothing said, and loads once it can', async () => {
  let n = 0;
  const h = handedRetries();
  const s = await otherRefusedBy(null, {codes: KEPT_CODES, keptSchedule: h.keptSchedule,
    answer: (m) => (m.type === 'load' && m.name === '@countinghouse/ch-pack-other' && (n += 1) <= 2 ? {ok: false, code: 'CONTROL_KEPT_UNKNOWN', message: 'x'} : {ok: true})});
  try {
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => loadedOther(s));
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
    await until(() => /ch-pack-other[^\n]*: not applied in place \(CONTROL_KEPT_UNKNOWN\)/.test(s.f.err));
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
    await until(() => loadedOther(s));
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

// Optional calls (the medium review's 1, round 2): a part this start loaded without its credential, reached only
// optionally, keeps its pack loaded when its credential is added while running: the runtime has no slot for it until a
// restart, so it still runs without one, and the applier judges it as it was at start -- never an unload
const optionalPart = (home) => {
  const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
  const rec = require('../lib/module-record').readModulesRecord(where);
  const dir = require('../lib/store-paths').versionDir(where, '@countinghouse/ch-pack-ci-failure-triage', rec.modules['@countinghouse/ch-pack-ci-failure-triage'].version);
  const pj = path.join(dir, 'package.json');
  const mode = fs.statSync(pj).mode;
  fs.chmodSync(dir, 0o755); fs.chmodSync(pj, 0o644);
  const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
  const toGithub = pkg.countinghouse.calls.filter((c) => c.startsWith('ch-access-github/'));
  fs.writeFileSync(pj, JSON.stringify({...pkg, countinghouse: {...pkg.countinghouse, optionalCalls: toGithub, optionalWithout: {'ch-access-github': 'no run is read'}}}));
  fs.chmodSync(pj, mode);
};

test('an optional part\'s credential added while running keeps its pack loaded (it waits for a restart)', async () => {
  const optional = optionalPart;
  const s = await running({bound: null, beforeStart: optional, deep: true});
  try {
    await until(() => s.args() != null);
    assert.ok(s.args().some((a, i) => s.args()[i - 1] === '--partDir' && a.includes('ch-access-github')), 'started with the part, without its credential');
    bindAccess(s.home);
    // (a later change makes the applier read the credentials again)
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.deepStrictEqual(s.requests.filter((m) => m.type === 'unload').map(named), [], 'nothing unloaded');
    // (and told once, the pack's own phrase, the restart whole)
    const line = 'ch-pack-ci-failure-triage: on; ch-access-github\'s credential was added after this start, so no run is read until the next start: restart your client';
    await until(() => notices(s).some(([, t]) => t === line));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 25000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout' && m.value === 25));
    assert.strictEqual(notices(s).filter(([, t]) => t === line).length, 1, 'told once');
  } finally {
    s.end();
    await s.done;
  }
});

// the Fable high on #250, 2: a pack turned on after start loads with its optional part waived; adding the credential then
// waits for a restart as for a part start waived -- never an unload
test('a pack turned on while running, its optional part without a credential: adding the credential unloads nothing', async () => {
  const s = await running({bound: null, deep: true, beforeStart: (home) => {
    optionalPart(home);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': false}}));
  }});
  try {
    await until(() => s.args() != null);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true}}));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-ci-failure-triage'));
    bindAccess(s.home);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true, requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.deepStrictEqual(s.requests.filter((m) => m.type === 'unload').map(named), [], 'nothing unloaded');
  } finally {
    s.end();
    await s.done;
  }
});

// a start with an optional part waived, at a home (set by COUNTINGHOUSE_HOME, as every home here) as long as a user's
// or far longer: what the pack loses told whole, then the command whole on its own notice,
// or -- where even the command can't fit -- no such notice; the terminal has both lines whole
for (const deep of [true, 'long', 'far']) {
  test(`a start at a ${deep === true ? 'user-length' : deep === 'long' ? 'long' : 'far longer'} home, an optional part without a credential: what it loses whole, the command whole or not told`, {skip: deep === 'far' && process.platform === 'win32' && 'a path past what Windows tools take'}, async () => {
    const s = await running({bound: null, deep, beforeStart: optionalPart});
    try {
      const meaning = 'ch-pack-ci-failure-triage: on; no run is read, since its optional part ch-access-github has no credential.';
      await until(() => notices(s).some(([, t]) => t === meaning));
      // (and a later change applied, so every notice start told has arrived)
      fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
      await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
      const told = notices(s).map(([, t]) => t);
      assert.strictEqual(told.filter((t) => t === meaning).length, 1, told.join(' | '));
      const adds = told.filter((t) => t.startsWith('To add the credential: '));
      const command = said(s.home, 'credentials add ch-access-github');
      const whole = `To add the credential: \`${command}\``;
      if ([...whole].length <= 200) assert.deepStrictEqual(adds, [whole], told.join(' | '));
      else assert.ok(adds.every((t) => [...t].length <= 200 && /^To add the credential: `[^`]+credentials add ch-access-github`$/.test(t)), adds.join(' | '));
      if (deep === 'far') assert.deepStrictEqual(adds, [], 'a home so long no command fits: none told');
      if (adds.length > 0) assert.strictEqual(told.indexOf(adds[0]), told.indexOf(meaning) + 1, 'right after what it loses');
      for (const t of told) assert.ok(!t.includes('…') || !/credentials add/.test(t), `no command cut short: ${t}`);
      assert.ok(s.f.err.includes(`${meaning}\nTo add the credential: \`${command}\``), 'the terminal: both lines, whole');
    } finally {
      s.end();
      await s.done;
    }
  });
}

// a pack turned on while running with an optional part waived: told once, in start's words (what the pack loses and the
// command that adds a credential; for a gh login that gave no token, gh's own reason once for the part), as start and
// status say it
test('a pack turned on while running, its optional part without a credential: what it loses is told once, in start\'s words', async () => {
  // (deep: a launcher path as long as a user's, so the line is fitted to the cut on every machine, as at a user's home)
  const s = await running({bound: null, deep: true, beforeStart: (home) => {
    optionalPart(home);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': false}}));
  }});
  try {
    await until(() => s.args() != null);
    // (to the client: what it loses, whole, then the command on a notice of its own; the terminal: the one line)
    const meaning = 'ch-pack-ci-failure-triage: on; no run is read, since its optional part ch-access-github has no credential.';
    const add = `To add the credential: \`${said(s.home, 'credentials add ch-access-github')}\``;
    assert.ok(!notices(s).some(([, t]) => t === meaning || t === add), 'not told while the pack is off');
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true}}));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-ci-failure-triage'));
    await until(() => notices(s).some(([, t]) => t === add));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true, requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    const told = notices(s).map(([, t]) => t);
    assert.strictEqual(told.filter((t) => t === meaning).length, 1, `told once: ${told.join(' | ')}`);
    assert.strictEqual(told.filter((t) => t === add).length, 1, `told once: ${told.join(' | ')}`);
    assert.strictEqual(told.indexOf(add), told.indexOf(meaning) + 1, 'the command right after what it loses');
    assert.strictEqual(s.f.err.split(`${meaning}\n${add}\n`).length - 1, 1, `the terminal: both lines, whole, once: ${s.f.err}`);
  } finally {
    s.end();
    await s.done;
  }
});

test('a pack turned on while running, its optional part\'s gh login giving no token: the line and gh\'s reason, each told once', async () => {
  const s = await running({bound: 'gh', beforeStart: (home) => {
    optionalPart(home);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': false}}));
  }});
  try {
    await until(() => s.args() != null);
    const line = 'ch-pack-ci-failure-triage: on; no run is read, since its optional part ch-access-github got no token from your gh login (see ch-access-github)';
    const why = /^ch-access-github: gh gave no token: run `[^`]+credentials add ch-access-github` \(.+\)$/;
    assert.ok(!notices(s).some(([, t]) => t === line || why.test(t)), 'not told while the pack is off');
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true}}));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-ci-failure-triage'));
    await until(() => notices(s).some(([, t]) => t === line) && notices(s).some(([, t]) => why.test(t)));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true, requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.strictEqual(notices(s).filter(([, t]) => t === line).length, 1, 'the line told once');
    assert.strictEqual(notices(s).filter(([, t]) => why.test(t)).length, 1, 'gh\'s reason told once');
  } finally {
    s.end();
    await s.done;
  }
});

// (and only once it is loaded: a load the runtime refuses is said as refused, never as on)
test('a pack turned on while running whose load is refused: its optional part\'s line is not told', async () => {
  const s = await running({bound: null, answer: (m) => (m.type === 'load' ? {ok: false, code: 'MODULE_INVALID'} : {ok: true}), beforeStart: (home) => {
    optionalPart(home);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': false}}));
  }});
  try {
    await until(() => s.args() != null);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true}}));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === '@countinghouse/ch-pack-ci-failure-triage'));
    await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-ci-failure-triage' && h.problem != null));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.ci-failure-triage': true, requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.ok(!notices(s).some(([, t]) => /optional part ch-access-git/.test(t)), JSON.stringify(notices(s)));
  } finally {
    s.end();
    await s.done;
  }
});

// the Fable high on #250, 3: a credential removed while running, its part reached only optionally: the pack stays up, loaded
// again without the part's old slot (no credential keeps the caller), said once
test('an optional part\'s credential removed while running: its pack is loaded again without it, never left down', async () => {
  const s = await running({deep: true, beforeStart: optionalPart});
  try {
    await until(() => s.args() != null);
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    const scenario = '@countinghouse/ch-pack-ci-failure-triage';
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === scenario));
    const unload = s.requests.find((m) => m.type === 'unload' && named(m) === scenario);
    assert.strictEqual(unload != null ? unload.notice : null, 'ch-pack-ci-failure-triage: ch-access-github\'s credential was removed, so no run is read from now on; the pack goes on working without it', JSON.stringify(unload));
    const load = s.requests.find((m) => m.type === 'load' && named(m) === scenario);
    assert.ok(load.credentials == null || load.credentials[ACCESS] == null, `no slot for the part: ${JSON.stringify(load.credentials)}`);
    // (and once: a later change sends no second unload)
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 20000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    assert.strictEqual(s.requests.filter((m) => m.type === 'unload').length, 1, JSON.stringify(s.requests.map((m) => m.type)));
  } finally {
    s.end();
    await s.done;
  }
});

// both packs: one calls the part optionally, the other needs it. Its credential removed while running unloads only the
// pack that needs it, saying why; the other is loaded again without the part's slot
test('an optional part another pack needs: its credential removed while running unloads only the pack that needs it', async () => {
  const OTHER = '@countinghouse/ch-pack-other';
  const home = tmp('ch-home-');
  const r = release({extra: {[OTHER]: {countinghouse: {role: 'scenario', calls: ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go', 'ch-access-github/githubService.listRuns']}}}});
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  assert.strictEqual(await addPack({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  bindAccess(home);
  optionalPart(home);
  const s = await running({home});
  try {
    await until(() => s.args() != null);
    // (both packs started: the unload below is of a pack that was running)
    for (const p of [/ch-pack-ci-failure-triage/, /ch-pack-other/]) assert.ok(s.args().some((a, i, all) => all[i - 1] === '--loadModule' && p.test(String(a))), String(p));
    require('../lib/credential-store').unbind(s.home, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
    await until(() => s.requests.some((m) => m.type === 'unload' && named(m) === OTHER));
    await until(() => s.requests.some((m) => m.type === 'load' && named(m) === SCENARIO));
    const unload = s.requests.find((m) => m.type === 'unload' && named(m) === OTHER);
    assert.match(unload.notice, /^ch-pack-other unloaded: it calls ch-access-github, which /, JSON.stringify(unload));
    const load = s.requests.find((m) => m.type === 'load' && named(m) === SCENARIO);
    assert.ok(load.credentials == null || load.credentials[ACCESS] == null, `no slot for the part: ${JSON.stringify(load.credentials)}`);
    // (two more applies, each seen through: still not loaded again)
    await settled(s);
    assert.ok(!s.requests.some((m) => m.type === 'load' && named(m) === OTHER), 'the pack that needs it is not loaded again');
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
    await until(() => triageRun(s)[REDACT] === '0.2.0');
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
    await until(() => /ch-pack-ci-failure-triage[^\n]*not applied in place \(CONTROL_BUSY\)/.test(s.f.err));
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
    await until(() => /ch-pack-other[^\n]*not applied in place \(CONTROL_BUSY\)/.test(s.f.err));
    assert.ok(h.retries.length <= 5, `its own retries, bounded: ${h.retries.length}`);
    const settled = h.retries.length;
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(h.retries.length, settled, 'no retry after the last');
  } finally {
    s.end();
    await s.done;
  }
});
