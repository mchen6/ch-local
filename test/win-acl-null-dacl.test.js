'use strict';
require('./tmp-dirs');
// A NULL DACL (no DACL at all: everyone has full access) on a home or a secret: what FAT32 and exFAT report, and what
// SetSecurityInfo can set on NTFS. A pin of what the check reads for one: .NET Framework's GetAccessRules (Windows
// PowerShell 5.1, which ACL_FN runs) gives a single synthesized rule, Everyone (S-1-1-0), allow, all rights, so
// privateProblem refuses it as accessible by S-1-1-0. A change in that (PowerShell 7's .NET, a reworked query) that left
// a NULL DACL with no rule would read as private: this fails then. The Windows legs only: a folder and a file of this
// test's own, each given a NULL DACL by .NET's SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL') and SetAccessControl.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const WIN = process.platform === 'win32';
const SYS32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = (line) => execFileSync(path.win32.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')], {encoding: 'utf8'});
const q = (p) => `'${p.replace(/'/g, "''")}'`;
// a NULL DACL on p (a directory or a file), and the SDDL it then reads as
const nullDacl = (p, dir) => {
  const T = dir ? '[System.IO.Directory]' : '[System.IO.File]';
  return powershell(`$a = ${T}::GetAccessControl(${q(p)}); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL'); ${T}::SetAccessControl(${q(p)}, $a); ` +
    `${T}::GetAccessControl(${q(p)}).GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)`).trim();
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
        assert.ok(lib.privateProblem(what, acl, {directory}) != null, `${whose}: ${what} with a NULL DACL read as private: ${JSON.stringify(acl)}`);
      }
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
