#!/usr/bin/env node
'use strict';
// The plugin's entry: runs the installed launcher, <home>/bin/ch-local.js, with
// this process's arguments and stdio. On POSIX it becomes the launcher
// (process.execve), so a session is one process (the launcher then becomes
// the shim): no Node of this script stays beside it (the Reviewer on #123).
// Elsewhere, or on a Node with no execve, it runs the launcher as a child,
// passes a stop on to it, and ends the way it ended. It fetches and installs nothing. The plugin is copied on its own,
// so the home rule is repeated from lib/home.js (a test checks they agree).
// Plain require names, so a Node too old for 'node:' still gets the one-line
// message below.
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn} = require('child_process');

const FLOOR = [22, 16];

function nodeOk(version) {
  const [major, minor] = String(version).replace(/^v/, '').split('.').map(Number);
  return major > FLOOR[0] || (major === FLOOR[0] && minor >= FLOOR[1]);
}

function isFullPath(p, platform = process.platform) {
  if (platform === 'win32') return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(p);
  return path.posix.isAbsolute(p);
}

// The default home, as lib/home.js defaultHome has it: on Windows %LOCALAPPDATA%\countinghouse, never a folder directly in the
// profile (Codex's Windows sandbox gives its identities access to each one, every time it runs a command); LOCALAPPDATA from the
// environment, refused when missing or not absolute (a thrown error, its words lib/home.js's)
function defaultHome(env, platform = process.platform, homedir = os.homedir) {
  if (platform !== 'win32') return path.join(homedir(), '.countinghouse');
  const local = env.LOCALAPPDATA;
  if (typeof local !== 'string' || local === '' || !isFullPath(local, 'win32')) {
    const err = new Error(`LOCALAPPDATA is ${typeof local !== 'string' || local === '' ? 'not set' : `not an absolute path ("${local}")`}, so the home's place (%LOCALAPPDATA%\\countinghouse) is not known: set COUNTINGHOUSE_HOME to an absolute path`);
    err.code = 'HOME_NO_LOCALAPPDATA';
    throw err;
  }
  // (on a share, the default home would be too: refused as COUNTINGHOUSE_HOME on one is -- the code review of #260, I5)
  if (isShare(local)) {
    const err = new Error(`LOCALAPPDATA is on a network share ("${local}"): countinghouse runs code from its home, so the home must be on this computer. Set COUNTINGHOUSE_HOME to a local folder.`);
    err.code = 'HOME_ON_SHARE';
    throw err;
  }
  return path.win32.join(local, 'countinghouse');
}
// A home on a network share (\\server\share, //server/share, \\?\UNC\..., any path a Windows process reads through two
// leading separators) runs code another computer can change: refused (1.1; business's words).
// lib/home.js's rule, repeated here (the plugin is copied on its own): test/plugin.test.js holds both to the same words.
// \\server\share and //server/share, and the long form \\?\UNC\server\share; never \\?\C:\ or \\.\C:\, a drive of this computer
const isShare = (p) => /^[\\/]{2}(?![?.][\\/])/.test(p) || /^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(p);
function shareProblem(set, platform) {
  if (platform !== 'win32' || !isShare(set)) return null;
  const err = new Error(`COUNTINGHOUSE_HOME is on a network share ("${set}"): countinghouse runs code from its home, so the home must be on this computer. Point COUNTINGHOUSE_HOME at a local folder, or unset it.`);
  err.code = 'HOME_ON_SHARE';
  return err;
}
function whereIs(env, platform = process.platform, homedir = os.homedir) {
  const set = env.COUNTINGHOUSE_HOME;
  const p = platform === 'win32' ? path.win32 : path;
  // (the path as given: this only finds the launcher's file to run, and ch-local takes the home's identity itself --
  // lib/home.js identity, the kernel's real path on Windows -- refusing a mapped drive there)
  if (typeof set !== 'string' || set === '') return p.join(defaultHome(env, platform, homedir), 'bin', 'ch-local.js');
  const share = shareProblem(set, platform);
  if (share != null) throw share;
  if (!isFullPath(set, platform)) return null;
  return p.join(p.normalize(set), 'bin', 'ch-local.js');
}

// POSIX, a Node with execve, and its own executable runnable -> true
function canExec(platform, execve, execPath) {
  if (platform === 'win32' || typeof execve !== 'function') return false;
  try { fs.accessSync(execPath, fs.constants.X_OK); return true; } catch { return false; }
}

const fail = (line, code = 1) => { process.stderr.write(`ch-packs: ${line}\n`); process.exit(code); };

// A home, its bin/ or the launcher itself that another user could change ->
// the line that says so, with the fix; null when all three are this user's
// alone (the reviewer's pre-work high, A-home-check, 1). Checked here, before
// anything of the home runs: the home's own code can't vouch for itself.
// POSIX: each this user's, and not group- or world-writable. Windows: each
// with a private DACL, by the plugin's own copy of lib/win-acl.js (a test
// checks the two agree). fileAcl: a test's.
const OPEN = 'so another user could change what runs from it';
// a path for a command to copy: quoted when plain, else the placeholder (no
// control, bidi or shell characters reach the terminal or the paste). The
// rule is lib/command-line.js UNSAFE_ANY's, copied (a test checks the two
// agree: the reviewer's high on #126, L8); built when used, so a Node too old
// for its \p{} still gets the one-line message below.
const UNSAFE_SOURCE = "[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\"`$\\\\%!^\\u2018-\\u201f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2069\\u2800\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufffb\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}]|[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]";
const plain = (p, platform = process.platform) => !new RegExp(UNSAFE_SOURCE, 'u').test(platform === 'win32' ? p.replace(/\\/g, '/') : p);
const shown = (p, platform = process.platform) => (plain(p, platform) ? `"${p}"` : '"<its folder>"');
// The folders above a home (POSIX, as lib/home.js aboveProblem says it; the reviewer on #126 (a)), by countinghouse
// #520's rule for its sqlite store's: along the path as given and its real
// path, each this user's or root's, writable by no other unless sticky (as
// /tmp: no one else can rename what this user owns there), nor by a group
// other than this user's own primary group (a user-private group, as a umask
// of 0002 leaves a home's folders). Otherwise another user could move the
// home away and put one of theirs in its place. Windows: the ancestors' DACLs
// are not checked. -> {why, fix} | null
function aboveProblemWith(home, QUOTE) {
  const given = path.resolve(home);
  // (a home not made yet: the path as given, its folders that are there)
  let real = null;
  try { real = fs.realpathSync.native(given); } catch (e) { if (e.code !== 'ENOENT') return {why: `it could not be read (${e.code || e.message})`, fix: null}; }
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  const gid = typeof process.getegid === 'function' ? process.getegid() : null;
  for (const start of real != null ? [given, real] : [given]) {
    for (let at = path.dirname(start); ; at = path.dirname(at)) {
      let st;
      try { st = fs.statSync(at); } catch (e) {
        if (real == null && e.code === 'ENOENT' && path.dirname(at) !== at) continue;
        return {why: `it is under ${at}, which could not be checked (${e.code || e.message})`, fix: null};
      }
      if (uid != null && st.uid !== uid && st.uid !== 0) return {why: `it is under ${at}, which is not yours (nor root's); another user could move the home away and put theirs in its place`, fix: null};
      const sticky = (st.mode & 0o1000) !== 0;
      const others = (st.mode & 0o002) !== 0 && !sticky;
      const group = (st.mode & 0o020) !== 0 && !sticky && st.gid !== gid;
      if (others || group) {
        const mine = uid != null && st.uid === uid;
        const q = QUOTE(at);
        return {why: `it is under ${at}, and group or others can write in it (mode ${(st.mode & 0o7777).toString(8)}); another user could move the home away and put theirs in its place`, fix: mine && q !== '"<its folder>"' ? `run \`chmod go-w ${q}\`` : null};
      }
      if (path.dirname(at) === at) break;
    }
  }
  return null;
}
function aboveProblem(home) {
  return aboveProblemWith(home, shown);
}

// home, launcher: as found by the home rule -> {problem} (the line, with the
// fix) | {launcher} (the launcher's real path, the one checked and the one to
// run: the medium on A-home-check, 3). fileAcls: a test's.
// named: [the variable the home comes from, its value as set], for a share's words; realpath: the kernel's, a test's own
function homeProblem(home, launcher, {platform = process.platform, fileAcls = null, named = null, realpath = fs.realpathSync.native} = {}) {
  const items = [[home, true], [path.dirname(launcher), true], [launcher, false]];
  const reals = [];
  // (a launcher that is a link: its real folder is not the one checked, and
  // a write through it lands elsewhere: refused, L3)
  try {
    if (fs.lstatSync(launcher).isSymbolicLink()) return {problem: `${launcher} is a link, ${OPEN}; install again to put a file there`};
  } catch (err) { return {problem: `${launcher} could not be read (${err.code || err.message})`}; }
  for (let i = 0; i < items.length; i++) {
    const [p, directory] = items[i];
    let real;
    try { real = realpath(p); } catch (err) { return {problem: `${p} could not be read (${err.code || err.message})`}; }
    // (the home on a network share by its real path -- a mapped drive's too -- is refused before anything of it runs, in
    // lib/home.js's words: the launcher run from there is another computer's to change)
    if (i === 0 && platform === 'win32' && isShare(real)) {
      const [name, value] = named || ['COUNTINGHOUSE_HOME', home];
      return {share: true, problem: name === 'LOCALAPPDATA'
        ? `LOCALAPPDATA is on a network share ("${value}"): countinghouse runs code from its home, so the home must be on this computer. Set COUNTINGHOUSE_HOME to a local folder.`
        : `COUNTINGHOUSE_HOME is on a network share ("${value}"): countinghouse runs code from its home, so the home must be on this computer. Point COUNTINGHOUSE_HOME at a local folder, or unset it.`};
    }
    let st;
    try { st = fs.statSync(real); } catch (err) { return {problem: `${real} could not be read (${err.code || err.message})`}; }
    // (a wrong type is a broken install, not another user's: L8)
    if (directory ? !st.isDirectory() : !st.isFile()) return {problem: `${real} is not a ${directory ? 'folder' : 'file'}; install again`};
    reals.push(real);
    if (platform === 'win32') continue;
    const euid = typeof process.geteuid === 'function' ? process.geteuid() : null;
    if (euid != null && st.uid !== euid) return {problem: `${real} is owned by uid ${st.uid}, not you, ${OPEN}; use a home only you own`};
    // (writable by others: it may already have been changed, so never
    // trusted after a chmod: moved aside and installed again, F2)
    if ((st.mode & 0o022) !== 0) {
      const homeReal = reals[0];
      const move = shown(homeReal) !== '"<its folder>"' && shown(`${homeReal}.suspect`) !== '"<its folder>"' ? ` (\`mv ${shown(homeReal)} ${shown(`${homeReal}.suspect`)}\`)` : '';
      return {problem: `${real} is group- or world-writable (mode ${(st.mode & 0o777).toString(8).padStart(4, '0')}), ${OPEN}; the home may already have been changed: move it aside${move} and install again`};
    }
    // (the home itself private, as install makes it: its app and module
    // store run with the keys, M2)
    if (i === 0 && (st.mode & 0o077) !== 0) return {problem: `${real} is open to group or others (mode ${(st.mode & 0o777).toString(8).padStart(4, '0')}), and its folders may be too, ${OPEN}; run \`chmod 700 ${shown(real)}\``};
  }
  if (platform !== 'win32') {
    const above = aboveProblem(home);
    if (above != null) return {problem: `${home}: ${above.why}, ${OPEN}${above.fix != null ? `; ${above.fix}` : ''}`};
  }
  if (platform === 'win32') {
    // (the three in one PowerShell run, which costs 1 to 10 s: the medium, 2)
    const winAcl = require('./win-acl');
    let acls;
    // (no answer in time: said as that, in lib/home.js noAnswer's words, never that another user could change it. whole: the
    // line says all of it)
    try { acls = (fileAcls || winAcl.fileAcls)(reals); } catch (err) {
      if (err.code === 'ETIMEDOUT') return {whole: true, problem: `Windows didn't answer in time when ch-local checked who can change ${reals[0]}, so nothing was started. Nothing is known to be wrong with the folder. Try again; if it keeps happening, restart Windows.`};
      return {problem: `the access lists of ${reals[0]} could not be read (${err.code || err.message}), ${OPEN}`};
    }
    for (let i = 0; i < items.length; i++) {
      const directory = items[i][1];
      const why = winAcl.privateProblem(reals[i], acls[i], {directory});
      if (why == null) continue;
      // (owned by another: never /setowner, which would take what is theirs:
      // remove it and install again, L8)
      const a = acls[i];
      // (read by the other reader: it changed kind since its lstat, what a swap looks like: the line alone, since a changed
      // kind is no proof of another user, and moved aside, never repaired, whoever it names as owner)
      if (winAcl.readerMismatch(a, directory)) return {problem: `${why}; it may already have been changed: move the home aside and install again`};
      // (no access list at all, as on a FAT32 or exFAT drive, whoever it names as owner -- such a volume may name Everyone: said
      // plainly, as lib/home.js says it, and moved aside, never repaired)
      if (a != null && a.noDacl === true) return {problem: `${reals[i]} has no access list (as on a FAT32 or exFAT drive), so anyone could change what runs from it; it may already have been changed: move the home aside and install again`};
      if (a != null && typeof a.owner === 'string' && ![a.user, winAcl.SYSTEM, winAcl.ADMINISTRATORS].includes(a.owner)) return {problem: `${why}, ${OPEN}; remove it and install again`};
      // another account holding more than it may (privateProblem's "accessible by"): every one holding the strongest right, by SID
      // (no name lookup on the way to a start), and the verb that right takes, as lib/home.js says it: changeable, or readable
      const open = winAcl.openPrincipals(a);
      const said = open.length > 0 && why === `${reals[i]} is accessible by ${open[0].sid}`;
      const change = said && open.some((p) => p.change);
      const who = said ? open.filter((p) => p.change === change).map((p) => p.sid) : [];
      const list = who.length <= 1 ? who.join('') : `${who.slice(0, -1).join(', ')} and ${who[who.length - 1]}`;
      const lead = !said ? `${why}, ${OPEN}`
        : change ? `${reals[i]} can be changed by ${list}, so another account could change what runs from it`
          : `${reals[i]} is readable by ${list}, ${i === 0 ? 'so another account could read what is stored in it, its credentials included' : 'so it is not yours alone'}`;
      // (anyone else able to change it, or what was made in it: it may already have been changed, so the home is moved aside, never
      // repaired, as lib/home.js has it)
      if (winAcl.foreignChange(a)) return {problem: `${lead}; it may already have been changed: move the home aside and install again`};
      const hint = plain(reals[i], 'win32') ? winAcl.fixHint(reals[i], acls[i], {directory}) : null;
      return {problem: `${lead}; make it a ${directory ? 'folder' : 'file'} only you can ${said ? 'read' : 'change'}${hint != null ? `, in Windows PowerShell (powershell.exe): ${hint.split('\n').map((l) => l.trim()).join(', then ')}` : ''}`};
    }
  }
  return {launcher: reals[2]};
}

function main() {
  if (!nodeOk(process.version)) fail(`needs Node 22.16 or later; this is ${process.version} (the \`node\` on the PATH Claude Code sees)`);
  let launcher;
  try { launcher = whereIs(process.env); } catch (err) { fail(err.message); }
  if (launcher == null) fail(`COUNTINGHOUSE_HOME must be an absolute path, not "${process.env.COUNTINGHOUSE_HOME}"`);
  // (COUNTINGHOUSE_HOME set: the home in words, on every platform, or the
  // install goes to the default home -- the closing pass on release 1, L3)
  // (normalized; not said for the default home; one a terminal would
  // misshow -- a control, bidi or invisible character -- said as the folder
  // it names, never printed: the medium on the closing pass, 4)
  const set = process.env.COUNTINGHOUSE_HOME != null && process.env.COUNTINGHOUSE_HOME !== '' ? path.normalize(process.env.COUNTINGHOUSE_HOME) : null;
  let def = null;
  try { def = defaultHome(process.env); } catch (err) { def = null; }
  const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
  const isDefault = set != null && def != null && same(set, def);
  const shown = set == null || isDefault ? null : /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(set) ? 'the folder it names now' : set;
  const named = shown != null ? ` (with COUNTINGHOUSE_HOME set to ${shown})` : '';
  if (!fs.existsSync(launcher)) fail(`the launcher is not installed at ${launcher}; install it with: npx @countinghouse/ch-local@latest install --pack ci-failure-triage${named}`);
  // (nothing runs from a home another user could change: exit 2)
  const checked = runHome(launcher, process.argv.slice(2), {named: set != null ? ['COUNTINGHOUSE_HOME', process.env.COUNTINGHOUSE_HOME] : ['LOCALAPPDATA', process.env.LOCALAPPDATA],
    dropped: dropClientCa(process.env)});
  // (refused: said, exit 2; otherwise the launcher runs, in place of this process or as its child)
  if (checked.problem != null) fail(checked.share === true || checked.whole === true ? checked.problem : `${checked.problem}; nothing was started`, 2);
}

// The client's NODE_EXTRA_CA_CERTS dropped from env (extra certificate authorities come from ch-local's own setting
// extraCaCerts only -- lib/extra-ca.js; 1.1), any case on Windows, with an inherited marker -- a client's own -- never
// passed on -> [the names dropped]
function dropClientCa(env, platform = process.platform) {
  const isName = (k, name) => (platform === 'win32' ? k.toUpperCase() === name : k === name);
  let dropped = false;
  for (const k of Object.keys(env)) {
    if (isName(k, 'CH_LOCAL_TRUST_IGNORED')) delete env[k];
    else if (isName(k, 'NODE_EXTRA_CA_CERTS')) { delete env[k]; dropped = true; }
  }
  return dropped ? ['NODE_EXTRA_CA_CERTS'] : [];
}

// Runs the home's launcher in place of this process, after the home's checks -- the one rule for every way into a home
// from outside it: the plugin's entry (main above), and ch-local's own `session` run from outside the home
// (bin/ch-local.js: npx, as the MCP Registry's listing starts it, or a checkout).
// launcher: <home>/bin/ch-local.js as found by the home rule; args: what it is given; named: as homeProblem takes it;
// dropped: the trust variables the caller dropped from this process's environment, said to the launcher once, by
// CH_LOCAL_TRUST_IGNORED as "<this pid>:<names>" (lib/extra-ca.js reads it: the pid execve keeps, or the parent's of the
// child spawned on Windows).
// -> {problem, share} when a check refuses (nothing of the home has run); otherwise never returns: POSIX execs the
// launcher (the same process, stdio as given); elsewhere it runs as a child with this process's stdio, a stop passed
// on, and this process ends the way it ended.
// The variable that tells the home's launcher it was handed the session: "exec:<pid>" or "spawn:<the parent's pid>"
const HANDED = 'CH_LOCAL_HANDED_TO_HOME';
function runHome(launcher, args, {named = null, dropped = [], failWith = fail} = {}) {
  const checked = homeProblem(path.dirname(path.dirname(launcher)), launcher, {named});
  if (checked.problem != null) return checked;
  // (the path checked is the one run)
  const run = checked.launcher;
  if (dropped.length > 0) process.env.CH_LOCAL_TRUST_IGNORED = `${process.pid}:${dropped.join(',')}`;
  // (a failed execve ends Node 22 and 24 outright, so only a call that can't
  // fail is made: POSIX, this Node's own executable, runnable from where it
  // is. And nothing touches stdin, stdout or stderr before it, so the pipes
  // reach the launcher, and the shim after it, as the client gave them.)
  // (the launcher run is the home's: it never hands over again -- bin/ch-local.js sessionFromOutside -- told how it was
  // handed: "exec:<pid>", the pid execve keeps, or "spawn:<pid>", its parent's)
  if (canExec(process.platform, process.execve, process.execPath)) {
    process.env[HANDED] = `exec:${process.pid}`;
    process.execve(process.execPath, [process.execPath, run, ...args], process.env);
  }
  process.env[HANDED] = `spawn:${process.pid}`;
  const child = spawn(process.execPath, [run, ...args], {stdio: 'inherit', windowsHide: true});
  child.on('error', (err) => failWith(`could not start ${launcher} (${err.code || err.message})`));
  const forward = (signal) => {
    if (child.exitCode != null || child.signalCode != null) return;
    // Windows cannot send every signal (SIGHUP throws ENOSYS): stop it plainly.
    try { child.kill(signal); } catch { child.kill(); }
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, forward);
  child.on('exit', (code, signal) => {
    if (signal != null) {
      // End the way the launcher ended, so a clean stop does not read as a failure.
      process.removeAllListeners(signal);
      try { process.kill(process.pid, signal); } catch { /* fall through */ }
    }
    process.exit(code != null ? code : 1);
  });
  // (this process now waits on its child: never returns to its caller)
  return new Promise(() => {});
}
if (require.main === module) main();

module.exports = {whereIs, defaultHome, nodeOk, isFullPath, canExec, homeProblem, aboveProblem, runHome, dropClientCa, HANDED, UNSAFE_SOURCE};
