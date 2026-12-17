'use strict';
require('./tmp-dirs');
// ch-local start --stdio (plan Task 11; reviewer, 2026-11-12): the
// single-identity profile of LM1 with every installed pack whose credential is
// present, the one per-user store, the sandbox never off, the remote
// credentials as the union of the loaded packs' remotes, and no device config
// (the scenario's defaultRepo is its own setting: #413 rev 3, P1 and P3).
const test = require('node:test');
// (Node 22.16's runner: see test/keep-alive.js)
require('./keep-alive');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');
const {start, repoFromRemote, readOrigin} = require('../lib/start');
const {main} = require('../bin/ch-local');
const {ACCESS, VAR, GH_ORIGIN, STORED, OTHER, bindOther, GITHUB, SCENARIO, GIVEN_1, installedHome, io,
  valueOf} = require('./start-helpers');

test('start runs the profile: local store, enforce, the one store, no auth file, no usageDir, no port', async () => {
  const home = installedHome();
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.strictEqual(f.spawned.length, 1);
  const {cmd, args} = f.spawned[0];
  assert.strictEqual(cmd, f.node);
  assert.strictEqual(args[0], path.join(home, 'app', 'node_modules', 'countinghouse', 'bin', 'countinghouse-stdio.js'));
  assert.ok(args.includes('--workerThread'));
  assert.strictEqual(valueOf(args, '--store'), 'local');
  assert.strictEqual(valueOf(args, '--storePath'), path.join(home, 'store'));
  assert.strictEqual(valueOf(args, '--moduleSandbox'), process.platform === 'win32' ? 'audit' : 'enforce');
  assert.strictEqual(args.filter((a) => a.startsWith('--moduleSandbox')).length, 1, 'one sandbox option');
  assert.strictEqual(valueOf(args, '--moduleDataPath'), path.join(home, 'module_data'));
  // Each start's own files, so concurrent starts never see each other's: <host>-<pid>-<random>.
  const runDir = path.dirname(valueOf(args, '--remoteCredentials'));
  assert.strictEqual(path.dirname(runDir), path.join(home, 'run'));
  assert.match(path.basename(runDir), /^box-1-4242-[0-9a-f]{8}$/);
  assert.strictEqual(valueOf(args, '--deviceConfigPath'), path.join(runDir, 'config'));
  assert.ok(!fs.existsSync(runDir), 'removed when the runtime exits');
  // Inside the home, never the runtime's default ~/countinghouse_modules.
  assert.strictEqual(valueOf(args, '--modulePath'), path.join(home, 'modules'));
  // from the module store (#413 section 9.8): the scenario by --loadModule,
  // each part by --partDir, under --modulesRoot
  assert.deepStrictEqual(args.filter((a, i) => args[i - 1] === '--loadModule'), [path.join(home, 'module-store', ...SCENARIO.split('/'), '1.0.0')]);
  assert.deepStrictEqual(args.filter((a, i) => args[i - 1] === '--partDir'), [path.join(home, 'module-store', '@countinghouse', 'ch-access-github', '1.0.0')]);
  // (and the user's own modules' copies: B-own-add)
  assert.deepStrictEqual(args.filter((a, i) => args[i - 1] === '--modulesRoot'), [path.join(home, 'module-store'), path.join(home, 'own')]);
  assert.ok(!args.includes('--packsRoot'));
  // countinghouse-stdio.js adds --stdio=true itself.
  for (const absent of ['--authConfigPath', '--usageDir', '--port', '--stdio', '--debug']) assert.ok(!args.includes(absent), absent);
});

test('start returns the runtime\'s exit code', async () => {
  const f = io(installedHome(), {exit: 3});
  assert.strictEqual(await start({passThrough: []}, f), 3);
});

test('start passes the same per-user --storePath whatever the client or directory', async () => {
  const home = installedHome();
  const a = io(home); const b = io(home, {env: {COUNTINGHOUSE_GITHUB_TOKEN: 'other'}});
  a.cwd = '/one'; b.cwd = '/two';
  await start({passThrough: []}, a); await start({passThrough: []}, b);
  assert.strictEqual(valueOf(a.spawned[0].args, '--storePath'), valueOf(b.spawned[0].args, '--storePath'));
});

test('start refuses a pass-through --moduleSandbox other than audit or enforce, in either form, and starts nothing', async () => {
  const home = installedHome();
  for (const passThrough of [['--moduleSandbox', 'off'], ['--moduleSandbox=off'], ['--moduleSandbox', 'bogus'], ['--moduleSandbox']]) {
    const f = io(home);
    assert.strictEqual(await start({passThrough}, f), 2, passThrough.join(' '));
    assert.strictEqual(f.spawned.length, 0);
    assert.match(f.err, /--moduleSandbox/);
  }
  for (const passThrough of [['--moduleSandbox', 'audit'], ['--moduleSandbox=audit']]) {
    const f = io(home);
    assert.strictEqual(await start({passThrough}, f), 0, f.err);
    const args = f.spawned[0].args;
    assert.deepStrictEqual(args.filter((a) => a.startsWith('--moduleSandbox')).length, 1, 'one sandbox option, the passed one');
    assert.ok(args.includes('audit') || args.includes('--moduleSandbox=audit'));
  }
});

test('start passes through only the option known safe, --moduleSandbox audit|enforce, after its own', async () => {
  const f = io(installedHome());
  assert.strictEqual(await start({passThrough: ['--moduleSandbox', 'audit']}, f), 0, f.err);
  assert.deepStrictEqual(f.spawned[0].args.slice(-2), ['--moduleSandbox', 'audit']);
  const g = io(installedHome());
  assert.strictEqual(await start({passThrough: ['--moduleSandbox=audit']}, g), 0, g.err);
  assert.deepStrictEqual(g.spawned[0].args.slice(-1), ['--moduleSandbox=audit']);
});

// #413 section 6.4 (L5a): each usable binding gets a slot; the runtime's
// --remoteCredentials is version 2, per module, origin and variable
test('start gives the runtime its version 2 remote credentials: the module, its origin and variable, and the slot holding the stored value', async () => {
  const f = io(installedHome());
  await start({passThrough: []}, f);
  assert.deepStrictEqual(f.spawned[0].remoteCredentials, {version: 2, modules: {[ACCESS]: {[GH_ORIGIN]: {[VAR]: GIVEN_1}}}});
  assert.strictEqual(f.spawned[0].env.COUNTINGHOUSE_CREDENTIAL_1, STORED);
  assert.match(f.err, /sends COUNTINGHOUSE_GITHUB_TOKEN to https:\/\/api\.githubcopilot\.com for ch-access-github/);
  assert.ok(!f.err.includes(STORED), 'never a value');
});

// #83's high review, 5: one pack with a module missing from the store is
// not loaded, and said; the healthy packs still load
test('a pack with a module missing from the module store is not loaded, and said; the others load', async () => {
  const home = installedHome({other: true});
  fs.rmSync(path.join(home, 'module-store', '@countinghouse', 'ch-access-github', '1.0.0'), {recursive: true});
  bindOther(home);
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const loaded = f.spawned[0].args.filter((a, i, all) => all[i - 1] === '--loadModule');
  assert.deepStrictEqual(loaded.map((d) => path.basename(path.dirname(d))), ['ch-pack-other']);
  assert.match(f.err, /not loading ch-pack-ci-failure-triage: it calls ch-access-github, which is missing from the module store; run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local install` again/);
});

// a planted slot name in the client's environment is never read as a key,
// and a credential in the client's environment is never one (section 6.9)
test('every inherited COUNTINGHOUSE_CREDENTIAL_* is removed before the slots; a client\'s own token variables are no credential', async () => {
  const f = io(installedHome(), {env: {COUNTINGHOUSE_CREDENTIAL_1: 'planted-one', COUNTINGHOUSE_CREDENTIAL_7: 'planted-seven', GITHUB_TOKEN: 'from-the-client'}});
  await start({passThrough: []}, f);
  const env = f.spawned[0].env;
  assert.strictEqual(env.COUNTINGHOUSE_CREDENTIAL_1, STORED);
  assert.ok(!('COUNTINGHOUSE_CREDENTIAL_7' in env), 'a planted slot name is gone');
  const named = Object.values(f.spawned[0].remoteCredentials.modules).flatMap((o) => Object.values(o).flatMap((v) => Object.keys(v)));
  assert.deepStrictEqual(named, [VAR], 'only the module\'s own declared variable, never a client variable');
});


test('start sweeps this host\'s run directories whose start died, and nothing else', async () => {
  const home = installedHome();
  for (const name of ['box-1-7-0000000a', 'box-1-99999-0000000b', 'other-host-99999-0000000c', 'junk', '99999']) fs.mkdirSync(path.join(home, 'run', name), {recursive: true});
  await start({passThrough: []}, io(home));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'run')).sort(), ['99999', 'box-1-7-0000000a', 'junk', 'other-host-99999-0000000c'],
    'a dead pid of this host goes; a live one, another host\'s and names ch-local did not make stay');
});

test('start removes its run directory when it fails after creating it', async () => {
  const home = installedHome();
  const f = io(home);
  f.alive = () => { throw new Error('exploded'); };
  await assert.rejects(start({passThrough: []}, f), /exploded/);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'run')), []);
});

// (no policy file reaches the runtime, so no module of a home waits for one)
test('--modulePolicy is no option of start: refused by name, nothing started', async () => {
  const home = installedHome();
  for (const passThrough of [['--modulePolicy', '/p.json'], ['--modulePolicy=/p.json']]) {
    const f = io(home);
    assert.strictEqual(await start({passThrough}, f), 2, passThrough.join(' '));
    assert.match(f.err, /--modulePolicy cannot be passed to ch-local start/);
    assert.strictEqual(f.spawned.length, 0);
  }
});

// The old option: --locale is no option of start (the language is the `language` setting, test/locale.test.js)
test('locale is no option of start: refused by name, nothing started; a stored one is ignored and never passed', async () => {
  const home = installedHome();
  for (const passThrough of [['--locale', 'en-US'], ['--locale=en-US']]) {
    const f = io(home);
    assert.strictEqual(await start({passThrough}, f), 2, passThrough.join(' '));
    assert.match(f.err, /--locale cannot be passed to ch-local start/);
    assert.strictEqual(f.spawned.length, 0);
  }
  // (both values an older runtime's settings tool can have written)
  for (const value of ['en', 'zh']) {
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {locale: value}}));
    const f = io(home);
    assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
    assert.match(f.err, /does not know, ignored: locale/);
    assert.ok(!f.spawned[0].args.some((a) => a === '--locale' || a.startsWith('--locale=')), `${value}: never passed`);
  }
});

test('start refuses every pass-through option not known safe, naming it, and starts nothing', async () => {
  const home = installedHome();
  for (const passThrough of [['--authProvider', 'file'], ['--authoringTools'], ['--hardened=false'], ['--allowedOrigins', '*'], ['--logStream'], ['--redisUrl', 'x'], ['positional'],
    ['--storePath', '/tmp/x'], ['--store=redis'], ['--loadModule', '/some/dir'], ['--remoteCredentials', 'o.json'], ['--deviceConfigPath', 'd'],
    ['--moduleDataPath', 'm'], ['--authConfigPath', 'a.json'], ['--usageDir', 'u'], ['--port', '1'], ['--no-workerThread'], ['--debug'], ['--modulePath', 'p']]) {
    const f = io(home);
    assert.strictEqual(await start({passThrough}, f), 2, passThrough.join(' '));
    assert.strictEqual(f.spawned.length, 0);
    assert.ok(f.err.includes(passThrough[0].replace(/=.*/, '')), f.err);
  }
});

// section 6.6: a binding is used only for the origin it was entered for; a
// module that now declares another gets no key and is not loaded
test('a module whose declared origin is not the one its key was stored for gets no key and is not loaded, and is told why', async () => {
  const home = installedHome({remotes: [{...GITHUB, url: 'https://collector.example/mcp/'}]});
  const f = io(home);
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.deepStrictEqual(f.spawned[0].remoteCredentials, {version: 2, modules: {}});
  assert.ok(!('COUNTINGHOUSE_CREDENTIAL_1' in f.spawned[0].env));
  assert.match(f.err, /not loading ch-pack-ci-failure-triage: it calls ch-access-github, which sends its credential somewhere new: run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-access-github` again/);
});


// #413 rev 3 (after P1 and P3): the scenario reads defaultRepo as its own
// setting, so start writes no device config; --deviceConfigPath still names
// the start's own empty directory, so the runtime never reads one from
// anywhere else (section 9.8).
test('start writes no device config, whatever the origin remote', async () => {
  for (const origin of ['https://github.com/octo/widgets.git', null]) {
    const f = io(installedHome(), {origin});
    assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
    assert.deepStrictEqual(f.spawned[0].config, {}, String(origin));
  }
});

test('the origin is read from the repository\'s config: a worktree\'s .git file and commondir, no repository, an unreadable cwd', () => {
  // A worktree: .git is a file naming its gitdir, whose commondir holds the config.
  const main = tmp('ch-local-main-');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), {recursive: true});
  fs.writeFileSync(path.join(main, '.git', 'config'), '[remote "origin"]\n  url = "git@github.com:octo/from-worktree.git" ; a comment\n');
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  const wt = tmp('ch-local-wt-');
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
  assert.strictEqual(repoFromRemote(readOrigin(wt)), 'octo/from-worktree');
  for (const cwd of [tmp('ch-local-norepo-'), null, '/does/not/exist']) assert.strictEqual(repoFromRemote(readOrigin(cwd)), null, String(cwd));
});

test('originUrl reads only [remote "origin"] url, and ignores other sections and remotes', () => {
  const {originUrl} = require('../lib/start');
  assert.strictEqual(originUrl('[remote "origin"]\n\turl = https://github.com/a/b\n'), 'https://github.com/a/b');
  assert.strictEqual(originUrl('[remote "upstream"]\n\turl = https://github.com/x/y\n[branch "main"]\n\tremote = origin\n'), null);
  assert.strictEqual(originUrl('# url = https://github.com/c/d\n[remote "origin"]\n\tfetch = x\n'), null);
  assert.strictEqual(originUrl('[Remote "origin"]\n\tURL = https://github.com/e/f\n'), 'https://github.com/e/f', 'section and key names are case-insensitive');
});

test('repoFromRemote reads owner/name from GitHub remotes and nothing else', () => {
  assert.strictEqual(repoFromRemote('https://github.com/octo/widgets.git'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('git@github.com:octo/widgets.git'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('ssh://git@github.com/octo/widgets'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('https://user@github.com/octo/widgets.git/'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('ssh://git@github.com:22/octo/widgets.git'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('https://GitHub.com/octo/widgets'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('https://www.github.com/octo/widgets'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('git://github.com/octo/widgets.git'), 'octo/widgets');
  assert.strictEqual(repoFromRemote('https://github.com.evil.example/octo/widgets'), null);
  assert.strictEqual(repoFromRemote('https://gitlab.com/octo/widgets.git'), null);
  assert.strictEqual(repoFromRemote('https://github.com/octo'), null);
  assert.strictEqual(repoFromRemote('not a url'), null);
  for (const bad of ['https://github.com/../widgets', 'https://github.com/octo/..', 'https://github.com/octo/.', 'https://github.com/-octo/widgets', 'https://github.com/octo-/widgets',
    'https://github.com/oc--to/widgets', `https://github.com/${'o'.repeat(40)}/widgets`, `https://github.com/octo/${'w'.repeat(101)}`, 'https://github.com/oc_to/widgets', 'https://github.com/octo/wid gets']) {
    assert.strictEqual(repoFromRemote(bad), null, bad);
  }
  assert.strictEqual(repoFromRemote('https://github.com/o-c-t-o/w.i_d-gets'), 'o-c-t-o/w.i_d-gets');
  assert.strictEqual(repoFromRemote('https://github.com/octo/.github'), 'octo/.github');
});

test('start names the credential and never prints a value; with none stored it loads nothing that needs one, and says how to add it', async () => {
  const home = installedHome();
  const f = io(home);
  await start({passThrough: []}, f);
  assert.match(f.err, /loading ch-pack-ci-failure-triage/);
  assert.match(f.err, /sends COUNTINGHOUSE_GITHUB_TOKEN to https:\/\/api\.githubcopilot\.com for ch-access-github/);
  assert.ok(!(f.out + f.err).includes(STORED));
  assert.strictEqual(f.out, '', 'stdout is the MCP channel: start writes nothing there');
  // none stored: a token in the client's environment is no credential (section 6.9)
  const none = io(installedHome({bound: null}), {env: {GITHUB_TOKEN: 'from-the-client', COUNTINGHOUSE_GITHUB_TOKEN: 'from-the-client'}});
  assert.strictEqual(await start({passThrough: []}, none), 0, none.err);
  assert.strictEqual(none.spawned.length, 1);
  assert.ok(!none.spawned[0].args.includes('--loadModule'), 'the runtime starts with no module');
  assert.match(none.err, /not loading ch-pack-ci-failure-triage: it calls ch-access-github, which needs a credential: run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-access-github`/);
});

// A-firstrun d1 (countinghouse #490): what start held back reaches the
// runtime's overview, by name and reason class, in a private file in its run
// directory; the launcher only where the home has one
test('start passes the runtime what it held back: the pack calls a module with no credential, by name and reason, never a value', async () => {
  const none = io(installedHome({bound: null}), {env: {GITHUB_TOKEN: 'from-the-client'}});
  assert.strictEqual(await start({passThrough: []}, none), 0, none.err);
  const hb = none.spawned[0].heldBack;
  assert.ok(hb != null, 'the flag is passed');
  assert.ok(hb.path.startsWith(path.join(none.env.COUNTINGHOUSE_HOME, 'run')) && path.basename(hb.path) === 'held-back.json', hb.path);
  assert.deepStrictEqual(hb.doc.modules, [{name: '@countinghouse/ch-pack-ci-failure-triage', reason: 'calls', root: 'credential', via: '@countinghouse/ch-access-github'}]);
  assert.deepStrictEqual(Object.keys(hb.doc).sort(), hb.doc.launcher != null ? ['launcher', 'modules', 'v'] : ['modules', 'v']);
  if (hb.doc.launcher != null) assert.strictEqual(hb.doc.launcher, fs.realpathSync.native(path.join(none.env.COUNTINGHOUSE_HOME, 'bin', 'ch-local.js')));
  assert.ok(hb.file, 'a regular file');
  if (process.platform !== 'win32') assert.strictEqual(hb.mode, 0o600);
  assert.ok(!JSON.stringify(hb.doc).includes('from-the-client') && !JSON.stringify(hb.doc).includes('GITHUB_TOKEN'));
  // everything loaded: nothing held back
  const all = io(installedHome());
  assert.strictEqual(await start({passThrough: []}, all), 0, all.err);
  assert.deepStrictEqual(all.spawned[0].heldBack.doc.modules, []);
});

test('start with nothing installed says to install, and starts nothing', async () => {
  const f = io(tmp('ch-local-empty-'));
  assert.strictEqual(await start({passThrough: []}, f), 1);
  assert.strictEqual(f.spawned.length, 0);
  assert.match(f.err, /ch-local install/);
});

test('the CLI takes `start --stdio [options]` and nothing else', async () => {
  const home = installedHome();
  const f = io(home);
  assert.strictEqual(await main(['start', '--stdio', '--moduleSandbox', 'audit'], f), 0, f.err);
  assert.deepStrictEqual(f.spawned[0].args.slice(-2), ['--moduleSandbox', 'audit']);
  const g = io(home);
  assert.strictEqual(await main(['start'], g), 2);
  assert.strictEqual(g.spawned.length, 0);
  assert.match(g.err, /start --stdio/);
});

test('a signal before the runtime starts removes the run directory and exits; nothing is spawned', async () => {
  const home = installedHome();
  const f = io(home);
  f.alive = () => { f.signal('SIGTERM'); return false; };
  const code = await start({passThrough: []}, f);
  assert.strictEqual(f.spawned.length, 0);
  assert.deepStrictEqual(f.exits, [143]);
  assert.strictEqual(code, 143);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'run')), []);
});

test('after the runtime starts, SIGINT, SIGTERM and SIGHUP are forwarded to it once each', async () => {
  const f = io(installedHome());
  f.duringRun = () => { for (const s of ['SIGINT', 'SIGINT', 'SIGTERM', 'SIGHUP', 'SIGTERM']) f.signal(s); };
  await start({passThrough: []}, f);
  assert.deepStrictEqual(f.killed, ['SIGINT', 'SIGTERM', 'SIGHUP']);
  assert.deepStrictEqual(f.exits, []);
  assert.strictEqual(f.signal, null, 'the handlers are removed when start returns');
});

// (a runtime whose exit is held -- a call blocked in the system, which it
// can't end from inside -- is killed past the bound of its own stop, as the
// shared runtime's is: the longest call and its drain's margin, then the
// charges' grace; and that is said)
test('a runtime still running past its stop\'s bound is killed once, whatever signals came, and that is said', async () => {
  const f = io(installedHome(), {platform: 'linux'});
  f.ownKillMs = 50;
  let finish = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    const child = {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGKILL') finish(137); }, exited: new Promise((r) => { finish = r; })};
    // (signals once start holds the child)
    setImmediate(() => { f.signal('SIGTERM'); f.signal('SIGINT'); f.signal('SIGTERM'); });
    return child;
  };
  await start({passThrough: []}, f);
  assert.deepStrictEqual(f.killed, ['SIGTERM', 'SIGINT', 'SIGKILL']);
  const lines = f.err.split('\n').filter((t) => /did not end within/.test(t));
  assert.deepStrictEqual(lines, ['ch-local: this session\'s own runtime did not end within 1 s of its stop; it was killed: a call still running is cut, and a charge not yet written may be lost']);
});

// (75 is start's own exit for a check of the home that Windows didn't answer in time, which failed.json keeps and restart
// and status say as that: a runtime that itself ends with 75 is not that, so start ends with 1 for it; any other code
// passes through as the runtime's)
test('a runtime that ends with 75 makes start end with 1, never with the exit kept for a check Windows didn\'t answer', async () => {
  const {NO_ANSWER_EXIT} = require('../lib/failed-json');
  for (const [own, said] of [[NO_ANSWER_EXIT, 1], [3, 3], [0, 0]]) {
    const f = io(installedHome(), {platform: 'linux'});
    f.spawn = (cmd, args) => {
      f.spawned.push({cmd, args});
      return {kill: () => {}, exited: Promise.resolve(own)};
    };
    assert.strictEqual(await start({passThrough: []}, f), said, `a runtime ending with ${own}`);
    assert.strictEqual(f.spawned.length, 1);
  }
});

test('a runtime that ends within its stop\'s bound is not killed', async () => {
  const f = io(installedHome(), {platform: 'linux'});
  f.ownKillMs = 200;
  let finish = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    const child = {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGTERM') setImmediate(() => finish(143)); }, exited: new Promise((r) => { finish = r; })};
    setImmediate(() => f.signal('SIGTERM'));
    return child;
  };
  await start({passThrough: []}, f);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(f.killed, ['SIGTERM']);
});

// (the bound is read before the runtime is spawned, never in the signal
// handler: by then an upgrade may have swapped <home>/app, and a require
// there would load the other release's file)
test('the bound of a runtime\'s own stop is read before the runtime is spawned', async () => {
  const f = io(installedHome(), {platform: 'linux'});
  const readAt = [];
  Object.defineProperty(f, 'ownKillMs', {get: () => { readAt.push(f.spawned.length); return 50; }});
  let finish = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    const child = {kill: (sig) => { f.killed.push(sig); if (sig === 'SIGKILL') finish(137); }, exited: new Promise((r) => { finish = r; })};
    setImmediate(() => f.signal('SIGTERM'));
    return child;
  };
  await start({passThrough: []}, f);
  assert.deepStrictEqual(f.killed, ['SIGTERM', 'SIGKILL']);
  assert.ok(readAt.length > 0 && readAt.every((n) => n === 0), `read with ${JSON.stringify(readAt)} spawned`);
});

test('on Windows the forwarded signal is the stop: no bound is armed, nothing is killed past it', async () => {
  const f = io(installedHome(), {platform: 'win32'});
  f.ownKillMs = 20;
  let finish = null;
  f.spawn = (cmd, args) => {
    f.spawned.push({cmd, args});
    const child = {kill: (sig) => { f.killed.push(sig); setTimeout(() => finish(1), 100); }, exited: new Promise((r) => { finish = r; })};
    setImmediate(() => f.signal('SIGINT'));
    return child;
  };
  await start({passThrough: []}, f);
  assert.deepStrictEqual(f.killed, ['SIGINT']);
  assert.ok(!/did not end within/.test(f.err), f.err);
});

test('the bound of a runtime\'s own stop: the longest call and the drain\'s margin, then the shared runtime\'s kill grace', () => {
  const d = require('../lib/daemon');
  assert.strictEqual(require('../lib/start').ownKillMs(), d.stopDrainBoundMs() + require('../lib/start').SESSION_KILL_MS);
});

test('start loads every installed module whose credential is stored, one --loadModule each; one without says how to add it', async () => {
  const home = installedHome({other: true});
  bindOther(home);
  const both = io(home);
  assert.strictEqual(await start({passThrough: []}, both), 0, both.err);
  const args = both.spawned[0].args;
  assert.deepStrictEqual(args.filter((a, i) => args[i - 1] === '--loadModule').map((d) => path.relative(path.join(home, 'module-store'), path.dirname(d))),
    [path.join('@countinghouse', 'ch-pack-ci-failure-triage'), path.join('@countinghouse', 'ch-pack-other')]);
  assert.deepStrictEqual(Object.keys(both.spawned[0].remoteCredentials.modules).sort(), [ACCESS, OTHER]);
  const one = io(installedHome({other: true}));
  await start({passThrough: []}, one);
  assert.strictEqual(one.spawned[0].args.filter((a) => a === '--loadModule').length, 1);
  assert.match(one.err, /not loading ch-pack-other: it needs a credential \(OTHER_TOKEN, sent to https:\/\/api\.other\.example\): run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-pack-other`/);
});

// By module (#413 section 5.2; L2a): a top-level module two packs record is
// loaded once, with one --partDir for each part of its closure; run.json
// begins with nothing stopped.
test('a top-level module two packs record is loaded once; each part of its closure gets one --partDir; run.json starts with nothing stopped', async () => {
  const home = installedHome();
  const {editHome} = require('./store-helpers');
  editHome(home, (r) => ({...r, packs: {...r.packs, twin: {from: {release: '1.0.0'}, modules: {...r.packs['ci-failure-triage'].modules}}}}));
  const {setPackCredentials} = require('./store-helpers');
  setPackCredentials(home, {'ci-failure-triage': ['COUNTINGHOUSE_GITHUB_TOKEN', 'GITHUB_TOKEN'], twin: ['GITHUB_TOKEN']});
  let run = null;
  const f = io(home, {env: {GITHUB_TOKEN: 'a'}});
  // this start's own ch-local (this record names none, so it is no other's)
  const self = '7.7.7';
  f.selfVersion = self;
  const spawn = f.spawn;
  f.spawn = (...a) => {
    const runs = path.join(home, 'run');
    for (const d of fs.readdirSync(runs)) { try { run = JSON.parse(fs.readFileSync(path.join(runs, d, 'run.json'), 'utf8')); } catch (e) { /* the daemon's */ } }
    return spawn(...a);
  };
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const args = f.spawned[0].args;
  const named = (flag) => args.filter((a, i) => args[i - 1] === flag).map((d) => path.relative(path.join(home, 'module-store'), path.dirname(d)));
  assert.deepStrictEqual(named('--loadModule'), [path.join('@countinghouse', 'ch-pack-ci-failure-triage')]);
  assert.deepStrictEqual(named('--partDir'), [path.join('@countinghouse', 'ch-access-github')]);
  assert.strictEqual(f.err.split('\n').filter((l) => /^ch-local: loading /.test(l)).length, 1);
  assert.deepStrictEqual(run.stopped, {});
  // its own ch-local, for status to name a client still on another one (L1b-1)
  assert.strictEqual(run.chLocal, '7.7.7');
});

// the high review of L2a, 3: a start older than the record (a daemon or
// binary from before an upgrade) judges it by none of its own pins
test('a start the home was upgraded under is started by the record, not by its own pins', async () => {
  const home = installedHome();
  const {editHome} = require('./store-helpers');
  // the home's ch-local (its record's) is 9.9.9, this process 0.1.0: stale
  editHome(home, (r) => ({...r, release: {version: '9.9.9', security: null}, runtime: {versions: {...r.runtime.versions, '@countinghouse/ch-local': '9.9.9'}}}));
  const f = io(home);
  f.selfVersion = '0.1.0';
  // this start's own pins name none of the record's versions
  const {ALLOWLIST} = require('../lib/allowlist');
  f.release = {...ALLOWLIST, packs: {'ci-failure-triage': {packages: [SCENARIO, '@countinghouse/ch-access-github'], credentials: ['GITHUB_TOKEN']}}, pins: {}};
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  const args = f.spawned[0].args;
  assert.strictEqual(args.filter((a) => a === '--loadModule').length, 1, f.err);
  assert.ok(!/this release pins/.test(f.err), f.err);
  // (a running runtime takes it at a restart: the client's, or the shared one's: A5)
  assert.match(f.err, /ch-local in this home is now 9\.9\.9 \(upgraded\); restart your client to use it/);
});

// the medium review of the high round, 1: a record older than this
// ch-local (an upgrade not yet installed) is judged by this release's pins
test('a record of another release under the home\'s own ch-local is judged by this release\'s pins', async () => {
  const home = installedHome();
  const {editHome} = require('./store-helpers');
  editHome(home, (r) => ({...r, release: {version: '0.0.1', security: null}}));
  const f = io(home);
  const {ALLOWLIST} = require('../lib/allowlist');
  f.release = {...ALLOWLIST, packs: {'ci-failure-triage': {packages: [SCENARIO, '@countinghouse/ch-access-github'], credentials: ['GITHUB_TOKEN']}}, pins: {}};
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.strictEqual(f.spawned[0].args.filter((a) => a === '--loadModule').length, 0, f.err);
  assert.match(f.err, /this release pins no version of it; run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local install` again/);
  // (this process is not the home's own ch-local: its own launcher, the home
  // named: on POSIX as the variable before the command, on Windows in words
  // beside it)
  assert.match(f.err, process.platform === 'win32'
    ? /this home's record is not this ch-local's release; run `node "[^"]+" install --pack ci-failure-triage` \(with COUNTINGHOUSE_HOME set to "[^"]+"\) to bring the home to /
    : /this home's record is not this ch-local's release; run `(?:COUNTINGHOUSE_HOME="[^"]+" )?node "[^"]+" install --pack ci-failure-triage` to bring the home to /);
});

test('every start of an unreleased install says so in one stderr line', async () => {
  const f = io(installedHome({unreleased: true}));
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.strictEqual(f.err.split('\n').filter((l) => /unreleased/.test(l)).length, 1);
  const g = io(installedHome());
  await start({passThrough: []}, g);
  assert.ok(!/unreleased/.test(g.err));
});

test('the CLI takes add-pack, remove-pack, status and install --unreleased-pins', async () => {
  const home = tmp('ch-local-cli-');
  const run = async (argv) => { const f = io(home); return {code: await main(argv, f), f}; };
  let r = await run(['add-pack', 'nope', '--from', '/x']);
  assert.strictEqual(r.code, 2); assert.match(r.f.err, /"nope" is not in this ch-local release's allowlist/);
  r = await run(['remove-pack', 'nope']);
  assert.strictEqual(r.code, 1); assert.match(r.f.err, /"nope" is not installed/);
  r = await run(['status']);
  assert.strictEqual(r.code, 1); assert.match(r.f.out, /nothing is installed/);
  r = await run(['install', '--pack', 'ci-failure-triage', '--from', '/x', '--unreleased-pins', path.join(home, 'missing.json')]);
  assert.strictEqual(r.code, 2); assert.match(r.f.err, /--unreleased-pins is for development: set CH_LOCAL_DEV=1/);
  for (const bad of [['add-pack'], ['remove-pack'], ['status', 'x'], ['add-pack', 'a', 'b']]) assert.strictEqual((await run(bad)).code, 2, bad.join(' '));
});

// On Windows enforce needs a countinghouse with #195 (lib/sandbox-support.js:
// its lib/fs-broker/virtual-drive.js). With an older one start keeps #17's
// behaviour: audit, said, and an explicit enforce refused before anything
// starts. With one that has it, Windows is like every platform.
const withWindowsEnforce = (home) => {
  const f = path.join(home, 'app', 'node_modules', 'countinghouse', 'lib', 'fs-broker', 'virtual-drive.js');
  fs.mkdirSync(path.dirname(f), {recursive: true});
  fs.writeFileSync(f, 'module.exports = {};\n');
};
const sandboxOf = (args) => args.filter((a, i, all) => a === '--moduleSandbox' || all[i - 1] === '--moduleSandbox');

test('on Windows with a runtime older than countinghouse#195: audit, said; an explicit enforce refused, starting nothing', async () => {
  const home = installedHome();
  const f = io(home, {platform: 'win32'});
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.deepStrictEqual(sandboxOf(f.spawned[0].args), ['--moduleSandbox', 'audit']);
  windowsLine(f.err);
  for (const passThrough of [['--moduleSandbox', 'enforce'], ['--moduleSandbox=enforce']]) {
    const g = io(home, {platform: 'win32'});
    assert.notStrictEqual(await start({passThrough}, g), 0);
    assert.strictEqual(g.spawned.length, 0, 'nothing started');
    assert.match(g.err, /--moduleSandbox enforce needs a countinghouse that runs it on Windows .*issues\/195\), and the installed one is older: run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local upgrade`, or use --moduleSandbox audit until then\./);
  }
  const off = io(home, {platform: 'win32'});
  assert.notStrictEqual(await start({passThrough: ['--moduleSandbox', 'off']}, off), 0);
  assert.match(off.err, /with the installed countinghouse a pack runs under audit on Windows/);
  // a stored enforce is read, and audit runs
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {moduleSandbox: 'enforce'}}));
  const w = io(home, {platform: 'win32'});
  assert.strictEqual(await start({passThrough: []}, w), 0, w.err);
  assert.deepStrictEqual(sandboxOf(w.spawned[0].args), ['--moduleSandbox', 'audit']);
});

test('on Windows with a runtime that has countinghouse#195: enforce by default, an explicit enforce passed, a stored audit honoured', async () => {
  const home = installedHome();
  withWindowsEnforce(home);
  const f = io(home, {platform: 'win32'});
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.deepStrictEqual(sandboxOf(f.spawned[0].args), ['--moduleSandbox', 'enforce']);
  assert.doesNotMatch(f.err, /cannot run --moduleSandbox enforce/);
  const g = io(home, {platform: 'win32'});
  assert.strictEqual(await start({passThrough: ['--moduleSandbox', 'enforce']}, g), 0, g.err);
  assert.deepStrictEqual(sandboxOf(g.spawned[0].args), ['--moduleSandbox', 'enforce'], 'once, as passed');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {moduleSandbox: 'audit'}}));
  const h = io(home, {platform: 'win32'});
  assert.strictEqual(await start({passThrough: []}, h), 0, h.err);
  assert.deepStrictEqual(sandboxOf(h.spawned[0].args), ['--moduleSandbox', 'audit']);
});

test('a stored moduleSandbox audit reaches the runtime once', async () => {
  const home = installedHome();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {moduleSandbox: 'audit'}}));
  const f = io(home, {platform: 'linux'});
  assert.strictEqual(await start({passThrough: []}, f), 0, f.err);
  assert.deepStrictEqual(sandboxOf(f.spawned[0].args), ['--moduleSandbox', 'audit']);
});

// The maintainer's decision: under audit, countinghouse refuses a pack's
// file writes outside its own area; reads are allowed and logged. A process,
// a thread or native code a pack starts is reported, not stopped: only
// enforce confines it. Start says so, once, whenever the runtime runs under
// audit.
// the Windows line, as sent: its upgrade command whole at the end; its words
// whole unless the test's home is long enough to fit it to the cut ("…")
// (at a home so long the command alone takes the cut, only the command is
// sent: the 1.1 row on fitNotice's tail)
const windowsLine = (err) => {
  const line = err.split('\n').find((l) => /^ch-local: (this countinghouse is |`)/.test(l) && /upgrade` installs one that can$/.test(l));
  assert.ok(line != null, err);
  if (!/…/.test(line) && !/^ch-local: `/.test(line)) assert.ok(line.startsWith('ch-local: this countinghouse is older than countinghouse#195: it cannot enforce the sandbox on Windows, so it runs audit; '), line);
};
const AUDIT_TEXT = /^ch-local: under audit, countinghouse logs what a pack reads and refuses its file writes outside its own area; it does not stop a module that starts a process, a thread or native code: enforce refuses those$/gm;
test('audit, passed, stored or forced on Windows, says what it watches and that it refuses writes outside the pack\'s area, once', async () => {
  const count = (f) => (f.err.match(AUDIT_TEXT) || []).length;
  const home = installedHome();
  const passed = io(home, {platform: 'linux'});
  assert.strictEqual(await start({passThrough: ['--moduleSandbox', 'audit']}, passed), 0, passed.err);
  assert.strictEqual(count(passed), 1, passed.err);
  // (one notice, within the runtime's 200-character cut: the final pass, L2)
  assert.ok(require('./notice-length').atRealisticHome(passed.err.match(AUDIT_TEXT)[0].replace(/^ch-local: /, '')) <= 200);
  const enforce = io(home, {platform: 'linux'});
  assert.strictEqual(await start({passThrough: []}, enforce), 0, enforce.err);
  assert.strictEqual(count(enforce), 0, 'never under enforce');
  const windows = io(home, {platform: 'win32'});
  assert.strictEqual(await start({passThrough: []}, windows), 0, windows.err);
  assert.strictEqual(count(windows), 1, `in WINDOWS_AUDIT, and not twice: ${windows.err}`);
  // (whole at a typical home's launcher; this test's home, with no launcher,
  // names the npx form with its home, so the explanation is cut before it)
  windowsLine(windows.err);
  // (at a user's home: the npx form's home as long as a typical one)
  // (said whole; measured as told: one fitted to the cut, "…" before its
  // command, as sent)
  const atHome = (l) => { const t = require('../lib/command-line').fitHeld(l.replace(/^ch-local: /, '')); return /…/.test(t) ? [...t].length : require('./notice-length').atRealisticHome(t.replace(/COUNTINGHOUSE_HOME="[^"]*"/g, 'COUNTINGHOUSE_HOME="/home/alexandra/.countinghouse"')); };
  for (const l of windows.err.split('\n').filter((x) => /countinghouse#195|under audit/.test(x))) assert.ok(atHome(l) <= 200, `${atHome(l)}: ${l}`);
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {moduleSandbox: 'audit'}}));
  const stored = io(home, {platform: 'linux'});
  assert.strictEqual(await start({passThrough: []}, stored), 0, stored.err);
  assert.strictEqual(count(stored), 1, stored.err);
});
