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

// A rule case as the .NET reader gives it: the plain allow and deny ACEs as rules (type, rights, inheritOnly from IO,
// inherits from OI or CI, left out where the case says the reader did not give it: "?"), any other ACE type as
// otherAces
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

test('the shared vectors: every rule case, as both copies of privateProblem judge it', () => {
  assert.ok(VECTORS.rule.length >= 20);
  for (const c of VECTORS.rule) {
    for (const [whose, lib] of LIBS) {
      assert.strictEqual(lib.privateProblem('X', asRead(c), {directory: c.dir}), c.expect, `${whose}: ${c.name}`);
    }
  }
});

test('an inherits that is anything but a boolean is taken as inheriting (fail closed)', () => {
  const c = VECTORS.rule.find((x) => /fail closed/.test(x.name));
  for (const odd of [undefined, null, 'false', 0]) {
    const acl = asRead(c);
    for (const r of acl.rules) if (r.inheritOnly) r.inherits = odd;
    for (const [whose, lib] of LIBS) assert.strictEqual(lib.privateProblem('X', acl, {directory: true}), c.expect, `${whose}: ${JSON.stringify(odd)}`);
  }
});

const SYS32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const icacls = (p, args) => execFileSync(path.win32.join(SYS32, 'icacls.exe'), [p, ...args], {windowsHide: true});
const powershell = (line) => execFileSync(path.win32.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')], {encoding: 'utf8'});
const q = (p) => `'${p.replace(/'/g, "''")}'`;

test('the shared vectors: every windows case, made with icacls and read by fileAcl', {skip: !WIN && 'the Windows legs only'}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acl-vectors-'));
  try {
    VECTORS.windows.forEach((c, i) => {
      const p = path.join(root, `case-${i}`);
      if (c.dir) fs.mkdirSync(p); else fs.writeFileSync(p, 'x');
      const me = LIBS[0][1].fileAcl(p).user;
      // (private first: this user and SYSTEM, full, nothing inherited)
      icacls(p, ['/inheritance:r', '/grant:r', c.dir ? `*${me}:(OI)(CI)F` : `*${me}:F`, c.dir ? '*S-1-5-18:(OI)(CI)F' : '*S-1-5-18:F']);
      if (c.nullDacl) {
        const T = c.dir ? '[System.IO.Directory]' : '[System.IO.File]';
        powershell(`$a = ${T}::GetAccessControl(${q(p)}); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL'); ${T}::SetAccessControl(${q(p)}, $a)`);
      }
      for (const g of c.grant || []) icacls(p, ['/grant', g]);
      for (const [whose, lib] of LIBS) {
        const acl = lib.fileAcl(p);
        assert.strictEqual(lib.privateProblem('X', acl, {directory: c.dir}), c.expect == null ? null : `X ${c.expect}`, `${whose}: ${c.name}: ${JSON.stringify(acl)}`);
      }
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
