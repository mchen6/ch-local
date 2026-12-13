'use strict';
// A setting changed from the terminal (`ch-local settings set`, `upgrade
// --auto`; countinghouse part 3, section 3): a tightening is made at once; a
// loosening is bound by the operator's ceiling (lib/ceiling.js) and asked
// for at a terminal, with no --yes: that stops accidents, not an agent with
// a shell, whose consent is its client's own command-approval prompt (the
// line the spec draws). Not at a terminal, a loosening is refused. The
// answer is asked before the settings lock is taken; a value changed in
// between is not overwritten. -> {code: exit code, result}
const {planSetting, setSetting, shown} = require('./settings');
const {ceilingFor, ceilingRefusal} = require('./ceiling');
const {confirmBy, settingsAt, sayNotCounted, historyCountsOff, SETTING} = require('./confirm-rule');

async function cliSet(where, given, value, io, {by: who = 'cli'} = {}) {
  const fail = (code, message) => { io.stderr.write(`ch-local: ${message}\n`); return {code}; };
  let plan;
  try { plan = planSetting(where, given, value, {release: io.release}); } catch (err) {
    if (err.code === 'SETTINGS_UNREADABLE') return fail(1, err.message);
    if (typeof err.code === 'string' && err.code.startsWith('SETTING_')) return fail(2, err.message);
    throw err;
  }
  // (the name it is stored by: an enabled.* by its module's full one)
  const {name} = plan;
  // (confirmAtTerminal off over an off the history doesn't count -- a hand
  // edit: the off in effect is on, so this is a loosening from on, ceiling
  // bound and asked at a terminal, recorded as one: lib/confirm-rule.js)
  const offFromUncounted = name === SETTING && plan.next === false && !plan.loosened && !historyCountsOff(where);
  if (offFromUncounted) plan = {...plan, loosened: true, old: true, fromFile: plan.old};
  // (off over a counted off: nothing to do -- no line, no write, so the
  // counted off stays the last line that sets it)
  if (name === SETTING && plan.next === false && !plan.loosened) return {code: 0, result: {name, old: false, new: false, loosened: false}};
  // (and a value the ceiling forbids, though it is the default: autoUpgrade is on by default, and storing on under a
  // ceiling that forbids it is refused, never kept to be forced off at each start)
  if (plan.loosened || (name === 'autoUpgrade' && plan.next === true)) {
    const refusal = ceilingRefusal(ceilingFor(where, {platform: io.platform, env: io.env}), name, plan.next);
    if (refusal != null) return fail(2, refusal.message);
  }
  // (autoUpgrade on with nothing stored, where its state isn't on yet -- not told, or a runtime that can't show it --
  // turns automatic upgrades on: a loosening, from off, though on is the default; the Fable high review of #241, F3)
  const autoFromOff = name === 'autoUpgrade' && plan.next === true && !plan.loosened && autoNotOnYet(where, io);
  // (the question says it from off; the write still checks the value it planned with, the default's on)
  const plannedOld = offFromUncounted ? plan.fromFile : plan.old;
  if (autoFromOff) plan = {...plan, loosened: true, old: false};
  // (where it is confirmed: lib/confirm-rule.js, the one rule for every gate)
  const by = plan.loosened ? confirmBy('loosen-setting', {settings: settingsAt(where, io), setting: name, next: plan.next}) : null;
  if (plan.loosened && !(io.interactive !== true && by === 'conversation')) {
    if (io.interactive !== true) {
      const {chLocal, valueArg} = require('./command-line');
      const cmd = chLocal(where, `settings set ${name} ${valueArg(shown(name, plan.next), io.platform || process.platform)}`, io.platform || process.platform);
      const refused = fail(2, `changing ${name} to ${shown(name, plan.next)} loosens a guarding setting, which is confirmed at a terminal: run \`${cmd}\` in one; nothing was changed`);
      // (a hand-edited off: said; never under turning it off itself)
      sayNotCounted(where, (line) => io.stderr.write(`ch-local: ${line}\n`), io, {counted: name !== SETTING});
      return refused;
    }
    const answer = String(await io.ask(require('./locale').forIo(io, {where}).say('stderr')('ask.loosen', {name, from: shown(name, plan.old), to: shown(name, plan.next)}))).trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') return fail(1, `${name} was not changed`);
  }
  try {
    const result = setSetting(where, name, value, {by: who, mayLoosen: true, expect: plannedOld, planned: name, confirmed: plan.loosened ? (io.interactive === true ? 'cli' : 'conversation') : undefined, asLoosening: offFromUncounted, release: io.release});
    return {code: 0, result};
  } catch (err) {
    if (err.code === 'SETTINGS_BUSY' || err.code === 'SETTINGS_UNREADABLE' || err.code === 'SETTINGS_CHANGED') return fail(1, err.message);
    if (typeof err.code === 'string' && err.code.startsWith('SETTING_')) return fail(2, err.message);
    throw err;
  }
}

// autoUpgrade never stored, and its state not on (lib/auto-default.js): the
// person hasn't been told, or the runtime can't show it. Anything that can't
// be read counts as not on (fail closed: the on is asked for).
function autoNotOnYet(where, io) {
  try {
    const settings = require('./settings').readSettings(where);
    if (Object.prototype.hasOwnProperty.call(settings.values || {}, 'autoUpgrade')) return false;
    const {autoState, runtimeShowsAuto} = require('./auto-default');
    const stamp = require('./upgrade-stamp').readStamp(where.home, {platform: io.platform}).stamp;
    return autoState(settings, stamp, {runtimeShows: runtimeShowsAuto(where)}) !== 'on';
  } catch (err) {
    return true;
  }
}

module.exports = {cliSet};
