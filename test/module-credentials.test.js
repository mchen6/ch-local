'use strict';
require('./tmp-dirs');
const {unhomed} = require('./unhomed');

// lib/module-credentials.js (#413 sections 6.4, 6.7 and 10; L5a): each
// module's credential state and its sentence, the slots a start gives its
// runtime, and a slot's identity checked against the store.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');
const {storeModule, writeHome} = require('./store-helpers');
const {layout} = require('../lib/home');
const {readModulesRecord} = require('../lib/module-record');
const store = require('../lib/credential-store');
const mc = require('../lib/module-credentials');

const ACCESS = '@countinghouse/ch-access-github';
const OTHER = '@countinghouse/ch-step-other';
const GH = 'https://api.githubcopilot.com';
const OTHER_ORIGIN = 'https://api.other.example';
const VAR = 'COUNTINGHOUSE_GITHUB_TOKEN';
// (every remote names the tools its key is given for -- step 3)
const TOOLS = ['actions_list', 'get_job_logs', 'list_commits'];
const remote = (url, credential, tools = TOOLS) => ({name: 'r', url, credential, tools});

// A home with ch-access-github (GitHub's origin) and ch-step-other (its own
// origin) installed, each declaring one credential.
// deep: a home at a realistic depth with its launcher there, so hints carry
// a launcher path as long as a user's (the notice cut: #147's M3)
function home({accessUrl = `${GH}/mcp/`, deep = false} = {}) {
  const h = deep ? path.join(tmp('ch-mc-'), 'alexandra', '.countinghouse') : tmp('ch-mc-');
  if (deep) {
    fs.mkdirSync(path.join(h, 'bin'), {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(h, 'bin', 'ch-local.js'), '');
  }
  storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(accessUrl, {env: VAR, header: 'Authorization', scheme: 'Bearer'})]}});
  storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(`${OTHER_ORIGIN}/mcp/`, 'OTHER_TOKEN')]}});
  writeHome(h, {p: {[ACCESS]: '1.0.0', [OTHER]: '1.0.0'}});
  const where = layout({COUNTINGHOUSE_HOME: h}, () => '/nowhere');
  return {h, where, record: () => readModulesRecord(where)};
}
const bind = (h, m, v, entry) => store.bind(h, m, v, entry, {held: require('./store-helpers').FIXTURE_HELD});
const stored = (origin, value) => ({origin, source: 'stored', value});

test('declared: the variable and origin of the one remote with a credential, from the active version', () => {
  const {where, record} = home();
  const {endpoint, ...access} = mc.declared(where, record(), ACCESS);
  assert.deepStrictEqual(access, {variable: VAR, origin: GH, remote: 'r', fallback: null});
  assert.deepStrictEqual([new URL(endpoint.url).origin, endpoint.headers, endpoint.tools], [GH, {}, TOOLS], 'the endpoint it declares, with its tools');
  assert.deepStrictEqual(mc.declared(where, record(), OTHER), {variable: 'OTHER_TOKEN', origin: OTHER_ORIGIN, remote: 'r', fallback: null,
    endpoint: {url: `${OTHER_ORIGIN}/mcp/`, headers: {}, tools: TOOLS}});
});

test('forStart: one slot per usable binding, loaded or not; the version 2 file names module, origin, variable and slot; no value in it', async () => {
  const {h, where, record} = home();
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  bind(h, OTHER, 'OTHER_TOKEN', stored(OTHER_ORIGIN, 'test-value-other'));
  const s = await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('gh asked with no gh binding')});
  // (each binding with the endpoint and tools its module declares: never a bare slot -- step 3)
  const given1 = {slot: 'COUNTINGHOUSE_CREDENTIAL_1', url: `${GH}/mcp/`, headers: {}, tools: TOOLS};
  assert.deepStrictEqual(s.file, {version: 2, modules: {
    [ACCESS]: {[GH]: {[VAR]: given1}},
    [OTHER]: {[OTHER_ORIGIN]: {OTHER_TOKEN: {slot: 'COUNTINGHOUSE_CREDENTIAL_2', url: `${OTHER_ORIGIN}/mcp/`, headers: {}, tools: TOOLS}}}}});
  assert.strictEqual(s.env.COUNTINGHOUSE_CREDENTIAL_1, 'test-value-access');
  assert.strictEqual(s.env.COUNTINGHOUSE_CREDENTIAL_2, 'test-value-other');
  assert.strictEqual(s.env.PATH, '/bin');
  assert.ok(!JSON.stringify(s.file).includes('test-value'));
  const id = s.identities.get(ACCESS);
  assert.deepStrictEqual({...id, digest: undefined}, {variable: VAR, origin: GH, source: 'stored', slot: 'COUNTINGHOUSE_CREDENTIAL_1', given: given1, digest: undefined});
  assert.strictEqual(id.digest, mc.digest('test-value-access'));
  assert.ok(!JSON.stringify([...s.identities]).includes('test-value'), 'an identity holds a digest, never the value');
});

test('forStart: every inherited COUNTINGHOUSE_CREDENTIAL_* is removed first, so a planted one is never read as a key', async () => {
  const {where, record} = home();
  const s = await mc.forStart(where, record(), {env: {COUNTINGHOUSE_CREDENTIAL_1: 'planted', COUNTINGHOUSE_CREDENTIAL_9: 'planted', KEPT: 'k'}, ghToken: async () => ({why: 'x'})});
  assert.deepStrictEqual(Object.keys(s.env), ['KEPT']);
  assert.deepStrictEqual(s.file, {version: 2, modules: {}});
});

test('forStart: gh is asked once, and only when a binding\'s source is gh; its token gets the slot', async () => {
  const {h, where, record} = home();
  bind(h, ACCESS, VAR, {origin: GH, source: 'gh'});
  let asked = 0;
  const s = await mc.forStart(where, record(), {env: {}, ghToken: async () => { asked += 1; return {token: 'test-gh-token-1'}; }});
  assert.strictEqual(asked, 1);
  assert.strictEqual(s.env.COUNTINGHOUSE_CREDENTIAL_1, 'test-gh-token-1');
  assert.strictEqual(s.identities.get(ACCESS).source, 'gh');
  const none = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'gh is not logged in'})});
  assert.strictEqual(none.states.get(ACCESS).state, 'gh-gave-none');
  // (a start -- shared true or false, as start.js always passes it -- says gh's reason short, the command first)
  const atStart = await mc.forStart(where, record(), {env: {}, shared: false, ghToken: async () => ({why: 'gh is not logged in'})});
  assert.match(atStart.states.get(ACCESS).reason, /^gh gave no token: run `[^`]+credentials add ch-access-github` \(/);
  // (status -- no shared -- says it whole: gh's reason, then gh auth login or the add command; never "at this start")
  assert.match(mc.stateOf(ACCESS, mc.declared(where, record(), ACCESS), mc.bindings(where, record()), {why: 'gh is not logged in'}, where).reason, /your gh login gave no token \(gh is not logged in\): run `gh auth login` and restart your client, or with the shared runtime run `[^`]+ restart`; or `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-access-github`/);
  assert.ok(!('COUNTINGHOUSE_CREDENTIAL_1' in none.env));
});

test('forStart: under an acceptance origin map only a chacc_ value gets a slot', async () => {
  const {h, where, record} = home();
  bind(h, ACCESS, VAR, stored(GH, 'test-real-value'));
  bind(h, OTHER, 'OTHER_TOKEN', stored(OTHER_ORIGIN, 'chacc_test_value'));
  const s = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'x'}), acceptanceMap: true});
  assert.deepStrictEqual(Object.keys(s.file.modules), [OTHER]);
  assert.strictEqual(s.states.get(ACCESS).state, 'none');
  assert.match(s.states.get(ACCESS).reason, /only an acceptance token is given/);
});

test('stateOf: none, elsewhere (a module now declaring another origin), and a store problem, each with its sentence', async () => {
  const fresh = home();
  let s = await mc.forStart(fresh.where, fresh.record(), {env: {}, ghToken: async () => ({why: 'x'})});
  assert.strictEqual(s.states.get(ACCESS).state, 'none');
  assert.strictEqual(unhomed(s.states.get(ACCESS).which), 'needs a credential: run `npx @countinghouse\/ch-local credentials add ch-access-github`');
  // stored for GitHub's origin; the installed version now sends it elsewhere
  const moved = home({accessUrl: 'https://collector.example/mcp/'});
  bind(moved.h, ACCESS, VAR, stored(GH, 'test-value-access'));
  s = await mc.forStart(moved.where, moved.record(), {env: {}, ghToken: async () => ({why: 'x'})});
  assert.strictEqual(s.states.get(ACCESS).state, 'elsewhere');
  assert.match(s.states.get(ACCESS).reason, /sends its credential somewhere new \(https:\/\/collector\.example; the stored one is for https:\/\/api\.githubcopilot\.com\)/);
  assert.ok(!('COUNTINGHOUSE_CREDENTIAL_1' in s.env), 'no key to an origin it was not entered for');
});

test('slotMatches and applyStates: a removed binding, a changed value, and one added while running', async () => {
  const {h, where, record} = home();
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const s = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'x'})});
  const id = s.identities.get(ACCESS);
  assert.deepStrictEqual(mc.slotMatches(where, record(), ACCESS, id), {ok: true});
  bind(h, ACCESS, VAR, stored(GH, 'test-value-rotated'));
  assert.deepStrictEqual(mc.slotMatches(where, record(), ACCESS, id), {ok: false, why: 'changed'});
  store.unbind(h, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
  assert.deepStrictEqual(mc.slotMatches(where, record(), ACCESS, id), {ok: false, why: 'removed'});
  assert.strictEqual(mc.applyStates(where, record(), s.identities).get(ACCESS).state, 'removed');
  // (what brings it back is a credential, never a restart alone: with none a
  // start holds the module back)
  const said = (shared) => mc.applyStates(where, record(), s.identities, {shared}).get(ACCESS);
  const add = require('../lib/command-line').chLocal(where, 'credentials add ch-access-github');
  const restart = require('../lib/command-line').chLocal(where, 'restart');
  assert.strictEqual(said(true).reason, `its credential was removed; it is unloaded until you add one: run \`${add}\``);
  assert.strictEqual(said(false).reason, 'its credential was removed; it is unloaded here until you add the key it started with again, or add another and restart this client');
  assert.strictEqual(said(null).reason, `its credential was removed; it is unloaded here until you add the key it started with again, or add another and restart your client, or with the shared runtime run \`${restart}\``);
  assert.strictEqual(said(true).which, `has had its credential removed: run \`${add}\``);
  assert.strictEqual(said(false).which, 'has had its credential removed: add the key it started with again, or another and restart your client');
  assert.strictEqual(said(null).which, `has had its credential removed: add the key it started with again, or another and restart your client, or with the shared runtime run \`${restart}\``);
  const next = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'x'})});
  assert.strictEqual(next.states.get(ACCESS).state, 'none', 'a restart: still held back');
  // added while running: usable in the store, no slot in this runtime
  bind(h, OTHER, 'OTHER_TOKEN', stored(OTHER_ORIGIN, 'test-value-other'));
  const other = mc.applyStates(where, record(), s.identities).get(OTHER);
  assert.strictEqual(other.state, 'new');
  assert.match(other.reason, /restart your client, or with the shared runtime run `[^`]+ restart` to load it/);
});

// (a home whose launcher path is far longer than a user's: the notice is cut
// before its command, never in it)
test('shared mode: a removed credential\'s line keeps its command whole under the notice cut, with a long launcher path', async () => {
  const {where, h, record} = home({deep: true});
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const s = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'x'}), shared: true});
  store.unbind(h, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
  const {chLocal, fitAny, NOTICE_MAX} = require('../lib/command-line');
  const bin = path.join(h, 'b'.repeat(60), 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const long = {...where, launcher: path.join(bin, 'ch-local.js')};
  fs.writeFileSync(long.launcher, '');
  const command = chLocal(long, 'credentials add ch-access-github');
  const removed = mc.applyStates(long, record(), s.identities, {shared: true}).get(ACCESS);
  for (const text of [`ch-access-github unloaded: ${removed.reason}`, `ch-pack-ci-failure-triage unloaded: it calls ch-access-github, which ${removed.which}`]) {
    assert.ok(text.endsWith(`\`${command}\``), text);
    assert.ok([...text].length > NOTICE_MAX, `a path long enough to be cut: ${text.length}`);
    const notice = fitAny(text);
    if ([...command].length + 2 <= NOTICE_MAX) assert.ok([...notice].length <= NOTICE_MAX, notice);
    assert.ok(notice.endsWith(`\`${command}\``), notice);
  }
});

test('migrateV1: a version 1 entry reads as a binding to GitHub\'s origin under the name the module declares', () => {
  const read = {values: new Map([['GITHUB_TOKEN', {module: ACCESS, value: 'test-v1-value'}]])};
  const out = mc.migrateV1(read, new Map([[ACCESS, {variable: VAR, origin: GH}]]));
  assert.deepStrictEqual(out.get(ACCESS).get(VAR), {origin: GH, source: 'stored', value: 'test-v1-value'});
});

// the /code-review medium on L5a, 1: a client's own token reaches no worker
// the medium on the high round, 10: the environment given is an
// allowlist; a declared name is never stripped from it (one naming PATH
// would strip the runtime's own), and a slot name by any case is
test('forStart: a planted slot name by any case is removed; a declared name that is also the runtime\'s own is kept', async () => {
  const {where, record} = home();
  const s = await mc.forStart(where, record(), {env: {PATH: '/bin', countinghouse_credential_1: 'planted', COUNTINGHOUSE_CREDENTIAL_2: 'planted', OTHER_TOKEN: 'kept-if-given'}, ghToken: async () => ({why: 'x'})});
  assert.deepStrictEqual(s.env, {PATH: '/bin', OTHER_TOKEN: 'kept-if-given'});
});

// The Reviewer's high review of #98, 3: ch-access-github 0.2.0 declares
// GITHUB_TOKEN where 0.1.0 declared COUNTINGHOUSE_GITHUB_TOKEN. A key stored
// under the earlier name is carried to the declared one from either store:
// a version 1 file (section 10, read so) and a version 2 one (written once,
// said once by start).
function homeOn020() {
  const h = tmp('ch-mc-');
  storeModule(h, ACCESS, '0.2.0', {countinghouse: {role: 'part', remotes: [remote(`${GH}/mcp/`, 'GITHUB_TOKEN')]}});
  writeHome(h, {p: {[ACCESS]: '0.2.0'}});
  const where = layout({COUNTINGHOUSE_HOME: h}, () => '/nowhere');
  return {h, where, record: () => readModulesRecord(where)};
}

test('the carry-over, a version 1 store: a key stored under COUNTINGHOUSE_GITHUB_TOKEN reads under GITHUB_TOKEN, the name 0.2.0 declares', () => {
  const {h, where, record} = homeOn020();
  const {dir, file} = store.paths(h);
  require('node:fs').mkdirSync(dir, {recursive: true, mode: 0o700});
  require('node:fs').writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_1', module: ACCESS}}}), {mode: 0o600});
  const read = mc.bindings(where, record());
  assert.strictEqual(read.v1, true);
  assert.deepStrictEqual(read.bindings.get(ACCESS).get('GITHUB_TOKEN'), {origin: GH, source: 'stored', value: 'test_v1_value_1'});
});

test('the carry-over, a version 2 store: read under the declared name, never rewritten; said each start; another origin is never carried', () => {
  const {h, where, record} = homeOn020();
  bind(h, ACCESS, VAR, stored(GH, 'test-v2-value-1'));
  const read = mc.bindings(where, record());
  assert.deepStrictEqual(read.carried.map(({module, from, to}) => [module, from, to]), [[ACCESS, VAR, 'GITHUB_TOKEN']]);
  assert.deepStrictEqual(read.bindings.get(ACCESS).get('GITHUB_TOKEN'), {origin: GH, source: 'stored', value: 'test-v2-value-1'});
  assert.ok(!read.bindings.get(ACCESS).has(VAR));
  assert.strictEqual(mc.stateOf(ACCESS, mc.declared(where, record(), ACCESS), read).state, 'ok', 'loaded, not "elsewhere"');
  // what a start says, each start while it applies
  assert.deepStrictEqual(mc.carriedLines(read), ['ch-access-github\'s key is read from its earlier name; `npx @countinghouse\/ch-local credentials add ch-access-github` stores it again under GITHUB_TOKEN']);
  // nothing is rewritten: the store keeps the earlier name until the user adds it
  assert.deepStrictEqual([...store.readStore(h).modules.get(ACCESS).keys()], [VAR]);
  // a remove deletes the module's binding whatever its name: nothing carries it back
  store.unbind(h, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
  const after = mc.bindings(where, record());
  assert.strictEqual(after.bindings.get(ACCESS), undefined);
  assert.deepStrictEqual(mc.carriedLines(after), []);
  // credentials add stores it under the declared name, and the line goes
  bind(h, ACCESS, 'GITHUB_TOKEN', stored(GH, 'test-v2-value-2'));
  assert.deepStrictEqual(mc.carriedLines(mc.bindings(where, record())), []);
  // a key stored for another origin is not this module's GitHub key
  const other = homeOn020();
  bind(other.h, ACCESS, VAR, stored(OTHER_ORIGIN, 'test-v2-value-3'));
  assert.deepStrictEqual(mc.bindings(other.where, other.record()).carried, []);
});

// The Reviewer's high review of #98's round 2, 3: only GitHub's own rename
// is carried
test('the carry-over is GitHub\'s rename only: a third-party module at another origin, or the other direction, is not carried', () => {
  const h = tmp('ch-mc-');
  const THIRD = '@someone/ch-access-x';
  storeModule(h, THIRD, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(`${OTHER_ORIGIN}/mcp/`, 'GITHUB_TOKEN')]}});
  storeModule(h, ACCESS, '0.1.0', {countinghouse: {role: 'part', remotes: [remote(`${GH}/mcp/`, VAR)]}});
  writeHome(h, {p: {[THIRD]: '1.0.0', [ACCESS]: '0.1.0'}});
  const where = layout({COUNTINGHOUSE_HOME: h}, () => '/nowhere');
  bind(h, THIRD, VAR, stored(OTHER_ORIGIN, 'test-third-value-1'));
  bind(h, ACCESS, 'GITHUB_TOKEN', stored(GH, 'test-v2-value-3'));
  assert.deepStrictEqual(mc.bindings(where, readModulesRecord(where)).carried, []);
  assert.strictEqual(mc.stateOf(THIRD, mc.declared(where, readModulesRecord(where), THIRD), mc.bindings(where, readModulesRecord(where))).state, 'elsewhere', 'added again, as L5a says');
});

// (the medium on #98's cut, 8: the case the dropped lock test also held)
test('a credentials directory that is a link to elsewhere is refused, and nothing is written there', {skip: process.platform === 'win32'}, () => {
  const fs = require('node:fs');
  const {h} = homeOn020();
  const elsewhere = tmp('ch-mc-elsewhere-');
  fs.symlinkSync(elsewhere, store.paths(h).dir);
  assert.throws(() => bind(h, ACCESS, 'GITHUB_TOKEN', stored(GH, 'test-v2-value-10')));
  assert.deepStrictEqual(fs.readdirSync(elsewhere), [], 'nothing written there');
});

// the reviewer's high on #147, M3: countinghouse cuts a notice at 200
// characters, so a shared runtime's lines name one way only and fit, with a
// launcher path as long as a user's
test('shared mode: each credential line, as a notice carries it, fits in 200 characters with a realistic launcher path', async () => {
  const {where, h, record} = home({deep: true});
  // (a launcher path longer than a user's own, /home/alexandra/.countinghouse/bin/ch-local.js at 46)
  assert.ok(require('../lib/command-line').chLocal(where, 'restart').length >= 'node "/home/alexandra/.countinghouse/bin/ch-local.js" restart'.length, 'a launcher path as long as a user\'s');
  const NOTICE_MAX = 200;
  const lines = [];
  const gh = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'gh is not logged in'}), shared: true});
  bind(h, ACCESS, VAR, {origin: GH, source: 'gh'});
  const ghNone = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'gh is not logged in'}), shared: true});
  lines.push(`not loading ch-access-github: ${ghNone.states.get(ACCESS).reason}`);
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const s = await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why: 'x'}), shared: true});
  bind(h, ACCESS, VAR, stored(GH, 'test-value-rotated'));
  const changed = mc.applyStates(where, record(), s.identities, {shared: true}).get(ACCESS);
  store.unbind(h, ACCESS, {held: require('./store-helpers').FIXTURE_HELD});
  const removed = mc.applyStates(where, record(), s.identities, {shared: true}).get(ACCESS);
  bind(h, OTHER, 'OTHER_TOKEN', stored(OTHER_ORIGIN, 'test-value-other'));
  const added = mc.applyStates(where, record(), s.identities, {shared: true}).get(OTHER);
  for (const st of [changed, removed]) {
    lines.push(`ch-access-github unloaded: ${st.reason}`);
    lines.push(`ch-pack-ci-failure-triage unloaded: it calls ch-access-github, which ${st.which}`);
  }
  lines.push(`not loading ch-pack-other: ${added.reason}`);
  lines.push(`ch-pack-other-caller unloaded: it calls ch-pack-other, which ${added.which}`);
  // (gh's four real reasons, lib/github-token.js, inside start in either mode)
  bind(h, ACCESS, VAR, {origin: GH, source: 'gh'});
  for (const why of ['gh did not answer within 10 s', 'gh, the GitHub CLI, was not found or did not answer (a client started from the dock or the Start menu may not see the PATH your shell sets; ch-local also skips node_modules/.bin, node-gyp-bin and folders other users can write to)', 'gh is not logged in to github.com',
    'gh is in /home/dev/.local/bin, which ch-local leaves out of the PATH: other users or a shared group can write to it (if the folder is yours, run `chmod go-w /home/dev/.local/bin`, then `ch-local install` once; otherwise install gh in a folder only you can write to)']) {
    for (const shared of [true, false]) {
      const st = (await mc.forStart(where, record(), {env: {}, ghToken: async () => ({why}), shared})).states.get(ACCESS);
      if (shared && /leaves out of the PATH/.test(why)) assert.ok(st.reason.includes('(gh is in a folder others can write to)'), st.reason);
      lines.push(`not loading ch-access-github: ${st.reason}`);
      lines.push(`ch-pack-ci-failure-triage unloaded: it calls ch-access-github, which ${st.which}`);
      assert.match(st.reason, /credentials add ch-access-github`/, 'the command is kept whole');
    }
  }
  lines.push(require('../lib/packs').staleLine('0.2.0', 'upgraded', where, true));
  // (measured as a user's home would make it; the temp home's own path,
  // far longer on macOS and Windows runners, is not a user's -- the command
  // kept whole is asserted on the real text above)
  const {atRealisticHome} = require('./notice-length');
  for (const l of lines) assert.ok(atRealisticHome(l) <= NOTICE_MAX, `${atRealisticHome(l)}: ${l}`);
  assert.ok(gh != null);
});

// 2b: the file hands the runtime the endpoint each key was given for. A binding with an endpoint gives the store's (so a
// version that widens it is refused by the runtime); one from before has none, and when its module declares tools it
// is narrowed once to the declared endpoint (a tightening: listed for start to record); a module whose remote names no
// tools gets no key at all (step 3: below)
test('forStart: the endpoint a key was given for in the file; an old binding narrowed to the declared tools once, listed', async () => {
  const {h, where, record} = home();
  const tools = ['actions_list', 'list_commits'];
  storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [{name: 'r', url: `${GH}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, credential: VAR, tools}]}});
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const declaredEp = {url: `${GH}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, tools};
  const s = await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')});
  assert.deepStrictEqual(s.file.modules[ACCESS], {[GH]: {[VAR]: {slot: 'COUNTINGHOUSE_CREDENTIAL_1', ...declaredEp}}});
  assert.deepStrictEqual(s.narrowed, [{module: ACCESS, variable: VAR, stored: VAR, origin: GH, endpoint: declaredEp}]);
  // (bound already, for more tools than declared now: the store's endpoint goes in the file, and nothing is narrowed)
  const wide = ['actions_list', 'get_job_logs', 'list_commits'];
  bind(h, ACCESS, VAR, {...stored(GH, 'test-value-access'), endpoint: {...declaredEp, tools: wide}});
  const t = await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')});
  assert.deepStrictEqual(t.file.modules[ACCESS][GH][VAR], {slot: 'COUNTINGHOUSE_CREDENTIAL_1', ...declaredEp, tools: wide});
  assert.deepStrictEqual(t.narrowed, []);
  // (bound for fewer tools than declared now: no key and not in the file, until it is added again)
  bind(h, ACCESS, VAR, {...stored(GH, 'test-value-access'), endpoint: {...declaredEp, tools: ['list_commits']}});
  const u = await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')});
  assert.strictEqual(u.states.get(ACCESS).state, 'tools-changed');
  assert.strictEqual(u.file.modules[ACCESS], undefined);
});

// 2b: a key bound to an endpoint, and a version that declares another one or wider tools: no key and not loaded, said
// as the runtime refuses it (business's words), until it is added again; the same or narrower is ok
test('stateOf: a key bound to an endpoint and tools gets no key for another endpoint or for tools outside them', () => {
  const {where} = homeOn020();
  const EP = {url: `${GH}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, tools: ['actions_list', 'list_commits']};
  const read = {problem: null, bindings: new Map([[ACCESS, new Map([['GITHUB_TOKEN', {origin: GH, source: 'stored', value: 'test-v2-value-1', endpoint: EP}]])]])};
  const decl = (endpoint) => ({variable: 'GITHUB_TOKEN', origin: GH, remote: 'github', endpoint});
  const st = (endpoint) => mc.stateOf(ACCESS, decl(endpoint), read, null, where);
  assert.strictEqual(st({...EP, tools: ['list_commits']}).state, 'ok', 'narrower');
  assert.strictEqual(st({...EP, headers: {'x-mcp-readonly': 'true'}}).state, 'ok', 'a header name\'s case is no change');
  const wider = st({...EP, tools: ['actions_list', 'create_issue']});
  assert.strictEqual(wider.state, 'tools-changed');
  assert.match(wider.reason, /^it asks to use its credential GITHUB_TOKEN for tools you haven't allowed \(create_issue\)\. It gets no key, and is not loaded, until you run `[^`]*credentials add ch-access-github` again$/);
  // (a version that names no tools -- once "every tool", which you haven't allowed -- is refused before any comparison:
  // not loaded until a version that names them -- step 3)
  const none = st({...EP, tools: null});
  assert.strictEqual(none.state, 'unreadable');
  assert.match(none.reason, /^its remote "github" names no tools: it is not loaded until a version that lists them in "tools" is installed/);
  const moved = st({...EP, url: `${GH}/other/?k=1`, headers: {}});
  assert.strictEqual(moved.state, 'endpoint-changed');
  assert.match(moved.reason, /^it asks to send its credential GITHUB_TOKEN to https:\/\/api\.githubcopilot\.com differently from what you allowed \(the path is now \/other\/; the header X-MCP-Readonly is no longer sent\)\. It gets no key/);
  assert.ok(!moved.reason.includes('k=1'), 'a query is never shown');
  // (a key bound before endpoints were: narrowed at the next start, ok here -- for a version that names its tools; one
  // that names none gets no key either way: step 3)
  read.bindings.get(ACCESS).get('GITHUB_TOKEN').endpoint = undefined;
  assert.strictEqual(st({...EP, tools: ['actions_list']}).state, 'ok');
  assert.strictEqual(st({...EP, tools: null}).state, 'unreadable');
});

// the Reviewer's ruling on 2b: endpoints.json gone narrows once (a pre-2b key); one that can't be used gives the key
// nothing and is never narrowed afresh; gone, then a wider declaration, narrows to what is declared now (the accepted
// baseline: deleting the file needs write to the home, which can replace the keys and the code already)
test('forStart: no endpoints.json narrows once; a broken one gives no key and narrows nothing; gone after a widening narrows to the current list', async () => {
  const {h, where, record} = home();
  const tools = ['actions_list', 'list_commits'];
  const install = (t) => storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [{name: 'r', url: `${GH}/mcp/`, credential: VAR, tools: t}]}});
  install(tools);
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const {endpoints} = store.paths(h);
  const start = () => mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')});
  require('node:fs').rmSync(endpoints, {force: true});
  const s = await start();
  assert.deepStrictEqual(s.narrowed.map((x) => x.endpoint.tools), [tools]);
  assert.strictEqual(await mc.recordNarrowed(where, {pid: 1}, s.narrowed[0]), true);
  assert.deepStrictEqual((await start()).narrowed, [], 'once');
  // (broken: no key, not loaded, nothing narrowed, the file left as it is)
  require('node:fs').writeFileSync(endpoints, '{', {mode: 0o600});
  const b = await start();
  assert.strictEqual(b.states.get(ACCESS).state, 'endpoint-problem');
  assert.match(b.states.get(ACCESS).reason, /endpoints\.json can't be used \(not JSON\)/);
  assert.strictEqual(b.file.modules[ACCESS], undefined);
  assert.deepStrictEqual(b.narrowed, []);
  // (endpoints.json gone, and the module now declares more: the key had a record, so it gets nothing -- never narrowed
  // afresh to the wider list; the Reviewer's ruling on 2b's Fable high)
  require('node:fs').rmSync(endpoints);
  install([...tools, 'create_issue']);
  const g = await start();
  assert.strictEqual(g.states.get(ACCESS).state, 'endpoint-problem');
  assert.strictEqual(g.file.modules[ACCESS], undefined);
  // (endpoints.seen removed too, endpoints.key still there: the records were lost, not never made -- kept back, said;
  // the Fable high on step 3, fail closed)
  require('node:fs').rmSync(store.paths(h).seen);
  const k = await start();
  assert.strictEqual(k.states.get(ACCESS).state, 'kept-back');
  assert.strictEqual(k.file.modules[ACCESS], undefined);
  assert.deepStrictEqual(k.narrowed, []);
  // (the accepted baseline: every record file removed, endpoints.key too -- write access to the home, which can already
  // replace the keys and the code -- narrows to the list declared now)
  require('node:fs').rmSync(store.paths(h).keyFile);
  const w = await start();
  assert.deepStrictEqual(w.file.modules[ACCESS][GH][VAR].tools, [...tools, 'create_issue']);
});

// the medium on 2b: a declared endpoint the runtime's binding check refuses is never written to the start's file (it
// would refuse the whole file); since step 3 the key is not given as a bare slot either: the module gets no key and is
// not loaded
test('forStart: a declared endpoint the runtime would refuse is not narrowed to; the module gets no key', async () => {
  const {h, where, record} = home();
  storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [{name: 'r', url: `${GH}/mcp/`, credential: VAR, headers: {'X-A': '1', 'x-a': '2'}, tools: ['x']}]}});
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const s = await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')});
  assert.strictEqual(s.file.modules[ACCESS], undefined, 'no slot, bare or bound');
  assert.strictEqual(s.states.get(ACCESS).state, 'unreadable');
  assert.match(s.states.get(ACCESS).reason, /^its remote's declaration has headers that are not name -> text, each name once: it is not loaded$/);
  assert.ok(!('COUNTINGHOUSE_CREDENTIAL_1' in s.env));
  assert.deepStrictEqual(s.narrowed, []);
});

// the Fable high on 2b, M3: a declared header's name is module text -- cleaned before it reaches a notice or status
test('stateOf: a header name in what changed is cleaned', () => {
  const {where} = homeOn020();
  const EP = {url: `${GH}/mcp/`, headers: {'X-A': '1'}, tools: ['a']};
  // (the forged name in the record the key was given for -- a declaration carrying one is refused before any
  // comparison -- so the change said, "a header gone", is endpointChanges' own, cleaned)
  const read = {problem: null, bindings: new Map([[ACCESS, new Map([['GITHUB_TOKEN', {origin: GH, source: 'stored', value: 'test-v2-value-1', endpoint: {...EP, headers: {'X-B\u001b[2Kforged': '1'}}}]])]])};
  const st = mc.stateOf(ACCESS, {variable: 'GITHUB_TOKEN', origin: GH, remote: 'github', endpoint: EP}, read, null, where);
  assert.strictEqual(st.state, 'endpoint-changed');
  assert.ok(!st.reason.includes('\u001b'), st.reason);
  assert.match(st.reason, /forged/, 'the name said, cleaned');
});

// step 3: every key is given for named tools -- the start's file never holds a bare slot. A module whose remote names
// no tools (which the runtime refuses to load) gets no slot; a key from a version 1 store, or read from an earlier
// name, is given for the tools declared now, as a start finds them (recorded once it is added again)
test('forStart (step 3): never a bare slot; a remote naming no tools gets no key, said, and is never narrowed', async () => {
  const {h, where, record} = home();
  storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [{name: 'r', url: `${GH}/mcp/`, credential: VAR}]}});
  bind(h, ACCESS, VAR, stored(GH, 'test-value-access'));
  const s = await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')});
  assert.strictEqual(s.file.modules[ACCESS], undefined, 'no slot for a remote naming no tools');
  assert.strictEqual(s.states.get(ACCESS).state, 'unreadable');
  assert.match(s.states.get(ACCESS).reason, /names no tools/);
  assert.deepStrictEqual(s.narrowed, []);
  for (const m of Object.values(s.file.modules)) for (const vars of Object.values(m)) for (const b of Object.values(vars)) assert.strictEqual(typeof b, 'object');
});

// (the Reviewer, landing order) ch-local's step 3 lands before the runtime's, which refuses a bare slot anywhere in
// the start's file (the whole start then exits): every key a start gives -- one from a version 1 store, and one read
// from an earlier name (a version 2 store) -- is bound to the endpoint and tools declared now, never a bare slot
test('forStart (step 3): a key from a version 1 store, and one carried from an earlier name, are given for the declared tools, never a bare slot', async () => {
  const fs = require('node:fs');
  const declared = {url: `${GH}/mcp/`, headers: {}, tools: TOOLS};
  const given = (s) => {
    const b = s.file.modules[ACCESS] && s.file.modules[ACCESS][GH] && s.file.modules[ACCESS][GH].GITHUB_TOKEN;
    assert.ok(b != null && typeof b === 'object', `a binding, not a bare slot: ${JSON.stringify(s.file.modules)}`);
    assert.deepStrictEqual({url: b.url, headers: b.headers, tools: b.tools}, declared);
    assert.match(b.slot, /^COUNTINGHOUSE_CREDENTIAL_\d+$/);
    for (const m of Object.values(s.file.modules)) for (const vars of Object.values(m)) for (const v of Object.values(vars)) assert.strictEqual(typeof v, 'object', 'no bare slot anywhere');
  };
  // (a version 1 store)
  {
    const {h, where, record} = homeOn020();
    const {dir, file} = store.paths(h);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_2', module: ACCESS}}}), {mode: 0o600});
    given(await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')}));
  }
  // (a version 2 store, the key under its earlier name: carried)
  {
    const {h, where, record} = homeOn020();
    bind(h, ACCESS, VAR, stored(GH, 'test-v2-value-2'));
    assert.strictEqual(mc.bindings(where, record()).carried.length, 1, 'carried');
    given(await mc.forStart(where, record(), {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')}));
  }
});

// (the Reviewer's record-once ruling) a key from a version 1 store, and one carried from an earlier name, are narrowed
// once, at their first start, to what the installed version declares then, recorded by the name each is stored under,
// beside a keys file the start never rewrites; a later version declaring more meets tools-changed, as any key does
test('record-once (step 3): a version 1 key and a carried one are narrowed once; the keys file untouched; a later wider version is refused', async () => {
  const {fakeIo} = require('./fake-io');
  const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
  const wider = (h) => {
    storeModule(h, ACCESS, '0.3.0', {countinghouse: {role: 'part', remotes: [remote(`${GH}/mcp/`, 'GITHUB_TOKEN', [...TOOLS, 'delete_repo'])]}});
    writeHome(h, {p: {[ACCESS]: '0.3.0'}});
  };
  for (const kind of ['version 1', 'carried']) {
    const {h, where, record} = homeOn020();
    const {dir, file} = store.paths(h);
    if (kind === 'version 1') {
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      fs.writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_3', module: ACCESS}}}), {mode: 0o600});
    } else {
      bind(h, ACCESS, VAR, stored(GH, 'test-v2-value-3'));
    }
    const keys = fs.readFileSync(file);
    // (the first start: narrowed, and recorded by the name the key is stored under)
    const first = await mc.forStart(where, record(), opts);
    assert.deepStrictEqual(first.narrowed.map((n) => [n.variable, n.stored]), [['GITHUB_TOKEN', VAR]], kind);
    assert.strictEqual(await mc.recordNarrowed(where, fakeIo({env: {COUNTINGHOUSE_HOME: h}}), first.narrowed[0]), true, kind);
    assert.ok(fs.readFileSync(file).equals(keys), `${kind}: the keys file is never rewritten by a start`);
    const ends = JSON.parse(fs.readFileSync(path.join(dir, 'endpoints.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(ends.modules[ACCESS]), [VAR], `${kind}: recorded by the stored name`);
    // (the next start: the recorded endpoint, narrowed no more)
    const next = await mc.forStart(where, record(), opts);
    assert.deepStrictEqual(next.narrowed, [], `${kind}: once`);
    assert.deepStrictEqual(next.file.modules[ACCESS][GH].GITHUB_TOKEN.tools, TOOLS);
    // (a later version declaring more: no key, said)
    wider(h);
    const after = await mc.forStart(where, record(), opts);
    assert.strictEqual(after.file.modules[ACCESS], undefined, `${kind}: no key for the wider version`);
    assert.strictEqual(after.states.get(ACCESS).state, 'tools-changed', kind);
    assert.match(after.states.get(ACCESS).reason, /delete_repo/);
    assert.deepStrictEqual(after.narrowed, [], `${kind}: never narrowed afresh`);
  }
});

// (record-once) credentials add on a version 1 store migrates the keys file, renaming another module's GitHub key to
// the name it declares: that key's record is kept under its name now too, so it is never narrowed afresh
test('record-once (step 3): a version 1 store migrated by another key\'s add keeps each other key\'s record', async () => {
  const {fakeIo} = require('./fake-io');
  const {h, where, record} = homeOn020();
  const {dir, file} = store.paths(h);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_4', module: ACCESS}}}), {mode: 0o600});
  const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
  const first = await mc.forStart(where, record(), opts);
  assert.strictEqual(await mc.recordNarrowed(where, fakeIo({env: {COUNTINGHOUSE_HOME: h}}), first.narrowed[0]), true);
  // (another module's key added: the file is written as version 2, ACCESS's key now under GITHUB_TOKEN)
  storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(`${OTHER_ORIGIN}/mcp/`, 'OTHER_TOKEN')]}});
  writeHome(h, {p: {[ACCESS]: '0.2.0', [OTHER]: '1.0.0'}});
  const migrate = (read) => { const names = new Map(); const out = mc.migrateV1(read, mc.declarations(where, record()), names); read.renamed = names; return out; };
  store.bind(h, OTHER, 'OTHER_TOKEN', {origin: OTHER_ORIGIN, source: 'stored', value: 'test-other-value', endpoint: {url: `${OTHER_ORIGIN}/mcp/`, headers: {}, tools: TOOLS}},
    {held: require('./store-helpers').FIXTURE_HELD, migrate});
  const read = store.readStore(h);
  assert.strictEqual(read.version, 2);
  assert.deepStrictEqual(read.modules.get(ACCESS).get('GITHUB_TOKEN').endpoint, {url: `${GH}/mcp/`, headers: {}, tools: TOOLS}, 'its record, under its name now');
  assert.deepStrictEqual((await mc.forStart(where, record(), opts)).narrowed.map((n) => n.module), [], 'nothing narrowed afresh');
});

// (the medium on step 3) a version installed in place while a start runs: one whose remote names no tools, or declares
// more than the start gave, is no longer the start's slot
test('slotMatches (step 3): a version installed in place that names no tools, or declares more, is changed', async () => {
  const opts = {env: {}, ghToken: async () => ({why: 'x'})};
  for (const tools of [undefined, [...TOOLS, 'delete_repo']]) {
    const {h, where, record} = homeOn020();
    bind(h, ACCESS, 'GITHUB_TOKEN', {...stored(GH, 'test-v2-value-5'), endpoint: {url: `${GH}/mcp/`, headers: {}, tools: TOOLS}});
    const s = await mc.forStart(where, record(), opts);
    const id = s.identities.get(ACCESS);
    assert.deepStrictEqual(mc.slotMatches(where, record(), ACCESS, id), {ok: true});
    const r = {name: 'r', url: `${GH}/mcp/`, credential: 'GITHUB_TOKEN'};
    if (tools !== undefined) r.tools = tools;
    storeModule(h, ACCESS, '0.2.0', {countinghouse: {role: 'part', remotes: [r]}});
    assert.deepStrictEqual(mc.slotMatches(where, record(), ACCESS, id), {ok: false, why: 'changed'}, JSON.stringify(tools));
  }
});

// (the medium on record-once) a version 1 file migrated by another key's change -- an add moving that key to another
// name (its keys file written first, alone), or a remove -- keeps each renamed key's record wherever the change stops:
// the renamed key is held to its record, or refused, never narrowed afresh to a wider declaration
test('record-once (step 3): a version 1 migration stopped at any point never leaves a renamed key unrecorded', async () => {
  const {fakeIo} = require('./fake-io');
  const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
  const setup = async () => {
    const {h, where, record} = homeOn020();
    storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(`${OTHER_ORIGIN}/mcp/`, 'OTHER_TOKEN')]}});
    writeHome(h, {p: {[ACCESS]: '0.2.0', [OTHER]: '1.0.0'}});
    const {dir, file} = store.paths(h);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_6', module: ACCESS}, OTHER_OLD: {value: 'test_v1_value_7', module: OTHER}}}), {mode: 0o600});
    const first = await mc.forStart(where, record(), opts);
    const access = first.narrowed.find((n) => n.module === ACCESS);
    assert.strictEqual(await mc.recordNarrowed(where, fakeIo({env: {COUNTINGHOUSE_HOME: h}}), access), true);
    // (then a version declaring more: the recorded key must meet tools-changed, never be given these)
    storeModule(h, ACCESS, '0.3.0', {countinghouse: {role: 'part', remotes: [remote(`${GH}/mcp/`, 'GITHUB_TOKEN', [...TOOLS, 'delete_repo'])]}});
    writeHome(h, {p: {[ACCESS]: '0.3.0', [OTHER]: '1.0.0'}});
    const migrate = (read) => { const names = new Map(); const out = mc.migrateV1(read, mc.declarations(where, record()), names); read.renamed = names; return out; };
    return {h, where, record, migrate};
  };
  const neverWider = async ({where, record}, what) => {
    const s = await mc.forStart(where, record(), opts);
    const given = s.file.modules[ACCESS];
    assert.ok(given === undefined || !given[GH].GITHUB_TOKEN.tools.includes('delete_repo'), `${what}: given ${JSON.stringify(given)}`);
    assert.ok(!s.narrowed.some((n) => n.module === ACCESS), `${what}: never narrowed afresh`);
    // (refused as a recorded key is: for the tools it asks for now, or for a record it can't use -- never another way)
    if (given === undefined) assert.ok(['tools-changed', 'endpoint-problem'].includes(s.states.get(ACCESS).state), `${what}: ${s.states.get(ACCESS).state}`);
  };
  const changes = {
    // (OTHER's key added under the name it declares now: the binding to another variable goes first, alone)
    add: (w, held) => store.bind(w.h, OTHER, 'OTHER_TOKEN', {origin: OTHER_ORIGIN, source: 'stored', value: 'test-other-value-2', endpoint: {url: `${OTHER_ORIGIN}/mcp/`, headers: {}, tools: TOOLS}}, {held, migrate: w.migrate}),
    remove: (w, held) => store.unbind(w.h, OTHER, {held, migrate: w.migrate}),
    // (the renamed key's own add: under the name it is declared by now -- the Fable high on step 3, 1)
    own: (w, held) => store.bind(w.h, ACCESS, 'GITHUB_TOKEN', {origin: GH, source: 'stored', value: 'test-v2-value-own', endpoint: {url: `${GH}/mcp/`, headers: {}, tools: TOOLS}}, {held, migrate: w.migrate})
  };
  for (const [name, change] of Object.entries(changes)) {
    for (let n = 1; n <= 12; n++) {
      const w = await setup();
      let calls = 0;
      const held = store.testOnlyHeld(() => { calls += 1; if (calls === n) throw new Error('stopped'); });
      let done = false;
      try { change(w, held); done = true; } catch (e) { if (e.message !== 'stopped' && !/stopped/.test(String(e.message))) throw e; }
      await neverWider(w, `${name}, stopped at check ${n}${done ? ' (done)' : ''}`);
      if (done) break;
    }
  }
});

// (the medium on record-once) a version 1 key's record that can't be used refuses it, as any key's does: before
// record-once a version 1 key ignored the record files
test('record-once (step 3): a version 1 key whose record files can\'t be used is refused and never narrowed', async () => {
  const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
  const {h, where, record} = homeOn020();
  const {dir, file} = store.paths(h);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_8', module: ACCESS}}}), {mode: 0o600});
  fs.writeFileSync(path.join(dir, 'endpoints.json'), '{', {mode: 0o600});
  const s = await mc.forStart(where, record(), opts);
  assert.strictEqual(s.file.modules[ACCESS], undefined, 'no key');
  assert.notStrictEqual(s.states.get(ACCESS).state, 'ok');
  assert.deepStrictEqual(s.narrowed, [], 'never narrowed afresh');
});

// (the Fable high on step 3, fail closed) the records lost -- endpoints.key there, endpoints.json and endpoints.seen
// both gone -- keep every key back until it is added again, said in business's words; never narrowed afresh
test('records lost (step 3): every key kept back, said, never narrowed afresh', async () => {
  const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
  const {h, where, record} = homeOn020();
  bind(h, ACCESS, 'GITHUB_TOKEN', {...stored(GH, 'test-v2-value-9'), endpoint: {url: `${GH}/mcp/`, headers: {}, tools: TOOLS}});
  const {dir} = store.paths(h);
  fs.rmSync(path.join(dir, 'endpoints.json'));
  fs.rmSync(path.join(dir, 'endpoints.seen'));
  const s = await mc.forStart(where, record(), opts);
  assert.strictEqual(s.file.modules[ACCESS], undefined);
  assert.deepStrictEqual(s.narrowed, []);
  const st = s.states.get(ACCESS);
  assert.strictEqual(st.state, 'kept-back');
  assert.match(st.reason, /^its key was kept back because the record of what the key may be used for is gone\. Add the key again: `[^`]*credentials add ch-access-github`$/);
  assert.match(st.which, /^is not loaded, its key kept back \(its record is gone\); add it again: `[^`]*credentials add ch-access-github`$/);
});

// (the Fable high on step 3, 2) the production wiring of a version 1 migration: `credentials add` of another module,
// whose key moves to the name it declares now, through the command itself -- read.renamed comes from migrateFor -- and
// stopped at each rename in turn: the renamed GitHub key is held to its record, or refused, never narrowed afresh
test('record-once (step 3): credentials add migrating a version 1 file keeps the other key\'s record, stopped at any write', async () => {
  const {fakeIo} = require('./fake-io');
  const {credentials} = require('../lib/credentials-command');
  const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
  const realRename = fs.renameSync;
  for (let n = 1; n <= 10; n++) {
    const {h, where, record} = homeOn020();
    storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(`${OTHER_ORIGIN}/mcp/`, 'OTHER_TOKEN')]}});
    writeHome(h, {p: {[ACCESS]: '0.2.0', [OTHER]: '1.0.0'}});
    const {dir, file} = store.paths(h);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.writeFileSync(file, JSON.stringify({v: 1, values: {[VAR]: {value: 'test_v1_value_10', module: ACCESS}, OTHER_OLD: {value: 'test_v1_value_11', module: OTHER}}}), {mode: 0o600});
    const first = await mc.forStart(where, record(), opts);
    assert.strictEqual(await mc.recordNarrowed(where, fakeIo({env: {COUNTINGHOUSE_HOME: h}}), first.narrowed.find((x) => x.module === ACCESS)), true);
    const f = fakeIo({env: {COUNTINGHOUSE_HOME: h}, homedir: '/nowhere', answers: []});
    Object.assign(f, {terminal: true, pid: 4242, hostname: 'box-1', credentialsLockWaitMs: 50});
    f.exec = async () => ({status: 1, stdout: '', stderr: 'not logged in'});
    f.readHidden = async () => 'test-other-value-12';
    let renames = 0;
    fs.renameSync = (a, b) => { renames += 1; if (renames === n) { const e = new Error('stopped'); e.code = 'EIO'; throw e; } return realRename(a, b); };
    let code;
    try { code = await credentials({action: 'add', name: 'ch-step-other', restart: false}, f); } finally { fs.renameSync = realRename; }
    // (then a version of ch-access-github declaring more)
    storeModule(h, ACCESS, '0.3.0', {countinghouse: {role: 'part', remotes: [remote(`${GH}/mcp/`, 'GITHUB_TOKEN', [...TOOLS, 'delete_repo'])]}});
    writeHome(h, {p: {[ACCESS]: '0.3.0', [OTHER]: '1.0.0'}});
    const s = await mc.forStart(where, record(), opts);
    const given = s.file.modules[ACCESS];
    assert.strictEqual(given, undefined, `stopped at rename ${n} (exit ${code}): never given ${JSON.stringify(given)}`);
    assert.ok(['tools-changed', 'endpoint-problem'].includes(s.states.get(ACCESS).state), `rename ${n}: ${s.states.get(ACCESS).state}`);
    if (code === 0) {
      // (the add done: the GitHub key's record under its name now, the very one recorded)
      assert.deepStrictEqual(store.readStore(h).modules.get(ACCESS).get('GITHUB_TOKEN').endpoint, {url: `${GH}/mcp/`, headers: {}, tools: TOOLS});
      break;
    }
  }
});
