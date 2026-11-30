'use strict';
require('./tmp-dirs');
// ch-local's own HELLOs speak the protocol the shim and the runtime speak (the Reviewer's H1 on #255): the daemon's probe
// spoke protocol 1, so against a protocol-2 runtime it was refused (and counted as an old shim), and the daemon's
// readiness gate never passed. One constant (lib/session-protocol.js), pinned to the shim's and the vectors'.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {PROTOCOL} = require('../lib/session-protocol');
const {fakeRuntime, RUNTIME_PROTOCOL, tmpHome, makeRunDir, socketIn} = require('./daemon-fakes');

test('one protocol: the shim\'s constant, the vectors\' handshake, and the daemon fakes\' runtime', () => {
  const rust = fs.readFileSync(path.join(__dirname, '..', 'shim', 'src', 'handshake.rs'), 'utf8');
  const m = /pub const PROTOCOL: u8 = (\d+);/.exec(rust);
  assert.ok(m != null, 'shim/src/handshake.rs names its PROTOCOL');
  const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'shim', 'tests', 'vectors', 'contract-2.json'), 'utf8'));
  assert.deepStrictEqual([Number(m[1]), vectors.handshake.protocol, RUNTIME_PROTOCOL], [PROTOCOL, PROTOCOL, PROTOCOL]);
});

test('the daemon\'s probe is proven by a runtime that refuses any protocol but this one, and says it speaks it', {skip: process.platform === 'win32' && 'a unix socket probe (the pipe probe: its own test)'}, async () => {
  const home = tmpHome();
  const runDir = makeRunDir(home);
  const socket = socketIn(runDir);
  const hellos = [];
  const rt = await fakeRuntime(runDir, socket, {onHello: (h) => hellos.push(h)});
  try {
    assert.strictEqual(await require('../lib/daemon').probe(socket, rt.secret), true);
    assert.deepStrictEqual(hellos.map((h) => h.protocol), [PROTOCOL]);
  } finally {
    await rt.close();
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('the Windows pipe probe\'s script speaks this protocol, in its HELLO and its MAC byte', () => {
  const {PROBE_SCRIPT: SCRIPT} = require('../lib/pipe-probe');
  assert.ok(SCRIPT.includes(`'{"protocol":${PROTOCOL},"nc":"'`), 'the HELLO');
  assert.ok(SCRIPT.includes(`$buf.WriteByte(${PROTOCOL})`), 'the MAC byte');
  assert.ok(!/"protocol":1,|WriteByte\(1\)/.test(SCRIPT), 'no protocol 1 left');
});
