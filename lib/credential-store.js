'use strict';
// The credentials ch-local holds, each bound to one module (#413 section
// 6.3; L5a): entered at a terminal, or on standard input with the origin it
// is for (`ch-local credentials add`). Never from the conversation, a client
// config or a client's environment; never printed, logged or recorded;
// modules never reach the ch-local home.
//
//   <home>/credentials/credentials.json, version 2:
//   {"v": 2, "modules": {"<package>": {"<VARIABLE>":
//      {"origin": "<https origin>", "source": "gh"} |
//      {"origin": "<https origin>", "source": "stored", "value": "..."}}}}
//
// An entry is the binding: this value, for this module's credential of this
// name, to this origin. At most 64 entries, the file at most 512 KiB. A file
// that is not of this form is refused, naming the entry and never a value.
//
// Version 1 ({"v": 1, "values": {"<VARIABLE>": {value, module}}}, ch-local
// before L5a) is read as it is (readStore's {version: 1, values}); what its
// entries bind is lib/module-credentials.js's to say (section 10). The first
// add or remove writes version 2.
//
// The directory and the file are this user's alone, checked, never
// repaired: one that fails a check is refused, saying the path, what was
// seen, and how to fix it, and nothing is written through it or beside it.
// - POSIX: the directory not a link, owned by this user, mode 0700 (nothing
//   for group or others); the file through lib/own-file.js (no link, owned
//   by this user, nothing for group or others, written by an exclusive
//   temporary file renamed into place, 0600).
// - Every change (add, remove, uninstall's removal) is made under the
//   store's lock, <home>/credentials.lock (lib/lock.js's protocol with its
//   started and ageOtherHosts options; post-rel cred-race): bind and unbind
//   take the `held` withStoreLock hands its function (branded: one it
//   minted), and check it is still this holder's before credentials/ is
//   made and just before the file is replaced or removed. No write without
//   it. start and list only read: each write is a whole file
//   renamed into place.
// - Windows: the directory's and the file's owner and DACL pass
//   lib/win-acl.js privateProblem (a new directory gets a protected
//   owner-only DACL, and each write is a file made private before it is
//   renamed into place). Another program running as this user can read the
//   file, as it can read gh's own token: the limit the docs state.
const fs = require('node:fs');
const path = require('node:path');
// (through the module object: one seam a test can stub for every read)
const ownFile = require('./own-file');

const DIR = 'credentials';
const LOCK = 'credentials.lock';
const FILE = 'credentials.json';
// The endpoint each key was given for (2b), beside the keys and never in their file: a released ch-local reads
// credentials.json by exact keys and would refuse the whole store for one field more. Read and written as it is.
const ENDPOINTS = 'endpoints.json';
const MAX_BYTES = 512 * 1024;
const MAX_ENTRIES = 64;
// a variable, as the runtime reads a declaration's (countinghouse
// lib/remote/declaration.js VARIABLE, copied: test/credentials.test.js
// pins the copy), so every declaration the runtime takes can get a key (the
// Reviewer's high review of L5a, 2)
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// a value: 8 to 4096 visible ASCII characters, no space, so that it is a
// safe header value (section 6.2)
const VALUE = /^[\x21-\x7e]{8,4096}$/;
// version 1's own value grammar (its entries are read as they were written)
const V1_VALUE = /^[A-Za-z0-9_]{8,255}$/;
const SOURCES = ['gh', 'stored'];
// the one origin a gh login's token is ever for (section 6.8): an entry
// that pairs gh with another is refused at add, and at use for its module
// alone (lib/module-credentials.js stateOf), so one hand-written entry never
// takes the whole store down (the Fable pass on L5a, F5)
const GH_ORIGIN = 'https://api.githubcopilot.com';
// an https origin as the runtime reads a declaration's: scheme, host and
// port, nothing else (the same string URL.origin gives back)
function isOrigin(o) {
  if (typeof o !== 'string') return false;
  let u;
  try { u = new URL(o); } catch (e) { return false; }
  return u.protocol === 'https:' && u.origin === o;
}
const {PACKAGE} = require('./names');

class StoreProblem extends Error {
  constructor(message, code = 'CREDENTIALS_NOT_PRIVATE') {
    super(message);
    this.code = code;
  }
}

const paths = (home) => ({dir: path.join(home, DIR), file: path.join(home, DIR, FILE), endpoints: path.join(home, DIR, ENDPOINTS)});
const isWindows = (platform) => platform === 'win32' || process.platform === 'win32';
const euid = () => (typeof process.geteuid === 'function' ? process.geteuid() : null);

// The directory, checked as it is. -> 'ok' | 'missing'; throws StoreProblem.
// create: make it when missing (0700; on Windows a protected owner-only DACL)
function checkDir(dir, {platform = process.platform, acl = null, create = false} = {}) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw new StoreProblem(`${dir} could not be read (${e.code || e.message})`);
    if (!create) return 'missing';
    try {
      fs.mkdirSync(dir, {mode: 0o700});
    } catch (made) {
      // another made it meanwhile: checked as found, below
      if (made.code !== 'EEXIST') throw new StoreProblem(`${dir} could not be made (${made.code || made.message})`, 'CREDENTIALS_WRITE');
    }
    if (isWindows(platform)) {
      const [made] = (acl != null && acl.makePrivateDirs ? acl : require('./win-acl')).makePrivateDirs([dir], [dir]);
      const why = (acl != null && acl.privateProblem ? acl : require('./win-acl')).privateProblem(dir, made, {directory: true});
      // (the check's line starts with the path: said once)
      if (why != null) throw new StoreProblem(why);
    }
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink()) throw new StoreProblem(`${dir} is a link; remove it (ch-local makes the directory itself) and run the command again`);
  if (!st.isDirectory()) throw new StoreProblem(`${dir} is not a directory; remove it and run the command again`);
  if (isWindows(platform)) {
    const winAcl = require('./win-acl');
    let read;
    try { read = (acl != null && acl.fileAcl ? acl.fileAcl : winAcl.fileAcl)(dir); } catch (e) { throw new StoreProblem(`${dir}: its access list could not be read (${e.code || e.message})`); }
    const why = (acl != null && acl.privateProblem ? acl.privateProblem : winAcl.privateProblem)(dir, read, {directory: true});
    if (why != null) {
      const hint = winAcl.fixHint(dir, read, {directory: true});
      // (a rule other than a plain allow or deny, which the lines leave in place: said after them, and what it costs)
      // (the command as every other credential line names it: this home's launcher, or the npx form)
      const where = require('./home').layout({COUNTINGHOUSE_HOME: path.dirname(dir)});
      const add = () => require('./command-line').chLocal(where, 'credentials add <module>');
      const notRemoved = (hint != null && read != null && read.otherAces !== false)
        ? `\nThese lines don't remove the rule that isn't a plain allow or deny; if the folder is still refused after them, move it aside and add your credentials again (${add()}), which makes a new folder.`
        : '';
      throw new StoreProblem(`${why}${hint != null ? `; to make it this user's alone, in Windows PowerShell (powershell.exe):\n  ${hint}${notRemoved}` : ''}`);
    }
    return 'ok';
  }
  // the directory itself, opened without following a link, as it is now
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const at = fs.fstatSync(fd);
    if (!at.isDirectory()) throw new StoreProblem(`${dir} is not a directory`);
    if (euid() != null && at.uid !== euid()) throw new StoreProblem(`${dir} is owned by uid ${at.uid}, not this user; remove it and run the command again`);
    const mode = at.mode & 0o777;
    if ((mode & 0o077) !== 0) throw new StoreProblem(`${dir} is open to others (mode ${mode.toString(8).padStart(4, '0')}); make it this user's alone: chmod 700 "${dir}"`);
  } finally {
    fs.closeSync(fd);
  }
  return 'ok';
}

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const exactly = (o, keys) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());

// text -> {version: 2, modules: Map(module -> Map(variable -> entry))} or
// {version: 1, values: Map(variable -> {value, module})}; throws StoreProblem
function parse(text, file) {
  const bad = (why) => new StoreProblem(`${file} is not a credentials file (${why}); remove it and add the credentials again`, 'CREDENTIALS_INVALID');
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw bad('not JSON'); }
  if (isObject(doc) && doc.v === 1) return {version: 1, values: parseV1(doc, bad)};
  if (!isObject(doc) || !exactly(doc, ['v', 'modules']) || doc.v !== 2 || !isObject(doc.modules)) throw bad('not {v: 2, modules}');
  const modules = new Map();
  let count = 0;
  for (const module of Object.keys(doc.modules)) {
    if (!PACKAGE.test(module)) throw bad('an entry that is not a package name');
    const vars = doc.modules[module];
    if (!isObject(vars)) throw bad(`the entry for ${module} is not an object`);
    const out = new Map();
    for (const variable of Object.keys(vars)) {
      count += 1;
      if (count > MAX_ENTRIES) throw bad(`more than ${MAX_ENTRIES} entries`);
      if (!VARIABLE.test(variable)) throw bad(`an entry of ${module} that is not a variable name`);
      const e = vars[variable];
      // the module and the name only: never the value
      const at = `${module} ${variable}`;
      if (!isObject(e) || !isOrigin(e.origin) || !SOURCES.includes(e.source)) throw bad(`the entry for ${at} is not {origin, source}`);
      // (exactly as a released ch-local reads it: an endpoint is never here, but in endpoints.json)
      if (e.source === 'gh' && !exactly(e, ['origin', 'source'])) throw bad(`the entry for ${at} is not {origin, source: "gh"}`);
      if (e.source === 'stored' && (!exactly(e, ['origin', 'source', 'value']) || typeof e.value !== 'string' || !VALUE.test(e.value))) throw bad(`the entry for ${at} is not {origin, source: "stored", value}`);
      out.set(variable, entryOf(e));
    }
    if (out.size > 0) modules.set(module, out);
  }
  return {version: 2, modules};
}
function parseV1(doc, bad) {
  if (!exactly(doc, ['v', 'values']) || !isObject(doc.values)) throw bad('not {v: 1, values}');
  const names = Object.keys(doc.values);
  if (names.length > MAX_ENTRIES) throw bad(`more than ${MAX_ENTRIES} entries`);
  const out = new Map();
  for (const name of names) {
    const e = doc.values[name];
    if (!VARIABLE.test(name)) throw bad('an entry that is not a variable name');
    if (!isObject(e) || !exactly(e, ['value', 'module']) || typeof e.value !== 'string' || !V1_VALUE.test(e.value) || typeof e.module !== 'string' || !PACKAGE.test(e.module)) {
      // the name only: never the value
      throw bad(`the entry for ${name} is not {value, module}`);
    }
    out.set(name, {value: e.value, module: e.module});
  }
  return out;
}

// home -> parse()'s answer: {version: 2, modules} empty when there is none.
// Throws StoreProblem for a directory or file that fails a check.
const empty = () => ({version: 2, modules: new Map()});
function readStore(home, {platform = process.platform, acl = null} = {}) {
  const {dir, file, endpoints} = paths(home);
  // (Windows: the folder's, the keys' and the endpoints' ACLs in one batch, for this read only)
  const prefetched = prefetchFor([dir, file, endpoints], {platform, acl});
  const bytes = readPrivate(home, file, {platform, acl, fix: 'remove it and add the credential again', prefetched});
  if (bytes == null) return empty();
  const read = parse(bytes.toString('utf8'), file);
  // (the endpoints read with the keys, kept for a change made from this read: one batch, one read -- the medium on 2b)
  if (read.version === 2) withEndpoints(read.modules, (read.endpoints = readEndpoints(home, {platform, acl, prefetched})));
  return read;
}

// Windows: the ACLs of `list` in one PowerShell run (cold-start part 3; win-acl prefetch: a link or a missing path is
// never read through, a failed read gets today's single read and its error) -> the fileAcl to read them by, or null
function prefetchFor(list, {platform, acl}) {
  if (!isWindows(platform)) return null;
  const prefetch = acl != null ? acl.prefetch : require('./win-acl').prefetch;
  if (typeof prefetch !== 'function') return null;
  return prefetch(list, acl != null && typeof acl.fileAcl === 'function' ? {single: acl.fileAcl} : {single: (p) => require('./win-acl').fileAcl(p)});
}

// A private file of the store's folder, read as credentials.json is (the folder's and the file's checks, owner-only,
// Windows' ACL included) -> its bytes, or null (no folder or no file); throws StoreProblem (transient: a read that
// failed, never a file found wrong)
function readPrivate(home, file, {platform = process.platform, acl = null, fix, prefetched = undefined}) {
  const {dir} = paths(home);
  // Windows: the folder's ACL and the file's in one PowerShell run, used for this one read only, so the window between
  // the read and its use is no longer than today's two separate reads (a caller reading two files batches all three)
  const fileAcl = prefetched !== undefined ? prefetched : prefetchFor([dir, file], {platform, acl});
  const checking = fileAcl != null ? Object.assign({}, acl || {}, {fileAcl}) : acl;
  if (checkDir(dir, {platform, acl: checking}) === 'missing') return null;
  let bytes;
  try {
    // an atomic write (a racing add's rename) can swap the file between the
    // check and the read: read once more, and a second race is transient
    // too, never a file found wrong (the Reviewer's round 3, 1); the second
    // read's ACL is read fresh, as the file is a new one
    const read = (given) => ownFile.readOwnFile(file, {max: MAX_BYTES, platform, fileAcl: given});
    try { bytes = read(fileAcl); } catch (e) { if (e.raced !== true) throw e; bytes = read(null); }
  } catch (e) {
    if (e.raced === true) throw Object.assign(new StoreProblem(`${file} was being replaced while it was read`), {transient: true});
    if (e.code === 'NOT_PRIVATE') throw new StoreProblem(typeof fix === 'function' ? fix(e, file) : `${e.message}; ${isWindows(platform) ? fix : `make it this user's alone (chmod 600 "${file}"), or ${fix}`}`);
    // a read that failed, not a file found wrong: transient (the applier
    // keeps its last good states and reads again)
    throw Object.assign(new StoreProblem(`${file} could not be read (${e.code || e.message})`), {transient: true});
  }
  return bytes;
}

// what a start does once endpoints.json is moved aside, said whole (business's words)
const AFTER_ASIDE = 'move it aside, and the next start records each key\'s endpoint again, narrowed to the tools its module declares (a module that declares none keeps its key for every tool, as before)';
// endpoints.json not private: one others can change may already have been widened, so it is moved aside, never made
// private; one others can only read may be made private (business on 2b). Windows: its ACL said, moved aside.
const notPrivate = (platform = process.platform) => (e, file) => {
  if (isWindows(platform)) return `${e.message}; ${AFTER_ASIDE}`;
  let mode = null;
  try { mode = fs.lstatSync(file).mode & 0o777; } catch (err) { mode = null; }
  if (mode == null || (mode & 0o022) !== 0) {
    return `${file}: ${mode != null ? `its mode is 0${mode.toString(8)}: ` : ''}group or others can change it; it may already have been changed: ${AFTER_ASIDE}`;
  }
  return `${e.message}; make it this user's alone (chmod 600 "${file}"), or ${AFTER_ASIDE}`;
};

// endpoints.json -> {entries: Map(module -> Map(variable -> the entry as written)), problem: null | why}. No file: no
// endpoint recorded (each key is narrowed once at a start, as one from before 2b). Anything else that can't be used --
// not private, not JSON, not {v: 1, modules} -- is a problem, never "none": each key gets nothing until it is dealt with
// (fail closed; corruption never becomes a fresh binding). A read that failed throws, transient, as the keys' does.
function readEndpoints(home, opts = {}) {
  const {endpoints} = paths(home);
  const none = {entries: new Map(), problem: null};
  let bytes;
  try {
    bytes = readPrivate(home, endpoints, {...opts, fix: notPrivate(opts.platform)});
  } catch (e) {
    if (e.transient === true) throw e;
    return {entries: new Map(), problem: e.message};
  }
  if (bytes == null) return none;
  const bad = (why) => ({entries: new Map(), problem: `${endpoints} can't be used (${why}); ${AFTER_ASIDE}`});
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch (e) { return bad('not JSON'); }
  if (!isObject(doc) || !exactly(doc, ['v', 'modules']) || doc.v !== 1 || !isObject(doc.modules)) return bad('not {v: 1, modules}');
  const entries = new Map();
  for (const module of Object.keys(doc.modules)) {
    const vars = doc.modules[module];
    if (!PACKAGE.test(module) || !isObject(vars)) return bad('an entry that is not a package\'s');
    const out = new Map();
    for (const variable of Object.keys(vars)) {
      if (!VARIABLE.test(variable)) return bad(`an entry of ${module} that is not a variable name`);
      out.set(variable, vars[variable]);
    }
    entries.set(module, out);
  }
  return {entries, problem: null};
}

// Each binding with its endpoint: the recorded one for its origin (another origin's is ignored: the key was bound
// again since, and is narrowed again), or `endpointBad` (why) where the record can't be used -- the whole file, or that
// entry -- which gives the key nothing
function withEndpoints(modules, ends) {
  for (const [module, vars] of modules) {
    for (const [variable, e] of vars) {
      if (ends.problem != null) { e.endpointBad = ends.problem; e.endpointBadWhole = true; continue; }
      const m = ends.entries.get(module);
      const raw = m != null ? m.get(variable) : undefined;
      if (raw === undefined) continue;
      // (only a well-formed record for another origin is ignored -- the key was bound again since; any other entry
      // that can't be read is a problem, never "none", which would narrow it afresh)
      if (isObject(raw) && isOrigin(raw.origin) && raw.origin !== e.origin) continue;
      if (!isObject(raw) || raw.origin !== e.origin || !exactly(raw, ['origin', 'key', 'url', 'headers', 'tools'])) { e.endpointBad = `${ENDPOINTS}'s entry for it is not {origin, key, url, headers, tools}`; continue; }
      // (recorded for this key: a record left from another key -- a write that stopped between the two files -- is
      // never this key's)
      if (raw.key !== keyOf(e)) { e.endpointBad = `${ENDPOINTS} records another key for it`; continue; }
      const {origin, key, ...ep} = raw;
      const why = endpointProblem(ep, e.origin);
      if (why != null) e.endpointBad = `its recorded endpoint ${why}`;
      else e.endpoint = {url: ep.url, headers: Object.assign({}, ep.headers), tools: ep.tools === null ? null : ep.tools.slice()};
    }
  }
}

// The home's own ownership. POSIX: lib/home.js homeOwnershipProblem (this
// user's, no group or world write). Windows: its owner and DACL by win-acl
// privateProblem (this user, SYSTEM, Administrators only), read through the
// acl seam; an unreadable DACL is a problem, never a pass.
function homeProblem(realHome, {platform, acl}) {
  if (!isWindows(platform)) return require('./home').homeOwnershipProblem(realHome, platform);
  const winAcl = require('./win-acl');
  let read;
  try { read = (acl != null && acl.fileAcl ? acl.fileAcl : winAcl.fileAcl)(realHome); } catch (e) { return `its access list could not be read (${e.code || e.message})`; }
  return (acl != null && acl.privateProblem ? acl.privateProblem : winAcl.privateProblem)('it', read, {directory: true});
}

// the file written whole, this user's alone, by an exclusive temporary file
// renamed into place (never through a link, never beside one that fails)
// modules: Map(module -> Map(variable -> entry)), written as version 2
function writeStore(home, modules, opts = {}) {
  const out = Object.create(null);
  const byName = (a, b) => (a[0] < b[0] ? -1 : 1);
  for (const [module, vars] of [...modules].sort(byName)) {
    if (vars.size === 0) continue;
    out[module] = Object.create(null);
    for (const [variable, e] of [...vars].sort(byName)) out[module][variable] = entryOf(e);
  }
  writePrivate(home, FILE, `${JSON.stringify({v: 2, modules: out}, null, 2)}\n`, opts);
}
// endpoints: Map(module -> Map(variable -> entry as written)), written as version 1
function writeEndpoints(home, entries, opts = {}) {
  const out = Object.create(null);
  const byName = (a, b) => (a[0] < b[0] ? -1 : 1);
  for (const [module, vars] of [...entries].sort(byName)) {
    if (vars.size === 0) continue;
    out[module] = Object.create(null);
    for (const [variable, e] of [...vars].sort(byName)) out[module][variable] = e;
  }
  writePrivate(home, ENDPOINTS, `${JSON.stringify({v: 1, modules: out}, null, 2)}\n`, opts);
}

function writePrivate(home, name, text, {platform = process.platform, acl = null, held = null} = {}) {
  // the home itself this user's alone (no other user can swap the directory
  // in it between the check and the write; the same user can do anything
  // the store does), and written through the real path that was checked, so
  // a link re-pointed meanwhile can't redirect the write
  let realHome;
  try { realHome = fs.realpathSync(home); } catch (e) { throw new StoreProblem(`${home} could not be read (${e.code || e.message})`); }
  const owned = homeProblem(realHome, {platform, acl});
  if (owned != null) throw new StoreProblem(`${home}: ${owned}`);
  const dir = paths(realHome).dir;
  const file = path.join(dir, name);
  try {
    writeChecked(dir, file, text, {platform, acl, held, home});
  } catch (e) {
    if (e instanceof StoreProblem) throw e;
    throw new StoreProblem(`${file} could not be written (${e.code || e.message}); nothing was stored`, 'CREDENTIALS_WRITE');
  }
  // and after: the directory is still the one checked, and the file reads
  // back as this user's own (a link swapped in meanwhile is refused here)
  checkDir(dir, {platform, acl});
  const fix = name === ENDPOINTS ? `move ${file} aside, and the next start records each key's endpoint again` : `remove ${dir} and add the credential again`;
  try { ownFile.readOwnFile(file, {max: MAX_BYTES, platform}); } catch (e) { throw new StoreProblem(`${file} did not read back as this user's own (${e.message}); ${fix}`); }
}

function writeChecked(dir, file, text, {platform, acl, held, home}) {
  // (before the directory is made too: a holder whose lock was taken over
  // never recreates credentials/ an uninstall removed; the reviewer's high
  // on #102, 4)
  checkHeld(held, home);
  checkDir(dir, {platform, acl, create: true});
  // (objects with no prototype, by the callers: a variable named __proto__ (the runtime's grammar takes it) is an own
  // key, written as any other)
  const beforeRename = () => checkHeld(held, home);
  if (!isWindows(platform)) return ownFile.writeOwnFile(file, text, {beforeRename});
  const winAcl = acl != null && acl.createPrivate ? acl : require('./win-acl');
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  let placed = false;
  try {
    winAcl.createPrivate(temp, text);
    beforeRename();
    fs.renameSync(temp, file);
    placed = true;
  } finally {
    if (!placed) { try { fs.unlinkSync(temp); } catch (e) { /* gone */ } }
  }
}

// One module's binding set (add) or removed (remove), the whole file
// written as version 2. migrate(read) -> Map(module -> Map(variable ->
// entry)): a version 1 file's bindings as lib/module-credentials.js reads
// them (section 10), so its other entries carry over; without one a version
// 1 file is refused, never dropped. Neither echoes a value.
function bindingsOf(read, migrate) {
  if (read.version === 2) return new Map([...read.modules].map(([m, v]) => [m, new Map(v)]));
  if (typeof migrate !== 'function') throw new StoreProblem('the stored credentials are of an earlier ch-local; nothing was changed', 'CREDENTIALS_INVALID');
  return migrate(read);
}
// A change made with no lock, or once the lock is no longer this
// holder's, is refused: nothing written (post-rel cred-race).
const lockLost = () => new StoreProblem('another ch-local took over the stored credentials\' lock while this change was being made; nothing was changed', 'CREDENTIALS_LOCK');
// A held is branded: withStoreLock mints each into this module's own
// WeakSet, and only one found there is taken (the reviewer's high on #102,
// 7). testOnlyHeld, for the tests' fixtures, is the one other minter;
// test/credential-lock.test.js pins that its name is nowhere else under lib/
// or bin/.
// Each held is minted for one home's lock file, by its real path, and
// taken only where the home's lock file is that same file now: a home
// spelled another way is the same home, and a home re-pointed since (a
// link, which writeStore resolves) is another, refused (the reviewer's high
// on #102's round 1, 1; the medium on it, 1 and 4). A fixture's is for any
// home.
const MINTED = new WeakMap();
const ANY_HOME = Symbol('any home');
const realLock = (home) => { try { return fs.realpathSync(path.join(home, LOCK)); } catch (e) { return null; } };
function requireHeld(held, home) {
  const file = MINTED.get(held);
  if (file === undefined || (file !== ANY_HOME && (home == null || file !== realLock(home)))) {
    throw new StoreProblem('the stored credentials are changed only under their lock; nothing was changed', 'CREDENTIALS_LOCK');
  }
}
// tests only: a branded held whose check is `check` (by default, always
// still held)
// (exported, so reachable by any module that requires the store: the
// limit, stated. The pin keeps lib/ and bin/ from naming it; a computed
// lookup would get past it, and is no pattern this codebase uses.)
function testOnlyHeld(check = () => {}) {
  const held = Object.freeze({check});
  MINTED.set(held, ANY_HOME);
  return held;
}
// the lock still this holder's, just before a change lands: a lock taken
// over is said as that; any other failure of the check as itself
function checkHeld(held, home) {
  requireHeld(held, home);
  try { held.check(); } catch (e) {
    if (e.code === 'LOCK_LOST') throw lockLost();
    throw new StoreProblem(`the stored credentials' lock could not be checked (${e.code || e.message}); nothing was changed`, 'CREDENTIALS_LOCK');
  }
}

// fn(held) -> an exit code, run under <home>/credentials.lock; 1 with a line
// on standard error when another ch-local still holds it after STALE_MS (a
// section can take seconds of ACL calls on Windows: the reviewer's high on
// #102, 6; on this host a holder that old is gone and cleared, so only a
// live one, or another host's, is waited out); io.credentialsLockWaitMs
// caps the wait, for the tests.
// doing: the command, named to whoever finds it held. missing(): the
// answer with no home (nothing installed), never fn run unlocked.
async function withStoreLock(home, io, doing, fn, {missing = () => { throw new StoreProblem('nothing is installed; nothing was changed', 'CREDENTIALS_INVALID'); }} = {}) {
  const {withLockFile, STALE_MS} = require('./lock');
  const file = path.join(home, LOCK);
  // fn's own throw passes through as it is; a lock that can't be made (a
  // home not writable) is the store's own write problem, said, never an
  // unhandled error
  let entered = false;
  const locked = (release, held) => {
    entered = true;
    // (by its real path: the lock file is there now, this holder's)
    const real = realLock(home);
    if (real != null) MINTED.set(held, real);
    return fn(held);
  };
  try {
    return await withLockFile(file, home, io, locked, {
      started: true, ageOtherHosts: false, missing, doing,
      waitMs: io != null && Number.isInteger(io.credentialsLockWaitMs) ? io.credentialsLockWaitMs : STALE_MS,
      what: 'to finish changing the stored credentials',
      heldMessage: ({holder, who, removable}) => `ch-local: another ch-local (${who}${holder != null && typeof holder.doing === 'string' ? `, \`${holder.doing}\`` : ''}) is changing the stored credentials; nothing was changed. Try again when it is done${removable ? require('./lock').removeHint(file, holder) : ''}.`,
    });
  } catch (e) {
    if (entered || e instanceof StoreProblem) throw e;
    throw new StoreProblem(`${file} could not be made (${e.code || e.message}); nothing was changed`, 'CREDENTIALS_WRITE');
  }
}

// A binding's endpoint: the remote's URL on the binding's origin (as a URL writes it), its declared headers (name ->
// text) and its tools (1 to 64 visible-ASCII names, each once, or null for every tool) -- what the runtime compares a
// declaration with before it gives the key (2b). By the runtime's own rules (countinghouse lib/remote/credentials.js
// parseBinding), so what is written here is never a file the runtime refuses, and the other way round. -> null | why
function endpointProblem(ep, origin) {
  if (!isObject(ep) || !exactly(ep, ['url', 'headers', 'tools'])) return 'is not {url, headers, tools}';
  let u = null;
  try { u = typeof ep.url === 'string' && ep.url.length <= 2048 ? new URL(ep.url) : null; } catch (e) { u = null; }
  if (u == null || u.origin !== origin || u.href !== ep.url) return 'has no URL on its origin';
  if (!isObject(ep.headers) || !Object.entries(ep.headers).every(([k, v]) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)
    && !HOP_BY_HOP.has(k.toLowerCase()) && !TRANSPORT_OWN.has(k.toLowerCase()) && typeof v === 'string' && !/[^\t\x20-\x7e\x80-\xff]/.test(v))
    || new Set(Object.keys(ep.headers).map((k) => k.toLowerCase())).size !== Object.keys(ep.headers).length) return 'has headers that are not name -> text, each name once';
  if (ep.tools !== null && (!Array.isArray(ep.tools) || ep.tools.length < 1 || ep.tools.length > 64
    || !ep.tools.every((t) => typeof t === 'string' && /^[\x21-\x7e]{1,128}$/.test(t)) || new Set(ep.tools).size !== ep.tools.length)) return 'has tools that are not 1 to 64 names, each once';
  return null;
}
// the runtime's header names no declaration may carry (countinghouse lib/remote/declaration.js): hop-by-hop, and the
// ones its transport sets
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const TRANSPORT_OWN = new Set(['host', 'content-length', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'cookie']);
// the key an endpoint record is for: a stored value's sha256 (never the value), or the gh login
const keyOf = (e) => (e.source === 'gh' ? 'gh' : `sha256:${require('node:crypto').createHash('sha256').update(String(e.value)).digest('hex')}`);
// an entry as credentials.json keeps it, exactly as a released ch-local reads it: {origin, source, value?}
const entryOf = (e) => (e.source === 'gh' ? {origin: e.origin, source: 'gh'} : {origin: e.origin, source: 'stored', value: e.value});

function bind(home, module, variable, entry, {migrate = null, held = null, ...opts} = {}) {
  requireHeld(held, home);
  if (typeof module !== 'string' || !PACKAGE.test(module)) throw new StoreProblem('that is not a package name', 'CREDENTIALS_INVALID');
  if (!VARIABLE.test(String(variable))) throw new StoreProblem('that is not a variable name', 'CREDENTIALS_INVALID');
  if (entry == null || !isOrigin(entry.origin) || !SOURCES.includes(entry.source)) throw new StoreProblem('that is not an https origin', 'CREDENTIALS_INVALID');
  if (entry.source === 'gh' && entry.origin !== GH_ORIGIN) throw new StoreProblem(`a gh login is only ever used for ${GH_ORIGIN}`, 'CREDENTIALS_INVALID');
  if (entry.source === 'stored' && (typeof entry.value !== 'string' || !VALUE.test(entry.value))) {
    throw new StoreProblem('that does not look like a key (8 to 4096 visible characters, no space); nothing was stored', 'CREDENTIALS_INVALID');
  }
  if (entry.endpoint !== undefined && endpointProblem(entry.endpoint, entry.origin) != null) {
    throw new StoreProblem(`its endpoint ${endpointProblem(entry.endpoint, entry.origin)}; nothing was stored`, 'CREDENTIALS_INVALID');
  }
  const read = readStore(home, opts);
  const modules = bindingsOf(read, migrate);
  // a module has one credential in release 1: its binding replaces any other
  const count = [...modules].filter(([m]) => m !== module).reduce((n, [, v]) => n + v.size, 0);
  if (count + 1 > MAX_ENTRIES) throw new StoreProblem(`at most ${MAX_ENTRIES} credentials are held`, 'CREDENTIALS_INVALID');
  // (the endpoints recorded, read first: one that can't be used refuses the add -- rewriting it here would leave every
  // other key with none, narrowed afresh: corruption is never a fresh binding)
  const ends = read.endpoints != null ? read.endpoints : readEndpoints(home, opts);
  if (ends.problem != null) throw new StoreProblem(`${ends.problem}; nothing was stored`, 'CREDENTIALS_INVALID');
  // (the endpoint first, recorded for the new key; then the key, the change's commit point: a write that stops between
  // them leaves the old key with a record that isn't its own, which gives it nothing -- never a key under another's
  // record, nor one with none, narrowed afresh: the medium on 2b)
  if (entry.endpoint !== undefined) ends.entries.set(module, new Map([[variable, {origin: entry.origin, key: keyOf(entry), ...entry.endpoint}]]));
  else ends.entries.delete(module);
  writeEndpoints(home, ends.entries, {...opts, held});
  modules.set(module, new Map([[variable, entryOf(entry)]]));
  writeStore(home, modules, {...opts, held});
}

// An old key's endpoint recorded once (a start's narrowing, 2b): only where none is recorded for it and the record
// can be used -> true when written
function bindEndpoint(home, module, variable, origin, endpoint, {held = null, entry = null, ...opts} = {}) {
  requireHeld(held, home);
  if (entry == null || entry.origin !== origin || endpointProblem(endpoint, origin) != null) return false;
  const ends = readEndpoints(home, opts);
  if (ends.problem != null) return false;
  const m = ends.entries.get(module);
  const raw = m != null ? m.get(variable) : undefined;
  // (only where none is recorded, or a well-formed record for another origin: never over one that can't be read)
  if (raw !== undefined && !(isObject(raw) && isOrigin(raw.origin) && raw.origin !== origin)) return false;
  ends.entries.set(module, new Map([...(m || new Map())].filter(([v]) => v !== variable).concat([[variable, {origin, key: keyOf(entry), ...endpoint}]])));
  writeEndpoints(home, ends.entries, {...opts, held});
  return true;
}
// -> true when the module had a binding; the file goes once it holds none
function unbind(home, module, {migrate = null, held = null, ...opts} = {}) {
  requireHeld(held, home);
  const read = readStore(home, opts);
  const modules = bindingsOf(read, migrate);
  if (!modules.delete(module)) return false;
  if ([...modules.values()].every((v) => v.size === 0)) {
    checkHeld(held, home);
    fs.rmSync(paths(home).file, {force: true});
  } else {
    writeStore(home, modules, {...opts, held});
  }
  // (then its endpoint, where the record can be used; one that can't is left as it is. The key first: a record left
  // for a key that is gone does nothing, a key left with none would be narrowed afresh -- the medium on 2b)
  const ends = read.endpoints != null ? read.endpoints : readEndpoints(home, opts);
  if (ends.problem == null && ends.entries.delete(module)) writeEndpoints(home, ends.entries, {...opts, held});
  return true;
}

module.exports = {readStore, readEndpoints, endpointProblem, bindEndpoint, bind, unbind, withStoreLock, checkHeld, testOnlyHeld, LOCK, checkDir, paths, StoreProblem, isOrigin, VARIABLE, VALUE, MAX_ENTRIES, MAX_BYTES, GH_ORIGIN};
