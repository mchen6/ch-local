'use strict';
// The release step that writes the runtime's lockfile: lib/release-pins.json's
// runtime.lockfile, without which install refuses a release ("no lockfile is
// pinned for the runtime"). It runs lib/release.js's runtimeLockfile, the
// generator scripts/dogfood.js's builds use, on the release's own runtime
// tarballs, so a release's lockfile is made as a dogfood build's is.
//
//   node scripts/runtime-lockfile.js --countinghouse <tarball> --ch-local <tarball> [--print]
//
// --countinghouse: the countinghouse tarball as npm publishes it (its bytes:
//   the lockfile's entry carries its integrity, which must be its pin's).
// --ch-local: this ch-local packed from the release checkout (npm pack). Its
//   entry's integrity is filled in at install from the digest its provenance
//   verifies (lib/npm-release.js fillLockfile): the lockfile is inside
//   ch-local's own tarball, so it can't carry that digest.
//
// Each tarball's package.json is read in memory (lib/tar.js readMembers),
// nothing unpacked. It refuses a tarball of another package, a ch-local whose
// version is not this checkout's, and a runtime package the file pins at
// another version or integrity. The lockfile is held to lib/lockfile-rules.js
// with those tarballs, and the whole file to lib/release-pins.js, before
// anything is written.
//
// It writes runtime.lockfile only; with --print it writes nothing and prints
// the lockfile. Never the pins, never a tag, never a publish. It reaches the
// npm registry for the dependencies' metadata (npm install
// --package-lock-only), as dogfood's builds do.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {readMembers} = require('../lib/tar');
const {integrityOf} = require('../lib/integrity');
const {tarballName} = require('../lib/unpack');
const {runtimeLockfile} = require('../lib/release');
const {lockfileProblem} = require('../lib/lockfile-rules');
const {parseReleasePins} = require('../lib/release-pins');

const RELEASE_PINS = path.join(__dirname, '..', 'lib', 'release-pins.json');
const SELF = require('../package.json');
const USAGE = 'usage: node scripts/runtime-lockfile.js --countinghouse <tarball> --ch-local <tarball> [--print]';

class StepError extends Error {}
const refuse = (why) => { throw new StepError(why); };

function parse(argv) {
  const a = {print: false};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--print') a.print = true;
    else if ((k === '--countinghouse' || k === '--ch-local') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) a[k.slice(2)] = argv[++i];
    else refuse(USAGE);
  }
  if (a.countinghouse == null || a['ch-local'] == null) refuse(USAGE);
  return a;
}

// a tarball -> {bytes, name, version}, from its package.json read in memory
function manifestOf(file) {
  let bytes, m;
  // (read as a bundled tarball: ch-local's bundles its dependencies under package/node_modules/, as npm packs it)
  try { bytes = fs.readFileSync(file); m = JSON.parse(String(readMembers(bytes, ['package.json'], {}, {bundled: true})['package.json'])); }
  catch (err) { refuse(`${file}: its package.json can't be read (${err.message})`); }
  return {bytes, name: m.name, version: m.version};
}

const defaultIo = () => ({node: process.execPath, exec: async (cmd, args, {cwd}) => {
  const r = spawnSync(cmd, args, {cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});
  return {status: r.status, stdout: r.stdout, stderr: r.stderr};
}});

async function main(argv, {stdout = process.stdout, stderr = process.stderr, releasePins = RELEASE_PINS, npmIo = defaultIo()} = {}) {
  try {
    const a = parse(argv);
    const doc = JSON.parse(fs.readFileSync(releasePins, 'utf8'));
    const runtime = doc.runtime;
    const given = {countinghouse: a.countinghouse, [SELF.name]: a['ch-local']};
    if (runtime == null || !Array.isArray(runtime.packages) || JSON.stringify([...runtime.packages].sort()) !== JSON.stringify(Object.keys(given).sort())) {
      refuse(`${releasePins}: its runtime packages are not ${Object.keys(given).join(' and ')}`);
    }
    const pins = {}; const tarballs = {};
    for (const name of runtime.packages) {
      const t = manifestOf(given[name]);
      if (t.name !== name) refuse(`${given[name]}: its package.json names ${t.name}, not ${name}`);
      if (name === SELF.name && t.version !== SELF.version) refuse(`${given[name]}: ${name} is ${t.version}, not this checkout's ${SELF.version}`);
      const integrity = integrityOf(t.bytes);
      const pinned = doc.pins != null ? doc.pins[name] : null;
      if (pinned != null && pinned.version !== t.version) refuse(`${given[name]}: ${name} is ${t.version}, not its pinned ${pinned.version}`);
      if (pinned != null && pinned.integrity !== integrity) refuse(`${given[name]}: ${name}'s integrity is not its pin's`);
      pins[name] = {version: t.version, integrity}; tarballs[name] = t.bytes;
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-runtime-lock-'));
    try {
      const release = path.join(work, 'release');
      fs.mkdirSync(release);
      for (const name of runtime.packages) fs.writeFileSync(path.join(release, tarballName(name, pins[name].version)), tarballs[name]);
      let lockfile;
      try { lockfile = await runtimeLockfile(npmIo, release, runtime, pins, path.join(work, 'lock')); }
      catch (err) { refuse(err.message); }
      const why = lockfileProblem(lockfile, {runtime: runtime.packages, pins, tarballs});
      if (why != null) refuse(why);
      if (a.print) { stdout.write(JSON.stringify(lockfile, null, 2) + '\n'); return 0; }
      const next = Object.assign({}, doc, {runtime: Object.assign({}, runtime, {lockfile})});
      const parsed = parseReleasePins(JSON.parse(JSON.stringify(next)));
      if (parsed.problem != null) refuse(parsed.problem);
      fs.writeFileSync(releasePins, JSON.stringify(next, null, 2) + '\n');
      stdout.write(`${releasePins}: runtime.lockfile written (${Object.keys(lockfile.packages).length - 1} entries), countinghouse ${pins.countinghouse.version} and ${SELF.name} ${pins[SELF.name].version}\n`);
      return 0;
    } finally { fs.rmSync(work, {recursive: true, force: true}); }
  } catch (err) {
    if (!(err instanceof StepError) && !(err instanceof SyntaxError) && err.code == null) throw err;
    stderr.write(`runtime-lockfile: ${err.message}; nothing was written\n`);
    return 1;
  }
}

module.exports = {main};
if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
