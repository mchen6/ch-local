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

// install's notice, on its stdout (no cut there)
function defaultOnNotice(where, platform) {
  const u = require('./upgrade');
  return `automatic upgrades are on by default: start checks for new versions at most once a day, and a new one, checked by its pins and its provenance, installs automatically ${u.autoWhen}; ${u.autoWaits(where, platform)}; ${u.autoBack(where, platform)}. They begin at the next check; ${require('./command-line').chLocal(where, 'upgrade --auto off')} turns them off`;
}

// start's, a session notice: within the runtime's cut (lib/command-line.js fitNotice), its command whole
function defaultOnLine(where) {
  const {fitNotice, chLocal} = require('./command-line');
  return fitNotice('automatic upgrades are on by default from the next check: a new release installs 72 h after it is published, and a major or an addition waits for you', `; \`${chLocal(where, 'upgrade --auto off')}\` turns them off`);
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
