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
// nothing unpacked. It runs after the pins are written: it refuses a
// countinghouse the file doesn't pin, or pins at another version or
// integrity (so the lockfile carries the published bytes' integrity), a
// tarball of another package, and a ch-local whose version is not this
// checkout's. The lockfile is held to lib/lockfile-rules.js with those
// tarballs, every qs in it to the lowest version its line may have (QS_LOWEST),
// and the whole file, as written, to lib/release-pins.js (its size and floors
// included) before it is written, atomically (lib/atomic.js).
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
const {writeAtomic} = require('../lib/atomic');
const {compareVersions} = require('../lib/semver-order');

const RELEASE_PINS = path.join(__dirname, '..', 'lib', 'release-pins.json');
const SELF = require('../package.json');
const USAGE = 'usage: node scripts/runtime-lockfile.js --countinghouse <tarball> --ch-local <tarball> [--print]';

// The lowest qs a lockfile written here may have: a 6.14 or a 6.15 from its own line's, any other from the newest's
const QS_LOWEST = [['6.14.', '6.14.4'], ['6.15.', '6.15.5'], ['', '6.16.1']];

// -> null, or the first qs entry below its lowest, at any depth (an alias too: the entry's own name is the package's)
function qsProblem(lockfile) {
  for (const [key, entry] of Object.entries(lockfile.packages)) {
    const name = typeof entry.name === 'string' ? entry.name : key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (key === '' || name !== 'qs') continue;
    if (compareVersions(entry.version, entry.version) == null) return `the runtime lockfile has ${key} at ${JSON.stringify(entry.version)}, not a version`;
    const [, lowest] = QS_LOWEST.find(([line]) => entry.version.startsWith(line));
    if (compareVersions(entry.version, lowest) === -1) return `the runtime lockfile has ${key} at ${entry.version}, below ${lowest}, the lowest its line may have`;
  }
  return null;
}

class StepError extends Error {}
const refuse = (why) => { throw new StepError(why); };

function parse(argv) {
  const a = {print: false};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--print') a.print = true;
    else if ((k === '--countinghouse' || k === '--ch-local') && a[k.slice(2)] == null && i + 1 < argv.length && !argv[i + 1].startsWith('--')) a[k.slice(2)] = argv[++i];
    else refuse(USAGE);   // (an unknown argument, a value missing, or one given twice)
  }
  if (a.countinghouse == null || a['ch-local'] == null) refuse(USAGE);
  return a;
}

// a tarball -> {bytes, name, version}, from its package.json read in memory
function manifestOf(file) {
  let bytes, m;
  // (read as a bundled tarball: ch-local's bundles its dependencies under package/node_modules/, as npm packs it)
  try {
    bytes = fs.readFileSync(file);
    const member = readMembers(bytes, ['package.json'], {}, {bundled: true})['package.json'];
    m = member == null ? null : JSON.parse(String(member));
  } catch (err) { refuse(`${file}: its package.json can't be read (${err.message})`); }
  if (m == null || typeof m !== 'object' || typeof m.name !== 'string' || typeof m.version !== 'string') refuse(`${file}: it holds no package.json with a name and a version`);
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
    if (doc == null || typeof doc !== 'object') refuse(`${releasePins}: not a release-pins document`);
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
      // (countinghouse must be pinned already: its lockfile entry carries its pin's integrity; ch-local's own is filled in at install)
      const pinned = doc.pins != null && typeof doc.pins === 'object' ? doc.pins[name] : null;
      if (name !== SELF.name && pinned == null) refuse(`${name} is not pinned in ${releasePins}: write the pins first, then the lockfile`);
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
      const why = lockfileProblem(lockfile, {runtime: runtime.packages, pins, tarballs}) || qsProblem(lockfile);
      if (why != null) refuse(why);
      if (a.print) { stdout.write(JSON.stringify(lockfile, null, 2) + '\n'); return 0; }
      // (the bytes to be written are the ones checked, as a command reads them: a Buffer, so its size limit applies)
      const text = JSON.stringify(Object.assign({}, doc, {runtime: Object.assign({}, runtime, {lockfile})}), null, 2) + '\n';
      const parsed = parseReleasePins(Buffer.from(text));
      if (parsed.problem != null) refuse(parsed.problem);
      writeAtomic(releasePins, text);
      stdout.write(`${releasePins}: runtime.lockfile written (${Object.keys(lockfile.packages).length - 1} entries), countinghouse ${pins.countinghouse.version} and ${SELF.name} ${pins[SELF.name].version}\n`);
      return 0;
    } finally {
      // (a folder that can't be removed is said, never a failure of the step: the file is written or not by then)
      try { fs.rmSync(work, {recursive: true, force: true}); } catch (err) { stderr.write(`runtime-lockfile: ${work} could not be removed (${err.code || err.message})\n`); }
    }
  } catch (err) {
    if (!(err instanceof StepError) && !(err instanceof SyntaxError) && err.code == null) throw err;
    stderr.write(`runtime-lockfile: ${err.message}; nothing was written\n`);
    return 1;
  }
}

module.exports = {main};
if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`runtime-lockfile: ${err.stack || err}\n`); process.exitCode = 1; });
