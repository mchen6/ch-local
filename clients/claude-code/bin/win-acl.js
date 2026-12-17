'use strict';
// Copied from countinghouse lib/win-acl.js at master c274f2f3 (2026-11-15),
// with countinghouse #275's fileAcls and privateProblem's directory option.
// ch-local's own since: powershellPath, which is exported here;
// makePrivateDirs, prefetch, FILE_ACLS_EACH_SCRIPT and runCount (cold-start
// part 3); and the rule as the shim's trust.rs reads it, pinned by the
// shared vectors (test/fixtures/win-acl-vectors.json): the reader says
// whether a rule inherits and reads a NULL DACL as a rule other than allow
// or deny, and privateProblem skips an inherit-only rule that inherits
// nothing. countinghouse's copy has none of the rule's changes yet. This
// file and the plugin's copy (clients/claude-code/bin/win-acl.js) stay the
// same.
// (Apache-2.0, the same author.) For the private-file checks the native shim
// makes (lib/private-file.js): the
// owner and DACL of a file by well-known SID, read with the PowerShell in the
// Windows directory, and privateProblem's rule.
// Windows access control by well-known SID, read and set with the PowerShell
// in the Windows directory (no localized names, no icacls text). Shared by
// the operator's ceiling (lib/settings-ceiling.js) and the identity secret
// (lib/identity.js), where POSIX has mode bits and Windows has none (every
// file reports 0666 there).
//
// PowerShell is started by its absolute path under the Windows directory,
// never by name (Windows looks in the current directory first, where an
// agent could have put a powershell.exe), with its working directory there
// and a minimal environment: no PSModulePath, no profile; the security
// module is imported from beside that powershell.exe. Every caller fails
// closed on a throw.
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');

const DRIVE_PATH = /^[A-Za-z]:\\[^"<>|?*\r\n]*$/;
const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';

// The process's SystemRoot (the user's own environment: spec #169 section 3),
// which a caller may check against the Windows known folder.
function windowsDir() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  if (!DRIVE_PATH.test(root)) throw new Error(`SystemRoot is not a drive path (${String(root).slice(0, 80)})`);
  return root.replace(/\\+$/, '');
}

// input: what the script reads from stdin ([Console]::In), never a variable
// or an argument (a secret is never in another process's environment or
// command line). Throws; e.code ETIMEDOUT when it took over its bound.
// PowerShell in the Windows directory, by its absolute path
const powershellPath = () => path.win32.join(windowsDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// The bound on a run. A process's first PowerShell run is slower than the
// next (PowerShell itself starting cold), so a run that starts before any
// run of this process has ended is bounded by FIRST_BOUND_MS, chosen to give
// a cold first run twice the usual 10 s, and below the daemon's cold-start
// budget; every run after that by BOUND_MS. The first run is synchronous in
// the daemon's boot, so FIRST_BOUND_MS must stay well under lib/daemon.js
// COLD_READY_MS: past it, the shim gives up before the daemon's own refusal
// is said (test/win-acl-first-bound.test.js pins it). The check is never
// skipped and never run again past its bound: a run that outlasts it is
// refused, as any other failed read is. The synchronous and asynchronous
// runs share the process's bounds.
// A read of access lists has two tries within BOUND_MS, the second only after
// the first timed out: one PowerShell that hangs is then not the end of it. A
// first run keeps its bound in one piece (it may only be slow), and a run that
// writes is never made twice (test/win-acl-two-tries.test.js).
// (a read that always takes 6 to 10 s is refused now: a start makes several, so one that slow was past its 20 s before too)
const BOUND_MS = 10000;
const FIRST_BOUND_MS = 20000;
const READ_TRIES_MS = [4000, 6000];
function makeBounds() {
  let ended = false;
  return {next: () => (ended ? BOUND_MS : FIRST_BOUND_MS), first: () => !ended, ended: () => { ended = true; }};
}
const processBounds = makeBounds();

// How many synchronous PowerShell runs this process has made (cold-start
// part 3's pin: the daemon's first start counts them, on Windows).
let runs = 0;
const runCount = () => runs;
// read: the script only reads, so a try that timed out may be made again, as above; once: only the first of the two (a
// caller whose time is nearly up). A timeout's error says how many tries it had (e.tries). (exec and bounds: a test's own)
function runPowershell(script, extraEnv = {}, input = '', {exec = execFileSync, bounds = processBounds, read = false, once = false} = {}) {
  const root = windowsDir();
  const system32 = path.win32.join(root, 'System32');
  const tries = read && !bounds.first() ? READ_TRIES_MS.slice(0, once ? 1 : 2) : [bounds.next()];
  for (let i = 0; ; i++) {
    runs++;
    try {
      return exec(powershellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {cwd: system32, env: Object.assign({SystemRoot: root, windir: root}, extraEnv), input: input, timeout: tries[i], encoding: 'utf8', windowsHide: true});
    } catch (e) {
      if (e == null || e.code !== 'ETIMEDOUT') throw e;
      if (i + 1 === tries.length) throw Object.assign(e, {tries: tries.length});
    } finally {
      bounds.ended();
    }
  }
}

// runPowershell without blocking: for a script whose answer comes from this
// same process (the daemon's pipe probe, when a test serves the pipe in
// process), which a synchronous child would wait on for ever. The same
// arguments, environment and bounds. -> Promise of stdout; rejects on a
// non-zero exit, the bound or a failed start. (spawn, the timer and bounds:
// a test's own)
function runPowershellAsync(script, extraEnv = {}, input = '', {spawn = require('child_process').spawn, setTimer = setTimeout, clearTimer = clearTimeout, bounds = processBounds} = {}) {
  const root = windowsDir();
  const system32 = path.win32.join(root, 'System32');
  return new Promise((resolve, reject) => {
    let out = '';
    let settled = false;
    const timeout = bounds.next();
    // (declared before done: a spawn that throws ends here before the timer is set)
    let timer = null;
    const done = (err) => { if (settled) return; settled = true; clearTimer(timer); bounds.ended(); if (err != null) reject(err); else resolve(out); };
    let child;
    try {
      child = spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {cwd: system32, env: Object.assign({SystemRoot: root, windir: root}, extraEnv), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']});
    } catch (e) {
      return done(e);
    }
    timer = setTimer(() => { try { child.kill(); } catch (e) { /* gone */ } done(new Error(`powershell did not answer within ${timeout / 1000} s`)); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', done);
    child.on('close', (code) => done(code === 0 ? null : new Error(`powershell exited ${code}`)));
    child.stdin.on('error', () => { /* it ended first: its exit says why */ });
    child.stdin.end(input);
    return undefined;
  });
}

// Pure .NET, and no cmdlet from a module (Get-Acl, ConvertTo-Json,
// Join-Path, New-Object ...): calling one makes PowerShell look commands up,
// which without the caller's PSModuleAnalysisCachePath rebuilds its module
// analysis cache, some 20 s a call on the CI runner, and would load code
// from whatever module path it has. test/stdio/17 and test/auth/51 check
// none is named. The JSON is built by hand: a SID, a rights number and
// Allow or Deny hold no quote.
const PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  '$sid = [System.Security.Principal.SecurityIdentifier]',
  '$inheritOnly = [System.Security.AccessControl.PropagationFlags]::InheritOnly',
  '$inheritNone = [System.Security.AccessControl.InheritanceFlags]::None'
];
// A $p's ACL as JSON: {"owner", "otherAces", "noDacl", "reader", "rules": [{sid, rights, type, inheritOnly, inherits}]}:
// noDacl, no DACL at all (a NULL DACL, as FAT32 and exFAT report); inherits, OI or CI set (the rule flows into
// what is made in a folder), as the shim reads an ACE (trust.rs) (inherited rules included: they are evaluated
// like any other); reader, "directory" or "file": which reader ran, picked by Directory.Exists apart from what
// the caller takes the path for (privateProblem refuses the other one: readerMismatch).
const ACL_FN = [
  'function A($p) {',
  "  if ([System.IO.Directory]::Exists($p)) { $k = 'directory'; $a = [System.IO.Directory]::GetAccessControl($p) } else { $k = 'file'; $a = [System.IO.File]::GetAccessControl($p) }",
  '  $r = @()',
  '  foreach ($x in $a.GetAccessRules($true, $true, $sid)) {',
  '    $io = (($x.PropagationFlags -band $inheritOnly) -ne 0)',
  '    $inh = ($x.InheritanceFlags -ne $inheritNone)',
  "    $r += ('{\"sid\":\"' + $x.IdentityReference.Value + '\",\"rights\":' + [int64]$x.FileSystemRights + ',\"type\":\"' + [string]$x.AccessControlType + '\",\"inheritOnly\":' + ([string]$io).ToLower() + ',\"inherits\":' + ([string]$inh).ToLower() + '}')",
  '  }',
  '  $o = $a.GetOwner($sid)',
  "  $ov = ''",
  '  if ($o -ne $null) { $ov = $o.Value }',
  // Only plain allow (A) and deny (D) ACEs are understood: any other type
  // (OA, XA, ZA, XU, the object and callback types) is not, or not wholly,
  // among GetAccessRules' rules. Seen in the SDDL, given as a flag (the SDDL
  // itself, which may quote, is not).
  "  $sddl = $a.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)",
  '  $other = $false',
  "  foreach ($t in [regex]::Matches($sddl, '\\(([A-Z]+);')) { if ($t.Groups[1].Value -ne 'A' -and $t.Groups[1].Value -ne 'D') { $other = $true } }",
  // (a NULL DACL -- no DACL at all, everyone every right -- is no plain
  // allow or deny either: said so, as the shim says it, never left to the
  // rule .NET synthesizes for one. Windows PowerShell's .NET gives a NULL
  // DACL's Access SDDL as empty, with no D: section, seen on the Windows
  // runner: an Access SDDL without one is not understood; NO_ACCESS_CONTROL
  // for a .NET that writes it out)
  // (said apart as noDacl too, for a refusal's words: a home with none is
  // said plainly to have no access list)
  // (anchored: the DACL itself, never text inside a conditional ACE's expression)
  "  $nodacl = ($sddl -notmatch '^D:' -or $sddl -match '^D:[A-Z]*NO_ACCESS_CONTROL')",
  '  if ($nodacl) { $other = $true }',
  "  '{\"owner\":\"' + $ov + '\",\"otherAces\":' + ([string]$other).ToLower() + ',\"noDacl\":' + ([string]$nodacl).ToLower() + ',\"reader\":\"' + $k + '\",\"rules\":[' + ($r -join ',') + ']}'",
  '}'
];

// file -> {user: the current user's SID, owner, rules}; throws on any failure.
const FILE_ACL_SCRIPT = PRELUDE.concat(ACL_FN, [
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  "(A $env:CH_ACL_FILE).Replace('{\"owner\"', '{\"user\":\"' + $u + '\",\"owner\"')"
]).join('\n');
// (opts: runPowershell's once, or a test's own exec and bounds)
function fileAcl(file, opts = {}) {
  // absolute: PowerShell's working directory is System32
  return JSON.parse(runPowershell(FILE_ACL_SCRIPT, {CH_ACL_FILE: path.resolve(file)}, '', {...opts, read: true}));
}

// Several paths' ACLs in one PowerShell run (each run costs 1 to 10 s on a
// CI runner): files -> [{user, owner, otherAces, rules}], in order. The paths
// go in one variable, a newline between each (DRIVE_PATH has none, nor does
// path.resolve give one). Throws on any failure. (As countinghouse's, C2.)
const FILE_ACLS_SCRIPT = PRELUDE.concat(ACL_FN, [
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$out = @()',
  "foreach ($f in ($env:CH_ACL_FILES -split \"`n\")) { $out += (A $f).Replace('{\"owner\"', '{\"user\":\"' + $u + '\",\"owner\"') }",
  "'[' + ($out -join ',') + ']'"
]).join('\n');
const pathList = (files) => {
  const list = files.map((f) => path.resolve(f));
  if (list.length === 0 || list.some((f) => /[\r\n]/.test(f))) throw new Error('one or more paths, none with a line break');
  return list;
};
function fileAcls(files, opts = {}) {
  const list = pathList(files);
  const acls = JSON.parse(runPowershell(FILE_ACLS_SCRIPT, {CH_ACL_FILES: list.join('\n')}, '', {...opts, read: true}));
  if (!Array.isArray(acls) || acls.length !== list.length) throw new Error('fileAcls: not one ACL per path');
  return acls;
}

// Several paths' ACLs in one run, each read in a try of its own: a path whose
// read fails answers {"failed": true} in its place, never hiding another's.
const FILE_ACLS_EACH_SCRIPT = PRELUDE.concat(ACL_FN, [
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$out = @()',
  "foreach ($f in ($env:CH_ACL_FILES -split \"`n\")) { try { $out += (A $f).Replace('{\"owner\"', '{\"user\":\"' + $u + '\",\"owner\"') } catch { $out += '{\"failed\":true}' } }",
  "'[' + ($out -join ',') + ']'"
]).join('\n');

// The ACLs of `paths` read in one PowerShell run, answered one path at a time
// as fileAcl answers (cold-start part 3: a private read asks its folder's and
// its file's, a run each). -> fileAcl(p).
// - Each path is lstat'd first, and only a plain file or directory is sent:
//   no ACL is read through a link found at that lstat (the same gap between
//   an lstat and the read as today's checks, whose own lstat still runs
//   first and refuses a link). A link, or a path that isn't there, is
//   answered by the single read, with today's answer, and so is a path under
//   a listed folder that was left out, a path listed before a folder that
//   holds it, and a path that differs only by case from one listed earlier.
// - A path whose read failed in the run (or a run that failed, or answered
//   in another shape) is answered by the single read, so its error is
//   exactly today's, and every other path keeps its own. A run that timed
//   out is not followed by more: every sent path answers that timeout, so a
//   refusal comes no later than today's first single read, with its code.
// A reader serves the one read it was made for and is dropped with it, so a
// later read reads fresh.
// run, lstat, exec, bounds: a test's; single: the caller's own reader (else fileAcl's export).
function prefetch(paths, {run = runPowershell, lstat = (p) => fs.lstatSync(p), single = (p) => module.exports.fileAcl(p), ...opts} = {}) {
  const known = new Map();
  const plain = [];
  const left = [];
  const under = (r, d) => r.toLowerCase().startsWith(`${d.toLowerCase().replace(/[\\/]+$/, '')}${path.sep}`);
  const all = paths.map((p) => path.resolve(p));
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (plain.includes(r) || left.includes(r)) continue;
    // (a path under a listed folder that was left out, a link or missing, is
    // left out too: its lstat would go through that link; and so is one
    // whose folder is listed after it, or one an earlier listed path spells
    // with other case: a folder is judged before what it holds)
    if (left.some((d) => under(r, d))) { left.push(r); continue; }
    if (all.some((d, j) => (j > i && under(r, d)) || (j < i && d !== r && d.toLowerCase() === r.toLowerCase()))) { left.push(r); continue; }
    let st = null;
    try { st = lstat(r); } catch (e) { st = null; }
    if (st == null || st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) { left.push(r); continue; }
    plain.push(r);
  }
  let timedOut = null;
  if (plain.length > 0) {
    let out = null;
    try { out = JSON.parse(run(FILE_ACLS_EACH_SCRIPT, {CH_ACL_FILES: pathList(plain).join('\n')}, '', {...opts, read: true})); } catch (e) { out = null; if (e != null && e.code === 'ETIMEDOUT') timedOut = e; }
    if (Array.isArray(out) && out.length === plain.length) {
      plain.forEach((p, i) => { if (out[i] != null && typeof out[i] === 'object' && out[i].failed !== true) known.set(p, out[i]); });
    }
  }
  return (p) => {
    const r = path.resolve(p);
    if (known.has(r)) return known.get(r);
    if (timedOut != null && plain.includes(r)) throw timedOut;
    return single(p);
  };
}

// ch-local's own directories on Windows (the daemon's run directory, C4c):
// each of `dirs`, in order, created if missing and given a protected DACL
// (nothing inherited): full control for the current user and SYSTEM, to the
// directory and everything made in it; then the ACLs of `read`, as
// fileAcls, in the same run. Only the DACL is written, so no privilege to
// set an owner is needed. Throws on any failure.
const PRIVATE_DIRS_SCRIPT = PRELUDE.concat(ACL_FN, [
  '$full = [System.Security.AccessControl.FileSystemRights]::FullControl',
  '$allow = [System.Security.AccessControl.AccessControlType]::Allow',
  "$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'",
  '$none = [System.Security.AccessControl.PropagationFlags]::None',
  '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  `$system = [System.Security.Principal.SecurityIdentifier]::new('${SYSTEM}')`,
  "foreach ($d in ($env:CH_ACL_DIRS -split \"`n\")) {",
  '  $a = [System.Security.AccessControl.DirectorySecurity]::new()',
  '  $a.SetAccessRuleProtection($true, $false)',
  '  $a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($me, $full, $inherit, $none, $allow))',
  '  $a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($system, $full, $inherit, $none, $allow))',
  // (never a missing parent: CreateDirectory makes them, so a home removed
  // meanwhile would be made again -- the reviewer's high on #140, L7)
  '  if ([System.IO.Directory]::Exists($d)) { [System.IO.Directory]::SetAccessControl($d, $a) } elseif (-not [System.IO.Directory]::Exists([System.IO.Path]::GetDirectoryName($d))) { throw ("the folder above " + $d + " is not there") } else { [void][System.IO.Directory]::CreateDirectory($d, $a) }',
  '}',
  '$u = $me.Value',
  '$out = @()',
  "foreach ($f in ($env:CH_ACL_FILES -split \"`n\")) { $out += (A $f).Replace('{\"owner\"', '{\"user\":\"' + $u + '\",\"owner\"') }",
  "'[' + ($out -join ',') + ']'"
]).join('\n');
// -> the ACLs of `read`, read after `dirs` were made private
// (opts: a test's own exec and bounds)
function makePrivateDirs(dirs, read, opts = {}) {
  const d = pathList(dirs);
  const r = pathList(read);
  const acls = JSON.parse(runPowershell(PRIVATE_DIRS_SCRIPT, {CH_ACL_DIRS: d.join('\n'), CH_ACL_FILES: r.join('\n')}, '', opts));
  if (!Array.isArray(acls) || acls.length !== r.length) throw new Error('makePrivateDirs: not one ACL per path');
  return acls;
}

// Gives file a protected DACL (nothing inherited): full control for the
// current user and SYSTEM, no one else. Only the DACL is written (a fresh
// FileSecurity), so no privilege to set an owner is needed. Throws on any
// failure.
// Creates file (which must not exist) with data from stdin, its DACL set in
// the same call that creates it: protected (nothing inherited), full control
// for the current user and SYSTEM, no one else. There is no instant at which
// it exists with the directory's inherited DACL, and FileShare.None lets no
// other handle open while it is written; CreateNew fails on a name that
// exists (one planted ahead, a link). Throws.
const CREATE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$a = [System.Security.AccessControl.FileSecurity]::new()',
  '$a.SetAccessRuleProtection($true, $false)',
  '$full = [System.Security.AccessControl.FileSystemRights]::FullControl',
  '$allow = [System.Security.AccessControl.AccessControlType]::Allow',
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($u, $full, $allow))',
  `$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('${SYSTEM}'), $full, $allow))`,
  // (the data as base64 of its bytes: console text would be read in the
  // console's code page, and ASCII.GetBytes made every non-ASCII character
  // '?' -- A12)
  '$bytes = [System.Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$fs = [System.IO.FileStream]::new($env:CH_ACL_FILE, [System.IO.FileMode]::CreateNew, [System.Security.AccessControl.FileSystemRights]::Write, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::None, $a)',
  'try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush() } finally { $fs.Dispose() }'
].join('\n');
// data (a string, as UTF-8, or bytes: a Buffer or any view of an
// ArrayBuffer) -> what createPrivate's PowerShell reads on stdin: base64 of
// its bytes. Anything else is refused, never written as its String().
function createInput(data) {
  if (typeof data === 'string') return Buffer.from(data, 'utf8').toString('base64');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
  throw new TypeError('createPrivate: the data is not a string or bytes');
}
function createPrivate(file, data) {
  runPowershell(CREATE_SCRIPT, {CH_ACL_FILE: path.resolve(file)}, createInput(data));
}

// Several files made as createPrivate makes one -- each with the same protected owner-only DACL in the call that
// creates it, CreateNew, FileShare.None -- in ONE PowerShell run (a change of the credential store writes up to four:
// each its own run was seconds a change). If any of them fails, every file this run made is removed before it throws,
// and the error names which one by its place in the list ("file N of the batch"), never its content. The paths go in
// the environment, as the ACL reads' do (stdin is read in the console's code page: a non-ASCII path would arrive
// otherwise -- A12), one a line; stdin carries only each file's bytes as base64, one a line, in the same order. No
// cmdlet is named (PRELUDE). The caller removes the temporary files too: a run killed at its bound removes nothing.
// list: [{file, data}] -> nothing; throws.
const CREATE_MANY_SCRIPT = CREATE_SCRIPT.split('\n').slice(0, 8).concat([
  '$paths = $env:CH_ACL_FILES.Split([char]10)',
  '$data = [Console]::In.ReadToEnd().Split([char]10)',
  '$made = [System.Collections.Generic.List[string]]::new()',
  '$i = 0',
  'try {',
  '  for ($i = 0; $i -lt $paths.Length; $i++) {',
  '    $bytes = [System.Convert]::FromBase64String($data[$i].Trim())',
  '    $fs = [System.IO.FileStream]::new($paths[$i], [System.IO.FileMode]::CreateNew, [System.Security.AccessControl.FileSystemRights]::Write, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::None, $a)',
  '    $made.Add($paths[$i])',
  '    try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush() } finally { $fs.Dispose() }',
  '  }',
  '} catch {',
  '  foreach ($m in $made) { try { [System.IO.File]::Delete($m) } catch { } }',
  "  throw ('file ' + $i + ' of the batch was not made (' + $_.Exception.GetType().Name + ')')",
  '}'
]).join('\n');
function createPrivates(list) {
  if (!Array.isArray(list) || list.length === 0) return;
  const files = list.map(({file}, i) => {
    const f = path.resolve(file);
    // (a line break would split the list; Windows names hold no control character)
    if (/[\u0000-\u001f]/.test(f)) throw new TypeError(`createPrivates: file ${i} of the batch has a control character in its path`);
    return f;
  });
  const data = list.map(({data}) => createInput(data));
  runPowershell(CREATE_MANY_SCRIPT, {CH_ACL_FILES: files.join('\n')}, `${data.join('\n')}\n`);
}

// Rights a rule may grant someone other than the file's people without
// letting them read or change it: Synchronize, ReadPermissions,
// ReadAttributes.
const HARMLESS = (0x100000 | 0x20000 | 0x80) >>> 0;
// CREATOR OWNER only (never CREATOR GROUP, S-1-3-1)
const CREATORS = new Set(['S-1-3-0']);

// A secret's ACL (fileAcl) -> a problem, or null. Owned by the current user,
// Administrators or SYSTEM; no allow rule grants anyone else more than
// HARMLESS; anything unrecognised fails closed. directory: the ACL is a
// directory's, whose inherit-only allow rules are not skipped: they flow into
// the files made there, so one granting anyone else more than HARMLESS fails.
// CREATOR OWNER's inherit-only rule is admitted: it grants nothing by
// itself, only to whoever makes a child there, which no one else can under a
// private DACL, and Windows profiles carry it. CREATOR GROUP's is not: it
// becomes a grant to the creator's primary group (None, every local user;
// or Domain Users).
// A reader other than the one the caller judges by (the path changed kind between the caller's look and the read: what a
// swap looks like) is refused before any rule is read, never fixed in place: readerMismatch. A reader not said, or said
// otherwise than "directory" or "file", is an ACL that could not be read (fail closed).
// A rule's rights as the reader gives them: a 32-bit mask, as a whole number, negative included (-1, every right, is how
// .NET gives a NULL DACL's stand-in rule); anything else (a fraction, past 32 bits, null, a string) is a rule not read,
// never read as no rights by >>> 0
const rightsRead = (v) => Number.isInteger(v) && v >= -(2 ** 31) && v <= 2 ** 32 - 1;
// A rule that can't be read: none, its SID not one, its type not a string, or its rights not read
const ruleUnread = (r) => r == null || typeof(r.sid) !== 'string' || !SID_TEXT.test(r.sid) || typeof(r.type) !== 'string' || !rightsRead(r.rights);

// Whether privateProblem can judge a reading at all: its owner and user named (the user a SID), its reader said, its
// rules given -- otherwise its access list could not be read, and nothing else is said of it
function readingJudged(acl) {
  return acl != null && typeof(acl) === 'object' && typeof(acl.owner) === 'string' && typeof(acl.user) === 'string' && SID_TEXT.test(acl.user)
    && (acl.reader === 'directory' || acl.reader === 'file') && acl.rules != null;
}
// what's, or "its" for a caller that names the path "it" (the home's checks: never "it's", it is)
const possessive = (what) => (what === 'it' ? 'its' : `${what}'s`);
function privateProblem(what, acl, {directory = false} = {}) {
  if (acl == null || typeof(acl) !== 'object' || typeof(acl.owner) !== 'string' || typeof(acl.user) !== 'string' || !SID_TEXT.test(acl.user)) return `${possessive(what)} access list could not be read`;
  if (acl.reader !== 'directory' && acl.reader !== 'file') return `${possessive(what)} access list could not be read`;
  if (readerMismatch(acl, directory)) return directory ? `${what} was read as a file, not as the folder it should be` : `${what} was read as a folder, not as the file it should be`;
  if (acl.otherAces !== false) return `${what} has an access rule other than a plain allow or deny, or its rules could not all be read`;
  // (no DACL at all refused by itself, never left to otherAces: the reader sets both together today, but a reading with
  // noDacl and clean rules is still no access list)
  if (acl.noDacl === true) return `${what} has no access list (as on a FAT32 or exFAT drive)`;
  const own = new Set([acl.user, SYSTEM, ADMINISTRATORS]);
  if (!own.has(acl.owner)) return `${what} is owned by ${acl.owner}, not this user, Administrators or SYSTEM`;
  // (fail closed on a malformed reading, as the shim's typed reader can't give one: rules not given is an ACL not read, a
  // rule must be read (its SID one, its rights a 32-bit whole number: null, '' or 0.5 would read as 0), and a rule of a
  // type other than Allow or Deny is refused whether or not it is inherit-only; the user must be a SID)
  if (acl.rules == null) return `${possessive(what)} access list could not be read`;
  const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules];
  for (const r of rules) {
    if (ruleUnread(r)) return `${what} has an access rule that could not be read`;
    if (r.type === 'Deny') continue;
    if (r.type !== 'Allow') return `${what} has an access rule of type ${r.type}`;
    if (r.inheritOnly === true) {
      // (inheriting into nothing -- IO without OI or CI -- is inert, as the
      // shim reads it; only a reader's plain false says so: inherits missing
      // or anything else is taken as inheriting, fail closed)
      if (r.inherits === false) continue;
      if (!directory || CREATORS.has(r.sid)) continue;
      if (!own.has(r.sid) && ((Number(r.rights) >>> 0) & ~HARMLESS) !== 0) return `${what} has an inherit-only rule for ${r.sid}, which the files made in it would take`;
      continue;
    }
    if (!own.has(r.sid) && ((Number(r.rights) >>> 0) & ~HARMLESS) !== 0) return `${what} is accessible by ${r.sid}`;
  }
  return null;
}

// Whether acl was read by the other reader than the one `directory` names: the directory reader for a file, or the file
// reader for a folder. The one test of it: privateProblem refuses it, fixHint gives no lines for it, and a caller with advice
// to give says to move it aside, as for a folder another account could change. (A reader not said is no mismatch here:
// privateProblem refuses it as unreadable.)
function readerMismatch(acl, directory = false) {
  if (acl == null || typeof(acl) !== 'object' || (acl.reader !== 'directory' && acl.reader !== 'file')) return false;
  return (acl.reader === 'directory') !== Boolean(directory);
}

// The rights that only read a file or folder (or what is in it): read data, read extended attributes, execute, read
// attributes, read permissions, synchronize; generic read and generic execute. Every other right is taken as one that
// changes it -- an allow-list, failing closed, as countinghouse's othersMayWrite reads it.
const READ_ONLY_RIGHTS = (0x1 | 0x8 | 0x20 | 0x80 | 0x20000 | 0x100000 | 0x80000000 | 0x20000000) >>> 0;
const changes = (rights) => ((Number(rights) >>> 0) & ~READ_ONLY_RIGHTS) !== 0;
// The other accounts privateProblem would name (allow rules, not inherit-only, granting someone not the user, SYSTEM or
// Administrators more than HARMLESS), in its order: [{sid, name (names[sid], as principalNames resolves it; '' if not), change}]
function openPrincipals(acl, names = {}) {
  if (acl == null || typeof(acl) !== 'object' || typeof(acl.user) !== 'string') return [];
  const own = new Set([acl.user, SYSTEM, ADMINISTRATORS]);
  const rules = Array.isArray(acl.rules) ? acl.rules : (acl.rules != null ? [acl.rules] : []);
  const out = [];
  for (const r of rules) {
    if (r == null || typeof(r.sid) !== 'string' || r.type !== 'Allow' || r.inheritOnly === true || own.has(r.sid)) continue;
    const rights = (Number(r.rights) >>> 0);
    if ((rights & ~HARMLESS) === 0) continue;
    const prev = out.find((p) => p.sid === r.sid);
    if (prev != null) { prev.change = prev.change || changes(rights); continue; }
    out.push({sid: r.sid, name: (names != null && typeof(names[r.sid]) === 'string') ? names[r.sid] : '', change: changes(rights)});
  }
  return out;
}

// SIDs -> {names: {sid: its name as Windows resolves it ('' when it can't: a capability or workspace SID)}, machine: this machine's
// name as Windows gives it ([Environment]::MachineName, never the environment's COMPUTERNAME, which a session the shim or Codex
// starts lacks), localAppData: the user's local application data folder, the known folder (never the environment's)}, in one
// PowerShell run. For a refusal's words only, so it runs only when one names other accounts, never on the way
// to a private one (a lookup can reach a domain controller). Every rule is judged by its SID; a SID that is not plainly one is not
// asked. Each string is written as JSON in ASCII alone (\u escapes), so no console code page changes a localized name. Throws on
// any failure: the caller then says the SIDs.
const NAMES_SCRIPT = PRELUDE.concat([
  // (the known folder on its own: a failure there leaves it '', never the names with it)
  "function L() { try { return E ([Environment]::GetFolderPath('LocalApplicationData')) } catch { return '\"\"' } }",
  "function E($t) { $e = ''; foreach ($c in $t.ToCharArray()) { $i = [int]$c; if ($i -lt 32 -or $i -gt 126 -or $i -eq 34 -or $i -eq 92) { $e += '\\u' + $i.ToString('x4') } else { $e += $c } }; return '\"' + $e + '\"' }",
  '$out = @()',
  "foreach ($s in ($env:CH_SIDS -split \"`n\")) {",
  "  try { $n = $sid::new($s).Translate([System.Security.Principal.NTAccount]).Value } catch { $n = '' }",
  '  $out += (E $n)',
  '}',
  "'{\"machine\":' + (E ([Environment]::MachineName)) + ',\"localAppData\":' + (L) + ',\"names\":[' + ($out -join ',') + ']}'"
]).join('\n');
function principalNames(sids) {
  const asked = sids.filter((s) => typeof(s) === 'string' && SID_TEXT.test(s));
  if (asked.length === 0) return {names: {}, machine: null, localAppData: null};
  const got = JSON.parse(runPowershell(NAMES_SCRIPT, {CH_SIDS: asked.join('\n')}));
  if (got == null || !Array.isArray(got.names) || got.names.length !== asked.length) throw new Error('principalNames: not one name per SID');
  const names = {};
  asked.forEach((s, i) => { names[s] = typeof(got.names[i]) === 'string' ? got.names[i] : ''; });
  const given = (v) => (typeof(v) === 'string' && v !== '') ? v : null;
  return {names, machine: given(got.machine), localAppData: given(got.localAppData)};
}

// Whether anyone but this user, SYSTEM and Administrators holds a right that changes it, or what is made in it: an allow rule,
// inherit-only ones included (what was made in it took that right), CREATOR OWNER's aside (it grants only to whoever makes a child).
// A folder someone else could change may already have been changed, so it is moved aside, not repaired (the reviewer's ruling on
// the Windows home, as for POSIX's group or world write).
function foreignChange(acl) {
  // (a reading that names no user can't say whose a rule is: taken as a change, failing closed)
  if (acl == null || typeof(acl) !== 'object' || typeof(acl.user) !== 'string') return true;
  // (a rule the listing leaves out -- a conditional one, which GetAccessRules doesn't list: otherAces -- is a rule not read,
  // and so taken as one that changes it, as below; a reading that doesn't say plainly that there is none, too)
  if (acl.otherAces !== false) return true;
  const own = new Set([acl.user, SYSTEM, ADMINISTRATORS]);
  const rules = Array.isArray(acl.rules) ? acl.rules : (acl.rules != null ? [acl.rules] : []);
  // (a rule that can't be read, or of a type other than Allow or Deny, is taken as one that changes it: fail closed, as
  // privateProblem reads it, so the advice is to move it aside, never repair lines)
  // (an inherit-only rule that inherits nothing grants nothing, as privateProblem skips it)
  return rules.some((r) => ruleUnread(r) || (r.type !== 'Allow' && r.type !== 'Deny')
    || (r.type === 'Allow' && !(r.inheritOnly === true && r.inherits === false) && !own.has(r.sid) && !CREATORS.has(r.sid) && changes(r.rights)));
}

// The lines that make file private as privateProblem wants it, for Windows PowerShell (each one, on a line of its own): nothing
// inherited, this user and SYSTEM, each other SID a rule names removed, and the user made the owner. By SID (no names: they are
// localized, and a user name is never printed). A SID is removed with .NET's PurgeAccessRules, one SID to a line: icacls /remove
// leaves a SID that names no account (a Codex sandbox capability), and one call with several /remove switches processes nothing,
// both saying no error (seen on the owner's machine); Get-Acl/Set-Acl need SeSecurityPrivilege (Set-Acl writes the SACL), which a standard user
// lacks. The Windows legs run the printed lines as printed (test/home-windows-acl.test.js). Single quotes: nothing in a path is
// expanded. A SID that is not plainly one: no lines.
// directory: the grants inherit to what is made in it ((OI)(CI)), or
// /inheritance:r would leave its own files reachable by no one (the
// reviewer's Fable high on #126, F13)
const SID_TEXT = /^S-1-[0-9]+(-[0-9]+)+$/;
// (PowerShell takes U+2018-U+201B as single quotes too: each doubled, as an ASCII one is)
const psQuote = (s) => `'${String(s).replace(/['\u2018-\u201b]/g, '$&$&')}'`;
function fixHint(file, acl, {directory = false} = {}) {
  // (none for an ACL the other reader read: the path changed kind, and lines would secure what may not be ours; and none
  // for one whose reader isn't said, which privateProblem refuses as unreadable)
  if (readerMismatch(acl, directory)) return null;
  if (acl == null || (acl.reader !== 'directory' && acl.reader !== 'file')) return null;
  // (none for a reading with no DACL at all: lines can't put one on a volume that has none, FAT32 or exFAT)
  if (acl.noDacl === true) return null;
  const user = acl != null && typeof(acl.user) === 'string' ? acl.user : null;
  if (user == null || !SID_TEXT.test(user)) return null;
  // (none for an ACL whose rules weren't given: privateProblem refuses it as unreadable, and lines made from no rules
  // would purge no one)
  if (acl.rules == null) return null;
  const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules];
  const others = [...new Set(rules.map((r) => r && r.sid).filter((s) => typeof(s) === 'string' && s !== user && s !== SYSTEM))];
  if (others.some((s) => !SID_TEXT.test(s))) return null;
  const f = directory ? '(OI)(CI)F' : 'F';
  const p = psQuote(file);
  // (each grant in single quotes: in PowerShell an unquoted (OI) is a command to run)
  return [`icacls ${p} /inheritance:r /grant:r '*${user}:${f}' '*${SYSTEM}:${f}'`,
    ...others.map((s) => `  $i = Get-Item -LiteralPath ${p} -Force; $a = $i.GetAccessControl('Access'); $a.PurgeAccessRules([System.Security.Principal.SecurityIdentifier]'${s}'); $i.SetAccessControl($a)`),
    `  icacls ${p} /setowner *${user}`].join('\n');
}

module.exports = {windowsDir, powershellPath, runPowershell, runPowershellAsync, runCount, makeBounds, BOUND_MS, FIRST_BOUND_MS, READ_TRIES_MS, fileAcl, fileAcls, prefetch, FILE_ACLS_EACH_SCRIPT, makePrivateDirs, createPrivate, createPrivates, CREATE_MANY_SCRIPT, createInput, privateProblem, readingJudged, readerMismatch, openPrincipals, principalNames, foreignChange, fixHint, PRELUDE, ACL_FN, FILE_ACL_SCRIPT, FILE_ACLS_SCRIPT, PRIVATE_DIRS_SCRIPT, NAMES_SCRIPT, CREATE_SCRIPT, SYSTEM, ADMINISTRATORS, DRIVE_PATH};
