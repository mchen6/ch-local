'use strict';
// The GitHub token a start gives its runtime (maintainer's decision,
// 2026-11-13): asked of the GitHub CLI (`gh auth token`) at start, held in
// memory, and handed to the
// runtime in its environment only, never written to a file, a client's
// config or a line of output. gh's own output is never repeated: on a failure
// it could carry anything.
//
// gh answers GH_TOKEN, GITHUB_TOKEN and the enterprise variables from its
// environment before its own login, so it runs without them: what it gives is
// its login's token, never a plaintext value passed off as gh's. A gh that
// does not answer within GH_TIMEOUT_MS is killed.
const GH_TIMEOUT_MS = 10000;
const GH_ENV_TOKENS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
// (gh found only in a folder the PATH filter left out for who can write to it)
// (the folder in the command quoted when it holds more than a path's plain
// characters)
const shellWord = (s) => (/^[A-Za-z0-9_./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
// (the install command as every hint spells it: lib/command-line.js)
const leftOut = (folder, where, platform) => `gh is in ${folder}, which ch-local leaves out of the PATH: other users or a shared group can write to it (if the folder is yours, run \`chmod go-w ${shellWord(folder)}\`, then ${require('./command-line').hintCommand(where, 'install', platform)} once; otherwise install gh in a folder only you can write to)`;
// A token as gh prints one: letters, digits and underscores.
const TOKEN = /^[A-Za-z0-9_]{8,255}$/;
// (gh not found on the PATH safePath leaves, or found and not answering)
const GH_NOT_FOUND = 'gh, the GitHub CLI, was not found or did not answer (a client started from the dock or the Start menu may not see the PATH your shell sets; ch-local also skips node_modules/.bin, node-gyp-bin and folders other users can write to)';

// gh by its full path, from PATH's absolute entries only: a bare "gh" is looked up in the current folder first on
// Windows, and an entry of "", "." or a relative one names whatever folder gh runs in (the Reviewer's ruling on the code
// review of #260: a planted program's class) -> the path, or null
function ghPath(env, platform) {
  const win = platform === 'win32';
  const p = win ? require('node:path').win32 : require('node:path').posix;
  const key = Object.keys(env).find((k) => (win ? k.toUpperCase() : k) === 'PATH');
  const fs = require('node:fs');
  for (const dir of String(key != null ? env[key] : '').split(win ? ';' : ':')) {
    if (dir === '' || dir === '.' || !require('./home').isFullPath(dir, platform)) continue;
    const file = p.join(dir, win ? 'gh.exe' : 'gh');
    try {
      if (!fs.statSync(file).isFile()) continue;
      if (!win) fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch (e) { /* not here */ }
  }
  return null;
}

// io -> {token} or {why}: why gh gave none, in words for the user.
// home: gh runs there, never in the client's directory (on Windows the
// search for a program looks in the current directory first); where: the
// home's layout, for a command a reason names
async function ghToken(io, home, where = null) {
  // a home another user could change gets no token (the reviewer's Fable
  // high on #126, F1)
  if (home != null) {
    const open = require('./home').openHomeLine(home);
    if (open != null) return {why: require('./home').asClause(open, home)};
  }
  const env = {...io.env};
  // (Windows looks for a program in the current folder first: gh runs from
  // the Windows system folder, never the home, where a gh.exe could be put)
  let cwd = home;
  if ((io.platform || process.platform) === 'win32') {
    // (a system folder that can't be named is a reason, never a throw: the
    // medium on #126's round 2)
    try { cwd = require('path').win32.join(require('./win-acl').windowsDir(), 'System32'); } catch (err) { return {why: `the Windows system folder could not be found (${err.message}), so gh was not run`}; }
  }
  for (const v of GH_ENV_TOKENS) delete env[v];
  // (`gh auth token` reads gh's own stored login and makes no HTTPS call: no trust variable is passed to it, the
  // setting's or anyone's -- gh is a Go program, so SSL_CERT_FILE and SSL_CERT_DIR among them; 1.1)
  require('./extra-ca').dropTrustEnv(env, io.platform || process.platform);
  // (gh looked up, and run, on a PATH without a project's tools or a folder
  // another user can write in, as the runtime's own PATH: shim-config's
  // safePath)
  const given = {...env};
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH' && typeof env[k] === 'string') env[k] = require('./shim-config').safePath(env[k], io.platform || process.platform, io.groups || {});
  // (io.ghPath, io.groups: a test's stand-ins only -- realIo has none; test/extra-ca.test.js runs the real lookup on every OS)
  const lookUp = typeof io.ghPath === 'function' ? io.ghPath : ghPath;
  const gh = lookUp(env, io.platform || process.platform);
  if (gh == null) {
    // (a gh in a folder left out for who can write to it is named, with the
    // fix: looked up on the PATH as given, which only checks the file there;
    // nothing from that folder is run or read)
    // (each entry of the PATH as given, in order, past a project's tools:
    // the first left-out folder that holds gh)
    const platform = io.platform || process.platform;
    const key = Object.keys(given).find((k) => k.toUpperCase() === 'PATH');
    for (const entry of String(key != null ? given[key] : '').split(platform === 'win32' ? ';' : ':')) {
      if (entry === '' || require('./shim-config').toolFolder(entry, platform)) continue;
      const there = lookUp({...given, [key]: entry}, platform);
      if (there != null) return {why: leftOut(require('node:path').dirname(there), where, platform)};
    }
    return {why: GH_NOT_FOUND};
  }
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), GH_TIMEOUT_MS + 1000); });
  let r;
  try {
    r = await Promise.race([io.exec(gh, ['auth', 'token', '--hostname', 'github.com'], {env, timeout: GH_TIMEOUT_MS, ...(cwd != null ? {cwd} : {})}), late]);
  } catch (err) {
    r = {status: null};
  } finally {
    clearTimeout(timer);
  }
  if (r === 'timeout') return {why: `gh did not answer within ${GH_TIMEOUT_MS / 1000} s`};
  if (r == null || r.status === null) {
    return {why: GH_NOT_FOUND};
  }
  const token = String(r.stdout || '').trim();
  if (r.status !== 0 || !TOKEN.test(token)) return {why: 'gh is not logged in to github.com'};
  return {token};
}

// A token's kind, by its first characters only, so a question can say what it may do: 'write' for a gh login's own
// token (gho_) or a classic one (ghp_), which carry the repo scope gh asks of every token; 'fineGrained' for
// github_pat_, whose rights were chosen when it was made and are not read here (no network call); 'unknown' for any
// other. Read in memory: nothing of the token is shown or kept.
function tokenKind(token) {
  const t = String(token);
  if (t.startsWith('gho_') || t.startsWith('ghp_')) return 'write';
  if (t.startsWith('github_pat_')) return 'fineGrained';
  return 'unknown';
}

module.exports = {ghToken, ghPath, tokenKind, GH_TIMEOUT_MS, GH_ENV_TOKENS};
