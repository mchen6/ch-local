'use strict';
// Automatic upgrades on by default (docs/development/auto-upgrade.md, "On by
// default"; drafted on one reading, pending the maintainer's ruling).
// autoUpgrade's default is on (lib/settings.js), so every comparison of an old
// and a new value (a reset, an outside edit, `upgrade --auto`, `settings
// list`) sees it as on. What this adds is the gate before the automatic
// machinery acts, one answer for start's check, the child and install:
// - a stored autoUpgrade wins: on is on, off is off, and nothing is said;
// - never set: nothing happens until the person has been told, once, what
//   automatic upgrades do and how to turn them off (install says it, or
//   start's first check); they run from the check after that notice. Its
//   time is kept in upgrade-check.json (defaultOnTold), and nothing is stored
//   in settings.json. A stamp that is reset (not private, or a time after
//   now) loses it: the notice is given again, and nothing runs until then;
// - settings that can't be read are off (they fail closed, as everywhere).
// The operator's ceiling is checked by each caller, before this.

// runtimeShows: whether the installed runtime shows the value start gives it
// (countinghouse's --autoUpgrade, from AUTO_FLAG_RUNTIME on). One that can't
// shows the file's value, else off, and its settings tool would take an off
// with nothing stored as no change. So a home never set stays off, with no
// notice, until the runtime can show it (the Fable high review of #241, F2);
// a stored value is the person's own and shown as it is. -> 'on' | 'off' | 'tell'
function autoState(settings, stamp, {runtimeShows}) {
  if (settings == null || settings.error != null || settings.values == null) return 'off';
  const {valueOf} = require('./settings');
  if (valueOf(settings, 'autoUpgrade') !== true) return 'off';
  if (Object.prototype.hasOwnProperty.call(settings.values, 'autoUpgrade')) return 'on';
  if (runtimeShows !== true) return 'off';
  return stamp != null && typeof stamp.defaultOnTold === 'number' ? 'on' : 'tell';
}

// The first countinghouse whose settings tool shows what start gives it
// (--autoUpgrade, countinghouse #629).
const AUTO_FLAG_RUNTIME = '8.1.0';
// Whether the home's installed runtime is that one or later; anything that
// can't be read is not (fail closed: a never-set home stays off).
function runtimeShowsAuto(where) {
  try {
    const v = JSON.parse(require('node:fs').readFileSync(require('node:path').join(where.app, 'node_modules', 'countinghouse', 'package.json'), 'utf8')).version;
    return typeof v === 'string' && !require('./release-pins').belowFloor(v, AUTO_FLAG_RUNTIME);
  } catch (err) {
    return false;
  }
}

// install's notice, on its stdout (no cut there), in the words approved for 1.1: "on", never "on by default" -- what
// happens to the person, not the default
function defaultOnNotice(where, platform) {
  // (each hint a literal at its call, so the hint scan reads it: test/command-line.test.js)
  const {hintCommand} = require('./command-line');
  return `automatic upgrades are on: when it starts, ch-local checks for a new release once a day, or as upgradeCheck sets it (weekly, or never: then nothing installs automatically), and installs it 72 hours or more after it's published, once its pins and provenance check out. A major version, a version you rolled back from, or one that adds to what you have or changes its identity, waits for you to run ${hintCommand(where, 'upgrade', platform)}. ${hintCommand(where, 'rollback', platform)} returns to the version before while it's kept. They begin at the next check; to turn them off: ${hintCommand(where, 'upgrade --auto off', platform)}`;
}

// start's, a session notice within the runtime's cut, in the words approved for 1.1, counted with the home's own
// command, in their order: the full line if it fits; else without "or changes what you have" (the default home's fits so,
// exactly); else the third form (a home named by COUNTINGHOUSE_HOME); its explanation cut, the command whole
// (lib/command-line.js fitNotice), only where even that won't fit
const LINE_FORMS = [
  'automatic upgrades are now on: a new release installs 72 h after it\'s published; a major version or anything that adds or changes what you have waits for you',
  'automatic upgrades are now on: a new release installs 72 h after it\'s published; a major version or anything that adds waits for you',
  'automatic upgrades are now on; a major version or an addition waits for you'];
function defaultOnLine(where) {
  const {fitNotice, chLocal, NOTICE_MAX} = require('./command-line');
  const tail = `. To turn them off: \`${chLocal(where, 'upgrade --auto off')}\``;
  const whole = LINE_FORMS.map((head) => `${head}${tail}`).find((t) => [...t].length <= NOTICE_MAX);
  return whole != null ? whole : fitNotice(LINE_FORMS[LINE_FORMS.length - 1], tail);
}

// A development override (CH_LOCAL_DEV, a remote map, an unreleased install: lib/upgrade.js devOverride) keeps them
// off; a home never set is then told nothing, so no notice says they are on where they can't run. -> its name or null
// (a record that can't be read: its own name, so nothing is told either)
function overridden(where, env) {
  let record = null;
  try { record = require('./module-record').readModulesRecord(where); } catch (err) { return 'a record that can\'t be read'; }
  return require('./upgrade').devOverride(env, record);
}

// the notice is given at `now`: -> true when this call recorded it, false when it was recorded already (the first
// time stands). Throws when the stamp can't be written.
function markTold(home, {now = Date.now(), platform = process.platform} = {}) {
  let wrote = false;
  require('./upgrade-stamp').updateStamp(home, (s) => { if (typeof s.defaultOnTold !== 'number') { s.defaultOnTold = now; wrote = true; } }, {now, platform});
  return wrote;
}

module.exports = {autoState, runtimeShowsAuto, AUTO_FLAG_RUNTIME, defaultOnNotice, defaultOnLine, markTold, overridden};
