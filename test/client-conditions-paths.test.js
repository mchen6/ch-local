'use strict';
require('./tmp-dirs');
// client-conditions runs its helpers by absolute path, never by a name looked up on PATH (R-1-1 trust must-fix (a)): a
// program of the same name earlier on PATH -- or, on Windows, in the current directory -- is never run in their place.
// PowerShell is already by its absolute path (win32 branch); here, ps (macOS and other POSIX) and WSL's reg.exe.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');

const POSIX = process.platform !== 'win32' || 'a shell script stands in for the program';
// a directory with an executable `name` (a shell script) put first on PATH for fn
async function withFake(name, body, fn) {
  const dir = tmp('ch-fakebin-');
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, {mode: 0o755});
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved}`;
  try { return await fn(); } finally { process.env.PATH = saved; }
}

test('ps is run by its absolute path: one earlier on PATH is never run', {skip: POSIX === true ? false : POSIX}, async () => {
  const {readClientContext} = require('../lib/client-conditions');
  const got = await withFake('ps', 'echo "1 FAKE-PS-RAN"', () => readClientContext(process.pid, 1, 'darwin'));
  assert.ok(!JSON.stringify(got.lines).includes('FAKE-PS-RAN'), JSON.stringify(got.lines));
  assert.ok(Array.isArray(got.lines) && got.lines.length > 0, 'the real ps read this process');
});

test('WSL\'s reg.exe is run by its absolute path: one on PATH saying "no policy" is never believed', {skip: POSIX === true ? false : POSIX}, async () => {
  const {readClientContext, WSL_REG_EXE} = require('../lib/client-conditions');
  assert.ok(path.posix.isAbsolute(WSL_REG_EXE), WSL_REG_EXE);
  if (fs.existsSync(WSL_REG_EXE)) return;   // (on a real WSL the registry itself answers: nothing to pin here)
  const said = 'echo "ERROR: The system was unable to find the specified registry key or value." >&2; exit 1';
  const got = await withFake('reg.exe', said, () => readClientContext(process.pid, 1, 'linux', {WSL_DISTRO_NAME: 'Ubuntu'}));
  // (the absolute reg.exe isn't there: a check that can't be made is a policy present, fail closed, as any failure to tell)
  assert.strictEqual(got.policyPresent, true);
});

// the configs ch-local writes itself (`ch-local add <client>`: lib/clients.js) name Node by the absolute path of the Node
// ch-local runs under (io.node), never a bare "node" a client would look up -- on Windows, in the project's folder first
test('`ch-local add` names Node by its absolute path, the one ch-local runs under', () => {
  const {realIo} = require('../bin/ch-local');
  const node = realIo().node;
  assert.strictEqual(node, process.execPath);
  assert.ok(path.isAbsolute(node), node);
  const {snippet} = require('../lib/snippets');
  const {text} = snippet('claude-code', {node, launcher: path.join(path.sep, 'h', 'bin', 'ch-local.js'), home: path.join(path.sep, 'h')});
  assert.ok(text.includes(node.includes(' ') ? `'${node}'` : node), text);
  assert.ok(!/ -- node /.test(text), text);
});
