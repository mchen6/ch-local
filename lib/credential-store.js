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
// Which keys have had a record, so a record that goes missing is never read as "none" (narrowed afresh): each entry
// "<generation>:<fingerprint>" (the Reviewer's ruling on 2b's Fable high)
const SEEN = 'endpoints.seen';
// The per-home secret a key's fingerprint is made with (an HMAC, never a bare hash of a key): 32 random bytes, hex
const KEYFILE = 'endpoints.key';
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

const paths = (home) => ({dir: path.join(home, DIR), file: path.join(home, DIR, FILE), endpoints: path.join(home, DIR, ENDPOINTS),
  seen: path.join(home, DIR, SEEN), keyFile: path.join(home, DIR, KEYFILE)});
const isWindows = (platform) => platform === 'win32' || process.platform === 'win32';
const euid = () => (typeof process.geteuid === 'function' ? process.geteuid() : null);

// The directory, checked as it is. -> 'ok' | 'missing'; throws StoreProblem.
// create: make it when missing (0700; on Windows a protected owner-only DACL)
// A credentials folder another account may already have changed: moved aside, never repaired -- what is in it (an entry's
// origin, where its key is sent) can't be trusted, and one that could be written could be read: the keys replaced. The
// command as every other credential line names it: this home's launcher, or the npx form.
// (a home whose layout can't be had for the command -- never masking the refusal: the npx form, with no home named)
function addCommand(dir) {
  const {chLocal} = require('./command-line');
  let where = null;
  try { where = require('./home').layout({COUNTINGHOUSE_HOME: path.dirname(dir)}); } catch (err) { where = null; }
  return chLocal(where, 'credentials add <module>');
}
function movedAside(dir) {
  return `; it may already have been read or changed: move it aside, replace those keys where you made them, and add the new ones (${addCommand(dir)}), which makes a new folder; then delete the old folder (it still holds the old keys)`;
}
// A credentials folder others may only read: the keys in it may already have been read
const KEYS_READ = '; the keys in it may already have been read: replace them where you made them once it is private';
function checkDir(dir, {platform = process.platform, acl = null, create = false} = {}) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw new StoreProblem(`${dir} could not be read (${e.code || e.message})`);
    if (!create) return 'missing';
    let madeHere = true;
    try {
      fs.mkdirSync(dir, {mode: 0o700});
    } catch (made) {
      // another made it meanwhile: checked as found, below -- never made private here, which would trust what it holds
      if (made.code !== 'EEXIST') throw new StoreProblem(`${dir} could not be made (${made.code || made.message})`, 'CREDENTIALS_WRITE');
      madeHere = false;
    }
    if (madeHere && isWindows(platform)) {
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
      // A folder another account may already have changed -- it can write it, a rule the listing leaves out, another
      // owner, or read by the other reader (what a swap looks like) -- is moved aside, never repaired: lines that make it
      // private would leave trusted what is in it (an entry's origin, where its key is sent). As the other private
      // folders are (lib/home.js, lib/private-file.js). And one that could be written could be read: its keys replaced.
      // (a reading privateProblem could judge -- one that names its user and its reader; one that doesn't is said as it
      // is, never taken for a change)
      const ofAcl = (name) => (acl != null && typeof(acl[name]) === 'function' ? acl[name] : winAcl[name]);
      const judged = (acl != null && typeof(acl.readingJudged) === 'function' ? acl.readingJudged : winAcl.readingJudged)(read);
      const foreignOwner = judged && typeof(read.owner) === 'string' && ![read.user, winAcl.SYSTEM, winAcl.ADMINISTRATORS].includes(read.owner);
      if (judged && (ofAcl('readerMismatch')(read, true) || ofAcl('foreignChange')(read) || foreignOwner)) throw new StoreProblem(`${why}${movedAside(dir)}`);
      // (an unjudged reading: refused all the same, but never with lines, which would secure what may not be this user's)
      const hint = judged ? winAcl.fixHint(dir, read, {directory: true}) : null;
      // (others may only read it: the keys may already have been read, said before the lines)
      throw new StoreProblem(`${why}${judged ? KEYS_READ : ''}${hint != null ? `; to make it this user's alone, in Windows PowerShell (powershell.exe):\n  ${hint}` : ''}`);
    }
    return 'ok';
  }
  // the directory itself, opened without following a link, as it is now
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const at = fs.fstatSync(fd);
    if (!at.isDirectory()) throw new StoreProblem(`${dir} is not a directory`);
    if (euid() != null && at.uid !== euid()) throw new StoreProblem(`${dir} is owned by uid ${at.uid}, not this user${movedAside(dir)}`);
    const mode = at.mode & 0o777;
    const open = `${dir} is open to others (mode ${mode.toString(8).padStart(4, '0')})`;
    // (group or others may write it: moved aside, as on Windows; may only read it: the keys may have been read, then chmod)
    if ((mode & 0o022) !== 0) throw new StoreProblem(`${open}${movedAside(dir)}`);
    if ((mode & 0o077) !== 0) throw new StoreProblem(`${open}${KEYS_READ}; make it this user's alone: chmod 700 ${require('./command-line').folderArg(dir)}`);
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
  const {dir, file, endpoints, seen, keyFile} = paths(home);
  // (Windows: the folder's, the keys', the endpoints', the record list's and the secret's ACLs in one batch)
  const prefetched = prefetchFor([dir, file, endpoints, seen, keyFile], {platform, acl});
  const bytes = readPrivate(home, file, {platform, acl, fix: 'remove it and add the credential again', prefetched});
  if (bytes == null) return empty();
  const read = parse(bytes.toString('utf8'), file);
  // (the records read with the keys, kept for a change made from this read: one batch, one read -- the medium on 2b)
  if (read.version === 2) withEndpoints(read.modules, (read.records = readRecords(home, {platform, acl, prefetched})));
  // (a version 1 file's keys too, each by the name it is stored under: a start records its endpoint once, beside the
  // keys file, which a start never rewrites -- step 3, the Reviewer's record-once ruling. Each value's entry is read as
  // the key it is, GitHub's, stored)
  if (read.version === 1) {
    const view = new Map();
    for (const [variable, e] of read.values) {
      e.origin = GH_ORIGIN;
      e.source = 'stored';
      if (!view.has(e.module)) view.set(e.module, new Map());
      view.get(e.module).set(variable, e);
    }
    withEndpoints(view, (read.records = readRecords(home, {platform, acl, prefetched})));
  }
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
    if (e.code === 'NOT_PRIVATE' && typeof fix === 'function') {
      // (a record file: its problem said, and the file a chmod 600 makes usable again, where it does)
      const said = fix(e, file);
      throw Object.assign(new StoreProblem(typeof said === 'string' ? said : said.message), {chmod: typeof said === 'string' ? null : said.chmod});
    }
    // (POSIX: another user's, or one group or others may write: what it holds may already have been changed -- removed,
    // never chmod; one they may only read: its keys may have been read, then chmod or remove)
    if (e.code === 'NOT_PRIVATE' && !isWindows(platform) && e.mayBeChanged === true) {
      throw new StoreProblem(`${e.message}; it may already have been read or changed: remove it, replace those keys where you made them, and add the new ones (${addCommand(dir)})`);
    }
    if (e.code === 'NOT_PRIVATE') throw new StoreProblem(`${e.message}; ${isWindows(platform) ? 'remove it and add the credential again' : `the keys in it may already have been read: replace them where you made them once it is private; make it this user's alone (chmod 600 ${require('./command-line').folderArg(file)}), or remove it and add the credential again`}`);
    // a read that failed, not a file found wrong: transient (the applier
    // keeps its last good states and reads again)
    throw Object.assign(new StoreProblem(`${file} could not be read (${e.code || e.message})`), {transient: true});
  }
  return bytes;
}

// endpoints.json, endpoints.seen or endpoints.key not private: one others can change may already have been changed,
// so it is never offered as made private; one others can only read may be (business on 2b). Either way, adding each
// key again rewrites it. Windows: its ACL said.
const notPrivate = (platform = process.platform) => (e, file) => {
  if (isWindows(platform)) return e.message;
  let mode = null;
  try { mode = fs.lstatSync(file).mode & 0o777; } catch (err) { mode = null; }
  // (another account's file, or one group or others may write -- own-file's mayBeChanged, as for the keys' file: #272)
  if (e.mayBeChanged === true || mode == null || (mode & 0o022) !== 0) {
    return `${file}: ${mode != null ? `its mode is 0${mode.toString(8)}: ` : ''}group or others can change it; it may already have been changed`;
  }
  return {message: e.message, chmod: file};
};

// One of the records' files, read as the keys' file is -> {bytes | null, problem}. No file: null. One that can't be
// used is a problem, never "none". A read that failed throws, transient, as the keys' does.
function readRecordFile(home, file, opts) {
  try {
    return {bytes: readPrivate(home, file, {...opts, fix: notPrivate(opts.platform)}), problem: null};
  } catch (e) {
    if (e.transient === true) throw e;
    return {bytes: null, problem: e.message, chmod: e.chmod || null};
  }
}

// A {v: 1, modules: {<package>: {<VARIABLE>: <entry>}}} file's text -> {entries: Map(module -> Map(variable ->
// entry)), problem}
function parseRecords(file, text, isEntry) {
  const bad = (why) => ({entries: new Map(), problem: `${file} can't be used (${why})`});
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return bad('not JSON'); }
  if (!isObject(doc) || !exactly(doc, ['v', 'modules']) || doc.v !== 1 || !isObject(doc.modules)) return bad('not {v: 1, modules}');
  const entries = new Map();
  for (const module of Object.keys(doc.modules)) {
    const vars = doc.modules[module];
    if (!PACKAGE.test(module) || !isObject(vars)) return bad('an entry that is not a package\'s');
    const out = new Map();
    for (const variable of Object.keys(vars)) {
      if (!VARIABLE.test(variable)) return bad(`an entry of ${module} that is not a variable name`);
      if (isEntry != null && !isEntry(vars[variable])) return bad(`the entry for ${module} ${variable}`);
      out.set(variable, vars[variable]);
    }
    entries.set(module, out);
  }
  return {entries, problem: null};
}

const SEEN_ENTRY = /^(?:[0-9a-f]{16}|\?):(?:gh|[0-9a-f]{64})$/;
// The records: endpoints.json (each key's endpoint), endpoints.seen (which keys have had one) and endpoints.key (the
// secret their fingerprints are made with) -> {ends, seen: {entries, problem, exists}, secret: {value, gen, problem,
// exists}}. A key's endpoint is read from them (withEndpoints); a change writes them (bind, bindEndpoint, unbind).
function readRecords(home, opts = {}) {
  const {endpoints, seen, keyFile} = paths(home);
  const e = readRecordFile(home, endpoints, opts);
  const ends = e.problem != null ? {entries: new Map(), problem: e.problem, chmod: e.chmod, exists: true}
    : e.bytes == null ? {entries: new Map(), problem: null, exists: false} : {...parseRecords(endpoints, e.bytes.toString('utf8')), exists: true};
  const n = readRecordFile(home, seen, opts);
  const seenRead = n.problem != null ? {entries: new Map(), problem: n.problem, chmod: n.chmod, exists: true}
    : n.bytes == null ? {entries: new Map(), problem: null, exists: false} : {...parseRecords(seen, n.bytes.toString('utf8'), (v) => typeof v === 'string' && SEEN_ENTRY.test(v)), exists: true};
  // (endpoints.seen gone while endpoints.json remains: broken, never "no key had one" -- B2)
  if (!seenRead.exists && ends.exists && ends.problem == null) Object.assign(seenRead, {problem: `${seen} is gone while ${ENDPOINTS} remains`});
  const k = readRecordFile(home, keyFile, opts);
  let secret = {value: null, gen: null, problem: k.problem, chmod: k.chmod || null, exists: k.problem != null || k.bytes != null};
  if (k.bytes != null) {
    const text = k.bytes.toString('utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(text)) secret = {value: null, gen: null, problem: `${keyFile} can't be used (not 64 hex digits)`, exists: true};
    else {
      const value = Buffer.from(text, 'hex');
      secret = {value, gen: require('node:crypto').createHash('sha256').update(value).digest('hex').slice(0, 16), problem: null, exists: true};
    }
  }
  return {ends, seen: seenRead, secret};
}

// a key's fingerprint under the home's secret: "<generation>:<HMAC-SHA256 of the value>" (gh: "<generation>:gh");
// never the value, nor a bare hash of it; null without a secret
const fingerprintOf = (e, secret) => (secret == null || secret.value == null ? null
  : `${secret.gen}:${e.source === 'gh' ? 'gh' : require('node:crypto').createHmac('sha256', secret.value).update(String(e.value)).digest('hex')}`);

// Each binding with its endpoint, or `endpointBad` (why), which gives the key nothing until it is added again:
// - a record file that can't be used (endpoints.json, endpoints.seen, endpoints.key), or endpoints.key gone while
//   another record exists: every key;
// - a record for this key's origin that isn't well formed, or names another key: that key;
// - no record for it, while endpoints.seen says this key had one (or can't tell: another secret's): that key -- a
//   record moved aside or lost is never "none".
// A key with no record that never had one (from before 2b, or added by an earlier ch-local) has neither, and is
// narrowed once at a start.
// GitHub's two names for one key (a version 1 file's, and what ch-access-github declares now): a record kept under
// either is the key's -- a change that stopped between renaming the key and its record leaves one under the other
const GH_NAMES = ['COUNTINGHOUSE_GITHUB_TOKEN', 'GITHUB_TOKEN'];
const siblingOf = (variable, origin) => (origin === GH_ORIGIN && GH_NAMES.includes(variable) ? GH_NAMES.find((v) => v !== variable) : null);
function withEndpoints(modules, rec) {
  const whole = rec.ends.problem != null ? rec.ends.problem : rec.seen.problem != null ? rec.seen.problem : rec.secret.problem != null ? rec.secret.problem
    : (!rec.secret.exists && (rec.ends.exists || rec.seen.exists)) ? `${KEYFILE} is gone while the endpoints recorded with it remain` : null;
  // (the secret there and both record files gone: the records were lost, not never made -- every key is kept back
  // until it is added again, never narrowed afresh: the Fable high on step 3)
  const lost = whole == null && rec.secret.exists && !rec.ends.exists && !rec.seen.exists;
  for (const [module, vars] of modules) {
    for (const [variable, e] of vars) {
      if (lost) {
        e.endpointBad = `${ENDPOINTS} and ${SEEN} are gone`;
        e.endpointLost = true;
        continue;
      }
      if (whole != null) {
        e.endpointBad = whole;
        e.endpointBadWhole = true;
        const chmod = [rec.ends, rec.seen, rec.secret].map((r) => r.chmod).find((c) => c != null);
        if (chmod != null) e.endpointChmod = chmod;
        continue;
      }
      const mine = fingerprintOf(e, rec.secret);
      const m = rec.ends.entries.get(module);
      const raw = m != null ? m.get(variable) : undefined;
      const otherOrigin = raw !== undefined && isObject(raw) && isOrigin(raw.origin) && raw.origin !== e.origin;
      if (raw !== undefined && !otherOrigin) {
        if (!isObject(raw) || raw.origin !== e.origin || !exactly(raw, ['origin', 'key', 'url', 'headers', 'tools'])) { e.endpointBad = `${ENDPOINTS}'s entry for it is not {origin, key, url, headers, tools}`; continue; }
        // (recorded for this key: a record left from another key -- a write that stopped between the files -- is never
        // this key's)
        if (mine == null || raw.key !== mine) { e.endpointBad = `${ENDPOINTS} records another key for it`; continue; }
        const {origin, key, ...ep} = raw;
        const why = endpointProblem(ep, e.origin);
        if (why != null) e.endpointBad = `its recorded endpoint ${why}`;
        else e.endpoint = {url: ep.url, headers: Object.assign({}, ep.headers), tools: ep.tools.slice()};
        continue;
      }
      // (no record for this key: had it one? -- under its own name, or for GitHub's key under its other name: a
      // version 1 key renamed by a change that stopped after its records moved, or by an earlier ch-local's migration)
      const sm = rec.seen.entries.get(module);
      const sib = siblingOf(variable, e.origin);
      const had = sm == null ? undefined : sm.get(variable) !== undefined ? sm.get(variable) : sib != null ? sm.get(sib) : undefined;
      if (had === undefined) continue;
      // (a line for this key or another one, and no record it can use: refused, always -- a change that stopped after
      // the line was written, or a key an earlier ch-local added since, is added again; never narrowed afresh: the
      // Reviewer's re-check of 2b, B1)
      e.endpointBad = `its recorded endpoint is gone (${ENDPOINTS} was moved, replaced or lost)`;
    }
  }
}

// The home's own ownership. POSIX: lib/home.js homeOwnershipProblem (this
// user's, no group or world write). Windows: its owner and DACL by win-acl
// privateProblem (this user, SYSTEM, Administrators only), read through the
// acl seam; an unreadable DACL is a problem, never a pass.
// A path's real path by the kernel (a short or differently cased spelling on Windows names the same file), never the
// JS one, which resolves differently exactly where the kernel can't answer (a RAM disk, some subst or network
// drives): there the store refuses. A path not there is not there
function realPath(p) {
  try { return fs.realpathSync.native(p); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw e;
    throw new StoreProblem(CANT_RESOLVE(e.code || e.message));
  }
}
const CANT_RESOLVE = (code) => `the stored credentials' folder can't be resolved on this drive (${code}): install ch-local with its home on a local drive (set COUNTINGHOUSE_HOME to a folder there, then run install), and add your credentials again`;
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
// a Map(module -> Map(variable -> entry)) as a file's text: version `v`, each entry as `as` gives it
function textOf(entries, v, as = (e) => e) {
  const out = Object.create(null);
  const byName = (a, b) => (a[0] < b[0] ? -1 : 1);
  for (const [module, vars] of [...entries].sort(byName)) {
    if (vars.size === 0) continue;
    out[module] = Object.create(null);
    for (const [variable, e] of [...vars].sort(byName)) out[module][variable] = as(e);
  }
  return `${JSON.stringify({v, modules: out}, null, 2)}\n`;
}
const writeStore = (home, modules, opts = {}) => writePrivate(home, FILE, textOf(modules, 2, entryOf), opts);
// A change's files, [[name, text]], each checked to fit BEFORE the first is written, then written in that order: a
// change that can't fit writes nothing, so its "nothing was stored" is true (the re-check of 2b)
function writeAll(home, files, opts = {}) {
  for (const [name, text] of files) {
    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new StoreProblem(`${name} would be larger than ${MAX_BYTES} bytes; nothing was stored`, 'CREDENTIALS_INVALID');
  }
  if (files.length === 0) return;
  if (!isWindows(opts.platform || process.platform) || files.length === 1) { for (const [name, text] of files) writePrivate(home, name, text, opts); return; }
  writeAllWindows(home, files, opts);
}

// Windows: the change's files in the runs one file takes (#273's Windows leg, the Reviewer 12-01): the home's own ACL
// once, the folder made private once, every temporary file made private in ONE createPrivates run (all or none: one
// that fails removes every file of the batch), each renamed in its order -- the lock checked before each -- then the
// folder checked again once, and every file read back from ONE prefetch, each judged on its own. A temporary file left by
// a rename that failed is removed: only this batch's own.
function writeAllWindows(home, files, {platform = process.platform, acl = null, held = null} = {}) {
  let realHome;
  // (the kernel's real path, as writePrivate takes it: #275)
  try { realHome = realPath(home); } catch (e) { if (e instanceof StoreProblem) throw e; throw new StoreProblem(`${home} could not be read (${e.code || e.message})`); }
  const owned = homeProblem(realHome, {platform, acl});
  if (owned != null) throw new StoreProblem(`${home}: ${owned}`);
  const dir = paths(realHome).dir;
  checkHeld(held, home);
  checkDir(dir, {platform, acl, create: true});
  const stamp = `${process.pid}.${Date.now()}`;
  const list = files.map(([name, text], i) => ({name, file: path.join(dir, name), temp: path.join(dir, `.${name}.${stamp}.${i}.tmp`), text}));
  const winAcl = acl != null && typeof acl.createPrivates === 'function' ? acl : require('./win-acl');
  try {
    winAcl.createPrivates(list.map(({temp, text}) => ({file: temp, data: text})));
  } catch (e) {
    // (removed here too: a run killed at its bound removed nothing. The names carry this run's pid, time and place, so
    // no other run's file is touched)
    for (const f of list) { try { fs.unlinkSync(f.temp); } catch (u) { /* not made, or gone */ } }
    // (the file the run named by its place, never the run's own text, which carries the script)
    const said = /file (\d+) of the batch was not made \((\w+)\)/.exec(`${e.stderr || ''}\n${e.message || ''}`);
    const which = said != null && list[Number(said[1])] != null ? list[Number(said[1])] : null;
    if (which != null) throw new StoreProblem(`${which.file} could not be written (${said[2]}); nothing was stored`, 'CREDENTIALS_WRITE');
    throw new StoreProblem(`the stored credentials could not be written (${e.code || 'the write failed'}); nothing was stored`, 'CREDENTIALS_WRITE');
  }
  let renamed = 0;
  try {
    for (const f of list) {
      checkHeld(held, home);
      try { fs.renameSync(f.temp, f.file); } catch (e) { throw new StoreProblem(`${f.file} could not be written (${e.code || e.message}); nothing was stored`, 'CREDENTIALS_WRITE'); }
      renamed++;
    }
  } finally {
    for (const f of list.slice(renamed)) { try { fs.unlinkSync(f.temp); } catch (e) { /* gone */ } }
  }
  checkDir(dir, {platform, acl});
  // (no batch reader through the seam: the seam's own single read, as writePrivate's)
  const read = prefetchFor(list.map((f) => f.file), {platform, acl}) || (acl != null && typeof acl.fileAcl === 'function' ? acl.fileAcl : null);
  for (const f of list) {
    const fix = f.name === FILE ? `remove ${dir} and add the credential again` : 'add each key again';
    try { ownFile.readOwnFile(f.file, {max: MAX_BYTES, platform, fileAcl: read}); } catch (e) { throw new StoreProblem(`${f.file} did not read back as this user's own (${e.message}); ${fix}`); }
  }
}

function writePrivate(home, name, text, {platform = process.platform, acl = null, held = null} = {}) {
  // (never larger than the store reads back: refused before anything is written, so what is there stays readable --
  // the Fable high on 2b, H1)
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new StoreProblem(`${name} would be larger than ${MAX_BYTES} bytes; nothing was stored`, 'CREDENTIALS_INVALID');
  // the home itself this user's alone (no other user can swap the directory
  // in it between the check and the write; the same user can do anything
  // the store does), and written through the real path that was checked, so
  // a link re-pointed meanwhile can't redirect the write
  let realHome;
  try { realHome = realPath(home); } catch (e) { if (e instanceof StoreProblem) throw e; throw new StoreProblem(`${home} could not be read (${e.code || e.message})`); }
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
  const fix = name === FILE ? `remove ${dir} and add the credential again` : 'add each key again';
  const backAcl = isWindows(platform) && acl != null && typeof acl.fileAcl === 'function' ? acl.fileAcl : null;
  try { ownFile.readOwnFile(file, {max: MAX_BYTES, platform, fileAcl: backAcl}); } catch (e) { throw new StoreProblem(`${file} did not read back as this user's own (${e.message}); ${fix}`); }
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
const realLock = (home) => { try { return realPath(path.join(home, LOCK)); } catch (e) { return null; } };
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
// text) and its tools (1 to 64 visible-ASCII names, each once: never "every tool") -- what the runtime compares a
// declaration with before it gives the key (2b). By the runtime's own rules (countinghouse lib/remote/credentials.js
// parseBinding), so what is written here is never a file the runtime refuses; stricter than a runtime from before step 3,
// which also took a bare slot or no tool list (a record of 2b's with no list reads as one that can't be used: refused,
// added again). -> null | why
function endpointProblem(ep, origin) {
  if (!isObject(ep) || !exactly(ep, ['url', 'headers', 'tools'])) return 'is not {url, headers, tools}';
  let u = null;
  try { u = typeof ep.url === 'string' && ep.url.length <= 2048 ? new URL(ep.url) : null; } catch (e) { u = null; }
  if (u == null || u.origin !== origin || u.href !== ep.url) return 'has no URL on its origin';
  // (the runtime's bounds too, countinghouse lib/remote/declaration.js: 32 headers, a name of 128, a value of 1024)
  if (!isObject(ep.headers) || Object.keys(ep.headers).length > 32 || !Object.entries(ep.headers).every(([k, v]) => k.length <= 128 && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)
    && !HOP_BY_HOP.has(k.toLowerCase()) && !TRANSPORT_OWN.has(k.toLowerCase()) && typeof v === 'string' && v.length <= 1024 && !/[^\t\x20-\x7e\x80-\xff]/.test(v))
    || new Set(Object.keys(ep.headers).map((k) => k.toLowerCase())).size !== Object.keys(ep.headers).length) return 'has headers that are not name -> text, each name once';
  if (!Array.isArray(ep.tools) || ep.tools.length < 1 || ep.tools.length > 64
    || !ep.tools.every((t) => typeof t === 'string' && /^[\x21-\x7e]{1,128}$/.test(t)) || new Set(ep.tools).size !== ep.tools.length) return 'has tools that are not 1 to 64 names, each once';
  return null;
}
// the runtime's header names no declaration may carry (countinghouse lib/remote/declaration.js): hop-by-hop, and the
// ones its transport sets
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const TRANSPORT_OWN = new Set(['host', 'content-length', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'cookie']);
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
  // (L1: a binding to another origin or variable goes first, alone: a change that stops after it leaves no key, never
  // the old key without its record)
  const prev = modules.get(module);
  const files = [];
  const rec = read.records != null ? read.records : readRecords(home, opts);
  // (a version 1 file migrated here: each other key's record under its name now too, written FIRST -- before any keys
  // file, the L1 one below included -- so wherever the change stops, a renamed key finds its record: the medium on
  // record-once)
  if (read.version === 1 && read.renamed != null) {
    if (rec.seen.problem == null) { const e = copyRecords(rec.seen.entries); if (withRenamed(e, read.renamed)) files.push([SEEN, textOf(e, 1)]); }
    if (rec.ends.problem == null) { const e = copyRecords(rec.ends.entries); if (withRenamed(e, read.renamed)) files.push([ENDPOINTS, textOf(e, 1)]); }
  }
  if (prev != null && [...prev].some(([v, b]) => v !== variable || b.origin !== entry.origin)) {
    modules.delete(module);
    files.push([FILE, textOf(modules, 2, entryOf)]);
  }
  // (the secret: kept when usable; made afresh when gone or unusable -- every other key's record then names another
  // generation, so each stays refused until it is added again, never narrowed afresh)
  // (made afresh when gone or unusable -- except for a key with no endpoint in a home with no record file at all: it is
  // fingerprinted by nothing, and nothing there needs a secret. A record file there (another key's) with the secret gone
  // or unusable is replaced as before, so adding a key again puts the store right)
  const bare = entry.endpoint === undefined && !rec.secret.exists && !rec.seen.exists && !rec.ends.exists;
  const secret = rec.secret.value != null || bare ? rec.secret : newSecret();
  // (which keys had a record: kept; one that can't be used is rebuilt with every other key there now as "had one,
  // unknown", so each is refused until added again. endpoints.json the same: rebuilt, the others missing theirs)
  const seen = rec.seen.problem == null ? copyRecords(rec.seen.entries) : unknownFor(modules, module);
  const ends = rec.ends.problem == null ? copyRecords(rec.ends.entries) : new Map();
  // (a version 1 file migrated here: each other key's record under its name now too; written before the keys file)
  if (read.version === 1) { withRenamed(seen, read.renamed); withRenamed(ends, read.renamed); }
  const mine = entry.endpoint !== undefined ? fingerprintOf(entry, secret) : null;
  if (entry.endpoint !== undefined) {
    seen.set(module, new Map([[variable, mine]]));
    ends.set(module, new Map([[variable, {origin: entry.origin, key: mine, ...entry.endpoint}]]));
  } else {
    seen.delete(module);
    ends.delete(module);
  }
  // (in this order -- the secret, the list of keys recorded, the record, then the key, the change's commit point: a
  // change that stops between them leaves the old key with a record that isn't its own, or one endpoints.seen says it
  // had, which gives it nothing -- never a key under another's record, nor one with none, narrowed afresh)
  // (a record file written only when what it holds changes: a plain key over a plain one touches the keys alone)
  if (secret !== rec.secret) files.push([KEYFILE, `${secret.value.toString('hex')}\n`]);
  if (changedRecords(rec.seen, seen)) files.push([SEEN, textOf(seen, 1)]);
  if (changedRecords(rec.ends, ends)) files.push([ENDPOINTS, textOf(ends, 1)]);
  modules.set(module, new Map([[variable, entryOf(entry)]]));
  files.push([FILE, textOf(modules, 2, entryOf)]);
  writeAll(home, files, {...opts, held});
}

const newSecret = () => {
  const value = require('node:crypto').randomBytes(32);
  return {value, gen: require('node:crypto').createHash('sha256').update(value).digest('hex').slice(0, 16), problem: null, exists: true};
};
// Does a record file need writing: one that can't be used (rebuilt), or one whose content differs; none there and none to
// hold is no change
const changedRecords = (was, now) => (was.problem != null ? true : was.exists ? textOf(was.entries, 1) !== textOf(now, 1) : now.size > 0);
const copyRecords = (entries) => new Map([...entries].map(([m, vars]) => [m, new Map(vars)]));
// every key held now but `except`'s, as "had a record, under no secret known": refused until added again
const unknownFor = (modules, except) => new Map([...modules].filter(([m]) => m !== except).map(([m, vars]) => [m, new Map([...vars].map(([v]) => [v, `?:${'0'.repeat(64)}`]))]));

// An old key's endpoint recorded once (a start's narrowing, 2b): only where every record file can be used, none is
// recorded for it, and it never had one; the secret made only on a home with no record yet -> true when written
function bindEndpoint(home, module, variable, origin, endpoint, {held = null, entry = null, ...opts} = {}) {
  requireHeld(held, home);
  if (entry == null || entry.origin !== origin || endpointProblem(endpoint, origin) != null) return false;
  const rec = readRecords(home, opts);
  if (rec.ends.problem != null || rec.seen.problem != null || rec.secret.problem != null) return false;
  if (rec.secret.value == null && (rec.ends.exists || rec.seen.exists)) return false;
  const m = rec.ends.entries.get(module);
  const raw = m != null ? m.get(variable) : undefined;
  // (only where none is recorded, or a well-formed record for another origin: never over one that can't be read)
  if (raw !== undefined && !(isObject(raw) && isOrigin(raw.origin) && raw.origin !== origin)) return false;
  const secret = rec.secret.value != null ? rec.secret : newSecret();
  const mine = fingerprintOf(entry, secret);
  const sm = rec.seen.entries.get(module);
  const had = sm != null ? sm.get(variable) : undefined;
  if (had !== undefined) return false;
  const seen = copyRecords(rec.seen.entries);
  seen.set(module, new Map([...(sm || new Map())].filter(([v]) => v !== variable).concat([[variable, mine]])));
  const ends = copyRecords(rec.ends.entries);
  ends.set(module, new Map([...(m || new Map())].filter(([v]) => v !== variable).concat([[variable, {origin, key: mine, ...endpoint}]])));
  const files = secret !== rec.secret ? [[KEYFILE, `${secret.value.toString('hex')}\n`]] : [];
  files.push([SEEN, textOf(seen, 1)], [ENDPOINTS, textOf(ends, 1)]);
  try { writeAll(home, files, {...opts, held}); } catch (e) { if (e instanceof StoreProblem && /would be larger/.test(e.message)) return false; throw e; }
  return true;
}
// The store's file removed as a write is made: through the home's real path, the home this user's alone and the folder
// checked again, and the lock checked last, just before the removal (the checks can take seconds on Windows); a folder
// opened or swapped since the read is refused, never removed through
function removeChecked(home, held, {platform = process.platform, acl = null} = {}) {
  let realHome;
  try { realHome = realPath(home); } catch (e) { if (e instanceof StoreProblem) throw e; throw new StoreProblem(`${home} could not be read (${e.code || e.message})`); }
  const owned = homeProblem(realHome, {platform, acl});
  if (owned != null) throw new StoreProblem(`${home}: ${owned}`);
  const {dir, file} = paths(realHome);
  if (checkDir(dir, {platform, acl}) === 'missing') return;
  checkHeld(held, home);
  try { fs.rmSync(file, {force: true}); } catch (e) {
    throw new StoreProblem(`${file} could not be removed (${e.code || e.message}): if another program has it open, close it and run the command again`, 'CREDENTIALS_WRITE');
  }
}
// A version 1 file migrated as it is written (migrate puts read.renamed: module -> the name a key is stored under now ->
// the one it was stored under): each other key's record, kept by its earlier name, is also kept under its name now,
// before the keys file changes, so whichever keys file is there finds its record (step 3, record-once) -> changed
function withRenamed(entries, renamed) {
  if (renamed == null) return false;
  let changed = false;
  for (const [m, names] of renamed) {
    const vars = entries.get(m);
    if (vars == null) continue;
    for (const [now, was] of names) {
      // (the key kept under `now` is the one stored as `was`: its record replaces any there, a dropped key's)
      if (now !== was && vars.has(was) && vars.get(now) !== vars.get(was)) { vars.set(now, vars.get(was)); changed = true; }
    }
  }
  return changed;
}

// -> true when the module had a binding; the file goes once it holds none
function unbind(home, module, {migrate = null, held = null, ...opts} = {}) {
  requireHeld(held, home);
  const read = readStore(home, opts);
  const modules = bindingsOf(read, migrate);
  if (!modules.has(module)) return false;
  // (a version 1 file: the other keys' records under their names now, first)
  if (read.version === 1 && read.renamed != null) {
    const r = read.records != null ? read.records : readRecords(home, opts);
    const first = [];
    if (r.ends.problem == null) { const e = copyRecords(r.ends.entries); if (withRenamed(e, read.renamed)) first.push([ENDPOINTS, textOf(e, 1)]); }
    if (r.seen.problem == null) { const e = copyRecords(r.seen.entries); if (withRenamed(e, read.renamed)) first.push([SEEN, textOf(e, 1)]); }
    writeAll(home, first, {...opts, held});
    read.records = readRecords(home, opts);
  }
  modules.delete(module);
  if ([...modules.values()].every((v) => v.size === 0)) {
    removeChecked(home, held, opts);
  } else {
    writeStore(home, modules, {...opts, held});
  }
  // (then its record and its line in endpoints.seen, where they can be used; ones that can't are left as they are. The
  // key first: a record left for a key that is gone does nothing, a key left with none would be narrowed afresh)
  const rec = read.records != null ? read.records : readRecords(home, opts);
  const after = [];
  if (rec.ends.problem == null && rec.ends.entries.has(module)) {
    const ends = copyRecords(rec.ends.entries);
    ends.delete(module);
    after.push([ENDPOINTS, textOf(ends, 1)]);
  }
  if (rec.seen.problem == null && rec.seen.entries.has(module)) {
    const seen = copyRecords(rec.seen.entries);
    seen.delete(module);
    after.push([SEEN, textOf(seen, 1)]);
  }
  writeAll(home, after, {...opts, held});
  return true;
}

module.exports = {readStore, readRecords, endpointProblem, bindEndpoint, bind, unbind, withStoreLock, checkHeld, testOnlyHeld, LOCK, checkDir, paths, StoreProblem, isOrigin, VARIABLE, VALUE, MAX_ENTRIES, MAX_BYTES, GH_ORIGIN};
