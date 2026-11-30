'use strict';
// A private file in a private directory, read as the native shim reads one
// (shim/src/trust.rs open_dir and open_in; countinghouse's shared-runtime
// design, #236, section 1, "The secret"), with one difference for now: on
// Windows the folder's ACL is read as a directory's, its inherit-only rules
// too (win-acl's privateProblem with {directory: true}), which trust.rs does
// not yet do:
//
// POSIX:
// - the directory is not a symlink, is a directory, is owned by the
//   effective uid, and is mode 0700 exactly;
// - the file is lstat'ed and must be a regular file; it is opened
//   O_NOFOLLOW | O_NONBLOCK (a FIFO never blocks the reader) and fstat'ed;
//   both stats must name the same file (device and inode); it is owned by
//   the effective uid and mode 0600 exactly.
// Windows: no reparse point (a symlink or a junction), and the directory's
// and the file's owner and DACL pass countinghouse's privateProblem rule
// (lib/win-acl.js).
//
// -> the file's bytes, at most `max`; throws an Error saying what failed.
const fs = require('node:fs');
const path = require('node:path');

const euid = () => (typeof process.geteuid === 'function' ? process.geteuid() : null);
const mode = (st) => st.mode & 0o7777;

// A refusal whose line already starts with the path (the access check's), said once
const refuseSaid = (line) => Object.assign(new Error(line), {code: 'NOT_PRIVATE'});
function refuse(file, why) {
  const e = new Error(`${file}: ${why}`);
  e.code = 'NOT_PRIVATE';
  return e;
}

// `me` is the effective uid (a test passes another)
function checkDirPosix(dir, me = euid()) {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) throw refuse(dir, 'it is a symbolic link');
  if (!st.isDirectory()) throw refuse(dir, 'it is not a directory');
  if (me != null && st.uid !== me) throw refuse(dir, `it is owned by uid ${st.uid}, not this user`);
  if (mode(st) !== 0o700) throw refuse(dir, `its mode is ${mode(st).toString(8).padStart(4, '0')}, not 0700`);
}

function readPosix(dir, name, max) {
  checkDirPosix(dir);
  const file = path.join(dir, name);
  const before = fs.lstatSync(file);
  if (!before.isFile()) throw refuse(file, 'it is not a regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (st.dev !== before.dev || st.ino !== before.ino) throw refuse(file, 'it changed while it was checked');
    if (!st.isFile()) throw refuse(file, 'it is not a regular file');
    if (euid() != null && st.uid !== euid()) throw refuse(file, `it is owned by uid ${st.uid}, not this user`);
    if (mode(st) !== 0o600) throw refuse(file, `its mode is ${mode(st).toString(8).padStart(4, '0')}, not 0600`);
    const buf = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, buf, 0, max + 1, 0);
    if (n > max) throw refuse(file, `it is larger than ${max} bytes`);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

// Windows: p not a symlink or junction (what lstat reports as a link), a
// directory or a regular file as isDir says, its owner and DACL passing
// privateProblem. `acl` is {fileAcl, privateProblem} (a test passes its own).
// (an install, and the daemon's start, write the folder's DACL afresh but
// never its owner (win-acl makePrivateDirs): a folder of ours with another's
// rules is put right by installing again, which puts back a checked copy; one
// another account owns is refused again, so it is moved aside first)
const INSTALL = '`npx @countinghouse/ch-local@latest install`';
const MAY_BE_CHANGED = `it may already have been changed: install ch-local again (${INSTALL}), which puts back a checked copy`;
const MAY_BE_CHANGED_OWNED = `it may already have been changed: move it aside, then install ch-local again (${INSTALL})`;
function checkPathWindows(p, isDir, acl = require('./win-acl')) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) throw refuse(p, 'it is a symbolic link or another reparse point');
  if (isDir ? !st.isDirectory() : !st.isFile()) throw refuse(p, isDir ? 'it is not a directory' : 'it is not a regular file');
  // (a folder's ACL as a directory's: its inherit-only rules flow into the files made in it, as win-acl's privateProblem reads them)
  const read = acl.fileAcl(p);
  const problem = acl.privateProblem(p, read, {directory: isDir});
  if (problem == null) return;
  // (a folder another account could change, or owns, may already have been
  // changed: never repaired -- what is in it is put back by a reinstall, as
  // the home is moved aside (lib/home.js), never re-owned for another's folder)
  const winAcl = require('./win-acl');
  // (read by the other reader: it changed kind since the lstat above, what a swap looks like: put back by a reinstall, never
  // repaired, as a folder another account could change)
  // (the path said once: the line already starts with it)
  if ((typeof(acl.readerMismatch) === 'function' ? acl : winAcl).readerMismatch(read, isDir)) throw refuseSaid(`${problem}; ${MAY_BE_CHANGED}`);
  const foreign = typeof(acl.foreignChange) === 'function' ? acl.foreignChange(read) : winAcl.foreignChange(read);
  // (owned by anyone but this user, SYSTEM or Administrators, the owners privateProblem and foreignChange take as one's own:
  // an elevated process's folders are owned by Administrators)
  const foreignOwner = read != null && typeof(read.owner) === 'string' && typeof(read.user) === 'string'
    && ![read.user, winAcl.SYSTEM, winAcl.ADMINISTRATORS].includes(read.owner);
  if (isDir && (foreign || foreignOwner)) throw refuseSaid(`${problem}; ${foreignOwner ? MAY_BE_CHANGED_OWNED : MAY_BE_CHANGED}`);
  // (a folder: how to make it this user's alone, as the credential store says it, when win-acl can name the commands)
  const hint = isDir && typeof(acl.fixHint) === 'function' ? acl.fixHint(p, read, {directory: true}) : (isDir ? winAcl.fixHint(p, read, {directory: true}) : null);
  throw refuseSaid(`${problem}${hint != null ? `; to make it this user's alone, in Windows PowerShell (powershell.exe):\n  ${hint}` : ''}`);
}

// (cold-start part 3: the folder's ACL and the file's in one PowerShell run,
// read at the moment of this read and kept for it alone, so nothing read
// earlier is used; win-acl prefetch never reads through a link, and a failed
// read gets today's single read and its error)
function readWindows(dir, name, max, acl) {
  const file = path.join(dir, name);
  // (a path the run couldn't answer: the caller's own single read)
  const reading = typeof acl.prefetch === 'function' ? Object.assign({}, acl, {fileAcl: acl.prefetch([dir, file], {single: acl.fileAcl})}) : acl;
  for (const [p, isDir] of [[dir, true], [file, false]]) checkPathWindows(p, isDir, reading);
  const data = fs.readFileSync(file);
  if (data.length > max) throw refuse(file, `it is larger than ${max} bytes`);
  return data;
}

// acl: {fileAcl, privateProblem, prefetch} on Windows, a test's (else win-acl's)
function readPrivateIn(dir, name, max, platform = process.platform, acl = null) {
  return platform === 'win32' ? readWindows(dir, name, max, acl || require('./win-acl')) : readPosix(dir, name, max);
}

module.exports = {readPrivateIn, checkDirPosix, checkPathWindows};
