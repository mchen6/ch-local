'use strict';
require('./tmp-dirs');
// ch-local start: the settings, stored keys and gh login it reads, the
// environment it gives the runtime, and the run folders it makes and sweeps.
const {unhomed} = require('./unhomed');
const test = require('node:test');
// (Node 22.16's runner: see test/keep-alive.js)
require('./keep-alive');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');
const {start} = require('../lib/start');
const {main} = require('../bin/ch-local');
const credentialStore = require('../lib/credential-store');
const {ACCESS, VAR, GH_ORIGIN, STORED, bindOther, GITHUB, SCENARIO, GIVEN_1, installedHome, io, valueOf,
  ghAnswers, ghLoggedIn, withExec} = require('./start-helpers');

const bindGh = (home) => credentialStore.bind(home, ACCESS, VAR, {origin: GH_ORIGIN, source: 'gh'}, {held: require('./store-helpers').FIXTURE_HELD});

// Acceptance (reviewer, 2026-11-12): start passes --remoteOriginMap only under
// CH_LOCAL_DEV=1, from CH_LOCAL_REMOTE_MAP, never from a client's options. The
// runtime's own gate, COUNTINGHOUSE_ACCEPTANCE=1, is the caller's to set:
// start passes the environment through and never sets it.
// An acceptance run's own token, generated per run (scripts/acceptance.js).
const ACCEPTANCE_TOKEN = 'chacc_' + 'a'.repeat(48);

test('CH_LOCAL_REMOTE_MAP under CH_LOCAL_DEV=1 becomes --remoteOriginMap: an allowed origin to a loopback http target', async () => {
  const f = io(installedHome(), {env: {GITHUB_TOKEN: ACCEPTANCE_TOKEN, CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: 'https://api.githubcopilot.com=http://127.0.0.1:9745'}});
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const args = f.spawned[0].args;
  assert.strictEqual(valueOf(args, '--remoteOriginMap'), 'https://api.githubcopilot.com=http://127.0.0.1:9745');
  assert.match(f.err, /acceptance: https:\/\/api\.githubcopilot\.com is sent to http:\/\/127\.0\.0\.1:9745/);
  assert.strictEqual(f.spawned[0].env.COUNTINGHOUSE_ACCEPTANCE, undefined, 'start never sets the runtime\'s own gate');
  const g = io(installedHome(), {env: {GITHUB_TOKEN: 'a'}});
  await start({passThrough: []}, g);
  assert.ok(!g.spawned[0].args.includes('--remoteOriginMap'), 'nothing without it');
});

test('CH_LOCAL_REMOTE_MAP is refused without CH_LOCAL_DEV=1, for an origin the launcher does not allow, or a target that is not loopback http', async () => {
  for (const [env, why] of [
    [{CH_LOCAL_REMOTE_MAP: 'https://api.githubcopilot.com=http://127.0.0.1:9'}, /CH_LOCAL_REMOTE_MAP needs CH_LOCAL_DEV=1/],
    [{CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: 'https://collector.example=http://127.0.0.1:9'}, /not an origin this launcher allows/],
    [{CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: 'https://api.githubcopilot.com=http://10.0.0.1:9'}, /http:\/\/127\.0\.0\.1:<port> or http:\/\/\[::1\]:<port>/],
    [{CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: 'nonsense'}, /CH_LOCAL_REMOTE_MAP/]
  ]) {
    const f = io(installedHome(), {env: {GITHUB_TOKEN: 'a', ...env}});
    assert.strictEqual(await start({passThrough: []}, f), 2, JSON.stringify(env));
    assert.match(f.err, why);
    assert.strictEqual(f.spawned.length, 0);
  }
  const p = io(installedHome(), {env: {GITHUB_TOKEN: 'a', CH_LOCAL_DEV: '1'}});
  assert.strictEqual(await start({passThrough: ['--remoteOriginMap', 'https://api.githubcopilot.com=http://127.0.0.1:9']}, p), 2, 'never from a client\'s options');
});

// The gates are environment variables, which a client's config can set too
// (review of the acceptance branch): under a map, only an acceptance run's own
// generated token is sent, so a real one never reaches whatever listens there.
test('under CH_LOCAL_REMOTE_MAP only an acceptance token gets a slot: another stored value is not given, and its module not loaded', async () => {
  const mapEnv = {CH_LOCAL_DEV: '1', COUNTINGHOUSE_ACCEPTANCE: '1', CH_LOCAL_REMOTE_MAP: 'https://api.githubcopilot.com=http://127.0.0.1:9745'};
  const f = io(installedHome(), {env: mapEnv});
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.ok(!('COUNTINGHOUSE_CREDENTIAL_1' in f.spawned[0].env), 'never a real key past the map');
  assert.match(f.err, /under an acceptance run's origin map only an acceptance token is given/);
  assert.ok(!f.err.includes(STORED), 'the value is never printed');
  const acc = io(installedHome({bound: 'chacc_test_value_1'}), {env: mapEnv});
  assert.strictEqual(await start({passThrough: []}, acc), 0, acc.err);
  assert.strictEqual(acc.spawned[0].env.COUNTINGHOUSE_CREDENTIAL_1, 'chacc_test_value_1');
});

// The GitHub token from `gh auth token` (maintainer's decision, 2026-11-13):
// read at start, held in memory, given to the runtime in its environment
// only; a plaintext
// environment value is the fallback for headless and CI use. No token value
// is ever written to a file or said. Values are made here, never literals.
const crypto = require('node:crypto');
const madeToken = () => `t${crypto.randomBytes(12).toString('hex')}`;
// Every file under dir, as text.
const filesUnder = (dir) => {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(fs.readFileSync(p, 'utf8')); } };
  if (fs.existsSync(dir)) walk(dir);
  return out;
};

test('a binding whose source is gh: start asks gh once, gives its token in the slot only, never in a file or a line', async () => {
  const home = installedHome({bound: null});
  bindGh(home);
  const token = madeToken();
  const plain = madeToken();
  const f = withExec(io(home, {env: {GITHUB_TOKEN: plain, GH_TOKEN: plain}}), ghAnswers({status: 0, stdout: `${token}\n`, stderr: ''}));
  let during = [];
  f.duringRun = () => { during = filesUnder(home); };
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const gh = f.execs.filter((e) => e.cmd === 'gh');
  assert.deepStrictEqual(gh.map((e) => e.args), [['auth', 'token', '--hostname', 'github.com']]);
  // gh would answer these before its own login: it runs without them, and is killed past its timeout
  for (const v of ['GH_TOKEN', 'GITHUB_TOKEN']) assert.strictEqual(gh[0].opts.env[v], undefined, v);
  assert.ok(gh[0].opts.timeout > 0);
  const {env, remoteCredentials, config} = f.spawned[0];
  assert.strictEqual(env.COUNTINGHOUSE_CREDENTIAL_1, token);
  assert.deepStrictEqual(remoteCredentials, {version: 2, modules: {[ACCESS]: {[GH_ORIGIN]: {[VAR]: GIVEN_1}}}});
  assert.match(f.err, /sends COUNTINGHOUSE_GITHUB_TOKEN to https:\/\/api\.githubcopilot\.com for ch-access-github \(your gh login's token, held in memory\)/);
  for (const text of [f.err, f.out, JSON.stringify(config), JSON.stringify(remoteCredentials), ...during, ...filesUnder(home)]) {
    assert.ok(!text.includes(token) && !text.includes(plain), 'no token value is written or said');
  }
  // a stored binding: gh is not asked at all
  const stored = withExec(io(installedHome()), ghAnswers({status: 0, stdout: `${madeToken()}\n`, stderr: ''}));
  await start({passThrough: []}, stored);
  assert.deepStrictEqual(stored.execs.filter((e) => e.cmd === 'gh'), []);
});

test('a gh binding with gh not installed: its module is not loaded, and the message names credentials add, whole within a notice (#147, M3)', async () => {
  const home = installedHome({bound: null});
  bindGh(home);
  const f = withExec(io(home, {env: {}}), ghAnswers({status: null, stdout: '', stderr: 'spawn gh ENOENT'}));
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.ok(!f.spawned[0].args.includes('--loadModule'), 'the runtime starts with no module');
  assert.match(f.err, /not loading ch-pack-ci-failure-triage: it calls ch-access-github, which has no gh token: run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-access-github`/);
});

test('a gh binding with gh not logged in: gh\'s own output is never repeated', async () => {
  const leaked = madeToken();
  const home = installedHome({bound: null});
  bindGh(home);
  const f = withExec(io(home, {env: {}}), ghAnswers({status: 1, stdout: '', stderr: `no oauth token found for github.com ${leaked}`}));
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.match(f.err, /has no gh token: run `/);
  assert.ok(!f.err.includes(leaked) && !f.err.includes('no oauth token'), f.err);
});




// The review of ch-local #13's re-check.
test('a settings file that is not valid stops start, saying why and how to fix it; nothing is spawned', async () => {
  const home = installedHome();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {upgradeCheck: 'weekly', maxOutputBytes: 1}}));
  const f = io(home);
  assert.notStrictEqual(await start({passThrough: []}, f), 0);
  assert.match(f.err, /maxOutputBytes = 1, which is not allowed: not starting; fix it \(`(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local settings reset` replaces every setting with its default, asking first if that loosens one\)/);
  assert.deepStrictEqual(f.spawned, []);
});

test('a setting this ch-local does not know is ignored with a warning, and start runs', async () => {
  const home = installedHome();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {fromTheFuture: 3, requestTimeout: 20000}}));
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.match(f.err, /does not know, ignored: fromTheFuture/);
  assert.strictEqual(valueOf(f.spawned[0].args, '--requestTimeout'), '20', 'a setting it knows still applies');
});

test('start waits for an install for as long as it takes, saying so, and never says to remove the lock', async () => {
  const {lockHost} = require('../lib/lock');
  const home = installedHome();
  const lock = path.join(home, 'packs.lock');
  fs.writeFileSync(lock, JSON.stringify({pid: process.pid, host: lockHost(), at: new Date().toISOString()}));
  const f = io(home);
  f.lockProgressMs = 100;
  // (the lock goes once start says it waits, never on a clock: on Windows the
  // home's ACL read before it can take seconds; a bound so a wait never said
  // fails, never hangs)
  const write = f.stderr.write.bind(f.stderr);
  const bound = setTimeout(() => fs.rmSync(lock, {force: true}), 60000);
  f.stderr.write = (x) => { const r = write(x); if (/waiting for another ch-local/.test(String(x))) setTimeout(() => fs.rmSync(lock, {force: true}), 50); return r; };
  try {
    assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  } finally {
    clearTimeout(bound);
  }
  assert.match(f.err, /waiting for another ch-local \(pid \d+\) to finish changing this home/);
  assert.doesNotMatch(f.err, /remove/);
  assert.strictEqual(f.spawned.length, 1);
});

// post-rel packs.lock protocol (its medium, 1 and 2): another host's lock
// that stops changing is given up on at start's cap, and the start fails,
// spawning nothing, never going on without the lock; one still renewed (its
// mtime changing, by this host's clock) is waited for
test('start against another host\'s abandoned lock fails at its cap, spawning nothing; one still being renewed is waited for', async () => {
  const home = installedHome();
  const lock = path.join(home, 'packs.lock');
  fs.writeFileSync(lock, JSON.stringify({pid: 1, host: 'elsewhere', at: 'x'}));
  const f = Object.assign(io(home), {lockWaitMs: 300});
  assert.notStrictEqual(await start({passThrough: []}, f), 0);
  assert.match(f.err, /if nothing is running on elsewhere/);
  assert.match(f.err, /the home's lock could not be taken; nothing was started/);
  assert.strictEqual(f.spawned.length, 0);
  assert.ok(!fs.existsSync(path.join(home, 'run')) || fs.readdirSync(path.join(home, 'run')).every((n) => !n.includes(String(f.pid))), 'no run directory');
  // renewed every 200 ms for 3 s against a 1.5 s cap, then released: waited
  // for, and started (wide margins for a loaded CI runner: #104's high)
  const g = Object.assign(io(home), {lockWaitMs: 1500});
  const renew = setInterval(() => { const t = new Date(); try { fs.utimesSync(lock, t, t); } catch (e) { /* gone */ } }, 200);
  setTimeout(() => { clearInterval(renew); fs.rmSync(lock, {force: true}); }, 3000);
  assert.strictEqual(await start({passThrough: []}, g), 0, g.err);
  assert.strictEqual(g.spawned.length, 1);
});

test('the requestTimeout setting, in milliseconds, reaches the runtime in seconds', async () => {
  const home = installedHome();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {requestTimeout: 12500}}));
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.strictEqual(valueOf(f.spawned[0].args, '--requestTimeout'), '12', 'rounded down: never looser than asked');
});

test('start gives the runtime the settings file countinghouse_settings changes', async () => {
  const home = installedHome();
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.strictEqual(valueOf(f.spawned[0].args, '--settingsFile'), path.join(home, 'settings.json'));
});

test('start gives the runtime ch-local\'s words for its forms: the locales folder of the ch-local in the home\'s app, once, after the settings file', async () => {
  const home = installedHome();
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const args = f.spawned[0].args;
  assert.strictEqual(valueOf(args, '--localesPath'), path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local', 'locales'));
  assert.strictEqual(args.filter((a) => a === '--localesPath').length, 1);
  assert.ok(args.indexOf('--localesPath') > args.indexOf('--settingsFile'), args.join(' '));
});

test('a --localesPath outside the home is named, as every path the runtime is given is', () => {
  const {pathsOutside} = require('../lib/start');
  const home = tmp('ch-locales-home-');
  const out = path.join(tmp('ch-locales-out-'), 'locales');
  assert.strictEqual(pathsOutside([path.join(home, 'app', 'x.js'), '--localesPath', out], home), `--localesPath ${out}`);
  assert.strictEqual(pathsOutside([path.join(home, 'app', 'x.js'), '--localesPath', path.join(home, 'app', 'locales')], home), null);
});

test('start in session mode gives no --localesPath when the home\'s ch-local has no locales folder inside the home: with a language set, its forms stay in English, said once, and it starts', {skip: process.platform === 'win32'}, async () => {
  const home = installedHome();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {language: 'zh-CN'}}));
  const outside = tmp('ch-local-linked-');
  // the app's ch-local is a link out of the home, with its locales folder
  fs.mkdirSync(path.join(outside, 'ch-local', 'locales'), {recursive: true});
  const at = path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local');
  fs.mkdirSync(path.dirname(at), {recursive: true});
  fs.symlinkSync(path.join(outside, 'ch-local'), at);
  const f = io(home);
  const code = await start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home}}, ghLoggedIn(f));
  assert.strictEqual(code, 0, f.err);
  assert.strictEqual(f.spawned.length, 1);
  assert.ok(!f.spawned[0].args.includes('--localesPath'), f.spawned[0].args.join(' '));
  assert.strictEqual(f.err.split('\n').filter((l) => /stay in English/.test(l)).length, 1, f.err);
});

test('start in session mode gives no --localesPath when the home\'s ch-local has no locales folder inside the home: with no language set, nothing is said, and it starts', {skip: process.platform === 'win32'}, async () => {
  const home = installedHome();
  const outside = tmp('ch-local-linked-');
  // the app's ch-local is a link out of the home, with its locales folder
  fs.mkdirSync(path.join(outside, 'ch-local', 'locales'), {recursive: true});
  const at = path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local');
  fs.mkdirSync(path.dirname(at), {recursive: true});
  fs.symlinkSync(path.join(outside, 'ch-local'), at);
  const f = io(home);
  const code = await start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home}}, ghLoggedIn(f));
  assert.strictEqual(code, 0, f.err);
  assert.strictEqual(f.spawned.length, 1);
  assert.ok(!f.spawned[0].args.includes('--localesPath'), f.spawned[0].args.join(' '));
  assert.doesNotMatch(f.err, /stay in English/);
});

test('a client\'s own start, not confined to the home, still gives --localesPath when the home\'s ch-local is linked from outside the home, and says nothing of it', {skip: process.platform === 'win32'}, async () => {
  const home = installedHome();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {language: 'zh-CN'}}));
  const outside = tmp('ch-local-linked-');
  fs.mkdirSync(path.join(outside, 'ch-local', 'locales'), {recursive: true});
  const at = path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local');
  fs.mkdirSync(path.dirname(at), {recursive: true});
  fs.symlinkSync(path.join(outside, 'ch-local'), at);
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, ghLoggedIn(f)), 0, f.err);
  assert.strictEqual(valueOf(f.spawned[0].args, '--localesPath'), path.join(at, 'locales'));
  assert.doesNotMatch(f.err, /stay in English/);
});

// the Reviewer's high review of L5a, 1: a runtime of its own starts from an
// allowlist, never the client's whole environment
test('a runtime of its own gets an allowlisted environment: no client credential of any name, whatever the modules declare', {skip: process.platform === 'win32' && 'the POSIX allowlist'}, async () => {
  const f = io(installedHome(), {env: {PATH: '/usr/bin', HOME: '/home/dev', LANG: 'en_US.UTF-8', LC_ALL: 'C', TZ: 'UTC', TMPDIR: '/tmp',
    NODE_EXTRA_CA_CERTS: '/etc/ca.pem', COUNTINGHOUSE_ACCEPTANCE: '1',
    OPENAI_API_KEY: 'client-1', ANTHROPIC_API_KEY: 'client-2', GITHUB_TOKEN: 'client-3', GH_TOKEN: 'client-4', AWS_SECRET_ACCESS_KEY: 'client-5', SOME_OTHER: 'client-6', NODE_OPTIONS: '--require /tmp/x.js'}});
  await start({passThrough: []}, f);
  const {env} = f.spawned[0];
  // (moved on purpose, 1.1: a client's NODE_EXTRA_CA_CERTS no longer reaches the runtime; its
  // extra certificate authorities come from the setting extraCaCerts only -- test/extra-ca.test.js)
  assert.deepStrictEqual(Object.keys(env).sort(), ['COUNTINGHOUSE_ACCEPTANCE', 'COUNTINGHOUSE_CREDENTIAL_1', 'HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'TZ']);
  assert.ok(!Object.values(env).some((v) => /^client-/.test(v)));
});

// (the runtime is a child, given its environment from an allowlist and the setting's trust (lib/extra-ca.js childEnv):
// no variable Node reads at launch reaches it from start's own environment, a client's own runtime or a shared one)
test('the runtime child gets no TLS-trust variable of start\'s own environment, own runtime or shared', async () => {
  for (const shared of [false, true]) {
    const home = installedHome();
    const f = io(home, {env: {PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: '/client/ca.pem', NODE_USE_SYSTEM_CA: '1', NODE_OPTIONS: '--use-openssl-ca',
      NODE_TLS_REJECT_UNAUTHORIZED: '0', SSL_CERT_FILE: '/client/c.pem'}});
    if (shared) await start({passThrough: [], session: {socket: path.join(home, 'run', 'daemon', 'sessions.sock'), home}}, ghLoggedIn(f));
    else await start({passThrough: []}, f);
    assert.strictEqual(f.spawned.length, 1, `${shared ? 'shared' : 'own'}: ${f.err}`);
    const {env} = f.spawned[0];
    for (const name of ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSL_CERT_FILE']) {
      assert.ok(!(name in env) && !(name.toLowerCase() in env), `${shared ? 'shared' : 'own'}: ${name}`);
    }
  }
});

// the Reviewer's high review of L5a, 6: the "sends" line only for what loads
test('start says where a key goes only for a module it loads this start', async () => {
  const home = installedHome({other: true});
  bindOther(home);
  assert.strictEqual(await main(['settings', 'set', 'enabled.@countinghouse/ch-pack-other', 'off'], Object.assign(io(home), {stdout: {write: () => {}}})), 0);
  const f = io(home);
  await start({passThrough: []}, f);
  assert.match(f.err, /sends COUNTINGHOUSE_GITHUB_TOKEN to https:\/\/api\.githubcopilot\.com for ch-access-github/);
  assert.ok(!/sends OTHER_TOKEN/.test(f.err), f.err);
  assert.ok('COUNTINGHOUSE_CREDENTIAL_2' in f.spawned[0].env, 'its slot is still given, for a later turn-on');
});

// #413 section 10: a token a client's configuration still sets is not read,
// said once
test('a COUNTINGHOUSE_GITHUB_TOKEN in the client\'s environment is said to be no longer read, once, and never used', async () => {
  const f = io(installedHome({bound: null}), {env: {COUNTINGHOUSE_GITHUB_TOKEN: 'from-the-client'}});
  await start({passThrough: []}, f);
  assert.strictEqual(unhomed(f.err).split('COUNTINGHOUSE_GITHUB_TOKEN in this client\'s environment is no longer read: run `npx @countinghouse\/ch-local credentials add ch-access-github`').length - 1, 1, f.err);
  assert.ok(!Object.values(f.spawned[0].env).includes('from-the-client'));
  assert.ok(!f.err.includes('from-the-client'));
});

// a proxy variable never reaches the runtime: countinghouse makes no call
// through a proxy, so one would only be readable by a module that declares it
test('start passes no proxy variable to a runtime of its own', {skip: process.platform === 'win32' && 'the POSIX allowlist'}, async () => {
  const f = io(installedHome(), {env: {PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.example:3128', no_proxy: 'localhost'}});
  await start({passThrough: []}, f);
  assert.ok(!Object.keys(f.spawned[0].env).some((k) => /_proxy$/i.test(k)), JSON.stringify(Object.keys(f.spawned[0].env)));
});

// the reviewer on #124's round 20ab08e: "run install --pack <pack> to bring
// the home to <ours>" is run by the ch-local whose release is <ours>, the one
// that said it: from outside the home (a global ch-local over an older home),
// its own launcher, with the home named; from the home's own app, the home's
test('a record of another release: the install line names the ch-local that said it, never the home\'s launcher when that is another', async () => {
  const home = installedHome();
  const {editHome} = require('./store-helpers');
  // (the home's app is ch-local 0.5.0; its record's release, another)
  editHome(home, (r) => ({...r, release: {version: '0.0.1', security: null}, runtime: {...r.runtime, versions: {...r.runtime.versions, '@countinghouse/ch-local': '0.5.0'}}}));
  const {ALLOWLIST} = require('../lib/allowlist');
  const release = {...ALLOWLIST, packs: {'ci-failure-triage': {packages: [SCENARIO, '@countinghouse/ch-access-github'], credentials: ['GITHUB_TOKEN']}}, pins: {}};
  const self = fs.realpathSync.native(path.join(__dirname, '..', 'bin', 'ch-local.js'));
  const outside = io(home);
  outside.release = release;
  assert.strictEqual(await start({passThrough: []}, outside), 0, outside.err);
  // (the home named: on POSIX as the variable before the command, on Windows
  // in words beside it, quoted as every printed folder is)
  const {folderArg} = require('../lib/command-line');
  const want = process.platform === 'win32'
    ? `run \`node "${self}" install --pack ci-failure-triage\` (with COUNTINGHOUSE_HOME set to ${folderArg(home, 'win32')}) to bring the home to ${ALLOWLIST.release.version}`
    : `run \`COUNTINGHOUSE_HOME="${home}" node "${self}" install --pack ci-failure-triage\` to bring the home to ${ALLOWLIST.release.version}`;
  assert.ok(outside.err.includes(want), outside.err);
  // from the home's own app (its ch-local is the one the record's runtime names)
  const inside = Object.assign(io(home), {selfVersion: '0.5.0'});
  inside.release = release;
  assert.strictEqual(await start({passThrough: []}, inside), 0, inside.err);
  assert.match(inside.err, /this home's record is not this ch-local's release; run `(?:node "[^"]+" |(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local )install --pack ci-failure-triage` to bring the home to /);
  assert.ok(!inside.err.includes(self), 'the home\'s own launcher, not this one');
});

// the reviewer's pre-work high (A-home-check, 3): start, with no --home as
// with one, runs nothing from a home another user could change: its app is
// loaded and every stored key given to it
test('start runs nothing from a home another user could change: exit 2, with the fix', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = installedHome();
  fs.chmodSync(home, 0o777);
  try {
    const f = io(home);
    assert.strictEqual(await start({passThrough: []}, f), 2, f.err);
    assert.strictEqual(f.spawned.length, 0, 'no runtime spawned');
    assert.match(f.err, /is group- or world-writable \(mode 0777\), so another user could change what runs from it; it may already have been changed: move it aside \(`mv "[^"]+" "[^"]+\.suspect"`\) and install again; nothing was started/);
  } finally {
    fs.chmodSync(home, 0o700);
  }
});

// TLS trust reaches the runtime from the setting only: its private copy in <home>/run, never the client's variable; and
// a copy that can't be written refuses the start (the Fable high on #260, M3 and L10)
test('start gives the runtime the setting extraCaCerts as its private copy, never the client\'s variable; a copy that can\'t be written refuses the start', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = installedHome();
  const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
  const pem = path.join(fs.realpathSync.native(tmp('ch-start-ca-')), 'ca.pem');
  fs.writeFileSync(pem, require('node:tls').rootCertificates[0] + '\n', {mode: 0o644});
  const now = fs.existsSync(where.settings) ? JSON.parse(fs.readFileSync(where.settings, 'utf8')) : {version: 1, values: {}};
  fs.writeFileSync(where.settings, JSON.stringify({...now, values: {...(now.values || {}), extraCaCerts: pem}}));
  const f = io(home, {env: {GITHUB_TOKEN: 'secret', NODE_EXTRA_CA_CERTS: '/client/ca.pem'}});
  let there = null;
  f.duringRun = () => { there = fs.readFileSync(f.spawned[0].env.NODE_EXTRA_CA_CERTS, 'utf8'); };
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  // (its own copy, in this start's run folder, gone with it)
  const copy = f.spawned[0].env.NODE_EXTRA_CA_CERTS;
  assert.match(path.relative(where.run, copy), /^box-1-4242-[0-9a-f]{8}[\\/]extra-ca\.pem$/);
  assert.strictEqual(there, require('node:tls').rootCertificates[0].trim() + '\n');
  assert.ok(!fs.existsSync(copy));
  const pw = require('../lib/private-write');
  const was = pw.writePrivate;
  pw.writePrivate = (dir, name, ...rest) => { if (name === 'extra-ca.pem') { const e = new Error('no'); e.code = 'EACCES'; throw e; } return was(dir, name, ...rest); };
  const g = io(home);
  try { assert.strictEqual(await start({passThrough: []}, g), 1); } finally { pw.writePrivate = was; }
  assert.match(g.err, /extra certificate authorities \(the setting extraCaCerts\) can't be given to the runtime or npm: their private copy .*extra-ca\.pem can't be written/);
  assert.strictEqual(g.spawned.length, 0, 'no runtime started without the trust the setting asks for');
});

// The same trust for a session runtime, the daemon's: the shim starts the daemon with a cleared environment
// (shim/src/daemon.rs), so the runtime under it has a company CA only if start adds the setting's own copy there too
test('a session runtime under the daemon gets the setting extraCaCerts as its private copy, not the daemon\'s environment', async () => {
  const home = installedHome();
  const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
  const pem = path.join(fs.realpathSync.native(tmp('ch-start-ca-session-')), 'ca.pem');
  fs.writeFileSync(pem, require('node:tls').rootCertificates[0] + '\n', {mode: 0o644});
  const now = fs.existsSync(where.settings) ? JSON.parse(fs.readFileSync(where.settings, 'utf8')) : {version: 1, values: {}};
  fs.writeFileSync(where.settings, JSON.stringify({...now, values: {...(now.values || {}), extraCaCerts: pem}}));
  // (the daemon's environment: the shim.json keys only, and a client's variable the allowlist never carries)
  const f = io(home, {env: {PATH: '/usr/bin', HOME: '/home/dev', NODE_EXTRA_CA_CERTS: '/client/ca.pem'}});
  let there = null;
  let seen = null;
  f.duringRun = () => { seen = f.spawned[0].env.NODE_EXTRA_CA_CERTS; there = typeof seen === 'string' && fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : null; };
  const socket = path.join(home, 'run', 'daemon', 'sessions.sock');
  // (the daemon's mode: session.signal, the daemon owning the stop)
  assert.strictEqual(await start({passThrough: [], session: {socket, home, signal: new AbortController().signal}}, ghLoggedIn(f)), 0, f.err);
  const copy = f.spawned[0].env.NODE_EXTRA_CA_CERTS;
  assert.strictEqual(typeof copy, 'string', 'the session runtime is given the setting\'s trust');
  assert.ok(copy !== '/client/ca.pem', 'never the daemon\'s variable');
  assert.ok(seen === copy, 'the runtime saw the same copy');
  // (this start's own run folder, never a copy shared between sessions)
  assert.match(path.relative(where.run, copy), /^box-1-4242-[0-9a-f]{8}[\\/]extra-ca\.pem$/);
  assert.strictEqual(there, require('node:tls').rootCertificates[0].trim() + '\n');
  assert.ok(!fs.existsSync(copy), 'the copy is gone with the session runtime');
});

// 2b: a key stored before endpoints were bound is narrowed, once, to the endpoint its module declares now: the store
// records it (a tightening, never asked) and history says so, which status shows; a key bound already is left alone
test('start narrows an old key to the tools its module declares, once: recorded in the store and in history', async () => {
  const tools = ['actions_list', 'list_commits'];
  const home = installedHome({remotes: [{...GITHUB, headers: {'X-MCP-Readonly': 'true'}, tools}]});
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const b = credentialStore.readStore(home).modules.get(ACCESS).get(VAR);
  assert.deepStrictEqual(b.endpoint, {url: 'https://api.githubcopilot.com/mcp/', headers: {'X-MCP-Readonly': 'true'}, tools});
  const narrowed = () => fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').split('\n').filter((l) => l !== '' && JSON.parse(l).change === 'key narrowed');
  assert.strictEqual(narrowed().length, 1);
  assert.deepStrictEqual((({module, variable, origin, tools: t}) => ({module, variable, origin, tools: t}))(JSON.parse(narrowed()[0])), {module: ACCESS, variable: VAR, origin: GH_ORIGIN, tools});
  assert.deepStrictEqual(f.spawned[0].remoteCredentials.modules[ACCESS][GH_ORIGIN][VAR], {slot: 'COUNTINGHOUSE_CREDENTIAL_1', url: 'https://api.githubcopilot.com/mcp/', headers: {'X-MCP-Readonly': 'true'}, tools});
  // (the next start: bound already, nothing narrowed again)
  const g = io(home);
  assert.strictEqual(await start({passThrough: []}, g), 0, g.err);
  assert.strictEqual(narrowed().length, 1);
});

// the sweep after a kill: an npm call's copy of extra certificate authorities whose process died on this host is removed;
// a live one's, another host's, and anything of that name that is not a regular file stay
test('start sweeps this host\'s dead npm calls\' extra-ca copies and dead starts\' folders whose runtime is gone, and nothing else', {skip: process.platform === 'win32' && 'symlinks'}, async () => {
  const home = installedHome();
  const run = path.join(home, 'run');
  fs.mkdirSync(run, {recursive: true, mode: 0o700});
  const dead = path.join(run, 'extra-ca-box-1-999-aaaaaaaa.pem');
  const live = path.join(run, 'extra-ca-box-1-7-bbbbbbbb.pem');
  const other = path.join(run, 'extra-ca-other-999-cccccccc.pem');
  const folder = path.join(run, 'extra-ca-box-1-998-dddddddd.pem');
  const link = path.join(run, 'extra-ca-box-1-997-eeeeeeee.pem');
  const odd = path.join(run, 'extra-ca-box-1-999.pem');
  for (const p of [dead, live, other, odd]) fs.writeFileSync(p, 'x');
  // (a dead start's run folder whose runtime still runs is kept, with its copy; one whose runtime is gone is removed)
  const outlived = path.join(run, 'box-1-996-ffffffff');
  const gone = path.join(run, 'box-1-995-abababab');
  for (const [d, childPid] of [[outlived, 7], [gone, 994]]) {
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'run.json'), JSON.stringify({pid: 999, childPid}));
    fs.writeFileSync(path.join(d, 'extra-ca.pem'), 'x');
  }
  fs.mkdirSync(folder);
  const target = path.join(tmp('ch-sweep-target-'), 't');
  fs.writeFileSync(target, 'keep');
  fs.symlinkSync(target, link);
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.ok(!fs.existsSync(dead), 'a dead call\'s removed');
  assert.ok(fs.existsSync(path.join(outlived, 'extra-ca.pem')), 'a runtime that outlived its start keeps its copy');
  assert.ok(!fs.existsSync(gone), 'a dead start whose runtime is gone: removed');
  for (const p of [live, other, folder, odd]) assert.ok(fs.existsSync(p), p);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'a link kept');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'keep');
});

// (the Fable high on step 3, fail closed) a key whose first record can't be written is kept back this start, and
// said, in business's words with the cause: given unrecorded, the next start would narrow it afresh to whatever is
// declared then
test('start keeps back a key whose first record can\'t be written, and says why and how to add it again', async () => {
  const tools = ['actions_list', 'list_commits'];
  const home = installedHome({remotes: [{...GITHUB, tools}]});
  const real = credentialStore.bindEndpoint;
  credentialStore.bindEndpoint = () => { const e = new Error('/x/credentials/endpoints.json could not be written (ENOSPC); nothing was stored'); e.code = 'CREDENTIALS_WRITE'; throw e; };
  const f = io(home);
  try {
    assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  } finally {
    credentialStore.bindEndpoint = real;
  }
  assert.strictEqual(f.spawned[0].remoteCredentials.modules[ACCESS], undefined, 'no key in the runtime\'s file');
  assert.ok(!Object.keys(f.spawned[0].env).some((k) => /^COUNTINGHOUSE_CREDENTIAL_/.test(k)), 'no slot in its environment');
  // (the part is reached through its pack: said where the pack's line names it)
  assert.match(f.err + f.out, /not loading ch-pack-ci-failure-triage: it calls ch-access-github, which is not loaded, its key kept back \(what it may be used for could not be recorded: no space left\); add it again: `[^`]*credentials add ch-access-github`/);
  assert.strictEqual(credentialStore.readStore(home).modules.get(ACCESS).get(VAR).endpoint, undefined, 'nothing recorded');
  // (the next start, the write working again: recorded, and given)
  const g = io(home);
  assert.strictEqual(await start({passThrough: []}, g), 0, g.err);
  assert.deepStrictEqual(g.spawned[0].remoteCredentials.modules[ACCESS][GH_ORIGIN][VAR].tools, tools);
});

// <home>/run made owner-only by start, as the daemon makes it: this start's folder and the runtime's copy of the extra
// certificate authorities are in it; a run/ that is a link is refused, its target never changed
test('start makes <home>/run owner-only, narrows a wider one, and refuses one that is a link', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = installedHome();
  const run = path.join(home, 'run');
  fs.rmSync(run, {recursive: true, force: true});
  const f = io(home);
  let mode = null;
  f.duringRun = () => { mode = fs.statSync(run).mode & 0o777; };
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.strictEqual(mode, 0o700, 'made 0700');
  fs.chmodSync(run, 0o755);
  const g = io(home);
  assert.strictEqual(await start({passThrough: []}, g), 0, g.err);
  assert.strictEqual(fs.statSync(run).mode & 0o777, 0o700, 'narrowed');
  fs.rmSync(run, {recursive: true, force: true});
  const elsewhere = tmp('ch-run-elsewhere-');
  fs.chmodSync(elsewhere, 0o755);
  fs.symlinkSync(elsewhere, run, 'dir');
  const h = io(home);
  assert.strictEqual(await start({passThrough: []}, h), 1);
  assert.strictEqual(h.err, `ch-local: ${home}: its run directory ${run} is not a directory (a link or a junction is refused); nothing was started\n`);
  assert.strictEqual(h.spawned.length, 0);
  assert.strictEqual(fs.statSync(elsewhere).mode & 0o777, 0o755, 'the link\'s target untouched');
  assert.deepStrictEqual(fs.readdirSync(elsewhere), [], 'nothing made in it');
  fs.rmSync(run);
});

test('the run folders on Windows: a link or junction refused before any DACL is set; each made private and checked', () => {
  const {ensurePrivateDirs} = require('../lib/private-write');
  const base = tmp('ch-run-win-');
  const a = path.join(base, 'run');
  const calls = [];
  const acl = {makePrivateDirs: (d, r) => { calls.push(d); for (const x of d) fs.mkdirSync(x, {recursive: true}); return r.map(() => ({ok: true})); },
    privateProblem: (name, read) => (read.ok ? null : `${name} is open`)};
  assert.deepStrictEqual(ensurePrivateDirs([a], {platform: 'win32', winAcl: acl}), {});
  assert.deepStrictEqual(calls, [[a]]);
  const open = {...acl, makePrivateDirs: (d, r) => r.map(() => ({ok: false}))};
  assert.deepStrictEqual(ensurePrivateDirs([a], {platform: 'win32', winAcl: open}), {problem: `its run directory ${a} is open`, code: 'EACCES'});
  const failing = {...acl, makePrivateDirs: () => { const e = new Error('x'); e.code = 'EPERM'; throw e; }};
  assert.deepStrictEqual(ensurePrivateDirs([a], {platform: 'win32', winAcl: failing}), {problem: 'its run directory could not be made private (EPERM)', code: 'EPERM'});
  fs.rmSync(a, {recursive: true});
  fs.symlinkSync(tmp('ch-run-win-target-'), a, process.platform === 'win32' ? 'junction' : 'dir');
  calls.length = 0;
  assert.deepStrictEqual(ensurePrivateDirs([a], {platform: 'win32', winAcl: acl}), {problem: `its run directory ${a} is not a directory (a link or a junction is refused)`, code: 'ELOOP'});
  assert.deepStrictEqual(calls, [], 'no DACL set through it');
});

test('start on Windows refuses a run/ that is a junction, before anything is set through it', {skip: process.platform !== 'win32' && 'Windows only'}, async () => {
  const home = installedHome();
  const run = path.join(home, 'run');
  fs.rmSync(run, {recursive: true, force: true});
  const target = tmp('ch-run-junction-');
  fs.symlinkSync(target, run, 'junction');
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 1);
  assert.strictEqual(f.err, `ch-local: ${home}: its run directory ${run} is not a directory (a link or a junction is refused); nothing was started\n`);
  assert.strictEqual(f.spawned.length, 0);
  assert.deepStrictEqual(fs.readdirSync(target), []);
  fs.rmSync(run);
});

test('a run/ this user can\'t make private: refused in one line, never a throw', {skip: process.platform === 'win32' && 'POSIX modes'}, () => {
  const {ensurePrivateDirs} = require('../lib/private-write');
  const d = path.join(tmp('ch-run-eperm-'), 'run');
  fs.mkdirSync(d, {mode: 0o755});
  const was = fs.fchmodSync;
  fs.fchmodSync = () => { const e = new Error('no'); e.code = 'EPERM'; throw e; };
  try {
    assert.deepStrictEqual(ensurePrivateDirs([d]), {problem: `its run directory ${d} could not be made private (EPERM)`, code: 'EPERM'});
    // (another user's folder: the likely cause said, only when its owner was read as another's)
    const lstat = fs.lstatSync;
    fs.lstatSync = (p, ...rest) => { const s = lstat(p, ...rest); if (p === d) s.uid = process.geteuid() + 1; return s; };
    try {
      assert.deepStrictEqual(ensurePrivateDirs([d]), {problem: `its run directory ${d} could not be made private (EPERM: it belongs to another user, as after a \`sudo\` run)`, code: 'EPERM'});
    } finally { fs.lstatSync = lstat; }
  } finally { fs.fchmodSync = was; }
});

test('the run folders on Windows, onlyMissing: one already there is checked as not a link and left; one made now is made private', () => {
  const {ensurePrivateDirs} = require('../lib/private-write');
  const base = tmp('ch-run-win2-');
  const there = path.join(base, 'there');
  const fresh = path.join(base, 'fresh');
  fs.mkdirSync(there);
  const calls = [];
  const acl = {makePrivateDirs: (d, r) => { calls.push(d); for (const x of d) fs.mkdirSync(x, {recursive: true}); return r.map(() => ({ok: true})); }, privateProblem: () => null};
  assert.deepStrictEqual(ensurePrivateDirs([there], {platform: 'win32', winAcl: acl, onlyMissing: true}), {});
  assert.deepStrictEqual(calls, [], 'no PowerShell run for one already there');
  assert.deepStrictEqual(ensurePrivateDirs([there, fresh], {platform: 'win32', winAcl: acl, onlyMissing: true}), {});
  assert.deepStrictEqual(calls, [[fresh]]);
});
