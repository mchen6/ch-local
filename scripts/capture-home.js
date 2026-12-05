#!/usr/bin/env node
'use strict';
// Capture a home built by an older ch-local, for the older-format readers'
// test (test/home-formats.test.js): every format a home holds, as that
// release wrote it, read by this tree's readers on every run.
//
//   CH_SMOKE_RUNTIME_TGZ=<countinghouse-x.y.z.tgz> node scripts/capture-home.js --from <commit> --label <name>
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
// The home is the unreleased shape (modules.json's "unreleased": true, the
// packs' from naming the pins file): the tree installs from a release
// directory with --unreleased-pins, as the upgrade-path test does. A released
// install from a directory needs a pin for ch-local itself, and a release
// pins ch-local only by its provenance on npm, so a released home can't be
// built offline. from.json says which release the commit is and the version
// it was installed as.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('../test/upgrade-helpers');

const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const commit = arg('--from');
const label = arg('--label');
const runtimeTgz = process.env.CH_SMOKE_RUNTIME_TGZ;
if (commit == null || label == null || !/^[a-z0-9][a-z0-9.-]*$/.test(label) || runtimeTgz == null) {
  console.error('usage: CH_SMOKE_RUNTIME_TGZ=<countinghouse tarball> node scripts/capture-home.js --from <commit> --label <name>');
  process.exit(2);
}

// The files a home's user data is in, and its record and store: what a newer
// ch-local must read. Program files (app/, bin/, shim/, shim.json,
// previous/), run state (run/) and the history log are a release's own or
// this machine's -- rebuilt by every install, or holding this machine's
// paths -- and are never captured.
// what from.json says of the shape: a checkout install of the release
// commit, not the home npm's install of that release makes
const SHAPE_ABOUT = 'unreleased shape (a checkout install of the release commit): the record says unreleased, the packs\' from is an unreleased hash, the launcher is 0.1.0-from.<commit>; not the home an npm install of the release makes';
const KEEP = ['modules.json', 'settings.json', 'installed-clients.json', 'upgrade-check.json', 'credentials', 'module-store', 'own.json', 'own'];
// own.json records the folder each own module was added from, an absolute
// path of the capturing machine's: it is replaced by this one, in that file
// alone, before the home is read or kept (the record's format is unchanged:
// an absolute path, on every system)
const OWN_FROM = '/own-module-source';

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-capture-'));
  try {
    h.commitHere(commit);
    const short = h.run('git', ['-C', h.ROOT, 'rev-parse', '--short=8', commit]).trim();
    const full = h.run('git', ['-C', h.ROOT, 'rev-parse', commit]).trim();
    const old = h.treeAt(full, path.join(work, 'old'), `0.1.0-from.${short}`);
    const home = path.join(work, 'home');
    const env = {...process.env, COUNTINGHOUSE_HOME: home, CH_LOCAL_DEV: '1'};
    const io = h.realIo(env);
    const rel = await h.releaseFor(old, io, path.join(work, 'r'), runtimeTgz);
    await h.installWith(old, io, rel);
    await h.userDataWith(old, io, home);
    if (h.hasOwnModules(old)) {
      await h.ownWith(old, io, home, work);
      const ownJson = path.join(home, 'own.json');
      let text = fs.readFileSync(ownJson, 'utf8');
      for (const m of Object.values(JSON.parse(text).modules)) {
        const spelled = JSON.stringify(m.from);
        if (text.split(spelled).length !== 2) throw new Error('own.json names an own module\'s folder other than once; nothing was captured');
        text = text.replace(spelled, () => JSON.stringify(OWN_FROM));
      }
      fs.writeFileSync(ownJson, text);
    }
    const expected = h.summaryWith(old, env);
    const release = JSON.parse(h.run('git', ['-C', h.ROOT, 'show', `${full}:package.json`])).version;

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
    fs.writeFileSync(path.join(dest, 'from.json'), JSON.stringify({commit: full, release, installedAs: rel.version, shape: 'unreleased', about: SHAPE_ABOUT}, null, 2) + '\n');
    // (nothing of this machine's in a fixture: a path under the temporary
    // home, the user's home or the node binary refuses the capture)
    // (each in either spelling: as given and by its real path -- /private/var
    // on macOS, the long name for an 8.3 one on Windows -- since a reader can
    // record either)
    const realOf = (x) => { try { return fs.realpathSync.native(x); } catch (e) { return x; } };
    const raw = [...new Set([work, os.homedir(), process.execPath].flatMap((x) => [x, realOf(x)]))].filter((x) => typeof x === 'string' && x.length >= 4);
    const leaks = [...raw, ...raw.map((x) => JSON.stringify(x).slice(1, -1))];
    const walk = (dir) => fs.readdirSync(dir, {withFileTypes: true}).forEach((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      const text = fs.readFileSync(p, 'latin1');
      const hit = leaks.find((l) => text.includes(l));
      if (hit != null) {
        const rel = path.relative(dest, p);
        fs.rmSync(dest, {recursive: true, force: true});
        throw new Error(`${rel} holds a path of this machine's; nothing was captured`);
      }
    });
    walk(dest);
    const aside = `${final}.previous-${process.pid}`;
    if (fs.existsSync(final)) fs.renameSync(final, aside);
    fs.renameSync(dest, final);
    fs.rmSync(aside, {recursive: true, force: true});
    console.log(`captured ${label} from ${short} into ${path.relative(h.ROOT, final)}`);
  } finally {
    h.removeTree(work, [path.join(work, 'home', 'own')]);
  }
})().catch((err) => { console.error(err.stack || err.message); process.exit(1); });
