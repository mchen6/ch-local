'use strict';
// Why a module is not loaded, as the runtime said it at its start:
// module-stopped with when 'start' carries the runtime's code and, where it
// has one, its own sentence (reason), "Module load failed: <module> <what
// failed>". The module named is the failed one, a part of the pack or the
// pack itself. The file's name and the code in the sentence can come from a
// module, and a notice reaches the model in a session, so it is taken only in
// the whole shape the runtime makes; anything else is said by the code alone.
// Read back from run.json, checked again the same way.
const {short} = require('./availability');
const {isModuleName} = require('./held-back');

const HEAD = 'Module load failed: ';
const MAX = 500;   // the runtime's bound on the sentence
const FAILED = /^(?:handlers\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}\.js: its load stopped|its load stopped|api\.json could not be read|its package\.json could not be read) \((?:[A-Za-z0-9_]{1,40}|no error code|not JSON)\)$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const checked = (module, why) => (isModuleName(module) && typeof why === 'string' && FAILED.test(why) ? {module, why} : null);

// the runtime's sentence -> {module, why}, or {} for none or another shape
function sentenceOf(reason) {
  if (typeof reason !== 'string' || reason.length > MAX || !reason.startsWith(HEAD)) return {};
  const rest = reason.slice(HEAD.length);
  const at = rest.indexOf(' ');
  return (at > 0 && checked(rest.slice(0, at), rest.slice(at + 1))) || {};
}

// what is said of it, x: {code, module?, why?}
function whyFailed(name, x) {
  const s = checked(x.module, x.why);
  if (s != null) return s.module === name ? s.why : `${short(s.module)} ${s.why}`;
  return typeof x.code === 'string' && CODE.test(x.code) ? `its load failed (${x.code})` : 'its load failed';
}

// whether its load failed, not the module refused: the runtime's sentence, or
// its code for a failed load
const loadFailed = (x) => checked(x.module, x.why) != null || x.code === 'LOAD_MODULE_FAIL';

module.exports = {sentenceOf, whyFailed, loadFailed};
