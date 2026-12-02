'use strict';
require('./tmp-dirs');
// lib/win-acl.js, as countinghouse's copy (#275) plus makePrivateDirs (C4c):
// the scripts name no cmdlet, privateProblem's rule for directories, and on
// Windows, the daemon's run directories made private.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const winAcl = require('../lib/win-acl');

const USER = 'S-1-5-21-1000000000-1000000000-1000000000-1001';
const FULL = 2032127;
const ace = (sid, rights = FULL, extra = {}) => Object.assign({sid, rights, type: 'Allow', inheritOnly: false}, extra);
// (read by the directory reader, as most cases here are; a file's case says so)
const priv = () => ({user: USER, owner: USER, otherAces: false, reader: 'directory', rules: [ace(USER), ace(winAcl.SYSTEM)]});

test('the PowerShell it runs names no cmdlet (a lookup rebuilds the module cache, and would load module code)', () => {
  for (const name of ['FILE_ACL_SCRIPT', 'FILE_ACLS_SCRIPT', 'PRIVATE_DIRS_SCRIPT', 'CREATE_SCRIPT', 'NAMES_SCRIPT', 'FILE_ACLS_EACH_SCRIPT', 'CREATE_MANY_SCRIPT']) {
    const code = winAcl[name].replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
    assert.doesNotMatch(code, /\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/, name);
  }
});

test('privateProblem: a directory\'s inherit-only allow rule for anyone else fails; a file\'s is skipped (countinghouse #275)', () => {
  const flows = priv();
  flows.rules.push(ace('S-1-1-0', FULL, {inheritOnly: true}));
  assert.strictEqual(winAcl.privateProblem('a file', Object.assign({}, flows, {reader: 'file'})), null);
  assert.match(String(winAcl.privateProblem('a directory', flows, {directory: true})), /inherit-only rule for S-1-1-0/);
  const own = priv();
  own.rules.push(ace(USER, FULL, {inheritOnly: true}), ace('S-1-1-0', 0x100000 | 0x20000 | 0x80, {inheritOnly: true}));
  assert.strictEqual(winAcl.privateProblem('a directory', own, {directory: true}), null, 'its own people, and harmless rights, pass');
  const creator = priv();
  creator.rules.push(ace('S-1-3-0', FULL, {inheritOnly: true}));
  assert.strictEqual(winAcl.privateProblem('a directory', creator, {directory: true}), null, 'CREATOR OWNER, inherit-only');
  const group = priv();
  group.rules.push(ace('S-1-3-1', FULL, {inheritOnly: true}));
  assert.match(String(winAcl.privateProblem('a directory', group, {directory: true})), /inherit-only rule for S-1-3-1/, 'CREATOR GROUP: the primary group, every local user');
  const creatorOn = priv();
  creatorOn.rules.push(ace('S-1-3-0', FULL));
  assert.match(String(winAcl.privateProblem('a directory', creatorOn, {directory: true})), /accessible by S-1-3-0/, 'not as a rule on the directory itself');
  assert.match(String(winAcl.privateProblem('a directory', Object.assign(priv(), {rules: [ace(USER), ace('S-1-1-0', 1179817)]}), {directory: true})), /accessible by S-1-1-0/);
});

// The reader picks the directory or the file reader by Directory.Exists, apart from the caller's directory: it says which ran,
// and a reader other than the one the caller judges by is refused, as is a reader not given (fail closed).
const COPIES = [['ch-local', winAcl], ['the plugin', require('../clients/claude-code/bin/win-acl')]];
test('privateProblem: the reader that ran must be the one the caller judges by; none given fails closed', () => {
  for (const [whose, lib] of COPIES) {
    assert.strictEqual(lib.privateProblem('X', Object.assign(priv(), {reader: 'directory'}), {directory: true}), null, whose);
    assert.strictEqual(lib.privateProblem('X', Object.assign(priv(), {reader: 'file'})), null, whose);
    assert.strictEqual(lib.privateProblem('X', Object.assign(priv(), {reader: 'file'}), {directory: true}), 'X was read as a file, not as the folder it should be', whose);
    assert.strictEqual(lib.privateProblem('X', Object.assign(priv(), {reader: 'directory'})), 'X was read as a folder, not as the file it should be', whose);
    // (no icacls lines for an ACL the other reader read, either way round; lines for the reader the caller names)
    const open = (reader) => { const a = Object.assign(priv(), {reader}); a.rules.push(ace('S-1-5-32-545')); return a; };
    assert.strictEqual(lib.fixHint('C:\\X', open('file'), {directory: true}), null, `${whose}: a folder read as a file`);
    assert.strictEqual(lib.fixHint('C:\\X', open('directory'), {directory: false}), null, `${whose}: a file read as a folder`);
    assert.notStrictEqual(lib.fixHint('C:\\X', open('directory'), {directory: true}), null, `${whose}: a folder read as one`);
    assert.notStrictEqual(lib.fixHint('C:\\X', open('file'), {directory: false}), null, `${whose}: a file read as one`);
    for (const odd of [undefined, null, '', 'Directory', true]) {
      for (const directory of [true, false]) {
        const acl = Object.assign(priv(), {reader: odd});
        if (odd === undefined) delete acl.reader;
        assert.strictEqual(lib.privateProblem('X', acl, {directory}), 'X\'s access list could not be read', `${whose}: ${JSON.stringify(odd)}, directory ${directory}`);
        // (and no icacls lines for an ACL it calls unreadable)
        acl.rules.push(ace('S-1-5-32-545'));
        assert.strictEqual(lib.fixHint('C:\\X', acl, {directory}), null, `${whose}: lines for reader ${JSON.stringify(odd)}`);
      }
    }
  }
});

test('on Windows: the reader says which ran, and a folder judged as a file (or a file as a folder) is refused', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-wa-')));
  try {
    const dir = path.join(home, 'd');
    const file = path.join(home, 'f');
    winAcl.makePrivateDirs([dir], [dir]);
    winAcl.createPrivate(file, 'x');
    for (const [whose, lib] of COPIES) {
      const [d, f] = lib.fileAcls([dir, file]);
      assert.strictEqual(d.reader, 'directory', whose);
      assert.strictEqual(f.reader, 'file', whose);
      assert.strictEqual(lib.fileAcl(dir).reader, 'directory', whose);
      assert.strictEqual(lib.privateProblem(dir, d, {directory: true}), null, `${whose}: ${JSON.stringify(d)}`);
      assert.strictEqual(lib.privateProblem(file, f), null, `${whose}: ${JSON.stringify(f)}`);
      assert.strictEqual(lib.privateProblem(dir, d), `${dir} was read as a folder, not as the file it should be`, whose);
      assert.strictEqual(lib.privateProblem(file, f, {directory: true}), `${file} was read as a file, not as the folder it should be`, whose);
    }
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A NULL DACL is refused by otherAces whatever noDacl says, missing or odd included; and noDacl true is refused by itself
// too, so a reading that says no DACL is never private however clean its rules (the reader sets both together today).
// noDacl otherwise chooses a refusal's advice (lib/home.js, the plugin's launch.js)
test('privateProblem: a NULL DACL is refused by otherAces whatever noDacl says; noDacl true is refused by itself', () => {
  const nullDacl = (noDacl) => ({user: USER, owner: USER, otherAces: true, noDacl, reader: 'directory', rules: [ace('S-1-1-0', -1, {inherits: true})]});
  for (const [whose, lib] of COPIES) {
    for (const noDacl of [true, false, undefined, null, 'yes', 0]) {
      assert.strictEqual(lib.privateProblem('X', nullDacl(noDacl), {directory: true}), 'X has an access rule other than a plain allow or deny, or its rules could not all be read', `${whose}: ${JSON.stringify(noDacl)}`);
      assert.strictEqual(lib.privateProblem('X', Object.assign(priv(), {noDacl}), {directory: true}),
        noDacl === true ? 'X has no access list (as on a FAT32 or exFAT drive)' : null, `${whose}: a private ACL, noDacl ${JSON.stringify(noDacl)}`);
    }
  }
});

// The advice beside a refusal fails closed on a malformed reading too: a grant to another account whose rights can't be
// read is taken as one that changes it (the move-aside advice, never the repair lines), and no repair lines are made
// for an ACL whose rules weren't given
test('foreignChange and fixHint: a malformed reading means move aside, never repair lines', () => {
  for (const [whose, lib] of [['ch-local', winAcl], ['the plugin', require('../clients/claude-code/bin/win-acl')]]) {
    for (const rights of [null, '', undefined, 'x']) {
      const acl = Object.assign(priv(), {rules: [ace(USER), {sid: 'S-1-1-0', rights, type: 'Allow', inheritOnly: false}]});
      assert.strictEqual(lib.foreignChange(acl), true, `${whose}: rights ${JSON.stringify(rights)}`);
    }
    assert.strictEqual(lib.foreignChange(Object.assign(priv(), {rules: [ace(USER), ace('S-1-1-0', 0x120089)]})), false, `${whose}: a read grant`);
    // (a rule that can't be read at all, or of another type: a change)
    for (const odd of [null, {sid: 7, rights: FULL, type: 'Allow'}, {sid: 'S-1-1-0', rights: FULL, type: 3}, {sid: 'S-1-1-0', rights: FULL, type: 'Audit'}]) {
      assert.strictEqual(lib.foreignChange(Object.assign(priv(), {rules: [ace(USER), odd]})), true, `${whose}: ${JSON.stringify(odd)}`);
    }
    assert.strictEqual(lib.foreignChange(Object.assign(priv(), {rules: [ace(USER), ace('S-1-1-0', FULL, {type: 'Deny'})]})), false, `${whose}: a deny is no grant`);
    for (const rules of [undefined, null]) {
      const acl = priv(); acl.rules = rules;
      assert.strictEqual(lib.fixHint('C:\\X', acl, {directory: true}), null, `${whose}: rules ${JSON.stringify(rules)}`);
    }
    // (no DACL at all: no repair lines, which can't put one on a FAT32 or exFAT volume)
    assert.strictEqual(lib.fixHint('C:\\X', Object.assign(priv(), {noDacl: true, otherAces: true, rules: [ace('S-1-1-0', -1, {inherits: true})]}), {directory: true}), null, `${whose}: no DACL`);
    assert.notStrictEqual(lib.fixHint('C:\\X', Object.assign(priv(), {rules: [ace(USER), ace('S-1-1-0', FULL)]}), {directory: true}), null, `${whose}: a DACL to repair`);
  }
});

// The NULL DACL match is anchored to the DACL itself: NO_ACCESS_CONTROL as text inside a conditional ACE's expression
// is no NULL DACL (the pattern taken from the script and run as PowerShell's -match runs it: case-insensitive). The
// pattern must keep to syntax JavaScript and .NET read alike (no inline options, named groups or \p classes), and no '
// inside it, for this to stand for the Windows reader.
test('noDacl: NO_ACCESS_CONTROL counts only as the DACL itself, never inside a conditional ACE', () => {
  for (const [whose, lib] of [['ch-local', winAcl], ['the plugin', require('../clients/claude-code/bin/win-acl')]]) {
    const line = lib.ACL_FN.find((l) => l.includes('$nodacl = '));
    const m = /-match '([^']*NO_ACCESS_CONTROL[^']*)'/.exec(line);
    assert.ok(m != null, `${whose}: ${line}`);
    const re = new RegExp(m[1], 'i');
    assert.strictEqual(re.test('D:NO_ACCESS_CONTROL'), true, whose);
    assert.strictEqual(re.test('D:PNO_ACCESS_CONTROL'), true, `${whose}: with a flag`);
    assert.strictEqual(re.test('D:P(XA;;FA;;;WD;(@User.NO_ACCESS_CONTROL == 1))'), false, `${whose}: text in a conditional ACE`);
  }
});

test('makePrivateDirs and fileAcls take one or more paths, none with a line break', () => {
  assert.throws(() => winAcl.fileAcls([]), /one or more paths/);
  assert.throws(() => winAcl.makePrivateDirs(['C:\\a\nb'], ['C:\\a']), /line break/);
});

test('on Windows: the run directories are made, or put right, private; the files made in them inherit only this user and SYSTEM', {skip: process.platform !== 'win32' && 'Windows only'}, () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-wa-')));
  try {
    const run = path.join(home, 'run');
    const daemon = path.join(run, 'daemon');
    fs.mkdirSync(run);   // there already, with the inherited DACL: put right
    const acls = winAcl.makePrivateDirs([run, daemon], [run, daemon]);
    assert.strictEqual(acls.length, 2);
    for (const [i, d] of [run, daemon].entries()) assert.strictEqual(winAcl.privateProblem(d, acls[i], {directory: true}), null, JSON.stringify(acls[i]));
    fs.writeFileSync(path.join(daemon, 'start.lock'), 'x');
    assert.strictEqual(winAcl.privateProblem('a file made there', winAcl.fileAcl(path.join(daemon, 'start.lock'))), null);
    // a second call on the same directories is the same
    const again = winAcl.makePrivateDirs([run, daemon], [daemon]);
    assert.strictEqual(winAcl.privateProblem(daemon, again[0], {directory: true}), null);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A12 (the final pass): createPrivate read its stdin as console text and
// wrote ASCII.GetBytes of it, so every byte past ASCII became '?' (a
// credential, a name, a home under C:\Users\José). The data goes as base64
// of its bytes, decoded by FromBase64String: the bytes written are the
// bytes given.
test('A12: createPrivate hands PowerShell its data as base64 of the bytes, decoded whole', () => {
  const winAcl = require('../lib/win-acl');
  assert.match(winAcl.CREATE_SCRIPT, /\[System\.Convert\]::FromBase64String\(\[Console\]::In\.ReadToEnd\(\)\.Trim\(\)\)/);
  assert.doesNotMatch(winAcl.CREATE_SCRIPT, /ASCII/);
  const data = '{"home":"C:\\\\Users\\\\José","token":"x€y"}';
  assert.strictEqual(Buffer.from(winAcl.createInput(data), 'base64').toString('utf8'), data);
  const bytes = Buffer.from([0, 255, 128, 0xc3]);
  assert.strictEqual(winAcl.createInput(bytes), bytes.toString('base64'), 'a Buffer as its bytes, never through text');
  assert.strictEqual(winAcl.createInput(new Uint8Array([0, 255])), Buffer.from([0, 255]).toString('base64'), 'any view as its bytes');
  for (const bad of [undefined, null, 5]) assert.throws(() => winAcl.createInput(bad), /not a string or bytes/);
});

test('A12, on Windows: a file createPrivate makes holds exactly the bytes given', {skip: process.platform !== 'win32' && 'PowerShell'}, () => {
  const {createPrivate} = require('../lib/win-acl');
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ch-acl-bytes-'));
  try {
    const file = require('node:path').join(dir, 'f.json');
    const data = '{"home":"C:\\\\Users\\\\José","token":"x€y"}';
    createPrivate(file, data);
    assert.strictEqual(require('node:fs').readFileSync(file, 'utf8'), data);
    // (bytes that aren't UTF-8 text, as they are)
    const raw = Buffer.from([0, 255, 128, 0xc3]);
    createPrivate(`${file}.bin`, raw);
    assert.ok(require('node:fs').readFileSync(`${file}.bin`).equals(raw));
  } finally {
    require('node:fs').rmSync(dir, {recursive: true, force: true});
  }
});

test('A9 (L7): the private-directories script refuses a missing parent: CreateDirectory would make a removed home again', () => {
  const {PRIVATE_DIRS_SCRIPT} = require('../lib/win-acl');
  assert.match(PRIVATE_DIRS_SCRIPT, /elseif \(-not \[System\.IO\.Directory\]::Exists\(\[System\.IO\.Path\]::GetDirectoryName\(\$d\)\)\) \{ throw /);
});

// An inherit-only rule that inherits into nothing (IO with neither OI nor CI) is inert: .NET drops it from the rules it reads,
// so a folder carrying one is private, as the native shim reads it too (shim/src/trust.rs; the review of the shim's trust)
test('on Windows: a folder with an inert inherit-only rule (IO alone) for Users is private, as the shim reads it', {skip: process.platform !== 'win32' && 'icacls'}, () => {
  const {execFileSync} = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acl-io-'));
  try {
    winAcl.makePrivateDirs([dir], [dir]);
    const icacls = path.win32.join(winAcl.windowsDir(), 'System32', 'icacls.exe');
    execFileSync(icacls, [dir, '/grant', '*S-1-5-32-545:(IO)(W)'], {windowsHide: true});
    const read = winAcl.fileAcl(dir);
    assert.strictEqual(winAcl.privateProblem(dir, read, {directory: true}), null, JSON.stringify(read));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// A change of the credential store makes its files in ONE run (#273's Windows leg): each made as createPrivate makes one
// -- the same protected DACL, CreateNew, no sharing -- and a batch with one that fails leaves none of its files
test('createPrivates\' script makes each file with createPrivate\'s own ACL, and removes what it made when one fails', () => {
  const {CREATE_MANY_SCRIPT} = winAcl;
  for (const line of ['$a.SetAccessRuleProtection($true, $false)', '[System.IO.FileMode]::CreateNew', '[System.IO.FileShare]::None']) assert.ok(CREATE_MANY_SCRIPT.includes(line), line);
  assert.match(CREATE_MANY_SCRIPT, /catch \{\n  foreach \(\$m in \$made\) \{ try \{ \[System\.IO\.File\]::Delete\(\$m\) \}/);
  // (the paths from the environment, never stdin: stdin is read in the console's code page)
  assert.match(CREATE_MANY_SCRIPT, /\$paths = \$env:CH_ACL_FILES\.Split/);
  assert.doesNotMatch(CREATE_MANY_SCRIPT, /ConvertFrom-Json|Where-Object|ForEach-Object/);
  // (a made file is listed before its bytes are written: one whose write fails is removed too)
  const added = CREATE_MANY_SCRIPT.indexOf('$made.Add($paths[$i])');
  const written = CREATE_MANY_SCRIPT.indexOf('$fs.Write(');
  assert.ok(added >= 0 && written >= 0 && added < written, `${added} < ${written}`);
  // (its first 8 lines are CREATE_SCRIPT's ACL lines, exactly: a reorder there can't change the batch's DACL)
  const head = CREATE_MANY_SCRIPT.split('\n').slice(0, 8);
  assert.deepStrictEqual(head, winAcl.CREATE_SCRIPT.split('\n').slice(0, 8));
  assert.ok(head.every((l) => !l.includes('$env:CH_ACL_FILE') && !l.includes('$bytes')), head.join('\n'));
  assert.ok(head.some((l) => l.includes('SetAccessRuleProtection($true, $false)')) && head.filter((l) => l.includes('AddAccessRule(')).length === 2);
  assert.throws(() => winAcl.createPrivates([{file: 'a\tb', data: 'x'}]), /file 0 of the batch has a control character/);
});

test('on Windows: createPrivates makes every file private with its bytes; one that fails leaves none of the batch', {skip: process.platform !== 'win32' && 'PowerShell'}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acl-many-'));
  try {
    const one = path.join(dir, 'one.json');
    const two = path.join(dir, 'twó-€.key');
    const raw = Buffer.from([0, 255, 128, 0xc3]);
    winAcl.createPrivates([{file: one, data: '{"x":"€"}'}, {file: two, data: raw}]);
    assert.strictEqual(fs.readFileSync(one, 'utf8'), '{"x":"€"}');
    assert.ok(fs.readFileSync(two).equals(raw));
    for (const f of [one, two]) assert.strictEqual(winAcl.privateProblem(f, winAcl.fileAcl(f)), null, f);
    // (a batch of one: its own line, never nested)
    const lone = path.join(dir, 'lone');
    winAcl.createPrivates([{file: lone, data: 'z'}]);
    assert.strictEqual(fs.readFileSync(lone, 'utf8'), 'z');
    // (the second's name is taken: the first, made in this batch, is removed; the one there is left as it was)
    const fresh = path.join(dir, 'fresh');
    assert.throws(() => winAcl.createPrivates([{file: fresh, data: 'a'}, {file: one, data: 'b'}]), /file 1 of the batch was not made/);
    assert.ok(!fs.existsSync(fresh), 'what the batch made is removed');
    assert.strictEqual(fs.readFileSync(one, 'utf8'), '{"x":"€"}');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
