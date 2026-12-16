'use strict';
// The upgrade chain's helpers (test/upgrade-chain.test.js): a whole release
// built by the release's own tools from a ch-local tree, published to the
// fake registry (test/fake-registry.js) with its provenance under the test
// root (test/sigstore-fixture.js); a home installed from it, as npx would; and
// an upgrade run by the home's OWN installed ch-local. Nothing here reaches
// the network but npm itself, and the test runs npm offline against a primed
// cache (CH_CHAIN_NPM_CACHE): a CH_CHAIN_PRIME=1 run of the test itself fills it, online.
//
// Each release carries its own lib/release-pins.json, as a published one does,
// and each tree's code is required only from a directory no earlier require
// has read: lib/allowlist.js parses that file when it is first required.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const h = require('./upgrade-helpers');
const provenance = require('../lib/provenance');
const {fakeRegistry} = require('./fake-registry');
const {testRoot} = require('./sigstore-fixture');

const SELF = '@countinghouse/ch-local';
const hex = (b) => crypto.createHash('sha512').update(b).digest('hex');
const sri = (b) => `sha512-${crypto.createHash('sha512').update(b).digest('base64')}`;

// the io a person's terminal gives: realIo with scripted answers to ask(), and a fetch that reaches the fake registry only
// (127.0.0.1): any other host is a failure of the test, never a request
// (answers given: a terminal, io.interactive as lib/upgrade.js reads it; none: no terminal)
function chainIo(env, answers = null) {
  const io = h.realIo(env);
  io.interactive = answers != null;
  answers = answers || [];
  io.asked = [];
  io.ask = async (q) => { io.asked.push(q); return answers.length > 0 ? answers.shift() : ''; };
  io.fetch = (u, o) => {
    if (new URL(u).hostname !== '127.0.0.1') throw new Error(`the chain test reached ${new URL(u).hostname}: only the fake registry is allowed`);
    return globalThis.fetch(u, o);
  };
  return io;
}

// what each registry holds, kept here (the fake registry serves; this says who published what): per registry, each
// package's identity BY NAME, so it is the same in every release (one that moved would be an identity change, which
// blocks an automatic upgrade and is a leg of its own), and each name@version's integrity
const state = new WeakMap();
const of = (reg) => { if (!state.has(reg)) state.set(reg, {identities: new Map(), bytes: new Map()}); return state.get(reg); };
function identityFor(reg, name) {
  const ids = of(reg).identities;
  if (!ids.has(name)) ids.set(name, {repository: `mchen6/${name.split('/').pop()}`, repositoryId: 4100000 + ids.size + 1, ownerId: 1168741, workflow: '.github/workflows/publish.yml'});
  return ids.get(name);
}

// Publish `code` (a ch-local tree at its own version) as a release: its
// tarballs by releaseFor (the tree, the smoke fixture pack, the runtime),
// pins with identities, the runtime lockfile, the module descriptions; that
// document written into a copy of the tree and ch-local packed again from it,
// so its tarball carries its own release. edit(doc) changes the document
// before it is packed (a held addition, a lie). -> {version, doc, selfTgz}
// signedAs: the identity ch-local's own certificate names (by default the document's self)
async function publishRelease({reg, root, code, work, runtimeTgz, io, at, edit = null, lie = null, signedAs = null}) {
  const rel = await h.releaseFor(code, io, path.join(work, 'rel'), runtimeTgz);
  const built = JSON.parse(fs.readFileSync(rel.pinsFile, 'utf8'));
  const {tarballName} = require(path.join(code, 'lib', 'install'));
  const doc = JSON.parse(fs.readFileSync(path.join(code, 'lib', 'release-pins.json'), 'utf8'));
  delete doc.floors;   // (a test release pins its own versions: the shipped floors are the shipped release's)
  // (and is no security fix unless a row's edit makes it one: the shipped security line is the shipped release's)
  doc.release = Object.assign({}, doc.release, {security: null});
  doc.packs = JSON.parse(JSON.stringify(rel.allow.packs));
  doc.modules = JSON.parse(JSON.stringify(built.modules));
  doc.pins = {};
  const attest = (name, v, bytes, identity) => reg.attest(name, v, {attestations: [
    {predicateType: provenance.PROVENANCE, bundle: root.provenance(name, v, lie === name ? hex(Buffer.from('other')) : hex(bytes), identity, at)},
    {predicateType: provenance.PUBLISH, bundle: root.publish(name, v, hex(bytes), at)}]});
  for (const [name, pin] of Object.entries(built.pins)) {
    if (name === SELF) continue;
    const bytes = fs.readFileSync(path.join(rel.from, tarballName(name, pin.version)));
    // (a package both releases pin at one version is published once, as npm would hold it)
    const key = `${name}@${pin.version}`;
    const was = of(reg).bytes.get(key);
    if (was != null && was !== pin.integrity) throw new Error(`${key} is published already with other bytes: a changed package takes a new version`);
    const identity = Object.assign({}, identityFor(reg, name), {tag: `v${pin.version}`});
    if (was == null) {
      reg.publish(name, pin.version, bytes);
      attest(name, pin.version, bytes, identity);
      of(reg).bytes.set(key, pin.integrity);
    }
    doc.pins[name] = Object.assign({version: pin.version, integrity: pin.integrity}, identity);
  }
  const lockfile = JSON.parse(JSON.stringify(built.runtimeLockfile));
  lockfile.packages['node_modules/countinghouse'].integrity = built.pins.countinghouse.integrity;
  delete lockfile.packages[`node_modules/${SELF}`].integrity;   // (filled in at install from the verified digest)
  doc.runtime.lockfile = lockfile;
  if (edit != null) edit(doc);
  // (ch-local packed again from a copy carrying its release: npm pack of the tree as the release's publish workflow packs it)
  const copy = path.join(work, 'self');
  fs.cpSync(code, copy, {recursive: true, filter: (src) => !src.split(path.sep).includes('.git')});
  fs.writeFileSync(path.join(copy, 'lib', 'release-pins.json'), JSON.stringify(doc, null, 2) + '\n');
  const out = path.join(work, 'self-tgz'); fs.mkdirSync(out);
  const {packInto} = require(path.join(code, 'lib', 'release'));
  const packed = await packInto(io, copy, out);
  const selfTgz = path.join(out, packed.filename);
  const selfBytes = fs.readFileSync(selfTgz);
  reg.publish(SELF, packed.version, selfBytes, {latest: true});
  attest(SELF, packed.version, selfBytes, Object.assign({}, signedAs || doc.self, {tag: `v${packed.version}`}));
  return {version: packed.version, doc, selfTgz, selfIntegrity: sri(selfBytes)};
}

// A fresh install from the registry, as `npx @countinghouse/ch-local@<v> install --pack smoke` runs it: the published tarball
// unpacked into a directory of its own, its own install() required from there, then its own offerAuto() as bin/ch-local.js
// runs it after an install --pack (a 1.0 release asks at a terminal; this tree gives its notice).
async function installFromRegistry({selfTgz, work, io, fromNpm}) {
  const dir = path.join(work, `npx-${path.basename(selfTgz, '.tgz')}`);
  fs.mkdirSync(dir, {recursive: true});
  // (Windows: its own tar.exe, as test/upgrade-helpers.js runs it, never a POSIX tar a shell's PATH may put first)
  const x = spawnSync(h.TAR, ['-xzf', selfTgz, '-C', dir]);
  if (x.status !== 0) throw new Error(`could not unpack ${selfTgz}: ${x.error || x.stderr}`);
  const code = path.join(dir, 'package');
  const status = await require(path.join(code, 'lib', 'install')).install({pack: 'smoke'}, io, undefined, fromNpm);
  if (status !== 0) throw new Error(`the install from the registry failed (${status}): ${io.err.slice(-4000)}`);
  await require(path.join(code, 'lib', 'upgrade')).offerAuto(io);
  return code;
}

// `ch-local upgrade` (or `upgrade --auto on|off` with opts.auto), run by the home's own installed ch-local (its code and its
// release document).
const homeCode = (home) => path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local');
// A home's own code, loaded fresh at each call: an upgrade swaps <home>/app in place, so the same paths name another
// release's code, and Node's require cache would hand back the release loaded before the swap (it did: the default-on
// leg's first run checked with 1.0.0's code after the upgrade to this tree).
function homeRequire(home, rel) {
  const under = [home, fs.realpathSync.native(home)].map((d) => d + path.sep);
  for (const k of Object.keys(require.cache)) if (under.some((d) => k.startsWith(d))) delete require.cache[k];
  return require(path.join(homeCode(home), rel));
}
function upgradeFromHome(home, io, fromNpm, opts = {}) {
  return homeRequire(home, 'lib/upgrade').upgrade(opts, io, fromNpm);
}

// `upgrade --apply-auto`'s work, by the home's own installed ch-local, at the clock `now` (the child takes no test
// argument by design: the registry and the root reach it here only, in this process)
function autoApplyFromHome(home, io, fromNpm, now) {
  return homeRequire(home, 'lib/auto-apply').autoApply({io, now, fromNpm});
}

// start's automatic check, by the home's own installed ch-local, at the clock `now`; the child it would run
// (`upgrade --apply-auto`) recorded, never run. -> {r, said, runs}
async function autoCheckFromHome(home, env, now) {
  const said = [];
  const runs = [];
  const io = Object.assign(chainIo(env), {pid: process.pid, exec: async (cmd, args) => { runs.push(args); return {status: 0, stdout: ''}; }});
  const where = homeRequire(home, 'lib/home').layout(env);
  const r = await require(path.join(homeCode(home), 'lib', 'auto-upgrade')).autoCheck({where, io, say: (x) => said.push(x), host: 'chain', now});
  return {r, said, runs};
}

// A command of the home's own ch-local, as its user types it. -> {status, out}
function command(home, env, args, input = '') {
  const p = spawnSync(process.execPath, [path.join(home, 'bin', 'ch-local.js'), ...args], {env: {...env, COUNTINGHOUSE_HOME: home}, input, encoding: 'utf8', timeout: 300000});
  return {status: p.status, out: `${p.stdout}\n${p.stderr}${p.error != null ? `\n${p.error}` : ''}`};
}

// start's automatic check by the home's own code, as autoCheckFromHome, with the child it runs: a process of its own, by
// the command the check gives (test/apply-auto-preload.js gives it the clock and the registry). Both clocks go on by
// themselves, `ahead` ms before the real one, so the child's times are later than the check's, as on a user's machine.
// during(): run while the child waits for the registry's first answer. -> {r, said, children: [{args, status, out}]}
async function checkFromHome(home, env, {reg, root}, ahead, during = null) {
  const dir = fs.mkdtempSync(path.join(path.dirname(home), 'check-'));
  const file = path.join(dir, 'given.json');
  const held = during == null ? {} : {reached: path.join(dir, 'reached'), go: path.join(dir, 'go')};
  // (by the kernel's real path, as the installed launcher names its code: on Windows a temporary folder may be given by a
  // short name, and another name is another module to Node)
  const lib = path.join(fs.realpathSync.native(homeCode(home)), 'lib');
  fs.writeFileSync(file, JSON.stringify({lib, ahead, registry: reg.url, trustedRoot: root.trustedRoot, npmKeys: root.npmKeys, ...held}));
  const said = [];
  const children = [];
  // (never spawnSync: the fake registry answers from this process)
  const exec = async (cmd, args, opts) => {
    const npm = Object.fromEntries(Object.entries(npmEnv()).filter(([k]) => /^npm_config_/i.test(k)));
    const child = spawn(cmd, ['--require', require.resolve('./apply-auto-preload'), ...args], {...opts, env: {...opts.env, ...npm, CH_CHAIN_APPLY: file}, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    if (during != null) {
      try {
        const ended = closed.then(() => true, () => true);
        while (!fs.existsSync(held.reached)) {
          if (await Promise.race([ended, new Promise((r) => setTimeout(r, 100))]) === true) throw new Error(`the check ended without asking the registry: ${stdout}\n${stderr}`);
        }
        await during();
      } catch (err) {
        // (the child ended before the test goes on to take its home away)
        child.kill('SIGKILL');
        await closed.catch(() => {});
        throw err;
      }
      fs.writeFileSync(held.go, '');
    }
    const status = await closed;
    children.push({args, status, out: `${stdout}\n${stderr}`});
    return {status, stdout, stderr};
  };
  const io = Object.assign(chainIo(env), {pid: process.pid, exec});
  const where = homeRequire(home, 'lib/home').layout(env);
  const r = await require(path.join(homeCode(home), 'lib', 'auto-upgrade')).autoCheck({where, io, say: (x) => said.push(x), host: 'chain', now: Date.now() + ahead});
  return {r, said, children};
}

// The shared path, as scripts/shared-acceptance.js runs it: the shim built from this checkout and put in the home, run by
// a client named claude with a client's session variables, in a repository outside the run's folder. -> {mcp, client,
// stop}: stop ends the client's tree and the daemon (which outlives the shim by design), on every path. Several on one
// home: stopSessions.
// (no shimFile: the shim the home's own install put there)
async function sharedSession(home, env, {shimFile = null} = {}) {
  const sa = require('../scripts/shared-acceptance');
  const installed = shimFile != null ? sa.installShim(home, shimFile) : path.join(home, 'shim', SHIM_EXE);
  const harness = sa.claudeHarness(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-chain-client-')));
  const repo = fs.mkdtempSync(path.join(sa.clientRepoRoot(), 'ch-chain-repo-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const client = spawn(harness.claude, [harness.script, installed, home], {cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    env: Object.assign({}, env, {COUNTINGHOUSE_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: harness.config, CLAUDE_PROJECT_DIR: repo})});
  let stderr = '';
  client.stderr.setEncoding('utf8');
  client.stderr.on('data', (d) => { stderr = (stderr + d).slice(-100000); });
  const exited = new Promise((r) => client.once('exit', (code, signal) => r({code, signal})));
  const end = async () => {
    try { if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(client.pid)]); else process.kill(-client.pid, 'SIGTERM'); } catch (e) { /* gone */ }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10000))]);
  };
  // (after what ran in them is gone; a folder still held is said, never thrown over the test's own result)
  const remove = () => { for (const d of [repo, path.dirname(harness.claude)]) sa.removeRunFolder(d, {say: (line) => process.stderr.write(`${line}\n`)}); };
  // Whether the shared runtime serves this session, by what shared-acceptance.js goes by: a live daemon running it (its
  // process; on Windows the pipe daemon.json names), and no runtime of the session's own under the client. A list that
  // can't be read, or a process without its command line, is asked for again, and in the end is a no. -> null, or what
  // was seen instead
  const notShared = async () => {
    let seen = '';
    for (let i = 0; i < 5; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1000));
      const pid = sa.daemonPid(home);
      const tree = sa.treeOf(client.pid);
      const under = pid != null ? sa.treeOf(pid) : null;
      let pipe = null;
      if (process.platform === 'win32') { try { pipe = JSON.parse(fs.readFileSync(path.join(home, 'run', 'daemon', 'daemon.json'), 'utf8')).socket; } catch (e) { pipe = null; } }
      const serves = under != null && under.some((p) => p.pid === pid) && (process.platform === 'win32'
        ? typeof pipe === 'string' && /^\\\\\.\\pipe\\countinghouse-[0-9a-f]+$/.test(pipe)
        : under.some((p) => /framework\.js\b.*\s--sessionSocket\s/.test(p.args)));
      if (serves && tree != null && tree.length > 1 && tree.every((p) => p.args !== '' && !/\s--own-runtime\b/.test(p.args))) return null;
      const short = (rows) => (rows == null ? 'not read' : rows.map((p) => `${p.pid} ${p.args.slice(0, 160)}`).join('; '));
      seen = `the client's processes: ${short(tree)}\nthe daemon's (${pid}): ${short(under)}${process.platform === 'win32' ? `\nits pipe: ${pipe}` : ''}`;
    }
    return seen;
  };
  const s = {mcp: sa.session(client), client, end, remove, stderr: () => stderr, daemonPid: () => sa.daemonPid(home), notShared};
  s.stop = () => stopSessions(home, [s]);
  return s;
}
// The name of the folder a home stands in, when it is one this file made (world's mkdtemp: its prefix and six characters),
// or null: what names it on a command line is this run's, and any other name may be anyone's
const RUN_FOLDER = 'ch-upgrade-chain-';
function ownRunFolder(home) {
  const name = path.basename(path.dirname(home));
  return name.startsWith(RUN_FOLDER) && /^[A-Za-z0-9]{6}$/.test(name.slice(RUN_FOLDER.length)) ? name : null;
}
// Every client first: one still open starts a daemon again when the last is stopped. Then the daemon daemon.json names, and
// whatever else names this run's own folder: a daemon just started is in no record until it listens.
async function stopSessions(home, sessions) {
  const sa = require('../scripts/shared-acceptance');
  for (const s of sessions) await s.end();
  await sa.stopDaemon(home);
  const mine = ownRunFolder(home);
  if (mine == null) process.stderr.write(`${home} stands in no run folder of this file's: only its recorded runtime was stopped\n`);
  // (a list that can't be read says nothing of what is left: asked for again, each time up to its own 30 s on Windows)
  let unread = 0;
  let left = [];
  for (let i = 0; mine != null && i < 20 && unread < 3; i++) {
    const rows = sa.processes();
    if (rows == null) unread += 1;
    else {
      left = rows.filter((p) => p.pid !== process.pid && p.args.includes(mine));
      if (left.length === 0) break;
      for (const p of left) { try { process.kill(p.pid, i < 10 ? 'SIGTERM' : 'SIGKILL'); } catch (e) { /* gone */ } }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (unread >= 3) process.stderr.write(`the process list could not be read ${unread} times: something may still run on ${home}\n`);
  else if (left.length > 0) process.stderr.write(`still running on ${home} after it was stopped: ${left.map((p) => `${p.pid} ${p.args.slice(0, 160)}`).join('; ')}\n`);
  for (const s of sessions) s.remove();
}

// the shim binary, built once per run from this checkout (cargo build --release --locked), or the problem
let shimBuilt = null;
function shim() {
  if (shimBuilt == null) shimBuilt = require('../scripts/shared-acceptance').buildShim();
  return shimBuilt;
}

// A package as a release pins it: {name, pin, file}. `tree` is that release's own code, so the version and the integrity
// are the ones it shipped with; npm gives the tarball (while priming from the network, else from the primed cache), and
// any other bytes, or none, fail the test.
const SHIM_EXE = process.platform === 'win32' ? 'ch-shim.exe' : 'ch-shim';
const SHIM_PACKAGE = `@countinghouse/ch-shim-${process.platform}-${process.arch}`;
function releasedPackage(tree, name, work) {
  const pin = JSON.parse(fs.readFileSync(path.join(tree, 'lib', 'release-pins.json'), 'utf8')).pins[name];
  if (pin == null) throw new Error(`that release pins no ${name}`);
  const dir = fs.mkdtempSync(path.join(work, 'released-'));
  const what = `${name}@${pin.version}`;
  const p = spawnSync(process.execPath, [require('../lib/npm').npmCli(), 'pack', what, '--ignore-scripts', '--pack-destination', dir], {cwd: dir, encoding: 'utf8', timeout: 300000});
  const [tgz] = fs.readdirSync(dir).filter((f) => f.endsWith('.tgz'));
  if (p.status !== 0 || tgz == null) throw new Error(`npm gave no ${what} (${process.env.CH_CHAIN_PRIME === '1' ? 'from the registry' : 'from the primed cache'}): ${String(p.stderr || p.error).slice(-2000)}`);
  const file = path.join(dir, tgz);
  const got = sri(fs.readFileSync(file));
  if (got !== pin.integrity) throw new Error(`${what} is not the tarball that release pins: ${got}`);
  return {name, pin, file};
}
// The shim built from this checkout as a package of its own at `version`, packed by npm. -> the tarball's path
function builtShim(file, version, work) {
  const dir = fs.mkdtempSync(path.join(work, 'shim-built-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.copyFileSync(file, path.join(dir, 'bin', SHIM_EXE));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: SHIM_PACKAGE, version, files: ['bin'], os: [process.platform], cpu: [process.arch]}));
  const p = spawnSync(process.execPath, [require('../lib/npm').npmCli(), 'pack', '--ignore-scripts', '--offline', '--pack-destination', dir], {cwd: dir, encoding: 'utf8'});
  const [tgz] = fs.readdirSync(dir).filter((f) => f.endsWith('.tgz'));
  if (p.status !== 0 || tgz == null) throw new Error(`the shim could not be packed: ${p.stderr}`);
  return path.join(dir, tgz);
}
// A shim's tarball on the fake registry, its provenance signed by the test root. -> the pin a release carries for it
function publishShim({reg, root}, {name, pin, file}, version, at) {
  const bytes = fs.readFileSync(file);
  const identity = {repository: pin.repository, repositoryId: pin.repositoryId, ownerId: pin.ownerId, workflow: pin.workflow, tag: `shim-v${version}`};
  reg.publish(name, version, bytes);
  reg.attest(name, version, {attestations: [
    {predicateType: provenance.PROVENANCE, bundle: root.provenance(name, version, hex(bytes), identity, at)},
    {predicateType: provenance.PUBLISH, bundle: root.publish(name, version, hex(bytes), at)}]});
  return Object.assign({version, integrity: sri(bytes)}, identity);
}

const fromNpmOf = (reg, root) => ({registry: reg.url, trust: provenance.trustMaterial(root.trustedRoot, root.npmKeys)});
const tmpWork = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// npm through the environment every npm the chain runs reads: the primed cache (CH_CHAIN_NPM_CACHE), offline unless
// priming (CH_CHAIN_PRIME=1)
function npmEnv() {
  const env = {...process.env, npm_config_cache: process.env.CH_CHAIN_NPM_CACHE, npm_config_update_notifier: 'false'};
  // (offline, and any network attempt refused at a closed local port, so a test that reached the network would fail, not pass)
  if (process.env.CH_CHAIN_PRIME === '1') delete env.npm_config_offline;
  else Object.assign(env, {npm_config_offline: 'true', npm_config_proxy: 'http://127.0.0.1:9', npm_config_https_proxy: 'http://127.0.0.1:9'});
  return env;
}

// a world: the fake registry and the test root, and a work folder (named by prefix) removed on every path; the chain
// test's and scripts/capture-home.js --released's
async function world(fn, prefix = RUN_FOLDER) {
  const work = tmpWork(prefix);
  const reg = await fakeRegistry();
  const root = testRoot();
  const saved = {...process.env};
  // (priming really online: an offline the shell exported is taken away, not left in place)
  if (process.env.CH_CHAIN_PRIME === '1') delete process.env.npm_config_offline;
  Object.assign(process.env, npmEnv());
  try {
    return await fn({work, reg, root, fromNpm: fromNpmOf(reg, root)});
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await reg.close();
    h.removeTree(work, [path.join(work, 'home', 'own')]);
  }
}

// A tree's smoke step that asks a remote, with the key stored for it, and answers what the remote does
const KEYED = {module: 'ch-step-smoke', origin: 'https://api.extra.invalid'};
function askRemote(tree) {
  addCredential(tree);
  fs.writeFileSync(path.join(tree, 'test', 'fixtures', 'smoke', 'ch-step-smoke', 'handlers', 'shoutService', 'shout.js'), [
    '\'use strict\';',
    'module.exports = async (input, ctx) => {',
    '  const r = await ctx.call(\'remote:extra/search\', {text: String(input.text)});',
    '  return {output: {text: r.content[0].text}};',
    '};',
    ''].join('\n'));
  return tree;
}

// A tree's smoke step given a remote with a credential, at a new version: what a release that adds to a pack carries
// (lib/describe-module.js reads it from package.json's countinghouse.remotes)
function addCredential(tree, {variable = 'SMOKE_EXTRA_TOKEN', url = 'https://api.extra.invalid/v1', version = '0.0.2'} = {}) {
  const f = path.join(tree, 'test', 'fixtures', 'smoke', 'ch-step-smoke', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(f, 'utf8'));
  pkg.version = version;
  // (with the tools its key is given for: every remote names them -- step 3)
  pkg.countinghouse = Object.assign({}, pkg.countinghouse, {remotes: [{name: 'extra', url, credential: variable, tools: ['search']}]});
  fs.writeFileSync(f, JSON.stringify(pkg, null, 2) + '\n');
  return tree;
}

// The runtime's tarball at another version, its package.json's only (npm pack, offline): for a leg that needs a runtime
// a release gates by its version (lib/auto-default.js AUTO_FLAG_RUNTIME, the first whose settings tool shows
// --autoUpgrade), from countinghouse master, which has the feature but keeps its last released number until its release
// bump. -> the new tarball's path
function runtimeAt(runtimeTgz, version, work) {
  const dir = path.join(work, `runtime-${version}`);
  fs.mkdirSync(dir, {recursive: true});
  const x = spawnSync(h.TAR, ['-x', '-z', '-f', runtimeTgz, '-C', dir], {encoding: 'utf8'});
  if (x.status !== 0) throw new Error(`the runtime tarball could not be unpacked: ${x.stderr}`);
  h.setVersion(path.join(dir, 'package'), version);
  const p = spawnSync(process.execPath, [require('../lib/npm').npmCli(), 'pack', '--ignore-scripts', '--offline', '--pack-destination', dir], {cwd: path.join(dir, 'package'), encoding: 'utf8'});
  const out = path.join(dir, `countinghouse-${version}.tgz`);
  if (p.status !== 0 || !fs.existsSync(out)) throw new Error(`the runtime could not be packed at ${version}: ${p.stderr}`);
  return out;
}

module.exports = {SELF, chainIo, publishRelease, installFromRegistry, upgradeFromHome, autoApplyFromHome, autoCheckFromHome, command, checkFromHome, KEYED, askRemote, sharedSession, stopSessions, ownRunFolder, shim, SHIM_PACKAGE, releasedPackage, builtShim, publishShim, fromNpmOf, tmpWork, world, homeCode, identityFor, addCredential, runtimeAt};
