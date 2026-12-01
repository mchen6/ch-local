'use strict';
// The session protocol this release's shim and runtime speak: HELLO's `protocol`, and the byte `p` in both MACs (contract
// 2, the handshake). One constant for every HELLO ch-local itself sends: the daemon's probe (lib/daemon.js) and its
// Windows pipe probe (lib/pipe-probe.js). A runtime refuses any other protocol before it proves anything, and counts the
// refusal as an old shim (<run dir>/protocol-refusals.json), so a probe on another protocol never proves a live runtime.
// test/session-protocol.test.js pins it to the shim's own constant (shim/src/handshake.rs) and to the vectors'.
const PROTOCOL = 2;

module.exports = {PROTOCOL};
