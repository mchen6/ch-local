'use strict';
// A running start's heartbeat (its run.json's mtime, refreshed every
// HEARTBEAT_MS) and the host tag of its run directory: what start writes and
// collection (lib/gc.js) reads, apart from collection's own code, so start
// loads nothing of install's.
const HEARTBEAT_MS = 10 * 60 * 1000;
const STALE_MS = 3 * HEARTBEAT_MS;
const hostTag = (hostname) => String(hostname || 'host').replace(/[^A-Za-z0-9.-]/g, '_').slice(0, 64) || 'host';
// Whether a process on this machine is alive: what every io's `alive` is
// (bin/ch-local.js, the acceptance and dogfood scripts' own installs).
// Collection requires it (lib/gc.js), so a home's install never takes a
// running start for dead. EPERM: alive, another user's.
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

// What a start's runtime may have open, as its run.json says: `loaded`, what it runs, and `mayRun`, each module version it
// was asked to open and hasn't answered for yet, or not in a way that says what runs (lib/in-place.js writes it before
// the runtime is asked). Both {module: version, or a list of them}; a null in mayRun's list: a version not known
const isVersion = (x) => x === null || typeof x === 'string';
const isNames = (o) => o != null && typeof o === 'object' && !Array.isArray(o);
const namesVersions = (o) => isNames(o) && Object.values(o).every((v) => [].concat(v).every(isVersion));
// every module version it names, as name -> [versions]; a value that is no version is left out
function openIn(run) {
  const out = new Map();
  for (const o of [run.loaded, run.mayRun]) {
    if (!isNames(o)) continue;
    for (const [name, v] of Object.entries(o)) out.set(name, [...new Set([...(out.get(name) || []), ...[].concat(v).filter(isVersion)])]);
  }
  return out;
}
// -> the versions of `name` the run may have open, each once ([]: none); without a name, the modules it may have open.
// null: it can't be told (a run.json without mayRun, an earlier ch-local's, or one that isn't this shape; a version not
// known), which is never "not open"
function heldBy(run, name) {
  if (run == null || !namesVersions(run.loaded) || !namesVersions(run.mayRun)) return null;
  const open = openIn(run);
  if (name === undefined) return [...open.keys()];
  const versions = open.get(name) || [];
  return versions.includes(null) ? null : versions;
}

module.exports = {HEARTBEAT_MS, STALE_MS, hostTag, processAlive, openIn, heldBy};
