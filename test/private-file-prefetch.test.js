'use strict';
require('./tmp-dirs');
// readPrivateIn on Windows (cold-start part 3): the folder's ACL and the
// file's in one win-acl prefetch, read at the moment of the read and kept for
// it alone; the checks and their refusals as before (lstat first, the folder
// then the file). Every system: the platform and the ACL reader are given.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');
const {readPrivateIn} = require('../lib/private-file');
const {privateProblem} = require('../lib/win-acl');
const {readAs} = require('./win-acl-reader');

const me = 'S-1-5-21-1-2-3-1001';
const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
const open = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817}]};
const reader = (aclOf) => {
  const seen = {prefetched: [], single: 0};
  return {seen, acl: {privateProblem, fileAcl: (p) => { seen.single++; return readAs(p, mine); },
    prefetch: (paths) => { seen.prefetched.push(paths.map((p) => path.resolve(p))); return (p) => readAs(p, aclOf(p)); }}};
};

test('Windows: the folder and the file in one prefetch, never a single read; the bytes read', () => {
  const dir = tmp('ch-pf-win-');
  fs.writeFileSync(path.join(dir, 'secret'), 'abc');
  const r = reader(() => mine);
  assert.strictEqual(readPrivateIn(dir, 'secret', 80, 'win32', r.acl).toString(), 'abc');
  assert.deepStrictEqual(r.seen.prefetched, [[path.resolve(dir), path.resolve(dir, 'secret')]]);
  assert.strictEqual(r.seen.single, 0);
});

test('Windows: a file another user can reach is refused as before, from the prefetched ACL; a second read prefetches again (nothing kept)', () => {
  const dir = tmp('ch-pf-win-');
  const file = path.join(dir, 'daemon.json');
  fs.writeFileSync(file, '{}');
  const r = reader((p) => (path.resolve(p) === path.resolve(file) ? open : mine));
  assert.throws(() => readPrivateIn(dir, 'daemon.json', 4096, 'win32', r.acl), /accessible by S-1-5-32-545/);
  assert.throws(() => readPrivateIn(dir, 'daemon.json', 4096, 'win32', r.acl), /accessible by S-1-5-32-545/);
  assert.strictEqual(r.seen.prefetched.length, 2);
  assert.strictEqual(r.seen.single, 0);
});

test('Windows: a missing file is refused by lstat as before; no ACL read of it', () => {
  const dir = tmp('ch-pf-win-');
  const asked = [];
  const acl = {privateProblem, fileAcl: (p) => readAs(p, mine), prefetch: () => (p) => { asked.push(path.resolve(p)); return readAs(p, mine); }};
  assert.throws(() => readPrivateIn(dir, 'secret', 80, 'win32', acl), (e) => e.code === 'ENOENT');
  assert.deepStrictEqual(asked, [path.resolve(dir)]);
});

// (the medium on part 3: a path the batch couldn't answer goes to the
// caller's own single read, never win-acl's, which would start PowerShell)
test('Windows: a path the batch could not answer goes to the caller\'s own single read', () => {
  const dir = tmp('ch-pf-win-');
  fs.writeFileSync(path.join(dir, 'secret'), 'abc');
  const asked = [];
  const acl = {privateProblem, fileAcl: (p) => { asked.push(path.resolve(p)); return readAs(p, mine); },
    prefetch: (paths, opts) => require('../lib/win-acl').prefetch(paths, Object.assign({}, opts, {run: () => { throw new Error('the run failed'); }}))};
  assert.strictEqual(readPrivateIn(dir, 'secret', 80, 'win32', acl).toString(), 'abc');
  assert.deepStrictEqual(asked, [path.resolve(dir), path.resolve(dir, 'secret')]);
});

test('Windows: a reader with no prefetch is used as before, two single reads', () => {
  const dir = tmp('ch-pf-win-');
  fs.writeFileSync(path.join(dir, 'secret'), 'abc');
  let single = 0;
  assert.strictEqual(readPrivateIn(dir, 'secret', 80, 'win32', {privateProblem, fileAcl: (p) => { single++; return readAs(p, mine); }}).toString(), 'abc');
  assert.strictEqual(single, 2);
});


// A private folder's inherit-only rules flow into every file made in it, so the folder is read as a directory's ACL (win-acl's
// privateProblem with {directory: true}), as every other private folder ch-local checks is; a file's inherit-only rule flows nowhere
test('Windows: a folder whose inherit-only rule grants another account more than harmless is refused; the same rule on a file is not', () => {
  const {checkPathWindows} = require('../lib/private-file');
  const dir = tmp('ch-pf-win-');
  const inheritOnly = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 0x2, inheritOnly: true}]};
  const acl = {privateProblem, fileAcl: (p) => readAs(p, inheritOnly)};
  assert.throws(() => checkPathWindows(dir, true, acl), (e) => /inherit-only rule for S-1-5-32-545/.test(e.message), 'the folder');
  const file = path.join(dir, 'f'); fs.writeFileSync(file, 'x');
  assert.doesNotThrow(() => checkPathWindows(file, false, acl), 'the file');
  // (and a folder whose rules are all its own is read as before)
  assert.doesNotThrow(() => checkPathWindows(dir, true, {privateProblem, fileAcl: (p) => readAs(p, mine)}));
});

test('Windows: readPrivateIn refuses a folder whose prefetched ACL has another account\'s inherit-only rule; the file is never read', () => {
  const dir = tmp('ch-pf-win-');
  fs.writeFileSync(path.join(dir, 'secret'), 'abc');
  const inheritOnly = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 0x2, inheritOnly: true}]};
  const r = reader((p) => (path.resolve(p) === path.resolve(dir) ? inheritOnly : mine));
  assert.throws(() => readPrivateIn(dir, 'secret', 80, 'win32', r.acl), /inherit-only rule for S-1-5-32-545/);
  assert.strictEqual(r.seen.single, 0);
});

// A folder another account could change (write for Users, inherit-only too) may already have been changed: never a repair, a
// reinstall; one refused only for a grant that changes nothing (Users reading) says how to make it this user's alone, as the
// credential store's does (win-acl's fixHint for a directory)
test('Windows: a folder another account could change is never repaired; one it can only read says how to make it this user\'s alone', () => {
  const {checkPathWindows} = require('../lib/private-file');
  const {fixHint} = require('../lib/win-acl');
  const dir = tmp('ch-pf-win-');
  const writes = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 0x2, inheritOnly: true}]};
  assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: (p) => readAs(p, writes)}),
    (e) => e.code === 'NOT_PRIVATE' && e.message === `${dir} has an inherit-only rule for S-1-5-32-545, which the files made in it would take; it may already have been changed: install ch-local again (\`npx @countinghouse/ch-local@latest install\`), which puts back a checked copy`);
  // (owned by Administrators, as an elevated process's folders are: its own, so the install ending)
  const admin = {...writes, owner: 'S-1-5-32-544'};
  assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: (p) => readAs(p, admin)}),
    (e) => e.message.endsWith('; it may already have been changed: install ch-local again (`npx @countinghouse/ch-local@latest install`), which puts back a checked copy'));
  // (another owner: the same, whatever its rules)
  const owned = {...writes, owner: 'S-1-5-21-1-2-3-999', rules: [{sid: me, type: 'Allow', rights: 2032127}]};
  assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: (p) => readAs(p, owned)}),
    (e) => e.message.endsWith('; it may already have been changed: move it aside, then install ch-local again (`npx @countinghouse/ch-local@latest install`)') && !e.message.includes('PowerShell'));
  const reads = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 0x120089, inheritOnly: true}]};
  const hint = fixHint(dir, readAs(dir, reads), {directory: true});
  assert.ok(hint != null && hint.includes('PurgeAccessRules') && hint.includes('S-1-5-32-545'), hint);
  assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: (p) => readAs(p, reads)}),
    (e) => e.message === `${dir} has an inherit-only rule for S-1-5-32-545, which the files made in it would take; to make it this user's alone, in Windows PowerShell (powershell.exe):\n  ${hint}`);
});

// A path read by the other reader (a folder read as a file, a file as a folder: it changed kind since the lstat, what a swap looks
// like) is put back by a reinstall, as a folder another account could change, never the lines
test('Windows: a folder read as a file, or a file read as a folder, is refused with the reinstall advice, never the lines', () => {
  const {checkPathWindows} = require('../lib/private-file');
  const dir = tmp('ch-pf-win-');
  const file = path.join(dir, 'secret');
  fs.writeFileSync(file, 'abc');
  const AGAIN = 'it may already have been changed: install ch-local again (`npx @countinghouse/ch-local@latest install`), which puts back a checked copy';
  assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: () => ({...mine, reader: 'file'})}),
    (e) => e.code === 'NOT_PRIVATE' && e.message === `${dir} was read as a file, not as the folder it should be; ${AGAIN}`);
  assert.throws(() => checkPathWindows(file, false, {privateProblem, fileAcl: () => ({...open, reader: 'directory'})}),
    (e) => e.code === 'NOT_PRIVATE' && e.message === `${file} was read as a folder, not as the file it should be; ${AGAIN}`);
  // (a reader not said: the access list could not be read, as before)
  assert.throws(() => checkPathWindows(dir, true, {privateProblem, fileAcl: () => mine}), (e) => e.message.startsWith(`${dir}'s access list could not be read`));
});

// On Windows itself: the hinted commands clear a real inherit-only grant on a real folder, and the folder then passes
test('Windows, for real: the hint clears an inherit-only grant for Users on a folder, and the folder then passes', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const {checkPathWindows} = require('../lib/private-file');
  const winAcl = require('../lib/win-acl');
  const {execFileSync} = require('node:child_process');
  const dir = tmp('ch-pf-win-real-');
  const icacls = path.win32.join(winAcl.windowsDir(), 'System32', 'icacls.exe');
  // (a read grant: one that changes nothing, so the folder is repaired, never one another could have changed)
  execFileSync(icacls, [dir, '/grant', '*S-1-5-32-545:(OI)(CI)(IO)(R)'], {windowsHide: true});
  const before = winAcl.fileAcl(dir);
  assert.ok((before.rules || []).some((r) => r.sid === 'S-1-5-32-545' && r.inheritOnly === true && r.type === 'Allow'), JSON.stringify(before));
  assert.throws(() => checkPathWindows(dir, true), (e) => e.code === 'NOT_PRIVATE' && /inherit-only rule for S-1-5-32-545/.test(e.message));
  const hint = winAcl.fixHint(dir, before, {directory: true});
  assert.ok(hint != null, 'a hint');
  // (run as a person runs it, in Windows PowerShell, with no library timeout: a cold PowerShell on a CI runner takes longer than
  // win-acl's own 10 s bound for its ACL reads)
  execFileSync(winAcl.powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', hint], {timeout: 180000, windowsHide: true, encoding: 'utf8'});
  const after = winAcl.fileAcl(dir);
  assert.strictEqual(winAcl.privateProblem(dir, after, {directory: true}), null, JSON.stringify(after));
  assert.doesNotThrow(() => checkPathWindows(dir, true));
});

// On Windows itself: a real folder whose rules give Users write (inherit-only) is refused with the install step, never a
// repair; and the step an install takes for it (win-acl makePrivateDirs, lib/shim-install.js) puts it right
test('Windows, for real: a folder Users could change says to install again, and what an install does then passes it', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const {checkPathWindows} = require('../lib/private-file');
  const winAcl = require('../lib/win-acl');
  const {execFileSync} = require('node:child_process');
  const dir = tmp('ch-pf-win-changed-');
  const icacls = path.win32.join(winAcl.windowsDir(), 'System32', 'icacls.exe');
  execFileSync(icacls, [dir, '/grant', '*S-1-5-32-545:(OI)(CI)(IO)(W)'], {windowsHide: true});
  assert.throws(() => checkPathWindows(dir, true), (e) => e.code === 'NOT_PRIVATE'
    && e.message.endsWith('; it may already have been changed: install ch-local again (`npx @countinghouse/ch-local@latest install`), which puts back a checked copy')
    && !e.message.includes('PowerShell'));
  const [made] = winAcl.makePrivateDirs([dir], [dir]);
  assert.strictEqual(winAcl.privateProblem(dir, made, {directory: true}), null, JSON.stringify(made));
  checkPathWindows(dir, true);
});
