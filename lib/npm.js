'use strict';
// npm as `node npm-cli.js`: no shell on any system (Windows will not spawn
// npm.cmd without one).
const fs = require('node:fs');
const path = require('node:path');

// -> npm-cli.js beside the node that runs this ch-local: npm_execpath (npm
// running us), beside node.exe (Windows), <prefix>/lib/node_modules (the
// official builds, nvm), Homebrew's <prefix>/libexec/lib/node_modules, or the
// package <bin>/npm's link leads into. None there: the npx way out, said.
// (homeEnv: the environment whose home the hint names -- the io's)
function npmCli({execPath = process.execPath, env = process.env, homeEnv = env} = {}) {
  const fromNpm = env.npm_execpath;
  if (fromNpm && /npm-cli\.js$/.test(fromNpm) && fs.existsSync(fromNpm)) return fromNpm;
  const bin = path.dirname(execPath);
  const cliIn = (pkg) => path.join(pkg, 'bin', 'npm-cli.js');
  for (const candidate of [path.join(bin, 'node_modules', 'npm'), path.join(bin, '..', 'lib', 'node_modules', 'npm'), path.join(bin, '..', 'libexec', 'lib', 'node_modules', 'npm')].map(cliIn)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  // (<bin>/npm a link into npm's package: its bin/npm, beside npm-cli.js)
  let linked = null;
  try { linked = fs.realpathSync.native(path.join(bin, 'npm')); } catch (e) { linked = null; }
  if (linked != null) {
    const candidate = path.join(path.dirname(linked), 'npm-cli.js');
    if (fs.existsSync(candidate)) return candidate;
  }
  // (this release, on this home: npx runs it with npm_execpath set)
  const {homePrefix, homeNote, NPX} = require('./command-line');
  // (a home that can't be read is said in words: the command never acts on
  // the default home instead)
  let where = null;
  try { where = require('./home').layout(homeEnv); } catch (e) { where = null; }
  const note = where == null ? ' (with COUNTINGHOUSE_HOME set to the full path of its home)' : homeNote(where);
  throw new Error(`npm was not found beside ${execPath}; run the same ch-local command through npx instead: \`${homePrefix(where)}${NPX}@${require('../package.json').version} …\`${note}`);
}

// npm's environment, an allowlist (the Reviewer's ruling on the code review of #260): the runtime's keys (PATH, HOME,
// the locale, Windows' system folders), the proxies and npm's own cache, offline and update-notifier switches, none of
// which widens trust (npm ci checks every tarball against the lockfile's sha512); never a client's TLS-trust variable,
// npm_config_userconfig (an .npmrc that could set cafile) or NODE_OPTIONS. The setting's trust is added for the home
// the io acts on, decided now (lib/extra-ca.js childEnv).
const NPM_KEEP = /^(https?_proxy|no_proxy|npm_config_(?:https[-_]proxy|proxy|noproxy|cache|offline|update[-_]notifier))$/i;
function npmEnv(io) {
  const env = io.env || process.env;
  const platform = io.platform || process.platform;
  const out = require('./shim-config').runtimeEnv(env, platform);
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && NPM_KEEP.test(k)) out[k] = v;
  let where = null;
  try { where = require('./home').layout(env); } catch (e) { where = null; }
  // (this call's own copy, removed after it: never one a running runtime or another call was given)
  let copy = null;
  if (where != null) {
    const {hostTag} = require('./run-liveness');
    // (the host tag start's sweep matches: lib/start.js sweepRuns, hostTag(io.hostname))
    copy = path.join(where.run, `extra-ca-${hostTag(io.hostname)}-${io.pid || process.pid}-${require('node:crypto').randomBytes(4).toString('hex')}.pem`);
    Object.assign(out, require('./extra-ca').childEnv(where, {copy, platform, env, nodeIsSelf: io.node === process.execPath}));
  }
  return {env: out, copy};
}

// One npm command in `cwd` -> {status, stdout, stderr}.
// (the hint names the home the io acts on)
// (npm not run when the setting's trust can't be given to it: its line is the answer's stderr)
const npm = (io, args, cwd) => {
  let env;
  let copy;
  try { ({env, copy} = npmEnv(io)); } catch (err) {
    if (err && err.code === 'EXTRA_CA_COPY') return Promise.resolve({status: 1, stdout: '', stderr: `ch-local: ${err.message}`});
    throw err;
  }
  // (a removal that fails -- a file a child of npm still holds, on Windows -- is left to start's sweep, once this
  // process is gone: lib/start.js sweepRuns)
  const done = () => { if (copy != null) try { fs.rmSync(copy, {force: true}); } catch (e) { /* the sweep's */ } };
  return Promise.resolve().then(() => io.exec(io.node, [npmCli(io.env != null ? {homeEnv: io.env} : {}), ...args], {cwd, env})).finally(done);
};

module.exports = {npm, npmCli};
