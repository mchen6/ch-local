#!/usr/bin/env node
'use strict';
// Capture a home built by an older ch-local, for the older-format readers'
// test (test/home-formats.test.js): every format a home holds, as that
// release wrote it, read by this tree's readers on every run.
//
//   CH_SMOKE_RUNTIME_TGZ=<countinghouse-x.y.z.tgz> node scripts/capture-home.js --from <commit> --label <name>
//   CH_SMOKE_RUNTIME_TGZ=<...> CH_CHAIN_NPM_CACHE=<npm cache> node scripts/capture-home.js --from <commit> --label <version> --released
//
// It checks out <commit> (git archive), installs its dependencies, and with
// that tree's own code installs the smoke fixture pack, stores a credential,
// sets a setting and, in a tree with own modules, adds one, in a temporary
// home. The home's record, its module store, its own modules' record and
// copies, and its data files go to test/fixtures/homes/<name>/home; what that
// release's own readers read from them to test/fixtures/homes/<name>/
// expected.json. Release gating: capture from the release commit, so the
// release's exact formats are pinned (CONTRIBUTING.md).
//
// With --released, the home is the released shape, the one an npm install
// of the release makes (modules.json names the release, the packs' from is
// {release: <version>}, the launcher is <version>): the commit is published
// as a release to the fake registry, with its provenance under the test root,
// and installed from there as npx installs it, as test/upgrade-chain.test.js
// does (npm offline on the cache a CH_CHAIN_PRIME=1 run of that test primes).
// The user data is then written, and read for expected.json, by the
// installed release's own code. What it is not: the real registry's tarball
// or its identities (the release is the fake registry's repack of the
// commit) and a real pack (the home holds the smoke pack).
//
// Without it, the home is the unreleased shape (modules.json's "unreleased":
// true, the packs' from naming the pins file): the tree installs from a
// release directory with --unreleased-pins, as the upgrade-path test does --
// the home of a commit that is not a release (a main-<sha> label).
// from.json says which release the commit is, the version it was installed
// as, and the shape.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('../test/upgrade-helpers');
const c = require('../test/upgrade-chain-helpers');
const {refuseLeaks} = require('./capture-leaks');

const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const commit = arg('--from');
const label = arg('--label');
const released = process.argv.includes('--released');
const runtimeTgz = process.env.CH_SMOKE_RUNTIME_TGZ;
if (commit == null || label == null || !/^[a-z0-9][a-z0-9.-]*$/.test(label) || runtimeTgz == null
  || (released && process.env.CH_CHAIN_NPM_CACHE == null)) {
  console.error('usage: CH_SMOKE_RUNTIME_TGZ=<countinghouse tarball> node scripts/capture-home.js --from <commit> --label <name>');
  console.error('       CH_SMOKE_RUNTIME_TGZ=<...> CH_CHAIN_NPM_CACHE=<an npm cache a CH_CHAIN_PRIME=1 run of test/upgrade-chain.test.js primed> \\');
  console.error('         node scripts/capture-home.js --from <release commit> --label <its version> --released');
  process.exit(2);
}

// The files a home's user data is in, and its record and store: what a newer
// ch-local must read. Program files (app/, bin/, shim/, shim.json,
// previous/), run state (run/) and the history log are a release's own or
// this machine's -- rebuilt by every install, or holding this machine's
// paths -- and are never captured.
// what from.json says of each shape
const RELEASED_ABOUT = 'released shape (the release published to a test registry and installed from it, as npx installs it): the record names the release, the packs\' from is the release, the launcher is the release\'s version; the release is a repack of its commit under the test root, not the real registry\'s tarball';
const UNRELEASED_ABOUT = 'unreleased shape (a checkout install of the release commit): the record says unreleased, the packs\' from is an unreleased hash, the launcher is 0.1.0-from.<commit>; not the home an npm install of the release makes';
const KEEP = ['modules.json', 'settings.json', 'installed-clients.json', 'upgrade-check.json', 'credentials', 'module-store', 'own.json', 'own'];
// own.json records the folder each own module was added from, an absolute
// path of the capturing machine's: it is replaced by this one, in that file
// alone, before the home is read or kept (the record's format is unchanged:
// an absolute path, on every system)
const OWN_FROM = '/own-module-source';

// The user data, written by `code` (the tree's, or the installed release's
// own): the setting and credential, and an own module in a tree with them,
// its folder in own.json replaced by OWN_FROM.
async function userData(code, io, home, work) {
  await h.userDataWith(code, io, home);
  if (!h.hasOwnModules(code)) return;
  await h.ownWith(code, io, home, work);
  const ownJson = path.join(home, 'own.json');
  let text = fs.readFileSync(ownJson, 'utf8');
  for (const m of Object.values(JSON.parse(text).modules)) {
    const spelled = JSON.stringify(m.from);
    if (text.split(spelled).length !== 2) throw new Error('own.json names an own module\'s folder other than once; nothing was captured');
    text = text.replace(spelled, () => JSON.stringify(OWN_FROM));
  }
  fs.writeFileSync(ownJson, text);
}

// The fixture: the home's KEEP files, expected.json and from.json, put in
// place by renames. `paths`: this machine's paths besides the work folder,
// the user's home and the node binary (the npm cache); `also`: strings that
// no fixture file may hold (the test registry's address).
function keep({home, work, expected, from, paths = [], also = []}) {
  // (built beside the fixtures, then put in place by renames: a failed
  // capture leaves any earlier one as it was)
  const final = path.join(h.ROOT, 'test', 'fixtures', 'homes', label);
  fs.mkdirSync(path.dirname(final), {recursive: true});
  const dest = path.join(path.dirname(final), `.capturing-${label}-${process.pid}`);
  fs.rmSync(dest, {recursive: true, force: true});
  fs.mkdirSync(path.join(dest, 'home'), {recursive: true});
  for (const name of KEEP) {
    const src = path.join(home, name);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(dest, 'home', name), {recursive: true});
  }
  // (the own copies are kept read-only in a home; git keeps no modes, so
  // they are made writable by their owner, as a checkout is, and
  // test/home-formats.test.js locks them again; nothing else is touched)
  const writable = (p) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) { fs.chmodSync(p, 0o755); fs.readdirSync(p).forEach((n) => writable(path.join(p, n))); }
    else if (st.isFile()) fs.chmodSync(p, (st.mode & 0o111) !== 0 ? 0o755 : 0o644);
  };
  if (fs.existsSync(path.join(dest, 'home', 'own'))) writable(path.join(dest, 'home', 'own'));
  fs.writeFileSync(path.join(dest, 'expected.json'), JSON.stringify(expected, null, 2) + '\n');
  fs.writeFileSync(path.join(dest, 'from.json'), JSON.stringify(from, null, 2) + '\n');
  // (nothing of this machine's in a fixture, nor the test registry's
  // address: scripts/capture-leaks.js)
  refuseLeaks(dest, {work, paths, also});
  const aside = `${final}.previous-${process.pid}`;
  if (fs.existsSync(final)) fs.renameSync(final, aside);
  fs.renameSync(dest, final);
  fs.rmSync(aside, {recursive: true, force: true});
  return final;
}

// the released shape: the commit published as its release to the fake
// registry and installed from there (test/upgrade-chain.test.js's
// installedHome), the user data by the installed release's own code
async function capturedReleased(full, release) {
  return c.world(async (w) => {
    const home = path.join(w.work, 'home');
    const env = {...process.env, COUNTINGHOUSE_HOME: home};
    delete env.CH_LOCAL_DEV;
    // (attested 100 hours ago, as the chain test's releases are)
    const at = new Date(Date.now() - 100 * 3600e3);
    const tree = h.treeAt(full, path.join(w.work, 'tree'), release);
    const n = await c.publishRelease({reg: w.reg, root: w.root, code: tree, work: path.join(w.work, 'pub'), runtimeTgz, io: c.chainIo(env), at});
    await c.installFromRegistry({selfTgz: n.selfTgz, work: w.work, io: c.chainIo(env), fromNpm: w.fromNpm});
    if (h.launcherVersion(home) !== release) throw new Error(`the home's launcher is ${h.launcherVersion(home)}, not the release ${release}; nothing was captured`);
    const code = c.homeCode(home);
    await userData(code, h.realIo(env), home, w.work);
    const registry = new URL(w.reg.url);
    return keep({home, work: w.work, expected: h.summaryWith(code, env),
      from: {commit: full, release, installedAs: release, shape: 'released', about: RELEASED_ABOUT}, paths: [process.env.CH_CHAIN_NPM_CACHE], also: [registry.origin, registry.host]});
  }, 'ch-capture-');
}

// the unreleased shape: a checkout install of the commit, under
// 0.1.0-from.<commit>, the user data by the tree's own code
async function capturedUnreleased(full, short, release) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-capture-'));
  try {
    const old = h.treeAt(full, path.join(work, 'old'), `0.1.0-from.${short}`);
    const home = path.join(work, 'home');
    const env = {...process.env, COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'};
    const io = h.realIo(env);
    const rel = await h.releaseFor(old, io, path.join(work, 'r'), runtimeTgz);
    await h.installWith(old, io, rel);
    await userData(old, io, home, work);
    return keep({home, work, expected: h.summaryWith(old, env),
      from: {commit: full, release, installedAs: rel.version, shape: 'unreleased', about: UNRELEASED_ABOUT}});
  } finally {
    h.removeTree(work, [path.join(work, 'home', 'own')]);
  }
}

(async () => {
  h.commitHere(commit);
  const short = h.run('git', ['-C', h.ROOT, 'rev-parse', '--short=8', commit]).trim();
  const full = h.run('git', ['-C', h.ROOT, 'rev-parse', commit]).trim();
  const release = JSON.parse(h.run('git', ['-C', h.ROOT, 'show', `${full}:package.json`])).version;
  if (released && label !== release) throw new Error(`a released home is captured under its release's version: --label ${release}`);
  const final = released ? await capturedReleased(full, release) : await capturedUnreleased(full, short, release);
  console.log(`captured ${label} (${released ? 'released' : 'unreleased'} shape) from ${short} into ${path.relative(h.ROOT, final)}`);
})().catch((err) => { console.error(err.stack || err.message); process.exit(1); });
