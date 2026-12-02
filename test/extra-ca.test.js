'use strict';
require('./tmp-dirs');
// Extra certificate authorities come only from ch-local's own setting extraCaCerts (1.1; the maintainer's
// choice), never from a client's environment: lib/extra-ca.js, applied first thing in every ch-local process. The code
// review of #260 widened it (with the `system` value): every variable a client's environment could use to
// widen or switch off TLS trust is ignored and named; one read at launch restarts the process without it; the file is
// checked for who could change it, read once, and handed to children as a private copy; `system` trusts the OS store.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const tlsReal = require('node:tls');
const {fakeIo, tmp} = require('./fake-io');
const {layout} = require('../lib/home');

// a real, public certificate (one of Node's bundled roots): parses as X.509, holds no secret
const PEM = tlsReal.rootCertificates[0];
const PEM2 = tlsReal.rootCertificates[1];
const POSIX = process.platform !== 'win32';
function setup(values = {}) {
  const home = fs.realpathSync.native(tmp('ch-extraca-'));
  const where = layout({COUNTINGHOUSE_HOME: home});
  fs.mkdirSync(where.run, {recursive: true});
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values}));
  return {home, where};
}
const setTo = (where, v) => fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: v}}));
const pemFile = (dir, text = PEM + '\n', name = 'ca.pem') => { const f = path.join(dir, name); fs.writeFileSync(f, text, {mode: 0o644}); return f; };
// a tls stand-in: the stores a Node has, and what this process's store became
const fakeTls = ({available = true, extra = []} = {}) => {
  const t = {set: null, getCACertificates: (k) => ({default: ['BUNDLED', ...extra], bundled: ['BUNDLED'], extra, system: ['SYSTEM']})[k] || []};
  if (available) t.setDefaultCACertificates = (certs) => { t.set = certs; };
  return t;
};
const ca = () => require('../lib/extra-ca');
const NOTE = 'Node 22.19 or later (on Node 24, 24.5 or later)';
const NOTE_SYSTEM = 'Node 22.19 or later (on Node 24, 24.6 or later)';

test('the setting: an absolute path to a readable regular file or system, a loosening; none clears it; anything else refused', () => {
  const {where, home} = setup();
  const settings = require('../lib/settings');
  const file = pemFile(home);
  const plan = settings.planSetting(where, 'extraCaCerts', file);
  assert.deepStrictEqual([plan.next, plan.old, plan.loosened], [file, null, true]);
  const sys = settings.planSetting(where, 'extraCaCerts', 'system');
  assert.deepStrictEqual([sys.next, sys.loosened], ['system', true]);
  assert.strictEqual(settings.planSetting(where, 'extraCaCerts', 'none').next, null);
  fs.symlinkSync(file, path.join(home, 'link.pem'));
  // (a share or a driveless path on Windows: refused as the home's rule refuses it -- the code review of #260, I6)
  const {fileProblem} = ca();
  for (const share of ['\\\\server\\pub\\ca.pem', '//server/pub/ca.pem', '\\\\?\\UNC\\server\\pub\\ca.pem']) assert.strictEqual(fileProblem(share, 'win32'), 'on a network share', share);
  assert.strictEqual(fileProblem('\\ca.pem', 'win32'), 'not an absolute path', 'driveless');
  for (const bad of ['ca.pem', path.join(home, 'missing.pem'), path.join(home, 'link.pem'), home]) {
    assert.throws(() => settings.planSetting(where, 'extraCaCerts', bad), (e) => e.code === 'SETTING_OUT_OF_BOUNDS', bad);
  }
});

test('every TLS-trust variable a client\'s environment carries is dropped and named, never its value; the rest kept', () => {
  const env = {NODE_EXTRA_CA_CERTS: '/c/ca.pem', NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_USE_SYSTEM_CA: '1', SSL_CERT_FILE: '/c/a.pem',
    SSL_CERT_DIR: '/c', npm_config_cafile: '/c/a.pem', NPM_CONFIG_CA: 'x', 'npm_config_strict-ssl': 'false', npm_config_strict_ssl: 'false',
    NODE_OPTIONS: '--max-old-space-size=4096 --use_system_ca', PATH: '/bin', npm_config_cache: '/c/cache', HTTPS_PROXY: 'http://p.invalid:3128'};
  const names = ca().dropTrustEnv(env, 'linux');
  assert.deepStrictEqual(names, ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_OPTIONS', 'npm_config_ca', 'npm_config_cafile', 'npm_config_strict_ssl']);
  assert.deepStrictEqual(Object.keys(env).sort(), ['HTTPS_PROXY', 'PATH', 'npm_config_cache']);
  // (NODE_OPTIONS without a trust flag is kept; on Windows every name by any case)
  const kept = {NODE_OPTIONS: '--max-old-space-size=4096'};
  assert.deepStrictEqual(ca().dropTrustEnv(kept, 'linux'), []);
  assert.strictEqual(kept.NODE_OPTIONS, '--max-old-space-size=4096');
  const win = {node_extra_ca_certs: 'x', Node_Options: '--use-openssl-ca', node_tls_reject_unauthorized: '0'};
  assert.deepStrictEqual(ca().dropTrustEnv(win, 'win32'), ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_OPTIONS']);
  assert.deepStrictEqual(Object.keys(win), []);
  // (quotes inside the flag, which Node's NODE_OPTIONS parser removes: --use-"system"-ca is --use-system-ca to Node --
  // the Fable high on #260, M4; a backslash taken out too, fail closed)
  for (const v of ['--use-"system"-ca', "--use-'openssl'-ca", '--use-\\system-ca']) {
    const e = {NODE_OPTIONS: v};
    assert.deepStrictEqual(ca().dropTrustEnv(e, 'linux'), ['NODE_OPTIONS'], v);
  }
  // (on POSIX a name is its own spelling: node_extra_ca_certs is no variable Node reads)
  assert.deepStrictEqual(ca().dropTrustEnv({node_extra_ca_certs: 'x'}, 'linux'), []);
});

test('one read at launch, on POSIX: the process restarts itself without it (execve), carrying only the names', () => {
  const {where} = setup();
  const env = {NODE_EXTRA_CA_CERTS: '/c/ca.pem', NODE_TLS_REJECT_UNAUTHORIZED: '0', PATH: '/bin'};
  const got = ca().applyAtStart(where, {env, platform: 'linux', tls: fakeTls(), canExecve: true});
  assert.deepStrictEqual(got.action, 'restart');
  assert.deepStrictEqual(Object.keys(env).sort(), ['CH_LOCAL_TRUST_IGNORED', 'PATH']);
  assert.strictEqual(env.CH_LOCAL_TRUST_IGNORED, `${process.pid}:NODE_EXTRA_CA_CERTS,NODE_TLS_REJECT_UNAUTHORIZED`, 'bound to this process, which execve keeps');
  // (after the restart: the names are said, the marker gone; a marker naming anything else is not believed)
  const again = ca().applyAtStart(where, {env, platform: 'linux', tls: fakeTls(), canExecve: true});
  assert.deepStrictEqual([again.action, again.dropped, 'CH_LOCAL_TRUST_IGNORED' in env], [null, ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED'], false]);
  const forged = {CH_LOCAL_TRUST_IGNORED: `${process.pid}:PATH,\`rm\``};
  assert.deepStrictEqual(ca().applyAtStart(where, {env: forged, platform: 'linux', tls: fakeTls(), canExecve: true}).dropped, []);
  // (one read later -- NODE_TLS_REJECT_UNAUTHORIZED -- needs no restart: deleting it is enough)
  const later = {NODE_TLS_REJECT_UNAUTHORIZED: '0'};
  const l = ca().applyAtStart(where, {env: later, platform: 'linux', tls: fakeTls(), canExecve: true});
  assert.deepStrictEqual([l.action, l.dropped, later], [null, ['NODE_TLS_REJECT_UNAUTHORIZED'], {}]);
});

test('one read at launch, on Windows: fixed in-process from the bundled store where Node can; refused where it can\'t', () => {
  const {where} = setup();
  const tls = fakeTls({extra: ['INHERITED']});
  const env = {NODE_EXTRA_CA_CERTS: 'C:\\c\\ca.pem'};
  const got = ca().applyAtStart(where, {env, platform: 'win32', tls, canExecve: false});
  assert.deepStrictEqual([got.action, got.dropped, tls.set], [null, ['NODE_EXTRA_CA_CERTS'], ['BUNDLED']]);
  const old = ca().applyAtStart(where, {env: {NODE_USE_SYSTEM_CA: '1', NODE_EXTRA_CA_CERTS: 'x'}, platform: 'win32', tls: fakeTls({available: false}), canExecve: false});
  assert.deepStrictEqual(old.action, {refuse: `can't run here while NODE_EXTRA_CA_CERTS and NODE_USE_SYSTEM_CA are set in its environment: ${NOTE} is needed to ignore them; unset them, or upgrade Node`});
  const one = ca().applyAtStart(where, {env: {NODE_EXTRA_CA_CERTS: 'x'}, platform: 'win32', tls: fakeTls({available: false}), canExecve: false});
  assert.deepStrictEqual(one.action, {refuse: `can't run here while NODE_EXTRA_CA_CERTS is set in its environment: ${NOTE} is needed to ignore it; unset it, or upgrade Node`});
});

// (a fetching command: install, its arguments refused once it runs again -- nothing installed)
test('the restart, for real: a fetching command started with NODE_EXTRA_CA_CERTS runs once more, in the same process, without it', {skip: !POSIX || typeof process.execve !== 'function'}, () => {
  const dir = tmp('ch-extraca-exec-');
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'seen'))}, process.pid + ' ' + (process.env.NODE_EXTRA_CA_CERTS || '-') + '\\n');`);
  const home = path.join(dir, 'home');
  const r = require('node:child_process').spawnSync(process.execPath, ['-r', probe, path.join(__dirname, '..', 'bin', 'ch-local.js'), 'install', '--no-such-option'],
    {env: {PATH: process.env.PATH, HOME: dir, COUNTINGHOUSE_HOME: home, NODE_EXTRA_CA_CERTS: path.join(dir, 'client.pem')}, encoding: 'utf8', timeout: 60000});
  // (what the command answers is not the point: the probe sees each start of the process)
  assert.ok(r.error == null && r.status != null, String(r.error));
  const seen = fs.readFileSync(path.join(dir, 'seen'), 'utf8').trim().split('\n').map((l) => l.split(' '));
  assert.strictEqual(seen.length, 2, JSON.stringify(seen));
  assert.ok(seen[0][0] === seen[1][0], 'the same process');
  assert.deepStrictEqual([seen[0][1], seen[1][1]], [path.join(dir, 'client.pem'), '-']);
});

// (a command that makes no TLS call of its own: the variables dropped, nothing else -- no restart, no refusal where Node
// can't rebuild its store, no setting read -- and its io.fetch refuses to run)
test('a command that makes no TLS call of its own: started with NODE_EXTRA_CA_CERTS, it runs once, never restarted', {skip: !POSIX || typeof process.execve !== 'function'}, () => {
  const dir = tmp('ch-extraca-once-');
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'seen'))}, process.pid + '\\n');`);
  const r = require('node:child_process').spawnSync(process.execPath, ['-r', probe, path.join(__dirname, '..', 'bin', 'ch-local.js'), 'help'],
    {env: {PATH: process.env.PATH, HOME: dir, COUNTINGHOUSE_HOME: path.join(dir, 'home'), NODE_EXTRA_CA_CERTS: path.join(dir, 'client.pem')}, encoding: 'utf8', timeout: 60000});
  assert.ok(r.error == null && r.status != null, String(r.error));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'seen'), 'utf8').trim().split('\n').length, 1, 'started once');
});

test('dropAtStart: the variables dropped and named, nothing refused, restarted or read, on any platform', () => {
  for (const platform of ['linux', 'win32']) {
    const env = {NODE_EXTRA_CA_CERTS: '/c/ca.pem', NODE_USE_SYSTEM_CA: '1', NODE_OPTIONS: '--use-openssl-ca', PATH: '/bin'};
    const got = ca().dropAtStart({env, platform});
    assert.deepStrictEqual([got.action, got.inProcess, got.value, got.problem], [null, 'skipped', null, null], platform);
    assert.deepStrictEqual(got.dropped.slice().sort(), ['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'NODE_USE_SYSTEM_CA'], platform);
    assert.deepStrictEqual(Object.keys(env), ['PATH'], platform);
  }
});

test('the commands that fetch are install and upgrade; any other one\'s io.fetch refuses to run', async () => {
  const {main, FETCHES} = require('../bin/ch-local.js');
  assert.deepStrictEqual([...FETCHES].sort(), ['install', 'upgrade']);
  const {fakeIo} = require('./fake-io');
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: tmp('ch-extraca-guard-')}});
  let fetched = 0;
  io.fetch = async () => { fetched += 1; return {ok: true}; };
  await main(['snippet', 'claude-code'], io);
  await assert.rejects(io.fetch('https://registry.example.invalid/x'), /the snippet command makes no TLS call of its own/);
  assert.strictEqual(fetched, 0);
});

test('the setting\'s file: in-process from the default store plus its certificates; children get a private copy', {skip: !POSIX}, () => {
  const {where, home} = setup();
  const file = pemFile(home, PEM + '\n' + PEM2 + '\n');
  setTo(where, file);
  const tls = fakeTls();
  const got = ca().applyAtStart(where, {env: {}, platform: process.platform, tls, canExecve: true});
  assert.deepStrictEqual([got.value, got.problem, got.inProcess], [file, null, 'applied']);
  assert.deepStrictEqual(tls.set, ['BUNDLED', PEM.trim(), PEM2.trim()]);
  const copy = path.join(where.run, 'extra-ca.pem');
  const child = ca().childEnv(where, {copy, platform: process.platform, tls});
  assert.deepStrictEqual(child, {NODE_EXTRA_CA_CERTS: copy});
  assert.strictEqual(fs.readFileSync(copy, 'utf8'), PEM.trim() + '\n' + PEM2.trim() + '\n');
  assert.strictEqual(fs.statSync(copy).mode & 0o777, 0o600);
  // (a home that never started has no run folder yet: made, and the copy given -- the Fable high on #260, M3)
  fs.rmSync(where.run, {recursive: true, force: true});
  assert.deepStrictEqual(ca().childEnv(where, {copy, platform: process.platform, tls}), {NODE_EXTRA_CA_CERTS: copy});
  // (a copy that can't be written: refused, never a child started without the trust the setting asks for)
  fs.rmSync(copy);
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy, 'x'), '');
  assert.throws(() => ca().childEnv(where, {copy, platform: process.platform, tls}), (e) => e.code === 'EXTRA_CA_COPY' && e.message.includes(copy));
  fs.rmSync(copy, {recursive: true});
  // (the setting reset: the next child gets nothing, and the copy is gone -- decided at each spawn, from this home: I3)
  setTo(where, null);
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), platform: process.platform, tls}), {});
  assert.ok(!fs.existsSync(copy));
});

// The run folder a child's copy goes in is made, and checked, the way start makes it (lib/private-write.js
// ensurePrivateDirs): owner-only, and never a link -- the copy is never written through one to where it points
test('a child\'s copy: its run folder owner-only, and one that is a link refused, nothing written through it', {skip: !POSIX}, () => {
  const {where, home} = setup();
  setTo(where, pemFile(home));
  const tls = fakeTls();
  const copy = path.join(where.run, 'extra-ca.pem');
  fs.chmodSync(where.run, 0o755);
  assert.deepStrictEqual(ca().childEnv(where, {copy, platform: process.platform, tls}), {NODE_EXTRA_CA_CERTS: copy});
  assert.strictEqual(fs.statSync(where.run).mode & 0o777, 0o700);
  fs.rmSync(where.run, {recursive: true, force: true});
  const elsewhere = fs.realpathSync.native(tmp('ch-extraca-elsewhere-'));
  fs.symlinkSync(elsewhere, where.run, 'dir');
  assert.throws(() => ca().childEnv(where, {copy, platform: process.platform, tls}), (e) => e.code === 'EXTRA_CA_COPY' && e.message === `extra certificate authorities (the setting extraCaCerts) can't be given to the runtime or npm: their private copy ${copy} can't be written (ELOOP)`);
  assert.deepStrictEqual(fs.readdirSync(elsewhere), [], 'nothing written through the link');
  // (nor removed through it: a file of the copy's name where the link points is left)
  fs.writeFileSync(path.join(elsewhere, 'extra-ca.pem'), 'theirs');
  assert.throws(() => ca().childEnv(where, {copy, platform: process.platform, tls}), (e) => e.code === 'EXTRA_CA_COPY');
  assert.deepStrictEqual([fs.readdirSync(elsewhere), fs.readFileSync(path.join(elsewhere, 'extra-ca.pem'), 'utf8')], [['extra-ca.pem'], 'theirs']);
  // (one pointing nowhere: refused too, nothing made where it points)
  fs.rmSync(where.run);
  const nowhere = path.join(elsewhere, 'gone');
  fs.symlinkSync(nowhere, where.run, 'dir');
  assert.throws(() => ca().childEnv(where, {copy, platform: process.platform, tls}), (e) => e.code === 'EXTRA_CA_COPY' && e.message.endsWith(' (ELOOP)'));
  assert.ok(!fs.existsSync(nowhere));
  fs.rmSync(where.run);
});

test('a file another user could change, one that is not certificates, or one swapped while read: not used', {skip: !POSIX}, () => {
  const {where, home} = setup();
  const file = pemFile(home);
  setTo(where, file);
  fs.chmodSync(file, 0o666);
  assert.deepStrictEqual([ca().stateOf(where, {tls: fakeTls()}).problem, ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls: fakeTls()})], ['another user could change it', {}]);
  // (group write on the file itself is refused even for the user's own group: every macOS user shares staff -- the
  // Fable high on #260, M2)
  fs.chmodSync(file, 0o664);
  assert.strictEqual(ca().stateOf(where, {tls: fakeTls(), ceiling: null}).problem, 'another user could change it', 'group write on the file');
  fs.chmodSync(file, 0o644);
  // (a named write grant in a POSIX access ACL shows as the mask in the group bits: refused alike)
  const setfacl = require('node:child_process').spawnSync('setfacl', ['-m', 'u:nobody:rw', file], {encoding: 'utf8'});
  if (setfacl.error == null && setfacl.status === 0) {
    assert.strictEqual(ca().stateOf(where, {tls: fakeTls(), ceiling: null}).problem, 'another user could change it', 'an ACL write grant');
    require('node:child_process').spawnSync('setfacl', ['-b', file]);
    fs.chmodSync(file, 0o644);
  } else console.log(`# setfacl not usable here (${setfacl.error ? setfacl.error.code : (setfacl.stderr || '').trim()}): the ACL case not run`);
  fs.chmodSync(home, 0o777);
  try {
    // (no ceiling read: one in an open home is itself not trusted, which would answer first)
    assert.strictEqual(ca().stateOf(where, {tls: fakeTls(), ceiling: null}).problem, 'another user could change it', 'a folder above it');
  } finally { fs.chmodSync(home, 0o700); }
  fs.writeFileSync(file, '-----BEGIN CERTIFICATE-----\nnot base64 at all\n-----END CERTIFICATE-----\n');
  assert.strictEqual(ca().stateOf(where, {tls: fakeTls()}).problem, 'not a valid certificate file');
  fs.writeFileSync(file, 'hello\n');
  assert.strictEqual(ca().stateOf(where, {tls: fakeTls()}).problem, 'not a valid certificate file', 'no certificate at all');
  fs.writeFileSync(file, PEM);
  // (the file swapped between the check and the read: another file renamed over it, as a swap is made)
  const swapped = ca().stateOf(where, {tls: fakeTls(), beforeRead: () => { pemFile(home, PEM2, 'next.pem'); fs.renameSync(path.join(home, 'next.pem'), file); }});
  assert.strictEqual(swapped.problem, 'it changed while it was read');
  // (a bad file: nothing set at start, and no claim that a client's variable was dropped)
  fs.writeFileSync(file, 'hello\n');
  const tls = fakeTls();
  const env = {};
  const got = ca().applyAtStart(where, {env, tls, canExecve: true});
  assert.deepStrictEqual([got.problem, got.dropped, tls.set, env], ['not a valid certificate file', [], null, {}]);
});

test('system: the OS store in-process and for children (NODE_USE_SYSTEM_CA, never NODE_OPTIONS); a Node that can\'t: none anywhere', () => {
  const {where} = setup();
  setTo(where, 'system');
  const tls = fakeTls();
  const got = ca().applyAtStart(where, {env: {}, tls, canExecve: true});
  assert.deepStrictEqual([got.value, got.problem, got.inProcess, tls.set], ['system', null, 'applied', ['BUNDLED', 'SYSTEM']]);
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls}), {NODE_USE_SYSTEM_CA: '1'});
  const old = fakeTls({available: false});
  const o = ca().applyAtStart(where, {env: {}, tls: old, canExecve: true});
  assert.deepStrictEqual([o.problem, o.by, old.set], ['needs a newer Node', 'node', null]);
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls: old}), {});
  // (a child Node that isn't this one: not assumed to have it)
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls, nodeIsSelf: false}), {});
});

test('the operator\'s ceiling forbids it: a set refused, and a start and a child use none', () => {
  const {where, home} = setup();
  const file = pemFile(home);
  const ceiling = {state: 'trusted', ceiling: {forbid: ['extraCaCerts']}};
  assert.strictEqual(require('../lib/ceiling').ceilingRefusal(ceiling, 'extraCaCerts', file).code, 'SETTING_FORBIDDEN_BY_CEILING');
  setTo(where, file);
  const tls = fakeTls();
  const got = ca().applyAtStart(where, {env: {}, tls, ceiling, canExecve: true});
  assert.deepStrictEqual([got.problem, tls.set], ['the operator\'s ceiling forbids it', null]);
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls, ceiling}), {});
});

test('the client\'s variables never ride an allowlist: the runtime\'s and the daemon\'s', () => {
  const sc = require('../lib/shim-config');
  const env = {NODE_EXTRA_CA_CERTS: '/client/ca.pem', NODE_USE_SYSTEM_CA: '1', SSL_CERT_FILE: '/c', PATH: '/bin', HOME: '/h'};
  for (const got of [sc.allowedEnv(env, 'linux'), sc.runtimeEnv(env, 'linux')]) assert.deepStrictEqual(Object.keys(got).sort(), ['HOME', 'PATH']);
});

test('npm runs with an allowlisted environment: the trust variables never, its cache, offline and proxies kept, the setting\'s trust added', async () => {
  const {where} = setup();
  setTo(where, 'system');
  const seen = [];
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: where.home, PATH: '/bin', HOME: '/h', npm_config_cafile: '/c/a.pem', npm_config_userconfig: '/c/npmrc',
    npm_config_cache: '/x/cache', npm_config_offline: 'true', npm_config_https_proxy: 'http://p.invalid:9', HTTPS_PROXY: 'http://p.invalid:9', NODE_OPTIONS: '--require /x.js',
    SSL_CERT_FILE: '/c/a.pem', SECRET_TOKEN: 'x'}}), {node: process.execPath, platform: 'linux', exec: async (cmd, args, opts) => { seen.push(opts.env); return {status: 0, stdout: '', stderr: ''}; }});
  await require('../lib/npm').npm(io, ['--version'], where.home);
  const want = ['HOME', 'HTTPS_PROXY', 'PATH', 'npm_config_cache', 'npm_config_https_proxy', 'npm_config_offline'];
  // (the OS store where this Node can give it to its children)
  if (typeof tlsReal.setDefaultCACertificates === 'function') want.push('NODE_USE_SYSTEM_CA');
  assert.deepStrictEqual(Object.keys(seen[0]).sort(), want.sort());
});

test('gh: no trust variable in its environment, and run by its full path from PATH, never from the working directory', async () => {
  const seen = [];
  const bin = tmp('ch-extraca-gh-bin-');
  const gh = path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh');
  fs.writeFileSync(gh, '');
  fs.chmodSync(gh, 0o755);
  const io = Object.assign(fakeIo({env: {NODE_EXTRA_CA_CERTS: '/client/ca.pem', SSL_CERT_FILE: '/c', PATH: ['.', '', 'relative/bin', bin].join(path.delimiter)}}), {
    platform: process.platform, ghPath: undefined, exec: async (cmd, args, opts) => { seen.push({cmd, env: opts.env}); return {status: 0, stdout: 'test-token-value\n'}; }});
  await require('../lib/github-token').ghToken(io, tmp('ch-extraca-gh-'));
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].cmd, gh);
  assert.ok(!('NODE_EXTRA_CA_CERTS' in seen[0].env) && !('SSL_CERT_FILE' in seen[0].env), JSON.stringify(Object.keys(seen[0].env)));
  // (no gh on PATH's absolute entries -- one in the working directory only: not run at all)
  const cwdOnly = tmp('ch-extraca-gh-cwd-');
  fs.writeFileSync(path.join(cwdOnly, path.basename(gh)), '');
  fs.chmodSync(path.join(cwdOnly, path.basename(gh)), 0o755);
  let ran = false;
  const none = Object.assign(fakeIo({env: {PATH: ['.', ''].join(path.delimiter)}}), {platform: process.platform, ghPath: undefined, exec: async () => { ran = true; return {status: 0, stdout: 'test-token-value\n'}; }});
  const before = process.cwd();
  process.chdir(cwdOnly);
  let r;
  try { r = await require('../lib/github-token').ghToken(none, tmp('ch-extraca-gh-')); } finally { process.chdir(before); }
  assert.deepStrictEqual([ran, /was not found/.test(r.why)], [false, true]);
});

// the daemon is ch-local.js too (applyAtStart runs first in it); it makes no in-process HTTPS call of its own: its only
// network is the runtime it starts (a child, given the setting's trust by start) -- pinned by reading what it requires
test('the daemon\'s module makes no in-process HTTPS call', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'daemon.js'), 'utf8');
  assert.ok(!/\bfetch\(|require\('node:https'\)|require\('https'\)|io\.fetch/.test(src), 'lib/daemon.js reaches the network itself');
});

test('status and the notice in business\'s words', {skip: !POSIX}, () => {
  const {where, home} = setup();
  const file = pemFile(home);
  setTo(where, file);
  const opts = {settingsCommand: 'ch-local settings set extraCaCerts none', fileCommand: 'ch-local settings set extraCaCerts <file>', env: {}};
  assert.deepStrictEqual(ca().statusLines(where, {...opts, tls: fakeTls()}), [`extra certificate authorities: ${file} (the setting extraCaCerts)`]);
  assert.deepStrictEqual(ca().statusLines(where, {...opts, tls: fakeTls({available: false}), version: 'v22.16.0'}), [
    `extra certificate authorities: ${file} (the setting extraCaCerts)`,
    `extra certificate authorities aren't used by ch-local's own downloads on Node v22.16.0: ${NOTE} is needed (the runtime still uses them)`]);
  fs.rmSync(file);
  assert.deepStrictEqual(ca().statusLines(where, {...opts, tls: fakeTls()}),
    [`extra certificate authorities: not used: ${file} (the setting extraCaCerts) can't be read (not found); fix the file, or run \`ch-local settings set extraCaCerts none\``]);
  setTo(where, 'system');
  assert.deepStrictEqual(ca().statusLines(where, {...opts, tls: fakeTls()}), ['extra certificate authorities: the operating system\'s certificate store (the setting extraCaCerts)']);
  assert.deepStrictEqual(ca().statusLines(where, {...opts, tls: fakeTls({available: false}), version: 'v22.16.0'}),
    [`extra certificate authorities: not used: the operating system's certificate store (the setting extraCaCerts) needs ${NOTE_SYSTEM}, and this Node is v22.16.0: upgrade Node, or name a PEM file instead (\`ch-local settings set extraCaCerts <file>\`)`]);
  assert.deepStrictEqual(ca().statusLines(where, {...opts, tls: fakeTls(), ceiling: {state: 'trusted', ceiling: {forbid: ['extraCaCerts']}}}),
    ['extra certificate authorities: not used: the operating system\'s certificate store (the setting extraCaCerts), because the operator\'s ceiling forbids it']);
  const cmds = ['ch-local settings set extraCaCerts <file>', 'ch-local settings set extraCaCerts system'];
  assert.strictEqual(ca().ignoredLine(['NODE_EXTRA_CA_CERTS'], ...cmds),
    'NODE_EXTRA_CA_CERTS in a client\'s environment is not used: countinghouse takes extra certificate authorities from its setting extraCaCerts, not from these variables, and never lets them turn certificate checks off; to trust extra certificate authorities, run `ch-local settings set extraCaCerts <file>` at a terminal, or `ch-local settings set extraCaCerts system` for the operating system\'s certificate store');
  assert.match(ca().ignoredLine(['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS'], ...cmds), /^NODE_EXTRA_CA_CERTS, NODE_OPTIONS in a client's environment are not used: /);
  assert.strictEqual(ca().restartFailedLine('ENOMEM', ['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS']),
    'could not restart without the environment\'s TLS-trust variables (ENOMEM); unset NODE_EXTRA_CA_CERTS, NODE_OPTIONS, and run it again');
});

// (start's home is the kernel's real path of what was given, a link to a link resolved: run twice, as it is and with the
// kernel's answer another spelling of the same folder (a Windows short name, here "<dir>/."), which the JS one never
// gives -- so a home read by the JS realpath fails the second run)
test('start\'s --home is the kernel\'s real path of the folder given, through a link to a link', {skip: process.platform === 'win32' && 'directory links'}, () => {
  const {startOptions} = require('../bin/ch-local.js');
  const real = tmp('ch-extraca-real-');
  const one = `${real}-l1`;
  const two = `${real}-l2`;
  fs.symlinkSync(real, one, 'dir');
  fs.symlinkSync(one, two, 'dir');
  const realNative = fs.realpathSync.native;
  try {
    assert.strictEqual(startOptions(['--stdio', '--home', two]).home, realNative(two));
    fs.realpathSync.native = (p, ...rest) => { const r = realNative(p, ...rest); return r === realNative(real) ? `${r}${path.sep}.` : r; };
    assert.strictEqual(startOptions(['--stdio', '--home', two]).home, `${realNative(real)}${path.sep}.`, 'the kernel\'s answer, as given');
  } finally {
    fs.realpathSync.native = realNative;
    fs.rmSync(two, {force: true});
    fs.rmSync(one, {force: true});
  }
});

test('in-process trust follows the command\'s own home (--home), never the environment\'s, and none for a home that is no absolute path', () => {
  const {trustWhere} = require('../bin/ch-local.js');
  const a = tmp('ch-extraca-a-');
  const b = tmp('ch-extraca-b-');
  const env = {COUNTINGHOUSE_HOME: a};
  for (const argv of [['daemon', '--home', b], ['session', '--home', b], ['conditions', '--for', '1', '--home', b]]) {
    assert.strictEqual(trustWhere(argv, env).home, b, argv.join(' '));
  }
  assert.strictEqual(trustWhere(['session'], env).home, a, 'no --home: the environment\'s home rule');
  assert.strictEqual(trustWhere(['status'], env).home, a);
  assert.strictEqual(trustWhere(['daemon', '--home'], env), null, 'a --home with no value');
});

// (start's own options, which start reads -- it takes no TLS trust of its own: FETCHES -- up to the first pass-through
// flag; a --home after one is the runtime's; each --home checked as it is read; the home at the kernel's real path)
test('start\'s own options: --home up to the first pass-through flag, each checked as read, at the kernel\'s real path', () => {
  const {startOptions} = require('../bin/ch-local.js');
  const b = tmp('ch-extraca-start-');
  assert.strictEqual(startOptions(['--stdio', '--home', b]).home, fs.realpathSync.native(b));
  assert.strictEqual(startOptions(['--stdio', '--own-runtime', '--home', b]).home, fs.realpathSync.native(b), 'after the hand-over\'s own option');
  const passed = startOptions(['--stdio', '--requestTimeout', '30s', '--home', b]);
  assert.deepStrictEqual([passed.home, passed.next], [undefined, 1], 'a pass-through --home is not start\'s');
  assert.strictEqual(startOptions(['--stdio', '--home', 'relative/h']).problem, '--home must be an absolute path');
  assert.strictEqual(startOptions(['--stdio', '--own-runtime-why', 'x', '--home', b]).problem, '--own-runtime-why needs --own-runtime before it and a value');
  assert.match(startOptions(['--stdio', '--home', path.join(b, 'no-such')]).problem, /is not a directory$/);
  assert.match(startOptions(['--stdio', '--home', path.join(b, 'no-such'), '--home', b]).problem, /is not a directory$/, 'each --home checked as read: the first refuses');
});


// Windows: the file's own ACL, read whole: an incomplete reading is no reading, and the owner counts -- another account
// that can write the folder could make the file anew as its owner with a clean ACL (the Fable high on #260, M1). Judged
// through the reading's vectors on every system; one real file on Windows.
test('Windows: the file\'s ACL must be read whole, owned by this user, Administrators or SYSTEM, and changed by no one else', () => {
  const {changeProblem} = ca();
  const {SYSTEM, ADMINISTRATORS} = require('../lib/win-acl');
  const USER = 'S-1-5-21-1-2-3-1001';
  const OTHER = 'S-1-5-21-1-2-3-1002';
  const good = {user: USER, owner: USER, reader: 'file', otherAces: false, noDacl: false, rules: [{sid: USER, rights: 2032127, type: 'Allow', inheritOnly: false}, {sid: SYSTEM, rights: 2032127, type: 'Allow', inheritOnly: false}]};
  const judge = (acl) => changeProblem('C:\\certs\\ca.pem', {}, 'win32', () => acl);
  assert.strictEqual(judge(good), null);
  assert.strictEqual(judge({...good, owner: ADMINISTRATORS}), null, 'Administrators own it');
  for (const [name, acl] of [['no user', {...good, user: undefined}], ['no owner', {...good, owner: undefined}], ['read as a folder', {...good, reader: 'directory'}],
    ['another kind of rule', {...good, otherAces: true}], ['otherAces not said', {...good, otherAces: undefined}], ['noDacl not said', {...good, noDacl: undefined}],
    ['rules not a list', {...good, rules: undefined}], ['nothing', null]]) {
    assert.strictEqual(judge(acl), 'not readable', name);
  }
  for (const [name, acl] of [['owned by another account', {...good, owner: OTHER}], ['no DACL: anyone may write', {...good, noDacl: true, rules: []}],
    ['another account may write', {...good, rules: [...good.rules, {sid: OTHER, rights: 0x2, type: 'Allow', inheritOnly: false}]}]]) {
    assert.strictEqual(judge(acl), 'another user could change it', name);
  }
  // (a reader that throws -- PowerShell failing -- is no reading)
  assert.strictEqual(changeProblem('C:\\certs\\ca.pem', {}, 'win32', () => { throw new Error('PowerShell failed'); }), 'not readable');
  // (a user that isn't a SID is no reading either, as privateProblem reads it)
  assert.strictEqual(judge({...good, user: 'someone', owner: 'someone'}), 'not readable');
});

test('Windows, a real file: the user\'s own is used; once another account may write it, it is not', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const {where, home} = setup();
  const dir = fs.realpathSync.native(tmp('ch-extraca-win-'));
  const file = pemFile(dir);
  setTo(where, file);
  assert.deepStrictEqual([ca().stateOf(where, {tls: fakeTls(), ceiling: null}).problem], [null], home);
  const r = require('node:child_process').spawnSync(path.win32.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [file, '/grant', '*S-1-1-0:(W)'], {encoding: 'utf8'});
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(ca().stateOf(where, {tls: fakeTls(), ceiling: null}).problem, 'another user could change it');
});

// applyAtStart never throws once it has dropped the variables: an older Node's missing store functions, or a ceiling
// reader that throws, leave no extra trust and the command running (a tightening such as `settings set extraCaCerts none`
// is never blocked); and a restart is tried only where this Node's own executable can be run, as a failed execve ends
// Node outright (the Fable high on #260, L5)
test('applyAtStart: no throw on a Node without the store functions, or a ceiling that can\'t be read; a restart only where it can run', () => {
  const {where, home} = setup();
  setTo(where, pemFile(home));
  const bare = {};
  // (the setting's file read on this system's own terms: a Windows runner's path is no POSIX one)
  const old = ca().applyAtStart(where, {env: {}, platform: process.platform, tls: bare, canExecve: false});
  assert.deepStrictEqual([old.action, old.inProcess], [null, 'unavailable'], 'the file, and no way to add it here: said by status');
  const refused = ca().applyAtStart(where, {env: {NODE_EXTRA_CA_CERTS: 'x'}, platform: 'linux', tls: bare, canExecve: false});
  assert.ok(refused.action != null && /^can't run here while NODE_EXTRA_CA_CERTS is set/.test(refused.action.refuse), JSON.stringify(refused.action));
  const throwing = ca().applyAtStart(where, {env: {}, platform: 'linux', tls: fakeTls(), canExecve: true, ceilingReader: () => { throw new Error('boom'); }});
  assert.deepStrictEqual([throwing.action, throwing.problem], [null, 'the operator\'s ceiling can\'t be trusted']);
  const {canExecveSelf} = ca();
  // (X_OK is F_OK on Windows: these two only where modes mean something)
  if (POSIX) {
    assert.strictEqual(canExecveSelf('linux', () => {}, process.execPath), true);
    const notRunnable = path.join(home, 'not-node');
    fs.writeFileSync(notRunnable, '', {mode: 0o644});
    assert.strictEqual(canExecveSelf('linux', () => {}, notRunnable), false);
  }
  assert.strictEqual(canExecveSelf('linux', null, process.execPath), false, 'no execve');
  assert.strictEqual(canExecveSelf('win32', () => {}, process.execPath), false);
});

// The set checks what a start checks (the docs say so): who could change the file, and that it holds certificates; and a
// path holding a control character is never taken, nor stored, so no status line prints one (the Fable high on #260,
// L6 and L8)
test('a set refuses what a start would not use: a file another user could change, one that isn\'t certificates, a path with a control character', {skip: !POSIX}, () => {
  const {where, home} = setup();
  const settings = require('../lib/settings');
  const open = pemFile(home, PEM + '\n', 'open.pem');
  fs.chmodSync(open, 0o666);
  const text = pemFile(home, 'hello\n', 'text.pem');
  for (const bad of [open, text, path.join(home, 'new\nline.pem'), path.join(home, 'esc\u001b[31m.pem')]) {
    assert.throws(() => settings.planSetting(where, 'extraCaCerts', bad), (e) => e.code === 'SETTING_OUT_OF_BOUNDS', JSON.stringify(bad));
  }
  assert.strictEqual(ca().fileProblem(path.join(home, 'tab\t.pem')), 'the path holds a control character');
  // (the refusal names that reason and shows the value as JSON: no raw escape reaches the terminal; a bidi mark too)
  for (const bad of [path.join(home, 'esc\u001b]0;x\u0007.pem'), path.join(home, '\u202emep.ac')]) {
    assert.throws(() => settings.planSetting(where, 'extraCaCerts', bad), (e) => /\(the path holds a control character\)/.test(e.message) && !/[\u0000-\u001f\u202e]/.test(e.message), JSON.stringify(bad));
  }
  // (a hand edit that stores one makes the settings file one that can't be used, as any value out of its bounds does)
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: path.join(home, 'esc\u001b.pem')}}));
  assert.ok(settings.readSettings(where).error != null);
});

// system on Node 24.5: the store functions are there, but a child Node reads NODE_USE_SYSTEM_CA only from 24.6 (22.19 on
// Node 22): not used anywhere there, and status says so (the Fable high on #260, L1)
test('system needs Node 22.19 or 24.6: on 24.5 it is used nowhere, and status names 24.6', () => {
  const {where} = setup();
  setTo(where, 'system');
  const tls = fakeTls();
  const on245 = ca().applyAtStart(where, {env: {}, tls, canExecve: true, version: 'v24.5.0'});
  assert.deepStrictEqual([on245.problem, tls.set], ['needs a newer Node', null]);
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls, version: 'v24.5.0'}), {});
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls, version: 'v24.6.0'}), {NODE_USE_SYSTEM_CA: '1'});
  assert.deepStrictEqual(ca().statusLines(where, {settingsCommand: 'x', fileCommand: 'ch-local settings set extraCaCerts <file>', tls, version: 'v24.5.0', env: {}}),
    ['extra certificate authorities: not used: the operating system\'s certificate store (the setting extraCaCerts) needs Node 22.19 or later (on Node 24, 24.6 or later), and this Node is v24.5.0: upgrade Node, or name a PEM file instead (`ch-local settings set extraCaCerts <file>`)']);
});

// The code review of round 2: (1) a rebuild that throws after a launch-read variable was dropped never leaves the
// client's trust in place: Node's bundled store alone, else a refusal; (2) the marker a restart carries is believed only
// for this process (its own pid, or its parent's: launch.js spawns on Windows), and the once-per-home notice is gated by
// the names it told, so a forged marker can't hide a real notice later
test('a rebuild that throws after a launch-read variable: the bundled store alone, else refused; never the client\'s trust', () => {
  const {where} = setup();
  setTo(where, 'system');
  const t = fakeTls();
  t.getCACertificates = (k) => { if (k === 'system') throw new Error('broken store'); return k === 'bundled' ? ['BUNDLED'] : ['BUNDLED', 'INHERITED']; };
  const got = ca().applyAtStart(where, {env: {NODE_EXTRA_CA_CERTS: 'x'}, platform: 'win32', tls: t, canExecve: false});
  assert.deepStrictEqual([got.action, t.set], [null, ['BUNDLED']], 'the bundled store alone');
  const broken = fakeTls();
  broken.setDefaultCACertificates = () => { throw new Error('rejected'); };
  const r = ca().applyAtStart(where, {env: {NODE_EXTRA_CA_CERTS: 'x'}, platform: 'win32', tls: broken, canExecve: false});
  assert.ok(r.action != null && /^can't run here while NODE_EXTRA_CA_CERTS is set in its environment: its certificate store couldn't be rebuilt without it \(.*\); unset it, and if you need those certificate authorities, set them with `[^`]*settings set extraCaCerts <file>`.* at a terminal$/.test(r.action.refuse), JSON.stringify(r.action));
});

test('the restart\'s marker is believed for this process only, and a told name never hides another', () => {
  const {where} = setup();
  const mine = ca().applyAtStart(where, {env: {CH_LOCAL_TRUST_IGNORED: `${process.pid}:NODE_EXTRA_CA_CERTS`}, platform: 'linux', tls: fakeTls(), canExecve: true});
  assert.deepStrictEqual(mine.dropped, ['NODE_EXTRA_CA_CERTS']);
  const forged = ca().applyAtStart(where, {env: {CH_LOCAL_TRUST_IGNORED: '12345678:NODE_TLS_REJECT_UNAUTHORIZED'}, platform: 'linux', tls: fakeTls(), canExecve: true, pid: 4242, ppid: 4241});
  assert.deepStrictEqual(forged.dropped, [], 'another process\'s marker');
  assert.deepStrictEqual(ca().applyAtStart(where, {env: {CH_LOCAL_TRUST_IGNORED: 'NODE_EXTRA_CA_CERTS'}, platform: 'linux', tls: fakeTls(), canExecve: true}).dropped, [], 'no pid');
  const said = [];
  ca().tellIgnoredOnce(where, ['NODE_TLS_REJECT_UNAUTHORIZED'], (l) => said.push(l));
  ca().tellIgnoredOnce(where, ['NODE_EXTRA_CA_CERTS'], (l) => said.push(l));
  ca().tellIgnoredOnce(where, ['NODE_EXTRA_CA_CERTS'], (l) => said.push(l));
  assert.deepStrictEqual(said.map((l) => l.split(' ')[0]), ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS'], 'each name once; one never hides another');
});

// The re-check of #260: the private copy written for real on Windows (createPrivate, a private run folder), as a copy
// that can't be written now refuses every start; and npm is not run at all when the copy can't be given to it
test('Windows, for real: childEnv writes the private copy, the run folder made private first', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const {where} = setup();
  const file = pemFile(fs.realpathSync.native(tmp('ch-extraca-win-copy-')));
  setTo(where, file);
  // (an ordinary run folder already there, made as any folder in the home: left as it is, the copy given)
  const there = ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls: fakeTls(), ceiling: null});
  assert.deepStrictEqual(there, {NODE_EXTRA_CA_CERTS: path.join(where.run, 'extra-ca.pem')});
  // (none there: made private, its DACL checked, the copy given)
  fs.rmSync(where.run, {recursive: true, force: true});
  const got = ca().childEnv(where, {copy: path.join(where.run, 'extra-ca.pem'), tls: fakeTls(), ceiling: null});
  assert.deepStrictEqual(got, {NODE_EXTRA_CA_CERTS: path.join(where.run, 'extra-ca.pem')});
  assert.strictEqual(fs.readFileSync(got.NODE_EXTRA_CA_CERTS, 'utf8'), PEM.trim() + '\n');
  // (and that folder, there now, at the next spawn)
  assert.deepStrictEqual(ca().childEnv(where, {copy: path.join(where.run, 'extra-ca-2.pem'), tls: fakeTls(), ceiling: null}), {NODE_EXTRA_CA_CERTS: path.join(where.run, 'extra-ca-2.pem')});
});

test('Windows, for real: a run folder that is a junction is refused, nothing written through it', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const {where} = setup();
  fs.rmSync(where.run, {recursive: true, force: true});
  const elsewhere = fs.realpathSync.native(tmp('ch-extraca-win-junction-'));
  fs.symlinkSync(elsewhere, where.run, 'junction');
  setTo(where, pemFile(fs.realpathSync.native(tmp('ch-extraca-win-file-'))));
  const copy = path.join(where.run, 'extra-ca.pem');
  assert.throws(() => ca().childEnv(where, {copy, tls: fakeTls(), ceiling: null}), (e) => e.code === 'EXTRA_CA_COPY' && e.message.endsWith(' (ELOOP)'));
  assert.deepStrictEqual(fs.readdirSync(elsewhere), []);
  fs.rmSync(where.run);
});

test('npm is not run when the setting\'s copy can\'t be given to it: its line is the answer', {skip: !POSIX}, async () => {
  const {where, home} = setup();
  setTo(where, pemFile(home));
  // (the run folder a file: no copy can be written in it)
  fs.rmSync(where.run, {recursive: true, force: true});
  fs.writeFileSync(where.run, '');
  let ran = false;
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: where.home, PATH: '/bin'}}), {node: process.execPath, platform: process.platform, exec: async () => { ran = true; return {status: 0, stdout: '', stderr: ''}; }});
  const r = await require('../lib/npm').npm(io, ['ci'], where.home);
  assert.strictEqual(ran, false);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /^ch-local: extra certificate authorities \(the setting extraCaCerts\) can't be given to the runtime or npm: their private copy .*extra-ca-[^ ]+\.pem can't be written/);
  fs.rmSync(where.run);
});

// Each child its own copy, which nothing rewrites while it runs (Node reads NODE_EXTRA_CA_CERTS at its first TLS use,
// and each child it spawns reads it again): an npm call's is <home>/run/extra-ca-<host>-<pid>-<hex>.pem, there for the
// call and removed after it
test('an npm call gets a copy of its own, there during the call and gone after it; two calls, two copies', {skip: !POSIX}, async () => {
  const {where, home} = setup();
  setTo(where, pemFile(home));
  const seen = [];
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: where.home, PATH: '/bin'}}), {node: process.execPath, platform: process.platform, pid: 4242, hostname: 'box-1',
    exec: async (c, a, {env}) => { const p = env.NODE_EXTRA_CA_CERTS; seen.push({p, there: fs.readFileSync(p, 'utf8'), mode: fs.statSync(p).mode & 0o777}); return {status: 0, stdout: '', stderr: ''}; }});
  const {npm} = require('../lib/npm');
  await Promise.all([npm(io, ['ci'], where.home), npm(io, ['ci'], where.home)]);
  assert.strictEqual(seen.length, 2);
  for (const s of seen) {
    assert.match(path.basename(s.p), /^extra-ca-box-1-4242-[0-9a-f]{8}\.pem$/);
    assert.strictEqual(path.dirname(s.p), where.run);
    assert.strictEqual(s.there, PEM.trim() + '\n');
    assert.strictEqual(s.mode, 0o600);
    assert.ok(!fs.existsSync(s.p), 'removed after the call');
  }
  assert.notStrictEqual(seen[0].p, seen[1].p);
  // (a call that fails: its copy removed all the same)
  const failing = Object.assign(io, {exec: async (c, a, {env}) => { seen.push({p: env.NODE_EXTRA_CA_CERTS}); throw new Error('npm died'); }});
  await assert.rejects(npm(failing, ['ci'], where.home), /npm died/);
  assert.ok(!fs.existsSync(seen[2].p));
});

test('childEnv takes no default copy: every caller names its own', () => {
  const {where} = setup();
  assert.throws(() => ca().childEnv(where, {platform: process.platform, tls: fakeTls()}), TypeError);
});
