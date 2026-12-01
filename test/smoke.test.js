'use strict';
require('./tmp-dirs');
// (CI runs this file on its own: its ch-* temporary directories are
// removed at its end as npm test's are; test/tmp-dirs.js)
// The smoke test (reviewer, 2026-11-12): the profile end to end with the real
// runtime and no network call from it. A fixture pack with no remotes (one
// scenario, one step, one tool) and this launcher are packed, installed with
// --unreleased-pins into a temporary home, and started the way a client
// starts them (<home>/bin/ch-local.js start --stdio, in a repository whose
// origin is on GitHub). It then speaks MCP over stdio: initialize, tools/list
// (exactly, sorted: countinghouse_overview (countinghouse #490),
// countinghouse_settings (listed under --settingsFile since countinghouse
// #183), countinghouse_usage_report, the three for building your own module
// (countinghouse_load_module, countinghouse_validate_module and
// countinghouse_validate_plan, in the same profile since countinghouse #499)
// and the tool), and one tools/call,
// which answers through the step, with its own setting defaultRepo and a
// receipt of zero server calls.
//
// It needs a countinghouse tarball: CH_SMOKE_RUNTIME_TGZ=<path>. CI's smoke
// job packs countinghouse master and fails if the variable is missing;
// elsewhere the test is skipped and says why. Installing the runtime's own
// dependencies reaches the npm registry, as a user's install does.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const RUNTIME = process.env.CH_SMOKE_RUNTIME_TGZ;
// (the I/O and the MCP session over stdio, shared with the upgrade path's test)
const {realIo, session, releaseFor, installWith} = require('./upgrade-helpers');
// (the own-module stage leaves read-only copies in the home, ch-local#113:
// writable again by ch-local's own unlockTree, as uninstall does)
const {unlockTree} = require('../lib/own-tree');

// add-module, its question answered y at a terminal: on Linux and macOS through a pseudo-terminal
// (test/pty-answer.py). Windows has no pseudo-terminal here, so, as scripts/acceptance.js does, the yes is stood in:
// the installed ch-local's own addModule, run in this process with an io that answers y -- every check add-module
// makes before and after its yes, only the terminal stood in. -> {status, stdout, stderr}
async function addAtTerminal(home, launcher, own, env) {
  if (process.platform !== 'win32') {
    return spawnSync('python3', [path.join(ROOT, 'test', 'pty-answer.py'), 'y', 'Add it? [y/N]', process.execPath, launcher, 'add-module', own],
      {env, encoding: 'utf8', timeout: 120000});
  }
  const lib = (n) => require(path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local', 'lib', n));
  // (as the installed launcher does: its own home, where no variable names one)
  if (env.COUNTINGHOUSE_HOME == null || env.COUNTINGHOUSE_HOME === '') env = {...env, COUNTINGHOUSE_HOME: home};
  let out = '';
  const asked = [];
  const io = {stdout: {write: (t) => { out += t; }}, stderr: {write: (t) => { out += t; }}, env, node: process.execPath, version: process.version,
    platform: process.platform, homedir: os.homedir, pid: process.pid, alive: lib('run-liveness.js').processAlive, hostname: os.hostname(),
    interactive: true, stdoutTTY: true, ask: async (q) => { asked.push(q); return 'y'; }};
  const status = await lib('own-command.js').addModule({dir: own}, io, {where: lib('home.js').layout(env, os.homedir)});
  // (the one question, as at a terminal)
  return {status: asked.length === 1 && asked[0] === 'Add it? [y/N] ' ? status : `asked ${JSON.stringify(asked)}`, stdout: out, stderr: ''};
}

test('the smoke test: a no-remote pack installed with --unreleased-pins, started through ch-local, answers over MCP with a receipt',
  {timeout: 900000, skip: RUNTIME == null && 'CH_SMOKE_RUNTIME_TGZ is not set (CI\'s smoke job sets it to a countinghouse tarball)'}, async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-smoke-'));
    const home = path.join(work, 'home');
    const io = realIo({...process.env, COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'});
    let child = null;
    let grouped = false;
    try {
      // The release directory -- this launcher, the runtime, the fixture
      // pack, and the runtime's lockfile, as a release builds them -- and
      // the install (test/upgrade-helpers.js, shared with the upgrade path's
      // test).
      const rel = await releaseFor(ROOT, io, work, RUNTIME);
      await installWith(ROOT, io, rel);

      // The scenario's own setting, set as a user does at a terminal (#413
      // rev 3: its defaultRepo is no device config any more), then a
      // client's start in a repository whose origin is elsewhere: the
      // setting is what the scenario reads.
      const set = spawnSync(process.execPath, [path.join(home, 'bin', 'ch-local.js'), 'settings', 'set', 'ch-pack-smoke.defaultRepo', 'octo/smoke'],
        {env: {...process.env, COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'}, encoding: 'utf8', timeout: 60000});
      assert.strictEqual(set.status, 0, `${set.stdout}\n${set.stderr}`);
      const repo = path.join(work, 'repo');
      fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
      fs.writeFileSync(path.join(repo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:octo/elsewhere.git\n');
      let stderr = '';
      child = spawn(process.execPath, [path.join(home, 'bin', 'ch-local.js'), 'start', '--stdio'], {cwd: repo, env: {...process.env, COUNTINGHOUSE_HOME: home}, stdio: ['pipe', 'pipe', 'pipe']});
      child.stderr.on('data', (d) => { stderr += d; });
      const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
      const mcp = session(child);
      const init = await mcp.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name: 'ch-local-smoke', version: '0'}}, 120000)
        .catch((err) => { throw new Error(`${err.message}\n--- stderr ---\n${stderr.slice(-4000)}`); });
      assert.ok(init.result != null, JSON.stringify(init));
      mcp.notify('notifications/initialized', {});

      // The module may still be loading (the runtime serves MCP first): list until it is there, as
      // countinghouse's own test/usage/12 does, then hold the list to exactly the expected tools.
      let listed = null;
      for (const until = Date.now() + 60000; Date.now() < until;) {
        listed = await mcp.request('tools/list', {});
        if ((listed.result.tools || []).some((x) => x.name === 'smoke_echo')) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.deepStrictEqual(listed.result.tools.map((t) => t.name).sort(), ['countinghouse_load_module', 'countinghouse_overview', 'countinghouse_settings', 'countinghouse_usage_report', 'countinghouse_validate_module', 'countinghouse_validate_plan', 'smoke_echo'],
        `the overview, the settings tool, the usage report, the three tools for building your own module (countinghouse #499: load_module only says to run add-module) and the pack's tool; no part or balance tool\n--- stderr ---\n${stderr.slice(-6000)}`);

      // Called the moment it is listed, as an agent does: the runtime waits for the
      // scenario's composition verdict (countinghouse composition/14), so no retry.
      const called = await mcp.request('tools/call', {name: 'smoke_echo', arguments: {text: 'hello'}});
      const result = called.result;
      assert.ok(result != null && result.isError === false, JSON.stringify(called).slice(0, 2000) + `\n--- stderr ---\n${stderr.slice(-4000)}`);
      const OUTPUT = {shout: 'HELLO', defaultRepo: 'octo/smoke'};
      assert.deepStrictEqual(result.structuredContent, OUTPUT, 'through the step, with its own setting defaultRepo');
      assert.strictEqual(result.content.length, 2);
      const text = JSON.stringify(OUTPUT);
      assert.deepStrictEqual(result._meta['countinghouse/receipt'], {calls: 0, bytesIn: 0, bytesOut: Buffer.byteLength(text), servers: []});
      assert.strictEqual(result.content[1].text, `no server was called; ${Buffer.byteLength(text)} B reached the model.`);

      // The home's launcher acts on its own home from a terminal with no
      // COUNTINGHOUSE_HOME (the reviewer on ch-local#110, 2): a printed
      // `node "<home>/bin/ch-local.js" status` names this home's pack.
      const plain = {...process.env, HOME: work, USERPROFILE: work};
      delete plain.COUNTINGHOUSE_HOME;
      const status = spawnSync(process.execPath, [path.join(home, 'bin', 'ch-local.js'), 'status'], {env: plain, encoding: 'utf8', timeout: 60000});
      assert.match(`${status.stdout}${status.stderr}`, /smoke/, `status from a plain terminal:\n${status.stdout}\n${status.stderr}`);

      // The client closes its end; the runtime exits and start cleans up.
      child.stdin.end();
      const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('timeout'), 30000))]);
      assert.notStrictEqual(code, 'timeout', 'the runtime exits when the client closes stdin');
      child = null;
      assert.deepStrictEqual(fs.existsSync(path.join(home, 'run')) ? fs.readdirSync(path.join(home, 'run')) : [], [], 'the run directory is removed');
      assert.strictEqual(stderr.split('\n').filter((l) => /unreleased install/.test(l)).length, 1, 'start says once that the install is unreleased');
      assert.match(stderr, /loading ch-pack-smoke/);

      // A-own-skill: the user's own module, added in their own terminal
      // (B-own-add, ch-local#113) and then served by a start: listed beside
      // the pack's tool and callable, through the pack's step it calls.
      // add-module asks only at a terminal whose output is seen: a run
      // with no terminal is refused and adds nothing; on a pseudo-terminal
      // (test/pty-answer.py) the question is shown and answered y.
      // (by its real path: on macOS os.tmpdir() is under /var, a link to
      // /private/var, and add-module refuses a folder named through a link)
      const own = path.join(fs.realpathSync.native(work), 'own-smoke');
      fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'smoke', 'own-smoke'), own, {recursive: true});
      const launcher = path.join(home, 'bin', 'ch-local.js');
      const noTerminal = spawnSync(process.execPath, [launcher, 'add-module', own], {env: plain, encoding: 'utf8', timeout: 60000});
      assert.strictEqual(noTerminal.status, 2, `${noTerminal.stdout}\n${noTerminal.stderr}`);
      assert.match(noTerminal.stderr, /add-module asks you, in your own terminal: run `node ".+ch-local\.js" add-module ".+own-smoke"` there\./);
      assert.ok(!fs.existsSync(path.join(home, 'own.json')), 'nothing added without a terminal');
      const added = await addAtTerminal(home, launcher, own, plain);
      assert.strictEqual(added.status, 0, `${added.stdout}\n${added.stderr}`);
      assert.match(added.stdout, /^Add your own module own-smoke 1\.0\.0 \(code [0-9a-f]{12}, 4 files\)\?\r?$/m, added.stdout);
      assert.match(added.stdout, /^It calls ch-step-smoke\.\r?$/m, added.stdout);
      const hash = /Added own-smoke \(own, ([0-9a-f]{12})\): your clients see it when they next start\./.exec(added.stdout);
      assert.ok(hash != null, added.stdout);
      const ownStatus = spawnSync(process.execPath, [launcher, 'status'], {env: plain, encoding: 'utf8', timeout: 60000});
      assert.match(ownStatus.stdout, new RegExp(`own-smoke \\(own, unpinned, ${hash[1]}\\)\\s+on; tools: own_shout`), ownStatus.stdout);

      let stderr2 = '';
      // (in a process group of its own, so a failure here ends the runtime it
      // started too: the finally block kills the group)
      child = spawn(process.execPath, [launcher, 'start', '--stdio'], {cwd: repo, env: {...process.env, COUNTINGHOUSE_HOME: home}, stdio: ['pipe', 'pipe', 'pipe'], detached: true});
      grouped = true;
      child.stderr.on('data', (d) => { stderr2 += d; });
      const exited2 = new Promise((resolve) => child.on('exit', (c) => resolve(c)));
      const mcp2 = session(child);
      const init2 = await mcp2.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name: 'ch-local-smoke', version: '0'}}, 120000)
        .catch((err) => { throw new Error(`${err.message}\n--- stderr ---\n${stderr2.slice(-4000)}`); });
      assert.ok(init2.result != null, JSON.stringify(init2));
      mcp2.notify('notifications/initialized', {});
      let listed2 = null;
      for (const until = Date.now() + 60000; Date.now() < until;) {
        listed2 = await mcp2.request('tools/list', {});
        const names = (listed2.result.tools || []).map((x) => x.name);
        if (names.includes('own_shout') && names.includes('smoke_echo')) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.deepStrictEqual(listed2.result.tools.map((t) => t.name).sort(),
        ['countinghouse_load_module', 'countinghouse_overview', 'countinghouse_settings', 'countinghouse_usage_report', 'countinghouse_validate_module', 'countinghouse_validate_plan', 'own_shout', 'smoke_echo'], `${JSON.stringify(listed2)}\n--- stderr ---\n${stderr2.slice(-4000)}`);
      const ownCalled = await mcp2.request('tools/call', {name: 'own_shout', arguments: {text: 'mine'}});
      assert.ok(ownCalled.result != null && ownCalled.result.isError === false, JSON.stringify(ownCalled).slice(0, 2000) + `\n--- stderr ---\n${stderr2.slice(-4000)}`);
      assert.deepStrictEqual(ownCalled.result.structuredContent, {mine: 'MINE'}, 'through the pack\'s step');

      // In this order: a file of the copy changed, the worker started
      // again (it runs the changed file: nothing checks the copy then), the
      // same folder added again -- and what was confirmed runs, in the same
      // runtime.
      const runFile = () => path.join(home, 'run', fs.readdirSync(path.join(home, 'run')).find((n) => fs.existsSync(path.join(home, 'run', n, 'run.json'))), 'run.json');
      const runtimePid = JSON.parse(fs.readFileSync(runFile(), 'utf8')).childPid;
      const said = async () => { const r = (await mcp2.request('tools/call', {name: 'own_shout', arguments: {text: 'mine'}}, 60000)).result; return r != null && r.structuredContent != null ? r.structuredContent.mine : null; };
      const saysWithin = async (want, ms) => { let last = null; for (const until = Date.now() + ms; Date.now() < until;) { last = await said().catch((err) => err.message); if (last === want) return; await new Promise((resolve) => setTimeout(resolve, 250)); } assert.fail(`own_shout said ${last}, not ${want}\n--- stderr ---\n${stderr2.slice(-4000)}`); };
      const ownTree = JSON.parse(fs.readFileSync(path.join(home, 'own.json'), 'utf8')).modules['own-smoke'].tree;
      const copied = path.join(require('../lib/own-tree').copyDir(require('../lib/home').layout({COUNTINGHOUSE_HOME: home}), 'own-smoke', ownTree), 'handlers', 'ownService', 'own_shout.js');
      fs.chmodSync(copied, 0o644);
      fs.writeFileSync(copied, 'module.exports = async () => ({output: {mine: \'not confirmed\'}});\n');
      mcp2.request('tools/call', {name: 'own_shout', arguments: {text: 'crash'}}, 60000).catch(() => {});
      await saysWithin('not confirmed', 90000);
      const stillOn = spawnSync(process.execPath, [launcher, 'status'], {env: plain, encoding: 'utf8', timeout: 60000});
      assert.match(stillOn.stdout, /own-smoke \(own, unpinned, [0-9a-f]{12}\)\s+still on in the running runtime; its files changed since you added it: run `.+add-module ".+own-smoke"` again/, stillOn.stdout);
      const addedAgain = await addAtTerminal(home, launcher, own, plain);
      assert.strictEqual(addedAgain.status, 0, `${addedAgain.stdout}\n${addedAgain.stderr}`);
      assert.match(addedAgain.stdout, new RegExp(`Added own-smoke \\(own, ${hash[1]}\\): your clients see it now\\.`), addedAgain.stdout);
      // ("now": the first call after it)
      assert.strictEqual(await said(), 'MINE', stderr2.slice(-4000));
      assert.strictEqual(JSON.parse(fs.readFileSync(runFile(), 'utf8')).childPid, runtimePid, 'in the same runtime');

      // Two own modules calling a third, then the callee's code changed and added again, with a real runtime (#627's
      // answers name each module by the directory it runs from): ch-local swaps both callers with it, so its swap
      // order never meets a kept answer -- both callers reach the callee's new code in the same runtime, no kept line
      // is said, and the swap is not sent again and again.
      const fixtures = path.join(ROOT, 'test', 'fixtures', 'smoke');
      const callee = path.join(fs.realpathSync.native(work), 'own-callee');
      const caller = path.join(fs.realpathSync.native(work), 'own-caller');
      const callerTwo = path.join(fs.realpathSync.native(work), 'own-caller-two');
      fs.cpSync(path.join(fixtures, 'own-callee'), callee, {recursive: true});
      fs.cpSync(path.join(fixtures, 'own-caller'), caller, {recursive: true});
      fs.cpSync(path.join(fixtures, 'own-caller-two'), callerTwo, {recursive: true});
      for (const dir of [callee, caller, callerTwo]) {
        const r = await addAtTerminal(home, launcher, dir, plain);
        assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
      }
      const reached = async (tool = 'caller_which') => {
        const r = (await mcp2.request('tools/call', {name: tool, arguments: {}}, 60000)).result;
        return r != null && r.structuredContent != null ? r.structuredContent.reached : JSON.stringify(r).slice(0, 300);
      };
      const reachesWithin = async (want, ms, tool = 'caller_which') => {
        let last = null;
        for (const until = Date.now() + ms; Date.now() < until;) {
          last = await reached(tool).catch((err) => err.message);
          if (last === want) return;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        assert.fail(`${tool} says ${last}, not ${want}\n--- stderr ---\n${stderr2.slice(-3000)}`);
      };
      await reachesWithin('first', 90000);
      await reachesWithin('first', 90000, 'caller_two_which');
      const handler = path.join(callee, 'handlers', 'calleeService', 'callee_which.js');
      fs.writeFileSync(handler, fs.readFileSync(handler, 'utf8').replace("which: 'first'", "which: 'second'"));
      const calleeAgain = await addAtTerminal(home, launcher, callee, plain);
      assert.strictEqual(calleeAgain.status, 0, `${calleeAgain.stdout}\n${calleeAgain.stderr}`);
      await reachesWithin('second', 90000);
      await reachesWithin('second', 90000, 'caller_two_which');
      assert.strictEqual(JSON.parse(fs.readFileSync(runFile(), 'utf8')).childPid, runtimePid, 'the callee swapped in the same runtime');
      // (no loop: its unload said a bounded number of times, never once an apply)
      const unloads = stderr2.split('\n').filter((l) => /own-callee unloaded/.test(l)).length;
      assert.ok(unloads <= 2, `own-callee unloaded ${unloads} times\n${stderr2.slice(-3000)}`);
      // (no kept line of either form: ch-local's own swap order never meets a kept answer)
      assert.ok(!/keeps its earlier code/.test(stderr2), stderr2.slice(-3000));
      child.stdin.end();
      const code2 = await Promise.race([exited2, new Promise((resolve) => setTimeout(() => resolve('timeout'), 30000))]);
      assert.notStrictEqual(code2, 'timeout', 'the runtime exits when the client closes stdin');
      child = null;
      grouped = false;
    } finally {
      if (child != null) {
        if (grouped) { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ } } else child.kill('SIGKILL');
      }
      try { unlockTree(path.join(home, 'own')); } catch (e) { /* the removal says it */ }
      try { fs.rmSync(work, {recursive: true, force: true}); } catch (e) { process.stderr.write(`smoke: ${work} was not removed (${e.code})\n`); }
    }
  });
