'use strict';
require('./tmp-dirs');
// Pack 2's first setup as a user makes it, with the real runtime: the pack
// installed, its two keys stored with `credentials add`, its two settings set,
// the first call answered with the issue it made; then a wrong key for each
// service, the answer it gives, the key replaced, and what the user has to do
// until the pack works again. Once on a runtime of the session's own
// (`start --stdio`), once on the shared runtime through the shim.
//
// Every package is built from its repository's main (as scripts/acceptance.js
// builds pack 1) and installed with development pins; the commits are printed.
// Sentry and Linear are local stand-ins (scripts/acceptance-pack2.js): each key
// is stored for the origin its part declares, and only the start's origin map
// (CH_LOCAL_REMOTE_MAP, which lets no key but a made-up chacc_ one through)
// sends that origin's calls to 127.0.0.1.
//
// A wrong key is turned away as each service does it: Linear's stand-in with a
// 401 when connecting, Sentry's with its own text in a tool's answer.
//
// Not shown here: TLS and the services themselves; npm and a release's own
// pins; a key typed at the hidden prompt (it is piped); the question
// `settings set` asks, in a real terminal (it is answered through the installed
// code's own io); a runtime the shim starts from <home>/bin/ch-local.js itself
// (a wrapper, below; test/upgrade-chain.test.js has that, with the smoke pack).
//
// The shim passes no origin map on, and the shared runtime is given none. So
// the home's shim.json names a wrapper here in place of <home>/bin/ch-local.js:
// the installed code, with the map in its environment and the runtime's
// acceptance switch added when it starts one; it starts none without the map.
// Whatever the shim starts, a daemon or a session's own runtime, goes through
// it. And before any call of the pack's, the runtime's own words are read: both
// origins sent to this run's stand-ins, or the test stops there for good.
//
// It reaches GitHub and the npm registry, and builds the shim with cargo:
// CH_PACK2_SETUP=1 runs it, and without it the test is skipped and says so.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const acc = require('../scripts/acceptance');
const dogfood = require('../scripts/dogfood');
const shared = require('../scripts/shared-acceptance');
const chain = require('./upgrade-chain-helpers');
const {SOURCES, SERVERS, PACK2: PACK} = require('../scripts/acceptance-pinned');
const {sentryWorld, linearWorld, ORG, PROJECT} = require('../scripts/acceptance-pack2');

const {sentry, linear} = SERVERS;
const USED = {sentry, linear};
// (Sentry's MCP server's own answer to a token it does not take)
const REJECTED = {isError: true, content: [{type: 'text', text: ['**Access Token Rejected**',
  'Sentry rejected the access token this client sent (HTTP 401): it is expired, revoked, or invalid. This server cannot refresh a token the client supplies, so retrying will fail the same way.',
  'Replace the token in the client\'s configuration (for example the `Sentry-Bearer` header) with a valid one, then reconnect.'].join('\n\n')}]};
const node = process.execPath;
// the bound on a runtime's start or restart: generous, for a busy Windows runner
const HEALS_MS = 300000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = () => `chacc_${crypto.randomBytes(24).toString('hex')}`;
const t0 = Date.now();
const say = (s) => process.stdout.write(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}\n`);

// The pack installed in a home of its own, with the stand-ins up. -> the
// things each part below uses, and end()
async function setUp() {
  // (upgrade-chain's folder name: its stop finds what still runs by it)
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upgrade-chain-'));
  const home = path.join(work, 'home');
  const plan = dogfood.planSources({clones: {}, refs: {}, src: null}, SOURCES);
  assert.strictEqual(plan.problem, undefined);
  const built = await dogfood.buildRelease(plan.sources, work, say);
  assert.strictEqual(built.problem, undefined, built.problem);
  const env = (extra = {}) => {
    const e = acc.launcherEnv(home, extra);
    for (const name of require('../lib/packs').packVariables(require('../lib/allowlist').ALLOWLIST, PACK)) delete e[name];
    return e;
  };
  const ran = (args, what, opts = {}) => {
    const r = spawnSync(node, args, {env: env(), encoding: 'utf8', timeout: 300000, ...opts});
    const out = String(r.stdout) + String(r.stderr);
    assert.strictEqual(r.status, 0, `${what}: exit ${r.status} ${r.error || ''}\n${out.slice(-4000)}`);
    return out;
  };
  const installed = ran([path.join(__dirname, '..', 'bin', 'ch-local.js'), 'install', '--pack', PACK, '--from', built.release, '--unreleased-pins', built.pinsFile], 'install');
  say(`installed:\n${installed}`);
  const launcher = path.join(home, 'bin', 'ch-local.js');
  const installedBin = path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local', 'bin', 'ch-local.js');
  const manifestOf = (m) => {
    const where = require('../lib/home').layout(env(), os.homedir);
    const name = `@countinghouse/${m}`;
    const {version} = JSON.parse(fs.readFileSync(where.modulesRecord, 'utf8')).modules[name];
    return JSON.parse(fs.readFileSync(path.join(require('../lib/store-paths').versionDir(where, name, version), 'package.json'), 'utf8')).countinghouse;
  };
  const LA = require(path.join(work, 'src', 'ch-pack-sentry-to-linear', 'testing', 'linear-answers.js'));
  const linear = linearWorld(LA);
  let sentry = null;
  const right = {sentry: key(), linear: key()};
  const wrong = {sentry: key(), linear: key()};
  const standIns = {};
  const answers = {sentry: (t, a) => (standIns.sentry.state.by.at(-1) === 'wrong' ? REJECTED : sentry.answer(t, a)), linear: linear.answer};
  for (const [s, {module}] of Object.entries(USED)) {
    const remote = manifestOf(module).remotes[0];
    standIns[s] = await acc.startStandIn({tokens: s === 'sentry' ? {pack: right[s], wrong: wrong[s]} : {pack: right[s]}, answer: answers[s], scheme: remote.credential.scheme,
      tools: remote.tools.map((name) => ({name, inputSchema: {type: 'object'}}))});
  }
  const map = {CH_LOCAL_REMOTE_MAP: Object.entries(USED).map(([s, {origin}]) => `${origin}=http://127.0.0.1:${standIns[s].port}`).join(','), COUNTINGHOUSE_ACCEPTANCE: '1'};
  return {
    work, home, env, map, launcher, installedBin, linear, standIns, right, wrong, team: linear.team, sessions: [], stopped: null,
    // what Sentry lists from now on: one unresolved issue, ACME-API-<n>
    sentryHas: (n) => { sentry = sentryWorld({issues: [{n, title: `Upstream call ${n} failed`, culprit: `server.handle${n}`}]}); },
    addKey: (s, value) => {
      const out = ran([launcher, 'credentials', 'add', SERVERS[s].module, '--to', SERVERS[s].origin], `credentials add ${SERVERS[s].module}`, {input: `${value}\n`});
      assert.ok(!out.includes(value), 'the key is never shown back');
      return out;
    },
    // `settings set` at a terminal, its question answered y
    set: (name, value) => ran(['-e', `const b = require(${JSON.stringify(installedBin)}); const io = b.realIo();
      Object.defineProperty(io, 'interactive', {get: () => true}); io.ask = async (q) => { process.stdout.write(q + '\\n'); return 'y'; };
      b.main(['settings', 'set', ${JSON.stringify(name)}, ${JSON.stringify(value)}], io).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 1; });`], `settings set ${name}`),
    end: async () => {
      for (const s of Object.values(standIns)) await s.close();
      const left = acc.removeTree(work, home);
      if (left != null) process.stderr.write(`${left}\n`);
    }
  };
}

// The pack's call as a client makes it -> {text, made, error, ms}
async function call(mcp) {
  const at = Date.now();
  const r = await mcp.request('tools/call', {name: 'sentry_to_linear', arguments: {projects: [PROJECT]}});
  const res = r.result || {};
  const body = res.structuredContent || null;
  return {error: r.error != null || res.isError === true, ms: Date.now() - at, body,
    text: r.error != null ? JSON.stringify(r.error) : (res.content || []).map((c) => c.text).join('\n'),
    made: body != null && Array.isArray(body.written) ? body.written.map((w) => [w.shortId, w.kind]) : []};
}
// -> the tools' names, or null when the list was not given (a runtime starting)
const listed = async (mcp) => { const r = await mcp.request('tools/list', {}); return r.result != null && Array.isArray(r.result.tools) ? r.result.tools.map((t) => t.name) : null; };
async function untilListed(mcp, ms = HEALS_MS) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    if (((await listed(mcp)) || []).includes('sentry_to_linear')) return true;
    await sleep(250);
  }
  return false;
}
async function opened(mcp, name) {
  const init = await mcp.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name, version: '1'}});
  assert.ok(init.result != null, JSON.stringify(init));
  mcp.notify('notifications/initialized', {});
  return mcp;
}

// Both origins sent to this run's stand-ins, by the runtime's own words in
// `text`: what it said since its last start
const mappedIn = (w, text) => Object.entries(USED).every(([s, {origin}]) =>
  text.slice(Math.max(0, text.lastIndexOf('ch-local: loading '))).includes(`remote origin mapped: ${origin} -> http://127.0.0.1:${w.standIns[s].port} (acceptance only)`));
// before the first call of a session: those words, or this test makes no call again
async function guarded(w, s, ms = 30000) {
  for (const until = Date.now() + ms; !s.mapped() && Date.now() < until;) await sleep(100);
  if (!s.mapped()) {
    w.stopped = 'a runtime did not say that both origins go to the stand-ins: no call is made';
    await s.end();
    throw new Error(`${w.stopped}\n${s.said().slice(-3000)}`);
  }
  return s;
}
const notStopped = (w) => assert.strictEqual(w.stopped, null);

// a client's session on a runtime of its own
async function ownSession(w) {
  notStopped(w);
  const repo = fs.mkdtempSync(path.join(w.work, 'repo-'));
  const child = spawn(node, [w.launcher, 'start', '--stdio'], {cwd: repo, env: w.env(w.map), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'});
  let err = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { err += d; });
  let mcp;
  try { mcp = await opened(acc.session(child), 'pack2-first-setup'); } catch (e) {
    await acc.stopTree(child);
    throw new Error(`the session did not open: ${e.message}\n${err.slice(-3000)}`);
  }
  return guarded(w, {mcp, stderr: () => err, said: () => err, mapped: () => mappedIn(w, err), end: () => acc.stopTree(child)});
}

// The wrapper shim.json names (above), and the shim in the home
function shareThrough(w, shimFile) {
  const wrapper = path.join(w.work, 'mapped-ch-local.js');
  fs.writeFileSync(wrapper, `'use strict';
Object.assign(process.env, ${JSON.stringify({CH_LOCAL_DEV: '1', ...w.map})});
const b = require(${JSON.stringify(w.installedBin)});
const io = b.realIo();
const spawn = io.spawn;
io.spawn = (cmd, args, opts) => {
  if (!args.includes('--remoteOriginMap')) throw new Error('no runtime is started without the origin map');
  return spawn(cmd, args, {...opts, env: {...opts.env, COUNTINGHOUSE_ACCEPTANCE: '1'}});
};
b.main(process.argv.slice(2), io).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 1; });
`);
  require('../lib/shim-config').writeShimJson(w.home, {node, env: w.env(), platform: process.platform});
  const file = path.join(w.home, 'shim.json');
  const body = {...JSON.parse(fs.readFileSync(file, 'utf8')), chLocal: wrapper};
  fs.writeFileSync(file, JSON.stringify(body));
  shared.installShim(w.home, shimFile);
}
const sharedLog = (w) => { try { return fs.readFileSync(path.join(w.home, 'run', 'daemon', 'runtime.log'), 'utf8'); } catch (e) { return ''; } };
// how many times the shared runtime has started, by its own words
const sharedStarts = (w) => sharedLog(w).split(`remote origin mapped: ${SERVERS.sentry.origin} `).length - 1;
const sharedAlive = (w) => {
  const pid = shared.daemonPid(w.home);
  if (pid == null) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
// a client's session on the shared runtime
async function sharedSession(w) {
  notStopped(w);
  const s = await chain.sharedSession(w.home, w.env());
  w.sessions.push(s);
  await opened(s.mcp, 'claude-code');
  const why = await s.notShared();
  if (why != null) {
    w.stopped = 'a session is not on the shared runtime: no call is made';
    throw new Error(`${w.stopped}: ${why}\n${s.stderr()}`);
  }
  // closed by its input's end: the shim leaves and the shared runtime stays.
  // (On Windows the helper's own end takes the client's whole process tree,
  // and the runtime its shim started with it.)
  const kill = s.end;
  s.end = async () => {
    const gone = () => s.client.exitCode != null || s.client.signalCode != null;
    try { s.client.stdin.end(); } catch (e) { /* gone */ }
    for (const until = Date.now() + 15000; !gone() && Date.now() < until;) await sleep(100);
    if (!gone()) await kill();
  };
  s.said = () => sharedLog(w);
  s.mapped = () => mappedIn(w, s.said());
  return guarded(w, s);
}

// What a session answers until `done` says so, each different answer said with
// its time; no call while its runtime has not said where the origins go
async function watch(what, se, ms, done) {
  const from = Date.now();
  let last = null;
  let c = null;
  do {
    if (c != null) await sleep(500);
    // (listed: null until a list was given -- never taken for a tool that is gone)
    const tools = se.mapped() ? await listed(se.mcp) : null;
    if (tools == null) { c = {error: true, listed: null, text: 'the runtime is starting'}; continue; }
    c = {...await call(se.mcp), listed: tools.includes('sentry_to_linear')};
    const now = `${c.listed ? 'listed' : 'not listed'}; ${c.error ? c.text.split('\n')[0] : `answered, made ${JSON.stringify(c.made)}`}`;
    if (now !== last) say(`${what}, after ${((Date.now() - from) / 1000).toFixed(1)} s: ${now}`);
    last = now;
    if (done(c)) return c;
  } while (Date.now() - from < ms);
  return c;
}
// the overview's next step for the pack, once it matches
async function untilNext(mcp, re) {
  let next = null;
  for (const until = Date.now() + HEALS_MS; Date.now() < until;) {
    const r = await mcp.request('tools/call', {name: 'countinghouse_overview', arguments: {}});
    const pack = r.result != null && r.result.structuredContent != null ? r.result.structuredContent.packs.find((x) => x.name === PACK) : null;
    next = pack != null ? String(pack.next) : JSON.stringify(r);
    if (re.test(next)) return next;
    await sleep(1000);
  }
  throw new Error(`the overview never said ${re}; last: ${next}`);
}
const saves = (w) => w.standIns.linear.state.calls.filter((x) => x.startsWith('save_')).length;
// one issue made for ACME-API-<n>, and the answer names it
function madeOne(w, c, n, before) {
  assert.strictEqual(c.error, false, c.text);
  assert.deepStrictEqual(c.made, [[`ACME-API-${n}`, 'create']]);
  assert.strictEqual(saves(w), before + 1, 'one write reached Linear\'s stand-in');
  const issue = w.linear.issues.at(-1);
  assert.ok(issue.description.includes(`ACME-API-${n}`), issue.description);
  assert.ok(c.text.includes(issue.id), `the answer names ${issue.id}: ${c.text.slice(0, 2000)}`);
}
async function firstCall(w, open, n) {
  w.sentryHas(n);
  const before = saves(w);
  const s = await open(w);
  try {
    assert.ok(await untilListed(s.mcp), s.stderr());
    madeOne(w, await call(s.mcp), n, before);
  } finally { await s.end(); }
}
// what the answer says of a key the service turned away (the pack's words are its own: only what a user needs of them;
// for Sentry it says only that the read was refused, and names no key)
const SAYS = {linear: /Nothing was written\..*Linear.*key/, sentry: /Sentry refused the read/};
async function wrongKey(w, open, s, n, {restart}) {
  w.sentryHas(n);
  const starts = sharedStarts(w);
  if (!restart) assert.ok(sharedAlive(w), 'the shared runtime is still there, with no client open');
  const stored = w.addKey(s, w.wrong[s]);
  // (the shared runtime restarts for it: never a call to the one before, which holds the right key)
  if (!restart) {
    for (const until = Date.now() + HEALS_MS; sharedStarts(w) === starts && Date.now() < until;) await sleep(200);
    assert.ok(sharedStarts(w) > starts, `the shared runtime did not restart for the key (its daemon is ${sharedAlive(w) ? 'there' : 'gone'}); credentials add said:\n${stored}\n${sharedLog(w).slice(-3000)}`);
  }
  let before = saves(w);
  let se = await open(w);
  try {
    assert.ok(await untilListed(se.mcp), se.stderr());
    const turnedAway = () => w.standIns[s].state.refused + w.standIns[s].state.by.filter((x) => x === 'wrong').length;
    const refused = turnedAway();
    const bad = await call(se.mcp);
    say(`a wrong ${s} key: ${bad.text.split('\n')[0]}`);
    assert.strictEqual(bad.error, true, bad.text);
    assert.match(bad.text, SAYS[s]);
    assert.ok(turnedAway() > refused, 'the stand-in turned the key away');
    assert.strictEqual(saves(w), before, 'nothing was written');
    const said = w.addKey(s, w.right[s]);
    say(`credentials add says: ${said.trim().split('\n')[0]}`);
    if (!restart) {
      const c = await watch('the right key, the client left open', se, HEALS_MS, (x) => !x.error);
      madeOne(w, c, n, before);
      return;
    }
    // the module is unloaded there and not loaded again: gone, and still gone
    // once the overview has its answer. That answer is the command the user has
    // just run, and never the restart that helps: held as it is in countinghouse
    // 9.0.0, so that a version which says the restart turns this red
    const gone = await watch('the right key, the client left open', se, HEALS_MS, (x) => x.listed === false);
    assert.strictEqual(gone.listed, false, gone.text);
    const next = await untilNext(se.mcp, new RegExp(`credentials add @countinghouse/${SERVERS[s].module}\\b`));
    say(`countinghouse_overview then: ${next}`);
    assert.doesNotMatch(next, /restart/);
    const later = await listed(se.mcp);
    assert.ok(later != null && !later.includes('sentry_to_linear'), JSON.stringify(later));
    before = saves(w);
    await se.end();
    se = await open(w);
    assert.ok(await untilListed(se.mcp), se.stderr());
    madeOne(w, await call(se.mcp), n, before);
  } finally { await se.end(); }
}

const RUN = process.env.CH_PACK2_SETUP === '1' || process.env.CI === 'true';
test('pack 2\'s first setup, as a user makes it', {skip: RUN ? false : 'it builds and installs the whole release from GitHub: CH_PACK2_SETUP=1 runs it', timeout: 40 * 60000}, async (t) => {
  const w = await setUp();
  try {
    for (const s of Object.keys(USED)) w.addKey(s, w.right[s]);
    w.set('ch-access-sentry.sentryOrg', ORG);
    w.set('ch-access-linear.linearTeam', w.team.key);
    await t.test('a runtime of its own: the first call makes one issue, and the answer names it', () => firstCall(w, ownSession, 1));
    await t.test('a runtime of its own: a wrong Linear key is said and nothing is written; the right one works once the client is restarted', () => wrongKey(w, ownSession, 'linear', 2, {restart: true}));
    await t.test('a runtime of its own: a wrong Sentry key is refused and nothing is written; the right one works once the client is restarted', () => wrongKey(w, ownSession, 'sentry', 3, {restart: true}));
    const shim = chain.shim();
    assert.strictEqual(shim.problem, undefined, shim.problem);
    say('the shim is built');
    shareThrough(w, shim.file);
    await t.test('the shared runtime: the first call makes one issue, and the answer names it', () => firstCall(w, sharedSession, 4));
    await t.test('the shared runtime: a wrong Linear key is said and nothing is written; the right one works with the client left open', () => wrongKey(w, sharedSession, 'linear', 5, {restart: false}));
    await t.test('the shared runtime: a wrong Sentry key is refused and nothing is written; the right one works with the client left open', () => wrongKey(w, sharedSession, 'sentry', 6, {restart: false}));
    await t.test('draft only: a key stored while no shared runtime runs is the next session\'s', async () => {
      w.sentryHas(7);
      for (const k of ['wrong', 'right']) {
        await chain.stopSessions(w.home, []);
        assert.ok(!sharedAlive(w), 'no shared runtime');
        say(`no shared runtime, credentials add (${k}) says: ${w.addKey('linear', w[k].linear).trim()}`);
        const before = saves(w);
        const s = await sharedSession(w);
        try {
          assert.ok(await untilListed(s.mcp), s.stderr());
          const c = await call(s.mcp);
          say(`the next session, ${k} key: ${c.error ? c.text.split('\n')[0] : `made ${JSON.stringify(c.made)}`}`);
          if (k === 'right') madeOne(w, c, 7, before);
          else { assert.strictEqual(c.error, true, c.text); assert.match(c.text, SAYS.linear); assert.strictEqual(saves(w), before); }
        } finally { await s.end(); }
      }
    });
    await t.test('draft only, a look: the client that started the shared runtime is ended with its whole tree', async () => {
      try {
        w.sentryHas(8);
        await chain.stopSessions(w.home, []);
        const first = await sharedSession(w);
        const other = await sharedSession(w);
        const pid = shared.daemonPid(w.home);
        say(`the look: the other client is served (${await untilListed(other.mcp) ? 'its tools are listed' : 'no tools'}), the runtime's daemon is ${pid}`);
        if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(first.client.pid)]);
        else process.kill(-first.client.pid, 'SIGKILL');
        const from = Date.now();
        const there = () => { try { process.kill(pid, 0); return 'there'; } catch (e) { return 'gone'; } };
        say(`the look: the first client's tree is ended, its daemon is ${there()}`);
        const c = await Promise.race([watch('the look: the other client', other, 180000, (x) => !x.error), sleep(240000).then(() => null)]);
        say(`the look: after ${((Date.now() - from) / 1000).toFixed(1)} s the other client ${c == null ? 'had no answer at all' : c.error ? `still failed: ${c.text}` : `was answered, made ${JSON.stringify(c.made)}`}`);
        const now = shared.daemonPid(w.home);
        say(`the look: the first daemon is ${there()}, daemon.json names ${now}; not on the shared runtime: ${await other.notShared()}`);
        say(`the look: the other client's own words:\n${other.stderr().slice(-3000)}`);
        await other.end();
      } catch (e) { say(`the look ended early: ${e.stack}`); }
    });
    await t.test('draft only: a session the shim hands over to a runtime of its own', async () => {
      const line = (out) => out.split('\n').filter((l) => /client/.test(l));
      const shown = line(w.addKey('linear', w.right.linear));
      await chain.stopSessions(w.home, []);
      const runDir = path.join(w.home, 'run', 'daemon');
      require('../lib/private-write').writePrivate(runDir, 'failed.json', JSON.stringify({v: 1, at: Date.now(), exit: 1, signal: null, reason: 'restarts-exhausted'}));
      const s = await chain.sharedSession(w.home, w.env());
      w.sessions.push(s);
      await opened(s.mcp, 'claude-code');
      let args = [];
      for (let i = 0; i < 10 && !args.some((x) => /\s--own-runtime\b/.test(x)); i++) {
        if (i > 0) await sleep(1000);
        args = (shared.treeOf(s.client.pid) || []).map((x) => x.args);
      }
      say(`the client's processes:\n${args.join('\n')}`);
      assert.ok(args.some((x) => /\s--own-runtime\b/.test(x)), 'a runtime of its own');
      const said = w.addKey('linear', w.right.linear);
      say(`credentials add says: ${said}`);
      assert.deepStrictEqual(line(said), shown);
    });
    for (const [s, x] of Object.entries(w.standIns)) assert.deepStrictEqual(x.state.unexpected, [], `${s}'s stand-in answered every call`);
  } finally {
    if (w.sessions.length > 0) await chain.stopSessions(w.home, w.sessions);
    await w.end();
  }
});
