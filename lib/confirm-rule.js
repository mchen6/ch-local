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
  // (trust added through extraCaCerts -- a file or system -- is always a terminal's, even with the confirmations off;
  // none is a tightening and never reaches here: Matt, 11-30, DECISIONS fd19506e)
  if (op === 'loosen-setting' && setting === 'extraCaCerts' && next != null) return 'terminal';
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
// - the history's last line that sets it is ch-local's own loosening of it,
//   confirmed at a terminal (historyCountsOff): a settings.json edited by
//   hand, which start only reports (lib/outside-edits.js), never turns the
//   confirmation off; and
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
    if (!historyCountsOff(where)) return on;
    if (ceilingKeepsOn(where, io)) return on;
    return settings;
  } catch (err) {
    return null;
  }
}

// Whether the history counts confirmAtTerminal as off: its last line that
// sets the value is ch-local's own loosening of it, confirmed at a terminal
// ({by: 'cli', new: false, loosened: true, confirmed: 'cli'}). Its own scan,
// not outside-edits' replay, which takes start's reports of an outside
// change as the value. Any other line that sets it -- start's report of a
// change made outside, a change not made, a change for all sessions -- or a
// reset of every setting: on. No history, or one that can't be read: on.
function historyCountsOff(where) {
  let text = '';
  try { text = require('node:fs').readFileSync(require('node:path').join(where.home, 'history.jsonl'), 'utf8'); } catch (err) { return false; }
  let off = false;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let l;
    try { l = JSON.parse(line); } catch (err) { continue; }
    if (l == null || typeof l !== 'object') continue;
    if (l.setting === '*' && l.change === 'reset') { off = false; continue; }
    if (l.setting !== SETTING) continue;
    if (l.change === undefined && Object.prototype.hasOwnProperty.call(l, 'new')) {
      off = l.by === 'cli' && l.new === false && l.loosened === true && l.confirmed === 'cli';
    } else if (Object.prototype.hasOwnProperty.call(l, 'new') || (typeof l.change === 'string' && l.change.includes('not made'))) {
      off = false;
    }
  }
  return off;
}

// Whether the operator's ceiling, read now, keeps confirmations at a
// terminal: it forbids turning confirmAtTerminal off (forbid lists it, or
// "conversation": false forbids conversational loosening entirely), or it
// can't be trusted. io: the gate's, for the ceiling's platform and
// environment.
function ceilingKeepsOn(where, io = null) {
  const {ceilingFor, ceilingRefusal} = require('./ceiling');
  const ceiling = ceilingFor(where, {platform: io != null && io.platform != null ? io.platform : process.platform, env: io != null && io.env != null ? io.env : process.env});
  return ceilingRefusal(ceiling, SETTING, false) != null;
}

// settings.json says off, but no recorded change made it so (settingsAt
// reads it as on): the user is told, in status and under a refusal. A
// settings.json that can't be read says nothing.
function offNotCounted(where) {
  try {
    return !atTerminal(require('./settings').readSettings(where)) && !historyCountsOff(where);
  } catch (err) {
    return false;
  }
}
const NOT_COUNTED = 'settings.json says confirmAtTerminal is off, but that wasn\'t set through ch-local, so it doesn\'t count';

// The line under a refusal at a terminal, when offNotCounted: written with
// `write` (the gate's own stream, prefixed as its refusal is).
function sayNotCounted(where, write, io = null, {counted = true} = {}) {
  if (counted && offNotCounted(where)) write(`${NOT_COUNTED}; see ${require('./command-line').chLocal(where, 'status')}`);
  // (Windows: Git Bash's own window (mintty) isn't a terminal to node, so a
  // user there is refused at one; the way out, said under the refusal)
  if (io != null && io.platform === 'win32') write('if this is Git Bash, which ch-local can\'t see as a terminal: run it in PowerShell or cmd, or with `winpty` in front');
}

// status's line: where the weakening changes are confirmed now.
function statusLine(where, io = null) {
  const list = 'a loosening, a rollback past a security fix and uninstall';
  // (turned off through ch-local, and the operator's ceiling keeps them at a terminal anyway: named)
  try {
    if (!atTerminal(require('./settings').readSettings(where)) && historyCountsOff(where) && ceilingKeepsOn(where, io)) {
      return `confirmations: ${list} are confirmed at a terminal: this machine's operator ceiling keeps them there, though confirmAtTerminal is off`;
    }
  } catch (err) { /* (read below, failing closed) */ }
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
function heldBack(facts) {
  // (facts missing or malformed: held back, fail closed)
  if (facts == null || typeof facts !== 'object' || typeof facts.major !== 'boolean' || typeof facts.breaking !== 'boolean' ||
    !Array.isArray(facts.adds) || !Array.isArray(facts.identity)) return 'unknown';
  const {major, breaking, adds, identity} = facts;
  // (major and breaking: from the versions alone)
  if (major === true) return 'major';
  if (breaking === true) return 'breaking';
  // (what it adds and its identity are judged against the RUNNING ch-local's
  // pins: one run from elsewhere -- npx of another version -- can't vouch
  // for the installed release)
  if (facts.running !== undefined && facts.running !== facts.installed) return 'running';
  if (Array.isArray(adds) && adds.length > 0) return 'adds';
  if (Array.isArray(identity) && identity.length > 0) return 'identity';
  return null;
}

// The op an upgrade is, on verified versions and upgrade's facts: a newer
// version nothing holds back is a forward upgrade; anything else is not.
const upgradeOp = (from, to, facts) => (isForward(from, to) && heldBack(facts == null ? facts : {installed: from, ...facts}) == null ? 'forward-upgrade' : 'upgrade-other');

module.exports = {confirmBy, isForward, upgradeOp, heldBack, atTerminal, settingsAt, historyCountsOff, ceilingKeepsOn, offNotCounted, sayNotCounted, statusLine, OPS, SETTING};
