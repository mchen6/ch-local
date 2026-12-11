'use strict';
require('./tmp-dirs');
// Older homes, read by this tree (C-upgrade-path, tier 2): every home under
// test/fixtures/homes/ was built by an older ch-local's own code
// (scripts/capture-home.js: its install, its settings command, its
// credential store) and is read here, on every run and offline, by this
// tree's readers -- the record, the settings, the stored credentials, the
// own modules' record and copies -- which must read what that release's own
// readers read (expected.json).
//
// A release's home is the released shape (capture-home.js --released: the
// release published to the test registry and installed from it as npx
// installs it -- the record names the release, the packs' from is the
// release, the launcher is its version), the home its users have. A
// main-<sha> home is the unreleased shape (a checkout install of the commit:
// "unreleased" in the record, the packs' from an unreleased hash, the
// launcher under a 0.1.0-from.<commit> version). from.json says which.
//
// The rule (CONTRIBUTING.md): from release 1 on, every change to a home's
// format ships the reader for the older one. A change that can't read a
// captured home fails here. A format may change what it holds on purpose
// (a migration): say so in that home's expected.json, never by deleting the
// fixture. The full path -- upgrade, start, rollback -- is
// test/upgrade-path.test.js's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ROOT, summaryWith} = require('./upgrade-helpers');
const {lockCopy, unlockTree} = require('../lib/own-tree');

const HOMES = path.join(__dirname, 'fixtures', 'homes');
// (a capture in progress, or one left by a failed run, is a dot-directory:
// never a home of a release)
const captured = fs.existsSync(HOMES) ? fs.readdirSync(HOMES).filter((d) => !d.startsWith('.') && fs.existsSync(path.join(HOMES, d, 'expected.json'))).sort() : [];
const fromOf = (label) => JSON.parse(fs.readFileSync(path.join(HOMES, label, 'from.json'), 'utf8'));
const SHAPES = {released: 'released shape: an npm install of that release', unreleased: 'unreleased shape: a checkout install of its commit'};

test('at least one older home is captured (release gating adds the release\'s own)', () => {
  assert.ok(captured.length > 0, 'no home under test/fixtures/homes');
});

test('at least one released-shape home is captured (the home a release\'s users have)', () => {
  assert.ok(captured.some((label) => fromOf(label).shape === 'released'), 'no home under test/fixtures/homes is the released shape');
});

for (const label of captured) {
  const from = fromOf(label);
  test(`a home built by ${label} (${SHAPES[from.shape] || 'a shape from.json does not name'}), read by this tree: the same packs, settings, credentials and own modules`, () => {
    assert.ok(/^[0-9a-f]{40}$/.test(from.commit), 'from.json names the commit it was built by');
    assert.ok(Object.hasOwn(SHAPES, from.shape), 'from.json says which shape the home is: released or unreleased');
    // (a home labelled by a version is that release's: its package.json said so)
    if (/^\d+\.\d+\.\d+$/.test(label)) assert.strictEqual(from.release, label, 'from.json names the release its label is');
    if (from.shape === 'released') {
      // (the record as an npm install of the release writes it: the release
      // named, no unreleased mark, every pack from that release)
      const record = JSON.parse(fs.readFileSync(path.join(HOMES, label, 'home', 'modules.json'), 'utf8'));
      assert.ok(/^\d+\.\d+\.\d+$/.test(label), 'a released home is labelled by its release');
      assert.strictEqual(from.installedAs, label, 'a released home was installed as its release');
      assert.strictEqual(record.release.version, label, 'the record names the release');
      assert.strictEqual(record.unreleased, false, 'the record says it is not unreleased');
      const froms = Object.values(record.packs).map((p) => JSON.stringify(p.from));
      assert.ok(froms.length > 0 && froms.every((f) => f === JSON.stringify({release: label})), `every pack is from the release: ${froms.join(', ')}`);
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-home-formats-'));
    try {
      const home = path.join(work, 'home');
      const capturedCreds = path.join(HOMES, label, 'home', 'credentials');
      fs.cpSync(path.join(HOMES, label, 'home'), home, {recursive: true, filter: (src) => src !== capturedCreds});
      // (git keeps no modes and no ACLs: the home this user's, and the
      // credentials made private as the store itself makes them -- its
      // directory by its own check, its file by the private writer -- on
      // every platform, with the captured bytes)
      fs.chmodSync(home, 0o700);
      if (fs.existsSync(capturedCreds)) {
        const dir = path.join(home, 'credentials');
        require('../lib/credential-store').checkDir(dir, {create: true});
        for (const f of fs.readdirSync(capturedCreds)) require('../lib/private-write').writePrivate(dir, f, fs.readFileSync(path.join(capturedCreds, f), 'utf8'));
      }
      // (and each own module's copy read-only again, as the release keeps it)
      const own = path.join(home, 'own');
      if (fs.existsSync(own)) {
        for (const name of fs.readdirSync(own)) {
          for (const e of fs.readdirSync(path.join(own, name), {withFileTypes: true})) if (e.isDirectory()) lockCopy(path.join(own, name, e.name));
        }
      }
      const expected = JSON.parse(fs.readFileSync(path.join(HOMES, label, 'expected.json'), 'utf8'));
      assert.deepStrictEqual(summaryWith(ROOT, {...process.env, COUNTINGHOUSE_HOME: home}), expected);
    } finally {
      unlockTree(work);
      fs.rmSync(work, {recursive: true, force: true});
    }
  });
}
