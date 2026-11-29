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

// -> 'on' | 'off' | 'tell'
function autoState(settings, stamp) {
  if (settings == null || settings.error != null || settings.values == null) return 'off';
  const {valueOf} = require('./settings');
  if (valueOf(settings, 'autoUpgrade') !== true) return 'off';
  if (Object.prototype.hasOwnProperty.call(settings.values, 'autoUpgrade')) return 'on';
  return stamp != null && typeof stamp.defaultOnTold === 'number' ? 'on' : 'tell';
}

// install's notice, on its stdout (no cut there), in the words approved for 1.1: "on", never "on by default" -- what
// happens to the person, not the default
function defaultOnNotice(where, platform) {
  const cmd = (args) => require('./command-line').hintCommand(where, args, platform);
  return `automatic upgrades are on: ch-local checks for a new release at most once a day and installs it 72 hours or more after it's published, once its pins and provenance check out. A major version, or one that adds to what you have or changes its identity, waits for you to run ${cmd('upgrade')}. ${cmd('rollback')} returns to the version before while it's kept. They begin at the next check; to turn them off: ${cmd('upgrade --auto off')}`;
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

module.exports = {autoState, defaultOnNotice, defaultOnLine, markTold, overridden};
