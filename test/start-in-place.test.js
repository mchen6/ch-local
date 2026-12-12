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
const {tmp} = require('./fake-io');
const {release} = require('./install-helpers');
const {said, cmd, named, editRecord, TRIAGE_LOADED, until, NOTICE_MAX, running, ceilingReader, notices,
  sentAs, withOtherOff, setProblem, MODULE_V, moduleMessageProblem, holdsToTheVectors, toldAs, loadsPack} = require('./in-place-helpers');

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
