'use strict';
// Run by scripts/acceptance-pinned.js in a child node, never on its own: a
// home's own installed ch-local (cfg.code, <home>/app/node_modules/
// @countinghouse/ch-local) does one thing, with the stand-in registry and
// trust given here. The launcher takes neither by design (start's `upgrade
// --apply-auto` child is called with none), so they reach the home's code
// only this way, as test/upgrade-chain-helpers.js gives them in-process.
//
//   node scripts/acceptance-home-driver.js <cfg.json>
//   cfg: {code, registry, trustedRoot?, npmKeys?, what: 'auto-apply', nows: [ms...]}
//      | {code, registry, trustedRoot?, npmKeys?, what: 'install', pack}
//   (trustedRoot and npmKeys: a test root's, for the script check; without them the home's own trust)
//
// Its last stdout line is MARK and then JSON: {loaded, results} (loaded: the
// real path of the file whose function ran), or {error}.
const fs = require('node:fs');
const path = require('node:path');

const MARK = 'acceptance-home-driver: ';

async function drive(cfg) {
  const lib = (rel) => require.resolve(path.join(cfg.code, rel));
  const io = require(lib('bin/ch-local.js')).realIo();
  // (no terminal: realIo's interactive is a getter, so it is redefined, not set)
  Object.defineProperty(io, 'interactive', {get: () => false});
  // (only the stand-in registry: any other host is a failure of the run, never a request)
  io.fetch = (u, o) => {
    if (new URL(u).hostname !== '127.0.0.1') throw new Error(`the run reached ${new URL(u).hostname}: only the stand-in registry is allowed`);
    return globalThis.fetch(u, o);
  };
  // (no trust given: the home's own, as shipped -- the gate; given: a test root's -- the script check)
  const fromNpm = cfg.trustedRoot != null ? {registry: cfg.registry, trust: require(lib('lib/provenance.js')).trustMaterial(cfg.trustedRoot, cfg.npmKeys)} : {registry: cfg.registry};
  const file = lib(cfg.what === 'auto-apply' ? 'lib/auto-apply.js' : 'lib/install.js');
  const results = [];
  if (cfg.what === 'auto-apply') {
    for (const now of cfg.nows) results.push(await require(file).autoApply({io, now, fromNpm}));
  } else {
    results.push(await require(file).install({pack: cfg.pack}, io, undefined, fromNpm));
  }
  return {loaded: fs.realpathSync.native(file), results};
}

if (require.main === module) {
  const say = (x) => process.stdout.write(`\n${MARK}${JSON.stringify(x)}\n`);
  drive(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))).then(say, (e) => { say({error: String((e && e.stack) || e)}); process.exitCode = 1; });
}

module.exports = {MARK};
