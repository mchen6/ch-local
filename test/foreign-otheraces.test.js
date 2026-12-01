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

test('the credential store\'s folder: the lines, then what they leave in place and what it costs', () => {
  const store = require('../lib/credential-store');
  const {privateProblem} = require('../lib/win-acl');
  const h = tmp('ch-oa-cred-');
  try {
    const dir = path.join(h, 'credentials');
    fs.mkdirSync(dir);
    assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => asDir(OTHER_ACES)}}), (e) => {
      assert.ok(e.message.includes("; to make it this user's alone, in Windows PowerShell (powershell.exe):\n  icacls "), e.message);
      // (the command as every credential line names it, for this home: never a bare name not on PATH)
      const add = require('../lib/command-line').chLocal(require('../lib/home').layout({COUNTINGHOUSE_HOME: h}), 'credentials add <module>');
      assert.ok(!add.startsWith('ch-local '), add);
      assert.ok(e.message.endsWith(`\nThese lines don't remove the rule that isn't a plain allow or deny; if the folder is still refused after them, move it aside and add your credentials again (${add}), which makes a new folder.`), e.message);
      return true;
    });
    // (a folder others may only read: the lines, and no such sentence)
    const open = {user: ME, owner: ME, otherAces: false, rules: OWN.concat({sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817})};
    assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => asDir(open)}}), (e) => !e.message.includes("These lines don't remove"));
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
