'use strict';
require('./tmp-dirs');
// The upgrade chain, end to end (1.1: automatic upgrades completed, docs/development/auto-upgrade.md):
// a home installed from a registry, as npx installs it, upgraded to a newer release published there with its provenance,
// by the home's OWN installed ch-local, then started with the real runtime and asked for its tools.
//
// Real: the release's own tools (releaseFor: npm pack, runtimeLockfile, describePinned), @sigstore/verify, install's npm ci,
// the countinghouse runtime (CH_SMOKE_RUNTIME_TGZ), `ch-local start`. Faked: the registry (test/fake-registry.js), the
// trusted root (test/sigstore-fixture.js, a test-only argument), the terminal's answers.
// npm runs offline against a primed cache (CH_CHAIN_NPM_CACHE): third-party dependencies never come from the network
// during the test, so a registry blip can't turn it red. CH_CHAIN_PRIME=1 runs it online to fill that cache.
// Without the runtime tarball or the cache it is skipped, and says why.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./upgrade-helpers');
const c = require('./upgrade-chain-helpers');
const {warmPowershell} = require('../scripts/warm-powershell');

const RUNTIME = process.env.CH_SMOKE_RUNTIME_TGZ;
const CACHE = process.env.CH_CHAIN_NPM_CACHE;
const skip = RUNTIME == null ? 'CH_SMOKE_RUNTIME_TGZ is not set (a countinghouse tarball, as for the smoke test)'
  : CACHE == null ? 'CH_CHAIN_NPM_CACHE is not set (an npm cache primed by a CH_CHAIN_PRIME=1 run)' : false;
// on Windows, PowerShell warmed before the first row (CI runs this file with node --test, not the runner)
test.before(() => warmPowershell());
const H = 3600e3;
const TOOLS = ['countinghouse_load_module', 'countinghouse_overview', 'countinghouse_settings', 'countinghouse_usage_report', 'countinghouse_validate_module', 'countinghouse_validate_plan', 'smoke_echo'];

// release N published and a home installed from it; -> {home, env, n}
async function installedHome({work, reg, root, fromNpm}, {tree = null, version = '1.1.0', runtime = RUNTIME, released = null} = {}) {
  const at = new Date(Date.now() - 100 * H);
  const home = path.join(work, 'home');
  const env = {...process.env, COUNTINGHOUSE_HOME: home};
  delete env.CH_LOCAL_DEV;
  const code = tree != null ? tree(path.join(work, 'n'), version) : h.workingTree(path.join(work, 'n'), version);
  // (released(code, at): what that release shipped with, in place of this run's: {runtime, edit})
  const own = released != null ? released(code, at) : {runtime, edit: null};
  const n = await c.publishRelease({reg, root, code, work: path.join(work, 'pub-n'), runtimeTgz: own.runtime, io: c.chainIo(env), at, edit: own.edit});
  await c.installFromRegistry({selfTgz: n.selfTgz, work, io: c.chainIo(env), fromNpm});
  assert.strictEqual(h.launcherVersion(home), version);
  return {home, env, n, at};
}
const publishNext = (w, env, at, {version = '1.1.1', change = null, runtime = RUNTIME, ...more} = {}) => {
  const tree = h.workingTree(path.join(w.work, `n1-${version}`), version);
  if (change != null) change(tree);
  return c.publishRelease(Object.assign({reg: w.reg, root: w.root, code: tree, work: path.join(w.work, `pub-${version}`), runtimeTgz: runtime, io: c.chainIo(env), at}, more));
};

// (this branch only repeats the two rows at the end: the others are not run here)
const others = () => {};
others('manual: a home installed from the registry, `ch-local upgrade` with a yes installs the newer release, and it starts', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w);
    const first = await h.startAndCall(home, w.work, env);
    assert.deepStrictEqual(first.tools, TOOLS, 'release N starts with its tools');
    await publishNext(w, env, at);
    const io = c.chainIo(env, ['yes']);
    assert.strictEqual(await c.upgradeFromHome(home, io, w.fromNpm), 0, `stdout:\n${io.out}\nstderr:\n${io.err}`);
    assert.match(io.asked.join('\n'), /Upgrade to 1\.1\.1\? \(yes\/no\)/);
    assert.strictEqual(h.launcherVersion(home), '1.1.1', 'the newer release is the launcher');
    assert.ok(fs.existsSync(path.join(home, 'previous', 'app')), 'release N kept for rollback');
    const after = await h.startAndCall(home, w.work, env);
    assert.deepStrictEqual(after.tools, TOOLS, 'release N+1 starts with its tools');
  });
});

others('manual, no terminal or a no: nothing installed, the home as it was', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w);
    await publishNext(w, env, at);
    const before = h.dataFiles(home);
    const none = c.chainIo(env);
    assert.strictEqual(await c.upgradeFromHome(home, none, w.fromNpm), 2, none.err);
    // (the confirmation rule since #252: a newer release with no terminal needs `upgrade --yes` or a terminal)
    assert.match(none.err, /installing 1\.1\.1 needs your yes: run .*upgrade --yes, or .*upgrade in a terminal; nothing changed/);
    const no = c.chainIo(env, ['no']);
    assert.strictEqual(await c.upgradeFromHome(home, no, w.fromNpm), 0, no.err);
    assert.match(no.out, /nothing changed/);
    assert.strictEqual(h.launcherVersion(home), '1.1.0');
    const after = h.dataFiles(home);
    for (const k of ['history.jsonl', 'upgrade-check.json', 'upgrade-available.json']) { delete after[k]; delete before[k]; }
    assert.deepStrictEqual(after, before, 'every other data file as it was');
  });
});

others('manual, a held addition: a release whose module adds a credential is shown as what it adds, and installs on a yes', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w);
    await publishNext(w, env, at, {change: (tree) => c.addCredential(tree)});
    const io = c.chainIo(env, ['yes']);
    assert.strictEqual(await c.upgradeFromHome(home, io, w.fromNpm), 0, `stdout:\n${io.out}\nstderr:\n${io.err}`);
    assert.match(io.out, /it adds:\n.*SMOKE_EXTRA_TOKEN/);
    assert.strictEqual(h.launcherVersion(home), '1.1.1');
    // (its pack isn't loaded until the new credential is there: start says so, and serves ch-local's own tools)
    await assert.rejects(h.startAndCall(home, w.work, env), (err) => {
      assert.match(err.message, /unknown tool: smoke_echo/);
      // (stderr whole: a long start's log can push the line out of the message's tail)
      assert.match(err.stderr, /not loading ch-pack-smoke: it calls ch-step-smoke, which needs a credential: run .*credentials add ch-step-smoke/);
      return true;
    });
    // (the user adds it as the line says, from a pipe, with the home's own command; then it loads)
    h.run(process.execPath, [path.join(home, 'bin', 'ch-local.js'), 'credentials', 'add', 'ch-step-smoke', '--to', 'https://api.extra.invalid'], {env, input: 'fake-extra-credential-0001\n', timeout: 120000});
    const s = await h.startAndCall(home, w.work, env);
    assert.deepStrictEqual(s.tools, TOOLS, 'with its credential added, it starts with every tool');
  });
});

// refusals that must leave the home untouched, each by its own code (lib/provenance.js, lib/npm-fetch.js)
const otherId = {repository: 'mchen6/ch-local', repositoryId: 999999999, ownerId: 1168741, workflow: '.github/workflows/publish.yml'};
for (const {what, publish, then, code} of [
  // (ch-local's provenance names another digest than its tarball's)
  {what: 'a bundle for other bytes', publish: {lie: c.SELF}, code: 'PROVENANCE_IDENTITY'},
  // (ch-local signed by a workflow of another repository ID than the installed release's self)
  {what: 'another repository ID', publish: {signedAs: otherId}, code: 'PROVENANCE_IDENTITY'},
  // (the registry serves other bytes for a module than its pin's integrity)
  {what: 'a tarball not its pin\'s', publish: {change: (tree) => c.addCredential(tree)}, then: (w) => w.reg.tamper('@countinghouse/ch-step-smoke', '0.0.2', {body: Buffer.from('not the pinned bytes')}), code: 'INTEGRITY_MISMATCH'}]) {
  others(`manual refusal leaves the home untouched: ${what} (${code})`, {timeout: 2400000, skip}, async () => {
    await c.world(async (w) => {
      const {home, env, at} = await installedHome(w);
      await publishNext(w, env, at, publish);
      if (then != null) then(w);
      const before = h.dataFiles(home);
      const io = c.chainIo(env, ['yes']);
      assert.notStrictEqual(await c.upgradeFromHome(home, io, w.fromNpm), 0, `${io.out}\n${io.err}`);
      assert.ok(io.err.includes(`(${code})`), `refused by ${code}, not another failure:\n${io.err}`);
      assert.strictEqual(h.launcherVersion(home), '1.1.0', 'still release N');
      const now = h.dataFiles(home);
      for (const k of ['history.jsonl', 'upgrade-check.json', 'upgrade-available.json']) { delete now[k]; delete before[k]; }
      assert.deepStrictEqual(now, before, 'every other data file as it was');
    });
  });
}

// release 1.0.0's own commit: its code builds the home and runs the upgrade (CONTRIBUTING.md's release commit)
const V1 = '595e99dad41bbc9b8e62523fed34db4b48cc92ff';
others('the 1.0 path: a home built and upgraded by ch-local 1.0.0\'s own code, to this tree, starts', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w, {tree: (dir, version) => h.treeAt(V1, dir, version), version: '1.0.0'});
    await publishNext(w, env, at, {version: '1.0.1'});
    const io = c.chainIo(env, ['yes']);
    assert.strictEqual(await c.upgradeFromHome(home, io, w.fromNpm), 0, `stdout:\n${io.out}\nstderr:\n${io.err}`);
    assert.strictEqual(h.launcherVersion(home), '1.0.1');
    const s = await h.startAndCall(home, w.work, env);
    assert.deepStrictEqual(s.tools, TOOLS, 'this tree starts on the home 1.0.0 made');
  });
});

// The 1.0 path, automatic: on a 1.0 home that turned them on, what installs this tree is 1.0.1's own auto-apply
// (lib/auto-apply.js at that release's commit, called in this process as start's `upgrade --apply-auto` child calls it;
// the child takes no test argument by design, so the registry and the root reach it only here): its 72-hour wait, its
// checks, its install. (Both releases are published 100 h back, so the wait runs from first seen: the publish-time
// branch of 1.0.1's wait is not exercised.)
others('the 1.0 path, automatic: a 1.0.1 home that turned them on is upgraded by its own auto-apply, 71 h waits, 73 h installs this tree, and it starts', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w, {tree: (dir, version) => h.treeAt(h.RELEASE_1_0_1, dir, version), version: '1.0.1'});
    // on, as a 1.0 user turned it on: the home's own `upgrade --auto on`, a yes at a terminal
    const on = c.chainIo(env, ['y']);
    assert.strictEqual(await c.upgradeFromHome(home, on, w.fromNpm, {auto: 'on'}), 0, `${on.out}\n${on.err}`);
    assert.strictEqual(settingsOf(home).autoUpgrade, true, 'turned on by 1.0.1\'s own code');
    await publishNext(w, env, at, {version: '1.1.0'});
    const T0 = Date.now();
    const apply = (dt) => c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, T0 + dt);
    const seen = await apply(0);
    assert.strictEqual(seen.outcome, 'waiting', JSON.stringify(seen));
    assert.match(seen.line, /ch-local 1\.1\.0 is available; it installs automatically after /);
    assert.strictEqual((await apply(71 * H)).outcome, 'waiting', '71 h after it was first seen: too soon');
    const done = await apply(73 * H);
    assert.strictEqual(done.outcome, 'installed', JSON.stringify(done));
    assert.match(done.line, /^upgraded ch-local 1\.0\.1 -> 1\.1\.0; .*rollback undoes it/);
    assert.strictEqual(h.launcherVersion(home), '1.1.0');
    assert.ok(fs.existsSync(path.join(home, 'previous', 'app')), 'release 1.0.1 kept for rollback');
    const s = await h.startAndCall(home, w.work, env);
    assert.deepStrictEqual(s.tools, TOOLS, 'this tree starts on the home 1.0.1 made and upgraded');
  });
});

// until get() is true, within ms, polled: something observable, never a fixed sleep
async function until(get, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (get()) return; await new Promise((r) => setTimeout(r, 200)); }
  assert.fail(`${what}: not within ${ms} ms`);
}
const toolNames = async (mcp) => (await mcp.request('tools/list', {}, 120000)).result.tools.map((x) => x.name).sort();

others('automatic, through the running daemon: 71 h waits, 73 h installs, the daemon takes it and the session carries on; rollback declines it', {timeout: 2400000, skip}, async () => {
  const built = c.shim();
  assert.ok(built.file != null, `the shim could not be built from this checkout: ${built.problem}`);
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w);
    // on, as a person turns it on: the home's own `upgrade --auto on`, a yes at a terminal
    const on = c.chainIo(env, ['y']);
    assert.strictEqual(await c.upgradeFromHome(home, on, w.fromNpm, {auto: 'on'}), 0, `${on.out}\n${on.err}`);
    // a session through the shim, attached to the daemon it starts, which runs the shared runtime
    const s = await c.sharedSession(home, env, {shimFile: built.file});
    let T0;
    try {
      const init = await s.mcp.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name: 'claude-code', version: '2.1.323'}}, 120000);
      assert.ok(init.result != null, `the shim answers initialize: ${JSON.stringify(init).slice(0, 1000)}\n${s.stderr()}`);
      s.mcp.notify('notifications/initialized', {});
      const first = s.daemonPid();
      assert.ok(first != null, 'a daemon runs the session');
      const before = await toolNames(s.mcp);
      assert.ok(before.includes('smoke_echo'), JSON.stringify(before));
      // release N+1 published; the automatic upgrade's own checks, at the clock it is given
      await publishNext(w, env, at);
      T0 = Date.now();
      const apply = (dt) => c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, T0 + dt);
      const seen = await apply(0);
      assert.strictEqual(seen.outcome, 'waiting', JSON.stringify(seen));
      assert.match(seen.line, /ch-local 1\.1\.1 is available; it installs automatically after /);
      assert.strictEqual((await apply(71 * H)).outcome, 'waiting', '71 h after it was first seen: too soon');
      const done = await apply(73 * H);
      assert.strictEqual(done.outcome, 'installed', JSON.stringify(done));
      assert.strictEqual(h.launcherVersion(home), '1.1.1');
      // the daemon takes it: ch-local changed, so it drains and hands the session table to a new daemon
      await until(() => { const p = s.daemonPid(); return p != null && p !== first; }, 180000, 'a new daemon on release N+1');
      // the session carries on through the shim: its tools answer, and a call does
      assert.deepStrictEqual(await toolNames(s.mcp), before, 'the same session lists its tools after the hand-over');
      const called = await s.mcp.request('tools/call', {name: 'smoke_echo', arguments: {text: 'hello'}}, 120000);
      assert.ok(called.result != null && called.result.isError !== true, `a call after the hand-over: ${JSON.stringify(called).slice(0, 1000)}\n${s.stderr()}`);
    } finally {
      await s.stop();
    }
    // the rollback, as a user runs it: release N again, and N+1 declined, never installed again automatically
    // (rollback has no --yes since #252: one not past a security fix asks nothing)
    h.run(process.execPath, [path.join(home, 'bin', 'ch-local.js'), 'rollback'], {env, timeout: 300000});
    assert.strictEqual(h.launcherVersion(home), '1.1.0', 'rolled back to release N');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, 'upgrade-check.json'), 'utf8')).declined, ['1.1.1']);
    const again = await c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, T0 + 80 * H);
    assert.strictEqual(again.outcome, 'declined', JSON.stringify(again));
    assert.strictEqual(h.launcherVersion(home), '1.1.0', 'not installed again');
  });
});

// start's own check and the child it runs, in turn, as they run on a user's machine: the child is a process of the home's
// own ch-local, by the command the check gives, and both write the record of when a version was first seen. (The rows above
// call the child's work alone.) They install nothing the rows above don't, so a priming run has nothing to fetch for them.
const checked = {timeout: 2400000, skip: skip !== false ? skip : process.env.CH_CHAIN_PRIME === '1' && 'nothing of its own to prime'};
const firstSeen = (home) => JSON.parse(fs.readFileSync(path.join(home, 'upgrade-check.json'), 'utf8')).firstSeen;

others('automatic, start\'s own check a day: the same date each day, the install at the first check after 72 h, the stored key kept and used', checked, async () => {
  const {startStandIn} = require('../scripts/acceptance');
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w, {tree: (dir, version) => c.askRemote(h.workingTree(dir, version))});
    const on = c.chainIo(env, ['y']);
    assert.strictEqual(await c.upgradeFromHome(home, on, w.fromNpm, {auto: 'on'}), 0, `${on.out}\n${on.err}`);
    // (made here; an acceptance run's kind, the only one a mapped origin is given)
    const key = `chacc_${require('node:crypto').randomBytes(24).toString('hex')}`;
    const added = c.command(home, env, ['credentials', 'add', c.KEYED.module, '--to', c.KEYED.origin], `${key}\n`);
    assert.strictEqual(added.status, 0, added.out.split(key).join('<key>'));
    const store = path.join(home, 'credentials', 'credentials.json');
    const stored = fs.readFileSync(store, 'utf8');
    assert.ok(stored.includes(key), 'the key is stored');
    // a start on the home, and a call that the remote answers only with the key
    const used = async () => {
      const remote = await startStandIn({token: key, tools: [{name: 'search', inputSchema: {type: 'object'}}], answer: (_name, args) => ({content: [{type: 'text', text: `found ${args.text}`}]})});
      try {
        const s = await h.startAndCall(home, w.work, {...env, CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: `${c.KEYED.origin}=http://127.0.0.1:${remote.port}`, COUNTINGHOUSE_ACCEPTANCE: '1'});
        return [s.output.shout, remote.state.by, remote.state.refused];
      } finally {
        await remote.close();
      }
    };
    assert.deepStrictEqual(await used(), ['found hello', ['pack'], 0], 'used on release N');
    await publishNext(w, env, at, {change: c.askRemote});
    // (from a day on: that start's own check was today's)
    const check = (hours) => c.checkFromHome(home, env, w, hours * H);
    const first = await check(25);
    const why = JSON.stringify(first);
    assert.deepStrictEqual([first.r.checked, first.r.failed, first.children.map((x) => [x.args.slice(-2), x.status])], [true, undefined, [[['upgrade', '--apply-auto'], 0]]], why);
    assert.match(first.said.join('\n'), /^ch-local 1\.1\.1 is available; it installs automatically after [^\n]*$/, why);
    const seen = firstSeen(home);
    assert.deepStrictEqual(Object.keys(seen), ['1.1.1'], why);
    for (const day of [2, 3]) {
      const next = await check(25 + 24 * (day - 1));
      assert.deepStrictEqual([next.said, firstSeen(home), next.children.length], [first.said, seen, 1], `day ${day}: ${JSON.stringify(next)}`);
      assert.strictEqual(h.launcherVersion(home), '1.1.0', `day ${day}`);
    }
    const done = await check(25 + 72.1);
    assert.match(done.said[0] || '', /^upgraded ch-local 1\.1\.0 -> 1\.1\.1; .*rollback undoes it/, JSON.stringify(done));
    assert.strictEqual(h.launcherVersion(home), '1.1.1');
    assert.ok(fs.readFileSync(store, 'utf8') === stored, 'the stored key\'s file is as it was');
    assert.deepStrictEqual(await used(), ['found hello', ['pack'], 0], 'used on release N+1');
  });
});

others('automatic, start\'s own check a week: no check in between, the install on day 7; a rollback while a check runs stands', checked, async () => {
  await c.world(async (w) => {
    const {home, env, at} = await installedHome(w);
    const on = c.chainIo(env, ['y']);
    assert.strictEqual(await c.upgradeFromHome(home, on, w.fromNpm, {auto: 'on'}), 0, `${on.out}\n${on.err}`);
    const weekly = c.command(home, env, ['settings', 'set', 'upgradeCheck', 'weekly']);
    assert.strictEqual(weekly.status, 0, weekly.out);
    await publishNext(w, env, at);
    const check = (days, during) => c.checkFromHome(home, env, w, days * 24 * H, during);
    const first = await check(0);
    assert.match(first.said.join('\n'), /^ch-local 1\.1\.1 is available; it installs automatically after [^\n]*$/, JSON.stringify(first));
    const seen = firstSeen(home);
    for (const day of [1, 4, 6.9]) {
      const {r, children} = await check(day);
      assert.deepStrictEqual([r.why, children.length, firstSeen(home)], ['not due', 0, seen], `day ${day}`);
    }
    const done = await check(7.1);
    assert.match(done.said[0] || '', /^upgraded ch-local 1\.1\.0 -> 1\.1\.1; /, JSON.stringify(done));
    assert.strictEqual(h.launcherVersion(home), '1.1.1');
    // a week on, a check has read its record and waits for the registry while the user rolls back
    const held = await check(14.2, () => {
      const back = c.command(home, env, ['rollback']);
      assert.strictEqual(back.status, 0, back.out);
      assert.strictEqual(h.launcherVersion(home), '1.1.0', back.out);
    });
    // (nothing said: a registry not reached would be)
    assert.deepStrictEqual([held.r.failed, held.children.map((x) => x.status), held.said], [undefined, [0], []], JSON.stringify(held));
    const declined = () => JSON.parse(fs.readFileSync(path.join(home, 'upgrade-check.json'), 'utf8')).declined;
    assert.deepStrictEqual([h.launcherVersion(home), declined()], ['1.1.0', ['1.1.1']], JSON.stringify(held));
    const later = await check(21.3);
    assert.deepStrictEqual([later.r.checked, later.r.failed, later.children.map((x) => x.status), later.said], [true, undefined, [0], []], JSON.stringify(later));
    assert.deepStrictEqual([h.launcherVersion(home), declined()], ['1.1.0', ['1.1.1']], `not installed again: ${JSON.stringify(later)}`);
  });
});

// on by default (docs/development/auto-upgrade.md, "On by default"; the maintainer's (c), 11-29: a home never asked gets
// one notice at its first check on this tree, then they are on; a home that chose off keeps off): what a 1.0 home does
// once this tree is installed over it
// (a runtime that shows --autoUpgrade, as 1.1's will: master has it, at its last released number until the bump)
const onRuntime = (w) => c.runtimeAt(RUNTIME, require('../lib/auto-default').AUTO_FLAG_RUNTIME, w.work);
const settingsOf = (home) => { try { return JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).values || {}; } catch (e) { return {}; } };
others('default on: a 1.0 home never asked (no terminal at its install) is told once at its first check on this tree, then on', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const rt = onRuntime(w);
    const {home, env, at} = await installedHome(w, {tree: (dir, version) => h.treeAt(V1, dir, version), version: '1.0.0', runtime: rt});
    assert.strictEqual(settingsOf(home).autoUpgrade, undefined, '1.0 left it unset: no terminal to ask');
    await publishNext(w, env, at, {version: '1.0.1', runtime: rt});
    const up = c.chainIo(env, ['yes']);
    assert.strictEqual(await c.upgradeFromHome(home, up, w.fromNpm), 0, `${up.out}\n${up.err}`);
    assert.strictEqual(h.launcherVersion(home), '1.0.1');
    const T = Date.now();
    const first = await c.autoCheckFromHome(home, env, T);
    assert.deepStrictEqual([first.r.why, first.runs.length], ['told', 0], JSON.stringify(first.r));
    assert.strictEqual(first.said.length, 1);
    // (start's own line, lib/auto-default.js defaultOnLine: a session's notice, within its cut)
    assert.match(first.said[0], /^automatic upgrades are now on\b.*\. To turn them off: `.*upgrade --auto off`$/);
    assert.strictEqual(settingsOf(home).autoUpgrade, undefined, 'nothing stored for the person');
    const next = await c.autoCheckFromHome(home, env, T + 60e3);
    assert.deepStrictEqual([next.r.checked, next.runs.map((a) => a.slice(-2)), next.said], [true, [['upgrade', '--apply-auto']], []]);
    // and the child, by the home's own code, takes a newer release as on: first seen, waiting
    await publishNext(w, env, at, {version: '1.0.2', runtime: rt});
    const seen = await c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, T + 120e3);
    assert.strictEqual(seen.outcome, 'waiting', JSON.stringify(seen));
  });
});

others('default on: a 1.0 home that turned them off keeps off on this tree, and is told nothing', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const rt = onRuntime(w);
    const {home, env, at} = await installedHome(w, {tree: (dir, version) => h.treeAt(V1, dir, version), version: '1.0.0', runtime: rt});
    const off = c.chainIo(env);
    assert.strictEqual(await c.upgradeFromHome(home, off, w.fromNpm, {auto: 'off'}), 0, `${off.out}\n${off.err}`);
    assert.strictEqual(settingsOf(home).autoUpgrade, false);
    await publishNext(w, env, at, {version: '1.0.1', runtime: rt});
    const up = c.chainIo(env, ['yes']);
    assert.strictEqual(await c.upgradeFromHome(home, up, w.fromNpm), 0, `${up.out}\n${up.err}`);
    for (const dt of [0, 60e3, 2 * 24 * H]) {
      const r = await c.autoCheckFromHome(home, env, Date.now() + dt);
      assert.deepStrictEqual([r.r.why, r.runs.length, r.said], ['off', 0, []]);
    }
    await publishNext(w, env, at, {version: '1.0.2', runtime: rt});
    assert.strictEqual((await c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, Date.now() + 80 * H)).outcome, 'off');
  });
});

others('default on: a fresh install of this tree gives the notice at install and asks nothing; on from the first check', {timeout: 2400000, skip}, async () => {
  await c.world(async (w) => {
    const {home, env} = await installedHome(w, {runtime: onRuntime(w)});
    assert.strictEqual(settingsOf(home).autoUpgrade, undefined);
    assert.strictEqual(typeof JSON.parse(fs.readFileSync(path.join(home, 'upgrade-check.json'), 'utf8')).defaultOnTold, 'number', 'told at install');
    const first = await c.autoCheckFromHome(home, env, Date.now() + 60e3);
    assert.deepStrictEqual([first.r.checked, first.runs.length, first.said], [true, 1, []]);
  });
});

// A client left open on release 1.0.2, with the shim and the runtime 1.0.2 shipped with, while its home is upgraded to
// this tree: the new shared runtime refuses that session until the client restarts or reconnects, `restart` says so in
// its last line, and a client started after works. (Typed in the manual part, automatic in the rest: each part builds
// this checkout's shim once)
const OLD_CLIENT = /^a client session started before the last upgrade is still trying to connect \(last at [^)]+\): restart that client, or reconnect its countinghouse server/;
// (each second pass with an npm cache of its own, filled online, as the job's first pass has it)
async function oldClient(t, upgrade, {cold = false, slow = false, whole = true} = {}) {
  if (!cold) return oldClientIn(t, upgrade, {slow, whole});
  const was = {cache: process.env.CH_CHAIN_NPM_CACHE, prime: process.env.CH_CHAIN_PRIME};
  const cache = c.tmpWork('ch-chain-cold-');
  Object.assign(process.env, {CH_CHAIN_NPM_CACHE: cache, CH_CHAIN_PRIME: '1'});
  try { return await oldClientIn(t, upgrade, {slow, whole}); } finally {
    process.env.CH_CHAIN_NPM_CACHE = was.cache;
    if (was.prime == null) delete process.env.CH_CHAIN_PRIME; else process.env.CH_CHAIN_PRIME = was.prime;
    fs.rmSync(cache, {recursive: true, force: true, maxRetries: 5});
  }
}
async function oldClientIn(t, upgrade, {slow, whole}) {
  const built = c.shim();
  assert.ok(built.file != null, `the shim could not be built from this checkout: ${built.problem}`);
  await c.world(async (w) => {
    let shim = null;
    const {home, env, at} = await installedHome(w, {tree: (dir, version) => h.treeAt(h.RELEASE_1_0_2, dir, version), version: '1.0.2', released: (code, when) => {
      shim = c.releasedPackage(code, c.SHIM_PACKAGE, w.work);
      const pin = c.publishShim(w, shim, shim.pin.version, when);
      return {runtime: c.releasedPackage(code, 'countinghouse', w.work).file, edit: (doc) => { doc.pins[shim.name] = pin; }};
    }});
    const next = c.publishShim(w, Object.assign({}, shim, {file: c.builtShim(built.file, '1.1.0', w.work)}), '1.1.0', at);
    const sessions = [];
    // (an answer that never comes says what the shim said)
    const ask = async (s, who, method, params) => {
      const got = await s.mcp.request(method, params, 120000).catch((e) => ({none: e.message}));
      assert.ok(got.result != null && got.result.isError !== true, `${who}, ${method}: ${JSON.stringify(got).slice(0, 1000)}\n${s.stderr()}`);
    };
    // a client opened on the home, whose call the shared runtime answers: never a runtime of the session's own
    const opened = async (who) => {
      const s = await c.sharedSession(home, env);
      sessions.push(s);
      await ask(s, who, 'initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'claude-code', version: '2.1.323'}});
      s.mcp.notify('notifications/initialized', {});
      await ask(s, who, 'tools/call', {name: 'smoke_echo', arguments: {text: 'hello'}});
      const seen = await s.notShared();
      assert.ok(seen == null, `${who} is on the shared runtime; ${seen}\n${s.stderr()}`);
    };
    const run = path.join(home, 'run', 'daemon');
    const read = (name) => { try { return fs.readFileSync(path.join(run, name), 'utf8'); } catch (e) { return null; } };
    // (NODE_DEBUG: each look at daemon.json that couldn't read it, and why, in this run's log)
    const restart = () => {
      let r;
      try {
        r = h.ran(process.execPath, [path.join(home, 'bin', 'ch-local.js'), 'restart'], {env: {...env, NODE_DEBUG: 'ch-local'}, timeout: 300000});
      } catch (e) {
        // (restart says only that the runtime gave up: why is in these two, which go with the home)
        throw new Error(`${e.message}\nfailed.json: ${read('failed.json')}\nthe daemon's log:\n${String(read('runtime.log')).slice(-12000)}`);
      }
      for (const line of r.stderr.split(/\r?\n/)) if (/daemon\.json, look/.test(line)) t.diagnostic(`restart: ${line}`);
      return r.stdout.trim().split(/\r?\n/);
    };
    try {
      await opened('the 1.0.2 client, before the upgrade');
      await publishNext(w, env, at, {version: '1.1.0', runtime: onRuntime(w), edit: (doc) => { doc.pins[shim.name] = next; }});
      // (before the upgrade: on Windows the new daemon can be up before restart is asked)
      if (slow) fs.writeFileSync(path.join(home, 'run', 'slow-once'), '');
      await upgrade({w, home, env});
      assert.strictEqual(h.launcherVersion(home), '1.1.0');
      const logAt = (read('runtime.log') || '').length;
      const log = () => { const all = read('runtime.log') || ''; return (all.length >= logAt ? all.slice(logAt) : all).split(/\r?\n/).map((l) => l.slice(0, 260)).join('\n'); };
      const asks = async (who, s) => {
        const at = Date.now();
        const got = await s.mcp.request('tools/call', {name: 'smoke_echo', arguments: {text: 'hello'}}, 90000).catch((e) => ({none: e.message}));
        t.diagnostic(`${who}: ${JSON.stringify(got).slice(0, 400)} after ${Date.now() - at} ms; on its own runtime: ${await s.notShared()}; its stderr: ${s.stderr().slice(-1500)}`);
      };
      const before = Date.now();
      let first;
      try {
        first = restart();
        // (asked in the moment of the hand-over, restart can end without the new daemon's answer: its give-up is waited for)
        if (slow) {
          t.diagnostic(`the first restart ended well after ${Date.now() - before} ms: ${first.join(' / ')}`);
          await until(() => read('failed.json') != null, 90000, 'the new daemon gave up');
          throw new Error(`gave up ${Date.now() - before} ms after the first restart was asked for`);
        }
      } catch (err) {
        // (what the user is left with: the open session, one opened now, a second restart, both again, one opened after)
        t.diagnostic(`restart failed after ${Date.now() - before} ms: ${err.message.slice(0, 600)}`);
        t.diagnostic(`failed.json: ${read('failed.json')}`);
        await asks('the open 1.0.2 session', sessions[0]);
        const s = await c.sharedSession(home, env);
        sessions.push(s);
        await ask(s, 'a 1.1 session opened now', 'initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'claude-code', version: '2.1.323'}});
        s.mcp.notify('notifications/initialized', {});
        await asks('a 1.1 session opened now', s);
        const again = Date.now();
        try { t.diagnostic(`a second restart: ${restart().join(' / ')}`); } catch (e) { t.diagnostic(`a second restart failed: ${e.message.slice(0, 600)}`); }
        t.diagnostic(`it took ${Date.now() - again} ms`);
        await asks('the open 1.0.2 session, after it', sessions[0]);
        await asks('the 1.1 session, after it', s);
        try { await opened('a client after the second restart'); t.diagnostic('a client after the second restart is on the shared runtime'); } catch (e) { t.diagnostic(`a client after the second restart: ${e.message.slice(0, 1500)}`); }
        t.diagnostic(`the daemon's log:\n${log()}`);
        if (slow) return;
        throw err;
      }
      assert.ok(!slow, 'the start made too slow was not');
      t.diagnostic(`restart took ${Date.now() - before} ms: ${first.join(' / ')}`);
      t.diagnostic(`the daemon's log:\n${log()}`);
      // (the restart is what is looked at: only the first pass goes on)
      if (!whole) return;
      // (when the old client tries again is its own clock: the next time it is refused after that is waited for, and asked
      // about at once, so no second is counted on. A refusal from before may be too long ago to count)
      const asked = Date.now();
      const refusedAt = () => { try { return Date.parse(JSON.parse(read('protocol-refusals.json')).last); } catch (e) { return NaN; } };
      await until(() => refusedAt() > asked, 180000, 'the 1.0.2 client refused again')
        .catch((e) => { throw new Error(`${e.message}\nrestart said:\n${first.join('\n')}\nthe refusals: ${read('protocol-refusals.json')}\nthe daemon's log:\n${String(read('runtime.log')).slice(-4000)}`); });
      const said = restart();
      assert.match(said[said.length - 1], OLD_CLIENT, `first:\n${first.join('\n')}\nthen:\n${said.join('\n')}`);
      await opened('a client started after the upgrade');
    } finally {
      await c.stopSessions(home, sessions);
    }
  });
}
// (nothing is started here: the process list is the test's own, and empty)
others('what still runs on a home is looked for by this file\'s own run folder only', async (t) => {
  const os = require('node:os');
  const own = (dir) => c.ownRunFolder(path.join(dir, 'home'));
  const tmp = os.tmpdir();
  assert.strictEqual(own(path.join(tmp, 'ch-upgrade-chain-a1B2c3')), 'ch-upgrade-chain-a1B2c3');
  for (const dir of [tmp, path.parse(tmp).root, ...['tmp', 'Temp', '', 'ch-upgrade-chain-', 'ch-upgrade-chain-a1B2c', 'ch-upgrade-chain-a1B2c3d', 'ch-upgrade-chain-a1-2c3',
    'x-ch-upgrade-chain-a1B2c3', 'ch-shared-acc-a1B2c3'].map((name) => path.join(tmp, 'x', name))]) assert.strictEqual(own(dir), null, dir);
  // (both homes in a folder made here: no one else's record is read)
  const made = c.tmpWork('ch-sweep-');
  const listed = t.mock.method(require('../scripts/shared-acceptance'), 'processes', () => []);
  const said = [];
  t.mock.method(process.stderr, 'write', (line) => said.push(String(line)));
  await c.stopSessions(path.join(made, 'ch-upgrade-chain-a1B2c3', 'home'), []);
  const asked = listed.mock.callCount();
  await c.stopSessions(path.join(made, 'home'), []);
  process.stderr.write.mock.restore();
  assert.deepStrictEqual([asked, listed.mock.callCount()], [1, 1]);
  assert.ok(said.length === 1 && said[0].includes(path.join(made, 'home')) && /only its recorded runtime was stopped/.test(said[0]), said.join(''));
});
for (const part of ['manual', 'automatic']) {
  test(`${part}, a restart whose runtime starts too late: what the sessions are left with`, {timeout: 2400000, skip: skip !== false ? skip : process.env.CH_CHAIN_PRIME === '1' && 'nothing of its own to prime'}, (t) => oldClient(t, async ({home, env, w}) => {
    const io = c.chainIo(env, ['yes']);
    assert.strictEqual(await c.upgradeFromHome(home, io, w.fromNpm), 0, `${io.out}\n${io.err}`);
  }, {slow: true}));
}
for (let n = 1; n <= (process.env.CH_CHAIN_PRIME === '1' ? 1 : 0); n++) {
test(`manual, a 1.0.2 client left open: after \`ch-local upgrade\`, restart says so, and a new client works, pass ${n}${n % 2 === 0 ? ', cold' : ''}`, {timeout: 2400000, skip}, (t) => oldClient(t, async ({w, home, env}) => {
  const io = c.chainIo(env, ['yes']);
  assert.strictEqual(await c.upgradeFromHome(home, io, w.fromNpm), 0, `stdout:\n${io.out}\nstderr:\n${io.err}`);
}, {cold: n % 2 === 0, whole: n === 1}));
test(`automatic, a 1.0.2 client left open: after its own auto-apply, restart says so, and a new client works, pass ${n}${n % 2 === 0 ? ', cold' : ''}`, {timeout: 2400000, skip}, (t) => oldClient(t, async ({w, home, env}) => {
  const on = c.chainIo(env, ['y']);
  assert.strictEqual(await c.upgradeFromHome(home, on, w.fromNpm, {auto: 'on'}), 0, `${on.out}\n${on.err}`);
  const T0 = Date.now();
  const seen = await c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, T0);
  assert.strictEqual(seen.outcome, 'waiting', JSON.stringify(seen));
  const done = await c.autoApplyFromHome(home, c.chainIo(env), w.fromNpm, T0 + 73 * H);
  assert.strictEqual(done.outcome, 'installed', JSON.stringify(done));
}, {cold: n % 2 === 0, whole: n === 1}));
}
