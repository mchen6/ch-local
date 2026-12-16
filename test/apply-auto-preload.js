'use strict';
// For test/upgrade-chain-helpers.js checkFromHome: loaded (node --require) before <home>/bin/ch-local.js in the child that
// start's automatic check runs, `upgrade --apply-auto`. The command takes no test argument by design, so the clock and the
// registry reach it here, and nothing else does: the process, the command, the home's own code and what it writes are real.
// CH_CHAIN_APPLY: a JSON file {lib, ahead, registry, trustedRoot, npmKeys, reached, go}: ahead, the ms the clock is put
// forward; reached and go, files: the first is made when the registry is first asked, which waits until the second is there.
const fs = require('node:fs');
const path = require('node:path');

const given = JSON.parse(fs.readFileSync(process.env.CH_CHAIN_APPLY, 'utf8'));
const own = require(path.join(given.lib, 'auto-apply'));
const {trustMaterial} = require(path.join(given.lib, 'provenance'));
const {autoApply} = own;
own.autoApply = ({io}) => autoApply({io, now: Date.now() + given.ahead, fromNpm: {registry: given.registry, trust: trustMaterial(given.trustedRoot, given.npmKeys)}});

const {fetch} = globalThis;
let waited = given.go == null;
globalThis.fetch = async (u, o) => {
  const {hostname} = new URL(u);
  if (hostname !== '127.0.0.1') throw new Error(`the chain test reached ${hostname}: only the fake registry is allowed`);
  if (!waited) {
    waited = true;
    fs.writeFileSync(given.reached, '');
    for (const end = Date.now() + 300000; !fs.existsSync(given.go);) {
      if (Date.now() > end) throw new Error('the test did not go on within 300 s');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return fetch(u, o);
};
