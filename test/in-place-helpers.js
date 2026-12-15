'use strict';
// What the start-in-place tests share: a running start over an installed
// home with a stub runtime (running), and the check, after each test, that
// every notice told fits the runtime's cut.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack} = require('../lib/packs-command');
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
// The final pass on #134 (M1, L2): every notice a start tells, in every test
// that uses it, fits the runtime's 200-character notice cut at a user's home (the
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
  env = {}, bound = 'stored', clientAncestry = Promise.resolve({lines: null, policyPresent: false}), selfVersion = '0.2.0', release: running_release = null, heldRetryMs = null, keptRetryMs = null, keptSchedule = null, recordSchedule = null, codes = undefined} = {}) {
  // (deep: a home whose launcher path is as long as a user's, or longer:
  // the notices' 200 characters are measured with it -- #147's M3; 'long':
  // one far longer, where a line is cut before its command; 'far': one whose
  // command alone passes the cut)
  const home = reuse != null ? reuse : deep ? (() => { const d = path.join(tmp('ch-home-'), deep === 'long' ? 'alexandra'.repeat(7) : deep === 'far' ? 'alexandra'.repeat(22) : 'alexandra'); fs.mkdirSync(d, {mode: 0o700}); return path.join(d, '.countinghouse'); })() : tmp('ch-home-');
  const r = reuse != null ? null : release();
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  if (reuse == null) {
    const io = cmd();
    assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  }
  // (told, as a 1.1 `install --pack` leaves a home: bin/ch-local.js's offerAuto, which install() itself doesn't run)
  require('../lib/auto-default').markTold(home);
  if (reuse == null && bound != null) bindAccess(home, bound);
  if (beforeStart != null) beforeStart(home);
  const f = fakeIo({env: {COUNTINGHOUSE_HOME: home, ...env}, homedir: '/nowhere'});
  Object.assign(f, {pid: 4242, hostname: 'box-1', cwd: home, alive: () => true, trapSignals: () => () => {}, exit: () => {}, controlTimeoutMs: timeoutMs, clientAncestry});
  // the running ch-local is the one the home holds (the npm stub's 0.2.0); a
  // test makes this process stale by giving it another (lib/packs.js
  // recordRelease)
  f.selfVersion = selfVersion;
  if (heldRetryMs != null) f.heldRetryMs = heldRetryMs;
  if (keptRetryMs != null) f.keptRetryMs = keptRetryMs;
  if (keptSchedule != null) f.keptSchedule = keptSchedule;
  if (recordSchedule != null) f.recordSchedule = recordSchedule;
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

// countinghouse part 3 while start runs (P4)
const ceilingReader = (home, ceiling) => {
  const dir = path.join(home, 'app', 'node_modules', 'countinghouse', 'lib');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'settings-ceiling.js'), `module.exports = {readCeiling: () => (${JSON.stringify(ceiling)})};\n`);
};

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
// (as a client is told it: a runner's long temp path is fitted to the cut)
// (the module it is about, as its teller names it)
const toldAs = (line) => require('../lib/command-line').fitHeld(line, (line.match(/^(?:not loading (?:your own module )?|module )([^:\s]+)/) || [null, null])[1]);
const loadsPack = (s) => (s.args() || []).some((a, i, all) => all[i - 1] === '--loadModule' && /ch-pack-ci-failure-triage/.test(String(a)));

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

// the home upgraded under this process: the process is made older than
// the home's ch-local (0.2.0), and the record is the new release's
const otherRelease = (opts) => { const r = release(opts); r.allow = {...r.allow, release: {version: '9.9.9', security: null}}; return r; };
const stale = (s) => { s.f.selfVersion = '0.1.9'; };
const {restartEither: either} = require('../lib/command-line');
const eitherIn = (h) => either(require('../lib/home').layout({COUNTINGHOUSE_HOME: h}));
// (a running runtime takes it at a restart: the client's, or the shared one's: A5)
const UPGRADED = () => 'ch-local in this home is now 0.2.0 (upgraded); restart your client to use it';

// (the codes a #627 runtime's ready names: the shared wire vectors' controlAnswers, copied in test/vectors)
const NEW_CODES = require('./vectors/control-answers.json').controlAnswers.codes;

// the pack's calls of the GitHub part made optional, so it loads without that part's credential too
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

// a home with two packs, the GitHub part's credential stored
const twoWithout = async () => {
  const OTHER = '@countinghouse/ch-pack-other';
  const home = tmp('ch-home-');
  const calls = ['ch-step-redact/redactService.redact', 'ch-step-other/otherService.go', 'ch-access-github/githubService.listRuns'];
  const r = release({extra: {[OTHER]: {countinghouse: {role: 'scenario', calls, optionalCalls: [calls[2]], optionalWithout: {'ch-access-github': 'no run is read'}}}}});
  const cmd = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  const io = cmd();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.strictEqual(await addPack({pack: 'other', from: r.from}, cmd(), r.allow), 0);
  bindAccess(home);
  optionalPart(home);
  return home;
};

module.exports = {twoWithout, said, cmd, named, editRecord, ACCESS, GH_ORIGIN, STORED, bindAccess, TRIAGE_LOADED, until,
  NOTICE_MAX, running, ceilingReader, notices, sentAs, withOtherOff, CI, sharedWithCiOff, setProblem,
  MODULE_V, moduleMessageProblem, holdsToTheVectors, toldAs, loadsPack, SCENARIO, settled, otherRelease,
  stale, either, eitherIn, UPGRADED, NEW_CODES, optionalPart};
