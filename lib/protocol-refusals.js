'use strict';
// <the shared runtime's run directory>/protocol-refusals.json, which countinghouse writes
// (lib/session-transport/protocol-refusals.js there): the HELLOs it refused for an older protocol. A client session opened
// before an upgrade keeps its old shim until it restarts, and that shim retries its attach, so the file counts refusals
// (attempts), never sessions: status says that some session is still trying, and when it last did, never a number.
// Exactly the runtime's shape, {v: 1, count, first, last}; at most 4096 bytes; read with daemon.json's trust checks.
// Recent while the last refusal is at most 10 minutes old (and no more than a minute ahead of this clock).
const MAX_BYTES = 4096;
const MAX_COUNT = 1000000;
const RECENT_MS = 10 * 60 * 1000;
const FUTURE_MS = 60 * 1000;
const FILE = 'protocol-refusals.json';
// an ISO time as Date's toISOString writes it
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// (bytes) -> {count, first, last} | null (not of the runtime's shape)
function parse(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES) return null;
  let j;
  try { j = JSON.parse(bytes.toString('utf8')); } catch (e) { return null; }
  const time = (t) => typeof t === 'string' && t.length <= 32 && ISO.test(t) && Number.isFinite(Date.parse(t));
  if (j == null || typeof j !== 'object' || Array.isArray(j) || j.v !== 1) return null;
  if (!Number.isSafeInteger(j.count) || j.count < 1 || j.count > MAX_COUNT || !time(j.first) || !time(j.last)) return null;
  return {count: j.count, first: j.first, last: j.last};
}

// (runDir) -> what parse gives for the file; throws when it could not be read
const read = (runDir) => parse(require('./private-file').readPrivateIn(runDir, FILE, MAX_BYTES + 1));

// (what read gave, now ms) -> the last refusal's ISO time while it is recent, else null
function recent(r, now) {
  if (r == null) return null;
  const last = Date.parse(r.last);
  return now - RECENT_MS <= last && last <= now + FUTURE_MS ? r.last : null;
}
// (runDir, now ms) -> the same for the file as it is now; null too when it could not be read
function recentRefusal(runDir, now = Date.now()) {
  try { return recent(read(runDir), now); } catch (e) { return null; }
}

module.exports = {parse, read, recent, recentRefusal, FILE, RECENT_MS};
