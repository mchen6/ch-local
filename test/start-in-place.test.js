'use strict';
require('./tmp-dirs');
// Packs in place (part 2, plan Task B3): a running start watches the home and
// applies each pack change to its runtime over the control channel: load,
// unload, reload, one at a time, each with its notice; every change in
// <home>/history.jsonl; run.json kept to what is loaded.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack, removePack} = require('../lib/packs-command');
const {start} = require('../lib/start');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm} = require('./install-helpers');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');
// a command as the home names it once an install wrote its launcher
// (lib/command-line.js); cmd: the same, as a regular expression's source
const said = (home, args) => chLocal(layout({COUNTINGHOUSE_HOME: home}), args);
const cmd = (home, args) => said(home, args).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// what a control request names: a load's or unload's name, a reload's names
// (the module form, #413 section 7.3)
const named = (m) => (m.name != null ? m.name : (Array.isArray(m.names) ? m.names.join(',') : undefined));
const editRecord = (...a) => require('./store-helpers').editHome(...a);
const ACCESS = '@countinghouse/ch-access-github';
const GH_ORIGIN = 'https://api.githubcopilot.com';
// a test home's stored value (no real token's shape)
const STORED = 'test-stored-value-1';
// (bound as an add binds it: with the endpoint and tools the test release's ch-access-github declares, so no start
// narrows it -- every remote names its tools, step 3)
const ACCESS_REMOTE = require('./install-helpers').PACKAGES[ACCESS][1].remotes[0];
const ACCESS_ENDPOINT = {url: ACCESS_REMOTE.url, headers: {}, tools: ACCESS_REMOTE.tools};
const bindAccess = (home, source = 'stored') => require('../lib/credential-store').bind(home, ACCESS, 'GITHUB_TOKEN',
  source === 'gh' ? {origin: GH_ORIGIN, source: 'gh', endpoint: ACCESS_ENDPOINT} : {origin: GH_ORIGIN, source: 'stored', value: STORED, endpoint: ACCESS_ENDPOINT}, {held: require('./store-helpers').FIXTURE_HELD});
const TRIAGE_LOADED = {'@countinghouse/ch-pack-ci-failure-triage': '0.1.0', '@countinghouse/ch-access-github': '0.1.0', '@countinghouse/ch-step-redact': '0.1.0'};
const until = async (cond, ms = 10000) => {
  for (const t = Date.now(); Date.now() - t < ms; await new Promise((r) => setTimeout(r, 20))) if (cond()) return;
  throw new Error('timed out waiting');
};

// A running start over an installed home, with a runtime that answers each
// control request with `answer(msg)` (default ok) and runs until end().
// env: start's environment (no credential: a credential is a module's own,
// in the store, #413 section 6.9)
// bound: ch-access-github's stored credential: 'stored' (a test value, the
// default), 'gh' (its source gh: ghToken answers), or null (none)
// shared: as ch-local daemon runs the shared runtime (a session with the home)
// ghToken: what gh auth token answers (a shared runtime's GitHub token comes
// from gh only), else gh is not logged in
// home: start again on a home a running() made (a runtime restart), without installing
// release: the running release's allowlist (a withdrawn pack's tests), else the shipped one
// clientAncestry: what start's may-elicit reads of the client's ancestry. Read
// for real it can take more than check()'s 3 s on a loaded Windows runner,
// which answers "client settings unreadable" (fail closed, as it should), so
// the tests here are given it read already (ch-local's intermittent
// may-elicit failure on main ed73a358); lib/client-conditions' own tests
// cover the read and the wait.
// The final pass on #134 (M1, L2): every notice a start tells, in every case
// below, fits the runtime's 200-character notice cut at a user's home (the
// launcher path as long as a typical one: test/notice-length.js), so no
// command in it arrives cut. Checked after each test, for each start in it.
const NOTICE_MAX = 200;
const runs = [];
test.afterEach(() => {
  const {atRealisticHome} = require('./notice-length');
  const long = [];
  for (const requests of runs.splice(0)) {
    // (a notice fitted to the cut -- its explanation cut, "…", before the
    // command, or gone but for the module's name -- is measured as sent: fitted
    // to its own launcher path; any other at a user's home)
    // (a notice told, and one carried by a load or an unload)
    for (const m of requests) {
      const text = m.type === 'notice' ? m.text : typeof m.notice === 'string' ? m.notice : null;
      if (text == null) continue;
      const len = /…|^(?:[\w@./-]+: )?[a-z ]{0,20}`/.test(text) ? [...text].length : atRealisticHome(text);
      if (len > NOTICE_MAX) long.push(`${len}: ${text}`);
    }
  }
  assert.deepStrictEqual(long, [], 'a notice past the runtime\'s cut');
});

async function running({answer = () => ({ok: true}), timeoutMs, passThrough = [], duringSpawn = null, beforeStart = null, shared = false, ghToken = null, home: reuse = null, deep = false,
  env = {}, bound = 'stored', clientAncestry = Promise.resolve({lines: null, policyPresent: false}), release: running_release = null, heldRetryMs = null, keptRetryMs = null, keptSchedule = null, codes = undefined} = {}) {
  // (deep: a home whose launcher path is as long as a user's, or longer:
  // the notices' 200 characters are measured with it -- #147's M3; 'long':
  // one far longer, where a line is cut before its command; 'far': one whose
  // command alone passes the cut)
  const home = reuse != null ? reuse : deep ? (() => { const d = path.join(tmp('ch-home-'), deep === 'long' ? 'alexandra'.repeat(7) : deep === 'far' ? 'alexandra'.repeat(22) : 'alexandra'); fs.mkdirSync(d, {mode: 0o700}); return path.join(d, '.countinghouse'); })() : tmp('ch-home-');
  const r = reuse != null ? null : release();
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  if (reuse == null) assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, cmd(), r.allow), 0);
  // (told, as a 1.1 `install --pack` leaves a home: bin/ch-local.js's offerAuto, which install() itself doesn't run)
  require('../lib/auto-default').markTold(home);
  if (reuse == null && bound != null) bindAccess(home, bound);
  if (beforeStart != null) beforeStart(home);
  const f = fakeIo({env: {COUNTINGHOUSE_HOME: home, ...env}, homedir: '/nowhere'});
  Object.assign(f, {pid: 4242, hostname: 'box-1', cwd: home, alive: () => true, trapSignals: () => () => {}, exit: () => {}, controlTimeoutMs: timeoutMs, clientAncestry});
  // the running ch-local is the one the home holds (the npm stub's 0.2.0); a
  // test makes this process stale by giving it another (lib/packs.js
  // recordRelease)
  f.selfVersion = '0.2.0';
  if (heldRetryMs != null) f.heldRetryMs = heldRetryMs;
  if (keptRetryMs != null) f.keptRetryMs = keptRetryMs;
  if (keptSchedule != null) f.keptSchedule = keptSchedule;
  // release: the running release's allowlist, for a withdrawn pack's tests (else the shipped one)
  // (by default fakeIo's: the packs the home holds are listed)
  if (running_release != null) f.release = running_release;
  if (ghToken != null) f.exec = async (c) => (c === 'gh' ? {status: 0, stdout: `${ghToken}\n`, stderr: ''} : {status: 0, stdout: '', stderr: ''});
  const requests = [];
  let end = null;
  let listener = null;
  let spawnedArgs = null;
  let spawnedEnv = null;
  f.spawn = (c, args, o = {}) => {
    spawnedArgs = args;
    spawnedEnv = o.env;
    if (duringSpawn != null) duringSpawn(home);
    return {
      kill: () => {},
      exited: new Promise((resolve) => { end = resolve; }),
      send: (msg) => {
        requests.push(msg);
        const reply = answer(msg);
        // delayMs: the runtime answers that much later
        if (reply != null) {
          const {delayMs, ...fields} = reply;
          setTimeout(() => listener({id: msg.id, ...fields}), delayMs || 0);
        }
      },
      // as the runtime does once it listens (countinghouse #210)
      // (codes: the control codes this runtime says it answers with, as a
      // runtime with countinghouse's codes does; none: an older one, 8.0.0)
      onMessage: (fn) => { listener = fn; setImmediate(() => fn(codes === undefined ? {type: 'ready'} : {type: 'ready', codes})); }
    };
  };
  const done = start({passThrough, session: shared ? {home, socket: path.join(home, 'run', 'daemon', 's')} : null}, f);
  await until(() => end != null);
  const runDir = () => path.join(home, 'run', fs.readdirSync(path.join(home, 'run'))[0]);
  runs.push(requests);
  return {home, r, f, requests, cmd, done, args: () => spawnedArgs, env: () => spawnedEnv, end: () => end(0), runDir, ask: (m) => listener(m),
    history: () => (fs.existsSync(path.join(home, 'history.jsonl')) ? fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])};
}

test('start spawns its runtime with the control channel', async () => {
  const s = await running();
  assert.deepStrictEqual(s.args().slice(s.args().indexOf('--controlChannel'), s.args().indexOf('--controlChannel') + 2), ['--controlChannel', 'ipc']);
  // where every module loaded, at start or in place, may be (#413 section
  // 7.2): the module store and the user's own modules' copies (B-own-add),
  // never the app, which holds the runtime
  const roots = s.args().flatMap((a, i) => (s.args()[i - 1] === '--modulesRoot' ? [a] : []));
  assert.deepStrictEqual(roots, [path.join(s.home, 'module-store'), path.join(s.home, 'own')]);
  assert.ok(!s.args().includes('--packsRoot'));
  s.end();
  assert.strictEqual(await s.done, 0);
});

// No pack can load (no GitHub token: gh not logged in, none in the
// environment): the runtime still starts, serving ch-local's own tools, and
// the session is told which packs are not loaded and why, so the agent can
// say what to do. Per-session start and the daemon's runtime alike (#54's
// diagnosis: the daemon's runtime ended before it listened).
test('no pack has its credential: the runtime starts with no pack, and the client is told which and why', async () => {
  const s = await running({bound: null});
  try {
    assert.ok(!s.args().includes('--loadModule'), `no pack loaded: ${s.args().join(' ')}`);
    await until(() => [/credentials add ch-access-github/, /no module is loaded this start/].every((re) => notices(s).some(([, t]) => re.test(t))));
    const told = notices(s).map(([, t]) => t);
    const why = told.find((t) => /credentials add/.test(t));
    assert.strictEqual(why, toldAs(`not loading ch-pack-ci-failure-triage: it calls ch-access-github, which needs a credential: run \`${said(s.home, 'credentials add ch-access-github')}\``));
    assert.ok(why.endsWith(`ch-local.js" credentials add ch-access-github\``) && [...why].length <= NOTICE_MAX, why);
    assert.match(s.f.err, /not loading ch-pack-ci-failure-triage: it calls ch-access-github, which needs a credential: run `[^`]+ credentials add ch-access-github`/);
    assert.doesNotMatch(why, /\(above\)/, 'self-contained: the client never saw a line above');
    assert.ok(told.some((t) => /no module is loaded this start/.test(t)), told.join(' | '));
  } finally {
    s.end();
    assert.strictEqual(await s.done, 0);
  }
});

test('add-pack while running: one load request in the module form, each module by its store directory, with its notice; history and run.json follow', async () => {
  const s = await running();
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.length === 1);
  const [load] = s.requests;
  assert.strictEqual(load.type, 'load');
  // the runtime knows a pack by its scenario's package name (countinghouse #205)
  assert.strictEqual(load.name, '@countinghouse/ch-pack-other');
  assert.strictEqual(load.notice, 'ch-pack-other added 0.3.0');
  // the module form (#413 section 7.3): no scenario path, pack, global or
  // credentials file; each module's store directory
  assert.deepStrictEqual(Object.keys(load.dirs).sort(), ['@countinghouse/ch-pack-other', '@countinghouse/ch-step-other', '@countinghouse/ch-step-redact']);
  assert.strictEqual(load.dirs['@countinghouse/ch-pack-other'], path.join(s.home, 'module-store', '@countinghouse', 'ch-pack-other', '0.3.0'));
  for (const f of ['scenario', 'pack', 'global', 'remoteCredentials']) assert.ok(!(f in load), f);
  assert.ok(!('deviceConfigDir' in load), 'the runtime uses its own --deviceConfigPath');
  await until(() => s.history().length === 1);
  assert.deepStrictEqual((({module, change, notice, by}) => ({module, change, notice, by}))(s.history()[0]), {module: '@countinghouse/ch-pack-other', change: 'added', notice: 'ch-pack-other added 0.3.0', by: 'start'});
  assert.ok(!JSON.stringify(s.history()).includes('secret'), 'never a value');
  // run.json names every module version this runtime holds
  const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
  assert.deepStrictEqual(run.loaded, {'@countinghouse/ch-pack-ci-failure-triage': '0.1.0', '@countinghouse/ch-access-github': '0.1.0', '@countinghouse/ch-step-redact': '0.1.0',
    '@countinghouse/ch-pack-other': '0.3.0', '@countinghouse/ch-step-other': '0.2.0'});
  assert.match(s.f.err, /ch-pack-other added 0\.3\.0/);
  s.end();
  await s.done;
});

test('remove-pack while running: one unload request; reinstalling a changed release reloads', async () => {
  const s = await running();
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.length === 1);
  assert.strictEqual(await removePack({pack: 'other'}, s.cmd()), 0);
  await until(() => s.requests.length === 2);
  assert.deepStrictEqual([s.requests[1].type, s.requests[1].name, s.requests[1].notice], ['unload', '@countinghouse/ch-pack-other', 'ch-pack-other removed']);
  const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.requests.length === 3);
  assert.deepStrictEqual([s.requests[2].type, named(s.requests[2]), s.requests[2].notice], ['reload', '@countinghouse/ch-pack-ci-failure-triage', 'ch-pack-ci-failure-triage updated 0.1.0 → 0.1.0']);
  s.end();
  await s.done;
});

test('a refused request is recorded and said, and nothing is marked loaded; a runtime that never answers is a restart', async () => {
  const s = await running({answer: (m) => (m.name === '@countinghouse/ch-pack-other' ? {ok: false, code: 'PART_VERSION_CONFLICT', message: 'two versions'} : {ok: true})});
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.history().length === 1);
  assert.match(s.history()[0].problem, /^PART_VERSION_CONFLICT/);
  assert.match(s.f.err, /ch-pack-other added 0\.3\.0: not applied in place \(PART_VERSION_CONFLICT\); restart your client/);
  const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
  assert.deepStrictEqual(run.loaded, TRIAGE_LOADED);
  s.end();
  await s.done;

  const silent = await running({answer: () => null, timeoutMs: 200});
  assert.strictEqual(await addPack({pack: 'other', from: silent.r.from}, silent.cmd(), silent.r.allow), 0);
  await until(() => silent.history().length === 1);
  assert.match(silent.f.err, /not applied in place \(CONTROL_NO_ANSWER\); restart your client/);
  silent.end();
  await silent.done;
});

test('two changes in quick succession are applied one at a time, in order; the last state is what is loaded', async () => {
  const s = await running();
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  assert.strictEqual(await removePack({pack: 'other'}, s.cmd()), 0);
  await new Promise((r) => setTimeout(r, 2500));   // past the poll, whatever the watch saw
  const kinds = s.requests.map((m) => `${m.type} ${m.name}`);
  // either both seen (load then unload) or only the final state (nothing to do)
  assert.ok(JSON.stringify(kinds) === JSON.stringify(['load @countinghouse/ch-pack-other', 'unload @countinghouse/ch-pack-other']) || kinds.length === 0, JSON.stringify(kinds));
  const run = JSON.parse(fs.readFileSync(path.join(s.runDir(), 'run.json'), 'utf8'));
  assert.deepStrictEqual(run.loaded, TRIAGE_LOADED);
  s.end();
  await s.done;
});

// countinghouse #205: the runtime keys the packs it holds by their scenario's
// package name, those given at start (--loadModule) and those loaded in place
// alike, and refuses a name it does not hold. A stub runtime that does the
// same: every change is applied, and a removed pack (gone from packs.json)
// is still unloaded by its scenario's name.
test('the runtime is sent each pack\'s scenario package name: loaded at start, added, removed, reloaded', async () => {
  const held = new Set();
  let refusals = 0;
  const s = await running({answer: (m) => {
    if (!['load', 'unload', 'reload'].includes(m.type)) return {ok: true};
    if (m.type === 'load') { if (held.has(m.name)) { refusals++; return {ok: false, code: 'CONTROL_FAILED'}; } held.add(m.name); return {ok: true}; }
    if (!held.has(named(m))) { refusals++; return {ok: false, code: 'CONTROL_FAILED', message: `${named(m)} is not loaded`}; }
    if (m.type === 'unload') held.delete(m.name);
    return {ok: true};
  }});
  // what start loaded, as the runtime names it: each --loadModule's package name
  const args = s.args();
  args.forEach((a, i) => { if (args[i - 1] === '--loadModule') held.add(JSON.parse(fs.readFileSync(path.join(a, 'package.json'), 'utf8')).name); });
  assert.ok(held.has('@countinghouse/ch-pack-ci-failure-triage'), JSON.stringify([...held]));
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.filter((m) => m.type !== 'set').length === 1);
  assert.strictEqual(await removePack({pack: 'other'}, s.cmd()), 0);
  await until(() => s.requests.filter((m) => m.type !== 'set').length === 2);
  const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.requests.filter((m) => m.type !== 'set').length === 3);
  assert.deepStrictEqual(s.requests.filter((m) => m.type !== 'set').map((m) => `${m.type} ${named(m)}`),
    ['load @countinghouse/ch-pack-other', 'unload @countinghouse/ch-pack-other', 'reload @countinghouse/ch-pack-ci-failure-triage']);
  assert.strictEqual(refusals, 0);
  await until(() => s.history().length === 3);
  assert.deepStrictEqual(s.history().map((h) => [h.module, h.problem]), [['@countinghouse/ch-pack-other', undefined], ['@countinghouse/ch-pack-other', undefined], ['@countinghouse/ch-pack-ci-failure-triage', undefined]],
    'the history names the module (L2a: by module)');
  s.end();
  await s.done;
});

// A pack the record names whose modules are not in the module store (a
// record edited by hand, an install cut short) is not loaded in place, and
// the user is told to run ch-local install, which places them.
test('a pack whose modules are not in the module store is not loaded in place: said and recorded, "run ch-local install"', async () => {
  const s = await running();
  const rec = JSON.parse(fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8'));
  const {writeModulesRecord} = require('../lib/module-record');
  const {roleOf} = require('./store-helpers');
  writeModulesRecord({modulesRecord: path.join(s.home, 'modules.json')}, {...rec, packs: {...rec.packs, other: {from: {release: '0.2.0'}, modules: {'@countinghouse/ch-pack-other': '0.3.0'}}}},
    {roleOf: roleOf(s.home), release: {packs: {'ci-failure-triage': {packages: Object.keys(TRIAGE_LOADED)}, other: {packages: ['@countinghouse/ch-pack-other']}}}});
  await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null));
  // (nothing loaded; the held-back list re-read, now naming the pack as
  // missing: A-firstrun d1; the reread follows the history line, so it is
  // waited for)
  await until(() => s.requests.some((m) => m.type === 'reread' && m.what === 'held-back'));
  assert.deepStrictEqual(s.requests.filter((m) => m.type !== 'set' && m.type !== 'notice').map((m) => m.type + (m.what ? ` ${m.what}` : '')), ['reread held-back'], 'nothing loaded: the sessions are told why');
  const held = JSON.parse(fs.readFileSync(s.args()[s.args().indexOf('--heldBackFile') + 1], 'utf8')).modules;
  assert.ok(held.some((e) => e.name === '@countinghouse/ch-pack-other' && e.reason === 'missing'), JSON.stringify(held));
  assert.match(s.history().find((h) => h.problem != null).problem, new RegExp(`its files are missing; run \`${cmd(s.home, 'install')}\` again`));
  assert.match(s.f.err, new RegExp(`not loading ch-pack-other: its files are missing; run \`${cmd(s.home, 'install')}\` again`));
  s.end();
  await s.done;
});

test('a change that cannot be applied in place is said, never fatal: start runs on', async () => {
  const s = await running();
  // the record replaced by one that cannot be read
  fs.writeFileSync(path.join(s.home, 'modules.json'), '{');
  await until(() => /the home cannot be read .*nothing applied/.test(s.f.err));
  assert.deepStrictEqual(s.requests.filter((m) => m.type !== 'set'), []);
  s.end();
  assert.strictEqual(await s.done, 0);
});

test('a setting changed between start reading the home and watching it is still applied', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running({
    duringSpawn: (home) => setSetting(layout({COUNTINGHOUSE_HOME: home}), 'maxOutputBytes', '8MiB', {by: 'cli'})});
  await until(() => s.requests.some((m) => m.type === 'set'));
  assert.deepStrictEqual(s.requests.filter((m) => m.type === 'set').map((m) => [m.name, m.value]), [['maxOutputBytes', 8 * 1024 * 1024]]);
  s.end();
  await s.done;
});

test('after a runtime update, packs are not loaded or reloaded into the old runtime: said once, and recorded', async () => {
  const s = await running();
  const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0', countinghouse: '8.0.1'}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => /a runtime update applies at the next start/.test(s.f.err));
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepStrictEqual(s.requests.filter((m) => m.type === 'reload' || m.type === 'load'), []);
  assert.strictEqual(s.history().filter((e) => e.change === 'runtime update').length, 1);
  s.end();
  await s.done;
});

test('a live requestTimeout change is sent in the runtime\'s unit, seconds', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running();
  setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'requestTimeout', '20s', {by: 'cli'});
  await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
  assert.deepStrictEqual(s.requests.filter((m) => m.type === 'set').map((m) => [m.name, m.value]), [['requestTimeout', 20]]);
  s.end();
  await s.done;
});

test('a live requestTimeout change is sent in the runtime\'s seconds', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running();
  setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'requestTimeout', '20s', {by: 'cli'});
  await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
  assert.deepStrictEqual(s.requests.filter((m) => m.type === 'set').map((m) => [m.name, m.value]), [['requestTimeout', 20]]);
  s.end();
  await s.done;
});

// countinghouse part 3 while start runs (P4)
const ceilingReader = (home, ceiling) => {
  const dir = path.join(home, 'app', 'node_modules', 'countinghouse', 'lib');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'settings-ceiling.js'), `module.exports = {readCeiling: () => (${JSON.stringify(ceiling)})};\n`);
};

test('while running: an outside edit is said and recorded once; a raise is sent clamped to the ceiling; a pack it forbids is not turned on', async () => {
  const {layout} = require('../lib/home');
  const s = await running();
  try {
  const where = layout({COUNTINGHOUSE_HOME: s.home});
  assert.strictEqual(where.app, path.join(s.home, 'app'), 'the reader where the runtime is installed');
  ceilingReader(s.home, {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {maxOutputBytes: 12 * 1024 * 1024, forbid: [], modules: [], conversation: true}});
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {maxOutputBytes: 32 * 1024 * 1024, 'pack.ci-failure-triage': false}}));
  await until(() => s.requests.some((m) => m.type === 'unload'));
  await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'maxOutputBytes'));
  assert.deepStrictEqual(s.requests.filter((m) => m.type === 'set').map((m) => [m.name, m.value]), [['maxOutputBytes', 12 * 1024 * 1024]]);
  assert.match(s.f.err, /maxOutputBytes was changed outside ch-local: 16MiB -> 32MiB \(this loosens a guarding setting\)/);
  assert.match(s.f.err, /maxOutputBytes 32MiB is above the operator's ceiling: the runtime gets 12MiB/);
  const outside = s.history().filter((h) => h.change === 'changed outside ch-local').map((h) => h.setting).sort();
  assert.deepStrictEqual(outside, ['maxOutputBytes', 'pack.ci-failure-triage']);
  // turned back on by hand: the ceiling forbids turning a pack on, so it stays off
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {maxOutputBytes: 32 * 1024 * 1024, 'pack.ci-failure-triage': true}}));
  await until(() => /pack\.ci-failure-triage was changed outside ch-local: off -> on \(this loosens a guarding setting\); not applied: its operator's ceiling forbids it/.test(s.f.err));
  assert.ok(!s.requests.some((m) => m.type === 'load'), 'not loaded');
  } finally {
    s.end();
    await s.done;
  }
});

test('while running, under a ceiling that cannot be trusted: a change that loosens keeps the settings in effect, and says so', async () => {
  const {layout} = require('../lib/home');
  const s = await running();
  const where = layout({COUNTINGHOUSE_HOME: s.home});
  try {
    ceilingReader(s.home, {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it is a symbolic link'});
    // a raise and a tightening together: the raise is kept back, the tightening applies (the review of P4)
    fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {requestTimeout: 120000, maxOutputBytes: 4 * 1024 * 1024}}));
    await until(() => /requestTimeout not loosened, the values in effect kept: the operator's ceiling file \/etc\/countinghouse\/ceiling\.json cannot be trusted \(it is a symbolic link\)/.test(s.f.err));
    await until(() => s.requests.some((m) => m.type === 'set'));
    assert.deepStrictEqual(s.requests.filter((m) => m.type === 'set').map((m) => [m.name, m.value]), [['maxOutputBytes', 4 * 1024 * 1024]]);
  } finally {
    s.end();
    await s.done;
  }
});

// countinghouse part 3, section 5 (P5): never silent. What start and the
// in-place applier say about the settings reaches the client as notices.
const notices = (s) => s.requests.filter((m) => m.type === 'notice').map((m) => [m.module, m.text]);
// A notice expected whole, as sent at this test's home: whole, or -- where
// the test's home is long enough (a macOS or Windows runner's temp
// directory) that the notice is fitted to the runtime's cut -- its
// explanation cut ("…") before its last command, which arrives whole, within
// 200. At a user's home (test/notice-length.js) the whole text fits, so
// there it is always sent whole. The closing pass's CI on #155.
const sentAs = (got, full) => {
  if (typeof got !== 'string') return false;
  if (got === full) return true;
  const {atRealisticHome} = require('./notice-length');
  if (atRealisticHome(full) > 200 || [...got].length > 200) return false;
  const last = full.match(/`[^`]*`[^`]*$/);
  // (cut, or with the module's name alone before its command)
  const name = (full.match(/^(?:not loading (?:your own module )?|module )?([^:,\s]+)/) || [])[1];
  if (!/…/.test(got) && !(last != null && got.startsWith(`${name}: `))) return false;
  return last != null ? got.endsWith(last[0]) : full.startsWith(got.slice(0, got.indexOf('…')));
};

test('never silent: an outside edit found at start reaches the client once the runtime is up', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running({beforeStart: (home) => {
    const where = layout({COUNTINGHOUSE_HOME: home});
    setSetting(where, 'maxOutputBytes', '8MiB', {by: 'cli'});
    fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {maxOutputBytes: 64 * 1024 * 1024}}));
  }});
  try {
    await until(() => notices(s).length > 0);
    assert.deepStrictEqual(notices(s), [[null, 'maxOutputBytes was changed outside ch-local: 8MiB -> 64MiB (this loosens a guarding setting)']]);
    assert.match(s.f.err, /maxOutputBytes was changed outside ch-local: 8MiB -> 64MiB/, 'and on stderr');
  } finally {
    s.end();
    await s.done;
  }
});

// A5 (the final pass): in shared mode a client's restart only attaches to
// the same runtime again, so what "applies at the next start" says the way
// that restarts it: `ch-local restart`, the sessions resuming
test('A5: in shared mode, what applies at the next start names `ch-local restart`, never a client\'s restart', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  // (autoUpgrade stored off before the start: on by default, turning it on is a loosening from a stored off)
  const s = await running({shared: true, beforeStart: (home) => require('../lib/settings').setSetting(layout({COUNTINGHOUSE_HOME: home}), 'autoUpgrade', 'off', {by: 'cli'})});
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    setSetting(where, 'autoUpgrade', 'on', {by: 'cli', mayLoosen: true});
    await until(() => notices(s).some(([, t]) => /autoUpgrade loosened/.test(t)));
    const line = notices(s).find(([, t]) => /autoUpgrade loosened/.test(t))[1];
    // (a loosening hands the model no command: applying it stays the
    // user's own act -- the reviewer's high on #147, M5)
    assert.strictEqual(line, 'autoUpgrade loosened from off to on, when the shared runtime restarts');
  } finally {
    s.end();
    await s.done;
  }
});

// (and a line the user must act on goes out as a notice in shared mode,
// whose stderr is the daemon's: the reviewer's high on #147, L2, L5)
test('A5: in shared mode a setting the runtime could not take in place is told, naming `ch-local restart`', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running({shared: true, deep: true, answer: (m) => (m.type === 'set' ? {ok: false, code: 'NOT_NOW'} : {ok: true})});
  try {
    setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'requestTimeout', '10s', {by: 'cli'});
    await until(() => notices(s).some(([, t]) => /requestTimeout set to/.test(t)));
    const line = notices(s).find(([, t]) => /requestTimeout set to/.test(t))[1];
    assert.strictEqual(line, toldAs(`requestTimeout set to 10s: applies when the shared runtime restarts (\`${said(s.home, 'restart')}\`) (NOT_NOW)`));
    assert.ok(line.endsWith(' restart`) (NOT_NOW)'), line);
    assert.ok(require('./notice-length').atRealisticHome(line) <= 200, line);
  } finally {
    s.end();
    await s.done;
  }
});

// (extra certificate authorities: the runtime's TLS trust is given at its start, so a change while it runs is said, as
// the sandbox's and automatic upgrades' are: a loosening told, applying at the next start; back to none, said)
test('extraCaCerts changed while start runs: told as a loosening applying at the next start; back to none, said', {skip: process.platform === 'win32' && 'the file\'s POSIX owner and mode'}, async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running();
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    const pem = path.join(fs.realpathSync.native(tmp('ch-inplace-ca-')), 'corp-ca.pem');
    fs.writeFileSync(pem, require('node:tls').rootCertificates[0] + '\n', {mode: 0o600});
    setSetting(where, 'extraCaCerts', pem, {by: 'cli', mayLoosen: true});
    await until(() => notices(s).some(([, t]) => /^extraCaCerts loosened/.test(t)));
    assert.ok(notices(s).some(([, t]) => t === `extraCaCerts loosened from none to ${pem}, at the next start`), notices(s).map(([, t]) => t).join(' | '));
    setSetting(where, 'extraCaCerts', 'none', {by: 'cli'});
    await until(() => s.f.err.includes('extraCaCerts set to none: applies at the next start'));
  } finally {
    s.end();
    await s.done;
  }
});

test('extraCaCerts flipped twice while start runs: each change back to none is said; a long path keeps "at the next start" within the cut', {skip: process.platform === 'win32' && 'the file\'s POSIX owner and mode'}, async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running();
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    let dir = fs.realpathSync.native(tmp('ch-inplace-ca2-'));
    for (let i = 0; i < 4; i++) { dir = path.join(dir, 'a-folder-name-as-long-as-a-corporate-one-is-'.repeat(1) + i); fs.mkdirSync(dir, {mode: 0o700}); }
    const pem = path.join(dir, 'corp-ca.pem');
    fs.writeFileSync(pem, require('node:tls').rootCertificates[0] + '\n', {mode: 0o600});
    const saidNone = () => s.f.err.split('extraCaCerts set to none: applies at the next start').length - 1;
    for (const round of [1, 2]) {
      setSetting(where, 'extraCaCerts', pem, {by: 'cli', mayLoosen: true});
      await until(() => notices(s).filter(([, t]) => /^extraCaCerts loosened/.test(t)).length === round);
      setSetting(where, 'extraCaCerts', 'none', {by: 'cli'});
      await until(() => saidNone() === round);
    }
    const told = notices(s).map(([, t]) => t).filter((t) => /^extraCaCerts loosened/.test(t));
    assert.ok(pem.length > 200, String(pem.length));
    for (const t of told) {
      assert.ok([...t].length <= 200, `${[...t].length}: ${t}`);
      assert.ok(t.endsWith(', at the next start'), t);
    }
  } finally {
    s.end();
    await s.done;
  }
});

// The runtime's trust is a copy of its own, in its start's run folder: an npm call while it runs (a packs add) gets
// another, so a change of the setting meanwhile never reaches the runtime, nor a child it spawns later (Node reads
// NODE_EXTRA_CA_CERTS at its first TLS use), until it starts again
test('extraCaCerts changed while start runs: the runtime\'s copy is unchanged across a packs add, kept when set to none or system, and a child spawned after still has its trust', {skip: process.platform === 'win32' && 'the file\'s POSIX owner and mode'}, async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const tlsReal = require('node:tls');
  const dir = fs.realpathSync.native(tmp('ch-inplace-ca3-'));
  const first = path.join(dir, 'first.pem');
  const second = path.join(dir, 'second.pem');
  fs.writeFileSync(first, tlsReal.rootCertificates[0] + '\n', {mode: 0o600});
  fs.writeFileSync(second, tlsReal.rootCertificates[1] + '\n', {mode: 0o600});
  const s = await running({beforeStart: (home) => setSetting(layout({COUNTINGHOUSE_HOME: home}), 'extraCaCerts', first, {by: 'cli', mayLoosen: true})});
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    const copy = s.env().NODE_EXTRA_CA_CERTS;
    assert.strictEqual(path.dirname(copy), s.runDir(), 'in this start\'s own run folder');
    const bytes = fs.readFileSync(copy);
    setSetting(where, 'extraCaCerts', second, {by: 'cli', mayLoosen: true});
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    assert.deepStrictEqual(fs.readFileSync(copy), bytes, 'unchanged across a packs add');
    for (const v of ['none', 'system']) {
      setSetting(where, 'extraCaCerts', v, {by: 'cli', mayLoosen: true});
      await require('../lib/npm').npm(Object.assign(s.cmd(), {node: process.execPath}), ['--version'], s.home);
      assert.deepStrictEqual(fs.readFileSync(copy), bytes, `kept when set to ${v}`);
    }
    assert.deepStrictEqual(fs.readdirSync(where.run).filter((n) => /^extra-ca/.test(n)), [], 'no npm call\'s copy left');
    // (a child spawned now, as the runtime would, with the environment it was given)
    const got = require('node:child_process').execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require("node:tls").getCACertificates("extra")))'], {env: {PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: copy}});
    const fp = (pem) => new (require('node:crypto').X509Certificate)(pem).fingerprint256;
    assert.deepStrictEqual(JSON.parse(got).map(fp), [fp(tlsReal.rootCertificates[0])], 'the first file\'s certificate, not the second\'s');
  } finally {
    s.end();
    await s.done;
  }
  assert.ok(!fs.existsSync(path.dirname(s.env().NODE_EXTRA_CA_CERTS)), 'gone with its start');
});

// business's condition on #147: a loosening is never told with the restart
// that applies it. A setting loosened is line 14 (no command); a change not
// applied in place -- which may carry one, a pack turned on -- names no
// command in shared mode either
for (const deep of [true, 'long', 'far']) test(`A5: in shared mode no loosening is told with a restart command: a setting loosened, a sandbox loosened, a pack added and refused (home: ${deep})`, {skip: deep === 'far' && process.platform === 'win32' && 'a path past what Windows tools take'}, async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running({shared: true, deep, answer: (m) => (m.name === '@countinghouse/ch-pack-other' || m.type === 'set' ? {ok: false, code: 'NOT_NOW'} : {ok: true})});
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    setSetting(where, 'maxOutputBytes', '32MiB', {by: 'cli', mayLoosen: true});
    setSetting(where, 'moduleSandbox', 'audit', {by: 'cli', mayLoosen: true});
    assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
    await until(() => notices(s).some(([, t]) => /maxOutputBytes loosened/.test(t)) && notices(s).some(([, t]) => /moduleSandbox loosened/.test(t)) && notices(s).some(([, t]) => /ch-pack-other added/.test(t)));
    const told = notices(s).map(([, t]) => t);
    assert.ok(told.some((t) => /^maxOutputBytes loosened from 16MiB to 32MiB, when the shared runtime restarts \(NOT_NOW\)$/.test(t)), told.join(' | '));
    assert.ok(told.some((t) => /^moduleSandbox loosened from enforce to audit, when the shared runtime restarts$/.test(t)), told.join(' | '));
    assert.ok(told.some((t) => /^ch-pack-other added 0\.3\.0: not applied in place \(NOT_NOW\); it applies when the shared runtime restarts$/.test(t)), told.join(' | '));
    for (const t of told.filter((x) => /loosened|added/.test(x))) assert.doesNotMatch(t, / restart(?:[`?]|$)/, t);
    // (every notice within the runtime's 200, with a launcher path as long as a user's)
    assert.ok(require('../lib/command-line').chLocal(require('../lib/home').layout({COUNTINGHOUSE_HOME: s.home}), 'restart').length >= 'node "/home/alexandra/.countinghouse/bin/ch-local.js" restart'.length);
    for (const t of told) assert.ok(require('./notice-length').atRealisticHome(t) <= 200, `${t.length}: ${t}`);
  } finally {
    s.end();
    await s.done;
  }
});

// N3 (#147): in shared mode a setting applied in place is said, never told
// to every session; only what needs action is a notice
test('A5: in shared mode an applied tightening is said, not told', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const s = await running({shared: true});
  try {
    setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'maxOutputBytes', '8MiB', {by: 'cli'});
    await until(() => /maxOutputBytes set to 8MiB/.test(s.f.err));
    assert.ok(!notices(s).some(([, t]) => /maxOutputBytes/.test(t)), 'not a notice');
  } finally {
    s.end();
    await s.done;
  }
});

test('never silent: a loosening applied while running is told to the client; a tightening is not', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  // (autoUpgrade stored off before the start: it is on by default, so turning it on is a loosening from a stored off)
  const s = await running({beforeStart: (home) => require('../lib/settings').setSetting(layout({COUNTINGHOUSE_HOME: home}), 'autoUpgrade', 'off', {by: 'cli'})});
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    setSetting(where, 'maxOutputBytes', '32MiB', {by: 'cli', mayLoosen: true});
    await until(() => notices(s).length > 0);
    assert.deepStrictEqual(notices(s), [[null, 'maxOutputBytes loosened from 16MiB to 32MiB']]);
    setSetting(where, 'requestTimeout', '10s', {by: 'cli'});
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    setSetting(where, 'autoUpgrade', 'on', {by: 'cli', mayLoosen: true});
    await until(() => notices(s).length > 1);
    assert.deepStrictEqual(notices(s).slice(1), [[null, 'autoUpgrade loosened from off to on, at the next start']]);
    // an outside edit while running, of any setting: told too (spec section 5)
    fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {maxOutputBytes: 32 * 1024 * 1024, requestTimeout: 10000, autoUpgrade: true, upgradeCheck: 'weekly'}}));
    await until(() => notices(s).some(([, t]) => /upgradeCheck/.test(t)));
    assert.deepStrictEqual(notices(s).filter(([, t]) => /upgradeCheck/.test(t)), [[null, 'upgradeCheck was changed outside ch-local: daily -> weekly']]);
  } finally {
    s.end();
    await s.done;
  }
});

test('never silent: a change the settings tool kept for all sessions is applied, and is no outside edit', async () => {
  const {layout} = require('../lib/home');
  const s = await running();
  try {
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    // as the runtime's settings tool writes it: the line, then the file
    fs.appendFileSync(path.join(s.home, 'history.jsonl'), JSON.stringify({at: new Date().toISOString(), by: 'settings tool', setting: 'requestTimeout', old: 30000, new: 10000, change: 'all sessions', session: 's1'}) + '\n');
    fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {requestTimeout: 10000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
    await until(() => s.history().some((h) => h.change === 'set' && h.setting === 'requestTimeout'));
    assert.deepStrictEqual(s.history().filter((h) => h.by === 'start' && h.setting === 'requestTimeout').map((h) => h.change), ['set']);
    // what the client is told: nothing (read before the file's next change)
    assert.deepStrictEqual(notices(s), []);
    assert.doesNotMatch(s.f.err, /changed outside ch-local/);
    // a raise the user confirmed for all sessions: told as a loosening, as any
    // is, and never as one made outside
    fs.appendFileSync(path.join(s.home, 'history.jsonl'), JSON.stringify({at: new Date().toISOString(), by: 'settings tool', setting: 'maxOutputBytes', old: 16 * 1024 * 1024, new: 32 * 1024 * 1024, change: 'all sessions', confirmed: 'elicitation (a client 1.0.0)', session: 's1'}) + '\n');
    fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {requestTimeout: 10000, maxOutputBytes: 32 * 1024 * 1024}}));
    await until(() => notices(s).length > 0);
    await until(() => s.history().some((h) => h.change === 'set' && h.setting === 'maxOutputBytes'));
    assert.deepStrictEqual(notices(s), [[null, 'maxOutputBytes loosened from 16MiB to 32MiB']]);
    assert.deepStrictEqual(s.history().filter((h) => h.by === 'start').map((h) => [h.setting, h.change]), [['requestTimeout', 'set'], ['maxOutputBytes', 'set']]);
    assert.doesNotMatch(s.f.err, /changed outside ch-local/);
  } finally {
    s.end();
    await s.done;
  }
});

test('never silent, told once: a clamp start found is not told again by the applier\'s first look', async () => {
  const {layout} = require('../lib/home');
  const s = await running({beforeStart: (home) => {
    const where = layout({COUNTINGHOUSE_HOME: home});
    ceilingReader(home, {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {maxOutputBytes: 12 * 1024 * 1024, forbid: [], conversation: true}});
    require('../lib/settings').setSetting(where, 'maxOutputBytes', '32MiB', {by: 'cli', mayLoosen: true});
  }});
  try {
    await until(() => notices(s).length > 0);
    await new Promise((r) => setTimeout(r, 300));   // the applier's first look has run
    assert.deepStrictEqual(notices(s), [[null, 'maxOutputBytes 32MiB is above the operator\'s ceiling: the runtime gets 12MiB']]);
  } finally {
    s.end();
    await s.done;
  }
});

test('never silent: a runtime whose control request fails does not end start; what was not told is said', async () => {
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  // the runtime's reply to a notice: a failure
  const s = await running({answer: (m) => (m.type === 'notice' ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  try {
    setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'maxOutputBytes', '32MiB', {by: 'cli', mayLoosen: true});
    await until(() => /the client was not told: maxOutputBytes loosened from 16MiB to 32MiB \(CONTROL_FAILED\)/.test(s.f.err));
    // start runs on: a later change is still applied
    setSetting(layout({COUNTINGHOUSE_HOME: s.home}), 'requestTimeout', '20s', {by: 'cli'});
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout'));
  } finally {
    s.end();
    await s.done;
  }
});

test('start answers the runtime\'s may-elicit (countinghouse part 3 P2, Task 4): from the client\'s conditions, by its r-id', async () => {
  const s = await running({answer: (m) => (m.type === undefined ? null : {ok: true})});
  s.ask({id: 'r1', type: 'may-elicit', client: {name: 'claude-code', version: '2.1.323'}});
  s.ask({id: 'r2', type: 'may-elicit', client: {name: 'other', version: '1.0.0'}});
  await until(() => s.requests.filter((m) => /^r/.test(String(m.id))).length === 2);
  const replies = s.requests.filter((m) => /^r/.test(String(m.id)));
  // this start's env is no interactive Claude Code session's
  assert.deepStrictEqual(replies, [{id: 'r1', ok: true, mayElicit: false, why: 'not an interactive session'}, {id: 'r2', ok: true, mayElicit: false, why: 'no conditions known'}]);
  s.end();
  await s.done;
});

// Start loads ci-failure-triage; `other` is added while running and turned
// off, so it is installed and off.
async function withOtherOff(opts = {}) {
  const {layout} = require('../lib/home');
  const s = await running(opts);
  const where = layout({COUNTINGHOUSE_HOME: s.home});
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {'pack.other': false}}));
  await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other'));
  const count = (type) => s.requests.filter((m) => m.type === type && m.name === '@countinghouse/ch-pack-other').length;
  const reply = async (msg) => { s.ask(msg); await until(() => s.requests.some((m) => m.id === msg.id)); return s.requests.find((m) => m.id === msg.id); };
  return {s, where, count, reply};
}

// A shared runtime (as ch-local daemon runs it), its GitHub token from gh
// (its environment holds no other credential), with ci-failure-triage
// turned off by the terminal after it loaded at spawn
const CI = '@countinghouse/ch-pack-ci-failure-triage';
async function sharedWithCiOff(opts = {}) {
  const {layout} = require('../lib/home');
  const s = await running({shared: true, env: {}, ghToken: `t${require('node:crypto').randomBytes(12).toString('hex')}`, ...opts});
  const where = layout({COUNTINGHOUSE_HOME: s.home});
  assert.ok(s.args().some((a) => a.includes('ch-pack-ci-failure-triage')), `loaded at spawn: ${s.args().join(' ')}`);
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {'pack.ci-failure-triage': false}}));
  await until(() => s.requests.some((m) => m.type === 'unload' && m.name === CI));
  const count = (type) => s.requests.filter((m) => m.type === type && m.name === CI).length;
  const reply = async (msg) => { s.ask(msg); await until(() => s.requests.some((m) => m.id === msg.id)); return s.requests.find((m) => m.id === msg.id); };
  return {s, where, count, reply};
}

// The shared contract for these messages (countinghouse's shared-runtime-wire
// vectors, moduleMessages, copied): what the runtime refuses, by reason
// token. Every message is in the module form (#413 section 7.3), which
// carries none of the pack form's fields; packMessages went with M6 (#455).
// A set has no vector of its own: its one rule here is that a pack.*
// setting is never sent (M5a, #438).
const setProblem = (m) => ((typeof m.name === 'string' && m.name.startsWith('pack.')) ? 'set' : null);
// The module form's own vectors (countinghouse's moduleMessages, copied):
// what the runtime refuses, by reason token
const MODULE_V = require('./vectors/module-messages.json').moduleMessages;
const OLD_FIELDS = ['scenario', 'pack', 'global', 'remoteCredentials'];
function moduleMessageProblem(m) {
  const pkg = (n) => typeof n === 'string' && new RegExp(MODULE_V.packagePattern).test(n);
  const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
  if (m.type === 'reload') {
    if (!Array.isArray(m.names) || m.names.length === 0 || !m.names.every(pkg) || new Set(m.names).size !== m.names.length) return 'names';
  } else if (['load', 'unload'].includes(m.type)) {
    if (!pkg(m.name)) return 'name';
  } else if (m.type === 'notice') {
    // (notice: module a package name or null, and text; no pack-form field)
    if (OLD_FIELDS.some((f) => f in m)) return 'old-field';
    return (m.module === null || pkg(m.module)) && typeof m.text === 'string' ? null : 'name';
  } else if (m.type === 'reread') {
    // (the vectors' rule: reread's what is one an accepted vector has --
    // module-settings, and held-back since countinghouse #490 -- and nothing
    // else is in it)
    const whats = new Set(MODULE_V.accepted.filter((e) => e.message.type === 'reread').map((e) => e.message.what));
    return whats.has(m.what) && Object.keys(m).every((k) => ['id', 'type', 'what'].includes(k)) ? null : 'name';
  } else {
    return null;
  }
  if (OLD_FIELDS.some((f) => f in m)) return 'old-field';
  if (m.type === 'unload') return null;
  const tops = m.type === 'reload' ? m.names : [m.name];
  if (!isObj(m.dirs) || Object.keys(m.dirs).length === 0 || Object.keys(m.dirs).length > 64) return 'dirs';
  if (!Object.entries(m.dirs).every(([n, d]) => pkg(n) && typeof d === 'string' && path.isAbsolute(d)) || !tops.every((t) => t in m.dirs)) return 'dirs';
  if (m.credentials !== undefined) {
    if (!isObj(m.credentials)) return 'credentials';
    for (const [n, e] of Object.entries(m.credentials)) {
      // (a binding: exactly {slot, url, headers, tools}, a slot string and a tool list of 1 to 64 distinct names -- never
      // a bare slot nor no list: step 3)
      const shaped = (b) => isObj(b) && JSON.stringify(Object.keys(b).sort()) === '["headers","slot","tools","url"]' && typeof b.slot === 'string'
        && typeof b.url === 'string' && isObj(b.headers) && Array.isArray(b.tools) && b.tools.length > 0 && b.tools.length <= 64
        && b.tools.every((t) => typeof t === 'string') && new Set(b.tools).size === b.tools.length;
      const slotOf = (b) => (shaped(b) ? b.slot : '');
      if (!(n in m.dirs) || !isObj(e) || !Object.values(e).every((v) => isObj(v) && Object.values(v).every((b) => new RegExp(MODULE_V.slotPattern).test(slotOf(b))))) return 'credentials';
    }
  }
  return null;
}
// (an unload has exactly the keys of an accepted unload vector: id 5, 9
// "off" or 10 "calls" with because; A-reason)
const keysOf = (m) => Object.keys(m).filter((k) => k !== 'id').sort().join(',');
// what ch-local sends the runtime: the module form's own types; set (a
// setting the runtime takes at once); and the session layer's own, each
// with rules of its own (restore: the restoreRows vectors; drain and
// idle-stop: the daemon's)
const SENT_TYPES = new Set([...new Set(MODULE_V.accepted.map((e) => e.message.type))].filter((t) => t !== 'module-stopped').concat('set', 'restore', 'drain', 'idle-stop'));
const UNLOAD_SHAPES = new Set(MODULE_V.accepted.filter((e) => e.message.type === 'unload').map((e) => keysOf(e.message)));
const holdsToTheVectors = (requests) => {
  for (const m of requests) {
    // (an answer to the runtime's own ask carries no type: not a message
    // ch-local sends of itself)
    if (m.type === undefined && typeof m.id === 'string' && typeof m.ok === 'boolean') continue;
    // (a type the vectors don't define is never sent: the medium on L6, 4)
    assert.ok(SENT_TYPES.has(m.type), `a message of a type the vectors define: ${JSON.stringify(m)}`);
    if (m.type === 'set') assert.strictEqual(setProblem(m), null, JSON.stringify(m));
    else assert.strictEqual(moduleMessageProblem(m), null, JSON.stringify(m));
    // (stricter than the vectors' rule, which checks credentials only where load and reload carry them: no other
    // message ch-local sends carries any)
    if ('credentials' in m) assert.ok(m.type === 'load' || m.type === 'reload', `credentials only on a load or reload: ${JSON.stringify(m)}`);
    if (m.type === 'unload') {
      assert.ok(UNLOAD_SHAPES.has(keysOf(m)), `an unload shaped as a vector: ${JSON.stringify(m)}`);
      if ('reason' in m) assert.ok(m.reason === 'off' || (m.reason === 'calls' && typeof m.because === 'string'), JSON.stringify(m));
    }
  }
};

test('the module messages\' vectors: each accepted load, reload, unload, notice and reread passes, each refused one fails for its reason', () => {
  const kinds = new Set(['load', 'reload', 'unload', 'notice', 'reread']);
  for (const {why, message} of MODULE_V.accepted.filter((e) => kinds.has(e.message.type))) {
    // an absolute directory as the platform reads one (the vectors' are POSIX)
    const m = message.dirs != null ? {...message, dirs: Object.fromEntries(Object.entries(message.dirs).map(([n, d]) => [n, path.resolve(d)]))} : message;
    assert.strictEqual(moduleMessageProblem(m), null, why);
  }
  for (const {why, reason, message} of MODULE_V.refused.filter((e) => kinds.has(e.message.type))) assert.strictEqual(moduleMessageProblem(message), reason, why);
});

// (the medium on the step-3 vectors copy: the binding's shape is one predicate, and credentials ride only a load or
// reload; each refusal below passed the mirror before)
test('the mirror refuses a binding whose tools are not distinct names, or whose slot is not a string, and credentials on any other message', () => {
  const ok = MODULE_V.accepted.find((e) => e.message.id === 23).message;
  const load = (b) => ({...ok, dirs: Object.fromEntries(Object.entries(ok.dirs).map(([n, d]) => [n, path.resolve(d)])),
    credentials: {'@countinghouse/ch-access-example': {'https://api.example.com': {EXAMPLE_TOKEN: {...ok.credentials['@countinghouse/ch-access-example']['https://api.example.com'].EXAMPLE_TOKEN, ...b}}}}});
  assert.strictEqual(moduleMessageProblem(load({})), null, 'the accepted binding still passes');
  for (const b of [{tools: ['search', 'search']}, {tools: [1]}, {tools: Array.from({length: 65}, (_, i) => `t${i}`)}, {slot: 1}]) {
    assert.strictEqual(moduleMessageProblem(load(b)), 'credentials', JSON.stringify(b));
  }
  assert.throws(() => holdsToTheVectors([{type: 'notice', module: null, text: 'x', credentials: load({}).credentials}]), /credentials only on a load or reload/);
});

// (M6, #455: the pack form is gone; a notice carrying one of its fields is
// refused, id 20; a set of pack.* is never sent)
test('M6: no message carries the pack form: a notice with a pack field is refused, and a set of pack.* is never sent', () => {
  const twenty = MODULE_V.refused.find((e) => e.message.id === 20);
  assert.ok(twenty != null && twenty.message.type === 'notice' && 'pack' in twenty.message, 'the vectors pin it');
  assert.strictEqual(moduleMessageProblem(twenty.message), 'old-field');
  assert.strictEqual(setProblem({type: 'set', name: 'pack.other', value: false}), 'set');
  assert.strictEqual(setProblem({type: 'set', name: 'requestTimeout', value: 61}), null);
});

// countinghouse's shared runtime, B3, from the module store: a load and an
// unload are in the module form, which names no pack and carries no global
// (a shared runtime's module form is for everyone); a notice about a pack
// names it
test('B3: a load and an unload from the settings are in the module form; the unload carries its notice', async () => {
  const {s} = await withOtherOff();
  try {
    const load = s.requests.find((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other');
    assert.ok(load.dirs != null && !('pack' in load) && !('global' in load), JSON.stringify(load));
    const unload = s.requests.find((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-other');
    assert.ok(!('pack' in unload) && !('global' in unload));
    // its notice rides on the unload, which the runtime tells before the pack
    // goes; no separate notice tagged with the pack follows it. The wording
    // is a contract: countinghouse's module-control (#449, M5b, storedOff)
    // builds the all-sessions off notice from an unload with reason "off"
    // while the settings have the module off, and tells this notice as given
    // anywhere else (a runtime not serving the settings tool); kept exactly
    // "<short name> turned off"
    assert.strictEqual(unload.notice, 'ch-pack-other turned off');
    // (A-reason: the runtime tells every session its own off text: #449 id 9)
    assert.strictEqual(unload.reason, 'off');
    assert.ok(!('because' in unload));
    assert.ok(!s.requests.some((m) => m.type === 'notice' && m.pack === 'other' && /turned off|removed/.test(m.text)), JSON.stringify(s.requests.filter((m) => m.type === 'notice')));
    holdsToTheVectors(s.requests);
  } finally {
    s.end();
    await s.done;
  }
});

// Withdrawn packs (maintainer's decision, 2026-11-17): installed, but not in the
// running release's allowlist: never started; told once, on stderr and to
// the client; nothing of it removed. An unreleased install is exempt (its
// record is marked only by --unreleased-pins, which needs CH_LOCAL_DEV=1),
// and says so at every start; a released one never is, whatever its env.
const withdrawnRelease = () => ({...require('../lib/allowlist').ALLOWLIST, packs: {}});
// (as a client is told it: a runner's long temp path is fitted to the cut)
// (the module it is about, as its teller names it)
const toldAs = (line) => require('../lib/command-line').fitHeld(line, (line.match(/^(?:not loading (?:your own module )?|module )([^:\s]+)/) || [null, null])[1]);
const LINE = (home) => `module ch-pack-ci-failure-triage was withdrawn in this release and was not started; \`${said(home, 'remove-pack ci-failure-triage')}\` removes it`;
// every file of the home a start must leave as it was: the record, and the pack's tree and data
function packFiles(home) {
  const out = {};
  const walk = (d) => {
    let names = [];
    try { names = fs.readdirSync(d, {withFileTypes: true}); } catch (e) { return; }
    for (const n of names) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p); else if (n.isFile()) out[path.relative(home, p)] = require('node:crypto').createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  const {layout} = require('../lib/home');
  const where = layout({COUNTINGHOUSE_HOME: home});
  out['modules.json'] = require('node:crypto').createHash('sha256').update(fs.readFileSync(where.modulesRecord)).digest('hex');
  for (const d of [where.app, where.moduleStore, path.join(home, 'module_data')]) if (d != null) walk(d);
  return out;
}
const loadsPack = (s) => (s.args() || []).some((a, i, all) => all[i - 1] === '--loadModule' && /ch-pack-ci-failure-triage/.test(String(a)));

test('a withdrawn pack is not started: told once (stderr and the client), its record, files and data untouched', async () => {
  let before = null;
  const s = await running({release: withdrawnRelease(), beforeStart: (home) => {
    fs.mkdirSync(path.join(home, 'module_data', 'ch-pack-ci-failure-triage', 'data'), {recursive: true});
    fs.writeFileSync(path.join(home, 'module_data', 'ch-pack-ci-failure-triage', 'data', 'kept.txt'), 'the user\'s data');
    before = packFiles(home);
  }});
  try {
    await until(() => notices(s).length > 0);
    assert.strictEqual(loadsPack(s), false, JSON.stringify(s.args()));
    assert.deepStrictEqual(notices(s).filter(([, t]) => /withdrawn/.test(t)), [[null, toldAs(LINE(s.home))]], 'once, to the client');
    assert.match(notices(s).find(([, t]) => /withdrawn/.test(t))[1], /^module ch-pack-ci-failure-triage was with.*`[^`]+ remove-pack ci-failure-triage` removes it$/);
    assert.strictEqual(s.f.err.split('\n').filter((l) => l.includes(LINE(s.home))).length, 1, s.f.err);
    assert.ok(!/\/|\\\\/.test(LINE(s.home).replace(/`[^`]*`/g, '')), 'no path in the notice');
  } finally {
    s.end();
    await s.done;
  }
  assert.deepStrictEqual(packFiles(s.home), before, 'nothing removed or changed');
});

test('a released install started with CH_LOCAL_DEV=1 is still refused its withdrawn pack', async () => {
  const s = await running({release: withdrawnRelease(), env: {CH_LOCAL_DEV: '1'}});
  try {
    await until(() => notices(s).length > 0);
    assert.strictEqual(loadsPack(s), false);
    assert.ok(notices(s).some(([, t]) => t === toldAs(LINE(s.home))));
  } finally {
    s.end();
    await s.done;
  }
});

test('an unreleased install is exempt, with CH_LOCAL_DEV=1 or without (the shared daemon never has it): the pack starts, the unreleased line said each time', async () => {
  const unreleased = (home) => editRecord(home, (r) => ({...r, unreleased: true}));
  const dev = await running({release: withdrawnRelease(), beforeStart: unreleased, env: {CH_LOCAL_DEV: '1'}});
  try {
    await until(() => dev.args() != null);
    assert.strictEqual(loadsPack(dev), true, JSON.stringify(dev.args()));
    assert.ok(!notices(dev).some(([, t]) => /withdrawn/.test(t)));
  } finally {
    dev.end();
    await dev.done;
  }
  const plain = await running({release: withdrawnRelease(), beforeStart: unreleased});
  try {
    await until(() => plain.args() != null);
    assert.strictEqual(loadsPack(plain), true, JSON.stringify(plain.args()));
    assert.ok(!notices(plain).some(([, t]) => /withdrawn/.test(t)));
    for (const s of [dev, plain]) assert.ok(s.f.err.includes(require('../lib/pins').UNRELEASED_LINE), 'never silent: the unreleased line');
  } finally {
    plain.end();
    await plain.done;
  }
});

// Withdrawn by the record (#413 section 9.7): an upgrade to a release that
// no longer lists a pack writes its modules into the record's withdrawn
// list, which a start of the release before reads. Nothing of it is removed.
function withdrawHeld(home, name) {
  editRecord(home, (r) => r, {release: {packs: Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(home, 'modules.json'), 'utf8')).packs)
    .filter(([p]) => p !== name).map(([p, e]) => [p, {packages: Object.keys(e.modules)}]))}});
}

test('a running start stops serving a pack an upgrade withdraws: unloaded, and the client told why', async () => {
  const s = await running();
  try {
    assert.strictEqual(loadsPack(s), true);
    withdrawHeld(s.home, 'ci-failure-triage');
    await until(() => s.requests.some((m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-ci-failure-triage'));
    const now = `module ch-pack-ci-failure-triage was withdrawn in this release and is no longer served; \`${said(s.home, 'remove-pack ci-failure-triage')}\` removes it`;
    await until(() => s.requests.some((m) => (m.type === 'unload' && sentAs(m.notice, now)) || (m.type === 'notice' && sentAs(m.text, now))));
  } finally {
    s.end();
    await s.done;
  }
});

test('a withdrawn pack whose unload is refused is tried once more, then the client is told to restart', async () => {
  const s = await running({answer: (m) => (m.type === 'unload' ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  try {
    withdrawHeld(s.home, 'ci-failure-triage');
    const isUnload = (m) => m.type === 'unload' && m.name === '@countinghouse/ch-pack-ci-failure-triage';
    const isStuck = (m) => m.type === 'notice' && /could not be stopped in place: restart your client now/.test(m.text);
    await until(() => s.requests.some(isStuck));
    // (counted in the one ordered log, up to the restart notice: tried twice,
    // then told. A later pass may try again, as it should, without telling
    // again: never counted on a clock, which a slower runner outran, main's
    // Windows push run 44950229590)
    const told = s.requests.findIndex(isStuck);
    assert.strictEqual(s.requests.slice(0, told).filter(isUnload).length, 2, 'tried twice before the restart notice');
    assert.strictEqual(s.requests.filter(isStuck).length, 1, 'told once');
  } finally {
    s.end();
    await s.done;
  }
});

// #83's high review, 1: a part two loaded packs share moves in ONE reload
// naming both (countinghouse refuses a part's version change unless every
// top-level module holding it is named)
test('an upgrade of a part two loaded packs share is one reload naming both packs', async () => {
  const s = await running();
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'reload'));
  await new Promise((r) => setTimeout(r, 300));
  const reloads = s.requests.filter((m) => m.type === 'reload');
  assert.strictEqual(reloads.length, 1, JSON.stringify(reloads));
  assert.deepStrictEqual(reloads[0].names.slice().sort(), ['@countinghouse/ch-pack-ci-failure-triage', '@countinghouse/ch-pack-other']);
  assert.strictEqual(reloads[0].dirs['@countinghouse/ch-step-redact'], path.join(s.home, 'module-store', '@countinghouse', 'ch-step-redact', '0.2.0'));
  holdsToTheVectors(s.requests);
  await until(() => s.history().filter((h) => h.change === 'updated').length === 2);
  s.end();
  await s.done;
});

// the medium review of #83's fixes, 4: the reload goes before a new pack's
// load, so a pack added at a shared part's new version meets it there
test('an install that moves a shared part and adds a pack reloads first, then loads the new pack', async () => {
  const s = await running();
  const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0'}});
  assert.strictEqual(await install({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  const order = s.requests.filter((m) => ['load', 'reload'].includes(m.type)).map((m) => m.type);
  assert.deepStrictEqual(order, ['reload', 'load']);
  s.end();
  await s.done;
});

// the Reviewer's check of #83's fixes, 6: each reload group is its own
// request; packs that share nothing never fail together
test('two packs whose moved modules do not overlap are reloaded apart: one refused, the other still applied', async () => {
  const s = await running({answer: (m) => (m.type === 'reload' && m.names.includes('@countinghouse/ch-pack-ci-failure-triage') ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  // ch-access-github is ci-failure-triage's only, ch-step-other the other's only
  const r2 = release({versions: {'@countinghouse/ch-access-github': '0.1.1', '@countinghouse/ch-step-other': '0.2.1'}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.requests.filter((m) => m.type === 'reload').length === 2);
  const reloads = s.requests.filter((m) => m.type === 'reload').map((m) => m.names);
  assert.deepStrictEqual(reloads.map((n) => n.length), [1, 1], JSON.stringify(reloads));
  await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.change === 'updated' && h.problem == null));
  assert.ok(s.history().some((h) => h.module === '@countinghouse/ch-pack-ci-failure-triage' && h.problem != null), 'ci-failure-triage refused alone');
  s.end();
  await s.done;
});

// the medium review of the Reviewer's round on #83
test('a pack that drops a module another pack moves reloads in the same group as it (1)', async () => {
  const s = await running();
  assert.strictEqual(await addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'));
  // ci-failure-triage moves ch-step-redact to 0.2.0; other no longer takes it, nor calls it (a pack lists every module it calls)
  const r2 = release({versions: {'@countinghouse/ch-step-redact': '0.2.0', '@countinghouse/ch-step-other': '0.2.1', '@countinghouse/ch-pack-other': '0.3.1'},
    extra: {'@countinghouse/ch-pack-other': {countinghouse: {role: 'scenario', calls: ['ch-step-other/otherService.go']}}}});
  r2.allow.packs.other = {...r2.allow.packs.other, modules: r2.allow.packs.other.modules.filter((n) => n !== '@countinghouse/ch-step-redact')};
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.requests.some((m) => m.type === 'reload'));
  await new Promise((r) => setTimeout(r, 300));
  const reloads = s.requests.filter((m) => m.type === 'reload');
  assert.strictEqual(reloads.length, 1, JSON.stringify(reloads.map((m) => m.names)));
  assert.deepStrictEqual(reloads[0].names.slice().sort(), ['@countinghouse/ch-pack-ci-failure-triage', '@countinghouse/ch-pack-other']);
  s.end();
  await s.done;
});

test('a new pack taking a module at a version a refused reload could not move is held back with it (2)', async () => {
  const s = await running({answer: (m) => (m.type === 'reload' ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  // a release where other also takes ch-access-github, now at 0.1.1: its
  // scenario calls it (by module, the closure is what the manifest calls)
  const r2 = release({versions: {'@countinghouse/ch-access-github': '0.1.1'}, extra: {'@countinghouse/ch-pack-other': {countinghouse: {role: 'scenario', calls: ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go', 'ch-access-github/githubService.listRuns']}}}});
  r2.allow.packs.other = {...r2.allow.packs.other, modules: [...r2.allow.packs.other.modules, '@countinghouse/ch-access-github']};
  assert.strictEqual(await install({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
  await until(() => s.history().some((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null));
  assert.match(s.history().find((h) => h.module === '@countinghouse/ch-pack-other').problem, /takes @countinghouse\/ch-access-github 0\.1\.1, which ch-pack-ci-failure-triage keeps at 0\.1\.0 for now/);
  assert.ok(!s.requests.some((m) => m.type === 'load' && m.name === '@countinghouse/ch-pack-other'), 'never loaded beside the old version');
  // (named restart while it waits: the reviewer's high on #106, 4)
  const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
  await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other'));
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other' && e.reason === 'restart'));
  // (said once per change: turned off and on again, the same clash is said
  // again: the medium on #106's round 1, 3)
  const clashes = () => s.history().filter((h) => h.module === '@countinghouse/ch-pack-other' && h.problem != null && /keeps at/.test(h.problem)).length;
  assert.strictEqual(clashes(), 1);
  fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': false}}));
  await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other' && e.reason === 'off'));
  fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': true}}));
  await until(() => clashes() === 2);
  s.end();
  await s.done;
});

// the medium on #147's last round, 1 and 3: in shared mode a clash names no
// command (a pack turned on may be a loosening), and one that clears and
// comes back is told again
test('A5: in shared mode a clash is told with no command, and told again when it comes back', async () => {
  const s = await running({shared: true, deep: true, answer: (m) => (m.type === 'reload' ? {ok: false, code: 'CONTROL_FAILED'} : {ok: true})});
  try {
    const r2 = release({versions: {'@countinghouse/ch-access-github': '0.1.1'}, extra: {'@countinghouse/ch-pack-other': {countinghouse: {role: 'scenario', calls: ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go', 'ch-access-github/githubService.listRuns']}}}});
    r2.allow.packs.other = {...r2.allow.packs.other, modules: [...r2.allow.packs.other.modules, '@countinghouse/ch-access-github']};
    assert.strictEqual(await install({pack: 'other', from: r2.from}, s.cmd(), r2.allow), 0);
    const clash = () => notices(s).map(([, t]) => t).filter((t) => /^ch-pack-other not loaded in place: /.test(t));
    await until(() => clash().length === 1);
    assert.match(clash()[0], /^ch-pack-other not loaded in place: @countinghouse\/ch-access-github 0\.1\.1 is kept at 0\.1\.0 by ch-pack-ci-failure-triage; it applies when the shared runtime restarts$/);
    assert.doesNotMatch(clash()[0], /`/);
    const file = s.args()[s.args().indexOf('--heldBackFile') + 1];
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': false}}));
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).modules.some((e) => e.name === '@countinghouse/ch-pack-other' && e.reason === 'off'));
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {'pack.other': true}}));
    await until(() => clash().length === 2);
  } finally {
    s.end();
    await s.done;
  }
});

// the medium on #147's last round, 2: a moved-back unload refused in shared
// mode at a deep home never cuts a command in half
test('A5: in shared mode a refused moved-back unload is told whole, its command never cut', async () => {
  // (a short code: the failure line's tail is shorter than the command's,
  // where a second cut of a notice that ends in a command split it)
  const s = await running({shared: true, deep: true, answer: (m) => (m.type === 'unload' ? {ok: false, code: 'NO'} : {ok: true})});
  try {
    s.f.selfVersion = '0.2.1';
    editRecord(s.home, (r) => ({...r, release: {version: '0.0.1', security: null},
      packs: {...r.packs, 'ci-failure-triage': {...r.packs['ci-failure-triage'], modules: {...r.packs['ci-failure-triage'].modules, '@countinghouse/ch-step-redact': '0.0.9'}}}}));
    await until(() => notices(s).some(([, t]) => /was moved back to 0\.0\.9 .*not applied in place \(NO\)/.test(t)));
    for (const [, t] of notices(s)) {
      assert.ok(require('./notice-length').atRealisticHome(t) <= 200, `${[...t].length}: ${t}`);
      assert.strictEqual((t.match(/`/g) || []).length % 2, 0, `a command cut: ${t}`);
      if (/not applied in place/.test(t)) assert.doesNotMatch(t, /stopped until|\?node/, `a command cut: ${t}`);
    }
    // (the failure line is built on the explanation alone, never on the
    // notice that already ends in a command)
    assert.ok(notices(s).some(([, t]) => /^ch-step-redact was moved back to 0\.0\.9 by the rollback just made; [^`]*: not applied in place \(NO\); it applies when the shared runtime restarts$/.test(t)), JSON.stringify(notices(s)));
    // (found by its command: at a home so long the command leaves no room,
    // the command goes alone)
    const sent = s.requests.find((m) => m.type === 'unload' && /stopped until `/.test(m.notice || ''));
    assert.match(sent.notice, /(?:^|; |^[\w-]+: )stopped until `[^`]+ restart` is run$/, 'the unload\'s own notice keeps its command whole');
  } finally {
    s.end();
    await s.done;
  }
});

// module-stopped (#413 section 7.3; L2a): the runtime stopped a top-level
// module for good. Out of what is loaded and of run.json's loaded, recorded
// as stopped, told once, never loaded again in this start unless its active
// version changes; a fresh start tries it again (the Reviewer on L2a).
const SCENARIO = '@countinghouse/ch-pack-ci-failure-triage';
// every apply started before it has finished, loads included (never a
// fixed delay). Applies run one at a time, and an apply sends its settings
// before its loads, so a marker's own apply may still be loading when its
// set is seen: a second marker's set comes only after the first apply has
// ended. values: the settings to keep.
let settledCount = 0;
async function settled(s, values = {}) {
  for (let i = 0; i < 2; i++) {
    // a tighter requestTimeout each time (ms in settings.json, seconds
    // sent): a tightening is applied at once, whatever the ceiling
    const secs = 28 - ((++settledCount) % 20);
    fs.writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({version: 1, values: {...values, requestTimeout: secs * 1000}}));
    await until(() => s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout' && m.value === secs));
  }
}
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
// the home upgraded under this process: the process is made older than
// the home's ch-local (0.2.0), and the record is the new release's
const otherRelease = (opts) => { const r = release(opts); r.allow = {...r.allow, release: {version: '9.9.9', security: null}}; return r; };
const stale = (s) => { s.f.selfVersion = '0.1.9'; };
const {restartEither: either} = require('../lib/command-line');
const eitherIn = (h) => either(require('../lib/home').layout({COUNTINGHOUSE_HOME: h}));
// (a running runtime takes it at a restart: the client's, or the shared one's: A5)
const UPGRADED = () => 'ch-local in this home is now 0.2.0 (upgraded); restart your client to use it';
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
// (the codes a #627 runtime's ready names: the shared wire vectors' controlAnswers, copied in test/vectors)
const NEW_CODES = require('./vectors/control-answers.json').controlAnswers.codes;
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
