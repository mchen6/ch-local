'use strict';
// Settings changed outside the tools (countinghouse part 3, section 5): each
// start compares settings.json with the last value <home>/history.jsonl
// recorded for each setting; a difference is reported, on stderr and in the
// history ("changed outside ch-local"), so the record holds what the model
// cannot edit. Reporting only: the file is the user's.
//
// The history, replayed: a change ({setting, new}, no change label) sets
// the value; a reset ({setting: '*', change: 'reset'}) clears every one;
// "not made" (a write that failed after its line) undoes the change before
// it, except a session's own change failing (a session, and no every-session
// scope), which never touched the file and undoes nothing; a session's change kept for all sessions (countinghouse's settings
// tool: {new, change: 'all sessions'}) sets the value as a change does, and
// "all sessions: not made" undoes it; a request not confirmed ({asked}) and
// any other labelled line (part 3's this-start changes, a session's own
// value, a change for all sessions until the runtime restarts) set nothing.
// A report sets the value it saw, so it is reported once.
//
// A change's line is written before the file (ch-local's own change, the
// settings tool's for all sessions). When the write fails and its "not made"
// cannot be appended either, the file still holds the value from before that
// change, as it does when the user puts that value back by hand: the history
// cannot tell the two apart. So a file holding exactly the value from before
// a setting's last such change is said as a change that may not have been
// made, with the command that sets it, and recorded as either (UNSURE); any
// other difference is a change made outside, as before.
const fs = require('node:fs');
const path = require('node:path');
const {valueOf, entryOf, loosens, shown, historyValue, cutPoints} = require('./settings');
const crypto = require('node:crypto');

// a module's setting (module.<package>.<setting>): kept by ch-local, the
// runtime's to apply (#413 sections 4.2 and 4.3)
const isModule = (name) => name.startsWith('module.');
// a value recorded cut (over 64 characters: its line holds the SHA-256 of
// the whole): compared by that hash
const CUT = Symbol('cut');
const sameValue = (recorded, now) => (recorded != null && recorded[CUT] != null
  ? now !== undefined && crypto.createHash('sha256').update(JSON.stringify(now)).digest('hex') === recorded[CUT]
  : JSON.stringify(recorded) === JSON.stringify(now));
const {appendHistory} = require('./history');
const {NOTICE_MAX} = require('./command-line');

const OUTSIDE = 'changed outside ch-local';
// the settings tool's change for all sessions, kept in the file, and the
// line it adds when the file could not be written after it
const ALL_SESSIONS = 'all sessions';
const ALL_SESSIONS_NOT_MADE = 'all sessions: not made';
// The scope the runtime's settings tool gives a line of a change it writes for every session (countinghouse
// lib/settings-tool.js everySession): its failed write's 'not made' carries it too, and undoes that change. A 'not made'
// with a session and no such scope is that session's own change failing, which never touched settings.json. Both
// shapes are pinned in countinghouse: test/validation/30-settings-tool-module-settings.js (the every-session one) and
// test/sessions/09-tightenings.js (a session's own, no scope).
const EVERY_SESSION = 'every session';
// an outside loosening the operator's ceiling refuses: said and recorded,
// not applied; it sets no value, so each start says it again
const REFUSED = 'changed outside ch-local, refused by the ceiling';
// a file holding the value from before the last change: that change not made, or the value put back by hand
const UNSURE = 'not made, or changed back outside ch-local';

// -> {recorded: Map(setting -> the value last recorded), before: Map(setting -> {had, value} before its last change),
// lastChange: Map(setting -> {at}: its last change, when that is a line written before the file)}
function replay(where) {
  let text = '';
  try { text = fs.readFileSync(path.join(where.home, 'history.jsonl'), 'utf8'); } catch (err) { text = ''; }
  const recorded = new Map();
  const before = new Map();   // setting -> {had, value} before its last change
  let beforeReset = null;      // what the last reset cleared, until a 'not made' says it wasn't
  const lastChange = new Map();
  for (const line of text.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch (err) { continue; }
    if (e == null || typeof e !== 'object' || typeof e.setting !== 'string') continue;
    // a bare reset: every setting of ch-local's own back to its default; a
    // module's values are kept by it, so theirs stand (section 4.3)
    if (e.setting === '*' && e.change === 'reset') {
      beforeReset = {recorded: new Map(recorded), before: new Map(before), lastChange: new Map(lastChange)};
      for (const k of [...recorded.keys()]) if (!isModule(k)) { recorded.delete(k); before.delete(k); }
      for (const k of [...lastChange.keys()]) if (!isModule(k)) lastChange.delete(k);
      continue;
    }
    // a reset whose write failed: the values before it stand
    if (e.setting === '*' && e.change === 'not made') {
      if (beforeReset != null) {
        for (const [k, v] of beforeReset.recorded) recorded.set(k, v);
        for (const [k, v] of beforeReset.before) before.set(k, v);
        for (const [k, v] of beforeReset.lastChange) lastChange.set(k, v);
        beforeReset = null;
      }
      continue;
    }
    if (e.asked !== undefined) continue;
    // (a session's own change that failed: nothing of the stored values to undo, as its success, 'this session', is
    // not recorded either)
    if (e.change === 'not made' && e.session != null && e.scope !== EVERY_SESSION) continue;
    if (e.change === 'not made' || e.change === ALL_SESSIONS_NOT_MADE) {
      lastChange.delete(e.setting);
      const b = before.get(e.setting);
      if (b != null) { if (b.had) recorded.set(e.setting, b.value); else recorded.delete(e.setting); before.delete(e.setting); }
      continue;
    }
    // one setting's value removed (a module's setting reset, a leftover
    // pack.* removed with its module turned on, or moved to enabled.* by
    // the migration): back to no value
    if (!Object.prototype.hasOwnProperty.call(e, 'new') && typeof e.change === 'string' && (e.change === 'reset' || e.change.startsWith('removed with ') || e.change.startsWith('moved to '))) {
      before.set(e.setting, {had: recorded.has(e.setting), value: recorded.get(e.setting)});
      recorded.delete(e.setting);
      // (written before the file, as a change is: one whose write failed is said the same way, as a removal; one made
      // with a setting's change names it: setting that again removes it too)
      // (a module value's reset is a reset: `settings reset <setting>` redoes it while the file still holds the value)
      const parent = typeof e.change === 'string' ? /^removed with (.+) on$/.exec(e.change) : null;
      // (start's own line for a removal it saw in the file: nothing that may not have been made, as for its lines that carry new)
      if (e.by === 'start' && e.change === 'removed with an outside edit') lastChange.delete(e.setting);
      else {
        lastChange.set(e.setting, {at: typeof e.at === 'string' ? e.at : null, removal: true, reset: e.change === 'reset' && isModule(e.setting),
          parent: parent != null ? parent[1] : null});
      }
      continue;
    }
    // (start's line for a value that may not have been made, the file holding
    // none: it carries no new value, and is read as the value gone, so what it
    // said is settled and never said again)
    if (!Object.prototype.hasOwnProperty.call(e, 'new') && e.change === UNSURE) {
      before.set(e.setting, {had: recorded.has(e.setting), value: recorded.get(e.setting)});
      recorded.delete(e.setting);
      lastChange.delete(e.setting);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(e, 'new')) continue;
    if (e.change !== undefined && e.change !== OUTSIDE && e.change !== ALL_SESSIONS && e.change !== UNSURE) continue;
    before.set(e.setting, {had: recorded.has(e.setting), value: recorded.get(e.setting)});
    recorded.set(e.setting, typeof e.newSha256 === 'string' ? {[CUT]: e.newSha256} : e.new);
    // (a start's report comes after the file it saw: never a change that may not have been made)
    if (e.change === undefined || e.change === ALL_SESSIONS) lastChange.set(e.setting, {at: typeof e.at === 'string' ? e.at : null});
    else lastChange.delete(e.setting);
  }
  return {recorded, before, lastChange};
}

// -> Map(setting -> the value last recorded)
function recordedValues(where) {
  return replay(where).recorded;
}

// settings: readSettings(where) -> [{setting, old, new, loosened}]
function outsideEdits(where, settings) {
  const {recorded, before, lastChange} = replay(where);
  // the setting's last change, when the file holds exactly the value from before it -> {at}, or null
  const unsure = (name, now, valueBefore) => {
    const c = lastChange.get(name);
    const b = before.get(name);
    return c != null && b != null && sameValue(valueBefore(b), now) ? c : null;
  };
  const kept = settings.kept || {};
  const names = new Set([...recorded.keys(), ...Object.keys(settings.values), ...Object.keys(kept).filter(isModule)]);
  const out = [];
  for (const name of names) {
    if (isModule(name)) {
      // a module's setting: compared as stored (no value is no value), a cut
      // one by its hash; the runtime checks it at its next read, so no
      // loosening and no ceiling here
      const was = recorded.has(name) ? recorded.get(name) : undefined;
      const now = Object.prototype.hasOwnProperty.call(kept, name) ? kept[name] : undefined;
      if (sameValue(was, now)) continue;
      const u = unsure(name, now, (b) => (b.had ? b.value : undefined));
      out.push({setting: name, old: was != null && was[CUT] != null ? '(a long value)' : was, new: now, loosened: false, module: true,
        ...(u != null ? {unsure: u} : {})});
      continue;
    }
    if (entryOf(name) == null) continue;
    const was = recorded.has(name) ? recorded.get(name) : valueOf({values: {}}, name);
    const now = valueOf(settings, name);
    if (JSON.stringify(was) === JSON.stringify(now)) continue;
    const u = unsure(name, now, (b) => (b.had ? b.value : valueOf({values: {}}, name)));
    out.push({setting: name, old: was, new: now, loosened: loosens(name, was, now), ...(u != null ? {unsure: u} : {})});
  }
  return out;
}

// The line of a change that may not have been made, said whole, and what the client is told: the same, or its first
// sentence alone when both don't fit the notice cut. -> {line, notice}
function unsureLines({setting, value, was, at = null, tails = '', command = null, removal = false, reset = false, parent = null}, max = NOTICE_MAX) {
  const when = at != null ? ` at ${at}` : '';
  // a module value's reset: `settings reset <setting>` redoes it (resetModuleSetting removes each stored name given)
  if (reset) {
    const said = `${setting} is still ${value}; its reset${when} may not have been made${tails}.`;
    if (command == null) return {line: said, notice: said};
    const both = `${said} To reset it, run \`${command}\`.`;
    return {line: both, notice: [...both].length <= max ? both : said};
  }
  // a removal: the parent's change it came with, set again, removes it too (setSetting: an enabled.* set on removes
  // each leftover pack.* of its module that is off, whatever enabled.* held)
  const first = removal
    ? `${setting} is still ${value}; its removal${when}${parent != null ? `, with the change to ${parent},` : ''} may not have been made${tails}.`
    : `${setting} is ${value}; the change to ${was}${when} may not have been made${tails}.`;
  const second = removal ? (parent != null ? `Setting ${parent} again removes it too.` : null) : (command != null ? `To set it, run \`${command}\`.` : null);
  if (second == null) return {line: first, notice: first};
  const line = `${first} ${second}`;
  return {line, notice: [...line].length <= max ? line : first};
}

// The command that sets the change that may not have been made: ch-local's own setting by its shown value, which `set`
// reads back; a module's by its value when that is one plain word, else with none (`set` asks for it at a terminal).
function setCommand(where, e) {
  const {chLocal} = require('./command-line');
  if (!e.module) return chLocal(where, `settings set ${e.setting} ${shown(e.setting, e.old)}`);
  const v = e.old;
  const plain = (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && /^[A-Za-z0-9._:/@%+=,-]+$/.test(v))) && cutPoints(v) == null;
  // (each a literal, so the hint scan reads and parses both)
  return plain ? chLocal(where, `settings set ${e.setting} ${String(v)}`) : chLocal(where, `settings set ${e.setting}`);
}

// Reports each (say(line, notice): the line said, and what the client is told) and records it. refusal(setting, value) -> null, or
// the ceiling's refusal of a loosening ({message}): that edit is marked
// refused, for the caller to leave unapplied. A settings file that cannot
// be read is no report. -> the edits.
// A refused edit sets no value, so it is found again: said and recorded once
// per process (one start), again at the next start.
const refusedSaid = new Set();
function reportOutsideEdits(where, settings, {say, host = null, pid = null, refusal = () => null} = {}) {
  if (settings.error != null) return [];
  const edits = outsideEdits(where, settings);
  for (const e of edits) {
    const refused = e.loosened ? refusal(e.setting, e.new) : null;
    if (refused != null) e.refused = refused;
    const key = `${where.home}\0${e.setting}\0${JSON.stringify(e.new)}`;
    if (refused != null && refusedSaid.has(key)) continue;
    if (refused != null) refusedSaid.add(key);
    // (a module's value said as stored, cut past 64 characters; recorded cut,
    // with its hash, as any module value)
    const said = (v) => { if (!e.module) return shown(e.setting, v); if (v === undefined) return '(not set)'; const cut = cutPoints(v); return cut != null ? `${cut}…` : String(v); };
    // (the ceiling's refusal without its setting and value again: within the
    // runtime's notice cut -- the final pass on #134)
    const tails = `${e.loosened ? ' (this loosens a guarding setting)' : ''}` +
      (refused != null ? `; not applied: ${refused.code === 'SETTING_FORBIDDEN_BY_CEILING' ? 'its operator\'s ceiling forbids it' : refused.message.replace(/; nothing was changed$/, '')}` : '');
    // (one flag for what is said and what is recorded: a value recorded cut is said as before)
    const isUnsure = e.unsure != null && !(e.old != null && e.old[CUT] != null) && e.old !== '(a long value)';
    if (isUnsure) {
      const at = e.unsure.at != null ? require('./packs-command').localIso(e.unsure.at) : null;
      const {line, notice} = unsureLines({setting: e.setting, value: said(e.new), was: said(e.old), at, tails,
        removal: e.unsure.removal === true, reset: e.unsure.reset === true, parent: e.unsure.parent || null,
        command: e.unsure.reset === true ? require('./command-line').chLocal(where, `settings reset ${e.setting}`)
          : (e.unsure.removal === true || e.old === undefined ? null : setCommand(where, e))});
      say(line, notice);
    } else {
      const line = `${e.setting} was changed outside ch-local: ${said(e.old)} -> ${said(e.new)}${tails}`;
      say(line, line);
    }
    const values = e.module
      ? {...(e.old === undefined ? {} : historyValue('old', e.old)), ...(e.new === undefined ? {} : historyValue('new', e.new))}
      : {old: e.old, new: e.new};
    if (e.module && e.new === undefined && !isUnsure) {
      appendHistory(where, {by: 'start', setting: e.setting, ...values, change: 'removed with an outside edit'}, {host, pid});
      continue;
    }
    appendHistory(where, {by: 'start', setting: e.setting, ...values, change: refused != null ? REFUSED : (isUnsure ? UNSURE : OUTSIDE), ...(e.loosened ? {loosened: true} : {})}, {host, pid});
  }
  return edits;
}

module.exports = {outsideEdits, reportOutsideEdits, recordedValues, unsureLines, OUTSIDE, REFUSED, UNSURE, resetForTests: () => refusedSaid.clear()};
