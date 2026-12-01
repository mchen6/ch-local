'use strict';
// Extra certificate authorities come from ch-local's own setting, extraCaCerts, and never from a client's environment
// (the 1.1 trust must-fix (c); Matt's pick, 11-30): a client's NODE_EXTRA_CA_CERTS would otherwise widen the TLS trust
// of every credentialed call the runtime makes. applyAtStart runs first thing in every ch-local process (bin/ch-local.js,
// before any command and any TLS use; the daemon is one too):
//   - the inherited NODE_EXTRA_CA_CERTS (a client's, or a terminal's) is dropped;
//   - with the setting naming a usable file, NODE_EXTRA_CA_CERTS is set to it, so every child (the runtime, npm, the
//     automatic upgrade's child) inherits the setting and nothing else;
//   - in this process, where Node has tls.setDefaultCACertificates (detected, never a version check), the store becomes
//     the default certificates minus the inherited extras, plus the file's: the same trust for ch-local's own downloads.
// A file that can't be used, or a ceiling that forbids the setting or can't be trusted, means no extra CAs anywhere,
// never a silent widening; status says why.
const fs = require('node:fs');
const path = require('node:path');

const NAME = 'NODE_EXTRA_CA_CERTS';
const MAX_BYTES = 1024 * 1024;

// (file, platform) -> null, or why it can't be used, in business's words. A file on a share sets TLS trust that another
// computer can change: refused as the home's rule refuses a home there (the code review of #260, I6)
function fileProblem(file, platform = process.platform) {
  if (typeof file !== 'string') return 'not an absolute path';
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

// the file's text, read without following a link and within the bound; -> text, or null
function readFile(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    return buf.toString('utf8');
  } catch (e) {
    return null;
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (e) { /* closed */ }
  }
}

const pems = (text) => text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];

// every NODE_EXTRA_CA_CERTS in env (by any case on Windows), dropped; -> whether one was there
function dropInherited(env, platform) {
  let dropped = false;
  for (const k of Object.keys(env)) {
    if ((platform === 'win32' ? k.toUpperCase() : k) === NAME) { delete env[k]; dropped = true; }
  }
  return dropped;
}

// this process's store: the default certificates minus what NODE_EXTRA_CA_CERTS added at its launch, plus `extra`
// -> 'applied' | 'unavailable'
function setStore(tls, extra) {
  if (tls == null || typeof tls.setDefaultCACertificates !== 'function' || typeof tls.getCACertificates !== 'function') return 'unavailable';
  const inherited = new Set(tls.getCACertificates('extra'));
  tls.setDefaultCACertificates([...tls.getCACertificates('default').filter((c) => !inherited.has(c)), ...extra]);
  return 'applied';
}

// The setting as a start would take it, changing nothing: {file, problem, by, text}. file: the setting's value or null;
// problem: why it isn't used (null when it is, or none is set); by: 'file' | 'ceiling' (what the problem is about).
function stateOf(where, {platform = process.platform, env = process.env, ceiling = undefined} = {}) {
  let file = null;
  try {
    const settings = require('./settings').readSettings(where);
    file = settings.error == null && typeof settings.values.extraCaCerts === 'string' ? settings.values.extraCaCerts : null;
  } catch (e) { file = null; }
  if (file == null) return {file, problem: null};
  const c = ceiling !== undefined ? ceiling : require('./ceiling').ceilingFor(where, {platform, env});
  if (c != null && c.state === 'untrusted') return {file, problem: 'the operator\'s ceiling can\'t be trusted', by: 'ceiling'};
  if (c != null && c.state === 'trusted' && c.ceiling != null && Array.isArray(c.ceiling.forbid) && c.ceiling.forbid.includes('extraCaCerts')) {
    return {file, problem: 'the operator\'s ceiling forbids it', by: 'ceiling'};
  }
  const problem = fileProblem(file);
  if (problem != null) return {file, problem, by: 'file'};
  const text = readFile(file);
  if (text == null) return {file, problem: 'not readable', by: 'file'};
  return {file, problem: null, text};
}

// -> {file, problem, by, inProcess, dropped}
function applyAtStart(where, {env = process.env, platform = process.platform, tls = require('node:tls'), ceiling = undefined} = {}) {
  const dropped = dropInherited(env, platform);
  const st = stateOf(where, {platform, env, ceiling});
  if (st.file == null || st.problem != null) return {file: st.file, problem: st.problem, by: st.by, inProcess: setStore(tls, []), dropped};
  env[NAME] = st.file;
  return {file: st.file, problem: null, inProcess: setStore(tls, pems(st.text)), dropped};
}

// What status says of the setting (business's words, 11-30): [line...]
function statusLines(where, {settingsCommand, tls = require('node:tls'), version = process.version, platform = process.platform, env = process.env} = {}) {
  const st = stateOf(where, {platform, env});
  if (st.file == null) return [];
  if (st.problem == null) {
    const lines = [`extra certificate authorities: ${st.file} (the setting extraCaCerts)`];
    if (typeof tls.setDefaultCACertificates !== 'function') lines.push(`extra certificate authorities aren't used by ch-local's own downloads on Node ${version}: Node 22.19 or later is needed (the runtime still uses them)`);
    return lines;
  }
  // (a reset to none is a tightening, never refused: no terminal is named for it)
  if (st.by === 'file') return [`extra certificate authorities: not used: ${st.file} (the setting extraCaCerts) can't be read (${st.problem}); fix the file, or run \`${settingsCommand}\``];
  return [`extra certificate authorities: not used: ${st.file} (the setting extraCaCerts), because ${st.problem}`];
}

// a home that can't be placed (its setting unknown): the inherited variable dropped all the same, in-process too
function dropOnly({env = process.env, platform = process.platform, tls = require('node:tls')} = {}) {
  const dropped = dropInherited(env, platform);
  return {file: null, problem: null, inProcess: setStore(tls, []), dropped};
}

// The once-said notice, when a client's environment carried the variable (business's words, 11-30)
const ignoredLine = (settingsCommand) => `NODE_EXTRA_CA_CERTS in a client's environment is not used: countinghouse takes extra certificate authorities only from its setting extraCaCerts; to use them, run \`${settingsCommand}\` at a terminal`;

module.exports = {applyAtStart, dropOnly, stateOf, statusLines, ignoredLine, fileProblem, NAME, MAX_BYTES};
