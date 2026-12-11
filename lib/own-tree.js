'use strict';
// A user's own module folder, judged, hashed and copied into the home
// (B-own-add; the own-modules design §2.1). The same rules the runtime's
// profile validation applies (countinghouse lib/own-module-check.js),
// checked here again since this copy is what loads:
//   - checkFolder: an absolute folder reached through no link, neither
//     inside the home nor holding it; walked by lstat alone first -- a link,
//     a file with a second name, anything neither a file nor a folder, more
//     than MAX_ENTRIES entries or MAX_TREE_BYTES, a node_modules folder, a
//     native file -- and only then package.json and api.json read, plainly
//     (no link followed, no blocking, a regular file under one name,
//     bounded): a package name not in @countinghouse/, role "scenario", no
//     npm dependencies, a device friendlyName.
//   - treeHash: sha256 over the sorted (relative path, kind, executable bit,
//     sha256 of content) of every entry: the identity a yes binds to.
//   - placeCopy: the folder copied into <own>/<name>/<tree>.new-<random>,
//     the copy hashed -- it must be the tree the user saw -- then renamed
//     to <own>/<name>/<tree>/ with its marker <tree>.json (ch-local's own,
//     so gc and remove-module may take it).
// Answers name files, never their content.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {PACKAGE, endsTrimmed} = require('./names');
const {writeAtomic} = require('./atomic');
const {terminalText, chLocal, folderArg} = require('./command-line');

const MAX_ENTRIES = 20000;
const MAX_TREE_BYTES = 16 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies'];
const PLAIN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
const isWin = () => process.platform === 'win32';
const norm = (p) => (isWin() ? p.toLowerCase() : p);
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

// whether p is root or inside it (real paths); <root>/..mine is inside
function inside(p, root) {
  const rel = path.relative(norm(root), norm(p));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Each folder on the way to an absolute, resolved path, from just below its
// root down to the path: the root (a drive, a UNC share) never a part (split
// on the separator, a Windows path's first part is its drive: countinghouse
// #499 looked up C:\\C:). p: the path flavour (a test pins both on every OS).
function pathsOnTheWay(resolved, p = path) {
  const root = p.parse(resolved).root;
  const out = [];
  let at = root;
  for (const part of resolved.slice(root.length).split(p.sep).filter((s) => s !== '')) {
    at = p.join(at, part);
    out.push(at);
  }
  return out;
}

// A file's bytes, read only if it is a plain one: opened without following
// a link and without blocking, judged on its descriptor. Throws ENOTPLAIN.
function readPlain(file, maxBytes) {
  const fd = fs.openSync(file, PLAIN_FLAGS);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) throw Object.assign(new Error('not a plain file'), {code: 'ENOTPLAIN'});
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

// Every entry under dir, by lstat alone: [{rel, kind: 'dir'|'file', exec,
// size}] sorted by rel, and the problems that stop any read
function walk(dir) {
  const entries = [];
  const problems = [];
  const links = [];
  const twice = [];
  const special = [];
  let bytes = 0;
  let over = false;
  const visit = (at, rel) => {
    if (over) return;
    let names;
    try { names = fs.readdirSync(at); } catch (e) { problems.push(`${rel === '' ? '.' : terminalText(rel, 120)} cannot be read`); return; }
    for (const name of names.sort()) {
      if (over) return;
      if (entries.length >= MAX_ENTRIES) { over = true; return; }
      const full = path.join(at, name);
      const r = rel === '' ? name : `${rel}/${name}`;
      let st;
      try { st = fs.lstatSync(full); } catch (e) { problems.push(`${terminalText(r, 120)} cannot be read`); continue; }
      if (st.isSymbolicLink()) { links.push(r); continue; }
      if (st.isDirectory()) {
        if (name === 'node_modules') problems.push('the folder has a node_modules folder: an own module has none in this release; copy the code it needs into its folder');
        entries.push({rel: r, kind: 'dir', exec: false, size: 0});
        visit(full, r);
      } else if (st.isFile()) {
        if (st.nlink > 1) twice.push(r);
        if (name.endsWith('.node') || name === 'binding.gyp') problems.push(`${terminalText(r, 120)} is native code: an own module holds none`);
        bytes += st.size;
        entries.push({rel: r, kind: 'file', exec: (st.mode & 0o111) !== 0, size: st.size});
      } else {
        special.push(r);
      }
    }
  };
  visit(dir, '');
  // (names as a terminal shows them: an odd name moves no cursor)
  const few = (list) => `${list.slice(0, 3).map((n) => terminalText(n, 80)).join(', ')}${list.length > 3 ? ', …' : ''}`;
  if (over) problems.push(`the folder has more than ${MAX_ENTRIES} entries`);
  if (links.length > 0) problems.push(`the folder holds a link (${few(links)}): an own module's files are its own, never links`);
  if (twice.length > 0) problems.push(`the folder holds a file with a second name (${few(twice)}): an own module's files are its own, one name each`);
  if (special.length > 0) problems.push(`the folder holds something that is neither a file nor a folder (${few(special)}): an own module holds files only`);
  if (bytes > MAX_TREE_BYTES) problems.push(`the folder holds more than ${MAX_TREE_BYTES / (1024 * 1024)} MiB of files`);
  return {entries, problems};
}

// input: the folder the user named; home: the ch-local home -> {real, pkg,
// spec, entries} or {problems: [message]} (the first a path refusal alone)
function checkFolder(input, home) {
  if (typeof input !== 'string' || input === '' || input.includes('\0') || !path.isAbsolute(path.resolve(input))) return {problems: ['name your module\'s folder']};
  const resolved = path.resolve(input);
  // no link on the way: each part of the path as written, from its root
  for (const at of pathsOnTheWay(resolved)) {
    let st;
    try { st = fs.lstatSync(at); } catch (e) { return {problems: ['the folder is not there']}; }
    if (st.isSymbolicLink()) return {problems: ['the path goes through a link: name the folder by its real path']};
  }
  let st;
  try { st = fs.statSync(resolved); } catch (e) { return {problems: ['the folder is not there']}; }
  if (!st.isDirectory()) return {problems: ['the path is not a folder']};
  const real = fs.realpathSync.native(resolved);
  let homeReal = null;
  try { homeReal = fs.realpathSync.native(home); } catch (e) { homeReal = null; }
  if (homeReal != null && inside(real, homeReal)) return {problems: ['the folder is inside the ch-local home: keep your own module\'s folder elsewhere']};
  if (homeReal != null && inside(homeReal, real)) return {problems: ['the folder holds the ch-local home: name your module\'s own folder']};
  // the walk first: nothing read until it passes
  const {entries, problems} = walk(real);
  if (problems.length > 0) return {problems};
  // (the bytes kept: what the question shows must be what is hashed)
  let pkg;
  let pkgBytes;
  try { pkgBytes = readPlain(path.join(real, 'package.json'), MAX_JSON_BYTES); pkg = JSON.parse(pkgBytes.toString('utf8')); } catch (e) { return {problems: ['package.json cannot be read as JSON']}; }
  if (!isObject(pkg)) return {problems: ['package.json is not a JSON object']};
  const out = [];
  if (typeof pkg.name !== 'string' || !PACKAGE.test(pkg.name)) out.push('package.json\'s name is not a package name');
  else if (pkg.name.startsWith('@countinghouse/')) out.push('The @countinghouse/ scope is countinghouse\'s own: give your module another name.');
  // (Windows drops a trailing dot: "my-tool." would be my-tool's data)
  else if (endsTrimmed(pkg.name)) out.push('package.json\'s name ends in a dot: on Windows that is another module\'s name; give your module another name.');
  if (typeof pkg.version !== 'string' || pkg.version === '' || pkg.version.length > 64) out.push('package.json has no version');
  // (shown in the question: nothing in it may move the terminal's cursor)
  else if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(pkg.version)) out.push('package.json\'s version is not a plain version: letters, digits, ".", "+" and "-" only');
  const ch = isObject(pkg.countinghouse) ? pkg.countinghouse : null;
  if (ch == null || ch.role !== 'scenario') out.push('An own module is a scenario: set "countinghouse": {"role": "scenario"} in its package.json, or its tools are never listed.');
  const declared = DEPENDENCY_FIELDS.filter((f) => pkg[f] != null && (Array.isArray(pkg[f]) ? pkg[f].length > 0 : (isObject(pkg[f]) && Object.keys(pkg[f]).length > 0)));
  if (declared.length > 0) out.push(`package.json declares npm dependencies (${declared.join(', ')}): an own module has none in this release; copy the code it needs into its folder`);
  let spec = null;
  let specBytes = null;
  try { specBytes = readPlain(path.join(real, 'api.json'), MAX_JSON_BYTES); spec = JSON.parse(specBytes.toString('utf8')); } catch (e) { out.push('api.json cannot be read as JSON'); }
  const friendlyName = (spec != null && isObject(spec.device)) ? spec.device.friendlyName : null;
  if (spec != null && (typeof friendlyName !== 'string' || friendlyName === '' || friendlyName.length > 64)) out.push('api.json has no device friendlyName');
  if (out.length > 0) return {problems: out};
  return {real, pkg, spec, entries, pkgBytes, specBytes};
}

// dir (a checked folder, or a copy) and its entries -> the tree's sha256.
// capture: {<rel>: null, ...}, each filled with the bytes hashed for that
// file (add-module: the package.json and api.json the question showed);
// entryHashes: a Map filled, in the same pass, with each entry's own part
// of the hash (rel -> 'dir', or the executable bit and the content's sha256),
// so a caller compares entries without reading the files twice
function treeHash(dir, entries, capture = null, entryHashes = null) {
  const h = crypto.createHash('sha256');
  for (const e of entries) {
    if (e.kind === 'dir') {
      h.update(`${e.rel}\0dir\n`);
      if (entryHashes != null) entryHashes.set(e.rel, 'dir');
    } else {
      const bytes = readPlain(path.join(dir, ...e.rel.split('/')), MAX_TREE_BYTES);
      if (capture != null && Object.prototype.hasOwnProperty.call(capture, e.rel)) capture[e.rel] = bytes;
      const content = crypto.createHash('sha256').update(bytes).digest('hex');
      h.update(`${e.rel}\0file\0${e.exec ? 'x' : '-'}\0${content}\n`);
      if (entryHashes != null) entryHashes.set(e.rel, `${e.exec ? 'x' : '-'}${content}`);
    }
  }
  return h.digest('hex');
}

// A copy made read-only (the own-modules design §2.1 step 4; the
// reviewer's high on #113, 2): each file 0444 (0555 when executable: the
// hash keeps that bit), each folder 0555, the deepest first. On Windows a
// file's chmod sets its read-only attribute, and a folder's does nothing.
// So a change to a copy takes an explicit chmod first. (A same-user process
// that does that can still edit it; start and the applier re-check the
// hash, a worker's spawn does not: R6, a 1.1 row.)
// A path's mode set on the entry itself, never through a link (the medium
// on #113's round 1). POSIX: opened with O_NOFOLLOW (a link: ELOOP) and
// O_NONBLOCK, then fchmod'ed, so an entry swapped for a link after an lstat
// changes nothing outside. Windows -- the one Windows-only boundary here --
// refuses fchmod on a handle opened to read (EPERM: the reviewer on #113 at
// 10220b9), and its chmod only sets or clears the read-only attribute: an
// entry lstat finds a link (or junction) is refused there, any other is
// chmod'ed by path. (A link swapped in between lstat and chmod needs the
// symlink privilege on Windows: the reparse residual, a 1.1 row.) platform:
// a test's, so both branches run on every OS.
function chmodNoFollow(p, mode, platform = process.platform) {
  if (platform === 'win32') {
    if (fs.lstatSync(p).isSymbolicLink()) throw Object.assign(new Error(`ELOOP: a link is not followed, '${p}'`), {code: 'ELOOP'});
    fs.chmodSync(p, mode);
    return;
  }
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try { fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
}
function lockCopy(dir) {
  const visit = (at) => {
    for (const name of fs.readdirSync(at)) {
      const full = path.join(at, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { visit(full); chmodNoFollow(full, 0o555); } else if (st.isFile()) chmodNoFollow(full, (st.mode & 0o111) !== 0 ? 0o555 : 0o444);
    }
  };
  visit(dir);
  chmodNoFollow(dir, 0o555);
}
// The opposite, before ch-local deletes a copy (gc, remove-module,
// uninstall, a repair): every folder and file under root writable by its
// owner again, by lstat, never through a link. Missing: nothing to do.
function unlockTree(root) {
  let st;
  try { st = fs.lstatSync(root); } catch (e) { return; }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) { chmodNoFollow(root, (st.mode & 0o777) | 0o600); return; }
  if (!st.isDirectory()) return;
  chmodNoFollow(root, (st.mode & 0o777) | 0o700);
  for (const name of fs.readdirSync(root)) unlockTree(path.join(root, name));
}

// the copy's folder and marker for a module and tree
const copyDir = (where, name, tree) => path.join(where.own, ...name.split('/'), tree);
const markerOf = (where, name, tree) => `${copyDir(where, name, tree)}.json`;

// Copies the checked folder into the home: staged, hashed -- the copy must
// hash to `tree`, what the user saw -- then renamed in, its marker last.
// -> the copy's folder. Throws when the folder changed since it was hashed
// (OWN_TREE_CHANGED). The caller holds packs.lock.
function placeCopy(where, name, real, entries, tree, {now = () => new Date()} = {}) {
  const dir = copyDir(where, name, tree);
  // (a whole copy that still hashes so is kept; one changed since is
  // replaced: adding the folder again repairs it)
  if (copyIntact(where, name, tree)) return dir;
  const stage = `${dir}.new-${crypto.randomBytes(4).toString('hex')}`;
  // (each folder here private to this user -- the copies are the user's own
  // code -- made so, or kept so when an earlier one made it otherwise)
  fs.mkdirSync(path.dirname(dir), {recursive: true, mode: 0o700});
  if (process.platform !== 'win32') {
    for (let at = path.dirname(dir); at.length >= where.own.length && at.startsWith(where.own); at = path.dirname(at)) chmodNoFollow(at, 0o700);
  }
  try {
    fs.mkdirSync(stage, {mode: 0o755});
    for (const e of entries) {
      const to = path.join(stage, ...e.rel.split('/'));
      if (e.kind === 'dir') { fs.mkdirSync(to, {mode: 0o755}); continue; }
      fs.writeFileSync(to, readPlain(path.join(real, ...e.rel.split('/')), MAX_TREE_BYTES), {mode: e.exec ? 0o755 : 0o644, flag: 'wx'});
    }
    const copied = walk(stage);
    if (copied.problems.length > 0 || treeHash(stage, copied.entries) !== tree) {
      throw Object.assign(new Error('the folder changed while it was being added: run add-module again'), {code: 'OWN_TREE_CHANGED'});
    }
    // (a copy there that is not whole goes only now, the new one verified:
    // made writable first, its marker removed only then -- a failure
    // before that leaves it marked, so gc and remove-module still take it:
    // the medium on #113's round 1, the reviewer's re-probe)
    if (fs.existsSync(dir)) {
      unlockTree(dir);
      fs.rmSync(markerOf(where, name, tree), {force: true});
      fs.rmSync(dir, {recursive: true, force: true});
    }
    fs.renameSync(stage, dir);
    lockCopy(dir);
  } finally {
    fs.rmSync(stage, {recursive: true, force: true});
  }
  writeAtomic(markerOf(where, name, tree), `${JSON.stringify({name, tree, placedAt: now().toISOString()})}\n`);
  return dir;
}

// -> the bytes of one file (rel) of the copy at <own>/<name>/<tree>, read
// once while the whole copy is hashed, or null when the copy is not whole or
// no longer hashes to tree: what is used is what was hashed (the medium on
// B-own-settings, 3)
function readIntact(where, name, tree, rel) {
  const dir = copyDir(where, name, tree);
  try {
    const marker = JSON.parse(fs.readFileSync(markerOf(where, name, tree), 'utf8'));
    if (marker == null || marker.name !== name || marker.tree !== tree) return null;
    const w = walk(dir);
    if (w.problems.length > 0) return null;
    const capture = {[rel]: null};
    return treeHash(dir, w.entries, capture) === tree && capture[rel] != null ? capture[rel] : null;
  } catch (e) {
    return null;
  }
}

// An own module whose copy is not as it was added: why, as a start and credentials list say it
const copyChanged = (where, from) => `its files changed since you added it: run \`${chLocal(where, `add-module ${folderArg(from)}`)}\` again`;

// -> whether the copy at <own>/<name>/<tree> is whole (its marker) and
// still hashes to tree (the start's check: a changed copy is never loaded)
// 'intact' | 'changed' | 'gone': gone only when the copy's directory is not
// there at all (E10: said apart from changed). Anything else not intact --
// there but unreadable, its marker missing, its hash another -- is changed
function copyState(where, name, tree) {
  try {
    fs.lstatSync(copyDir(where, name, tree));
  } catch (e) {
    if (e.code === 'ENOENT') return 'gone';
    return 'changed';
  }
  return copyIntact(where, name, tree) ? 'intact' : 'changed';
}

function copyIntact(where, name, tree) {
  const dir = copyDir(where, name, tree);
  try {
    const marker = JSON.parse(fs.readFileSync(markerOf(where, name, tree), 'utf8'));
    if (marker == null || marker.name !== name || marker.tree !== tree) return false;
    const w = walk(dir);
    return w.problems.length === 0 && treeHash(dir, w.entries) === tree;
  } catch (e) {
    return false;
  }
}

module.exports = {copyChanged, readIntact, chmodNoFollow, lockCopy, unlockTree, pathsOnTheWay, checkFolder, treeHash, placeCopy, copyIntact, copyState, copyDir, markerOf, readPlain, walk, MAX_ENTRIES, MAX_TREE_BYTES};
