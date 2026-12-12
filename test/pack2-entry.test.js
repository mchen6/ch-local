'use strict';
require('./tmp-dirs');
// Pack 2 in ch-local, before its modules are published: the shipped
// lib/release-pins.json lists the pack with no pins, so a released install
// says it has no release yet, and a development home takes it from a pins
// file beside pack 1. Both packs share their steps at one version, with no
// question, and taking pack 2 away leaves pack 1 whole. Each test module
// declares its remote under .invalid; nothing here starts a runtime.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install, tarballName} = require('../lib/install');
const {addPack, removePack} = require('../lib/packs-command');
const {credentials} = require('../lib/credentials-command');
const {isCredentialLine} = require('../lib/credentials-command');
const store = require('../lib/credential-store');
const {ALLOWLIST, ALLOWED_ORIGINS} = require('../lib/allowlist');
const {describeModule} = require('../lib/describe-module');
const {fakeIo, tmp} = require('./fake-io');
const {npm, record, integrityOf, RUNTIME} = require('./install-helpers');
const {packageTgz} = require('./tgz');
const {npmWorld} = require('./npm-world');
const {releaseAllow} = require('../lib/npm-upgrade');
const {start, optionalStartLine} = require('../lib/start');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');

const PACK1 = 'ci-failure-triage';
const SCENARIO2 = '@countinghouse/ch-pack-sentry-to-linear';
// (the pack's name is the shipped file's key only, so a rename is one line there)
const PACK2 = Object.keys(ALLOWLIST.packs).find((p) => ALLOWLIST.packs[p].modules[0] === SCENARIO2);
const short = (m) => m.replace(/^@[^/]+\//, '');
const modulesOf = (p) => ALLOWLIST.packs[p].modules;
const shared = () => modulesOf(PACK2).filter((m) => modulesOf(PACK1).includes(m));

// A test module shaped as the shipped file describes it: its role, a remote
// with its credential's variable (at an .invalid origin), a call to each
// module it calls, and each setting it asks to confirm.
function manifestOf(m, version) {
  const d = ALLOWLIST.modules[m];
  const ch = {role: d.role};
  if (d.credentials.length > 0) {
    ch.remotes = [{name: 'remote', url: `https://${short(m)}.invalid/mcp`, credential: {env: d.credentials[0].variable, header: 'Authorization', scheme: 'Bearer'}, tools: ['read']}];
  }
  if (d.calls.length > 0) ch.calls = d.calls.map((p) => `${short(p)}/service.action`);
  const optional = OPTIONAL[m] || {};
  if (Object.keys(optional).length > 0) {
    ch.optionalCalls = Object.keys(optional).map((p) => `${short(p)}/service.action`);
    ch.optionalWithout = Object.fromEntries(Object.entries(optional).map(([p, loses]) => [short(p), loses]));
  }
  const settings = Object.keys(d.confirmSettings);
  if (settings.length > 0) ch.settings = Object.fromEntries(settings.map((n) => [n, {type: 'string', maxLength: 16}]));
  return {name: m, version, countinghouse: ch};
}
// (pack 2's scenario calls GitHub only optionally: what it loses without it)
const OPTIONAL = {[SCENARIO2]: {'@countinghouse/ch-access-github': 'no commit is checked on GitHub'}};
const api = (m) => JSON.stringify({device: {friendlyName: short(m), serviceList: {'urn:x:serviceID:s': {actionList: [{name: short(m).replace(/-/g, '_'), description: `the ${short(m)} tool`}]}}}});

// Both packs' modules as tarballs, and one development pins file pinning
// them all (as the release will: one set of pins for both packs).
function bothPacks() {
  const from = tmp('ch-release-');
  const pins = {};
  for (const [name, version] of RUNTIME) {
    const bytes = Buffer.from(`fake tarball of ${name}@${version}`);
    fs.writeFileSync(path.join(from, tarballName(name, version)), bytes);
    pins[name] = {version, integrity: integrityOf(bytes)};
  }
  const all = [...new Set([...modulesOf(PACK1), ...modulesOf(PACK2)])];
  const manifests = {};
  for (const m of all) {
    manifests[m] = manifestOf(m, '0.1.0');
    const bytes = packageTgz(manifests[m], {'api.json': api(m), 'lib/index.js': `// ${m}\n`});
    fs.writeFileSync(path.join(from, tarballName(m, '0.1.0')), bytes);
    pins[m] = {version: '0.1.0', integrity: integrityOf(bytes)};
  }
  const friendly = new Map(all.map((m) => [short(m), m]));
  const modules = Object.fromEntries(all.map((m) => [m, describeModule(manifests[m], friendly)]));
  const lockfile = {name: 'countinghouse-home-app', lockfileVersion: 3, requires: true, packages: {'': {},
    ...Object.fromEntries(RUNTIME.map(([n]) => [`node_modules/${n}`, {version: pins[n].version, resolved: `file:tarballs/${tarballName(n, pins[n].version)}`, integrity: pins[n].integrity}])),
    'node_modules/left-pad': {version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: pins.countinghouse.integrity}}};
  const file = path.join(tmp('ch-pins-'), 'pins.json');
  fs.writeFileSync(file, JSON.stringify({pins, runtimeLockfile: lockfile, modules}));
  // the launcher's allowlist before a release: the shipped packs, no pins
  const allow = {runtime: {packages: RUNTIME.map(([n]) => n), lockfile: null}, packs: ALLOWLIST.packs, modules, pins: {}};
  return {from, file, allow, modules, pins, lockfile};
}

// a development home with pack 1 installed from the pins file
async function homeWithPack1(r) {
  const home = tmp('ch-home-');
  const env = {COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'};
  const io = fakeIo({env, exec: npm()});
  assert.strictEqual(await install({pack: PACK1, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  return {home, env};
}

test('the shipped file lists pack 2 with no pins yet, the GitHub part among its modules; its parts declare the Sentry and Linear keys, and the GitHub part its own', () => {
  assert.ok(PACK2 != null, 'a pack whose scenario is ch-pack-sentry-to-linear');
  assert.deepStrictEqual(modulesOf(PACK2), [SCENARIO2, '@countinghouse/ch-access-sentry', '@countinghouse/ch-access-linear',
    '@countinghouse/ch-access-github', '@countinghouse/ch-step-issue-report', '@countinghouse/ch-step-log-clean', '@countinghouse/ch-step-redact']);
  for (const m of modulesOf(PACK2)) {
    if (!modulesOf(PACK1).includes(m)) assert.strictEqual(ALLOWLIST.pins[m], undefined, `${m} is not pinned before it is published`);
  }
  const keys = Object.fromEntries(modulesOf(PACK2).filter((m) => ALLOWLIST.modules[m].credentials.length > 0).map((m) => [m, ALLOWLIST.modules[m].credentials.map((c) => c.variable)]));
  assert.deepStrictEqual(keys, {'@countinghouse/ch-access-sentry': ['SENTRY_TOKEN'], '@countinghouse/ch-access-linear': ['LINEAR_TOKEN'],
    '@countinghouse/ch-access-github': ['GITHUB_TOKEN']});
  // each key goes to its own module's origin only (the destinations themselves: test/packs.test.js)
  for (const m of Object.keys(keys)) {
    const [{variable, origin}] = ALLOWLIST.modules[m].credentials;
    assert.deepStrictEqual(ALLOWED_ORIGINS[origin], [variable], m);
  }
  // linear's writes go through the shared clean and redact steps, which the pack installs beside it
  assert.deepStrictEqual(ALLOWLIST.modules['@countinghouse/ch-access-linear'].calls, ['@countinghouse/ch-step-log-clean', '@countinghouse/ch-step-redact']);
  for (const m of ALLOWLIST.modules['@countinghouse/ch-access-linear'].calls) assert.ok(modulesOf(PACK2).includes(m), m);
});

test('a released ch-local asked for pack 2 says no release of it is pinned yet, and runs nothing', async () => {
  const home = tmp('ch-home-');
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: PACK2}, io, ALLOWLIST), 1);
  assert.match(io.err, new RegExp(`no release of the pack "${PACK2}" is pinned in this ch-local yet`));
  assert.deepStrictEqual(io.execs, []);
  assert.ok(!fs.existsSync(path.join(home, 'modules.json')));
});

test('pack 2 added beside pack 1 from the same pins: no question, and the shared steps at one version', async () => {
  const r = bothPacks();
  const {home, env} = await homeWithPack1(r);
  const before = record(home);
  const io = Object.assign(fakeIo({env, exec: npm()}), {interactive: false});
  assert.strictEqual(await addPack({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  assert.deepStrictEqual(io.asked, [], 'nothing asked');
  const after = record(home);
  assert.deepStrictEqual(Object.keys(after.packs).sort(), [PACK1, PACK2].sort());
  assert.ok(shared().length >= 2, 'clean and redact are shared');
  for (const m of shared()) {
    assert.strictEqual(after.modules[m].version, before.modules[m].version, `${m} stays at pack 1's version`);
    assert.strictEqual(after.packs[PACK2].modules[m], after.packs[PACK1].modules[m], `${m}: one version for both packs`);
  }
  for (const m of modulesOf(PACK2)) assert.ok(after.modules[m] != null, `${m} is installed`);
});

test('removing pack 2 leaves pack 1 whole, the shared steps included', async () => {
  const r = bothPacks();
  const {home, env} = await homeWithPack1(r);
  const before = record(home);
  assert.strictEqual(await addPack({pack: PACK2, from: r.from, unreleasedPins: r.file}, fakeIo({env, exec: npm()}), r.allow), 0);
  const io = fakeIo({env, exec: npm()});
  assert.strictEqual(await removePack({pack: PACK2}, io, r.allow), 0, io.err);
  const after = record(home);
  assert.deepStrictEqual(Object.keys(after.packs), [PACK1]);
  assert.deepStrictEqual(after.packs[PACK1], before.packs[PACK1]);
  for (const m of modulesOf(PACK1)) assert.strictEqual(after.modules[m].version, before.modules[m].version, m);
  for (const m of modulesOf(PACK2).filter((n) => !modulesOf(PACK1).includes(n))) assert.ok(after.modules[m] == null || after.modules[m].withdrawn, `${m} goes with pack 2`);
});

test('with pack 2 installed, credentials list names its Sentry and Linear keys, each with its origin', async () => {
  const r = bothPacks();
  const {home, env} = await homeWithPack1(r);
  assert.strictEqual(await addPack({pack: PACK2, from: r.from, unreleasedPins: r.file}, fakeIo({env, exec: npm()}), r.allow), 0);
  const io = fakeIo({env});
  assert.strictEqual(await credentials({action: 'list'}, io), 0, io.err);
  for (const [m, variable] of [['ch-access-sentry', 'SENTRY_TOKEN'], ['ch-access-linear', 'LINEAR_TOKEN']]) {
    const line = io.out.split('\n').find((l) => l.includes(m));
    assert.ok(line != null, `${m} is listed:\n${io.out}`);
    assert.match(line, new RegExp(variable));
    assert.match(line, new RegExp(`https://${m}\\.invalid`));
  }
});

// (in the rows below, pack 1 was installed with no key: it calls its GitHub part as required, so that part needs one)
test('pack 2 added without a terminal beside pack 1 with no keys says the command that adds each key: Sentry\'s, Linear\'s, and GitHub\'s, which pack 1 needs', async () => {
  const r = bothPacks();
  const {home, env} = await homeWithPack1(r);
  const io = fakeIo({env, exec: npm()});
  assert.strictEqual(await addPack({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  const lines = io.err.split('\n').filter(isCredentialLine);
  for (const m of ['ch-access-sentry', 'ch-access-linear', 'ch-access-github']) assert.ok(lines.some((l) => l.startsWith(`${m} needs a credential`) && l.includes(`credentials add ${m}`)), `${m}:\n${io.err}`);
  assert.strictEqual(lines.length, 3, io.err);
  assert.ok(!io.err.includes('its optional part'), io.err);
});

test('pack 2 added at a terminal beside pack 1 with no keys asks for each key, GitHub\'s too since pack 1 needs it, each bound to its own origin; no gh login is offered', async () => {
  const r = bothPacks();
  const {home, env} = await homeWithPack1(r);
  const value = (m) => `fake-${short(m).replace('ch-access-', '')}-key-for-a-test`;
  const io = Object.assign(fakeIo({env, exec: npm()}), {terminal: true});
  io.prompts = [];
  io.readHidden = async (prompt) => {
    io.prompts.push(prompt);
    const m = ['ch-access-sentry', 'ch-access-linear', 'ch-access-github'].find((n) => prompt.includes(n));
    return m == null ? '' : value(m);
  };
  assert.strictEqual(await addPack({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  assert.strictEqual(io.prompts.length, 3, io.err);
  // (the gh login is offered by a question, and only for GitHub's own origin: none is asked here)
  assert.deepStrictEqual(io.asked, [], 'no gh login offered');
  const read = store.readStore(home).modules;
  for (const [m, variable] of [['@countinghouse/ch-access-sentry', 'SENTRY_TOKEN'], ['@countinghouse/ch-access-linear', 'LINEAR_TOKEN'], ['@countinghouse/ch-access-github', 'GITHUB_TOKEN']]) {
    const value_ = value(m);
    const b = read.get(m) != null ? read.get(m).get(variable) : null;
    assert.ok(b != null, `${m} has its key`);
    assert.strictEqual(b.origin, `https://${short(m)}.invalid`);
    assert.ok(!(io.out + io.err).includes(value_), 'the key is never shown');
    // (where the key goes is said before it is stored)
    const said = io.err.indexOf(`${variable}, sent to https://${short(m)}.invalid`);
    assert.ok(said >= 0 && said < io.err.indexOf(`stored for ${short(m)}: ${variable}`), io.err);
  }
});

// The setup skill's install line adds either pack beside one already installed (its section 2), from a development
// folder and from npm alike; from one release, the pack already there stays at that release's pins
test('install --pack adds pack 2 beside pack 1 from a development folder: no question, pack 1 as it was', async () => {
  const r = bothPacks();
  const {home, env} = await homeWithPack1(r);
  const before = record(home).packs[PACK1];
  const io = fakeIo({env, exec: npm()});
  assert.strictEqual(await install({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  assert.deepStrictEqual(io.asked, []);
  const after = record(home);
  assert.deepStrictEqual(Object.keys(after.packs).sort(), [PACK1, PACK2].sort());
  assert.deepStrictEqual(after.packs[PACK1], before, 'pack 1 as it was');
  for (const m of new Set([...modulesOf(PACK1), ...modulesOf(PACK2)])) assert.ok(after.modules[m] != null, m);
});

test('install --pack takes pack 2 alone into a new home: its own modules, no other pack, and every module they call among them', async () => {
  const r = bothPacks();
  const home = tmp('ch-home-');
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'}, exec: npm()});
  assert.strictEqual(await install({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  const after = record(home);
  assert.deepStrictEqual(Object.keys(after.packs), [PACK2]);
  assert.deepStrictEqual(Object.keys(after.modules).sort(), [...modulesOf(PACK2)].sort());
  // (each placed module's calls, as its own manifest describes them, land on a placed module: the GitHub part its
  // scenario calls optionally among them)
  for (const m of Object.keys(after.modules)) {
    for (const c of r.modules[m].calls) assert.ok(after.modules[c] != null, `${m} calls ${c}, which pack 2 alone did not place`);
  }
  assert.ok(r.modules[SCENARIO2].calls.includes('@countinghouse/ch-access-github'));
  assert.ok(after.modules['@countinghouse/ch-access-github'] != null);
});

// one start of the home, the runtime faked: the arguments it was given, and what was said
async function startOnce(env) {
  const f = Object.assign(fakeIo({env, homedir: '/nowhere'}), {pid: 4242, hostname: 'box-1', cwd: env.COUNTINGHOUSE_HOME, alive: () => true, trapSignals: () => () => {}, exit: () => {}});
  let args = null;
  let end = null;
  f.spawn = (c, a) => { args = a; return {kill: () => {}, exited: new Promise((resolve) => { end = resolve; }), send: () => {}, onMessage: (fn) => setImmediate(() => fn({type: 'ready'}))}; };
  const done = start({passThrough: []}, f);
  for (let i = 0; end == null && i < 500; i++) await new Promise((res) => setTimeout(res, 10));
  if (end != null) end(0);
  await done;
  return {args, err: f.err};
}

test('pack 2 alone with no GitHub credential: every module placed, its scenario loaded with the GitHub part, and what it loses said once at start', async () => {
  const r = bothPacks();
  const home = tmp('ch-home-');
  const env = {COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'};
  const io = fakeIo({env, exec: npm()});
  assert.strictEqual(await install({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  assert.deepStrictEqual(Object.keys(record(home).modules).sort(), [...modulesOf(PACK2)].sort());
  // (its Sentry and Linear keys, which it needs; none for GitHub)
  for (const [m, value] of [['ch-access-sentry', 'fake-sentry-key-for-a-test'], ['ch-access-linear', 'fake-linear-key-for-a-test']]) await addKey(env, m, value);
  const {args, err} = await startOnce(env);
  assert.ok(args != null, `started: ${err}`);
  const given = (flag) => args.filter((a, i) => args[i - 1] === flag);
  assert.ok(given('--partDir').some((a) => a.includes('ch-access-github')), JSON.stringify(given('--partDir')));
  const line = optionalStartLine(short(SCENARIO2), 'ch-access-github', 'no commit is checked on GitHub', `To add the credential: \`${chLocal(layout(env), 'credentials add ch-access-github')}\``);
  assert.strictEqual(err.split(line).length - 1, 1, err);
});

// a key given for one part, as credentials add takes it without a terminal
async function addKey(env, m, value) {
  const add = Object.assign(fakeIo({env, homedir: '/nowhere'}), {terminal: false, stdinIsTTY: false, pid: 4242, hostname: 'box-1', readStdin: async() => value});
  assert.strictEqual(await credentials({action: 'add', name: m, to: `https://${m}.invalid`, restart: false}, add), 0, add.err);
}

test('pack 2 installed first, with no GitHub key: what it loses said, no ask; pack 1 added then asks for the GitHub key it needs', async () => {
  const r = bothPacks();
  const home = tmp('ch-home-');
  const env = {COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'};
  const first = Object.assign(fakeIo({env, exec: npm()}), {terminal: true});
  first.prompts = [];
  first.readHidden = async (prompt) => { first.prompts.push(prompt); return ''; };
  assert.strictEqual(await install({pack: PACK2, from: r.from, unreleasedPins: r.file}, first, r.allow), 0, first.err);
  assert.ok(!first.prompts.some((p) => p.includes('ch-access-github')), first.prompts.join('\n'));
  assert.ok(!first.err.includes('ch-access-github needs a credential'), first.err);
  const said = `${PACK2}: no commit is checked on GitHub, since its optional part ch-access-github has no credential.\nTo add the credential: \`${chLocal(layout(env), 'credentials add ch-access-github')}\``;
  assert.strictEqual(first.err.split(said).length - 1, 1, first.err);
  const then = fakeIo({env, exec: npm()});
  assert.strictEqual(await addPack({pack: PACK1, from: r.from, unreleasedPins: r.file}, then, r.allow), 0, then.err);
  assert.ok(then.err.split('\n').filter(isCredentialLine).some((l) => l.startsWith('ch-access-github needs a credential')), then.err);
  assert.ok(!then.err.includes('its optional part'), then.err);
});

test('pack 2 added beside pack 1 that has its GitHub key: asks for nothing new, only the Sentry and Linear keys pack 2 needs', async () => {
  const r = bothPacks();
  const {env} = await homeWithPack1(r);
  await addKey(env, 'ch-access-github', 'fake-github-key-for-a-test');
  const io = fakeIo({env, exec: npm()});
  assert.strictEqual(await addPack({pack: PACK2, from: r.from, unreleasedPins: r.file}, io, r.allow), 0, io.err);
  const lines = io.err.split('\n').filter(isCredentialLine);
  assert.deepStrictEqual(lines.map((l) => l.split(' ')[0]).sort(), ['ch-access-linear', 'ch-access-sentry'], io.err);
  assert.ok(!io.err.includes('its optional part'), io.err);
});

test('install --pack adds pack 2 beside pack 1 from npm: pack 1 stays at the same release\'s pins', async () => {
  const b = bothPacks();
  const SELF = '@countinghouse/ch-local';
  const r = {from: b.from, pins: b.pins, lockfile: b.lockfile, allow: {packs: ALLOWLIST.packs, modules: b.modules}};
  const w = await npmWorld(r);
  try {
    const allow = releaseAllow(w.pinsDoc, r.pins[SELF].version);
    const home = tmp('ch-home-');
    const io1 = fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm(), fetch: (url, opts) => globalThis.fetch(url, opts)});
    assert.strictEqual(await install({pack: PACK1}, io1, allow, w.fromNpm), 0, io1.err);
    const before = record(home).packs[PACK1];
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm(), fetch: (url, opts) => globalThis.fetch(url, opts)});
    assert.strictEqual(await install({pack: PACK2}, io, allow, w.fromNpm), 0, io.err);
    assert.deepStrictEqual(io.asked, []);
    const after = record(home);
    assert.deepStrictEqual(Object.keys(after.packs).sort(), [PACK1, PACK2].sort());
    // (install re-pins the installed packs from the release it installs: from the same release, the same pins)
    assert.deepStrictEqual(after.packs[PACK1], before, 'pack 1 at the same pins');
    for (const m of modulesOf(PACK1)) assert.strictEqual(after.packs[PACK1].modules[m], r.pins[m].version, m);
  } finally {
    await w.close();
  }
});
