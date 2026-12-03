'use strict';
// TLS trust comes from ch-local's own setting extraCaCerts, never from a client's environment (1.1; the maintainer's choice; widened by the code review of #260, with the `system` value): a client's
// environment could otherwise widen, or switch off, the TLS trust of every credentialed call ch-local and the runtime
// make. First thing in every ch-local process (bin/ch-local.js, before any command and any TLS use), dropAtStart or, for a
// command that makes TLS calls of its own (bin/ch-local.js FETCHES: install, upgrade), applyAtStart:
//   - every variable in TRUST that the environment carries is dropped, and named (never its value) in a notice (both);
//   - one Node read at this process's launch (AT_LAUNCH) has already shaped its store, so deleting it is not enough. On
//     POSIX the process restarts itself without it (process.execve: the same pid, the same stdio). On Windows the store
//     is rebuilt in-process from Node's bundled certificates where Node can (tls.setDefaultCACertificates), and
//     otherwise ch-local refuses to run (business's words);
//   - in this process, the setting's trust is added: the file's certificates, or the OS store (`system`), where Node
//     can (detected, never a version check).
// Children never inherit any of it from this process's environment: a child that makes TLS calls (the runtime, npm) is
// given the setting's trust at each spawn by childEnv, decided from the home that child is for (I3): the file as a
// private copy in <home>/run (I4), or NODE_USE_SYSTEM_CA=1 (never NODE_OPTIONS, which the runtime's fs-broker re-reads).
// Each child gets a copy of its own, which nothing rewrites while it runs: Node reads NODE_EXTRA_CA_CERTS at its first
// TLS use, and every child it spawns reads it again, so a copy shared with a later spawn would change a running
// child's trust. A runtime's is in its start's own run folder, gone with it (lib/start.js sweepRuns after a kill); an
// npm call's is extra-ca-<host>-<pid>-<hex>.pem in <home>/run, removed after the call (and by the same sweep).
// A file that can't be used, a Node that can't, or a ceiling that forbids the setting or can't be trusted means no
// extra trust anywhere, never a silent widening; status says why.
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 1024 * 1024;
// an npm call's own copy in <home>/run (start's own is extra-ca.pem in its run folder)
const CALL_COPY = /^extra-ca-(.+)-(\d+)-[0-9a-f]{8}\.pem$/;
// What a Node needs for the setting in-process, for `system` anywhere, and to rebuild a store on Windows (22.19, 24.5)
const NEWER = 'Node 22.19 or later (on Node 24, 24.5 or later)';
// What `system` needs: the store functions in this process, and a child Node that reads NODE_USE_SYSTEM_CA, which 24.5
// doesn't (24.6 does; 22.19 does). That one minor can't be detected, so it is named (the Fable high on #260, L1)
const NEWER_SYSTEM = 'Node 22.19 or later (on Node 24, 24.6 or later)';
const systemUsable = (tls, version) => canSetStore(tls) && !/^v?24\.5\./.test(String(version));
// The variables a client's environment could use to widen or switch off TLS trust, in the order a notice names them.
// npm's are by any case and with - or _, as npm reads them, on every platform; the rest by any case on Windows only.
const TRUST = ['NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_OPTIONS'];
const NPM_TRUST = [['npm_config_ca', /^npm_config_ca$/i], ['npm_config_cafile', /^npm_config_cafile$/i], ['npm_config_strict_ssl', /^npm_config_strict[-_]ssl$/i]];
// NODE_OPTIONS only when it switches Node's certificate store (a flag's - and _ are the same to Node)
const STORE_FLAG = /(?:^|[\s"'])--use[-_](?:system|openssl|bundled)[-_]ca(?=$|[\s"'=])/;
// Read when this process was launched: their effect outlives a delete
const AT_LAUNCH = new Set(['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NODE_OPTIONS']);
// The names a restart carries to the process it becomes (only names of the lists above are believed)
const MARKER = 'CH_LOCAL_TRUST_IGNORED';
const KNOWN = new Set([...TRUST, ...NPM_TRUST.map(([n]) => n)]);

// (file, platform) -> null, or why it can't be used, in business's words. A file on a share sets TLS trust that another
// computer can change: refused as the home's rule refuses a home there (the code review of #260, I6)
// A path holding a control character (a newline, an escape) is never taken: no status line prints one (L8)
// (the hidden-character class every text check here uses: controls, bidi and invisible characters too)
const CONTROL = new RegExp(`[${require('./clean-text').HIDDEN_CLASS}]`, 'u');
function fileProblem(file, platform = process.platform) {
  if (typeof file !== 'string') return 'not an absolute path';
  if (CONTROL.test(file)) return 'the path holds a control character';
  if (platform === 'win32' && (/^[\\/]{2}(?![?.][\\/])/.test(file) || /^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(file))) return 'on a network share';
  if (!require('./home').isFullPath(file, platform)) return 'not an absolute path';
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'not found' : 'not readable'; }
  if (st.isSymbolicLink()) return 'is a symbolic link';
  if (!st.isFile()) return 'not a regular file';
  if (st.size > MAX_BYTES) return 'over 1 MiB';
  try { fs.accessSync(file, fs.constants.R_OK); } catch (e) { return 'not readable'; }
  return null;
}

// Whether someone other than this user (or root; on Windows SYSTEM and Administrators) could change the file: on POSIX
// its owner and mode, and every folder above it by the home's rule (lib/home.js aboveProblemWith); on Windows its own
// ACL (the folders above are not read, as for the home) -> null | why (I4)
function changeProblem(file, st, platform, fileAcl) {
  const OTHER = 'another user could change it';
  if (platform === 'win32') {
    const winAcl = require('./win-acl');
    let acl;
    try { acl = (fileAcl || winAcl.fileAcl)(file); } catch (e) { return 'not readable'; }
    // (the reading whole, or no reading: a user and an owner, the file reader, every rule a plain allow or deny, and
    // whether there is a DACL at all said -- the Fable high on #260, M1; judged here, not in win-acl's foreignChange)
    if (acl == null || typeof acl !== 'object' || typeof acl.user !== 'string' || !/^S-1-[0-9]+(-[0-9]+)+$/.test(acl.user) || typeof acl.owner !== 'string' || acl.reader !== 'file'
      || acl.otherAces !== false || typeof acl.noDacl !== 'boolean' || !Array.isArray(acl.rules)) return 'not readable';
    // (no DACL: anyone may write; an owner may rewrite the ACL, so it must be one of the accounts that already could)
    if (acl.noDacl) return OTHER;
    if (![acl.user, winAcl.SYSTEM, winAcl.ADMINISTRATORS].includes(acl.owner)) return OTHER;
    return winAcl.foreignChange(acl) ? OTHER : null;
  }
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  if (uid != null && Number(st.uid) !== uid && Number(st.uid) !== 0) return OTHER;
  // (the file itself: no write for group or others at all, the user's own group included -- every macOS user shares
  // staff -- and so no named write grant either, as a POSIX access ACL's mask is the group bits; macOS's own ACLs
  // (chmod +a) don't show in the mode: a stated limit. The folders above keep the home's rule. The Fable high on #260, M2)
  if ((Number(st.mode) & 0o022) !== 0) return OTHER;
  return require('./home').aboveProblemWith(file, (p) => p) != null ? OTHER : null;
}

const PEMS = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
// the file read once, through what was checked: -> {text} | {problem}
function readChecked(file, checked, beforeRead) {
  if (typeof beforeRead === 'function') beforeRead();
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd, {bigint: true});
    // (another file than the one checked -- swapped, or a link followed where O_NOFOLLOW is 0 -- is not read; size and
    // times too, as a file system may give a new file the inode just freed. The guard that matters is changeProblem's:
    // no one else can write the file or a folder above it)
    if (st.ino !== checked.ino || st.dev !== checked.dev || st.size !== checked.size || st.mtimeNs !== checked.mtimeNs
      || st.ctimeNs !== checked.ctimeNs || !st.isFile() || st.size > BigInt(MAX_BYTES)) return {problem: 'it changed while it was read'};
    const buf = Buffer.alloc(Number(st.size));
    let at = 0;
    while (at < buf.length) { const n = fs.readSync(fd, buf, at, buf.length - at, at); if (n === 0) break; at += n; }
    return {text: buf.subarray(0, at).toString('utf8')};
  } catch (e) {
    return {problem: e.code === 'ELOOP' || e.code === 'ENOENT' ? 'it changed while it was read' : 'not readable'};
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (e) { /* closed */ }
  }
}
// every certificate the text holds, each a valid X.509 certificate -> [pem] | null (none, or one that isn't)
function certificates(text) {
  const found = text.match(PEMS) || [];
  if (found.length === 0) return null;
  const {X509Certificate} = require('node:crypto');
  for (const pem of found) { try { new X509Certificate(pem); } catch (e) { return null; } }
  return found.map((c) => c.trim());
}

const canSetStore = (tls) => tls != null && typeof tls.setDefaultCACertificates === 'function' && typeof tls.getCACertificates === 'function';

// The setting as a start would take it, changing nothing: {value, problem, by, certs}. value: the setting's (a path,
// 'system') or null; problem: why it isn't used (null when it is, or none is set); by: 'file' | 'ceiling' | 'node'.
function stateOf(where, {platform = process.platform, env = process.env, ceiling = undefined, tls = require('node:tls'), fileAcl = null, beforeRead = null, ceilingReader = null, version = process.version} = {}) {
  let value = null;
  try {
    const settings = require('./settings').readSettings(where);
    value = settings.error == null && typeof settings.values.extraCaCerts === 'string' ? settings.values.extraCaCerts : null;
  } catch (e) { value = null; }
  if (value == null) return {value, problem: null};
  // (a ceiling that can't be read is one that can't be trusted: no extra trust)
  let c;
  try { c = ceiling !== undefined ? ceiling : (ceilingReader || require('./ceiling').ceilingFor)(where, {platform, env}); } catch (e) { c = {state: 'untrusted'}; }
  if (c != null && c.state === 'untrusted') return {value, problem: 'the operator\'s ceiling can\'t be trusted', by: 'ceiling'};
  if (c != null && c.state === 'trusted' && c.ceiling != null && Array.isArray(c.ceiling.forbid) && c.ceiling.forbid.includes('extraCaCerts')) {
    return {value, problem: 'the operator\'s ceiling forbids it', by: 'ceiling'};
  }
  if (value === 'system') return systemUsable(tls, version) ? {value, problem: null} : {value, problem: 'needs a newer Node', by: 'node'};
  const problem = fileProblem(value, platform);
  if (problem != null) return {value, problem, by: 'file'};
  let checked;
  try { checked = fs.lstatSync(value, {bigint: true}); } catch (e) { return {value, problem: 'not readable', by: 'file'}; }
  const changed = changeProblem(value, checked, platform, fileAcl);
  if (changed != null) return {value, problem: changed, by: 'file'};
  const read = readChecked(value, checked, beforeRead);
  if (read.problem != null) return {value, problem: read.problem, by: 'file'};
  const certs = certificates(read.text);
  if (certs == null) return {value, problem: 'not a valid certificate file', by: 'file'};
  return {value, problem: null, certs};
}

// What a set checks: what a start would (the file, who could change it, one read, its certificates) -> null | why (L6)
function setProblem(file, {platform = process.platform, fileAcl = null} = {}) {
  const problem = fileProblem(file, platform);
  if (problem != null) return problem;
  let checked;
  try { checked = fs.lstatSync(file, {bigint: true}); } catch (e) { return 'not readable'; }
  const changed = changeProblem(file, checked, platform, fileAcl);
  if (changed != null) return changed;
  const read = readChecked(file, checked, null);
  if (read.problem != null) return read.problem;
  return certificates(read.text) == null ? 'not a valid certificate file' : null;
}

// every TRUST variable in env, dropped -> the names dropped, in TRUST's order, then npm's
function dropTrustEnv(env, platform = process.platform) {
  const win = platform === 'win32';
  const names = [];
  for (const name of TRUST) {
    let hit = false;
    for (const k of Object.keys(env)) {
      if ((win ? k.toUpperCase() : k) !== name) continue;
      // (matched with every quote and backslash taken out first: Node's NODE_OPTIONS parser removes quotes inside a
      // token, so --use-"system"-ca is --use-system-ca to Node; a false match only drops NODE_OPTIONS -- M4)
      if (name === 'NODE_OPTIONS' && !STORE_FLAG.test(String(env[k]).replace(/["'\\]/g, ''))) continue;
      delete env[k];
      hit = true;
    }
    if (hit) names.push(name);
  }
  for (const [name, re] of NPM_TRUST) {
    let hit = false;
    for (const k of Object.keys(env)) if (re.test(k)) { delete env[k]; hit = true; }
    if (hit) names.push(name);
  }
  return names;
}

// When the store can't be rebuilt without the variables read at launch (words to business)
function rebuildFailedLine(names, why, fileCommand) {
  const many = names.length > 1;
  return `can't run here while ${names.join(' and ')} ${many ? 'are' : 'is'} set in its environment: its certificate store couldn't be rebuilt without ${many ? 'them' : 'it'} (${String(why).replace(/[^\x20-\x7e]/g, '?').slice(0, 80)}); unset ${many ? 'them' : 'it'}, and if you need those certificate authorities, set them with ${fileCommand} at a terminal`;
}

// Line (2), business's words (11-30): a Windows Node that can't rebuild its store while one read at launch is set
function refuseLine(names) {
  const many = names.length > 1;
  return `can't run here while ${names.join(' and ')} ${many ? 'are' : 'is'} set in its environment: ${NEWER} is needed to ignore ${many ? 'them' : 'it'}; unset ${many ? 'them' : 'it'}, or upgrade Node`;
}

// Whether this process can become itself again: POSIX, process.execve there, and this Node's own executable runnable
// (a failed execve ends Node 22 and 24 outright, so only a call that can't fail for that is made, as launch.js does)
function canExecveSelf(platform = process.platform, execve = process.execve, execPath = process.execPath) {
  if (platform === 'win32' || typeof execve !== 'function') return false;
  try { fs.accessSync(execPath, fs.constants.X_OK); return fs.statSync(execPath).isFile(); } catch (e) { return false; }
}

// The variables dropped from this process's environment, and those a restart carried (as "<pid>:<names>": believed only
// for this process -- its own pid, as execve keeps it, or its parent's, as launch.js spawns it on Windows -- and only
// known names; a client's own value is not: the code review of #260's round 2) -> {now, dropped}
function droppedVars(env, platform, pid, ppid) {
  const marked = typeof env[MARKER] === 'string' ? /^(\d+):(.*)$/.exec(env[MARKER]) : null;
  const carried = marked != null && (Number(marked[1]) === pid || Number(marked[1]) === ppid) ? marked[2].split(',').filter((n) => KNOWN.has(n)) : [];
  delete env[MARKER];
  const now = dropTrustEnv(env, platform);
  return {now, dropped: [...new Set([...carried, ...now])]};
}

// A command that makes no TLS call in its own process (bin/ch-local.js FETCHES): the variables are dropped, so no child
// inherits them, and nothing else -- no restart, no rebuilt store, no refusal, no setting read. Its own store may be the
// one the environment shaped at launch; it is never used, since that command's io.fetch refuses to run.
function dropAtStart({env = process.env, platform = process.platform, pid = process.pid, ppid = process.ppid} = {}) {
  return {value: null, problem: null, inProcess: 'skipped', dropped: droppedVars(env, platform, pid, ppid).dropped, action: null};
}

// -> {value, problem, by, inProcess, dropped, action}. action: null; 'restart' (the caller execs itself again with env,
// which now carries MARKER); or {refuse: line} (the caller says it and exits). canExecve: process.execve is there.
// where null: a home that can't be placed, its setting unknown -- the variables dropped all the same, nothing added.
function applyAtStart(where, {env = process.env, platform = process.platform, tls = require('node:tls'), ceiling = undefined,
  canExecve = canExecveSelf(platform), fileAcl = null, ceilingReader = null, version = process.version, pid = process.pid, ppid = process.ppid} = {}) {
  const {now, dropped} = droppedVars(env, platform, pid, ppid);
  const atLaunch = now.filter((n) => AT_LAUNCH.has(n));
  if (atLaunch.length > 0 && canExecve) {
    env[MARKER] = `${pid}:${dropped.join(',')}`;
    return {value: null, problem: null, inProcess: 'unchanged', dropped, action: 'restart'};
  }
  if (atLaunch.length > 0 && !canSetStore(tls)) return {value: null, problem: null, inProcess: 'unavailable', dropped, action: {refuse: refuseLine(atLaunch)}};
  // (nothing below throws once the variables are dropped: a setting that can't be read adds nothing, and a Node without
  // the store functions keeps its own -- the Fable high on #260, L5)
  let st;
  try { st = where == null ? {value: null, problem: null} : stateOf(where, {platform, env, ceiling, tls, fileAcl, ceilingReader, version}); } catch (e) { st = {value: null, problem: null}; }
  let inProcess = 'unchanged';
  if (!canSetStore(tls)) {
    if (atLaunch.length > 0 || (st.problem == null && (st.value === 'system' || st.certs != null))) inProcess = 'unavailable';
    return {value: st.value, problem: st.problem, by: st.by, inProcess, dropped, action: null};
  }
  try {
    const add = st.problem != null ? [] : st.value === 'system' ? tls.getCACertificates('system') : (st.certs || []);
    if (atLaunch.length > 0 || add.length > 0) {
      // (a store rebuilt after a launch the environment shaped starts from Node's bundled certificates)
      const base = atLaunch.length > 0 ? tls.getCACertificates('bundled') : tls.getCACertificates('default');
      tls.setDefaultCACertificates([...base, ...add]);
      inProcess = 'applied';
    }
  } catch (e) {
    // (a rebuild that fails after a launch-read variable never leaves its trust in place: Node's bundled store alone,
    // else this process refuses to run -- the code review of #260's round 2)
    if (atLaunch.length > 0) {
      try { tls.setDefaultCACertificates(tls.getCACertificates('bundled')); } catch (e2) {
        const fileCommand = where != null ? require('./command-line').hintCommand(where, 'settings set extraCaCerts <file>', platform) : `\`${require('./command-line').NPX} settings set extraCaCerts <file>\``;
        return {value: st.value, problem: st.problem, by: st.by, inProcess: 'unavailable', dropped, action: {refuse: rebuildFailedLine(atLaunch, e2.code || e2.message, fileCommand)}};
      }
    }
    inProcess = 'unavailable';
  }
  return {value: st.value, problem: st.problem, by: st.by, inProcess, dropped, action: null};
}

// The setting's trust for a child about to start for this home, decided now (I3): {NODE_EXTRA_CA_CERTS: copy, this
// child's own private copy} | {NODE_USE_SYSTEM_CA: '1'} | {}. copy: the path for it, in <home>/run or below, never
// one another child was given. nodeIsSelf: the child runs this process's Node, the one tested here.
function childEnv(where, {copy, platform = process.platform, env = process.env, ceiling = undefined, tls = require('node:tls'), nodeIsSelf = true, fileAcl = null, version = process.version} = {}) {
  if (typeof copy !== 'string' || copy === '') throw new TypeError('childEnv: a copy path of the child\'s own');
  const gone = () => { try { fs.rmSync(copy, {force: true}); } catch (e) { /* gone */ } };
  const st = stateOf(where, {platform, env, ceiling, tls, fileAcl, version});
  if (st.problem == null && st.value === 'system') { gone(); return nodeIsSelf ? {NODE_USE_SYSTEM_CA: '1'} : {}; }
  if (st.problem != null || st.certs == null) { gone(); return {}; }
  // (a home that never started has no run folder yet: made as start makes it, owner-only, and one that is a link or a
  // junction refused, nothing written or removed through it -- on this machine's own filesystem, by its own platform,
  // never one a caller simulates, as start's check; a copy that can't be written is a refusal, never a child started
  // without the trust the setting asks for -- the Fable high on #260, M3)
  const refused = (code) => {
    const err = new Error(copyFailedLine(copy, code || 'an error'));
    err.code = 'EXTRA_CA_COPY';
    return err;
  };
  const made = require('./private-write').ensurePrivateDirs([where.run], {platform: process.platform, onlyMissing: true});
  if (made.problem != null) throw refused(made.code);
  try {
    require('./private-write').writePrivate(path.dirname(copy), path.basename(copy), st.certs.join('\n') + '\n', {platform});
  } catch (e) {
    gone();
    throw refused(e.code);
  }
  return {NODE_EXTRA_CA_CERTS: copy};
}

// When the private copy children are given can't be written (words to business)
const copyFailedLine = (copy, code) => `extra certificate authorities (the setting extraCaCerts) can't be given to the runtime or npm: their private copy ${copy} can't be written (${code})`;

// What status says of the setting (business's words, 11-30): [line...]
function statusLines(where, {settingsCommand, fileCommand, tls = require('node:tls'), version = process.version, platform = process.platform, env = process.env, ceiling = undefined} = {}) {
  const st = stateOf(where, {platform, env, tls, ceiling, version});
  if (st.value == null) return [];
  const what = st.value === 'system' ? 'the operating system\'s certificate store' : st.value;
  if (st.problem == null) {
    const lines = [`extra certificate authorities: ${what} (the setting extraCaCerts)`];
    if (st.value !== 'system' && !canSetStore(tls)) lines.push(`extra certificate authorities aren't used by ch-local's own downloads on Node ${version}: ${NEWER} is needed (the runtime still uses them)`);
    return lines;
  }
  if (st.by === 'node') return [`extra certificate authorities: not used: ${what} (the setting extraCaCerts) needs ${st.value === 'system' ? NEWER_SYSTEM : NEWER}, and this Node is ${version}: upgrade Node, or name a PEM file instead (\`${fileCommand}\`)`];
  // (a reset to none is a tightening, never refused: no terminal is named for it)
  if (st.by === 'file') return [`extra certificate authorities: not used: ${what} (the setting extraCaCerts) can't be read (${st.problem}); fix the file, or run \`${settingsCommand}\``];
  return [`extra certificate authorities: not used: ${what} (the setting extraCaCerts), because ${st.problem}`];
}

// When the restart itself fails (process.execve throws: a rare system error) -- business's words, 11-30
const restartFailedLine = (code, names) => `could not restart without the environment's TLS-trust variables (${code}); unset ${names.join(', ')}, and run it again`;

// The once-said notice, naming what a client's environment carried (business's words, 11-30)
const ignoredLine = (names, fileCommand, systemCommand) => `${names.join(', ')} in a client's environment ${names.length > 1 ? 'are' : 'is'} not used: countinghouse takes extra certificate authorities from its setting extraCaCerts, not from these variables, and never lets them turn certificate checks off; to trust extra certificate authorities, run \`${fileCommand}\` at a terminal, or \`${systemCommand}\` for the operating system's certificate store`;

// Said once per home, when a client's environment carried TLS-trust variables: told (start: a client notice; the shared
// route's session: its stderr) and recorded in history, which status shows -> the line when said now, else null (M5)
const IGNORED_CHANGE = 'extra certificate authorities from the environment';
// (gated by the names told, so an entry never hides a name it didn't name; recorded before it is said; and said at most
// once in a process, as session can fall through to start in the same one -- the code review of #260's round 2)
const toldHere = new Set();
function tellIgnoredOnce(where, names, tell, {platform = process.platform} = {}) {
  if (!Array.isArray(names) || names.length === 0) return null;
  const history = require('./history');
  const fresh = names.filter((n) => !toldHere.has(`${where.home}\0${n}`)
    && history.lastHistory(where, (e) => e.change === IGNORED_CHANGE && Array.isArray(e.names) && e.names.includes(n)) == null);
  if (fresh.length === 0) return null;
  const {hintCommand} = require('./command-line');
  const line = ignoredLine(fresh, hintCommand(where, 'settings set extraCaCerts <file>', platform), hintCommand(where, 'settings set extraCaCerts system', platform));
  history.appendHistory(where, {change: IGNORED_CHANGE, names: fresh, notice: line});
  for (const n of fresh) toldHere.add(`${where.home}\0${n}`);
  tell(line);
  return line;
}

// What status says of the last record of ignored variables (business's words, 11-30): a line, or null. at: the record's
// time as status shows times; names only, never values; NODE_OPTIONS named by what was ignored of it
function ignoredStatusLine(where, {fileCommand, systemCommand, localTime}) {
  const e = require('./history').lastHistory(where, (x) => x.change === IGNORED_CHANGE && Array.isArray(x.names) && x.names.length > 0);
  if (e == null) return null;
  const names = e.names.filter((n) => KNOWN.has(n)).map((n) => (n === 'NODE_OPTIONS' ? 'NODE_OPTIONS\' certificate flags' : n));
  if (names.length === 0) return null;
  const said = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `a client's environment carried ${said}, which countinghouse doesn't use (seen ${localTime(e.at)}): to trust extra certificate authorities, run \`${fileCommand}\` at a terminal, or \`${systemCommand}\` for the operating system's certificate store`;
}

module.exports = {CALL_COPY, applyAtStart, dropAtStart, restartFailedLine, tellIgnoredOnce, ignoredStatusLine, changeProblem, canExecveSelf, setProblem, CONTROL, dropTrustEnv, childEnv, stateOf, statusLines, ignoredLine, fileProblem, canSetStore, TRUST, MARKER, MAX_BYTES};
