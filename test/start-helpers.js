'use strict';
// What the start tests share: an installed home (installedHome), and an io
// that records what start would spawn (io).
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const {storeModule, writeHome} = require('./store-helpers');
const credentialStore = require('../lib/credential-store');

const ACCESS = '@countinghouse/ch-access-github';
const VAR = 'COUNTINGHOUSE_GITHUB_TOKEN';
const GH_ORIGIN = 'https://api.githubcopilot.com';
// the value a test home's binding holds (no real token's shape)
const STORED = 'test-stored-value-1';
const OTHER = '@countinghouse/ch-pack-other';
const OTHER_ORIGIN = 'https://api.other.example';
const OTHER_REMOTE = {name: 'other', url: `${OTHER_ORIGIN}/mcp/`, credential: 'OTHER_TOKEN', tools: ['search']};
const bindOther = (home, value = 'test-stored-value-2') => credentialStore.bind(home, OTHER, 'OTHER_TOKEN', {origin: OTHER_ORIGIN, source: 'stored', value}, {held: require('./store-helpers').FIXTURE_HELD});

// (every remote names the tools its key is given for -- step 3)
const GITHUB_TOOLS = ['actions_list', 'get_job_logs', 'list_commits'];
const GITHUB = {name: 'github', transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/',
  credential: {env: 'COUNTINGHOUSE_GITHUB_TOKEN', fallbackEnv: 'GITHUB_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: GITHUB_TOOLS};
const SCENARIO = '@countinghouse/ch-pack-ci-failure-triage';
// the binding a start's file gives ch-access-github's key: its slot with the endpoint and tools GITHUB declares (never a
// bare slot -- step 3)
const GIVEN_1 = {slot: 'COUNTINGHOUSE_CREDENTIAL_1', url: 'https://api.githubcopilot.com/mcp/', headers: {}, tools: GITHUB_TOOLS};

// A home with ci-failure-triage installed: its modules in the module store,
// modules.json, and the runtime in the app.
// bound: the value stored for ch-access-github's credential, to its
// declared origin (null: none stored); boundTo: another origin to bind it to
function installedHome({remotes = [GITHUB], unreleased = false, other = false, bound = STORED, boundTo = GH_ORIGIN} = {}) {
  const home = tmp('ch-local-start-');
  const app = path.join(home, 'app', 'node_modules', 'countinghouse');
  fs.mkdirSync(app, {recursive: true});
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({name: 'countinghouse', version: '1.0.0'}));
  storeModule(home, SCENARIO, '1.0.0', {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns']}});
  storeModule(home, '@countinghouse/ch-access-github', '1.0.0', {countinghouse: {role: 'part', remotes}});
  if (other) storeModule(home, '@countinghouse/ch-pack-other', '1.0.0', {countinghouse: {role: 'scenario', remotes: [OTHER_REMOTE]}});
  writeHome(home, {
    'ci-failure-triage': {[SCENARIO]: '1.0.0', '@countinghouse/ch-access-github': '1.0.0'},
    ...(other ? {other: {'@countinghouse/ch-pack-other': '1.0.0'}} : {})
  }, {unreleased, credentials: {'ci-failure-triage': ['COUNTINGHOUSE_GITHUB_TOKEN', 'GITHUB_TOKEN'], ...(other ? {other: ['OTHER_TOKEN']} : {})}});
  // a credential is the module's own, bound in the store (#413 section 6.3)
  if (bound != null) credentialStore.bind(home, ACCESS, VAR, {origin: boundTo, source: 'stored', value: bound}, {held: require('./store-helpers').FIXTURE_HELD});
  return home;
}

// A working directory inside a repository whose .git/config names origin.
function repo(origin) {
  const top = tmp('ch-local-repo-');
  fs.mkdirSync(path.join(top, '.git'));
  fs.writeFileSync(path.join(top, '.git', 'config'), origin == null ? '[core]\n\tbare = false\n' : `[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/other/thing.git\n[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  fs.mkdirSync(path.join(top, 'src', 'deep'), {recursive: true});
  return path.join(top, 'src', 'deep');
}

// platform: this host's unless a test asks for another (the sandbox option
// differs on win32, as the settings' default does: countinghouse#195).
function io(home, {env = {GITHUB_TOKEN: 'secret'}, origin = 'https://github.com/octo/widgets.git', exit = 0, cwd, platform = process.platform} = {}) {
  const f = fakeIo({env: {...env, COUNTINGHOUSE_HOME: home}, homedir: '/nowhere'});
  f.platform = platform;
  // (Windows simulated on another OS: the home's DACL as a private one, since
  // there is no PowerShell here to read it; on Windows the real one is read)
  if (platform === 'win32' && process.platform !== 'win32') {
    const ME = 'S-1-5-21-1-2-3-1001';
    f.winAcl = {fileAcl: () => ({user: ME, owner: ME, otherAces: false, reader: 'directory', rules: [{sid: ME, rights: 2032127, type: 'Allow', inheritOnly: false}]})};
  }
  f.pid = 4242;
  f.hostname = 'box-1';
  f.cwd = cwd !== undefined ? cwd : repo(origin);
  f.spawned = [];
  f.killed = [];
  f.exits = [];
  f.signal = null;
  f.trapSignals = (handler, signals) => { f.signal = handler; f.trapped = signals; return () => { f.signal = null; }; };
  f.exit = (code) => { f.exits.push(code); };
  f.alive = (pid) => pid === 4242 || pid === 7;
  void path;
  // What the runtime would see when it starts: its args, its environment, the
  // config directory's files (by relative path) and the remote credentials.
  f.spawn = (cmd, args, {env: childEnv, detached, output = null} = {}) => {
    f.detached = detached;
    f.output = output;
    const dir = args[args.indexOf('--deviceConfigPath') + 1];
    const config = {};
    const walk = (d, rel) => { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else config[r] = JSON.parse(fs.readFileSync(path.join(d, e.name), 'utf8')); } };
    if (fs.existsSync(dir)) walk(dir, '');
    const rc = args[args.indexOf('--remoteCredentials') + 1];
    // the held-back file, as the runtime would read it, and its mode
    // (A-firstrun d1)
    const hb = args.includes('--heldBackFile') ? args[args.indexOf('--heldBackFile') + 1] : null;
    const heldBack = hb != null ? {path: hb, doc: JSON.parse(fs.readFileSync(hb, 'utf8')), mode: fs.lstatSync(hb).mode & 0o777, file: fs.lstatSync(hb).isFile()} : null;
    f.spawned.push({cmd, args, env: childEnv, config, remoteCredentials: JSON.parse(fs.readFileSync(rc, 'utf8')), heldBack});
    // A real spawn is synchronous: signals arrive once start holds the child.
    return {kill: (sig) => f.killed.push(sig), exited: Promise.resolve().then(() => { if (f.duringRun) f.duringRun(); return exit; })};
  };
  return f;
}
const valueOf = (args, flag) => args[args.indexOf(flag) + 1];
const ghAnswers = (answer) => async (cmd, args) => (cmd === 'gh' ? answer : {status: 0, stdout: '', stderr: ''});
// a session runtime's environment is the allowlist only (no GITHUB_TOKEN):
// its token comes from gh, here logged in
const ghLoggedIn = (f) => { f.exec = async(cmd) => (cmd === 'gh' ? {status: 0, stdout: `gho_${'example'.repeat(3)}\n`} : {status: 0, stdout: ''}); return f; };
const withExec = (f, exec) => { f.exec = async (cmd, args, opts) => { f.execs.push({cmd, args, opts}); return exec(cmd, args, opts); }; return f; };

module.exports = {ACCESS, VAR, GH_ORIGIN, STORED, OTHER, bindOther, GITHUB, SCENARIO, GIVEN_1, installedHome,
  io, valueOf, ghAnswers, ghLoggedIn, withExec};
