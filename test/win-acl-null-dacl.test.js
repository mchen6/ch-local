'use strict';
require('./tmp-dirs');
// A NULL DACL (no DACL at all: everyone has full access) on a home or a secret: what FAT32 and exFAT report, and what
// SetSecurityInfo can set on NTFS. A pin of what the check reads for one: .NET Framework (Windows PowerShell 5.1, which
// ACL_FN runs) gives its Access SDDL as empty, with no D: section, and GetAccessRules a single synthesized rule,
// Everyone (S-1-1-0), allow, all rights. The reader takes an Access SDDL without a D: section as not understood
// (otherAces), as the shim reads a NULL DACL, so privateProblem refuses it as a rule other than a plain allow or deny,
// never through the synthesized rule. It also says noDacl, which gives a home with one its own words and the move-aside
// advice; foreignChange still sees the synthesized rule, the fallback were noDacl missing. The
// Windows legs only: a folder and a file of this test's own, each given a NULL DACL by .NET's
// SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access') (the SACL left alone) and SetAccessControl.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const WIN = process.platform === 'win32';
const SYS32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
// (the path in an environment variable, as ACL_FN takes it, never inside a quoted string: PowerShell takes U+2018-U+201B
// as quotes too)
const powershell = (line, p) => execFileSync(path.win32.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')],
  {encoding: 'utf8', env: Object.assign({}, process.env, {CH_ACL_PATH: p})});
// a NULL DACL on p (a directory or a file), and the SDDL it then reads as
const nullDacl = (p, dir) => {
  const T = dir ? '[System.IO.Directory]' : '[System.IO.File]';
  return powershell(`$a = ${T}::GetAccessControl($env:CH_ACL_PATH); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access'); ${T}::SetAccessControl($env:CH_ACL_PATH, $a); ` +
    `${T}::GetAccessControl($env:CH_ACL_PATH).GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)`, p).trim();
};

test('a NULL DACL on a folder or a file is never private', {skip: !WIN && 'the Windows legs only'}, () => {
  const winAcl = require('../lib/win-acl');
  const plugin = require('../clients/claude-code/bin/win-acl');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-nulldacl-'));
  try {
    const dir = path.join(root, 'home');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'secret.json');
    fs.writeFileSync(file, '{}');
    const sddl = {dir: nullDacl(dir, true), file: nullDacl(file, false)};
    for (const [what, p, directory] of [['the folder', dir, true], ['the file', file, false]]) {
      for (const [whose, lib] of [['ch-local', winAcl], ['the plugin', plugin]]) {
        const acl = lib.fileAcl(p);
        // (what the check sees, said in the log either way)
        console.log(`${whose} ${what}: SDDL ${directory ? sddl.dir : sddl.file}; ACL ${JSON.stringify(acl)}`);
        assert.strictEqual(acl.noDacl, true, `${whose}: ${what}: said to have no DACL: ${JSON.stringify(acl)}`);
        assert.strictEqual(acl.otherAces, true, `${whose}: ${what}: a NULL DACL is read as a rule other than allow or deny: ${JSON.stringify(acl)}`);
        assert.strictEqual(lib.privateProblem(what, acl, {directory}), `${what} has an access rule other than a plain allow or deny, or its rules could not all be read`, `${whose}: ${JSON.stringify(acl)}`);
        // (the fallback for the move-aside advice, were noDacl missing: foreignChange sees the synthesized rule)
        assert.strictEqual(lib.foreignChange(acl), true, `${whose}: ${what}: ${JSON.stringify(acl)}`);
      }
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
