'use strict';
// v1.0.1's lib/credential-store.js: only what its release-pins.js reads (VARIABLE, isOrigin), each line as v1.0.1 has it
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function isOrigin(o) {
  if (typeof o !== 'string') return false;
  let u;
  try { u = new URL(o); } catch (e) { return false; }
  return u.protocol === 'https:' && u.origin === o;
}
module.exports = {VARIABLE, isOrigin};
