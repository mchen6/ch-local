'use strict';
require('./tmp-dirs');
// A reading with a rule the listing leaves out (a conditional one: otherAces) and clean listed rules is one another account
// may have changed it by, as foreignChange's own rule has it for a rule not read: the home (lib/home.js and the plugin's
// launch), and a private folder (lib/private-file.js), say to move it aside, never the repair lines; the credential store's
// folder, which has no move-aside path, prints its lines and then says they leave that rule in place, and what it costs.
// A reading with no DACL is unchanged.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {readAs, asDir} = require('./win-acl-reader');

const ME = 'S-1-5-21-1-2-3-1001';
const OWN = [{sid: ME, rights: 2032127, type: 'Allow', inheritOnly: false}, {sid: 'S-1-5-18', rights: 2032127, type: 'Allow', inheritOnly: false}];
// (a conditional rule GetAccessRules doesn't list: otherAces, the listed rules all this user's and SYSTEM's)
const OTHER_ACES = {user: ME, owner: ME, otherAces: true, rules: OWN};
const PRIVATE = {user: ME, owner: ME, otherAces: false, rules: OWN};
const NODACL = {user: ME, owner: ME, otherAces: true, noDacl: true, rules: [{sid: 'S-1-1-0', rights: -1, type: 'Allow', inheritOnly: false, inherits: true}]};
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const COPIES = [['ch-local', require('../lib/win-acl')], ['the plugin', require('../clients/claude-code/bin/win-acl')]];

test('foreignChange: a rule the listing leaves out is a change (both copies); a private reading is not; no DACL still is', () => {
  for (const [whose, lib] of COPIES) {
    assert.strictEqual(lib.foreignChange(OTHER_ACES), true, whose);
    assert.strictEqual(lib.foreignChange(Object.assign({}, PRIVATE, {otherAces: undefined})), true, `${whose}: not said plainly`);
    assert.strictEqual(lib.foreignChange(PRIVATE), false, whose);
    assert.strictEqual(lib.foreignChange(NODACL), true, `${whose}: no DACL`);
  }
});

test('the home (lib/home.js): moved aside, no lines', () => {
  const {homeOpenProblem} = require('../lib/home');
  const h = tmp('ch-oa-home-');
  try {
    const p = homeOpenProblem(h, {platform: 'win32', fileAcl: () => Object.assign({reader: 'directory'}, OTHER_ACES), env: {LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local'}, principalNames: () => ({names: {}, machine: 'M'})});
    assert.strictEqual(p.fix, 'it may already have been changed: move it aside and install again');
    assert.strictEqual(p.final, true);
  } finally { fs.rmSync(h, {recursive: true, force: true}); }
});

test('the plugin\'s launch: the home moved aside, no lines', () => {
  const {homeProblem} = require('../clients/claude-code/bin/launch');
  const h = tmp('ch-oa-launch-');
  try {
    fs.mkdirSync(path.join(h, 'bin'));
    fs.writeFileSync(path.join(h, 'bin', 'ch-local.js'), '');
    const said = homeProblem(h, path.join(h, 'bin', 'ch-local.js'), {platform: 'win32', fileAcls: (ps) => [OTHER_ACES, PRIVATE, PRIVATE].map((a, i) => readAs(ps[i], a))}).problem;
    assert.ok(String(said).endsWith('; it may already have been changed: move the home aside and install again'), said);
    assert.ok(!/icacls/.test(String(said)), said);
  } finally { fs.rmSync(h, {recursive: true, force: true}); }
});

test('a private folder (lib/private-file.js): moved aside, no lines', () => {
  const {checkPathWindows} = require('../lib/private-file');
  const {privateProblem} = require('../lib/win-acl');
  const dir = tmp('ch-oa-pf-');
  try {
    assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: (p) => readAs(p, OTHER_ACES)}),
      (e) => /access rule other than a plain allow or deny/.test(e.message) && !/icacls/.test(e.message) && /; it may already have been changed: install ch-local again/.test(e.message));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('the credential store\'s folder another account may already have changed: moved aside, its keys replaced, never repaired', () => {
  const store = require('../lib/credential-store');
  const {privateProblem} = require('../lib/win-acl');
  const h = tmp('ch-oa-cred-');
  try {
    const dir = path.join(h, 'credentials');
    fs.mkdirSync(dir);
    // (the command as every credential line names it, for this home: never a bare name not on PATH)
    const add = require('../lib/command-line').chLocal(require('../lib/home').layout({COUNTINGHOUSE_HOME: h}), 'credentials add <module>');
    assert.ok(!add.startsWith('ch-local '), add);
    const MOVE = `; it may already have been read or changed: move it aside, replace those keys where you made them, and add the new ones (${add}), which makes a new folder; then delete the old folder (it still holds the old keys)`;
    const OTHER = 'S-1-5-21-1-2-3-1002';
    for (const [label, reading] of [
      ['a rule the listing leaves out', asDir(OTHER_ACES)],
      ['another account can write it', asDir({user: ME, owner: ME, otherAces: false, rules: OWN.concat({sid: OTHER, type: 'Allow', rights: 0x1301bf})})],
      ['another account owns it', asDir({user: ME, owner: OTHER, otherAces: false, rules: OWN})],
      ['read by the other reader', Object.assign({}, asDir({user: ME, owner: ME, otherAces: false, rules: OWN.concat({sid: OTHER, type: 'Allow', rights: 1179817})}), {reader: 'file'})]]) {
      assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => reading}}), (e) => {
        assert.ok(e.message.endsWith(MOVE), `${label}: ${e.message}`);
        assert.ok(!/icacls|PowerShell/.test(e.message), `${label}: no repair lines`);
        return true;
      });
    }
    // (a folder others may only read: the lines, and no move-aside)
    const open = {user: ME, owner: ME, otherAces: false, rules: OWN.concat({sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817})};
    assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => asDir(open)}}), (e) => e.message.includes('in Windows PowerShell (powershell.exe):\n  icacls ') && !e.message.includes('move it aside'));
  } finally { fs.rmSync(h, {recursive: true, force: true}); }
});

test('a change, failing closed, in both copies: a reading that names no user; a right outside the read-only ones (an allow-list)', () => {
  for (const file of ['../lib/win-acl', '../clients/claude-code/bin/win-acl']) {
    const w = require(file);
    assert.strictEqual(w.foreignChange({otherAces: false, rules: []}), true, `${file}: no user`);
    const user = 'S-1-5-21-1-2-3-1001';
    const other = 'S-1-5-21-1-2-3-1002';
    // (bit 9, no right Windows names today: not a read, so a change)
    const of = (rights) => w.foreignChange({user, owner: user, otherAces: false, rules: [{sid: other, type: 'Allow', rights, inherited: false, inheritOnly: false}]});
    assert.strictEqual(of(0x200), true, `${file}: an unnamed right`);
    assert.strictEqual(of(0x1 | 0x80 | 0x20000 | 0x100000), false, `${file}: reads only`);
    assert.deepStrictEqual(w.openPrincipals({user, rules: [{sid: other, type: 'Allow', rights: 0x200, inherited: false, inheritOnly: false}]}).map((p) => p.change), [true], `${file}: openPrincipals`);
  }
});

test('the credential store: an inert rule (inherit-only, inheriting nothing) is no change; a reading that names no user or reader is said as it is', () => {
  const store = require('../lib/credential-store');
  const {privateProblem} = require('../lib/win-acl');
  const h = tmp('ch-oa-cred2-');
  try {
    const dir = path.join(h, 'credentials');
    fs.mkdirSync(dir);
    const OTHER = 'S-1-5-21-1-2-3-1002';
    const inert = asDir({user: ME, owner: ME, otherAces: false, rules: OWN.concat({sid: OTHER, type: 'Allow', rights: 0x1301bf, inheritOnly: true, inherits: false},
      {sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817})});
    assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => inert}}), (e) => !e.message.includes('move it aside') && e.message.includes('icacls'));
    for (const w of ['../lib/win-acl', '../clients/claude-code/bin/win-acl']) assert.strictEqual(require(w).foreignChange(inert), false, w);
    // (unjudged -- no user, or no owner, as privateProblem can't read it: still refused, never with repair lines)
    for (const unjudged of [{otherAces: false, rules: OWN}, {user: ME, reader: 'directory', otherAces: false, rules: OWN}, {user: ME, owner: ME, reader: 'directory', otherAces: false}]) {
      assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => unjudged}}),
        (e) => e instanceof store.StoreProblem && !e.message.includes('move it aside') && !e.message.includes('may already have been read') && !/icacls|PowerShell/.test(e.message), JSON.stringify(unjudged));
    }
    // (an inherit-only rule is inert only when it inherits nothing, on a file or a folder; one that flows into a folder's
    // children (OI or CI) is a change)
    for (const w of ['../lib/win-acl', '../clients/claude-code/bin/win-acl']) {
      const fc = require(w).foreignChange;
      const io = (inherits) => ({sid: OTHER, type: 'Allow', rights: 0x1301bf, inheritOnly: true, inherits});
      assert.strictEqual(fc({reader: 'file', user: ME, owner: ME, otherAces: false, rules: OWN.concat(io(false))}), false, `${w}: a file's, inheriting nothing`);
      assert.strictEqual(fc({reader: 'directory', user: ME, owner: ME, otherAces: false, rules: OWN.concat(io(false))}), false, `${w}: a folder's, inheriting nothing`);
      assert.strictEqual(fc({reader: 'directory', user: ME, owner: ME, otherAces: false, rules: OWN.concat(io(true))}), true, `${w}: a folder's, flowing into its children`);
      assert.strictEqual(fc({reader: 'directory', user: ME, owner: ME, otherAces: false, rules: OWN.concat(io(undefined))}), true, `${w}: not said: a change`);
    }
  } finally { fs.rmSync(h, {recursive: true, force: true}); }
});
