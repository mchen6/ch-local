'use strict';
// The shipped lib/release-pins.json as a test's base: its packs, module descriptions, floors, self and shim names, with
// what only a release writes cleared (its pins, its runtime lockfile, its notes; security as before a release). A test
// that builds its own release on the shipped one reads the same base on main and in the release commit, whose file
// holds the published packages' pins and lockfile. A test of the shipped file itself reads the file, not this.
const fs = require('node:fs');
const path = require('node:path');

function releaseBase() {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'), 'utf8'));
  // (a shipped file without them is the shipped file's defect, which its own test names: never filled in here)
  for (const k of ['release', 'runtime']) if (doc[k] == null || typeof(doc[k]) !== 'object') throw new Error(`lib/release-pins.json has no ${k} object`);
  doc.pins = {};
  doc.runtime = Object.assign({}, doc.runtime, {lockfile: null});
  const release = Object.assign({}, doc.release, {security: null});
  delete release.notes;
  doc.release = release;
  return doc;
}

module.exports = {releaseBase};
