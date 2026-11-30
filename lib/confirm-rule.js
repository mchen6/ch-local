'use strict';
// Where a change is confirmed: at a terminal, or also in conversation (the
// user's yes in the client: a `!` command, `--yes` from the agent's shell
// after the user agreed, or the client's own form). One rule for every gate
// that asks -- a loosening setting, a loosening reset, a rollback past a
// security fix, uninstall, an upgrade -- and for the settings tool, so the
// command line and the tool never disagree.
//
//   confirmBy(op, {settings, setting, next}) -> 'terminal' | 'conversation'
//
// - A forward upgrade -- a newer version, by semver precedence, on versions
//   already verified (isForward) -- needs no terminal: 'conversation'. An
//   upgrade that is not forward (a downgrade, the same version from
//   elsewhere, a version that can't be compared) stays at a terminal.
// - The weakening operations stay at a terminal by default. The user may turn
//   that off (the confirmAtTerminal setting, on by default): then they take
//   'conversation' too.
// - Turning confirmAtTerminal off is itself a loosening, judged before the
//   new value applies: always at a terminal. Turning it on is a tightening,
//   never asked for anywhere.
// - Fail closed: an unknown operation, or settings that can't be read, is
//   'terminal'.
//
// `settings` is readSettings()'s answer ({values, error?}); a forward
// upgrade's consent covers that upgrade alone, never another change made in
// the same run (each is judged by its own op).
const OPS = Object.freeze(['forward-upgrade', 'upgrade-other', 'loosen-setting', 'loosen-reset', 'rollback-past-fix', 'uninstall']);
const WEAKENING = new Set(['upgrade-other', 'loosen-setting', 'loosen-reset', 'rollback-past-fix', 'uninstall']);
const SETTING = 'confirmAtTerminal';

// the confirmAtTerminal value in effect: true (the default) unless the
// settings say false; settings that can't be read: true (fail closed)
function atTerminal(settings) {
  if (settings == null || typeof settings !== 'object' || settings.error != null) return true;
  const values = settings.values;
  if (values == null || typeof values !== 'object' || !Object.prototype.hasOwnProperty.call(values, SETTING)) return true;
  return values[SETTING] !== false;
}

function confirmBy(op, {settings = null, setting = null, next} = {}) {
  if (!OPS.includes(op)) return 'terminal';
  if (op === 'forward-upgrade') return 'conversation';
  // (turning the opt-out off: judged before it applies, so always a terminal)
  if (op === 'loosen-setting' && setting === SETTING && next === false) return 'terminal';
  if (WEAKENING.has(op)) return atTerminal(settings) ? 'terminal' : 'conversation';
  return 'terminal';
}

// Whether `to` is newer than `from`, both versions already verified: by
// semver precedence (lib/semver-order.js); false when either can't be
// compared, or when they are the same version.
function isForward(from, to) {
  const c = require('./semver-order').compareVersions(to, from);
  return c === 1;
}

// The settings a gate judges by, read now: readSettings()'s answer, but with
// confirmAtTerminal off only when
// - the history records ch-local (or the settings tool) making that change:
//   a settings.json edited by hand, which start only reports
//   (lib/outside-edits.js), never turns the confirmation off; and
// - the operator's ceiling, read now, allows it: one that forbids it, or
//   can't be trusted, puts every gate back at a terminal, whenever it came.
// Anything that can't be read: null, a terminal (fail closed). This stops an
// accident, and an agent's edit of settings.json passing as the user's
// choice; a shell that can write any file in the home is not stopped by it
// (it could remove the home itself). io: the gate's, for the ceiling's
// platform and environment.
function settingsAt(where, io = null) {
  try {
    const settings = require('./settings').readSettings(where);
    if (atTerminal(settings)) return settings;
    const on = {...settings, values: {...settings.values, [SETTING]: true}};
    if (require('./outside-edits').recordedValues(where).get(SETTING) !== false) return on;
    const {ceilingFor, ceilingRefusal} = require('./ceiling');
    const ceiling = ceilingFor(where, {platform: io != null && io.platform != null ? io.platform : process.platform, env: io != null && io.env != null ? io.env : process.env});
    if (ceilingRefusal(ceiling, SETTING, false) != null) return on;
    return settings;
  } catch (err) {
    return null;
  }
}

// settings.json says off, but no recorded change made it so (settingsAt
// reads it as on): the user is told, in status and under a refusal. A
// settings.json that can't be read says nothing.
function offNotCounted(where) {
  try {
    return !atTerminal(require('./settings').readSettings(where)) && require('./outside-edits').recordedValues(where).get(SETTING) !== false;
  } catch (err) {
    return false;
  }
}
const NOT_COUNTED = 'settings.json says confirmAtTerminal is off, but that wasn\'t set through ch-local, so it doesn\'t count';

// The line under a refusal at a terminal, when offNotCounted: written with
// `write` (the gate's own stream, prefixed as its refusal is).
function sayNotCounted(where, write) {
  if (offNotCounted(where)) write(`${NOT_COUNTED}; see ${require('./command-line').chLocal(where, 'status')}`);
}

// status's line: where the weakening changes are confirmed now.
function statusLine(where, io = null) {
  const list = 'a loosening, a rollback past a security fix and uninstall';
  if (offNotCounted(where)) {
    return `confirmations: ${list} are confirmed at a terminal. ${NOT_COUNTED}; to turn it off, run \`${require('./command-line').chLocal(where, 'settings set confirmAtTerminal off')}\` at a terminal`;
  }
  return atTerminal(settingsAt(where, io)) ? `confirmations: ${list} are confirmed at a terminal (the default)`
    : `confirmations: ${list} are confirmed in conversation too (confirmAtTerminal is off)`;
}

// Why a newer version is still not taken without a terminal, from the
// facts upgrade shows (lib/upgrade.js `found`): null when there is none. A
// major, a 0.x minor or 0.0.x patch (breaking), a release that adds to what
// is installed, or one whose identity changes: what an automatic upgrade
// never takes either. The one place this scope is said: to take every newer
// version, return null here.
function heldBack({major = false, breaking = false, adds = [], identity = []} = {}) {
  if (major === true) return 'major';
  if (breaking === true) return 'breaking';
  if (Array.isArray(adds) && adds.length > 0) return 'adds';
  if (Array.isArray(identity) && identity.length > 0) return 'identity';
  return null;
}

// The op an upgrade is, on verified versions and upgrade's facts: a newer
// version nothing holds back is a forward upgrade; anything else is not.
const upgradeOp = (from, to, facts = {}) => (isForward(from, to) && heldBack(facts) == null ? 'forward-upgrade' : 'upgrade-other');

module.exports = {confirmBy, isForward, upgradeOp, heldBack, atTerminal, settingsAt, offNotCounted, sayNotCounted, statusLine, OPS, SETTING};
