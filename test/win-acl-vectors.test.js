'use strict';
require('./tmp-dirs');
// The private check, from one table of vectors (test/fixtures/win-acl-vectors.json) shared with the shim's
// trust.rs: ch-local's lib/win-acl.js privateProblem and the plugin's copy of it, on every OS for the "rule" cases,
// and on Windows for the "windows" cases, made with icacls (or a NULL DACL) on a folder or a file of this test's own
// and read by fileAcl, as the shim's Rust test reads the same cases with its own reader.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const VECTORS = require('./fixtures/win-acl-vectors.json');
const LIBS = [['ch-local', require('../lib/win-acl')], ['the plugin', require('../clients/claude-code/bin/win-acl')]];
const WIN = process.platform === 'win32';

// The table is copied, byte for byte, as countinghouse test/fixtures/win-acl-vectors.json, whose test pins the same
// sha256 (line endings as LF, so a CRLF checkout reads the same): a change to either copy fails its own repo's test until
// both copies and both pins move together
const VECTORS_SHA256 = '9d4820895928de6d8207794d6fa53b06ef1b8fa031642198d7eb4ea0d0f1ea39';
test('the shared vectors are the content both repos pin', () => {
  const bytes = fs.readFileSync(path.join(__dirname, 'fixtures', 'win-acl-vectors.json'), 'utf8').replace(/\r\n/g, '\n');
  assert.strictEqual(require('node:crypto').createHash('sha256').update(bytes, 'utf8').digest('hex'), VECTORS_SHA256);
});

// A rule case as the .NET reader gives it: the plain allow and deny ACEs as rules (type, rights, inheritOnly from IO,
// inherits from OI or CI, left out where the case says the reader did not give it: "?"), any other ACE type as
// otherAces
// A case's expectation: "expect" is required, a problem's words or null (private); a case without it, or with anything
// else there, is a mistake in the table, never "no problem"
function expectOf(c) {
  if (c == null || !Object.prototype.hasOwnProperty.call(c, 'expect') || (c.expect !== null && typeof c.expect !== 'string')) {
    throw new Error(`a vector without "expect" (a string or null): ${JSON.stringify(c)}`);
  }
  return c.expect;
}

function asRead(c) {
  const flags = (f) => new Set(String(f).split(/\s+/).filter(Boolean));
  const plain = c.aces.filter((a) => a.type === 'A' || a.type === 'D');
  return {
    user: VECTORS.user,
    owner: c.owner,
    otherAces: c.otherAces || plain.length !== c.aces.length,
    // (the reader the case's own kind takes: lib/win-acl.js refuses the other one, a check the shim has no need of)
    reader: c.dir ? 'directory' : 'file',
    rules: plain.map((a) => {
      const f = flags(a.flags);
      return {sid: a.sid, rights: a.mask, type: a.type === 'A' ? 'Allow' : 'Deny', inheritOnly: f.has('IO'),
        ...(f.has('?') ? {} : {inherits: f.has('OI') || f.has('CI')})};
    })
  };
}

test('a vector without "expect", or with one that is neither words nor null, is refused, never read as no problem', () => {
  assert.throws(() => expectOf({name: 'x', dir: true}), /without "expect"/);
  assert.throws(() => expectOf({name: 'x', expected: null}), /without "expect"/);
  assert.throws(() => expectOf({name: 'x', expect: undefined}), /without "expect"/);
  assert.throws(() => expectOf({name: 'x', expect: false}), /without "expect"/);
  assert.strictEqual(expectOf({expect: null}), null);
  assert.strictEqual(expectOf({expect: 'is accessible by S-1-1-0'}), 'is accessible by S-1-1-0');
});

test('the shared vectors: every rule case, as both copies of privateProblem judge it', () => {
  assert.strictEqual(VECTORS.rule.length, 27);
  for (const c of VECTORS.rule) {
    for (const [whose, lib] of LIBS) {
      assert.strictEqual(lib.privateProblem('X', asRead(c), {directory: c.dir}), expectOf(c), `${whose}: ${c.name}`);
    }
  }
});

// The "shape" cases: the ACL as the two JS copies take it from their reader, malformed in ways the shim's typed reader can't
// be (rules missing or null, rights null or not a number, an inherit-only rule of a type other than Allow or Deny): each
// is refused, never read as private
test('the shared vectors: every shape case is refused by both copies of privateProblem, never read as private', () => {
  assert.strictEqual(VECTORS.shape.length, 14);
  for (const c of VECTORS.shape) {
    for (const [whose, lib] of LIBS) {
      const expect = expectOf(c);
      assert.notStrictEqual(expect, null, `${c.name}: a shape case is a refusal`);
      assert.ok(c.acl.reader === 'directory' || c.acl.reader === 'file', `${c.name}: a shape case says its reader, so it tests its corner`);
      assert.strictEqual(lib.privateProblem('X', JSON.parse(JSON.stringify(c.acl)), {directory: c.dir}), expect, `${whose}: ${c.name}`);
    }
  }
});

// The advice beside such a refusal fails closed too: a rule that can't be read, or of a type other than Allow or Deny, is
// taken as one another account could change it by (the move-aside advice, never repair lines)
test('the shared vectors: foreignChange is true for every shape case of an unreadable or other-typed rule', () => {
  const unreadable = VECTORS.shape.filter((c) => /inherit-only rule of another type|rights are|SID is not one/.test(c.name));
  assert.strictEqual(unreadable.length, 9);
  for (const c of unreadable) {
    for (const [whose, lib] of LIBS) assert.strictEqual(lib.foreignChange(JSON.parse(JSON.stringify(c.acl))), true, `${whose}: ${c.name}`);
  }
});

test('an inherits that is anything but a boolean is taken as inheriting (fail closed)', () => {
  const c = VECTORS.rule.find((x) => /fail closed/.test(x.name));
  for (const odd of [undefined, null, 'false', 0]) {
    const acl = asRead(c);
    for (const r of acl.rules) if (r.inheritOnly) r.inherits = odd;
    for (const [whose, lib] of LIBS) assert.strictEqual(lib.privateProblem('X', acl, {directory: true}), expectOf(c), `${whose}: ${JSON.stringify(odd)}`);
  }
});

const SYS32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const icacls = (p, args) => execFileSync(path.win32.join(SYS32, 'icacls.exe'), [p, ...args], {windowsHide: true});
// (the path in an environment variable, as ACL_FN takes it, never inside a quoted string: PowerShell takes U+2018-U+201B
// as quotes too)
const powershell = (line, p) => execFileSync(path.win32.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')],
  {encoding: 'utf8', env: Object.assign({}, process.env, {CH_ACL_PATH: p})});

test('the shared vectors: every windows case, made with icacls and read by fileAcl', {skip: !WIN && 'the Windows legs only'}, () => {
  assert.strictEqual(VECTORS.windows.length, 7);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acl-vectors-'));
  // (every case runs, and every mismatch is said at the end: one CI round shows them all)
  const wrong = [];
  try {
    VECTORS.windows.forEach((c, i) => {
      const expect = expectOf(c);
      const p = path.join(root, `case-${i}`);
      if (c.dir) fs.mkdirSync(p); else fs.writeFileSync(p, 'x');
      const me = LIBS[0][1].fileAcl(p).user;
      // (private first: this user and SYSTEM, full, nothing inherited)
      icacls(p, ['/inheritance:r', '/grant:r', c.dir ? `*${me}:(OI)(CI)F` : `*${me}:F`, c.dir ? '*S-1-5-18:(OI)(CI)F' : '*S-1-5-18:F']);
      if (c.nullDacl) {
        const T = c.dir ? '[System.IO.Directory]' : '[System.IO.File]';
        // (the Access section only: writing the SACL needs a privilege a developer's shell lacks)
        powershell(`$a = ${T}::GetAccessControl($env:CH_ACL_PATH); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access'); ${T}::SetAccessControl($env:CH_ACL_PATH, $a)`, p);
      }
      for (const g of c.grant || []) icacls(p, ['/grant', g]);
      for (const [whose, lib] of LIBS) {
        const acl = lib.fileAcl(p);
        const got = lib.privateProblem('X', acl, {directory: c.dir});
        if (got !== (expect == null ? null : `X ${expect}`)) wrong.push(`${whose}: ${c.name}: ${JSON.stringify(got)} for ${JSON.stringify(acl)}`);
        // (noDacl gives a NULL DACL home its own words and the move-aside advice; foreignChange, through .NET's stand-in rule,
        // is the fallback were noDacl missing)
        if (acl.noDacl !== (c.nullDacl === true)) wrong.push(`${whose}: ${c.name}: noDacl is ${JSON.stringify(acl.noDacl)}`);
        if (c.nullDacl && lib.foreignChange(acl) !== true) wrong.push(`${whose}: ${c.name}: foreignChange is not true for ${JSON.stringify(acl)}`);
      }
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
  assert.deepStrictEqual(wrong, []);
});
