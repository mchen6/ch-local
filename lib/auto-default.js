'use strict';
// Automatic upgrades on by default (docs/development/auto-upgrade.md, "On by
// default"; drafted on one reading, pending the maintainer's ruling). One
// answer for start's check, the child that applies an upgrade, install and
// `settings list`:
// - a stored autoUpgrade wins: on is on, off is off, and nothing is said;
// - never set: off until the person has been told, once, what automatic
//   upgrades do and how to turn them off (install says it, or start's first
//   check); on from the check after that notice. The notice's time is kept in
//   upgrade-check.json (defaultOnTold); nothing is stored in settings, so the
//   default stays a default, never a choice made for the person;
// - settings that can't be read are off (they fail closed, as everywhere).
// The operator's ceiling is checked by each caller, before this.

// -> 'on' | 'off' | 'tell'
function autoState(settings, stamp) {
  if (settings == null || settings.error != null || settings.values == null) return 'off';
  const v = settings.values.autoUpgrade;
  if (v === true) return 'on';
  if (v === false) return 'off';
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

// the notice was given at `now` (kept once: the first time stands)
function markTold(home, {now = Date.now(), platform = process.platform} = {}) {
  require('./upgrade-stamp').updateStamp(home, (s) => { if (typeof s.defaultOnTold !== 'number') s.defaultOnTold = now; }, {now, platform});
}

module.exports = {autoState, defaultOnNotice, defaultOnLine, markTold};
