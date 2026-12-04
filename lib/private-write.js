'use strict';
// A small file only this user may read, written whole (the daemon's
// daemon.json and failed.json; start's held-back file, A-firstrun d1).
const fs = require('node:fs');
const path = require('node:path');

// dir/name, written whole: through a temporary file created exclusively, 0600
// (on Windows with an owner-only DACL, in the call that creates it:
// win-acl createPrivate, protected, nothing inherited from the directory),
// then renamed in place, which keeps it. `platform` and `acl` are for tests.
function writePrivate(dir, name, text, {platform = process.platform, acl = null} = {}) {
  const file = path.join(dir, name);
  const temp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  let placed = false;
  try {
    if (platform === 'win32') (acl || require('./win-acl')).createPrivate(temp, text);
    else {
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, text);
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.renameSync(temp, file);
    placed = true;
  } finally {
    if (!placed) { try { fs.unlinkSync(temp); } catch (e) { /* gone */ } }
  }
}

// dirs, each made in turn if missing (never its parent: one an uninstall
// removed is not made again -- the medium on A9's round, 2) and owner-only:
// 0700 on POSIX; on Windows (C4c) a protected DACL (this user and SYSTEM,
// inherited by what is made in them), which must then pass privateProblem,
// checked as directories (an inherit-only rule for anyone else flows into
// the files), in one PowerShell run. None may be a link or a junction:
// chmod or the DACL would follow it, to its target (the review of #39), and
// the folder be another place than the one checked. -> {} or {problem, code}
// (code: the system's error code, ELOOP for a link or junction, ENOTDIR for
// another non-folder, EACCES for a DACL that didn't come out private)
// (the daemon's run/ and run/daemon, start's run/)
// onlyMissing (Windows): the DACL set only on a folder made now, one already
// there checked as not a link only -- for a caller that runs at every start,
// in a home checked private, whose folders inherit from it.
function ensurePrivateDirs(dirs, {platform = process.platform, winAcl = null, onlyMissing = false} = {}) {
  if (platform !== 'win32') {
    for (const d of dirs) {
      try { fs.mkdirSync(d, {mode: 0o700}); } catch (e) { if (e.code !== 'EEXIST') return {problem: `its run directory ${d} could not be made (${e.code || e.message})`, code: e.code}; }
      let st;
      try { st = fs.lstatSync(d); } catch (e) { return {problem: `its run directory ${d} could not be read (${e.code || e.message})`, code: e.code}; }
      if (st.isSymbolicLink() || !st.isDirectory()) return notDir(d, st.isSymbolicLink());
      // (through a descriptor opened without following a link, never the path: a link swapped in after the check
      // above is refused, its target never changed)
      let fd = null;
      try {
        fd = fs.openSync(d, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0));
        const now = fs.fstatSync(fd);
        if (!now.isDirectory() || now.ino !== st.ino || now.dev !== st.dev) return notDir(d, true);
        fs.fchmodSync(fd, 0o700);
      } catch (e) {
        if (e.code === 'ELOOP' || e.code === 'ENOTDIR') return notDir(d, e.code === 'ELOOP');
        // (its owner read, as the check above found it: another user's, the likely cause said)
        const other = e.code === 'EPERM' && typeof process.geteuid === 'function' && st.uid !== process.geteuid();
        return {problem: `its run directory ${d} could not be made private (${e.code || e.message}${other ? ': it belongs to another user, as after a `sudo` run' : ''})`, code: e.code};
      } finally {
        if (fd != null) try { fs.closeSync(fd); } catch (e) { /* closed */ }
      }
    }
    return {};
  }
  const missing = [];
  for (const d of dirs) {
    let st = null;
    try { st = fs.lstatSync(d); } catch (e) { if (e.code !== 'ENOENT') return {problem: `its run directory ${d} could not be read (${e.code || e.message})`, code: e.code}; }
    if (st != null && (st.isSymbolicLink() || !st.isDirectory())) return notDir(d, st.isSymbolicLink());
    if (st == null) missing.push(d);
  }
  if (onlyMissing) {
    if (missing.length === 0) return {};
    dirs = missing;
  }
  const acl = winAcl || require('./win-acl');
  let read;
  try {
    read = acl.makePrivateDirs(dirs, dirs);
  } catch (e) {
    return {problem: `its run directory could not be made private (${e.code || e.message})`, code: e.code};
  }
  for (let i = 0; i < dirs.length; i++) {
    const why = acl.privateProblem(`its run directory ${dirs[i]}`, read[i], {directory: true});
    if (why != null) return {problem: why, code: 'EACCES'};
  }
  return {};
}

const notDir = (d, link) => ({problem: `its run directory ${d} is not a directory (a link or a junction is refused)`, code: link ? 'ELOOP' : 'ENOTDIR'});

module.exports = {writePrivate, ensurePrivateDirs};
