'use strict';
require('./tmp-dirs');
// Optional calls (pack 2's design, the Reviewer's rulings, business's words, 11-30): a pack whose part it calls only
// optionally has no credential starts with that part loaded (the runtime disables its remote) and tells, once, what it
// loses and the command that adds one; a credential set but refused still keeps the pack out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {start} = require('../lib/start');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm, record} = require('./install-helpers');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');

const SCENARIO = '@countinghouse/ch-pack-ci-failure-triage';

async function optionalHome(deep = false) {
  // (deep: a home as long as a real one's, or longer -- the notice's 200 characters are measured with it, as start-in-place's)
  const home = deep ? path.join(tmp('ch-home-'), 'alexandra'.repeat(7)) : tmp('ch-home-');
  const r = release();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()}), r.allow), 0);
  const where = layout({COUNTINGHOUSE_HOME: home});
  const dir = require('../lib/store-paths').versionDir(where, SCENARIO, record(home).modules[SCENARIO].version);
  const pj = path.join(dir, 'package.json');
  const mode = fs.statSync(pj).mode;
  fs.chmodSync(dir, 0o755); fs.chmodSync(pj, 0o644);
  const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
  const toGithub = pkg.countinghouse.calls.filter((c) => c.startsWith('ch-access-github/'));
  fs.writeFileSync(pj, JSON.stringify({...pkg, countinghouse: {...pkg.countinghouse, optionalCalls: toGithub, optionalWithout: {'ch-access-github': 'no run is read'}}}));
  fs.chmodSync(pj, mode);
  return {home, where};
}

async function startOnce(home) {
  const f = fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere'});
  Object.assign(f, {pid: 4242, hostname: 'box-1', cwd: home, alive: () => true, trapSignals: () => () => {}, exit: () => {}});
  let args = null;
  let end = null;
  f.spawn = (c, a) => { args = a; return {kill: () => {}, exited: new Promise((resolve) => { end = resolve; }), send: () => {}, onMessage: (fn) => setImmediate(() => fn({type: 'ready'}))}; };
  const done = start({passThrough: []}, f);
  for (let i = 0; end == null && i < 500; i++) await new Promise((res) => setTimeout(res, 10));
  if (end != null) end(0);
  await done;
  return {args, err: f.err};
}

test('start: a pack whose optional part has no credential starts with the part, telling what it loses, once', async () => {
  const {home, where} = await optionalHome();
  const {args, err} = await startOnce(home);
  assert.ok(args != null, `started: ${err}`);
  // (as the line is built for this home: a long temp path on macOS or Windows cuts it, as it should)
  const line = require('../lib/start').optionalStartLine('ch-pack-ci-failure-triage', 'ch-access-github', 'no run is read', chLocal(where, 'credentials add ch-access-github'));
  assert.strictEqual(err.split(line).length - 1, 1, err);
  // (the part is loaded with the pack: its directory is among the parts the runtime is given)
  assert.ok(args.some((a, i) => args[i - 1] === '--partDir' && a.includes('ch-access-github')), JSON.stringify(args.filter((a, i) => args[i - 1] === '--partDir')));
});

// the Fable high on #250, 1: at a real home's launcher path (a long user name), the cut takes the part's name, never what the
// pack loses; the command whole -- built for fixed paths, so a CI machine's temp directory decides nothing
test('the start line at a real home: the pack\'s phrase kept, the command whole, within the cut', () => {
  const {optionalStartLine} = require('../lib/start');
  const {NOTICE_MAX} = require('../lib/command-line');
  for (const launcher of ['/Users/alexandra-montgomery/.countinghouse/bin/ch-local.js', 'C:\\Users\\alexandra-montgomery\\AppData\\Local\\countinghouse\\bin\\ch-local.js']) {
    const cmd = `node "${launcher}" credentials add ch-access-github`;
    const line = optionalStartLine('ch-pack-sentry-to-linear', 'ch-access-github', 'commits aren\'t checked', cmd);
    assert.ok(line.startsWith('ch-pack-sentry-to-linear: on; commits aren\'t checked'), line);
    assert.ok(line.endsWith(`\`${cmd}\` adds one`), line);
    assert.ok([...line].length <= NOTICE_MAX, `${[...line].length}: ${line}`);
  }
});

// Install and add-pack (askMissing): a part no credential is found for, that what is installed calls only optionally,
// isn't asked for, nor said to need one: the pack's line for optional calls instead, as status says it
const ACCESS = '@countinghouse/ch-access-github';
const {credentials} = require('../lib/credentials-command');
const OPTIONAL_PACK = {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact'],
  optionalCalls: ['ch-access-github/githubService.listRuns'], optionalWithout: {'ch-access-github': 'no run is read'}}}};
const optionalSaid = (where) => `ci-failure-triage: no run is read, since its optional part ch-access-github has no credential: \`${chLocal(where, 'credentials add ch-access-github')}\` adds one`;
// (gh: what gh auth token answers; null: no login)
const ghExec = (gh) => async(cmd) => (cmd === 'gh' && gh != null ? {status: 0, stdout: `${gh}\n`, stderr: ''} : (cmd === 'gh' ? {status: 1, stdout: '', stderr: 'not logged in'} : npm()(cmd)));
// (a plainly fake token, of the shape gh's answer is taken in)
const synthetic = () => ['fake', 'gh', 'token', 'for', 'a', 'test'].join('_');

async function installOptional(io) {
  const home = io.env.COUNTINGHOUSE_HOME;
  const r = release({extra: OPTIONAL_PACK});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  return layout({COUNTINGHOUSE_HOME: home});
}

test('install of a pack that calls its GitHub part only optionally, with no credential for it: what the pack loses, once; never that the part needs one', async () => {
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: tmp('ch-home-')}, exec: npm()});
  const where = await installOptional(io);
  assert.strictEqual(io.err.split(optionalSaid(where)).length - 1, 1, io.err);
  assert.ok(!io.err.includes('ch-access-github needs a credential'), io.err);
});

test('the same at a terminal: no key is asked for the optional part, and it isn\'t said to be held', async () => {
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: tmp('ch-home-')}, exec: npm()}), {terminal: true});
  io.prompts = [];
  io.readHidden = async(prompt) => { io.prompts.push(prompt); return ''; };
  const where = await installOptional(io);
  assert.deepStrictEqual(io.prompts, []);
  assert.strictEqual(io.err.split(optionalSaid(where)).length - 1, 1, io.err);
  assert.ok(!io.err.includes('is not loaded until it has one'), io.err);
});

test('the optional part bound to the gh login: no ask and no install line, it being bound; with a token from gh it loads with its credential, with none it loads without one', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = tmp('ch-home-');
  const where = await installOptional(fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()}));
  // (bound to the gh login, as the user's yes to the gh offer binds it)
  const bind = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere', exec: ghExec(synthetic())}), {terminal: true, pid: 4242, hostname: 'box-1'});
  bind.readHidden = async() => 'y';
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', restart: false}, bind), 0, bind.err);
  const {askMissing} = require('../lib/credentials-command');
  const {startView} = require('../lib/packs-command');
  const {readModulesRecord} = require('../lib/module-record');
  const {bindings} = require('../lib/module-credentials');
  const read = (gh) => {
    const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere', exec: ghExec(gh)}), {terminal: true, pid: 4242, hostname: 'box-1'});
    io.prompts = [];
    io.readHidden = async(prompt) => { io.prompts.push(prompt); return ''; };
    return io;
  };
  for (const [gh, state] of [[synthetic(), 'ok'], [null, 'gh-gave-none']]) {
    const io = read(gh);
    // (nor is it reported for an automatic upgrade's result: a bound part is never one, so no gh form is carried)
    const report = {};
    await askMissing(io, [SCENARIO, ACCESS], {report});
    assert.strictEqual(report.optional, undefined, state);
    assert.deepStrictEqual(io.prompts, [], state);
    assert.ok(!io.err.includes(optionalSaid(where)), `${state}: ${io.err}`);
    const record = readModulesRecord(where);
    const view = await startView(where, record, read(gh), bindings(where, record, {platform: process.platform}));
    assert.strictEqual(view.av.optionalOnly.has(ACCESS), false, state);
    if (state === 'ok') {
      // (loaded with the pack, its credential given: no part loaded without one)
      assert.ok(view.av.units.some((u) => u.name === SCENARIO && u.modules[ACCESS] != null), state);
      assert.strictEqual(view.av.withoutCredential.has(ACCESS), false, state);
    } else {
      // (as if it had no credential: what the pack loses, and gh's reason, are said by status and start)
      assert.strictEqual(view.states.get(ACCESS).state, 'gh-gave-none');
      assert.ok(view.av.units.some((u) => u.name === SCENARIO && u.modules[ACCESS] != null), state);
      assert.strictEqual(view.av.withoutCredential.get(ACCESS).state, 'gh-gave-none');
    }
  }
});

// A part bound to the gh login that gives no token at a start: when only optional callers that would load call it, it
// is as if it had no credential -- the pack runs without it, saying what it loses -- and gh's own reason is said once
// for the part, so the broken login is still heard of; a caller that needs it is held with gh's reason, as before
const {status} = require('../lib/packs-command');
// (start's words for it, as for any gh login that gives none at a start; status's are its own, as before)
const GH_SAID = 'ch-access-github: gh gave no token: run `';

async function boundToGh(home) {
  const bind = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere', exec: ghExec(synthetic())}), {terminal: true, pid: 4242, hostname: 'box-1'});
  bind.readHidden = async() => 'y';
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', restart: false}, bind), 0, bind.err);
}

async function startWith(home, exec) {
  const f = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere', exec}), {pid: 4242, hostname: 'box-1', cwd: home, alive: () => true, trapSignals: () => () => {}, exit: () => {}});
  let args = null;
  let end = null;
  f.spawn = (c, a) => { args = a; return {kill: () => {}, exited: new Promise((resolve) => { end = resolve; }), send: () => {}, onMessage: (fn) => setImmediate(() => fn({type: 'ready'}))}; };
  const done = start({passThrough: []}, f);
  for (let i = 0; end == null && i < 500; i++) await new Promise((res) => setTimeout(res, 10));
  if (end != null) end(0);
  await done;
  return {args, err: f.err};
}

async function statusWith(home, exec) {
  const f = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere', exec}), {pid: 4242, hostname: 'box-1'});
  assert.strictEqual(await status({}, f), 0, f.err);
  return f.out.split('\n');
}
const rowOf = (lines, m) => lines.find((l) => l.trimStart().startsWith(`${m} `)) || '';

test('a part bound to the gh login, which gives no token, called only optionally: the pack starts with it, saying what it loses once and gh\'s reason once; status says the same', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = tmp('ch-home-');
  const where = await installOptional(fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()}));
  await boundToGh(home);
  const {args, err} = await startWith(home, ghExec(null));
  assert.ok(args != null, `started: ${err}`);
  assert.ok(args.some((a, i) => args[i - 1] === '--partDir' && a.includes('ch-access-github')), JSON.stringify(args));
  const cmd = chLocal(where, 'credentials add ch-access-github');
  // (the gh form of the line: no token from the gh login, whose reason the part's own line or row gives -- never "has no credential")
  const line = 'ch-local: ch-pack-ci-failure-triage: on; no run is read, since its optional part ch-access-github got no token from your gh login (see ch-access-github)';
  assert.strictEqual(err.split(line).length - 1, 1, err);
  assert.ok(!err.includes('has no credential'), err);
  assert.strictEqual(err.split(GH_SAID).length - 1, 1, err);
  assert.ok(err.indexOf(GH_SAID) > err.indexOf(line), err);
  const lines = await statusWith(home, ghExec(null));
  assert.ok(rowOf(lines, 'ch-pack-ci-failure-triage').includes('; no run is read, since its optional part ch-access-github got no token from your gh login (see ch-access-github)'), lines.join('\n'));
  assert.ok(rowOf(lines, 'ch-access-github').includes('part; your gh login gave no token at this start'), lines.join('\n'));
  assert.ok(!lines.join('\n').includes('has no credential'), lines.join('\n'));
  assert.ok(!rowOf(lines, 'ch-access-github').includes('not available'), lines.join('\n'));
});

test('the same part needed by one pack and called optionally by another: the one that needs it held with gh\'s reason, the other started without it, saying what it loses; status says the same', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = tmp('ch-home-');
  const OTHER = '@countinghouse/ch-pack-other';
  const r = release({extra: {[OTHER]: {countinghouse: {role: 'scenario', calls: ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go', 'ch-access-github/githubService.listRuns'],
    optionalCalls: ['ch-access-github/githubService.listRuns'], optionalWithout: {'ch-access-github': 'no run is read'}}}}});
  r.allow.packs.other.modules.push(ACCESS);
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.strictEqual(await require('../lib/packs-command').addPack({pack: 'other', from: r.from}, io, r.allow), 0, io.err);
  const where = layout({COUNTINGHOUSE_HOME: home});
  await boundToGh(home);
  const {args, err} = await startWith(home, ghExec(null));
  assert.ok(args != null, `started: ${err}`);
  const cmd = chLocal(where, 'credentials add ch-access-github');
  assert.strictEqual(err.split('ch-local: ch-pack-other: on; no run is read, since its optional part ch-access-github got no token from your gh login (see ch-access-github)').length - 1, 1, err);
  assert.strictEqual(err.split(GH_SAID).length - 1, 1, err);
  assert.ok(!err.includes('has no credential'), err);
  assert.ok(err.split('\n').some((l) => l.includes('not loading ch-pack-ci-failure-triage: it calls ch-access-github, which has no gh token: run `')), err);
  assert.ok(!err.includes('ch-pack-ci-failure-triage: on'), err);
  const lines = await statusWith(home, ghExec(null));
  assert.match(rowOf(lines, 'ch-pack-ci-failure-triage'), /not loaded: calls .*has no token from your gh login/);
  assert.ok(rowOf(lines, 'ch-pack-other').includes('; no run is read, since its optional part ch-access-github got no token from your gh login (see ch-access-github)'), lines.join('\n'));
});

test('install judges by the release it placed from: a pack that needs the GitHub part, withdrawn by that release, leaves the part optional; listed, the part needs a credential', async () => {
  const home = tmp('ch-home-');
  const OTHER = '@countinghouse/ch-pack-other';
  const r = release({extra: {...OPTIONAL_PACK, [OTHER]: {countinghouse: {role: 'scenario', calls: ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go', 'ch-access-github/githubService.listRuns']}}}});
  r.allow.packs.other.modules.push(ACCESS);
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.strictEqual(await require('../lib/packs-command').addPack({pack: 'other', from: r.from}, io, r.allow), 0, io.err);
  const where = layout({COUNTINGHOUSE_HOME: home});
  const {askMissing} = require('../lib/credentials-command');
  const withdrawn = {...r.allow, packs: {'ci-failure-triage': r.allow.packs['ci-failure-triage']}};
  for (const [given, needs] of [[withdrawn, false], [r.allow, true]]) {
    const f = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
    await askMissing(f, [ACCESS], {release: given});
    assert.strictEqual(f.err.includes('ch-access-github needs a credential'), needs, f.err);
    assert.strictEqual(f.err.includes(optionalSaid(where)), !needs, f.err);
  }
});
