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
// - The gate (--rc <version>): the release candidate as npm serves it (its
//   next tag), with its own release pins; nothing built. Every install and
//   upgrade runs with no CH_LOCAL_DEV, as a user's does; only start runs
//   under the stand-in map, and the output says so first. The upgraded home's
//   registry is a local mirror of npm (npmMirror) standing in for the one
//   thing npm does only after the gate, latest moved to the candidate: its
//   packuments differ from npm's in exactly ch-local's dist-tags.latest and
//   each tarball URL's origin, checked against a fresh fetch after the run
//   (packumentDiff); tarballs and attestations are npm's bytes; the trust is
//   the home's own. The stand-ins' fixtures come from each scenario's clone
//   at its pinned tag, the commit its provenance names (cloneProblem).
//
// In three homes, each then checked the same way:
// - fresh: pack 1 installed, its GitHub token stored, then pack 2 added (the
//   script check: add-pack, at the development pins; the gate: npx
//   ch-local@<rc> install --pack, twice), which asks for credentials for
//   Sentry and Linear only, none again for GitHub; each module both packs hold is
//   placed once in the module store;
// - alone: pack 2 only, into a clean home of its own (the script check:
//   install --pack at the development pins; the gate: npx ch-local@<rc>
//   install --pack); GitHub is optional, so it runs first, given a
//   repository, with no GitHub token (no commit checked, GitHub not reached),
//   then the home's credentials add
//   stores one (saying a session on a runtime of its own takes it at its
//   client's next start), the server starts again, and the same run reads
//   the repository's commits through the GitHub stand-in;
// - upgraded: ch-local --from-version (default 1.0.1) installed from npm with
//   pack 1, as a user installs it (npx), automatic upgrades turned on at a
//   terminal, then upgraded by that release's own automatic upgrade (its
//   lib/auto-apply.js, loaded from the home and the path checked) to this
//   release: in the script check, this checkout published as the next minor,
//   the registry and the signing trust stood in (test/fake-registry.js, a
//   test root: the output says so), each package keeping the identity the
//   release pins name, and pack 2 installed at the release's pins by the
//   home's own code (scripts/acceptance-home-driver.js); at the gate, the
//   candidate through the mirror, and pack 2 by install --pack; automatic
//   upgrades left on. Start's own automatic check is held by the stand-in
//   map's development override; the run checks that reason, and says what no
//   run shows (AUTO_LIMIT).
// The checks, on each:
//   1. its packs installed, as above;
//   2. stores a generated token for each server (GitHub, Sentry, Linear) not
//      stored above, piped on standard input, and sets pack 2's two settings at a
//      pseudo-terminal, answered y (test/pty-answer.py);
//   3. checks the home's record (modules.json): each module of its packs
//      active at its pin, each pack recording it at its pin, and a module both
//      packs hold (the shared steps) at one version;
//   4. starts the server as a client does, its servers' origins sent to
//      local stand-ins (CH_LOCAL_REMOTE_MAP, COUNTINGHOUSE_ACCEPTANCE=1), on
//      Linux under strace;
//   5. calls ci_failure_triage (pack 1, against its recorded GitHub answers;
//      not in the alone home) and sentry_to_linear (pack 2: one issue created, the other's comment
//      held by the new store's first day), and the usage report;
//   6. after the server exits: no connection left the machine, each token is
//      in no file but the credential store, the usage records are mapped;
//      uninstall is refused through a pipe and leaves nothing at a terminal.
//
//   node scripts/acceptance-pinned.js --src <dir of clones> [--clone <repo>=<path>]...
//                                     [--ref <repo>=<ref>]... [--from-version <x.y.z>]
//                                     [--report <file>]
//   node scripts/acceptance-pinned.js --rc <version> --src <dir of clones> [--clone <repo>=<path>]...
//                                     [--from-version <x.y.z>] [--report <file>]
//
// The tokens go only to the stand-ins, which refuse any other value. The only
// network calls are the npm registry's (the runtime's dependencies, the
// upgraded home's first install, and at the gate every install, the mirror's
// requests, the fresh packuments and the scenarios' provenance) and, in the
// script check, git clone from GitHub for repositories without a clone.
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
const SELF_NAME = require('../package.json').name;
// what the gate is, said first: which commands run as a user's and which under the stand-in map
const GATE_SPLIT = 'the gate: the release candidate from npm (its next tag) with its own release pins; every install and upgrade runs with no CH_LOCAL_DEV, as a user\'s does; only start runs under the stand-in map (CH_LOCAL_DEV=1, CH_LOCAL_REMOTE_MAP, COUNTINGHOUSE_ACCEPTANCE=1)';
// what no run of this script shows (the upgraded home's start)
const AUTO_LIMIT = 'not shown: a real start\'s automatic check against npm, since the stand-in map the run needs holds it by design';
const driverMark = require('./acceptance-home-driver').MARK;
// what ch-local's credentials add says after an add, for a session on a runtime of its own (as this run's start is)
const OWN_RUNTIME_TAKES = 'A session on a runtime of its own takes it at its client\'s next start';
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
// The modules an output asks a credential for (each ask is "<module> needs a
// credential: in your own terminal run ..."), each once, sorted. -> [module]
function credentialAsks(text) {
  return [...new Set([...String(text).matchAll(/(?:^|[\s;])(@?[a-z0-9][a-z0-9./-]*) needs a credential: in your own terminal run /g)].map((m) => m[1]))].sort();
}

// Each module two packs hold (shared: {module: version}) placed in the store
// once: its one version folder, the version both record. -> [problem text]
function versionFolders({moduleStore, shared}) {
  const problems = [];
  for (const [name, version] of Object.entries(shared)) {
    const dir = path.join(moduleStore, ...name.split('/'));
    let folders = [];
    try { folders = fs.readdirSync(dir, {withFileTypes: true}).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (folders.length !== 1 || folders[0] !== version) problems.push(`${name} is placed in ${folders.length} folders (${folders.join(', ')}), not once at ${version}`);
  }
  return problems;
}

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

// The gate's mirror: a local server in front of npm, the upgraded home's
// registry. A packument is npm's, rewritten (rewritePackument: `self`'s latest
// made `latest`); a tarball or an attestation is passed through as npm's
// bytes, each tarball checked against the integrity its served packument
// gives. -> {url, served: Map(name -> {accept, doc}), problems, close}
async function npmMirror({self, latest, fetchImpl = globalThis.fetch}) {
  const http = require('node:http');
  const served = new Map();
  const integrity = new Map();
  const problems = [];
  let url = null;
  const server = http.createServer(async (req, res) => {
    const send = (status, body, type) => { res.writeHead(status, {'content-type': type, connection: 'close'}); res.end(body); };
    try {
      const accept = req.headers.accept || 'application/json';
      const r = await fetchImpl(NPM_REGISTRY + req.url.slice(1), {headers: {accept}, redirect: 'error'});
      const bytes = Buffer.from(await r.arrayBuffer());
      if (r.status !== 200) return send(r.status, bytes, r.headers.get('content-type') || 'application/octet-stream');
      // (an attestation, as npm's)
      if (req.url.startsWith('/-/')) return send(200, bytes, 'application/json');
      const p = decodeURIComponent(req.url.slice(1));
      const cut = p.indexOf('/-/');
      if (cut >= 0) {
        const name = p.slice(0, cut);
        const file = p.slice(cut + 3);
        const head = `${name.split('/').pop()}-`;
        const key = file.startsWith(head) && file.endsWith('.tgz') ? `${name}@${file.slice(head.length, -'.tgz'.length)}` : null;
        const got = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
        if (key == null || integrity.get(key) !== got) problems.push(`${key || p}: the tarball served does not match the integrity its packument gives`);
        return send(200, bytes, 'application/octet-stream');
      }
      const doc = rewritePackument(JSON.parse(bytes.toString('utf8')), {latest: p === self ? latest : null, mirror: url});
      for (const [v, e] of Object.entries(doc.versions || {})) if (e != null && e.dist != null) integrity.set(`${p}@${v}`, e.dist.integrity);
      served.set(p, {accept, doc});
      return send(200, JSON.stringify(doc), 'application/json');
    } catch (e) {
      problems.push(`${req.url}: ${e.message}`);
      return send(502, 'the mirror could not serve this', 'text/plain');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/`;
  return {url, served, problems, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })};
}

// The stand-ins' sources at the gate. npm's tarballs carry no fixtures, so they
// come from a clone of each pack's scenario at the tag its pin names, checked
// first: the package's provenance (fetched from npm and verified against the
// pin by ch-local's own check) names the repository and the commit it was
// built from; the clone's tag must be that commit, and its origin that
// repository. -> {src} or {problem}
// A clone fit to feed the stand-ins: the provenance's statement names the
// pinned repository at the pinned tag and a commit; the clone's tag is that
// commit and its origin that repository. -> null, or what is wrong
function cloneProblem({dir, name, pin, statement}) {
  const git = (a) => spawnSync('git', ['-C', dir, ...a], {encoding: 'utf8'});
  const dep = (((statement || {}).predicate || {}).buildDefinition || {}).resolvedDependencies;
  const built = Array.isArray(dep) && dep[0] != null ? dep[0] : {};
  const commit = built.digest != null ? built.digest.gitCommit : null;
  if (built.uri !== `git+https://github.com/${pin.repository}@refs/tags/${pin.tag}` || typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    return `${name}@${pin.version}'s provenance does not name ${pin.repository} at ${pin.tag} and a commit`;
  }
  const tagged = git(['rev-parse', '--verify', '--quiet', `refs/tags/${pin.tag}^{commit}`]).stdout.trim();
  if (tagged !== commit) return `${dir}'s tag ${pin.tag} is ${tagged || 'missing'}, not ${commit}, the commit ${name}@${pin.version} was built from (fetch the tags)`;
  const origin = git(['remote', 'get-url', 'origin']).stdout.trim();
  const repo = pin.repository.replace(/[.]/g, '\\.');
  if (!new RegExp(`^(https://github\\.com/|git@github\\.com:)${repo}(\\.git)?$`).test(origin)) return `${dir}'s origin is ${origin || 'unset'}, not ${pin.repository}, the repository the pins name`;
  return null;
}
const SCENARIO_FIXTURES = [['ch-pack-ci-failure-triage', ['test/fixtures/mcp-results']], ['ch-pack-sentry-to-linear', ['testing']]];
async function gateSources({doc, args, work, scenarios = SCENARIO_FIXTURES}) {
  const out = path.join(work, 'gate-src');
  for (const [repo, paths] of scenarios) {
    const name = `@countinghouse/${repo}`;
    const pin = doc.pins[name];
    if (pin == null || typeof pin.tag !== 'string') return {problem: `the release pins no ${name} with a tag`};
    const dir = args.clones[repo] != null ? path.resolve(args.clones[repo]) : args.src != null ? path.join(path.resolve(args.src), repo) : null;
    if (dir == null || !fs.existsSync(path.join(dir, '.git'))) return {problem: `the gate reads ${repo}'s fixtures from a clone of it (--src or --clone), and there is none`};
    let statement;
    try {
      const io = {fetch: globalThis.fetch};
      const att = await require('../lib/npm-fetch').attestations(name, pin.version, io);
      require('../lib/provenance').verifyRelease({name, version: pin.version, pin, attestations: att});
      const prov = att.attestations.find((a) => a.predicateType === require('../lib/provenance').PROVENANCE);
      statement = JSON.parse(Buffer.from(prov.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
    } catch (e) {
      return {problem: `${name}@${pin.version}'s provenance could not be read and checked: ${e.message}`};
    }
    const problem = cloneProblem({dir, name, pin, statement});
    if (problem != null) return {problem};
    const into = path.join(out, repo);
    fs.mkdirSync(into, {recursive: true});
    const archive = spawnSync('git', ['-C', dir, 'archive', '--format=tar', `refs/tags/${pin.tag}^{commit}`, ...paths], {maxBuffer: 256 * 1024 * 1024});
    const x = archive.status === 0 ? spawnSync('tar', ['-x', '-C', into], {input: archive.stdout}) : archive;
    if (x.status !== 0) return {problem: `${repo}'s fixtures could not be read from ${dir} at ${pin.tag}`};
  }
  return {src: {
    fixtures: path.join(out, 'ch-pack-ci-failure-triage', 'test', 'fixtures', 'mcp-results'),
    get LA() { return require(path.join(out, 'ch-pack-sentry-to-linear', 'testing', 'linear-answers.js')); },
    // (each server's declaration as the home installed it: npm's bytes, in the home's store)
    remoteOf: (home, m) => {
      const name = `@countinghouse/${m}`;
      const where = require('../lib/home').layout({...process.env, COUNTINGHOUSE_HOME: home}, os.homedir);
      const record = JSON.parse(fs.readFileSync(where.modulesRecord, 'utf8'));
      const dir = require('../lib/store-paths').versionDir(where, name, record.modules[name].version);
      return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).countinghouse.remotes[0];
    }}};
}

// The installed ch-local's own code, from the home: never this checkout's.
const installed = (home, file) => path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local', file);
// pack 2's scenario's own texts, as the home placed it (its record's version, in the module store): the build's in the
// script check, npm's bytes at the gate
function installedScenario(home) {
  const name = `@countinghouse/ch-pack-${PACK2}`;
  const where = require('../lib/home').layout({...process.env, COUNTINGHOUSE_HOME: home}, os.homedir);
  const record = JSON.parse(fs.readFileSync(where.modulesRecord, 'utf8'));
  return require(path.join(require('../lib/store-paths').versionDir(where, name, record.modules[name].version), 'lib', 'texts.js'));
}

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
  const report = {mode: null, startedAt: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, node: process.version, sources: [], homes: {}, checks: [], timings: {}, ok: false};
  const check = (name, ok, detail) => {
    report.checks.push({name, ok: ok === true, ...(detail != null ? {detail: redact(detail).slice(0, 2000)} : {})});
    say(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail != null ? `: ${redact(detail).slice(0, 500)}` : ''}`);
    return ok;
  };
  const t0 = Date.now();
  const mark = (name) => { report.timings[name] = Date.now() - t0; };
  let reportFile = path.resolve('acceptance-pinned-report.json');
  let from = FROM_VERSION;
  let rc = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--report') { if (argv[i + 1] == null) { io.stderr.write('acceptance-pinned: --report takes a file\n'); return 2; } reportFile = path.resolve(argv[++i]); } else if (argv[i] === '--from-version') {
      if (!/^\d+\.\d+\.\d+$/.test(String(argv[i + 1]))) { io.stderr.write('acceptance-pinned: --from-version takes a released version of ch-local (x.y.z)\n'); return 2; }
      from = argv[++i];
    } else if (argv[i] === '--rc') {
      if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(argv[i + 1]))) { io.stderr.write('acceptance-pinned: --rc takes the release candidate\'s version, as npm\'s next tag has it\n'); return 2; }
      rc = argv[++i];
    } else rest.push(argv[i]);
  }
  let args;
  try { args = dogfood.parseArgs(rest, SOURCES); } catch (err) { io.stderr.write(err.message.replace(/scripts\/dogfood\.js/g, 'scripts/acceptance-pinned.js')); return 2; }
  if (args.home != null || args.releaseDir != null) { io.stderr.write('acceptance-pinned: it always uses clean homes of its own; --home and --release-dir are not taken\n'); return 2; }
  if (rc != null && (Object.keys(args.refs).length > 0)) { io.stderr.write('acceptance-pinned: the gate reads each scenario at its pinned tag; --ref is the script check\'s\n'); return 2; }
  const planned = rc != null ? null : dogfood.planSources(args, SOURCES);
  if (planned != null && planned.problem != null) { io.stderr.write(`acceptance-pinned: ${planned.problem}\n`); return 1; }
  const refProblem = planned != null ? dogfood.resolveRefs(planned.sources) : null;
  if (refProblem != null) { io.stderr.write(`acceptance-pinned: ${refProblem}\n`); return 1; }
  const mode = rc != null ? `${GATE_SPLIT}; release candidate ${rc}, upgraded from ${from}` : SCRIPT_CHECK;
  if (rc == null) say(`acceptance-pinned: ${SCRIPT_CHECK}`);

  report.mode = mode;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acc-pinned-'));
  const homes = {fresh: path.join(work, 'home'), alone: path.join(work, 'home-alone'), upgraded: path.join(work, 'home-upgraded')};
  const node = process.execPath;
  const standIns = {};
  let registry = null;
  let child = null;
  let stderr = '';
  const runtimeLogs = {};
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
    const runtime = Object.entries({...runtimeLogs, ...(stderr !== '' ? {last: stderr} : {})});
    if (!report.ok && runtime.length > 0) report.runtimeLog = runtime.map(([n, s]) => `[${n}]\n${s.split('\n').slice(-400).join('\n')}`).join('\n');
    try {
      fs.writeFileSync(reportFile, acc.reportText(report, all, [...runtime.map(([, s]) => s), ...logs]));
      say(`report: ${reportFile} (${report.ok ? 'passed' : 'FAILED'}; ${rc != null ? `the gate, release candidate ${rc}` : SCRIPT_CHECK})`);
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
  // Each home's server and stand-ins are stopped when its check ends, on every
  // path, and its runtime's log is kept: the next home starts its own, and
  // finish scans and reports every home's (runtimeLogs).
  const checkHome = async (name, ...rest) => {
    try {
      return await checkOneHome(name, ...rest);
    } finally {
      if (child != null) { await acc.stopTree(child); child = null; }
      await closeStandIns();
      if (stderr !== '') runtimeLogs[name] = stderr;
      stderr = '';
    }
  };
  const checkOneHome = async (name, home, env, pins, packs, {autoOn = false, src, stored = [], githubLater = false}) => {
    const both = Object.keys(packs).length === 2;
    const c = (what, ok, detail) => check(`${name}: ${what}`, ok, detail);
    const launcher = path.join(home, 'bin', 'ch-local.js');
    const launch = launcherOf(home, env);
    for (const [s, {origin, module}] of Object.entries(SERVERS)) {
      // (a token stored before, as a user's own; GitHub's later in a home of pack 2 alone, which runs first without it)
      if (stored.includes(s) || (githubLater && s === 'github')) continue;
      const r = launch(['credentials', 'add', module, '--to', origin], {input: `${tokens[s]}\n`, timeout: 30000});
      if (!c(`the run's ${s} token stored for ${module}, piped on standard input`, r.status === 0 && !String(r.stdout + r.stderr).includes(tokens[s]), `exit ${r.status}: ${String(r.stderr).slice(-500)}`)) return false;
    }
    const LA = src.LA;
    const team = JSON.parse(LA.getTeamAnswer().content[0].text);
    for (const [setting, value] of [['ch-access-sentry.sentryOrg', ORG], ['ch-access-linear.linearTeam', team.key]]) {
      const r = spawnSync('python3', [path.join(__dirname, '..', 'test', 'pty-answer.py'), 'y', `Change ${setting.split('.')[1]} for`, node, launcher, 'settings', 'set', setting, value],
        {env: env(), encoding: 'utf8', timeout: 120000});
      logs.push(String(r.stdout) + String(r.stderr));
      if (!c(`${setting} set at a terminal, its question answered y`, r.status === 0, `exit ${r.status}: ${String(r.stdout + r.stderr).slice(-800)}`)) return false;
    }

    // the record against the pins
    const record = JSON.parse(fs.readFileSync(path.join(home, 'modules.json'), 'utf8'));
    const set = pinnedSet({record, pins, packs});
    report.homes[name] = {...(report.homes[name] || {}), shared: set.shared};
    c(both ? 'every module of both packs is active at its pin, and each pack records it there' : `every module of ${PACK2} is active at its pin, and the pack records it there`,
      set.problems.length === 0, set.problems.join('; '));
    const oneVersion = both && c('the modules both packs hold are at one version', Object.keys(set.shared).length > 0 && set.problems.every((p) => !/shared at more than one/.test(p)), JSON.stringify(set.shared));
    // (the fresh home only: an upgraded one keeps its earlier versions for rollback; and only when both packs hold
    // each shared module at one version, so a difference fails as itself, above)
    if (oneVersion && name === 'fresh') {
      const placed = versionFolders({moduleStore: require('../lib/home').layout(env(), os.homedir).moduleStore, shared: set.shared});
      c('each module both packs hold is placed once in the module store, at its one version', placed.length === 0, placed.join('; '));
    }

    // the server, as a client starts it, every server's origin sent to its stand-in
    const fixtures = src.fixtures;
    const world = pack2World(LA);
    // (each server's tools and credential scheme as its module declares them)
    const remoteOf = (m) => src.remoteOf(home, m);
    const toolsOf = (m) => remoteOf(m).tools.map((x) => ({name: x, inputSchema: {type: 'object'}}));
    const schemeOf = (m) => remoteOf(m).credential.scheme;
    standIns.github = await acc.startStandIn({fixtures, tokens: {pack: tokens.github}});
    standIns.sentry = await acc.startStandIn({tokens: {pack: tokens.sentry}, tools: toolsOf('ch-access-sentry'), answer: world.sentry.answer, scheme: schemeOf('ch-access-sentry')});
    standIns.linear = await acc.startStandIn({tokens: {pack: tokens.linear}, tools: toolsOf('ch-access-linear'), answer: world.linear.answer, scheme: schemeOf('ch-access-linear')});
    const map = Object.entries(SERVERS).map(([s, {origin}]) => `${origin}=http://127.0.0.1:${standIns[s].port}`).join(',');
    const repo = path.join(work, `repo-${name}`);
    fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
    fs.writeFileSync(path.join(repo, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${RECORDED_REPO}.git\n`);
    const historyFile = path.join(home, 'history.jsonl');
    const historyBefore = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).length : 0;
    // the server, started as a client starts it (a home of pack 2 alone starts it twice: round '' and '-github')
    let traceFile; let traced; let exited; let mcp; let tools;
    const serve = async (round) => {
      const cr = (what, ok, detail) => c(round === '' ? what : `${what} (${round.slice(1)} round)`, ok, detail);
      traceFile = path.join(work, `connects-${name}${round}.trace`);
      traced = acc.traceCommand({platform: process.platform, node, args: [launcher, 'start', '--stdio'], file: traceFile, env: process.env, has: () => acc.canTrace(node)});
      if (traced.problem != null) { cr('on Linux the server runs under strace', false, traced.problem); return false; }
      if (traced.traced) cr('on Linux the server runs under strace', true);
      if (traced.waived === true) { report.skipped = [...(report.skipped || []), `${name}: ${acc.TRACE_SKIPPED}`]; say(`SKIP ${name}: ${acc.TRACE_SKIPPED}`); }
      // (an earlier round's log is kept, for the scan and the report, before this round's starts)
      if (round !== '' && stderr !== '') runtimeLogs[`${name} (before the ${round.slice(1)} round)`] = stderr;
      stderr = '';
      child = spawn(traced.command, traced.args, {cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
        env: env({CH_LOCAL_DEV: '1', CH_LOCAL_REMOTE_MAP: map, COUNTINGHOUSE_ACCEPTANCE: '1'})});
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      exited = new Promise((resolve) => child.on('exit', (x) => resolve(x)));
      mcp = acc.session(child);
      const init = await mcp.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name: 'ch-local-acceptance-pinned', version: '1'}});
      if (!cr('the server answers initialize', init.result != null, stderr.slice(-2000))) return false;
      mcp.notify('notifications/initialized', {});
      cr('the sandbox is enforced', await acc.waitForText(() => stderr, /module sandbox: mode enforce/, 10000), stderr.slice(-1000));
      for (const {origin} of Object.values(SERVERS)) {
        const re = new RegExp(`remote origin mapped: ${origin.replace(/[.]/g, '\\.')} -> http://127\\.0\\.0\\.1:\\d+ \\(acceptance only\\)`);
        cr(`${origin} goes to its stand-in, logged as acceptance only`, await acc.waitForText(() => stderr, re, 10000), stderr.slice(-1000));
      }
      tools = [];
      for (const until = Date.now() + 60000; Date.now() < until;) {
        tools = ((await mcp.request('tools/list', {})).result.tools || []).map((x) => x.name).sort();
        if (tools.includes('sentry_to_linear') && (!both || tools.includes('ci_failure_triage'))) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      mark(`${name}: listed${round}`);
      cr(both ? 'tools/list holds both packs\' tools' : `tools/list holds ${PACK2}'s tool and not ${PACK1}'s`, tools.includes('sentry_to_linear') && tools.includes('ci_failure_triage') === both, JSON.stringify(tools));
      return true;
    };
    // the server's end: it exits when the client closes stdin, and its trace (reach: the stand-ins this round called)
    const endServer = async (round, reach) => {
      const cr = (what, ok, detail) => c(round === '' ? what : `${what} (${round.slice(1)} round)`, ok, detail);
      child.stdin.end();
      const code2 = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 30000))]);
      cr('the server exits when the client closes stdin', code2 !== 'timeout', String(code2));
      // (one that hangs is stopped here: a later round starts its own server)
      if (code2 === 'timeout') await acc.stopTree(child);
      child = null;
      if (traced.traced && code2 === 'timeout') cr('no connection of the server left the machine (strace, every process)', false, 'the server did not exit, so its trace is not whole');
      else if (traced.traced) {
        const seen = acc.outboundOf(fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '');
        cr(reach.length === Object.keys(standIns).length ? 'the trace saw the server reach every stand-in' : `the trace saw the server reach the ${reach.join(' and ')} stand-ins`,
          reach.every((k) => seen.loopback.some((a) => a.endsWith(`:${standIns[k].port}`))), `${seen.loopback.length} loopback connections`);
        cr('no connection of the server left the machine (strace, every process)', seen.away.length === 0, seen.away.join(', '));
      }
      return code2 !== 'timeout';
    };
    if (!await serve('')) return false;

    // each pack's scenario
    const receiptOf = (called) => (called.result != null && called.result._meta != null ? called.result._meta['countinghouse/receipt'] : null);
    let triage = null;
    if (both) {
      triage = await mcp.request('tools/call', {name: 'ci_failure_triage', arguments: {repo: RECORDED_REPO}});
      mark(`${name}: pack1`);
      const tr = triage.result || {};
      c('ci_failure_triage answers with summary and coverage', tr.isError !== true && tr.structuredContent != null && typeof tr.structuredContent.summary === 'string' && tr.structuredContent.coverage != null,
        `${JSON.stringify(triage).slice(0, 1200)}\n--- runtime stderr ---\n${stderr.split('\n').filter((l) => /ready|composition|loaded|error|refused/i.test(l)).slice(-25).join('\n')}`);
      c('ci_failure_triage\'s receipt counts its calls to github, marked as the stand-in\'s', acc.standInReceipt(receiptOf(triage)), JSON.stringify(receiptOf(triage)));
    }

    // (the alone home gives a repository in both rounds, so the token is all that differs: with none, the pack learns
    // it from the call it tries)
    const s2l = await mcp.request('tools/call', {name: 'sentry_to_linear', arguments: {projects: ['acme-api'], ...(githubLater ? {githubRepo: RECORDED_REPO} : {})}});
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

    // pack 2 alone: run first with no GitHub token, which says so and calls no GitHub; then the home's own
    // credentials add stores it, saying a session on a runtime of its own takes it at its client's next start, so the
    // server starts again and the run, given a repository, reads its commits through the GitHub stand-in
    let r3 = null;
    if (githubLater) {
      const notAllowed = installedScenario(home).NOT_ALLOWED;
      if (!c(`${PACK2}'s installed scenario says its no-key-allowed line`, typeof notAllowed === 'string' && notAllowed !== '', JSON.stringify(notAllowed))) return false;
      c('sentry_to_linear given a repository with no GitHub key allowed says no commit was checked, and reaches no GitHub',
        got != null && typeof got.summary === 'string' && got.summary.includes(notAllowed) && standIns.github.state.calls.length === 0 &&
        Array.isArray(got.issues) && got.issues.length > 0 && got.issues.every((x) => x.github != null && x.github.state === 'notAllowed'),
        `${got != null ? got.summary : JSON.stringify(s2l).slice(0, 800)} --- github states: ${JSON.stringify(got != null && Array.isArray(got.issues) ? got.issues.map((x) => x.github) : null)} --- github calls: ${JSON.stringify(standIns.github.state.calls)} --- runtime on github: ${stderr.split('\n').filter((l) => /github|REMOTE_CREDENTIAL/i.test(l)).slice(-8).join(' | ')}`);
      if (!await endServer('', ['sentry', 'linear'])) return false;
      const added = launch(['credentials', 'add', SERVERS.github.module, '--to', SERVERS.github.origin], {input: `${tokens.github}\n`, timeout: 30000});
      const said = String(added.stdout) + String(added.stderr);
      c(`the run's github token stored for ${SERVERS.github.module}, piped on standard input, the add saying a session on a runtime of its own takes it at its client's next start`,
        added.status === 0 && !said.includes(tokens.github) && said.includes(OWN_RUNTIME_TAKES), `exit ${added.status}: ${said.slice(-800)}`);
      if (!await serve('-github')) return false;
      const before = standIns.github.state.calls.length;
      const savesBefore = standIns.linear.state.calls.filter((x) => x === 'save_issue' || x === 'save_comment').length;
      const s3 = await mcp.request('tools/call', {name: 'sentry_to_linear', arguments: {projects: ['acme-api'], githubRepo: RECORDED_REPO}});
      mark(`${name}: pack2 with github`);
      const g3 = s3.result != null ? s3.result.structuredContent : null;
      r3 = receiptOf(s3);
      const ghCalls = standIns.github.state.calls.slice(before);
      c('sentry_to_linear with the GitHub token and a repository reads its commits through the GitHub stand-in, with the pack\'s token only, and no longer says no commit was checked',
        s3.result != null && s3.result.isError !== true && g3 != null && typeof g3.summary === 'string' && !g3.summary.includes(notAllowed) &&
        ghCalls.length > 0 && ghCalls.every((x) => x === 'list_commits') && standIns.github.state.by.slice(before).every((w) => w === 'pack') &&
        Array.isArray(g3.issues) && g3.issues.length > 0 && g3.issues.every((x) => x.github != null && !['off', 'notAllowed', 'noRepo'].includes(x.github.state)) &&
        g3.issues.some((x) => x.github.state === 'ok') &&
        r3 != null && Array.isArray(r3.servers) && r3.servers.includes('github') && Array.isArray(r3.standIn) && r3.standIn.includes('github'),
        `github states: ${JSON.stringify(g3 != null && Array.isArray(g3.issues) ? g3.issues.map((x) => x.github) : null)} --- ${JSON.stringify(s3).slice(0, 1500)} --- github calls: ${JSON.stringify(ghCalls)}`);
      c('every stand-in saw only its own token, and answered every call (github round)',
        Object.values(standIns).every((x) => x.state.refused === 0 && x.state.unexpected.length === 0),
        JSON.stringify(Object.fromEntries(Object.entries(standIns).map(([k, x]) => [k, {refused: x.state.refused, unexpected: x.state.unexpected}]))));
      c('the run with the token writes nothing more',
        g3 != null && (g3.written || []).length === 0 && standIns.linear.state.calls.filter((x) => x === 'save_issue' || x === 'save_comment').length === savesBefore,
        JSON.stringify(g3 != null ? {written: g3.written, failed: g3.failed} : s3).slice(0, 800));
    }

    const usage = await mcp.request('tools/call', {name: 'countinghouse_usage_report', arguments: {}});
    const u = usage.result && usage.result.structuredContent ? usage.result.structuredContent : null;
    c('the usage report counts every server call as the stand-ins\', and none as a real one',
      u != null && u.totals.serverCalls === 0 && u.standIn != null && JSON.stringify(Object.keys(u.standIn.servers).sort()) === '["github","linear","sentry"]' &&
      // (the report counts this server's calls: in the alone home, the second start's, the GitHub round only)
      (!both || receiptOf(triage) != null) && r2 != null && (!githubLater || r3 != null) &&
      u.standIn.serverCalls === (githubLater ? r3.calls : (both ? receiptOf(triage).calls : 0) + r2.calls), JSON.stringify(u != null ? {totals: u.totals, standIn: u.standIn} : usage).slice(0, 1500));

    await endServer(githubLater ? '-github' : '', Object.keys(standIns));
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
      say(`${name}: start ran with automatic upgrades on; ${said}; ${AUTO_LIMIT}`);
      report.homes[name].limit = AUTO_LIMIT;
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

  // ch-local `version` from npm, as a user installs it (npx), with pack 1, into `home`: no CH_LOCAL_DEV
  const npxInstall = async (label, home, env, version, pack = PACK1) => {
    const npx = path.join(path.dirname(node), process.platform === 'win32' ? 'npx.cmd' : 'npx');
    const got = await childRun(npx, ['--yes', `@countinghouse/ch-local@${version}`, 'install', '--pack', pack],
      {env: env({npm_config_cache: path.join(work, 'npm-cache')}), cwd: work, timeout: 300000});
    logs.push(got.stdout + got.stderr);
    return check(`${label}: ch-local ${version} installs ${pack} from npm, as a user runs it (npx, no CH_LOCAL_DEV)`, got.status === 0 && versionOf(home) === version,
      `exit ${got.status}, installed ${versionOf(home)}: ${String(got.stdout + got.stderr).slice(-1500)}`);
  };
  // the home's own code, in a child, with the registry (and, for the script check, the trust) given: acceptance-home-driver.js
  const driveHome = async (home, env, cfg) => {
    const cfgFile = path.join(work, `driver-${cfg.what}.json`);
    fs.writeFileSync(cfgFile, JSON.stringify({code: installed(home, ''), ...cfg}));
    const r = await childRun(node, [path.join(__dirname, 'acceptance-home-driver.js'), cfgFile], {env: env(), cwd: work, timeout: 300000});
    logs.push(r.stdout + r.stderr);
    const line = r.stdout.split('\n').filter((l) => l.startsWith(driverMark)).pop();
    return line != null ? JSON.parse(line.slice(driverMark.length)) : {error: `no answer (exit ${r.status}): ${String(r.stderr).slice(-1500)}`};
  };

  // The upgraded home: ch-local <from> from npm, as a user installs it, turned
  // to automatic upgrades at a terminal, then upgraded by its own auto-apply
  // (loaded from the home, never this checkout) to the release `stand()`
  // serves; pack 2 added (addPack2), then checkHome, automatic upgrades still
  // on. stand() -> {registry: {url}, to, stoodIn, trust: {trustedRoot, npmKeys} or null, after(): checks of the stand-in}
  const upgradedHome = async ({pins, packs, src, stand, addPack2}) => {
    const home = homes.upgraded;
    const env = envOf(home, {dev: false});
    if (!await npxInstall('upgraded', home, env, from)) return false;
    mark('upgraded: installed');
    const on = spawnSync('python3', [path.join(__dirname, '..', 'test', 'pty-answer.py'), 'y', 'Loosen autoUpgrade', node, path.join(home, 'bin', 'ch-local.js'), 'upgrade', '--auto', 'on'],
      {env: env(), encoding: 'utf8', timeout: 120000});
    logs.push(String(on.stdout) + String(on.stderr));
    if (!check(`upgraded: ch-local ${from} turns automatic upgrades on at a terminal, its question answered y`, on.status === 0 && /automatic upgrades are on/.test(on.stdout),
      `exit ${on.status}: ${String(on.stdout + on.stderr).slice(-800)}`)) return false;

    const T0 = Date.now();
    const s = await stand(T0);
    report.homes.upgraded = {from, to: s.to, stoodIn: s.stoodIn};
    say(`upgraded: ${s.stoodIn}`);
    const trust = s.trust != null ? s.trust : {};
    const want = fs.realpathSync.native(installed(home, 'lib/auto-apply.js'));
    const applied = await driveHome(home, env, {what: 'auto-apply', registry: s.registry.url, ...trust, nows: [T0, T0 + 73 * HOUR]});
    check(`upgraded: the automatic upgrade ran is the home's own (${from}'s), loaded from <home>/app, not this checkout`,
      applied.loaded === want && !applied.loaded.startsWith(fs.realpathSync.native(path.join(__dirname, '..')) + path.sep), JSON.stringify({loaded: applied.loaded, want, error: applied.error}));
    const outcomes = (applied.results || []).map((r) => r.outcome);
    if (!check(`upgraded: ${from}'s automatic upgrade waits when it first sees ${s.to}, and installs it 73 hours later`,
      JSON.stringify(outcomes) === '["waiting","installed"]' && versionOf(home) === s.to, JSON.stringify({results: applied.results, error: applied.error, installed: versionOf(home)}))) return false;
    mark('upgraded: upgraded');
    await s.after();
    if (!await addPack2(home, env, s, trust)) return false;
    return checkHome('upgraded', home, env, pins, packs, {autoOn: true, src});
  };

  // the script check's stand-in: this build on a local registry, signed under a test root
  const checkStand = (built) => async (T0) => {
    const {fakeRegistry} = require('../test/fake-registry');
    const {testRoot} = require('../test/sigstore-fixture');
    registry = await fakeRegistry();
    const root = testRoot();
    const published = await publishCheckRelease({reg: registry, root, built, work, version: nextMinor(from), at: new Date(T0 - 100 * HOUR)});
    return {registry, to: published.version, trust: {trustedRoot: root.trustedRoot, npmKeys: root.npmKeys}, after: async () => {},
      stoodIn: `ch-local ${from} installed from npm, then upgraded by its own automatic upgrade to this checkout published as ${published.version}; registry and trust stood in: a local registry serving this build, signed under a test root`};
  };
  // (pack 2 from that registry, at the release's pins, by the home's own install)
  const checkAddPack2 = async (home, env, s, trust) => {
    const added = await driveHome(home, env, {what: 'install', registry: s.registry.url, ...trust, pack: PACK2});
    return check(`upgraded: ${PACK2} installs from the release (its pins), by the home's own code`, added.error == null && JSON.stringify(added.results) === '[0]' && added.loaded === fs.realpathSync.native(installed(home, 'lib/install.js')),
      JSON.stringify(added).slice(0, 1500));
  };

  // the gate's stand-in: the dist-tag only, by a mirror of npm (npmMirror); the trust is the home's own
  const gateStand = async () => {
    const mirror = await npmMirror({self: SELF_NAME, latest: rc});
    registry = mirror;
    const after = async () => {
      check('upgraded: the mirror served npm\'s tarballs and attestations as npm\'s bytes, each tarball at its packument\'s integrity', mirror.problems.length === 0, mirror.problems.join('; '));
      const diffs = [];
      for (const [name, {accept, doc}] of mirror.served) {
        try {
          const r = await globalThis.fetch(NPM_REGISTRY + encodeURIComponent(name).replace(/^%40/, '@'), {headers: {accept}, redirect: 'error'});
          const fresh = await r.json();
          for (const d of packumentDiff({fresh, served: doc, latest: name === SELF_NAME ? rc : null, mirror: mirror.url})) diffs.push(`${name}: ${d}`);
        } catch (e) { diffs.push(`${name}: npm could not be read again (${e.message})`); }
      }
      check(`upgraded: every packument the mirror served (${mirror.served.size}, ch-local's among them) differs from a fresh fetch of npm's in exactly ${SELF_NAME}'s dist-tags.latest and each tarball URL's origin`,
        mirror.served.has(SELF_NAME) && diffs.length === 0, diffs.slice(0, 20).join('; '));
    };
    return {registry: mirror, to: rc, trust: null, after,
      stoodIn: `ch-local ${from} installed from npm, then upgraded by its own automatic upgrade to ${rc}; stood in: the dist-tag, by a local mirror of npm whose packuments differ from npm's in exactly two fields, ${SELF_NAME}'s dist-tags.latest (${rc}) and each tarball URL's origin (its path kept); tarballs and attestations are npm's bytes, and the trust is the home's own`};
  };
  // (pack 2 from npm, as a user adds it: install --pack, no CH_LOCAL_DEV; said: what the add printed, when it passed)
  const gateAddPack2 = (label, said = null) => async (home, env) => {
    const r = launcherOf(home, env)(['install', '--pack', PACK2], {timeout: 300000, input: ''});
    const ok = check(`${label}: install --pack ${PACK2} adds it from npm, as a user runs it (no CH_LOCAL_DEV)`, r.status === 0, `exit ${r.status}: ${String(r.stdout + r.stderr).slice(-1500)}`);
    if (ok && said != null) said(String(r.stdout) + String(r.stderr));
    return ok;
  };

  // A home with pack 1 whose GitHub token the user stored: adding pack 2 asks
  // only for what pack 2 brings (Sentry's and Linear's credentials), never
  // again for GitHub's.
  const storeGithub = (label, home, env) => {
    const r = launcherOf(home, env)(['credentials', 'add', SERVERS.github.module, '--to', SERVERS.github.origin], {input: `${tokens.github}\n`, timeout: 30000});
    return check(`${label}: the run's github token stored for ${SERVERS.github.module} with ${PACK1} installed, piped on standard input`,
      r.status === 0 && !String(r.stdout + r.stderr).includes(tokens.github), `exit ${r.status}: ${String(r.stderr).slice(-500)}`);
  };
  const askedNothingNew = (label, said) => {
    const want = [SERVERS.sentry.module, SERVERS.linear.module].sort();
    return check(`${label}: adding ${PACK2} over ${PACK1} asks for credentials for ${want.join(' and ')} only, none again for ${SERVERS.github.module}`,
      JSON.stringify(credentialAsks(said)) === JSON.stringify(want), `asked for: ${JSON.stringify(credentialAsks(said))}`);
  };

  // The gate: the release candidate from npm (its `next` tag), its own release pins; no build.
  const gate = async () => {
    say(`acceptance-pinned: ${GATE_SPLIT}`);
    const home = homes.fresh;
    const env = envOf(home, {dev: false});
    if (!await npxInstall('fresh', home, env, rc)) return 1;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(installed(home, 'lib/release-pins.json'), 'utf8')); } catch (e) { check(`fresh: ${rc}'s release pins can be read`, false, e.message); return 1; }
    report.versions = Object.fromEntries(Object.entries(doc.pins || {}).map(([n, p]) => [n, p.version]));
    const packs = {};
    for (const name of [PACK1, PACK2]) if (doc.packs != null && doc.packs[name] != null) packs[name] = doc.packs[name].modules;
    if (!check(`${rc}'s own release pins list both packs`, Object.keys(packs).length === 2, JSON.stringify(Object.keys(doc.packs || {})))) return 1;
    if (!storeGithub('fresh', home, env)) return 1;
    let said = '';
    if (!await gateAddPack2('fresh', (t) => { said = t; })(home, env)) return 1;
    askedNothingNew('fresh', said);
    mark('fresh: installed');
    const got = await gateSources({doc, args, work});
    if (!check('the stand-ins\' fixtures: each scenario\'s clone at its pinned tag, the commit its provenance names, from the repository its pin names', got.problem == null, got.problem)) return 1;
    report.sources = SCENARIO_FIXTURES.map(([repo]) => ({repo, tag: doc.pins[`@countinghouse/${repo}`].tag}));
    await checkHome('fresh', home, env, doc.pins, packs, {src: got.src, stored: ['github']});
    // pack 2 alone, from npm, as a user installs it
    const envAlone = envOf(homes.alone, {dev: false});
    if (await npxInstall('alone', homes.alone, envAlone, rc, PACK2)) {
      mark('alone: installed');
      await checkHome('alone', homes.alone, envAlone, doc.pins, {[PACK2]: packs[PACK2]}, {src: got.src, githubLater: true});
    }
    await upgradedHome({pins: doc.pins, packs, src: got.src, stand: gateStand, addPack2: gateAddPack2('upgraded')});
    return report.checks.every((c) => c.ok) ? 0 : 1;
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

    // the stand-ins' sources: the build's own trees
    const src = {fixtures: path.join(work, 'src', 'ch-pack-ci-failure-triage', 'test', 'fixtures', 'mcp-results'),
      LA: require(path.join(work, 'src', 'ch-pack-sentry-to-linear', 'testing', 'linear-answers.js')),
      remoteOf: (home, m) => JSON.parse(fs.readFileSync(path.join(work, 'src', m, 'package.json'), 'utf8')).countinghouse.remotes[0]};
    // the fresh home: pack 1, then pack 2 added, both at the development pins
    const home = homes.fresh;
    const env = envOf(home, {dev: true});
    const installIo = {env: env(), node, version: process.version, platform: process.platform, homedir: os.homedir,
      alive: require('../lib/run-liveness').processAlive, hostname: os.hostname(),
      stdout: {write: () => {}}, stderr: io.stderr, exec: async (cmd, a, {cwd}) => dogfood.run(cmd, a, {cwd}),
      fetch: async () => { throw new Error('acceptance-pinned: install makes no network call of its own'); }};
    const code = await require('../lib/install').install({pack: PACK1, from: built.release, unreleasedPins: built.pinsFile}, installIo);
    if (check(`fresh: install ${PACK1} into a clean home`, code === 0, `exit ${code}`) && storeGithub('fresh', home, env)) {
      const added = launcherOf(home, env)(['add-pack', PACK2, '--from', built.release, '--unreleased-pins', built.pinsFile]);
      if (check(`fresh: add-pack ${PACK2}`, added.status === 0, `exit ${added.status}: ${String(added.stdout + added.stderr).slice(-1500)}`)) {
        askedNothingNew('fresh', String(added.stdout) + String(added.stderr));
        mark('fresh: installed');
        await checkHome('fresh', home, env, built.pins, packs, {src, stored: ['github']});
      }
    }
    // pack 2 alone, into a clean home of its own
    const envAlone = envOf(homes.alone, {dev: true});
    const aloneCode = await require('../lib/install').install({pack: PACK2, from: built.release, unreleasedPins: built.pinsFile}, {...installIo, env: envAlone()});
    if (check(`alone: install ${PACK2} into a clean home`, aloneCode === 0, `exit ${aloneCode}`)) {
      mark('alone: installed');
      await checkHome('alone', homes.alone, envAlone, built.pins, {[PACK2]: packs[PACK2]}, {src, githubLater: true});
    }
    await upgradedHome({pins: built.pins, packs, src, stand: checkStand(built), addPack2: checkAddPack2});
    return report.checks.every((c) => c.ok) ? 0 : 1;
  };
  let code = 1;
  try {
    code = rc != null ? await gate() : await run();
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

module.exports = {main, pinnedSet, credentialAsks, versionFolders, rewritePackument, packumentDiff, npmMirror, cloneProblem, gateSources, NPM_REGISTRY, SOURCES, SERVERS, SCRIPT_CHECK, GATE_SPLIT, AUTO_LIMIT, PACK1, PACK2};
