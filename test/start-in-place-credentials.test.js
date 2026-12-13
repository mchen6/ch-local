'use strict';
require('./tmp-dirs');
// Packs in place: credentials and modules changed while a start runs, the
// held-back list, and the user's own modules.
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
const {said, named, ACCESS, GH_ORIGIN, STORED, bindAccess, until, NOTICE_MAX, running, ceilingReader,
  notices, sentAs, withOtherOff, moduleMessageProblem, holdsToTheVectors, toldAs, loadsPack, SCENARIO,
  settled, otherRelease, stale, NEW_CODES} = require('./in-place-helpers');
const ownTree = require('../lib/own-tree');
const {writeOwnRecord} = require('../lib/own-record');
const {placeOwn, ownAsks, OWN_SKIP, asksOf} = require('./in-place-own-helpers');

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
