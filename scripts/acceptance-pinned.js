#!/usr/bin/env node
'use strict';
// The pinned set's acceptance (docs/development/acceptance.md, "The pinned
// set"): both packs installed in one home, each module at the release's pin,
// and each pack's scenario answering through the runtime, by hand before a
// release. It runs in two ways:
//
// - The script check: every package built from its main, as
//   scripts/dogfood.js builds pack 1, pack 2's repositories added; installed
//   under CH_LOCAL_DEV=1 with --unreleased-pins. It proves this script, not a
//   release: with development pins only the pack named takes them, and a
//   module two packs record at different versions is active at the highest
//   (lib/install-plan.js), so what it checks is not what a released home
//   does. Its output and report say so on every line that could be read as a
//   result.
//
// In two homes, each then checked the same way:
// - fresh: pack 1 installed, then pack 2 added (add-pack), at the
//   development pins;
// - upgraded: ch-local --from-version (default 1.0.1) installed from npm with
//   pack 1, as a user installs it (npx), automatic upgrades turned on at a
//   terminal, then upgraded by that release's own automatic upgrade (its
//   lib/auto-apply.js, loaded from the home and the path checked) to this
//   checkout published as the next minor; the registry and the signing trust
//   are stood in (test/fake-registry.js, a test root: the output says so),
//   each package keeping the identity the release pins name; pack 2
//   installed at the release's pins by the home's own code
//   (scripts/acceptance-home-driver.js); automatic upgrades left on.
// The checks, on each:
//   1. both packs installed, as above;
//   2. stores a generated token for each server (GitHub, Sentry, Linear),
//      piped on standard input, and sets pack 2's two settings at a
//      pseudo-terminal, answered y (test/pty-answer.py);
//   3. checks the home's record (modules.json): each module of both packs
//      active at its pin, each pack recording it at its pin, and a module both
//      packs hold (the shared steps) at one version;
//   4. starts the server as a client does, its servers' origins sent to
//      local stand-ins (CH_LOCAL_REMOTE_MAP, COUNTINGHOUSE_ACCEPTANCE=1), on
//      Linux under strace;
//   5. calls ci_failure_triage (pack 1, against its recorded GitHub answers)
//      and sentry_to_linear (pack 2: one issue created, the other's comment
//      held by the new store's first day), and the usage report;
//   6. after the server exits: no connection left the machine, each token is
//      in no file but the credential store, the usage records are mapped;
//      uninstall is refused through a pipe and leaves nothing at a terminal.
//
//   node scripts/acceptance-pinned.js --src <dir of clones> [--clone <repo>=<path>]...
//                                     [--ref <repo>=<ref>]... [--from-version <x.y.z>]
//                                     [--report <file>]
//
// The tokens go only to the stand-ins, which refuse any other value. The only
// network calls are the npm registry's (the runtime's dependencies, and the
// upgraded home's first install) and, for repositories without a clone, git
// clone from GitHub.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const dogfood = require('./dogfood');
const acc = require('./acceptance');
const {pack2World, ORG} = require('./acceptance-pack2');

const PACK1 = 'ci-failure-triage';
const PACK2 = 'sentry-to-linear';
const SOURCES = [...dogfood.SOURCES, ...['ch-pack-sentry-to-linear', 'ch-access-sentry', 'ch-access-linear', 'ch-step-issue-report'].map((r) => [r, 'origin/main'])];
const SERVERS = {
  github: {origin: 'https://api.githubcopilot.com', module: 'ch-access-github'},
  sentry: {origin: 'https://mcp.sentry.dev', module: 'ch-access-sentry'},
  linear: {origin: 'https://mcp.linear.app', module: 'ch-access-linear'}
};
const RECORDED_REPO = 'mchen6/countinghouse';
// the release a user's home starts from, upgraded (--from-version)
const FROM_VERSION = '1.0.1';
const HOUR = 3600e3;
const driverMark = require('./acceptance-home-driver').MARK;
const SCRIPT_CHECK = 'script check, not the gate: development pins, under which only the pack named takes them and a module two packs record at different versions is active at the highest; a released home installs exactly its pins';

// The home's record against the pins: each module of each pack (packs:
// {pack: [module]}) active at its pin and recorded at it by that pack, no
// module a pack's list does not hold, and each module two packs hold at one
// version. -> {problems: [text], shared: {module: version}}
function pinnedSet({record, pins, packs}) {
  const problems = [];
  const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const holders = new Map();
  for (const [pack, list] of Object.entries(packs)) {
    const rp = has(record.packs, pack) ? record.packs[pack] : null;
    if (rp == null) { problems.push(`${pack} is not in the home's record`); continue; }
    for (const m of list) {
      if (!has(pins, m)) { problems.push(`${m} has no pin`); continue; }
      const want = pins[m].version;
      if (!has(rp.modules, m)) { problems.push(`${pack} records no ${m}`); continue; }
      if (!holders.has(m)) holders.set(m, []);
      holders.get(m).push([pack, rp.modules[m]]);
      if (rp.modules[m] !== want) problems.push(`${pack} records ${m} at ${rp.modules[m]}, pinned at ${want}`);
    }
    for (const m of Object.keys(rp.modules || {})) if (!list.includes(m)) problems.push(`${pack} records ${m}, which its list does not hold`);
  }
  const active = new Set();
  for (const list of Object.values(packs)) for (const m of list) active.add(m);
  for (const m of active) {
    if (!has(pins, m) || !holders.has(m)) continue;
    const at = has(record.modules, m) ? record.modules[m].version : null;
    if (at !== pins[m].version) problems.push(`${m} is active at ${at}, pinned at ${pins[m].version}`);
  }
  const shared = {};
  for (const [m, by] of holders) {
    if (by.length < 2) continue;
    const versions = [...new Set(by.map(([, v]) => v))];
    if (versions.length === 1) shared[m] = versions[0];
    else problems.push(`${m} is shared at more than one version: ${by.map(([p, v]) => `${v} (${p})`).join(', ')}`);
  }
  return {problems: [...new Set(problems)], shared};
}

// The gate's mirror of npm (the upgraded home's registry: the one difference
// it needs is ch-local's latest, the RC, which npm moves only after the gate).
// What it serves is npm's packument with exactly two named differences:
// dist-tags.latest (ch-local's only), and each version's dist.tarball with its
// origin, exactly https://registry.npmjs.org/, made the mirror's, the path kept
// (ch-local takes a tarball only from the registry it asked: lib/npm-fetch.js).
// The attestations' URL is left: ch-local builds that path itself.
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const tarballsOf = (doc) => Object.entries(doc != null && doc.versions != null ? doc.versions : {})
  .filter(([, v]) => v != null && v.dist != null && v.dist.tarball !== undefined);
// -> the packument served; throws when a tarball URL's origin isn't exactly npm's (a surprise stops the gate)
function rewritePackument(doc, {latest, mirror}) {
  const out = JSON.parse(JSON.stringify(doc));
  if (latest != null) out['dist-tags'] = {...out['dist-tags'], latest};
  for (const [version, v] of tarballsOf(out)) {
    if (typeof v.dist.tarball !== 'string' || !v.dist.tarball.startsWith(NPM_REGISTRY)) throw new Error(`${doc.name}@${version}'s tarball URL is not on ${NPM_REGISTRY} exactly`);
    v.dist.tarball = mirror + v.dist.tarball.slice(NPM_REGISTRY.length);
  }
  return out;
}
// every path at which a and b differ (JSON values)
function differences(a, b, at = '') {
  if (a === b) return [];
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return [at || '(the whole)'];
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return keys.flatMap((k) => (Object.prototype.hasOwnProperty.call(a, k) && Object.prototype.hasOwnProperty.call(b, k) ? differences(a[k], b[k], `${at}/${k}`) : [`${at}/${k}`]));
}
// What the mirror served against a fresh fetch of npm's: [] when the two named
// differences are the only ones (latest: the RC for ch-local, null for any other).
function packumentDiff({fresh, served, latest, mirror}) {
  const problems = [];
  const copy = JSON.parse(JSON.stringify(served));
  if (latest != null) {
    if (copy['dist-tags'] == null || copy['dist-tags'].latest !== latest) problems.push(`dist-tags.latest is not ${latest}`);
    else copy['dist-tags'].latest = fresh['dist-tags'] != null ? fresh['dist-tags'].latest : undefined;
  }
  const original = new Map(tarballsOf(fresh).map(([version, v]) => [version, v.dist.tarball]));
  for (const [version, url] of original) {
    if (typeof url !== 'string' || !url.startsWith(NPM_REGISTRY)) problems.push(`npm's ${version} tarball URL is not on ${NPM_REGISTRY} exactly`);
  }
  for (const [version, v] of tarballsOf(copy)) {
    const was = original.get(version);
    if (typeof was !== 'string' || !was.startsWith(NPM_REGISTRY)) continue;
    if (v.dist.tarball !== mirror + was.slice(NPM_REGISTRY.length)) problems.push(`${version}'s tarball URL is not npm's with only its origin made the mirror's`);
    else v.dist.tarball = was;
  }
  for (const at of differences(fresh, copy)) problems.push(`differs from npm's at ${at}`);
  return [...new Set(problems)];
}

// The installed ch-local's own code, from the home: never this checkout's.
const installed = (home, file) => path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local', file);

// a child, not waited on synchronously: the stand-in registry answers from this process -> {status, stdout, stderr}
function childRun(cmd, args, {env, cwd, timeout}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, {env, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32'});
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { process.kill(process.platform !== 'win32' ? -p.pid : p.pid, 'SIGTERM'); } catch (e) { /* gone */ } }, timeout);
    p.on('close', (status, signal) => { clearTimeout(timer); resolve({status: status == null ? signal : status, stdout, stderr}); });
  });
}

// the version after `from` that is a minor, not a major: what an automatic upgrade installs
function nextMinor(from) {
  const [major, minor] = from.split('.').map(Number);
  return `${major}.${minor + 1}.0`;
}

// The script check's release, on the stand-in registry (test/fake-registry.js),
// signed under a test root (test/sigstore-fixture.js), as
// test/upgrade-chain-helpers.js publishRelease publishes one: every package of
// the build, the runtime's lockfile, and ch-local itself, this checkout at
// `version` carrying the release's own document, as `latest`. Each package
// keeps the identity this checkout's release pins name for it (a 1.0 home
// judges a moved identity as a change, which no automatic upgrade installs);
// a package they don't pin (pack 2's) gets a stand-in's own. -> {version}
async function publishCheckRelease({reg, root, built, work, version, at}) {
  const provenance = require('../lib/provenance');
  const {packInto, runtimeLockfile} = require('../lib/release');
  const {tarballName} = require('../lib/unpack');
  const {ALLOWLIST} = require('../lib/allowlist');
  const SELF = require('../package.json').name;
  const npmIo = {node: process.execPath, exec: async (cmd, a, {cwd}) => dogfood.run(cmd, a, {cwd})};
  const hex = (b) => crypto.createHash('sha512').update(b).digest('hex');
  const file = JSON.parse(fs.readFileSync(built.pinsFile, 'utf8'));
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'), 'utf8'));
  delete doc.floors;   // (a test release pins its own versions)
  let n = 0;
  const identityOf = (name) => (doc.pins[name] != null
    ? {repository: doc.pins[name].repository, repositoryId: doc.pins[name].repositoryId, ownerId: doc.pins[name].ownerId, workflow: doc.pins[name].workflow}
    : {repository: `mchen6/${name.split('/').pop()}`, repositoryId: 4200000 + (++n), ownerId: doc.self.ownerId, workflow: '.github/workflows/publish.yml'});
  const attest = (name, v, bytes, identity) => reg.attest(name, v, {attestations: [
    {predicateType: provenance.PROVENANCE, bundle: root.provenance(name, v, hex(bytes), identity, at)},
    {predicateType: provenance.PUBLISH, bundle: root.publish(name, v, hex(bytes), at)}]});
  const pins = {};
  for (const [name, pin] of Object.entries(file.pins)) {
    if (name === SELF) continue;
    const bytes = fs.readFileSync(path.join(built.release, tarballName(name, pin.version)));
    const identity = {...identityOf(name), tag: `v${pin.version}`};
    reg.publish(name, pin.version, bytes);
    attest(name, pin.version, bytes, identity);
    pins[name] = {version: pin.version, integrity: pin.integrity, ...identity};
  }
  doc.pins = pins;
  doc.modules = file.modules;
  // ch-local at `version`, packed once to lock the runtime against, then again carrying the document
  const copy = path.join(work, 'self');
  fs.cpSync(path.join(__dirname, '..'), copy, {recursive: true, filter: (src) => !src.split(path.sep).includes('.git')});
  const pkgFile = path.join(copy, 'package.json');
  fs.writeFileSync(pkgFile, JSON.stringify({...JSON.parse(fs.readFileSync(pkgFile, 'utf8')), version}, null, 2) + '\n');
  const rel = path.join(work, 'self-rel');
  fs.mkdirSync(rel);
  const first = await packInto(npmIo, copy, rel);
  fs.copyFileSync(path.join(built.release, tarballName('countinghouse', file.pins.countinghouse.version)), path.join(rel, tarballName('countinghouse', file.pins.countinghouse.version)));
  const lockfile = await runtimeLockfile(npmIo, rel, ALLOWLIST.runtime, {...file.pins, [SELF]: {version: first.version}}, path.join(work, 'self-lock'));
  lockfile.packages['node_modules/countinghouse'].integrity = file.pins.countinghouse.integrity;
  delete lockfile.packages[`node_modules/${SELF}`].integrity;   // (filled in at install from the verified digest)
  doc.runtime.lockfile = lockfile;
  fs.writeFileSync(path.join(copy, 'lib', 'release-pins.json'), JSON.stringify(doc, null, 2) + '\n');
  const out = path.join(work, 'self-tgz');
  fs.mkdirSync(out);
  const packed = await packInto(npmIo, copy, out);
  const selfBytes = fs.readFileSync(path.join(out, packed.filename));
  reg.publish(SELF, packed.version, selfBytes, {latest: true});
  attest(SELF, packed.version, selfBytes, {...doc.self, tag: `v${packed.version}`});
  return {version: packed.version};
}

async function main(argv, io = {stdout: process.stdout, stderr: process.stderr}) {
  const say = (s) => io.stdout.write(s + '\n');
  const tokens = Object.fromEntries(Object.keys(SERVERS).map((s) => [s, `chacc_${crypto.randomBytes(24).toString('hex')}`]));
  const all = Object.values(tokens);
  const redact = (v) => all.reduce((x, t) => x.split(t).join('[the run\'s token]'), String(v));
  const report = {mode: SCRIPT_CHECK, startedAt: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, node: process.version, sources: [], homes: {}, checks: [], timings: {}, ok: false};
  const check = (name, ok, detail) => {
    report.checks.push({name, ok: ok === true, ...(detail != null ? {detail: redact(detail).slice(0, 2000)} : {})});
    say(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail != null ? `: ${redact(detail).slice(0, 500)}` : ''}`);
    return ok;
  };
  const t0 = Date.now();
  const mark = (name) => { report.timings[name] = Date.now() - t0; };
  let reportFile = path.resolve('acceptance-pinned-report.json');
  let from = FROM_VERSION;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--report') { if (argv[i + 1] == null) { io.stderr.write('acceptance-pinned: --report takes a file\n'); return 2; } reportFile = path.resolve(argv[++i]); } else if (argv[i] === '--from-version') {
      if (!/^\d+\.\d+\.\d+$/.test(String(argv[i + 1]))) { io.stderr.write('acceptance-pinned: --from-version takes a released version of ch-local (x.y.z)\n'); return 2; }
      from = argv[++i];
    } else rest.push(argv[i]);
  }
  let args;
  try { args = dogfood.parseArgs(rest, SOURCES); } catch (err) { io.stderr.write(err.message.replace(/scripts\/dogfood\.js/g, 'scripts/acceptance-pinned.js')); return 2; }
  if (args.home != null || args.releaseDir != null) { io.stderr.write('acceptance-pinned: it always uses clean homes of its own; --home and --release-dir are not taken\n'); return 2; }
  const planned = dogfood.planSources(args, SOURCES);
  if (planned.problem != null) { io.stderr.write(`acceptance-pinned: ${planned.problem}\n`); return 1; }
  const refProblem = dogfood.resolveRefs(planned.sources);
  if (refProblem != null) { io.stderr.write(`acceptance-pinned: ${refProblem}\n`); return 1; }
  say(`acceptance-pinned: ${SCRIPT_CHECK}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acc-pinned-'));
  const homes = {fresh: path.join(work, 'home'), upgraded: path.join(work, 'home-upgraded')};
  const node = process.execPath;
  const standIns = {};
  let registry = null;
  let child = null;
  let stderr = '';
  const logs = [];
  report.work = work;
  let finished = null;
  const closeStandIns = async () => { for (const [k, s] of Object.entries(standIns)) { await s.close(); delete standIns[k]; } };
  const finish = (interrupted) => finished || (finished = (async () => {
    if (interrupted != null) check('the run was not interrupted', false, interrupted);
    if (child != null) await acc.stopTree(child);
    await closeStandIns();
    if (registry != null) await registry.close();
    report.finishedAt = new Date().toISOString();
    report.ok = report.checks.length > 0 && report.checks.every((c) => c.ok);
    if (!report.ok && stderr !== '') report.runtimeLog = stderr.split('\n').slice(-400).join('\n');
    try {
      fs.writeFileSync(reportFile, acc.reportText(report, all, [stderr, ...logs]));
      say(`report: ${reportFile} (${report.ok ? 'passed' : 'FAILED'}; ${SCRIPT_CHECK})`);
    } finally {
      try { require('../lib/own-tree').unlockTree(path.join(homes.upgraded, 'own')); } catch (e) { /* the removal says it */ }
      const left = acc.removeTree(work, homes.fresh);
      if (left != null) io.stderr.write(`acceptance-pinned: ${left}\n`);
    }
  })());
  const untrap = acc.trapSignals(() => finish('interrupted by a signal'));
  // A home's variables: launcherEnv's, pack 2's left out too (no credential of
  // this shell's reaches a command); dev: a development install
  // (CH_LOCAL_DEV=1), else none unless a call names it (start's remote map).
  const envOf = (home, {dev}) => (extra = {}) => {
    const e = acc.launcherEnv(home, extra);
    if (!dev && !('CH_LOCAL_DEV' in extra)) delete e.CH_LOCAL_DEV;
    for (const name of require('../lib/packs').packVariables(require('../lib/allowlist').ALLOWLIST, PACK2)) if (!(name in extra)) delete e[name];
    return e;
  };
  const launcherOf = (home, env) => (argv2, opts = {}) => {
    const r = spawnSync(node, [path.join(home, 'bin', 'ch-local.js'), ...argv2], {env: env(), encoding: 'utf8', timeout: 120000, ...opts});
    logs.push(String(r.stdout) + String(r.stderr));
    return r;
  };
  const versionOf = (home) => { try { return JSON.parse(fs.readFileSync(installed(home, 'package.json'), 'utf8')).version; } catch (e) { return null; } };

  // Steps 2-6 on a home that has both packs: tokens, pack 2's settings, the
  // record against the pins, the server and each pack's scenario, and after.
  const checkHome = async (name, home, env, built, packs, {autoOn = false} = {}) => {
    const c = (what, ok, detail) => check(`${name}: ${what}`, ok, detail);
    const launcher = path.join(home, 'bin', 'ch-local.js');
    const launch = launcherOf(home, env);
    for (const [s, {origin, module}] of Object.entries(SERVERS)) {
      const r = launch(['credentials', 'add', module, '--to', origin], {input: `${tokens[s]}\n`, timeout: 30000});
      if (!c(`the run's ${s} token stored for ${module}, piped on standard input`, r.status === 0 && !String(r.stdout + r.stderr).includes(tokens[s]), `exit ${r.status}: ${String(r.stderr).slice(-500)}`)) return false;
    }
    const LA = require(path.join(work, 'src', 'ch-pack-sentry-to-linear', 'testing', 'linear-answers.js'));
    const team = JSON.parse(LA.getTeamAnswer().content[0].text);
    for (const [setting, value] of [['ch-access-sentry.sentryOrg', ORG], ['ch-access-linear.linearTeam', team.key]]) {
      const r = spawnSync('python3', [path.join(__dirname, '..', 'test', 'pty-answer.py'), 'y', `Change ${setting.split('.')[1]} for`, node, launcher, 'settings', 'set', setting, value],
        {env: env(), encoding: 'utf8', timeout: 120000});
      logs.push(String(r.stdout) + String(r.stderr));
      if (!c(`${setting} set at a terminal, its question answered y`, r.status === 0, `exit ${r.status}: ${String(r.stdout + r.stderr).slice(-800)}`)) return false;
    }

    // the record against the pins
    const record = JSON.parse(fs.readFileSync(path.join(home, 'modules.json'), 'utf8'));
    const set = pinnedSet({record, pins: built.pins, packs});
    report.homes[name] = {...(report.homes[name] || {}), shared: set.shared};
    c('every module of both packs is active at its pin, and each pack records it there', set.problems.length === 0, set.problems.join('; '));
    c('the modules both packs hold are at one version', Object.keys(set.shared).length > 0 && set.problems.every((p) => !/shared at more than one/.test(p)), JSON.stringify(set.shared));

    // the server, as a client starts it, every server's origin sent to its stand-in
    const fixtures = path.join(work, 'src', 'ch-pack-ci-failure-triage', 'test', 'fixtures', 'mcp-results');
    const world = pack2World(LA);
    // (each server's tools and credential scheme as its module declares them)
    const remoteOf = (m) => JSON.parse(fs.readFileSync(path.join(work, 'src', m, 'package.json'), 'utf8')).countinghouse.remotes[0];
    const toolsOf = (m) => remoteOf(m).tools.map((x) => ({name: x, inputSchema: {type: 'object'}}));
    const schemeOf = (m) => remoteOf(m).credential.scheme;
    standIns.github = await acc.startStandIn({fixtures, tokens: {pack: tokens.github}});
    standIns.sentry = await acc.startStandIn({tokens: {pack: tokens.sentry}, tools: toolsOf('ch-access-sentry'), answer: world.sentry.answer, scheme: schemeOf('ch-access-sentry')});
    standIns.linear = await acc.startStandIn({tokens: {pack: tokens.linear}, tools: toolsOf('ch-access-linear'), answer: world.linear.answer, scheme: schemeOf('ch-access-linear')});
    const map = Object.entries(SERVERS).map(([s, {origin}]) => `${origin}=http://127.0.0.1:${standIns[s].port}`).join(',');
    const repo = path.join(work, `repo-${name}`);
    fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
    fs.writeFileSync(path.join(repo, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${RECORDED_REPO}.git\n`);
    const traceFile = path.join(work, `connects-${name}.trace`);
    const traced = acc.traceCommand({platform: process.platform, node, args: [launcher, 'start', '--stdio'], file: traceFile, env: process.env, has: () => acc.canTrace(node)});
    if (traced.problem != null) { c('on Linux the server runs under strace', false, traced.problem); return false; }
    if (traced.traced) c('on Linux the server runs under strace', true);
    if (traced.waived === true) { report.skipped = [...(report.skipped || []), `${name}: ${acc.TRACE_SKIPPED}`]; say(`SKIP ${name}: ${acc.TRACE_SKIPPED}`); }
    stderr = '';
    const historyFile = path.join(home, 'history.jsonl');
    const historyBefore = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).length : 0;
    child = spawn(traced.command, traced.args, {cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      env: env({CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: map, COUNTINGHOUSE_ACCEPTANCE: '1'})});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.on('exit', (x) => resolve(x)));
    const mcp = acc.session(child);
    const init = await mcp.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name: 'ch-local-acceptance-pinned', version: '1'}});
    if (!c('the server answers initialize', init.result != null, stderr.slice(-2000))) return false;
    mcp.notify('notifications/initialized', {});
    c('the sandbox is enforced', await acc.waitForText(() => stderr, /module sandbox: mode enforce/, 10000), stderr.slice(-1000));
    for (const {origin} of Object.values(SERVERS)) {
      const re = new RegExp(`remote origin mapped: ${origin.replace(/[.]/g, '\\.')} -> http://127\\.0\\.0\\.1:\\d+ \\(acceptance only\\)`);
      c(`${origin} goes to its stand-in, logged as acceptance only`, await acc.waitForText(() => stderr, re, 10000), stderr.slice(-1000));
    }
    let tools = [];
    for (const until = Date.now() + 60000; Date.now() < until;) {
      tools = ((await mcp.request('tools/list', {})).result.tools || []).map((x) => x.name).sort();
      if (tools.includes('ci_failure_triage') && tools.includes('sentry_to_linear')) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    mark(`${name}: listed`);
    c('tools/list holds both packs\' tools', tools.includes('ci_failure_triage') && tools.includes('sentry_to_linear'), JSON.stringify(tools));

    // each pack's scenario
    const receiptOf = (called) => (called.result != null && called.result._meta != null ? called.result._meta['countinghouse/receipt'] : null);
    const triage = await mcp.request('tools/call', {name: 'ci_failure_triage', arguments: {repo: RECORDED_REPO}});
    mark(`${name}: pack1`);
    const tr = triage.result || {};
    c('ci_failure_triage answers with summary and coverage', tr.isError !== true && tr.structuredContent != null && typeof tr.structuredContent.summary === 'string' && tr.structuredContent.coverage != null,
      `${JSON.stringify(triage).slice(0, 1200)}\n--- runtime stderr ---\n${stderr.split('\n').filter((l) => /ready|composition|loaded|error|refused/i.test(l)).slice(-25).join('\n')}`);
    c('ci_failure_triage\'s receipt counts its calls to github, marked as the stand-in\'s', acc.standInReceipt(receiptOf(triage)), JSON.stringify(receiptOf(triage)));

    const s2l = await mcp.request('tools/call', {name: 'sentry_to_linear', arguments: {projects: ['acme-api']}});
    mark(`${name}: pack2`);
    const got = s2l.result != null ? s2l.result.structuredContent : null;
    const saves = standIns.linear.state.calls.filter((x) => x === 'save_issue' || x === 'save_comment');
    c('sentry_to_linear creates the new issue, and holds the matched issue\'s comment (the store\'s first day)',
      s2l.result != null && s2l.result.isError !== true && got != null &&
      JSON.stringify((got.written || []).map((w) => [w.shortId, w.kind])) === '[["ACME-API-1","create"]]' &&
      JSON.stringify((got.failed || []).map((f) => [f.shortId, f.kind, f.cap])) === '[["ACME-API-2","comment","storeYoung"]]' &&
      JSON.stringify(saves) === '["save_issue"]' && world.linear.issues.length === 2 && world.linear.comments.length === 0,
      `${JSON.stringify(s2l).slice(0, 1500)}\n--- linear calls --- ${JSON.stringify(standIns.linear.state.calls)}\n--- runtime stderr ---\n${stderr.split('\n').filter((l) => /error|refused|composition/i.test(l)).slice(-25).join('\n')}`);
    const r2 = receiptOf(s2l);
    c('sentry_to_linear\'s receipt counts its calls to sentry and linear, marked as the stand-ins\'',
      // (the receipt names the servers in the order they were first called)
      r2 != null && r2.calls > 0 && Array.isArray(r2.servers) && JSON.stringify([...r2.servers].sort()) === '["linear","sentry"]' &&
      Array.isArray(r2.standIn) && JSON.stringify([...r2.standIn].sort()) === '["linear","sentry"]', JSON.stringify(r2));
    c('every stand-in saw only its own token, and answered every call',
      Object.values(standIns).every((s) => s.state.refused === 0 && s.state.unexpected.length === 0),
      JSON.stringify(Object.fromEntries(Object.entries(standIns).map(([k, s]) => [k, {refused: s.state.refused, unexpected: s.state.unexpected}]))));

    const usage = await mcp.request('tools/call', {name: 'countinghouse_usage_report', arguments: {}});
    const u = usage.result && usage.result.structuredContent ? usage.result.structuredContent : null;
    c('the usage report counts every server call as the stand-ins\', and none as a real one',
      u != null && u.totals.serverCalls === 0 && u.standIn != null && JSON.stringify(Object.keys(u.standIn.servers).sort()) === '["github","linear","sentry"]' &&
      receiptOf(triage) != null && r2 != null && u.standIn.serverCalls === receiptOf(triage).calls + r2.calls, JSON.stringify(u != null ? {totals: u.totals, standIn: u.standIn} : usage).slice(0, 1500));

    // after the server
    child.stdin.end();
    const code2 = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 30000))]);
    c('the server exits when the client closes stdin', code2 !== 'timeout', String(code2));
    if (code2 !== 'timeout') child = null;
    if (traced.traced && code2 === 'timeout') c('no connection of the server left the machine (strace, every process)', false, 'the server did not exit, so its trace is not whole');
    else if (traced.traced) {
      const seen = acc.outboundOf(fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '');
      c('the trace saw the server reach every stand-in', Object.values(standIns).every((s) => seen.loopback.some((a) => a.endsWith(`:${s.port}`))), `${seen.loopback.length} loopback connections`);
      c('no connection of the server left the machine (strace, every process)', seen.away.length === 0, seen.away.join(', '));
    }
    await closeStandIns();
    if (autoOn) {
      // A home with automatic upgrades on, started as this run must start it
      // (the stand-in map): start's own check is held by the development
      // override the map is (lib/upgrade.js devOverride), so it reaches no
      // registry, and the trace above allows no destination for it. Said, from
      // the home's own history, whichever way it went.
      const settings = require('../lib/settings').readSettings(require('../lib/home').layout(env(), os.homedir));
      const during = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).slice(historyBefore).map((l) => JSON.parse(l)) : [];
      const checks = during.filter((e) => e.by === 'auto-upgrade' && e.change === 'upgrade check');
      const held = checks.length > 0 && checks.every((e) => /development override is set \((CH_LOCAL_DEV|CH_LOCAL_REMOTE_MAP)\)/.test(String(e.notice)));
      const said = checks.length === 0 ? 'start\'s automatic check was not due, so it made none' : held ? `start's automatic check was held by the stand-in map's development override: ${checks[0].notice}` : JSON.stringify(checks);
      report.homes[name] = {...(report.homes[name] || {}), startAutoCheck: said};
      say(`${name}: start ran with automatic upgrades on; ${said}`);
      c('start ran with automatic upgrades on, and its own check reached no registry', require('../lib/settings').valueOf(settings, 'autoUpgrade') === true && (checks.length === 0 || held), said);
    }
    for (const [s, t] of Object.entries(tokens)) {
      const leaks = acc.filesContaining(home, t);
      c(`the ${s} token is in no file under the home but the credential store`, leaks.length === 1 && leaks[0] === path.join('credentials', 'credentials.json'), leaks.join(', '));
    }
    const usageDir = path.join(home, 'store', 'usage');
    const usageFiles = fs.existsSync(usageDir) ? fs.readdirSync(usageDir, {recursive: true}).filter((f) => String(f).endsWith('.jsonl')) : [];
    const records = usageFiles.flatMap((f) => fs.readFileSync(path.join(usageDir, String(f)), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const serverRecords = records.filter((r) => r.server != null && r.bytesIn !== undefined);
    c('every server-call usage record is marked mapped, for all three servers',
      serverRecords.length > 0 && serverRecords.every((r) => r.mapped === true) && JSON.stringify([...new Set(serverRecords.map((r) => r.server))].sort()) === '["github","linear","sentry"]',
      `${serverRecords.length} records: ${JSON.stringify([...new Set(serverRecords.map((r) => r.server))])}`);

    const piped = launch(['uninstall'], {input: 'yes\n', timeout: 60000});
    c('a piped uninstall is refused, the home kept', piped.status === 2 && /uninstall is confirmed at a terminal/.test(piped.stderr) && fs.existsSync(home), `${piped.status} ${String(piped.stderr).slice(-500)}`);
    const atTerminal = `const b = require(${JSON.stringify(installed(home, 'bin/ch-local.js'))}); const io = b.realIo();
      Object.defineProperty(io, 'interactive', {get: () => true}); io.ask = async () => 'yes';
      b.main(['uninstall'], io).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 1; });`;
    const un = spawnSync(node, ['-e', atTerminal], {env: env(), encoding: 'utf8', timeout: 60000});
    c('uninstall at a terminal leaves nothing', un.status === 0 && !fs.existsSync(home), `${un.status} ${String(un.stderr).slice(-500)}`);
    return true;
  };

  // The upgraded home: ch-local <from> from npm, as a user installs it, turned
  // to automatic upgrades at a terminal, then upgraded by its own auto-apply
  // (loaded from the home, never this checkout) to this checkout published as
  // the next minor on the stand-in registry; pack 2 installed at the
  // release's pins, then checkHome, automatic upgrades still on.
  const upgradedHome = async (built, packs) => {
    const home = homes.upgraded;
    const env = envOf(home, {dev: false});
    const launch = launcherOf(home, env);
    const npx = path.join(path.dirname(node), process.platform === 'win32' ? 'npx.cmd' : 'npx');
    const got = await childRun(npx, ['--yes', `@countinghouse/ch-local@${from}`, 'install', '--pack', PACK1],
      {env: env({npm_config_cache: path.join(work, 'npm-cache')}), cwd: work, timeout: 300000});
    logs.push(got.stdout + got.stderr);
    if (!check(`upgraded: ch-local ${from} installs ${PACK1} from npm, as a user runs it`, got.status === 0 && versionOf(home) === from,
      `exit ${got.status}, installed ${versionOf(home)}: ${String(got.stdout + got.stderr).slice(-1500)}`)) return false;
    mark('upgraded: installed');
    const on = spawnSync('python3', [path.join(__dirname, '..', 'test', 'pty-answer.py'), 'y', 'Loosen autoUpgrade', node, path.join(home, 'bin', 'ch-local.js'), 'upgrade', '--auto', 'on'],
      {env: env(), encoding: 'utf8', timeout: 120000});
    logs.push(String(on.stdout) + String(on.stderr));
    if (!check(`upgraded: ch-local ${from} turns automatic upgrades on at a terminal, its question answered y`, on.status === 0 && /automatic upgrades are on/.test(on.stdout),
      `exit ${on.status}: ${String(on.stdout + on.stderr).slice(-800)}`)) return false;

    const {fakeRegistry} = require('../test/fake-registry');
    const {testRoot} = require('../test/sigstore-fixture');
    registry = await fakeRegistry();
    const root = testRoot();
    const T0 = Date.now();
    const to = nextMinor(from);
    const published = await publishCheckRelease({reg: registry, root, built, work, version: to, at: new Date(T0 - 100 * HOUR)});
    const stoodIn = `ch-local ${from} installed from npm, then upgraded by its own automatic upgrade to this checkout published as ${published.version}; registry and trust stood in: a local registry serving this build, signed under a test root`;
    report.homes.upgraded = {from, to: published.version, stoodIn};
    say(`upgraded: ${stoodIn}`);
    const drive = async (cfg) => {
      const cfgFile = path.join(work, `driver-${cfg.what}.json`);
      fs.writeFileSync(cfgFile, JSON.stringify({code: installed(home, ''), registry: registry.url, trustedRoot: root.trustedRoot, npmKeys: root.npmKeys, ...cfg}));
      const r = await childRun(node, [path.join(__dirname, 'acceptance-home-driver.js'), cfgFile], {env: env(), cwd: work, timeout: 300000});
      logs.push(r.stdout + r.stderr);
      const line = r.stdout.split('\n').filter((l) => l.startsWith(driverMark)).pop();
      return line != null ? JSON.parse(line.slice(driverMark.length)) : {error: `no answer (exit ${r.status}): ${String(r.stderr).slice(-1500)}`};
    };
    const want = fs.realpathSync.native(installed(home, 'lib/auto-apply.js'));
    const applied = await drive({what: 'auto-apply', nows: [T0, T0 + 73 * HOUR]});
    check(`upgraded: the automatic upgrade ran is the home's own (${from}'s), loaded from <home>/app, not this checkout`,
      applied.loaded === want && !applied.loaded.startsWith(fs.realpathSync.native(path.join(__dirname, '..')) + path.sep), JSON.stringify({loaded: applied.loaded, want, error: applied.error}));
    const outcomes = (applied.results || []).map((r) => r.outcome);
    if (!check(`upgraded: ${from}'s automatic upgrade waits when it first sees ${published.version}, and installs it 73 hours later`,
      JSON.stringify(outcomes) === '["waiting","installed"]' && versionOf(home) === published.version, JSON.stringify({results: applied.results, error: applied.error, installed: versionOf(home)}))) return false;
    mark('upgraded: upgraded');
    const added = await drive({what: 'install', pack: PACK2});
    if (!check(`upgraded: ${PACK2} installs from the release (its pins), by the home's own code`, added.error == null && JSON.stringify(added.results) === '[0]' && added.loaded === fs.realpathSync.native(installed(home, 'lib/install.js')),
      JSON.stringify(added).slice(0, 1500))) return false;
    return checkHome('upgraded', home, env, built, packs, {autoOn: true});
  };

  const run = async () => {
    const built = await dogfood.buildRelease(planned.sources, work, say);
    if (built.problem != null) { check('build from tarballs', false, built.problem); return 1; }
    const allow = require('../lib/allowlist').ALLOWLIST;
    const packs = {[PACK1]: allow.packs[PACK1].modules, [PACK2]: allow.packs[PACK2].modules};
    const missing = [...new Set([...packs[PACK1], ...packs[PACK2]])].filter((m) => built.pins[m] == null);
    if (!check('build from tarballs: every module of both packs', missing.length === 0, `the build has no ${missing.join(', ')}`)) return 1;
    report.sources = planned.sources.map((s) => ({repo: s.repo, ref: s.ref, commit: s.commit}));
    report.versions = Object.fromEntries(Object.entries(built.pins).map(([n, p]) => [n, p.version]));
    mark('built');

    // the fresh home: pack 1, then pack 2 added, both at the development pins
    const home = homes.fresh;
    const env = envOf(home, {dev: true});
    const installIo = {env: env(), node, version: process.version, platform: process.platform, homedir: os.homedir,
      alive: require('../lib/run-liveness').processAlive, hostname: os.hostname(),
      stdout: {write: () => {}}, stderr: io.stderr, exec: async (cmd, a, {cwd}) => dogfood.run(cmd, a, {cwd}),
      fetch: async () => { throw new Error('acceptance-pinned: install makes no network call of its own'); }};
    const code = await require('../lib/install').install({pack: PACK1, from: built.release, unreleasedPins: built.pinsFile}, installIo);
    if (check(`fresh: install ${PACK1} into a clean home`, code === 0, `exit ${code}`)) {
      const added = launcherOf(home, env)(['add-pack', PACK2, '--from', built.release, '--unreleased-pins', built.pinsFile]);
      if (check(`fresh: add-pack ${PACK2}`, added.status === 0, `exit ${added.status}: ${String(added.stdout + added.stderr).slice(-1500)}`)) {
        mark('fresh: installed');
        await checkHome('fresh', home, env, built, packs);
      }
    }
    await upgradedHome(built, packs);
    return report.checks.every((c) => c.ok) ? 0 : 1;
  };
  let code = 1;
  try {
    code = await run();
  } catch (err) {
    check('the run completed', false, err.stack || err.message);
    code = 1;
  } finally {
    untrap();
    await finish();
  }
  return code === 0 && !report.ok ? 1 : code;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`acceptance-pinned: ${err.message}\n`); process.exitCode = 1; });
}

module.exports = {main, pinnedSet, rewritePackument, packumentDiff, NPM_REGISTRY, SOURCES, SERVERS, SCRIPT_CHECK, PACK1, PACK2};
