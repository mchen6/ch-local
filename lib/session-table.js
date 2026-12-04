'use strict';
// ch-local daemon's session table (countinghouse's shared-runtime design,
// #236, section 6, "Where session state lives"). It is in memory only and
// never on disk. The runtime tells the daemon each session's resume hash and
// state, and the daemon hands the whole table back to a restarted runtime
// ('restore', before it listens).
//
// From the runtime, over the control channel, with no id:
//   {type: 'session-resume', session, hash}   SHA-256 of its newest resume token
//   {type: 'session-state', session, state}   B2's snapshot after each change
//   {type: 'session-gone', session}           it ended: its row goes
//   {type: 'decline', kind, at}               a declined form, kept 60 minutes
// To a new runtime:
//   {type: 'restore', sessions: [{session, resume, state}], declines: [{kind, at}], reset: [session]}
//   reset: the sessions a re-exec handoff took loosenings from, to be told
//
// The runtime refuses a whole restore over one bad row
// (countinghouse lib/session-transport/restore.js). So the table keeps only
// what that check accepts, by the same rules:
// - a session id is 32 lowercase hex, and a hash is 64;
// - a state is B2's exact shape (#252 rev 2);
// - a decline's kind is one of the runtime's (KINDS) or of a kind's shape,
//   its `at` a past epoch ms;
// - at most MAX_ROWS sessions and MAX_DECLINES declines.
// - a state may carry tighteningsLost: true (KEEPS), the session refused
//   for a tightening of its own the runtime could not keep; it is handed only
//   to a runtime whose ready names it (restoreReads), with tells saying the
//   table keeps it. To any other runtime that row is left out: its exact
//   keys would refuse the restore, and a row without the mark would resume
//   the session looser. It leaves the table there (that runtime never tells
//   it gone), with or without a resume hash, so a held-back row lasts at
//   most until the next restore to a runtime whose ready said what it reads
//   (from a handoff's seed, or from a restore whose reads were unknown, no
//   ready having come). The mark is read one way, an own property exactly
//   true, and is sticky: a later state told without it keeps it, and a bad
//   state leaves the marked row as it was.
// A full table never evicts a row and never refuses a session: a new
// session is served, its row not kept.
// A state told and not kept (the table full, or a state it refuses) is
// remembered (unkept): that session's later resume hash or state makes no
// row, since its runtime tells a state again only when it changes, and a row
// made then would restore it at the empty state, looser than it was (and
// unmarked, if it was refused). Its resume after a restart is refused, as
// for a dropped row. It is forgotten at the session's end and at the next
// restore (a new runtime never had it: what that one tells of it is whole).
// At most MAX_UNKEPT are remembered; past that the next restore hands no
// session at all and the table starts over (declines kept): any row might be
// one it forgot.
// Each runtime the daemon starts is a generation (nextGeneration(), called
// only as a runtime starts). A row carries the generation of the last state
// told of it: a state kept, or one a marked row refused (a new row, the
// generation it was made in; a resume alone stamps none, since the state it
// would vouch for is an earlier runtime's). Declines and what was not kept
// carry theirs too (a decline a replaced runtime tells, its own). A runtime
// that refuses its restore never had the rows earlier ones told, and never
// tells them gone: refused() drops those, and their resets; what it told is
// its own and stays. Its declines stay; the earlier ones stay too unless it
// judged the restore bad and was handed them (one of them may be what it
// refused; one told after the restore went out can't be). A restore forgets only earlier generations' traces: one
// built late, after the runtime began serving, finds the runtime's own there;
// and one of those that hands no session remembers the runtime's own rows as
// not kept. Only the current generation's traces count toward MAX_UNKEPT.
// A told message that fails is refused. A refused state drops that session's
// whole row, so a restart never restores it looser than it was. Only a
// session with a resume hash is restored: without one, nothing resumes it.
const MAX_ROWS = 256;
const MAX_DECLINES = 1024;
const MAX_UNKEPT = 4 * MAX_ROWS;   // past a full table, room for a burst
const MAX_STATE_BYTES = 64 * 1024;
// overrides: the two caps, one each (the runtime's rule since M5a, #438:
// no pack.* override; the shared vectors' restoreRows)
const MAX_OVERRIDES = 2;
// Two 30-minute windows: countinghouse's UserWindow.load (lib/settings-
// confirm.js LOAD_KEEP_MS) counts the declines of the window a lock was
// started in as well as the current one, since a lock runs 30 minutes from
// its third decline (declines at 0, 0 and 29 min lock until 59). Keeping only
// one window would hand a restart at 31 the last decline alone, and the lock
// would end 28 minutes early.
const DECLINE_KEEP_MS = 60 * 60 * 1000;
const SESSION_ID = /^[0-9a-f]{32}$/;
const RESUME = /^[0-9a-f]{64}$/;
// the runtime's confirmation kinds (countinghouse lib/settings-confirm.js):
// the two caps, a module turned on (enabled since M5b, pack before it: both
// taken, from L3, until L6 drops pack), and every module setting
// (module.<package>.<setting>, one kind: module)
const KINDS = ['maxOutputBytes', 'requestTimeout', 'pack', 'enabled', 'module'];
// a pack.* override as the pack form wrote it (the runtime's rule since M5a,
// #438: a handoff drops one of this shape; any other pack.* shape refuses
// the row)
const PACK = /^pack\.[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?$/;
const isPackName = (o) => o != null && typeof o.name === 'string' && o.name.startsWith('pack.');
const oldPackOverride = (o) => isObject(o) && keysAre(o, ['loosening', 'name', 'over', 'value', 'version']) && PACK.test(o.name) &&
  typeof o.value === 'boolean' && typeof o.loosening === 'boolean' && o.over === null && typeof o.version === 'string' && VERSION.test(o.version);
// A handoff keeps every kind as it was told, and ch-local never maps or drops
// one: a runtime before M5b takes pack as it is, and one with M5b
// (countinghouse #449) maps pack to enabled on restore, per row, and takes a
// kind it has none of out of its row (the Reviewer's rulings on #449 and
// #96). The table takes enabled from a runtime that sends it.
const CAPS = ['maxOutputBytes', 'requestTimeout'];
// a cap override's value within the settings tool's own bounds, as
// countinghouse's restore.js reads them from its lib/settings-tool.js
// ALLOWLIST (held to the shared vectors: test/restore-vectors.test.js)
const MIB = 1024 * 1024;
const CAP_BOUNDS = Object.freeze({maxOutputBytes: [MIB, 256 * MIB], requestTimeout: [5000, 120000]});
// a session's state before B2 has told one: the runtime's fresh one
const EMPTY_STATE = Object.freeze({overrides: Object.freeze([]), locks: Object.freeze([]), formsLeft: 3});

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const keysAre = (o, keys) => { const k = Object.keys(o).sort(); return k.length === keys.length && k.every((x, i) => x === keys[i]); };
const posInt = (v) => Number.isSafeInteger(v) && v > 0;

function overrideOk(o) {
  if (!isObject(o) || !keysAre(o, ['loosening', 'name', 'over', 'value', 'version']) || typeof o.loosening !== 'boolean') return false;
  if (CAPS.includes(o.name)) {
    const [lo, hi] = CAP_BOUNDS[o.name];
    return Number.isSafeInteger(o.value) && o.value >= lo && o.value <= hi && o.version === null && (o.loosening ? posInt(o.over) : o.over === null);
  }
  // (a pack.* override is no row's since M5a, #438: a handoff drops one,
  // seed; told by a runtime, it is refused like any unknown name)
  return false;
}

// A kind's shape (the runtime's restore.js): a letter, then letters and
// digits, at most 64. ch-local takes any kind of this shape in locks,
// unanswered and declines, and hands it on exactly as told: one it doesn't
// know is most likely one a newer runtime knows and enforces, and taking it
// out would lose a session's lock or decline. Dropping what it doesn't know
// is the runtime's job (the shared vectors' kindsDropped: the Reviewer's
// high review of #96). Anything else in a kind's place refuses the row.
const KIND_SHAPE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
// (every one of KINDS is of the shape: the shape alone decides)
const kindTaken = (k) => typeof k === 'string' && KIND_SHAPE.test(k);
// the optional state keys the table keeps (countinghouse
// lib/session-transport/row-keys.js; the shared vectors' restoreRows.lostMark)
const LOST_MARK = 'tighteningsLost';
const KEEPS = Object.freeze([LOST_MARK]);
// (an own property only: never one read through a prototype)
const marked = (st) => st != null && Object.prototype.hasOwnProperty.call(st, LOST_MARK) && st[LOST_MARK] === true;

function stateOk(told) {
  // the lost mark, if any, exactly true; the rest checked without it
  if (!isObject(told)) return false;
  let st = told;
  if (Object.prototype.hasOwnProperty.call(told, LOST_MARK)) {
    if (told[LOST_MARK] !== true) return false;
    const {[LOST_MARK]: mark, ...rest} = told;
    st = rest;
  }
  // exactly these keys, or these and `unanswered` (B's: the distinct kinds
  // with one unanswered form, each of a kind's shape; no other cap, as the
  // runtime's restore.js has none)
  if (!isObject(st) || !(keysAre(st, ['formsLeft', 'locks', 'overrides']) || keysAre(st, ['formsLeft', 'locks', 'overrides', 'unanswered']))) return false;
  if (st.unanswered !== undefined && !(Array.isArray(st.unanswered) &&
    st.unanswered.every(kindTaken) && new Set(st.unanswered).size === st.unanswered.length)) return false;
  if (!Array.isArray(st.overrides) || st.overrides.length > MAX_OVERRIDES || !st.overrides.every(overrideOk)) return false;
  if (new Set(st.overrides.map((o) => o.name)).size !== st.overrides.length) return false;
  if (!Array.isArray(st.locks) || !st.locks.every(kindTaken) || new Set(st.locks).size !== st.locks.length) return false;
  if (!Number.isInteger(st.formsLeft) || st.formsLeft < 0 || st.formsLeft > 3) return false;
  // as the runtime has it: a kind is locked or has one form unanswered,
  // never both; and a form left unanswered was a form spent
  if (st.unanswered !== undefined && (st.unanswered.some((k) => st.locks.includes(k)) || (st.unanswered.length > 0 && st.formsLeft >= 3))) return false;
  try { return Buffer.byteLength(JSON.stringify(told)) <= MAX_STATE_BYTES; } catch (e) { return false; }
}

function createSessionTable({now = () => Date.now(), warn = () => {}} = {}) {
  const rows = new Map();       // session id -> {resume, state, gen}
  let generation = 0;           // the runtime now telling (above)
  let declines = [];            // {kind, at, gen}, oldest first
  const reset = new Set();      // seeded sessions that lost loosenings, to be told once
  const unkept = new Map();     // session id -> gen: its told state was not kept (above)
  let forgot = null;            // the generation past MAX_UNKEPT: one may be forgotten
  let lastHanded = new Set();   // the declines the last restore handed
  // (quiet: the bound passed without its line, the next restore saying it)
  const notKept = (id, quiet = false) => {
    if (unkept.has(id)) { unkept.set(id, generation); return; }
    // (an earlier generation's trace counts for nothing once the generation
    // has moved: only the current runtime reaches the table, and it never
    // held those ids; the bound is the current runtime's own)
    if (unkept.size >= MAX_UNKEPT) for (const [k, g] of unkept) if (g !== generation) unkept.delete(k);
    if (unkept.size >= MAX_UNKEPT) { if (forgot == null && !quiet) warn(`more than ${MAX_UNKEPT} sessions' states were not kept; the next restart restores no session`); forgot = generation; return; }
    unkept.set(id, generation);
  };
  // (as handed: exactly {kind, at}, the runtime's shape)
  const handed = () => declines.map((d) => ({kind: d.kind, at: d.at}));
  const handOut = () => { lastHanded = new Set(declines); return handed(); };
  const prune = () => { const cut = now() - DECLINE_KEEP_MS; declines = declines.filter((d) => d.at >= cut); };
  const row = (id) => {
    if (rows.has(id)) return rows.get(id);
    if (rows.size >= MAX_ROWS) { warn(`the session table is full (${MAX_ROWS}); a new session is not kept`); return null; }
    const r = {resume: null, state: null, gen: generation};
    rows.set(id, r);
    return r;
  };
  const idOk = (m) => typeof m.session === 'string' && SESSION_ID.test(m.session);
  return {
    // one message from the runtime -> whether the table took it. gen: a
    // decline's generation when an earlier runtime, replaced, tells it (the
    // daemon's; the current generation otherwise, and for every other kind)
    told(m, opts) {
      if (m == null || typeof m.type !== 'string') return false;
      if (m.type === 'session-resume') {
        if (!idOk(m) || !keysAre(m, ['hash', 'session', 'type']) || typeof m.hash !== 'string' || !RESUME.test(m.hash)) return false;
        if (unkept.has(m.session)) return false;
        const r = row(m.session);
        if (r == null) return false;
        r.resume = m.hash;
        return true;
      }
      if (m.type === 'session-state') {
        if (!idOk(m)) return false;
        if (unkept.has(m.session)) return false;
        const state = m.state;
        if (!stateOk(state)) {
          // a marked row stays as it was: still refused, and a later state
          // keeps its mark (dropped, a fresh row would forget the refusal)
          const was = rows.get(m.session);
          if (was != null && marked(was.state)) {
            was.gen = generation;
            warn('a session\'s state is not one the runtime would restore; its row is kept as it was, refused');
            return false;
          }
          // the whole row goes: restored with no state, its tightenings and
          // locks would be lost on a resume that carries no replay. Without
          // it the resume is refused, and the shim replays only-tighter.
          rows.delete(m.session);
          reset.delete(m.session);
          notKept(m.session);
          warn('a session\'s state is not one the runtime would restore; its row is dropped');
          return false;
        }
        const r = row(m.session);
        if (r == null) { notKept(m.session); return false; }
        // the mark is sticky: once refused, a later state told without it
        // (one sent before the mark reached it, or a runtime that lost it)
        // never makes the row resumable at what it holds
        const kept = (marked(r.state) && !marked(state)) ? {...state, [LOST_MARK]: true} : state;
        // (the mark added back must still fit: past the state's bound the row
        // stays as it was, refused)
        if (kept !== state && !stateOk(kept)) { r.gen = generation; return false; }
        r.state = kept;
        r.gen = generation;
        return true;
      }
      if (m.type === 'session-gone') {
        if (!idOk(m)) return false;
        reset.delete(m.session);
        unkept.delete(m.session);
        return rows.delete(m.session);
      }
      if (m.type === 'decline') {
        if (!keysAre(m, ['at', 'kind', 'type']) || !kindTaken(m.kind)) return false;
        if (!Number.isSafeInteger(m.at) || m.at < 0 || m.at > now() + 60000) return false;
        const gen = opts != null && Number.isInteger(opts.gen) && opts.gen >= 1 && opts.gen < generation ? opts.gen : generation;
        declines.push({kind: m.kind, at: m.at, gen});
        prune();
        // past the cap, a decline of a kind ch-local doesn't know goes first
        // (the oldest), then the oldest an earlier runtime told before this
        // one, then the oldest of any kind: one a runtime may drop never
        // pushes out one that starts a lock (the medium on #96's high round,
        // 2), nor a replaced runtime's flood the current one's own; and the
        // one just told is never the one to go, unless every other is too
        while (declines.length > MAX_DECLINES) {
          const last = declines.length - 1;
          let i = declines.findIndex((d) => !KINDS.includes(d.kind));
          if (i < 0) i = declines.findIndex((d, j) => j < last && d.gen !== generation);
          declines.splice(i >= 0 ? i : 0, 1);
        }
        return true;
      }
      return false;
    },
    // the 'restore' a new runtime is handed (empty from a fresh daemon).
    // reads: the optional row keys that runtime's ready named (restoreReads;
    // a name the table doesn't keep is ignored), or null when no ready came
    // (unknown: held back, but kept); the next daemon's handoff takes KEEPS,
    // all the table keeps
    // sessions: false, the daemon's, when the rows can't be shown complete
    // (a runtime before this one still runs): handed no session, as past
    // MAX_UNKEPT
    restore(reads, {sessions: withSessions = true} = {}) {
      prune();
      // what was not kept is forgotten here: the runtime handed this never
      // had those sessions. Past MAX_UNKEPT, no row is handed (any might be
      // one forgotten), and none stays: that runtime never tells them gone
      // (a late restore, the runtime already serving, finds its own traces,
      // and its own overflow: those stay)
      for (const [id, g] of unkept) if (g !== generation) unkept.delete(id);
      const known = Array.isArray(reads);
      const marks = known && reads.includes(LOST_MARK);
      if (forgot != null || withSessions !== true) {
        if (forgot != null) warn('this restart restores no session: more states were not kept than the table remembers');
        if (forgot !== generation) forgot = null;
        // (built late, the runtime already serving: its own rows go too, and
        // their sessions run on in it; each is remembered as not kept, so a
        // later resume of it alone makes no row at the empty state)
        // (quiet: on a handoff no restart follows on this table; past the
        // bound the next restore here says it)
        for (const [session, r] of rows) if (r.gen === generation) notKept(session, true);
        rows.clear();
        reset.clear();
        return Object.assign({type: 'restore', sessions: [], declines: handOut(), reset: []}, marks ? {tells: [LOST_MARK]} : {});
      }
      const sessions = [];
      for (const [session, r] of rows) {
        // a runtime that can't read the mark never sees the row, and never
        // tells it gone: it leaves the table here, its reset with it (its
        // resume is refused either way, so nothing of it is needed later),
        // a row with no resume hash too. With the reads unknown it is held
        // back and kept.
        if (!marks && marked(r.state)) { if (known) { rows.delete(session); reset.delete(session); } continue; }
        if (r.resume == null) continue;
        sessions.push({session, resume: r.resume, state: r.state != null ? r.state : EMPTY_STATE});
      }
      // the sessions to tell their loosenings were reset (each a row's),
      // told to the first runtime handed them, never again
      const told = sessions.filter((r) => reset.has(r.session)).map((r) => r.session);
      reset.clear();
      return Object.assign({type: 'restore', sessions, declines: handOut(), reset: told}, marks ? {tells: [LOST_MARK]} : {});
    },
    // a handoff from the daemon this one replaced (C3b): each row and decline
    // goes through the same checks as a told one (a bad state drops its whole
    // row). Anyone of this user can start a daemon with a handoff of their
    // own, and a restored loosening skips its confirmation, so a handoff
    // never carries one (the Reviewer's ruling on #35, within section 6's
    // "nothing a same-user process could plant becomes a loosening"): a
    // confirmed loosening is dropped; tightenings, locks and forms left are
    // kept. Section 10 (L3): a pack.* override of the pack form's own shape is
    // handed on for the runtime to drop and tell, naming the packs (any other
    // pack.* shape refuses the row). Every kind is kept as it was told
    // (above).
    // -> {kept, loosened}: sessions kept, and of those, how many lost some
    // Only before the first runtime starts (generation 0, the daemon's start):
    // seeded later, the rows and declines would read as the current runtime's
    // own, and stay through its refusal
    seed(t) {
      if (generation !== 0 || t == null || !Array.isArray(t.sessions) || !Array.isArray(t.declines)) return {kept: 0, loosened: 0};
      let kept = 0;
      let loosened = 0;
      for (const r of t.sessions) {
        if (r == null || typeof r !== 'object') continue;
        if (!this.told({type: 'session-resume', session: r.session, hash: r.resume})) continue;
        let state = r.state;
        let lost = false;
        let stale = [];
        if (state != null && typeof state === 'object' && Array.isArray(state.overrides)) {
          // a pack.* override not of the pack form's own shape refuses the
          // row, as the runtime refuses it (the medium on 5b, 1)
          if (state.overrides.some((o) => isPackName(o) && !oldPackOverride(o))) { rows.delete(r.session); continue; }
          // a well-formed pack override is handed on as it is: the runtime
          // drops it at the restore and tells that session once, naming the
          // packs (#438: restore.js, session-state.js packsDropped; section
          // 10's sentence, the Reviewer's ruling on #90); the row is checked
          // here without it. (A copy by spread: every own key stays a key, a
          // "__proto__" one too, for the exact-keys check to refuse; never
          // Object.assign, which would make it the copy's prototype)
          stale = state.overrides.filter((o) => oldPackOverride(o));
          const tight = state.overrides.filter((o) => o != null && o.loosening !== true && !isPackName(o));
          lost = tight.length !== state.overrides.length - stale.length;
          state = {...state, overrides: tight};
        }
        if (state != null && !this.told({type: 'session-state', session: r.session, state})) continue;
        // its stale pack overrides go back in, for the runtime to drop and
        // tell (a confirmed loosening, a cap's, is the only one dropped here)
        if (stale.length > 0) rows.get(r.session).state = {...rows.get(r.session).state, overrides: [...rows.get(r.session).state.overrides, ...stale]};
        // (counted and marked only for a row kept: the medium on 5b, 8)
        if (lost) { loosened += 1; reset.add(r.session); }
        kept += 1;
      }
      for (const d of t.declines) if (d != null && typeof d === 'object') this.told({type: 'decline', kind: d.kind, at: d.at});
      return {kept, loosened};
    },
    // a runtime starts: what it tells from now on is its own (the daemon's
    // startRuntime, the one caller; a restore starts none)
    nextGeneration() { generation += 1; return generation; },
    // a restore the current runtime refused, with its code: the rows earlier
    // runtimes told would be stale forever, never told gone, so they go, with
    // their resets; its own stay, and what was not kept (restore() kept only
    // the current generation's). CONTROL_BAD_RESTORE (a row or decline it
    // won't take) drops the earlier generations' declines it was handed
    // too, or one it won't take would refuse every restart until it aged
    // out (one told after that restore went out is kept: it can't be what
    // it refused) (the code
    // doesn't say which it refused: a refused row drops them too, as on
    // main). Any other code, CONTROL_RESTORE_DONE (answered past its wait,
    // nothing judged) or one not known, keeps every decline: a lock's count,
    // never looser for one kept
    refused(code) {
      for (const [session, r] of rows) {
        if (r.gen !== generation) { rows.delete(session); reset.delete(session); }
      }
      if (code === 'CONTROL_BAD_RESTORE') declines = declines.filter((d) => d.gen === generation || !lastHanded.has(d));
    },
    // the declines a restore would hand, the table otherwise untouched (a
    // replaced runtime's answer: it takes declines it isn't handed as none)
    declines() { prune(); return handed(); },
    size: () => rows.size
  };
}

module.exports = {createSessionTable, MAX_ROWS, MAX_DECLINES, MAX_UNKEPT, MAX_STATE_BYTES, DECLINE_KEEP_MS, EMPTY_STATE, KEEPS};
