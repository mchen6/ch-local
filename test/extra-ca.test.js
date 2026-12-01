'use strict';
require('./tmp-dirs');
// Extra certificate authorities come only from ch-local's own setting extraCaCerts (the 1.1 trust must-fix (c); Matt's
// pick), never from a client's environment: lib/extra-ca.js, applied first thing in every ch-local process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {layout} = require('../lib/home');

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUTESTtest\n-----END CERTIFICATE-----\n';
function setup(values = {}) {
  const home = fs.realpathSync.native(tmp('ch-extraca-'));
  const where = layout({COUNTINGHOUSE_HOME: home});
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values}));
  return {home, where};
}
const pemFile = (dir, text = PEM) => { const f = path.join(dir, 'ca.pem'); fs.writeFileSync(f, text); return f; };
// a tls stand-in: the default store, the inherited extras, and what a process's store became
const fakeTls = ({extra = ['INHERITED'], available = true} = {}) => {
  const t = {set: null, getCACertificates: (k) => (k === 'default' ? ['BUNDLED', ...extra] : k === 'extra' ? extra : [])};
  if (available) t.setDefaultCACertificates = (certs) => { t.set = certs; };
  return t;
};

test('the setting: an absolute path to a readable regular file, a loosening; none clears it; anything else refused', () => {
  const {where, home} = setup();
  const settings = require('../lib/settings');
  const file = pemFile(home);
  const plan = settings.planSetting(where, 'extraCaCerts', file);
  assert.deepStrictEqual([plan.next, plan.old, plan.loosened], [file, null, true]);
  assert.strictEqual(settings.planSetting(where, 'extraCaCerts', 'none').next, null);
  fs.symlinkSync(file, path.join(home, 'link.pem'));
  // (a share or a driveless path on Windows: refused as the home's rule refuses it -- the code review of #260, I6)
  const {fileProblem} = require('../lib/extra-ca');
  for (const share of ['\\\\server\\pub\\ca.pem', '//server/pub/ca.pem', '\\\\?\\UNC\\server\\pub\\ca.pem']) assert.strictEqual(fileProblem(share, 'win32'), 'on a network share', share);
  assert.strictEqual(fileProblem('\\ca.pem', 'win32'), 'not an absolute path', 'driveless');
  for (const bad of ['ca.pem', path.join(home, 'missing.pem'), path.join(home, 'link.pem'), home]) {
    assert.throws(() => settings.planSetting(where, 'extraCaCerts', bad), (e) => e.code === 'SETTING_OUT_OF_BOUNDS', bad);
  }
});

test('applied at a process\'s start: the inherited variable dropped; the setting\'s file passed to children and added in-process', () => {
  const {where, home} = setup();
  const file = pemFile(home);
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: file}}));
  const env = {NODE_EXTRA_CA_CERTS: '/client/ca.pem', PATH: '/bin'};
  const tls = fakeTls();
  const got = require('../lib/extra-ca').applyAtStart(where, {env, tls});
  assert.deepStrictEqual([got.file, got.problem, got.inProcess, got.dropped], [file, null, 'applied', true]);
  assert.strictEqual(env.NODE_EXTRA_CA_CERTS, file, 'children get the setting, never the client\'s');
  assert.deepStrictEqual(tls.set, ['BUNDLED', PEM.trim()], 'the default store, minus what was inherited, plus the file\'s');
});

test('no setting: the inherited variable dropped, in-process too; nothing added', () => {
  const {where} = setup();
  const env = {NODE_EXTRA_CA_CERTS: '/client/ca.pem'};
  const tls = fakeTls();
  const got = require('../lib/extra-ca').applyAtStart(where, {env, tls});
  assert.deepStrictEqual([got.file, env.NODE_EXTRA_CA_CERTS, tls.set], [null, undefined, ['BUNDLED']]);
});

test('a file that can\'t be read at start: no extra CAs anywhere, and why', () => {
  const {where, home} = setup();
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: path.join(home, 'gone.pem')}}));
  const env = {};
  const tls = fakeTls({extra: []});
  const got = require('../lib/extra-ca').applyAtStart(where, {env, tls});
  assert.deepStrictEqual([got.problem, env.NODE_EXTRA_CA_CERTS, tls.set], ['not found', undefined, ['BUNDLED']]);
});

test('a Node without setDefaultCACertificates: the children still get the file; in-process says unavailable', () => {
  const {where, home} = setup();
  const file = pemFile(home);
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: file}}));
  const env = {};
  const got = require('../lib/extra-ca').applyAtStart(where, {env, tls: fakeTls({available: false})});
  assert.deepStrictEqual([got.inProcess, env.NODE_EXTRA_CA_CERTS], ['unavailable', file]);
});

test('the operator\'s ceiling forbids it: a set refused, and a start uses none', () => {
  const {where, home} = setup();
  const file = pemFile(home);
  const ceiling = {state: 'trusted', ceiling: {forbid: ['extraCaCerts']}};
  assert.strictEqual(require('../lib/ceiling').ceilingRefusal(ceiling, 'extraCaCerts', file).code, 'SETTING_FORBIDDEN_BY_CEILING');
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: file}}));
  const env = {};
  const got = require('../lib/extra-ca').applyAtStart(where, {env, tls: fakeTls({extra: []}), ceiling});
  assert.deepStrictEqual([got.problem, env.NODE_EXTRA_CA_CERTS], ['the operator\'s ceiling forbids it', undefined]);
});

test('the client\'s variable never rides an allowlist: the runtime\'s and the daemon\'s', () => {
  const sc = require('../lib/shim-config');
  const env = {NODE_EXTRA_CA_CERTS: '/client/ca.pem', PATH: '/bin', HOME: '/h'};
  assert.ok(!('NODE_EXTRA_CA_CERTS' in sc.allowedEnv(env, 'linux')));
  assert.ok(!('NODE_EXTRA_CA_CERTS' in sc.runtimeEnv(env, 'linux')), 'a runtime of its own: only from the process\'s env, which applyAtStart set');
});

test('gh is run with no NODE_EXTRA_CA_CERTS at all (`gh auth token` makes no HTTPS call)', async () => {
  const seen = [];
  const io = Object.assign(fakeIo({env: {NODE_EXTRA_CA_CERTS: '/client/ca.pem', PATH: '/bin'}}), {
    platform: 'linux', exec: async (cmd, args, opts) => { seen.push(opts.env); return {status: 0, stdout: 'test-token-value\n'}; }});
  await require('../lib/github-token').ghToken(io, tmp('ch-extraca-gh-'));
  assert.strictEqual(seen.length, 1);
  assert.ok(!('NODE_EXTRA_CA_CERTS' in seen[0]), JSON.stringify(Object.keys(seen[0])));
});

// the daemon is ch-local.js too (applyAtStart runs first in it); it makes no in-process HTTPS call of its own: its only
// network is the runtime it starts (a child, given the setting's file by start) -- pinned by reading what it requires
test('the daemon\'s module makes no in-process HTTPS call', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'daemon.js'), 'utf8');
  assert.ok(!/\bfetch\(|require\('node:https'\)|require\('https'\)|io\.fetch/.test(src), 'lib/daemon.js reaches the network itself');
});

test('status says the setting in business\'s words: in use; Node without the feature; a file that can\'t be read', () => {
  const {where, home} = setup();
  const ca = require('../lib/extra-ca');
  const file = pemFile(home);
  fs.writeFileSync(where.settings, JSON.stringify({version: 1, values: {extraCaCerts: file}}));
  const opts = {settingsCommand: 'ch-local settings set extraCaCerts none', env: {}};
  assert.deepStrictEqual(ca.statusLines(where, {...opts, tls: fakeTls()}), [`extra certificate authorities: ${file} (the setting extraCaCerts)`]);
  assert.deepStrictEqual(ca.statusLines(where, {...opts, tls: fakeTls({available: false}), version: 'v22.16.0'}), [
    `extra certificate authorities: ${file} (the setting extraCaCerts)`,
    'extra certificate authorities aren\'t used by ch-local\'s own downloads on Node v22.16.0: Node 22.19 or later is needed (the runtime still uses them)']);
  fs.rmSync(file);
  assert.deepStrictEqual(ca.statusLines(where, {...opts, tls: fakeTls()}),
    [`extra certificate authorities: not used: ${file} (the setting extraCaCerts) can't be read (not found); fix the file, or run \`ch-local settings set extraCaCerts none\``]);
});
