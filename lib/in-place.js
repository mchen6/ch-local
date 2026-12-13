'use strict';
// A running start applies a home's pack changes to its runtime (packs in
// place, part 2, plan Task B3): a pack added is loaded, one removed unloaded,
// one at another tree (an upgrade, a rollback, a changed part) reloaded; one
// at a time, in order, each with its notice, which the runtime shows once
// (countinghouse's notices). Every applied or failed change is appended to
// <home>/history.jsonl. What is loaded is kept in the run directory's
// run.json, which collection reads (lib/gc.js).
// From the module store (#413 L1a-2): each request is the runtime's module
// form, naming the pack's scenario by its package name and each module's
// store directory: load {name, dirs}, reload {names: [scenario], dirs},
// unload {name}. (The pack form is gone: countinghouse M6.)
// By module (#413 sections 5.2 and 9.8; L2a): what loads is each available
// top-level module (lib/availability.js), once, whichever packs record it;
// `loaded` is keyed by its package name. On/off, the ceiling and the
// credentials are by module (lib/module-seams.js, lib/module-credentials.js:
// L2b). A record of another release (an upgrade
// or a release rollback while this start runs) is judged by none of this
// start's pins: it keeps what it loaded, unloads what the record withdrew
// or moved back, and loads and reloads nothing.
const fs = require('node:fs');
const path = require('node:path');
const {readModulesRecord: readRecord} = require('./module-record');
const {removeHint, releaseOf, recordRelease, staleLine, sharedStaleLine, installLine, entryOf, holds} = require('./packs');
const {availability, short} = require('./availability');
const {readOwnRecord} = require('./own-record');
const {chLocal, fitNotice} = require('./command-line');
const {compareVersions} = require('./semver-order');
const {moduleSeams} = require('./module-seams');
const moduleCredentials = require('./module-credentials');
const heldBack = require('./held-back');
const {sentenceOf, whyFailed, loadFailed: loadFailedAtStart} = require('./start-failure');
const {writeAtomic} = require('./atomic');
const {readSettings, valueOf, runtimeValue, withSettingsLock, settingsLockBusy, loosens, shown} = require('./settings');

// A refusal of the settings lock at an apply -> {delay, next, said}: when to
// look again (null: not looked at again until the next watcher event), the
// back-off after that, and what the notice says (null: nothing of its own).
// Held (SETTINGS_BUSY): again in 250 ms, as often as it is held. A name being
// deleted on Windows (lockPending), or a genuine permission error, which
// answers the same: at the delay so far, doubling to 30 s, so one that never
// clears is never a loop; its words are the lock's own. Anything else is no
// lock refusal: start's words with its code, the same at every apply, so the
// notice is told once.
function recheckAfter(err, recheckMs) {
  if (err != null && err.code === 'SETTINGS_BUSY') return {delay: 250, next: 250, said: null};
  if (err != null && err.lockPending === true) return {delay: recheckMs, next: Math.min(recheckMs * 2, 30000), said: err.message};
  return {delay: null, next: recheckMs, said: `could not compare the settings with their history (${(err && err.code) || 'an error'})`};
}
const {ceilingFor, ceilingRefusal, startUnderCeiling, forbiddenBy} = require('./ceiling');
const {reportOutsideEdits} = require('./outside-edits');

// The settings a running runtime takes at once (countinghouse_settings'
// "now" ones); the rest apply at the next start.
const LIVE = ['maxOutputBytes', 'requestTimeout'];

const {appendHistory} = require('./history');
const {enforceAvailable} = require('./sandbox-support');
const {teller} = require('./control');
const {copyState} = require('./own-tree');
// whether two packs' module versions are the same: no reload between them
const sameModules = (a, b) => {
  const x = Object.entries(a || {}).sort(([m], [n]) => (m < n ? -1 : 1));
  const y = Object.entries(b || {}).sort(([m], [n]) => (m < n ? -1 : 1));
  return JSON.stringify(x) === JSON.stringify(y);
};
// Under a home upgraded or rolled back under this process (#413 section
// 9.8), the unloads no pins decide: a
// module removed from the record (or a callee of it no longer installed:
// the medium review of the high round, 1), no longer a pack's top-level
// module, turned off, refused by the ceiling, or without its credential;
// a caller goes with a callee unloaded for one of these.
// (an own module's reasons too: no pins decide them -- B-own-add)
const NO_PINS = ['removed', 'not installed', 'not top-level', 'off', 'ceiling', 'credential', 'changed', 'gone', 'sandbox', 'collision'];
// a unit's version as a notice says it: an own module's by its code's hash
const shownVersion = (p) => (p.own === true ? `(own, ${String(p.version).slice(0, 12)})` : p.version);
// the own module (its version a tree hash) in two closures whose code
// differs, or null
const TREE_VERSION = /^[0-9a-f]{64}$/;
// the own module of this closure whose entry was added again since `was` was
// loaded, its code the same, or null: what runs is loaded again all the same
// (its copy may have changed since, and a worker that started again run that)
const addedAgain = (was, p) => {
  for (const [m, at] of Object.entries(p.added || {})) {
    if (was.added != null && Object.prototype.hasOwnProperty.call(was.added, m) && was.added[m] !== at && was.modules != null && was.modules[m] === p.modules[m]) return m;
  }
  return null;
};
const ownCodeChanged = (a, b) => {
  for (const m of Object.keys(b || {})) {
    // (either side a tree: a callee moved between own and a pack too)
    if (a != null && Object.prototype.hasOwnProperty.call(a, m) && a[m] !== b[m] && (TREE_VERSION.test(String(b[m])) || TREE_VERSION.test(String(a[m])))) return m;
  }
  return null;
};
// the loaded-map entry of a unit
// a runtime's code as the held-back file and a notice may carry it
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
// (a runtime's code, said only when it is one: the reviewer's re-check of #236)
const codeShown = (reply) => (CODE.test(String(reply.code)) ? reply.code : 'failed');
// (an own module's version, a 64-hex tree, said short in a line)
const shortVersion = (v) => (/^[0-9a-f]{64}$/.test(String(v)) ? String(v).slice(0, 12) : v);
const entryFor = (p) => ({version: p.version, scenario: p.name, modules: p.modules, ...(p.own === true ? {own: true, added: p.added} : {})});

// state: {where, io, runDir, control, loaded: Map name ->
// {key, version, scenario}, say, host}. -> {apply() -> Promise}
// The runtime knows a pack by its scenario's package name (countinghouse
// #205), so every load, reload and unload names that; a removed pack's is
// kept in `loaded`, since packs.json no longer has it. The history and the
// notices name the pack.
// the runtime's cut of a notice (countinghouse lib/notices.js NOTICE_MAX)
const NOTICE_MAX = 200;
// how long one apply tries to write run.json before a load waits for the next one (a file another program has open for
// a moment); then it is applied again after 1 s, twice as long each time, 60 s at most
const RUN_WAIT_MS = 500;
const RECORD_FIRST_MS = 1000;
const RECORD_MAX_MS = 60 * 1000;
// (the failed tries in a row after which the sessions are told)
const UNREAD_TELL = 3;

// the line of a load held back as run.json can't be written, within the runtime's cut: a long path shortened in the
// middle (and a long name), never the code nor "trying again"
const inMiddle = (text, max) => {
  const t = [...text];
  if (t.length <= max) return text;
  const end = Math.ceil((max - 1) / 2);
  return `${t.slice(0, max - 1 - end).join('')}…${t.slice(t.length - end).join('')}`;
};
function notRecorded(name, file, err) {
  const line = (path_) => `${inMiddle(name, 60)}: the change is not applied here yet: ${path_} could not be written (${err != null && CODE.test(String(err.code)) ? err.code : 'unreadable'}); trying again`;
  return line(inMiddle(require('./command-line').displayText(file, Infinity), NOTICE_MAX - [...line('')].length));
}

function inPlace(state) {
  const {where, io, runDir, control, loaded, say: sayAlways, host} = state;
  // (the shim this session started with, as the record named it: a later one moves it. A start in a home already on another
  // release has said so, naming restart, and its sessions' shim is not the record's: that line stays the only one)
  const shimAtStart = state.record != null ? state.record.shim : null;
  const staleAtStart = recordRelease(state.record, io, where).state === 'stale';
  // set by close(): nothing more is applied, said, told or recorded (an
  // apply or a module-stopped already under way included: the medium on
  // #106's round 1, 2)
  let closed = false;
  const say = (text) => { if (!closed) sayAlways(text); };
  // the withdrawn modules this start has told the sessions about (start's
  // notices and the unloads here): never told twice
  const withdrawnTold = state.withdrawnTold instanceof Set ? state.withdrawnTold : new Set();
  // never silent (part 3, section 5): start's teller (lib/control.js), which
  // said what start found; on its own, said and told here
  const tellAlways = state.tell || (() => { const t = teller(say); t.attach(control); return t.tell; })();
  const tell = (text, o) => { if (!closed) tellAlways(text, o); };
  // (in shared mode a client's restart attaches to the same runtime, which
  // runs until 10 minutes after its last session: what applies "at the next
  // start" applies when it restarts, which `ch-local restart` asks for, the
  // sessions resuming -- A5)
  const shared = state.shared === true;
  const restartLine = () => require('./command-line').chLocal(where, 'restart');
  // (no "(your sessions resume)": a notice is cut at 200 characters, and
  // the restart command says it -- the reviewer's high on #147, M3)
  const restartTo = (what, now = false) => (shared ? `run \`${restartLine()}\` ${now ? 'now ' : ''}to ${what}` : `restart your client ${now ? 'now ' : ''}to ${what}`);
  const restartBare = () => (shared ? `run \`${restartLine()}\`` : 'restart your client');
  const nextStart = () => (shared ? `when the shared runtime restarts (\`${restartLine()}\`)` : 'at the next start');
  const earlierLine = () => (shared ? `run \`${restartLine()}\` now` : 'restart your client now');
  // (a loosening's notice hands the model no command: applying it stays the
  // user's own act -- the reviewer's high on #147, M5)
  const loosenedLater = () => (shared ? 'when the shared runtime restarts' : 'at the next start');
  // (in shared mode, start's stderr is the daemon's, which no client reads:
  // a line the user must act on goes out as a notice; per-session, said as
  // before -- L2)
  // (once: a line already told is said again, never told again -- the
  // reviewer's high on #147, N3)
  // (keyed by what it is about, with the text last told: a condition that
  // resolves forgets its key, so it is told again if it comes back -- the
  // medium on #147's last round, 3)
  const toldToAct = new Map();
  // (said once per key in either mode: in per-session mode it went to stderr at
  // every apply -- the reviewer's high review of #236, 5)
  const sayToAct = (text, key = text, about = null) => {
    if (toldToAct.get(key) === text) return;
    toldToAct.set(key, text);
    if (shared) tell(text, {about}); else say(text);
  };
  const resolvedToAct = (key) => toldToAct.delete(key);
  // (in shared mode a notice is cut at 200 characters: the command, at the
  // end, kept whole, the explanation before it cut -- M3)
  // (measured in code points, as the cut; a tail that leaves no room for an
  // explanation goes alone -- the medium on #147's last round, 8)
  const codePoints = (x) => [...x].length;
  const fitShared = (head, tail) => {
    if (!shared || codePoints(head) + codePoints(tail) <= NOTICE_MAX) return `${head}${tail}`;
    const room = NOTICE_MAX - codePoints(tail);
    return room >= 20 ? `${require('./command-line').terminalText(head, room)}${tail}` : tail.replace(/^[;:,]\s*/, '');
  };
  // (a change not applied in place may carry a loosening -- a pack turned
  // on, a setting loosened -- so in shared mode it names no command: the
  // model is never handed the restart that applies a loosening; business's
  // condition on #147. Per-session, as before)
  const notApplied = () => (shared ? 'it applies when the shared runtime restarts' : restartTo('apply it'));
  const loosenedText = (name, was, now, later) => `${name} loosened from ${shown(name, was)} to ${shown(name, now)}${later ? `, ${loosenedLater()}${typeof(later) === 'string' ? ` (${later})` : ''}` : ''}`;
  // the settings the runtime was started with (start's own reading), so a
  // change made before the watcher began is still applied
  let applied = state.settings != null ? state.settings : readSettings(where);
  // the runtime this start spawned: a pack change against another runtime
  // version waits for the next start (the review of ch-local #13)
  const runtimeAtSpawn = JSON.stringify(state.runtimeVersions || null);
  let runtimeSaid = false;
  let settingsSaid = null;
  let ceilingSaid = null;
  // what was told already, start's included: told once
  const notesSaid = state.told || new Set();
  const history = (entry) => { if (!closed) appendHistory(where, {by: 'start', ...entry}, {host, pid: io.pid}); };
  // the modules the runtime stopped for good in this start (module-stopped,
  // #413 section 7.3): module -> {code, version}, run.json's stopped, which
  // status shows. Never loaded again in this start unless the module's
  // active version changes; a fresh start begins with none, so each is tried
  // again then (the Reviewer on L2a: a transient crash never keeps it out).
  const stopped = new Map();
  // the record the last apply read, a stop's baseline when it cannot be read
  let lastRecord = state.record != null ? state.record : null;
  // a pack's modules this runtime could not load, at its start or while it
  // runs, and why: {code, module?, why?} (lib/start-failure.js), for status.
  // Each load the runtime refuses says its own reason; one that landed, or may
  // have (no answer), says none; one that never reached it, or that it refused
  // before loading anything, changes nothing.
  // Never one that is loaded: an update refused leaves the earlier one running.
  const notLoaded = new Map();
  // the closure the runtime was last asked to run, by top-level module
  // (start's plan, then each load and reload as it is sent): a stop is
  // recorded at that, so a module that crashes on a reload is never let
  // back in at the version it crashed on (the high review of L2a, 4)
  const askedAdded = new Map();   // and the own entries' addedAt it was asked with
  const asked = new Map([...loaded].map(([n, v]) => [n, v.modules || null]));
  // a request that never reached the runtime (refused busy, or not sent):
  // it was never asked to run the new closure, so what was asked before
  // stands. No answer, or a runtime gone, may follow a request it took and
  // runs: the new closure stands then, as after any other refusal (the
  // high review of L2a's medium round, 1)
  const NEVER_REACHED = ['CONTROL_BUSY', 'CONTROL_SEND_FAILED'];
  // a load the runtime refused: by a code of its own, never the channel's
  // (CONTROL_*: not answered, not taken now, or a passing condition)
  const refusedBy = (reply) => (reply.ok !== true && CODE.test(String(reply.code)) && !String(reply.code).startsWith('CONTROL_') ? reply.code : null);
  // (a load not answered may yet be done)
  const unanswered = (reply) => reply.ok !== true && ['CONTROL_NO_ANSWER', 'CONTROL_GONE'].includes(reply.code);
  // Whether THIS runtime answers with countinghouse's control codes (#627): what
  // its ready said (lib/control.js speaks), asked when its answer comes, never
  // what is installed on disk, which an upgrade changes under a runtime still
  // running. One that said none (8.0.0) answers CONTROL_FAILED for loaded
  // already, busy and refused alike, so its load answers are read as unconfirmed.
  const speaksCode = (code) => typeof control.speaks === 'function' && control.speaks(code);
  const speaksCodes = () => speaksCode('CONTROL_LOADED_ALREADY');
  // A load refused for a passing state of the runtime's (CONTROL_KEPT_UNKNOWN: it would keep a module that is between
  // runs, where it runs from not known for now), refused before anything loads: read as a load that reached nothing,
  // as a busy one is, and sent again shortly -- 1 s, doubling, KEPT_TRIES times, said only if it still can't -- never
  // as a refusal a restart won't fix, nor as one that may be running. Only where this runtime said it answers so.
  // (a load's answer, or a reload's: since countinghouse #665 a reload says what it kept too, and is refused so as a
  // load is -- its own retry below, by the units it names)
  const passing = (reply) => reply != null && reply.ok !== true && reply.code === 'CONTROL_KEPT_UNKNOWN' && speaksCode('CONTROL_KEPT_UNKNOWN');
  const reachedNothing = (reply, load = false) => reply != null && reply.ok !== true && (NEVER_REACHED.includes(reply.code) || (load && passing(reply)));
  // (refused before anything loads, by a runtime that says so with these codes)
  const changedNothing = (reply) => reply != null && reply.ok !== true && ['CONTROL_OPERATION_UNDER_WAY', 'CONTROL_STILL_UNLOADING'].includes(reply.code) && speaksCode(reply.code);
  // Whether a reload's answer says which versions run: done, or refused with nothing switched. Not CONTROL_FAILED from a
  // runtime that answers everything so, nor a code this ch-local doesn't know
  const saysWhatRuns = (reply) => reply.ok === true || reachedNothing(reply, true) || changedNothing(reply) || refusedBy(reply) != null
    || ['CONTROL_UNKNOWN', 'CONTROL_NOT_READY'].includes(reply.code) || (['CONTROL_FAILED', 'CONTROL_NOT_LOADED'].includes(reply.code) && speaksCode(reply.code));
  const KEPT_TRIES = 5;
  const KEPT_FIRST_MS = Number.isInteger(io.keptRetryMs) && io.keptRetryMs > 0 ? io.keptRetryMs : 1000;
  // (io.keptSchedule: a test's io only, as io.keptRetryMs is: it is handed each retry to run when it chooses)
  const keptLater = (fn, ms) => {
    if (typeof io.keptSchedule === 'function') return io.keptSchedule(fn, ms);
    const t = setTimeout(fn, ms);
    if (typeof t.unref === 'function') t.unref();
    return t;
  };
  // unit -> {plan: planKey of the load answered so, tries: those its own retry made, timer: its retry, pending or
  // null, gaveUp}: a try counts only when its own retry came due (a load another apply sends meanwhile, answered so
  // again, changes nothing); a unit whose tries are used up is not tried again for that plan
  const kept = new Map();
  // (a reload's retry, keyed by the units it names: dropped, its timer with it, once any other request naming one of
  // those units -- a load, an unload, a reload of another grouping -- reaches the runtime)
  const dropReloadRetries = (names, except = null) => {
    for (const [k, st] of [...kept]) {
      if (!k.startsWith('reload:') || k === except || !k.slice('reload:'.length).split(',').some((n) => names.includes(n))) continue;
      if (st.timer != null) clearTimeout(st.timer);
      kept.delete(k);
    }
  };
  // the units whose unload was sent and not answered: only an unload sent
  // again after one of those is done when answered CONTROL_NOT_LOADED (the
  // reviewer's high review of #236, 2); a first one refused so is a refusal
  const unloadUnanswered = new Set();
  // (an unload sent again after one not answered, answered not loaded: done only where the runtime said it speaks that code)
  // (and for a unit that may run, unrecorded: an unload sent to it answered
  // not loaded is done too -- the reviewer's re-check of #236, N1)
  const notLoadedIsDone = (reply, name) => reply.ok !== true && reply.code === 'CONTROL_NOT_LOADED' && speaksCode('CONTROL_NOT_LOADED')
    && (unloadUnanswered.has(name) || mayRun.has(name) || loadUnanswered.has(name));
  // What the runtime names a module by (#627): the directory it runs from, its
  // real path. Taken only as a directory this ch-local placed: the real path
  // of the store directory of that module at a version whose marker is there,
  // which gives the version from ch-local's own records, never the runtime's
  // (the reviewer's high review of #236, 1 and 4). -> the version, or null.
  // (two places: the module store, <store>/<name>/<version>, and the copies of
  // own modules, <own>/<name>/<tree>; each taken only where its marker is)
  const versionOfDir = (name, dir) => {
    if (typeof name !== 'string' || name === '' || typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
    const paths = require('./store-paths');
    const own = require('./own-tree');
    const inside = (root) => {
      let base;
      try { base = fs.realpathSync.native(path.join(root, ...name.split('/'))); } catch { return null; }
      const v = path.relative(base, dir);
      return v === '' || v.startsWith('..') || path.isAbsolute(v) || v.includes(path.sep) || v.includes('/') ? null : v;
    };
    const same = (d) => { try { return fs.realpathSync.native(d) === dir; } catch { return false; } };
    const v = inside(where.moduleStore);
    if (v != null) {
      try { paths.checkName(name, v); } catch { return null; }
      return paths.looksPlaced(where, name, v) && same(paths.versionDir(where, name, v)) ? v : null;
    }
    const t = where.own != null ? inside(where.own) : null;
    if (t == null || !/^[0-9a-f]{64}$/.test(t)) return null;
    // (its marker a file, as the store's is; and the copy the package of that name)
    try {
      if (!fs.lstatSync(own.markerOf(where, name, t)).isFile() || !same(own.copyDir(where, name, t))) return null;
      return JSON.parse(fs.readFileSync(path.join(own.copyDir(where, name, t), 'package.json'), 'utf8')).name === name ? t : null;
    } catch { return null; }
  };
  // loaded already: what runs of the unit, as the runtime's own records say it
  // ({name: dir}, bounded), each a directory this ch-local placed; anything
  // else is not knowing it. -> {name: version} as ch-local placed them, or null
  const heldVersions = (v) => {
    if (v == null || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length === 0 || Object.keys(v).length > 256) return null;
    const out = {};
    for (const [n, dir] of Object.entries(v)) { const ver = versionOfDir(n, dir); if (ver == null) return null; out[n] = ver; }
    return out;
  };
  // the loads said unconfirmed, each once per plan until it loads (a unit
  // whose plan changed, unconfirmed again, is said again: the medium on #236,
  // 6) -> name -> the plan it was said of
  const unconfirmedSaid = new Map();
  // the units the runtime may run that aren't in `loaded`: a load it answered
  // in a way ch-local can't vouch for (CONTROL_NOT_KNOWN, an ok whose kept or a
  // loaded-already whose directories it can't map, any unconfirmed answer).
  // With loadUnanswered, the unload walk sends each one no longer wanted an
  // unload, so a turn-off is never lost (the reviewer's re-check of #236, N1)
  const mayRun = new Set();
  // (a plan's modules and, for an own unit, when each own module of it was
  // added: both rebuilt at every read, so compared by value, sorted)
  const sorted = (o) => (o == null || typeof o !== 'object' ? null : Object.keys(o).sort().map((n) => [n, o[n]]));
  const planKey = (p) => JSON.stringify([sorted(p.modules), sorted(p.added)]);
  // M1 (#627's kept): each unit ch-local sent a load for (a holder a kept
  // answer names is taken only as a unit ch-local knows: knownUnit); the units
  // a load kept at another unit's code, not swapped again while that holds
  // and their plan is the one it was kept at (name -> {module, version,
  // holder, plan: planKey}), said once; and, per unit, each module its last
  // load kept (name -> Map(module -> {holder, version}))
  const askedUnit = new Map();
  const keptGuard = new Map();
  // name -> {callee, modules, plan}: a unit unloaded for its callee's changed code, what it ran with, and the plan it
  // was unloaded for; kept across applies until it loads, its plan changes, or it is no longer wanted
  const swappedOut = new Map();
  const keptSeen = new Map();
  // (a kept module: exactly {name, dir, heldBy})
  const keptShape = (k) => k != null && typeof k === 'object' && !Array.isArray(k) && Object.keys(k).sort().join(',') === 'dir,heldBy,name'
    && (k.heldBy === null || typeof k.heldBy === 'string');
  // a holder taken only as a unit this ch-local knows; any other, as none
  // (nothing the runtime names reaches a line unless ch-local named it first)
  const knownUnit = (h) => typeof h === 'string' && (loaded.has(h) || askedUnit.has(h) || planned.has(h) || loadUnanswered.has(h));
  // a kept list read once: each module's version from its dir, which must be
  // one this ch-local placed (one stat of each: the medium on #236, 9) -> the
  // list, or null where any entry isn't one it can read
  const keptVersions = (kept) => {
    if (!Array.isArray(kept) || kept.length > 256 || !kept.every(keptShape)) return null;
    const out = kept.map((k) => ({name: k.name, version: versionOfDir(k.name, k.dir), heldBy: knownUnit(k.heldBy) ? k.heldBy : null}));
    return out.every((k) => k.version != null) ? out : null;
  };
  // (a guard holds until a restart for a holder ch-local doesn't know, and for
  // a known one while it holds the module at that version)
  // (and only while the unit's plan is the one it was kept at: a later change
  // of it -- its own code, a callee's version, added again -- releases it, and
  // is applied, and said, as any change: the medium on #236, 5)
  const guardHolds = (name, p = null) => {
    const g = keptGuard.get(name);
    if (g == null) return false;
    const samePlan = p == null || g.plan === planKey(p);
    // (no holder known: until a restart; a known one, while it holds that version -- gone, or moved: released)
    // (a holder whose load is not answered yet: until its load is sent again and answered)
    if (samePlan && (g.holder == null || loadUnanswered.has(g.holder) || (loaded.has(g.holder) && (loaded.get(g.holder).modules || {})[g.module] === g.version))) return true;
    keptGuard.delete(name);
    keptSeen.delete(name);
    // (said again if it comes back: the medium on #236, 4)
    resolvedToAct(`kept:${name}`);
    return false;
  };
  // own modules whose load was not answered -> the code it was of: until one of
  // it is answered, what became of it is not known
  const loadUnanswered = new Map();
  // units whose load the runtime last refused -> {code, sentence, plan}, until
  // another load of it is answered; sentence: the runtime's own, read
  // (lib/start-failure.js); plan: what it was asked to load (planKey)
  const loadRefused = new Map();
  // run.json's ownSeen and ownAt (lib/own-applied.js): own.json as last
  // applied, whole, and which it was
  let ownSeen = null;
  let ownAt = null;
  // run.json's homeSeen (lib/home-applied.js): the home's files as last applied in full; unloadMissed: whether this
  // apply asked for an unload that wasn't answered yes
  let homeSeen = state.homeSeen != null ? state.homeSeen : null;
  let unloadMissed = false;
  // (the units that may have been unloaded: the last unload sent had no answer, and no request for them a yes since)
  const mayBeUnloaded = new Set();
  // (a loosening kept back as the settings are locked: looked at again)
  let loosenLater = false;
  // the settings whose last set wasn't answered yes: name -> {value: what the runtime last took}, or null where that
  // can't be told; rereadMissed: the same of the modules' settings. Kept until a later one is answered yes
  const setMissed = new Map();
  let rereadMissed = false;
  // the units of the start's own plan: the runtime does not say when it has
  // loaded them, and may yet refuse one, until a request of one is answered
  const planned = new Set(loaded.keys());
  const askOr = (name, reply, before, load = false) => {
    if (!reachedNothing(reply, load)) return;
    if (before === undefined) asked.delete(name); else asked.set(name, before);
  };

  // run.json's loaded: every module version this runtime holds
  // ({module: version}), which collection keeps (lib/gc.js collectStore)
  const RUN_TRIES = 50;
  let runTries = 0;
  let runRetry = null;
  // (a unit whose reload may have switched -- no answer, or a kept ch-local can't read -- recorded at the closure it
  // ran, as ever: the closure asked kept from collection too, until an answer about the unit settles it -- name ->
  // modules)
  const mayRunAt = new Map();
  // run.json's mayRun (lib/run-liveness.js heldBy): the versions of each load and reload the runtime is being asked,
  // written before it is (nameInRun, below), and of each one it hasn't answered, or not in a way that says what runs --
  // gone only with the write that records what became of it.
  // asking: name -> modules; mayBe: name -> [modules], while mayRun or loadUnanswered names the unit
  // reloadUnclear: name -> [modules], while what a reload did of the unit isn't known (a load's: mayBe)
  const asking = new Map();
  const mayBe = new Map();
  const reloadUnclear = new Map();
  const addClosures = (to, name, closures) => {
    const had = to.get(name) || [];
    for (const modules of closures) if (!had.some((h) => sameModules(h, modules))) had.push(modules);
    to.set(name, had);
  };
  // (each module of it, at a version not known)
  const notKnown = (modules) => Object.fromEntries(Object.keys(modules || {}).map((m) => [m, null]));
  // (an answer about the unit that says what runs: what an earlier reload may have left is settled)
  const reloadSettled = (name) => { mayRunAt.delete(name); reloadUnclear.delete(name); };
  const runFile = path.join(runDir, 'run.json');
  // a module two loaded packs hold at different versions keeps both (the
  // medium review of L1a-2, 5): run.json's value is then a list
  const versionsOf = (closures) => {
    const versions = {};
    for (const modules of closures) {
      for (const [m, ver] of Object.entries(modules || {})) {
        const had = versions[m];
        if (had === undefined) versions[m] = ver;
        else if (![].concat(had).includes(ver)) versions[m] = [].concat(had, ver);
      }
    }
    return versions;
  };
  const writeRunNow = () => {
    for (const name of [...mayBe.keys()]) if (!mayRun.has(name) && !loadUnanswered.has(name)) mayBe.delete(name);
    const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    const why = Object.fromEntries([...stopped].map(([m, s]) => [m, s.code]));
    // (an own module the runtime refused at its start: status says so)
    const refused = Object.fromEntries([...stopped].filter(([, s]) => s.refused === true).map(([m, s]) => [m, {code: s.code, tree: s.tree, ...s.sentence}]));
    writeAtomic(runFile, JSON.stringify({...run, loaded: versionsOf([...[...loaded.values()].map((v) => v.modules), ...[...mayRunAt.values()].flat()]),
      mayRun: versionsOf([asking, mayRunAt, reloadUnclear, mayBe].flatMap((of) => [...of.values()].flat())),
      stopped: why, refused, notLoaded: Object.fromEntries([...notLoaded].filter(([m]) => !loaded.has(m))), ownSeen, ownAt, homeSeen}) + '\n');
    runTries = 0;
  };
  const writeRun = () => {
    try { writeRunNow(); } catch (err) {
      // (the run directory is gone: start is ending)
      if (closed || err.code === 'ENOENT' || runRetry != null || runTries >= RUN_TRIES) return;
      // (Windows refuses a rename over a file another process is reading)
      runTries += 1;
      runRetry = setTimeout(() => { runRetry = null; writeRun(); }, 100);
      if (typeof runRetry.unref === 'function') runRetry.unref();
    }
  };
  // Before the runtime is asked to open what a load or reload names: run.json names it. Only what is new there is
  // written: a load whose every version the file names already never waits for a full disk. -> whether it may be sent.
  // One wait for a whole apply, however many loads it has
  let recordUntil = null;
  let recordError = null;
  const nameInRun = async (units) => {
    for (const p of units) asking.set(p.name, p.modules);
    for (;;) {
      try {
        const open = require('./run-liveness').openIn(JSON.parse(fs.readFileSync(runFile, 'utf8')));
        if (!units.every((p) => Object.entries(p.modules).every(([m, v]) => (open.get(m) || []).includes(v)))) writeRunNow();
        return true;
      } catch (err) { recordError = err; }
      if (recordUntil == null) recordUntil = performance.now() + RUN_WAIT_MS;
      if (closed || performance.now() >= recordUntil) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const p of units) asking.delete(p.name);
    return false;
  };
  // answered, and recorded at what became of it: no longer being asked
  const answered = (units) => { for (const p of units) asking.delete(p.name); writeRun(); };
  // whole: whether the last apply that came to the loads sent every one it had to; one held back as run.json can't be
  // written is applied again by itself, as long as it is wanted, and said once for each change (recordSaid: name -> plan)
  let whole = true;
  const heldForRecord = new Set();
  const recordSaid = new Map();
  let recordRetry = null;
  // (the last apply's files couldn't be told before it read them: applied again by itself once they can)
  let unstamped = false;
  let recordDelay = RECORD_FIRST_MS;
  // (io.recordSchedule: a test's io only, as io.keptSchedule is)
  const recordLater = (fn, ms) => {
    if (typeof io.recordSchedule === 'function') return io.recordSchedule(fn, ms);
    const t = setTimeout(fn, ms);
    if (typeof t.unref === 'function') t.unref();
    return t;
  };
  // the home's files the last apply couldn't read (one read and wrong is not among them: it decides, as ever), the
  // rollback's journal while one is there: read again by the same timer, each try of the files alone, the sessions told
  // at the third in a row that left one unread, each text once until all are read
  const unread = new Set();
  let homeSaid = null;
  let rollbackLine = null;
  let ownSaid = null;
  const homeUnread = (why, once = true) => {
    if (once && homeSaid === why) return;
    homeSaid = why;
    say(`the home cannot be read (${why}); nothing applied`);
  };
  let unreadBefore = new Set();
  let unreadTries = 0;
  const unreadTold = new Set();
  const canRead = (file) => {
    if (file === where.journal) return !fs.existsSync(file);
    try { fs.readFileSync(file); return true; } catch (err) { return err.code === 'ENOENT'; }
  };
  const stillUnread = () => {
    unreadTries += 1;
    if (rollbackLine != null) homeUnread(rollbackLine);
    if (unreadTries < UNREAD_TELL) return;
    const what = unread.has(where.journal) ? 'rollback' : 'records';
    if (unreadTold.has(what)) return;
    unreadTold.add(what);
    tell(what === 'rollback' ? `a rollback is not finished, so changes are not applied here yet: if it was interrupted, run \`${require('./command-line').chLocal(where, 'rollback')}\` again to finish it`
      : `ch-local can't read its records: changes may not apply here yet. It keeps trying; to be sure, ${shared ? `run \`${restartLine()}\`` : 'restart this client'}.`);
  };
  const holdForRecord = (p) => {
    whole = false;
    heldForRecord.add(p.name);
    if (closed || recordSaid.get(p.name) === planKey(p)) return;
    recordSaid.set(p.name, planKey(p));
    const text = notRecorded(short(p.name), runFile, recordError);
    if (shared) tell(text, {about: short(p.name)}); else say(text);
  };
  // the slots this runtime was started with, by module (lib/module-
  // credentials.js forStart: {variable, origin, source, digest, slot}); a
  // load or reload carries, for each module of its closure that has one, its
  // allowance naming that slot (#413 section 7.3, M4's credentials field), and
  // only a slot that still matches the store (applyStates decided the
  // module available)
  const identities = state.identities instanceof Map ? state.identities : new Map();
  // (optional parts whose start slot was dropped while running -- their credential removed or changed: loaded again
  // without one, never with the old slot: the Fable high on #250, 3)
  const slotGone = state.slotGone instanceof Set ? state.slotGone : (state.slotGone = new Set());
  const allowanceOf = (modules) => {
    const out = {};
    for (const m of modules) {
      const id = identities.get(m);
      // (the binding exactly as the start's file gave it, {slot, url, headers, tools} -- the runtime refuses a later entry
      // wider than the start's, and never takes a bare slot: an identity with none gives no key here, never a slot alone)
      if (id != null && !slotGone.has(m) && id.given != null && typeof id.given === 'object') out[m] = {[id.origin]: {[id.variable]: id.given}};
    }
    return out;
  };
  // unit -> the modules it was given a credential for, by the start or by a load or reload since: gone with its unload;
  // replaced at a reload answered yes, or at a load with none before it unanswered
  const keysGiven = new Map([...loaded].map(([name, v]) => [name, new Set(Object.keys(v.modules || {}).filter((m) => identities.has(m)))]));
  const heldWithKey = (name, m) => [...keysGiven].some(([n, keys]) => n !== name && keys.has(m) && (loaded.has(n) || mayRun.has(n) || loadUnanswered.has(n)));
  const giveKeys = (name, msg, modules) => keysGiven.set(name, new Set([...(keysGiven.get(name) || []),
    ...Object.keys(modules).filter((m) => Object.prototype.hasOwnProperty.call(msg.credentials || {}, m) || heldWithKey(name, m))]));
  // where a key goes is said once per module: start said it for what it
  // loaded; one loaded later is said here, when its key first goes with a
  // load or reload (the medium on the high round, 5)
  const sendsSaid = state.sendsSaid instanceof Set ? state.sendsSaid : new Set();
  const withAllowance = (msg, modules) => {
    const a = allowanceOf(modules);
    return Object.keys(a).length > 0 ? {...msg, credentials: a} : msg;
  };
  // said, and marked said, only once the runtime took the load or reload
  // (the Reviewer's round 3, 5: as an unload's notice)
  const sayWhereKeysGo = (msg) => {
    for (const m of Object.keys(msg.credentials || {})) {
      if (sendsSaid.has(m)) continue;
      sendsSaid.add(m);
      const id = identities.get(m);
      say(`sends ${id.variable} to ${id.origin} for ${short(m)}${id.source === 'gh' ? ' (your gh login\'s token, held in memory)' : ''}`);
    }
  };
  // one reload for several packs: every scenario named, every module's
  // directory given, one notice for all; each pack's history line as a
  // send's would be. The runtime switches them all or none. -> whether it did.
  const sendReload = async (list) => {
    const units = list.map(({p}) => p);
    if (!(await nameInRun(units))) { units.forEach(holdForRecord); return false; }
    try { return await sendRecordedReload(list); } finally { answered(units); }
  };
  const sendRecordedReload = async (list) => {
    const dirs = Object.assign({}, ...list.map(({p}) => p.dirs));
    const notice = list.map((r) => r.notice).join('; ');
    const before = new Map(list.map(({p}) => [p.name, asked.get(p.name)]));
    for (const {p} of list) asked.set(p.name, p.modules);
    const reloadMsg = withAllowance({type: 'reload', names: list.map(({p}) => p.name), dirs, notice: require('./command-line').fitHeld(notice, list.length === 1 ? short(list[0].p.name) : null)}, Object.keys(dirs));
    const keysBefore = new Map(list.map(({p}) => [p.name, keysGiven.get(p.name)]));
    for (const {p} of list) giveKeys(p.name, reloadMsg, p.modules);
    let reply = await control.request(reloadMsg);
    // (refused with nothing switched: no key went anywhere)
    if (reply.ok !== true && saysWhatRuns(reply)) for (const [name, keys] of keysBefore) keysGiven.set(name, keys);
    // (its CONTROL_KEPT_UNKNOWN retry, as a load's: by the units it names, and the plan of each)
    const retryKey = `reload:${list.map(({p}) => p.name).sort().join(',')}`;
    const retryPlan = JSON.stringify(list.map(({p}) => [p.name, planKey(p)]).sort());
    const reached = !(reply != null && reply.ok !== true && NEVER_REACHED.includes(reply.code));
    if (reached) dropReloadRetries(list.map(({p}) => p.name), retryKey);
    if (!passing(reply) && reached && kept.has(retryKey)) {
      const st = kept.get(retryKey);
      if (st.timer != null) clearTimeout(st.timer);
      kept.delete(retryKey);
    }
    // A reload's kept (countinghouse #665), read as a load's: what it found running outside the units it names and did
    // not switch, each by the directory it runs from -- one this ch-local placed, so a different directory reads as a
    // different version (versionOfDir), recorded at what runs. One it can't read is the same ambiguity as a reload
    // that got no answer -- it may have switched, or not -- so it is read as one, with that answer's handling and
    // words: recorded at what ran, not applied in place, a restart. A runtime that sends none (before #665) is read
    // as before.
    const keptRead = reply.ok === true && speaksCodes() && reply.kept !== undefined ? keptVersions(reply.kept) : null;
    // (and what it runs instead is at a version not known)
    const keptUnread = reply.ok === true && reply.kept !== undefined && keptRead == null;
    if (keptUnread) reply = {ok: false, code: 'CONTROL_NO_ANSWER', message: 'its kept could not be read, so the reload is read as one not answered'};
    // (a passing refusal reached nothing, as a load's: what was asked goes back to what ran)
    for (const {p} of list) askOr(p.name, reply, before.get(p.name), true);
    // (one that may have switched: the closure asked kept from collection beside the one it ran, until settled)
    if (unanswered(reply)) {
      for (const {p} of list) {
        addClosures(mayRunAt, p.name, [p.modules]);
        if (keptUnread) addClosures(reloadUnclear, p.name, [notKnown(p.modules)]);
      }
      writeRun();
    } else if (!saysWhatRuns(reply)) {
      for (const {p} of list) addClosures(reloadUnclear, p.name, [p.modules, notKnown(p.modules)]);
    }
    if (reply.ok === true) {
      sayWhereKeysGo(reloadMsg);
      resolvedToAct('reload');
      // (each runs with the keys this reload gave, and no other)
      for (const {p} of list) keysGiven.delete(p.name);
      for (const {p} of list) giveKeys(p.name, reloadMsg, p.modules);
      for (const {p, how, notice: own} of list) {
        // wanted again: a later refused unload of it is told again (3), and
        // an earlier "restart now" is resolved (the medium on round 3, 5)
        if (stuck.delete(p.name)) tell(`module ${short(p.name)} is served again as it should be; the earlier "${earlierLine()}" no longer applies`, {about: short(p.name)});
        loaded.set(p.name, entryFor(p));
        mayBeUnloaded.delete(p.name);
        planned.delete(p.name);
        // (settled: what an earlier unanswered reload may have run is no longer kept from collection)
        reloadSettled(p.name);
        history({module: p.name, change: how, notice: own});
      }
      // (each unit's kept modules recorded at what runs; a unit's kept line stands alone, as a load's -- the other
      // units' notices said as ever; one apply again for all of them, at most)
      const again = {again: false};
      // (a unit with a module kept at other code -- its line said now, said before, or its holder swapped next --
      // isn't "updated": its notice is not said)
      const keptHere = list.map(({p}) => keptRead != null && keptRead.some((k) => Object.prototype.hasOwnProperty.call(p.modules, k.name) && p.modules[k.name] !== k.version));
      for (const {p} of list) if (keptRead != null) keptAtOther(p, keptRead, again);
      writeRun();
      const rest = list.filter((_, i) => !keptHere[i]).map((r) => r.notice);
      if (rest.length === list.length) say(notice);
      else if (rest.length > 0) say(rest.join('; '));
      if (again.again) state.reapply();
      return true;
    }
    // (a passing state: sent again shortly by its own retry, nothing said or recorded until its last try, as a load's;
    // one answered busy or not sent meanwhile: quiet too, its retry kept armed)
    // (each such answer a try too: a runtime that stays busy ends the retry, as a passing state that stays does)
    if (reply.ok !== true && NEVER_REACHED.includes(reply.code) && kept.has(retryKey) && !kept.get(retryKey).gaveUp && kept.get(retryKey).plan === retryPlan) {
      const st = kept.get(retryKey);
      if (st.timer == null) st.tries += 1;
      if (st.tries < KEPT_TRIES) {
        if (st.timer == null && !closed) st.timer = keptLater(() => { st.timer = null; state.reapply(); }, KEPT_FIRST_MS * 2 ** Math.max(0, st.tries - 1));
        return false;
      }
      st.gaveUp = true;
    }
    if (passing(reply)) {
      let st = kept.get(retryKey);
      if (st == null || st.plan !== retryPlan) { if (st != null && st.timer != null) clearTimeout(st.timer); st = {plan: retryPlan, tries: 0, timer: null, gaveUp: false}; kept.set(retryKey, st); }
      if (!st.gaveUp && st.timer != null) return false;
      if (!st.gaveUp) st.tries += 1;
      if (!st.gaveUp && st.tries < KEPT_TRIES) {
        if (!closed) st.timer = keptLater(() => { st.timer = null; state.reapply(); }, KEPT_FIRST_MS * 2 ** (st.tries - 1));
        return false;
      }
      st.gaveUp = true;
    }
    for (const {p, how, notice: own} of list) history({module: p.name, change: how, notice: own, problem: `${codeShown(reply)}: ${reply.message || ''}`.slice(0, 300)});
    sayToAct(fitShared(notice, `: not applied in place (${codeShown(reply)}); ${notApplied()}`), 'reload');
    return false;
  };
  // M1: the modules a load kept at another unit's code, as the runtime says
  // what runs of each and who holds it (#627). Recorded at what runs, always.
  // A loaded holder: the first time, the next apply may swap it too; kept
  // again the same, T1's line, once, not swapped again while it holds it. A
  // holder whose load was never answered, one ch-local doesn't know, or none:
  // the neutral line, once, not swapped again until a restart (or, for the
  // unanswered one, until its state is known). Only ch-local's own sequences
  // can't reach these: a runtime holding code ch-local doesn't know of does.
  // (the line for a module kept with no holder ch-local knows: a holder outside
  // any unit, or one it never asked for -- the wording as approved for 1.1)
  const keptUnknownLine = (unit, module) => `${short(unit)} keeps its earlier code for now: ${short(module)} is still in use in the running runtime, so the change takes effect at the next start`;
  // (out: a reload of several units collects "again" and applies once, never once per unit)
  const keptAtOther = (p, kept, out = null) => {
    const stale = kept.filter((k) => Object.prototype.hasOwnProperty.call(p.modules, k.name) && p.modules[k.name] !== k.version);
    if (stale.length === 0) { keptSeen.delete(p.name); return false; }
    const modules = {...p.modules, ...Object.fromEntries(stale.map((k) => [k.name, k.version]))};
    loaded.set(p.name, {...loaded.get(p.name), modules, version: modules[p.name] != null ? modules[p.name] : p.version});
    // (a crash of what runs is recorded at what runs)
    asked.set(p.name, modules);
    let again = false;
    let said = false;
    // (each module compared with its own record of the last answer: the medium on #236, 1)
    const seenBefore = keptSeen.get(p.name);
    const seenNow = new Map();
    keptSeen.set(p.name, seenNow);
    const guard = (k, holder) => keptGuard.set(p.name, {module: k.name, version: k.version, holder, plan: planKey(p)});
    for (const k of stale) {
      const h = k.heldBy;
      // (a holder whose load was not answered: what it holds is not known
      // beyond this one module, so nothing is recorded of it. This unit stays
      // recorded at the code that runs, as the answer named it; the change
      // can't be made in place while that holder holds the old code -- a swap
      // would keep it again, and every apply would start with it -- so the
      // swap is not sent again until the next start, or until the holder's
      // state is known, and the neutral line is said once: the reviewer's
      // ruling on #236, (b))
      if (h != null && !loaded.has(h) && loadUnanswered.has(h)) {
        if (!keptGuard.has(p.name)) {
          guard(k, h);
          sayToAct(fitShared(keptUnknownLine(p.name, k.name), `; ${restartBare()}`), `kept:${p.name}`, short(p.name));
          said = true;
        }
        continue;
      }
      // (a holder known only where ch-local's own record has it holding this
      // module at this version; one that the runtime says holds it and ch-local's
      // record doesn't is a holder of code ch-local doesn't know of: the neutral
      // line, below. Else its guard would be released at once, as "moved", and
      // every apply would swap the unit again)
      if (h != null && loaded.has(h) && (loaded.get(h).modules || {})[k.name] === k.version) {
        const seen = seenBefore instanceof Map ? seenBefore.get(k.name) : null;
        seenNow.set(k.name, {holder: h, version: k.version});
        // (the first time, the next apply may swap the holder too; kept again: it won't be)
        if (seen == null || seen.holder !== h || seen.version !== k.version) { again = true; continue; }
        if (!keptGuard.has(p.name)) {
          guard(k, h);
          sayToAct(fitShared(`${short(p.name)} keeps its earlier code for now: ${short(k.name)} is also used by ${short(h)}, so the change takes effect at the next start`, `; ${restartBare()}`), `kept:${p.name}`, short(p.name));
          said = true;
        }
        continue;
      }
      if (!keptGuard.has(p.name)) {
        guard(k, null);
        sayToAct(fitShared(keptUnknownLine(p.name, k.name), `; ${restartBare()}`), `kept:${p.name}`, short(p.name));
        said = true;
      }
    }
    if (again && out != null) out.again = true;
    else if (again) state.reapply();
    return said;
  };
  // notice: its text, or {text, head} where the text ends in a command: a
  // failure line is then built on the head, never cutting the command (the
  // medium on #147's last round, 2); in shared mode a text's own is what comes
  // before its command, where the two don't fit together or it is the restart
  const send = async (change, p, msg, given) => {
    // (as the runtime tells it: within its notice cut, the command whole; the
    // history and stderr have it whole)
    const notice = typeof given === 'string' ? given : given.text;
    const before = asked.get(p.name);
    const addedBefore = askedAdded.get(p.name);
    // (a load sent while an earlier one is unanswered keeps that one's addedAt:
    // it may be the one that landed, and the earliest is what an adoption takes
    // -- the reviewer's re-check of #236, N3)
    if (msg.type === 'load') { asked.set(p.name, p.modules); if (!(loadUnanswered.has(p.name) && askedAdded.has(p.name))) askedAdded.set(p.name, p.added); askedUnit.set(p.name, p); }
    const alone = !mayRun.has(p.name) && !loadUnanswered.has(p.name);
    if (msg.type === 'load') giveKeys(p.name, msg, p.modules);
    let reply = await control.request({...msg, notice: require('./command-line').fitHeld(notice, short(p.name))});
    if (msg.type === 'load' && alone && reply.ok === true) { keysGiven.delete(p.name); giveKeys(p.name, msg, p.modules); }
    // (any other answer for the unit, an unload's included, that reached the runtime: its CONTROL_KEPT_UNKNOWN tries
    // start again from none. One that reached nothing -- busy, not sent -- leaves them as they are)
    // (a load or unload of a unit that reached the runtime: a reload's retry naming it is stale)
    if (!(reply != null && reply.ok !== true && NEVER_REACHED.includes(reply.code))) dropReloadRetries([p.name]);
    if (!(msg.type === 'load' && passing(reply)) && !(reply != null && reply.ok !== true && NEVER_REACHED.includes(reply.code)) && kept.has(p.name)) {
      const st = kept.get(p.name);
      if (st.timer != null) clearTimeout(st.timer);
      kept.delete(p.name);
    }
    // A load's refusal by a control code, read by the codes this runtime speaks
    // (#627): loaded already as asked is loaded (a load not answered that was
    // done); at another closure, recorded at what runs; CONTROL_FAILED a
    // refusal a restart won't fix; anything else, or any of them from a runtime
    // that doesn't speak the codes, unconfirmed (fail closed: never loaded).
    let loadIs = null;
    // (loaded already: what runs, as versions this ch-local placed)
    let held = null;
    if (msg.type === 'load' && reply.ok !== true && typeof reply.code === 'string' && reply.code.startsWith('CONTROL_') && !reachedNothing(reply, true) && !unanswered(reply)) {
      if (!speaksCodes()) loadIs = 'unconfirmed';
      else if (reply.code === 'CONTROL_LOADED_ALREADY') { held = heldVersions(reply.modules); loadIs = held == null ? 'unconfirmed' : sameModules(held, p.modules) ? 'adopted' : 'held'; }
      else if (reply.code === 'CONTROL_FAILED' && speaksCode('CONTROL_FAILED')) loadIs = 'refused';
      else loadIs = 'unconfirmed';
    }
    // (adopted: as an ok load -- at the addedAt the load that landed was sent
    // with, the earlier one, so a re-add made meanwhile is seen as one)
    if (loadIs === 'adopted') reply = {ok: true, adoptedAt: addedBefore};
    // (an unload sent again after one not answered: a runtime that speaks the
    // codes says CONTROL_NOT_LOADED where it was done -- done; one that doesn't
    // can't say it, and its refusal stays one)
    if (msg.type === 'unload' && notLoadedIsDone(reply, p.name)) reply = {ok: true};
    if (msg.type === 'unload') { if (unanswered(reply)) unloadUnanswered.add(p.name); else if (reply.ok === true) unloadUnanswered.delete(p.name); }
    if (msg.type === 'unload' && reply.ok !== true) unloadMissed = true;
    if (msg.type === 'unload' && unanswered(reply)) mayBeUnloaded.add(p.name);
    else if (reply.ok === true || loadIs === 'held') mayBeUnloaded.delete(p.name);
    // (a load answered ok with a kept that isn't one this ch-local can read: not
    // vouched for, so unconfirmed, never recorded at what was asked)
    // (and a kept from a runtime whose ready named no codes ch-local reads: not
    // vouched for either, never recorded as asked)
    const keptRead = msg.type === 'load' && reply.ok === true && speaksCodes() && reply.kept !== undefined ? keptVersions(reply.kept) : null;
    if (msg.type === 'load' && reply.ok === true && reply.kept !== undefined && keptRead == null) {
      reply = {ok: false, code: 'CONTROL_UNCONFIRMED', message: 'its kept could not be read'};
      loadIs = 'unconfirmed';
    }
    if (msg.type === 'load') askOr(p.name, reply, before, true);
    if (msg.type === 'load' && reachedNothing(reply, true)) askedAdded.set(p.name, addedBefore);
    if (msg.type === 'load') {
      loadsSent.add(p.name);
      // (only a request that reached the runtime: refused, or not answered,
      // where it may be serving; never CONTROL_BUSY or SEND_FAILED, which
      // left it unloaded: the reviewer's round 2 on #106, 3)
      if (reply.ok === true || reachedNothing(reply, true)) loadFailed.delete(p.name); else loadFailed.add(p.name);
      if (p.own !== true && !reachedNothing(reply, true)) {
        if (refusedBy(reply) != null || loadIs === 'refused') notLoaded.set(p.name, {code: reply.code, ...sentenceOf(reply.message)});
        else if (!changedNothing(reply)) notLoaded.delete(p.name);
        writeRun();
      }
      // (kept past an answer that says nothing new of it: it did not reach the runtime, or changed nothing there)
      if (refusedBy(reply) != null || loadIs === 'refused') loadRefused.set(p.name, {code: reply.code, sentence: sentenceOf(reply.message), plan: planKey(p)});
      else if (!reachedNothing(reply, true) && !changedNothing(reply)) loadRefused.delete(p.name);
      if (unanswered(reply)) loadUnanswered.set(p.name, p.version); else if (reply.ok === true || refusedBy(reply) != null) loadUnanswered.delete(p.name);
      if (reply.ok === true) unconfirmedSaid.delete(p.name);
      if (refusedBy(reply) != null || loadIs === 'refused') keysGiven.delete(p.name);
      // (what it runs is known now: loaded, held, or refused)
      if (reply.ok === true || loadIs === 'held' || loadIs === 'refused') mayRun.delete(p.name);
      else if (loadIs === 'unconfirmed') mayRun.add(p.name);
      // (one that doesn't say what runs: each module of it, at a version not known)
      if (unanswered(reply) || loadIs === 'unconfirmed') {
        addClosures(mayBe, p.name, [p.modules, ...(loadIs === 'unconfirmed' ? [notKnown(p.modules)] : [])]);
      }
    }
    if (loadIs === 'held') {
      // what runs is another closure: recorded at it, truthfully, and the next
      // apply swaps it to what was asked
      loaded.set(p.name, {...entryFor(p), version: held[p.name] != null ? held[p.name] : p.version, modules: held});
      // (a crash of what runs is recorded at what runs)
      asked.set(p.name, held);
      loadFailed.delete(p.name);
      loadUnanswered.delete(p.name);
      planned.delete(p.name);
      writeRun();
      history({module: p.name, change, notice, problem: 'CONTROL_LOADED_ALREADY: another closure runs; swapped at the next apply'});
      state.reapply();
      return;
    }
    if (loadIs === 'refused') {
      loadUnanswered.delete(p.name);
      history({module: p.name, change, notice, problem: `${reply.code}: ${reply.message || ''}`.slice(0, 300)});
      // (the runtime's reason can carry a module's names: cleaned and cut)
      const cl = require('./command-line');
      sayToAct(fitShared(`${short(p.name)} not loaded (${reply.code}): ${cl.terminalText(reply.message || '', 240)}`, `. A restart won't load it until that's fixed; \`${cl.chLocal(where, 'status')}\` shows its state.`), `pack:${p.name}`, short(p.name));
      return;
    }
    if (loadIs === 'unconfirmed') {
      history({module: p.name, change, notice, problem: `${codeShown(reply)}: ${reply.message || ''}`.slice(0, 300)});
      if (unconfirmedSaid.get(p.name) !== planKey(p)) {
        unconfirmedSaid.set(p.name, planKey(p));
        resolvedToAct(`pack:${p.name}`);
        sayToAct(fitShared(`${short(p.name)} not loaded in place: the running runtime didn't confirm the reload; restart to load it`, ` (${restartBare()})`), `pack:${p.name}`, short(p.name));
      }
      return;
    }
    if (reply.ok === true) {
      planned.delete(p.name);
      resolvedToAct(`pack:${p.name}`);
      // (and what was kept of it: its guard, its last kept answer, its line -- N4)
      // (an answer about the unit that landed: what an earlier unanswered reload may have run is settled)
      reloadSettled(p.name);
      if (msg.type === 'unload') { loaded.delete(p.name); keysGiven.delete(p.name); mayRun.delete(p.name); loadUnanswered.delete(p.name); keptGuard.delete(p.name); keptSeen.delete(p.name); resolvedToAct(`kept:${p.name}`); }
      else loaded.set(p.name, reply.adoptedAt !== undefined ? {...entryFor(p), ...(p.own === true ? {added: reply.adoptedAt} : {})} : entryFor(p));
      if (reply.adoptedAt !== undefined) askedAdded.set(p.name, reply.adoptedAt);
      // (adopted at an earlier add than the one asked: the next apply swaps it to the later one)
      if (reply.adoptedAt !== undefined && JSON.stringify(sorted(reply.adoptedAt)) !== JSON.stringify(sorted(p.added))) state.reapply();
      // (a load that kept a module at another unit's code: recorded at what
      // runs; a line said of it stands alone, never beside "added")
      const keptLine = keptRead != null ? keptAtOther(p, keptRead) : false;
      // a load: where its keys go is said now, and it is wanted again, so a
      // later refused unload of it is told again (the Reviewer's round 3, 3, 5)
      if (msg.type === 'load') {
        sayWhereKeysGo(msg);
        if (stuck.delete(p.name)) tell(`module ${short(p.name)} is served again as it should be; the earlier "${earlierLine()}" no longer applies`, {about: short(p.name)});
      }
      writeRun();
      history({module: p.name, change, notice});
      // a request's notice rides on it, and the runtime tells the sessions
      // (an unload's, those that listed it before it goes: B3 Task 6): said
      // here only, never told again (the high review of L2a, 7)
      if (!keptLine) say(notice);
      return;
    }
    // (a passing state: sent again shortly by its own retry, nothing said or recorded until its last try; from then on
    // read as a busy refusal is -- recorded and said each time a load of it is answered so -- never retried on its own)
    // (a load whose retries are under way answered busy, or not sent: quiet too, its retry kept armed)
    // (each such answer a try too, for its own plan: a runtime that stays busy ends the retry, as a reload's does)
    if (msg.type === 'load' && reply.ok !== true && NEVER_REACHED.includes(reply.code) && kept.has(p.name) && !kept.get(p.name).gaveUp && kept.get(p.name).plan === planKey(p)) {
      const st = kept.get(p.name);
      if (st.timer == null) st.tries += 1;
      if (st.tries < KEPT_TRIES) {
        if (st.timer == null && !closed) st.timer = keptLater(() => { st.timer = null; state.reapply(); }, KEPT_FIRST_MS * 2 ** Math.max(0, st.tries - 1));
        return;
      }
      st.gaveUp = true;
    }
    if (msg.type === 'load' && passing(reply)) {
      let st = kept.get(p.name);
      if (st == null || st.plan !== planKey(p)) { if (st != null && st.timer != null) clearTimeout(st.timer); st = {plan: planKey(p), tries: 0, timer: null, gaveUp: false}; kept.set(p.name, st); }
      if (!st.gaveUp && st.timer != null) return;
      if (!st.gaveUp) st.tries += 1;
      if (!st.gaveUp && st.tries < KEPT_TRIES) {
        if (!closed) st.timer = keptLater(() => { st.timer = null; state.reapply(); }, KEPT_FIRST_MS * 2 ** (st.tries - 1));
        return;
      }
      st.gaveUp = true;
    }
    history({module: p.name, change, notice, problem: `${codeShown(reply)}: ${reply.message || ''}`.slice(0, 300)});
    const failed = `: not applied in place (${codeShown(reply)}); ${notApplied()}`;
    const head = typeof given !== 'string' ? given.head
      : shared && (codePoints(given) + codePoints(failed) > NOTICE_MAX || given.includes(restartLine())) ? require('./command-line').beforeCommand(given) : given;
    sayToAct(fitShared(head, failed), `pack:${p.name}`, short(p.name));
  };
  // Part 3 while start runs: an edit made outside the tools is said and
  // recorded (under the settings lock, as at start), and what is applied is
  // bound by the operator's ceiling as start's values are: a cap or timeout
  // clamped, a pack turned on that it forbids left off; under a ceiling that
  // cannot be trusted, a change that loosens keeps the settings in effect.
  let recheck = null;
  let recheckMs = 250;   // (a held lock: 250 ms; a refusal that stays, Windows' genuine EPERM too: backing off to 30 s)
  let lockSaid = null;   // (the lock's own error, said in place of "another writer" when it is not SETTINGS_BUSY)
  // (each pack's clash notice as last said: said once per change)
  const clashSaid = new Map();
  // packs whose load the runtime refused or did not answer: whether a
  // restart loads one is not known, and an unanswered one may be serving, so
  // the held-back list does not name it (the medium on #106's round 1, 5)
  const loadFailed = new Set();
  // (the loads sent in this apply: a pack whose load failed and that was not
  // sent this time -- a clash, a frozen home, no longer available -- has its
  // own reason now, and the list names it again: round 2, 3)
  const loadsSent = new Set();
  // the credentials' states as last read (start's at first): a store that
  // could not be read (EBUSY, a racing add) decides nothing; the last good
  // states stand and it is read again shortly, so only a read that
  // succeeds and differs unloads (the Reviewer's high review of L5a, 3)
  // A last good state stands only for a module whose declaration is the
  // same as when it was read: one installed or changed since is not usable
  // until a read decides it (the medium on the high round, 2). A read that
  // keeps failing is tried again after 1 s, then 2, 4 ... up to 60 s (3).
  let lastCredentialStates = state.credentialStates instanceof Map ? state.credentialStates : null;
  const declKey = (d) => (d == null ? '' : `${d.problem || ''} ${d.variable} ${d.origin}`);
  let lastDecls = lastCredentialStates != null && state.credentialDecls instanceof Map
    ? new Map([...state.credentialDecls].map(([m, d]) => [m, declKey(d)])) : null;
  let credentialProblemSaid = null;
  let retryMs = 1000;
  let credentialRetry = null;
  let credentialsUnread = false;
  // own: own.json's modules as this apply read them, never read again here: one apply, one read
  const credentialStates = (record, own) => {
    const now = moduleCredentials.applyStates(where, record, identities, {shared, platform: io.platform, startStates: state.credentialStates, seen: state.credentialSeen, own});
    const decls = now.decls != null ? now.decls : moduleCredentials.declarations(where, record, own);
    credentialsUnread = now.unreadable != null;
    if (now.unreadable == null) {
      // a good read: a pending retry, armed with an old delay, goes (6)
      if (credentialRetry != null) { clearTimeout(credentialRetry); credentialRetry = null; }
      lastCredentialStates = now;
      lastDecls = new Map([...decls].map(([m, d]) => [m, declKey(d)]));
      credentialProblemSaid = null;
      retryMs = 1000;
      return now;
    }
    if (credentialProblemSaid !== now.unreadable) {
      credentialProblemSaid = now.unreadable;
      say(`the stored credentials could not be read (${now.unreadable}); what is loaded stays as it is, and they are read again shortly`);
    }
    // its own timer: the settings' 250 ms busy retry (recheck) never waits
    // behind it (the Reviewer's round 3, 4)
    if (credentialRetry == null) {
      credentialRetry = setTimeout(() => { credentialRetry = null; state.reapply(); }, retryMs);
      if (typeof credentialRetry.unref === 'function') credentialRetry.unref();
      retryMs = Math.min(retryMs * 2, 60000);
    }
    const out = new Map();
    for (const [m, d] of decls) {
      const kept = lastCredentialStates != null && lastDecls != null && lastDecls.get(m) === declKey(d) ? lastCredentialStates.get(m) : null;
      out.set(m, kept != null ? kept : {state: 'store-problem', reason: `the stored credentials are not used (${now.unreadable})`});
    }
    return out;
  };
  const bound = (given, record = null) => {
    const platform = io.platform || process.platform;
    const ceiling = ceilingFor(where, {platform, env: io.env});
    const settings = {...given, values: {...given.values}};
    let busy = false;
    // never waits on start's event loop: a writer holding the lock is
    // looked at again shortly (its change fires the watcher too)
    try {
      const edits = withSettingsLock(where, () => reportOutsideEdits(where, readSettings(where), {say: (line, notice) => tell(line, {fit: false, notice}), host, pid: io.pid, refusal: forbiddenBy(ceiling)}), {waitMs: 0});
      // (the lock taken: the back-off starts over, whatever the ceiling says next)
      recheckMs = 250;
      for (const e of edits) if (e.refused != null) settings.values[e.setting] = valueOf(applied, e.setting);
    } catch (err) {
      const after = recheckAfter(err, recheckMs);
      if (after.delay != null && recheck == null) {
        recheck = setTimeout(() => { recheck = null; state.reapply(); }, after.delay);
        if (typeof recheck.unref === 'function') recheck.unref();
        recheckMs = after.next;
      }
      lockSaid = after.said;
      // a lock held never turns the checks off: what loosens keeps what is in
      // effect until the history can be compared (the review of #18)
      busy = true;
    }
    if (busy || ceiling.state === 'untrusted') {
      // each loosening against what is in effect keeps what is in effect;
      // tightenings apply
      const kept = [];
      for (const name of new Set([...Object.keys(applied.values), ...Object.keys(settings.values)])) {
        if (!loosens(name, valueOf(applied, name), valueOf(settings, name))) continue;
        if (Object.prototype.hasOwnProperty.call(applied.values, name)) settings.values[name] = applied.values[name]; else delete settings.values[name];
        kept.push(name);
      }
      // the outcome first: a notice is cut at 200 characters
      const why = kept.length === 0 ? null : busy
        ? `${kept.join(', ')} not loosened yet, the values in effect kept: ${lockSaid != null ? lockSaid : 'the settings are being changed by another writer'}`
        : `${kept.join(', ')} not loosened, the values in effect kept: ${require('./ceiling').untrustedWhy(ceiling)}`;
      if (why != null && ceilingSaid !== why) tell(why, {fit: false});
      ceilingSaid = why;
      loosenLater = busy && kept.length > 0;
      return settings;
    }
    ceilingSaid = null;
    lockSaid = null;
    const bounded = startUnderCeiling(settings, ceiling, {where, forcedAudit: !enforceAvailable(where, platform)});
    const values = bounded.values;
    // (a pack or a module turned on in the file: section 8, by module)
    // (apply's own record, read once: the high review of #90, 10)
    const ceilingRecord = record;
    for (const name of Object.keys(values).filter((k) => /^(pack|enabled)\./.test(k))) {
      if (valueOf(applied, name) !== false || values[name] !== true) continue;
      const refusal = ceilingRefusal(ceiling, name, true, ceilingRecord);
      if (refusal == null) continue;
      values[name] = false;
      bounded.notes.push(`${name.replace(/^(pack|enabled)\./, '')} not loaded: ${refusal.message.replace(/; nothing was changed$/, '')}`);
    }
    for (const note of bounded.notes) if (!notesSaid.has(note)) { tell(note, {fit: false}); notesSaid.add(note); }
    return {...settings, values};
  };
  const apply = async () => {
    // (before any of them is read: one changed meanwhile is another)
    const stamps = require('./home-applied').homeStamps(where);
    let record;
    unread.clear();
    unloadMissed = false;
    loosenLater = false;
    unstamped = stamps == null;
    try { record = readRecord(where); } catch (err) {
      // (a rollback under way looks as one interrupted does: said only if it is still there at the next try)
      if (err.rollbackThere === true) { unread.add(where.journal); rollbackLine = err.message; return; }
      rollbackLine = null;
      if (err.code === 'RECORD_IO') unread.add(where.modulesRecord);
      homeUnread(err.message, unread.size > 0);
      return;
    }
    rollbackLine = null;
    homeSaid = null;
    lastRecord = record;
    let settings = readSettings(where);
    if (settings.unreadable === true) unread.add(where.settings);
    const settingsUsed = settings.error == null;
    if (settings.error != null) {
      // fail closed: the last good settings stand
      if (settingsSaid !== settings.error) { say(`${settings.error}; the settings in effect are kept`); settingsSaid = settings.error; }
      settings = applied;
    } else {
      settingsSaid = null;
      settings = bound(settings, record);
    }
    const runtimeChanged = state.runtimeVersions != null && JSON.stringify(record.runtime.versions) !== runtimeAtSpawn;
    // whose home this is (#413 section 9.8): one rule with start
    // (lib/packs.js recordRelease). A process the home was upgraded or
    // rolled back under is frozen: judged by none of its pins, nothing
    // loaded or reloaded, only what no pins decide applied. A record of
    // another release under the home's own ch-local is judged by these
    // pins, and "run ch-local install" said. A changed runtime loads and
    // reloads nothing either. Each said once, start's lines included.
    const ours = releaseOf(io);
    const whose = recordRelease(record, io, where);
    // the home upgraded or rolled back under this process
    const frozenByHome = whose.state === 'stale';
    const frozen = frozenByHome || runtimeChanged;
    // (given: what the client is told instead, when it isn't the line itself -- an optional part's notices)
    const once = (notice, change, about = null, given = null) => {
      if (notesSaid.has(notice)) return;
      notesSaid.add(notice);
      history({change, notice});
      tell(notice, given != null ? {about, notice: given} : {about});
    };
    if (frozenByHome) once(shared && !staleAtStart ? sharedStaleLine(whose.installed, whose.how, shimAtStart, record.shim, where) : staleLine(whose.installed, whose.how, where, shared), 'release changed');
    else if (whose.state === 'other') once(installLine(whose.ours, where, record, whose.fromHome), 'record of another release');
    if (runtimeChanged && !frozenByHome && !runtimeSaid) {
      runtimeSaid = true;
      // (the command once: M3)
      const notice = shared ? `a runtime update is installed: ${restartTo('use it')}` : `a runtime update applies ${nextStart()}: ${restartTo('use it and the packs installed with it')}`;
      history({change: 'runtime update', notice});
      sayToAct(notice);
    }
    // the operator's allowlist of packs (cached: ceilingFor): an unlisted pack
    // never loads, and one loaded before the list named it is unloaded
    const ceilingNow = ceilingFor(where, {platform: io.platform || process.platform, env: io.env});
    // what is wanted, by module (section 5.2); a credential not set leaves a
    // module out, as start's does
    // the user's own modules (B-own-add): an own.json that can't be read
    // wants none of them (those loaded are unloaded), said once; the sandbox
    // as this start runs it
    let ownRecord = null;
    let ownRead = false;
    // (before it is read: never later than what is)
    const readAt = require('./own-applied').stampOf(where);
    try {
      ownRecord = readOwnRecord(where);
      ownRead = true;
      // (a read that failed is said again the next time one does)
      if (ownSaid != null) { notesSaid.delete(ownSaid); ownSaid = null; }
    } catch (err) {
      if (err.code === 'OWN_RECORD_IO') unread.add(where.ownRecord);
      // (the record's problem cut before the command, which arrives whole)
      // (the record by its name: its problem is what must fit)
      const line = err.reason != null ? `your own modules are not loaded: ${err.reason.replace(where.ownRecord, require('node:path').basename(where.ownRecord))}; \`${chLocal(where, 'status')}\` shows them` : `your own modules are not loaded: ${err.message}`;
      once(line, 'own modules unreadable');
      ownSaid = err.code === 'OWN_RECORD_IO' ? line : null;
    }
    const credentialNow = credentialStates(record, ownRecord != null ? ownRecord.modules : {});
    const availableWith = (states, sandboxOk) => availability(where, record, {release: ours, pins: !frozenByHome,
      seams: Object.assign(moduleSeams({settings, ceiling: ceilingNow, record, where}), {credential: moduleCredentials.credentialSeam(states)}),
      // (the optional parts this start loaded without their credential: one added since is still not in this runtime,
      // so availability keeps it waived while a caller that loads still calls it optionally -- the medium's 1, round 3)
      own: {record: ownRecord, sandboxOk}, waivedAtStart: state.waivedAtStart instanceof Set ? state.waivedAtStart : null});
    const av = availableWith(credentialNow, state.ownSandboxOk === true);
    for (const [m, u] of av.shadowed) once(u.line, 'not loaded', short(m));
    // a module the runtime stopped for good is not loaded again in this
    // start unless what it would run has changed (section 7.3): a member of
    // its closure at another version than the runtime was asked to run, or
    // (never asked) its version another than the record named at the stop.
    // Only a record read successfully decides: no failed read, and no
    // rewrite that leaves the module as it was, lets it back in (the high
    // review of L2a's medium round, 7). run.json written once.
    let unstopped = false;
    for (const [m, st] of [...stopped]) {
      const unit = av.units.find((u) => u.name === m);
      // (no baseline at all: no record ever read, nothing asked: kept out for
      // the rest of this start; a fresh start tries it again: the medium
      // review of the high round, 3)
      const changed = unit != null && (st.modules != null ? !sameModules(unit.modules, st.modules)
        : st.known ? st.version == null || unit.version !== st.version : false);
      // (or one of the user's own, added again: what they confirmed is tried)
      if (changed || (unit != null && addedAgain(st, unit) != null)) { stopped.delete(m); unstopped = true; }
    }
    if (unstopped) writeRun();
    const load = av.units.filter((u) => !stopped.has(u.name));
    // an optional part this start loaded without its credential, its credential added since: still without it until
    // the next start, told once in business's words for each pack that loads, the restart kept whole (the pack's own
    // phrase: losesIn); under another release's record nothing new is judged, so nothing is told
    // (a unit this pass loads, or keeps loaded, with a part waived for no credential: the runtime runs that part without one,
    // as for a part start waived -- so its credential added later waits for a restart too, never unloading the pack: a pack
    // turned on after start included, the Fable high on #250, 2)
    if (!(state.waivedAtStart instanceof Set)) state.waivedAtStart = new Set();
    if (av.withoutCredential != null) {
      for (const u of load) {
        for (const p of Object.keys(u.modules)) {
          const now = credentialNow.get(p);
          if (av.withoutCredential.has(p) && now != null && (now.state === 'none' || now.state === 'gh-gave-none')) state.waivedAtStart.add(p);
        }
      }
    }
    if (!frozenByHome && state.waivedAtStart instanceof Set && av.withoutCredential != null) {
      for (const u of load) {
        for (const p of Object.keys(u.modules)) {
          const now = credentialNow.get(p);
          if (!state.waivedAtStart.has(p) || now == null || now.state !== 'new' || !av.withoutCredential.has(p)) continue;
          const loses = require('./availability').losesIn(av, u, p);
          if (loses == null) continue;
          const head = `${short(u.name)}: on; ${short(p)}'s credential was added after this start, so ${loses} until the next start`;
          once(require('./command-line').fitNotice(head, `: ${restartBare()}`), 'optional credential added', short(u.name));
        }
      }
    }
    // a pack this pass loads with an optional part waived (no credential, or a gh login that gave none): start's own
    // line, told once its load is answered (one start told already is never repeated), and for a gh login gh's own
    // reason, once for the part
    const tellWaived = (u) => {
      if (av.withoutCredential == null) return;
      for (const p of Object.keys(u.modules)) {
        const now = credentialNow.get(p);
        const w = av.withoutCredential.get(p);
        if (w == null || now == null || (now.state !== 'none' && now.state !== 'gh-gave-none')) continue;
        const loses = require('./availability').losesIn(av, u, p);
        if (loses == null) continue;
        const gh = w.state === 'gh-gave-none';
        const {optionalStartLine, optionalStartNotices} = require('./start');
        const {addCredentialNotice} = require('./command-line');
        const platform = io.platform || process.platform;
        once(optionalStartLine(short(u.name), short(p), loses, gh ? null : addCredentialNotice(where, record, short(p), platform, Infinity), gh), 'optional part without credential', short(u.name),
          gh ? null : optionalStartNotices(short(u.name), short(p), loses, addCredentialNotice(where, record, short(p), platform)));
        if (w.state === 'gh-gave-none') once(`${short(p)}: ${w.reason}`, 'optional part without credential', short(p));
      }
    };
    // a module not available is told once, with its reason (start's lines
    // included: never repeated); one turned off is the user's own doing, and
    // under another release's record nothing new is judged
    if (!frozenByHome) {
      for (const [m, u] of av.unavailable) {
        if (u.kind === 'off' || loaded.has(m) || notesSaid.has(u.line) || (u.kind === 'withdrawn' && withdrawnTold.has(m))) continue;
        notesSaid.add(u.line);
        if (u.kind === 'withdrawn') withdrawnTold.add(m);
        history({module: m, change: 'not loaded', notice: u.line, problem: u.reason});
        tell(u.line, {about: short(m)});
      }
    }
    const target = new Map(load.map((u) => [u.name, u]));
    // the unloads: each loaded top-level module no longer wanted, its reason
    // the notice (section 9.8); under another release's record only those no
    // pins decide (turned off, removed, the ceiling, the credential), and
    // what the record withdrew or moved back, with the modules that call it
    // (under a home upgraded or rolled back under this process)
    const inPacks = (m) => entryOf(record, m) != null;
    const inRecord = (m) => inPacks(m) || (ownRecord != null && holds(ownRecord.modules, m));
    const packOf = (m) => Object.keys(record.packs || {}).find((n) => record.packs[n] != null && holds(record.packs[n].modules, m)) || null;
    const withdrawnNow = new Set(frozenByHome && Array.isArray(record.withdrawn) ? record.withdrawn : []);
    // (and each unit that may run unrecorded -- a load not answered, or not
    // vouched for: N1 -- so turning it off or removing it is never lost)
    const mayRunNow = [...new Set([...mayRun, ...loadUnanswered.keys()])].filter((n) => !loaded.has(n));
    for (const name of [...loaded.keys(), ...mayRunNow]) {
      if (target.has(name) && !frozenByHome) continue;
      const mods = Object.keys((loaded.get(name) || {}).modules || {});
      if (frozenByHome) {
        // what the release just installed (or the rollback just made)
        // withdrew, or moved back (the medium review of the refinement, 9)
        const cause = whose.how === 'rolled back' ? 'the rollback just made' : 'the release just installed';
        const w = mods.find((m) => withdrawnNow.has(m));
        const low = w == null ? mods.find((m) => inPacks(m) && compareVersions(loaded.get(name).modules[m], record.modules[m].version) === 1) : null;
        const by = name === (w || low) ? '' : `; ${short(name)} calls it and is stopped with it`;
        if (w != null) {
          // as any withdrawn unload: retried, "restart now" if refused twice,
          // and told once (the high review of L2a, 2)
          withdrawnTold.add(w);
          await unloadWithdrawn(name, null, `module ${short(w)} was withdrawn in ${cause} and is no longer served${by}`, {about: w, release: cause});
          continue;
        }
        if (low != null) { await send('moved back', {name}, {type: 'unload', name}, (shared ? {text: `${short(low)} was moved back to ${record.modules[low].version} by ${cause}${by}; stopped until \`${restartLine()}\` is run`, head: `${short(low)} was moved back to ${record.modules[low].version} by ${cause}${by}`} : `${short(low)} was moved back to ${record.modules[low].version} by ${cause}; it is stopped here until this client restarts${by}`)); continue; }
        if (target.has(name)) continue;
      }
      const u = av.unavailable.get(name);
      // the unload's notice tells why; its line is never told again once it
      // is no longer loaded (the medium review of the high round, 2)
      if (u != null) notesSaid.add(u.line);
      // installed still, but no pack's top-level module any more: never
      // said to be removed (the high review of L2a, 6)
      const kind = !inRecord(name) ? 'removed' : u == null ? 'not top-level' : u.kind;
      // (no longer a pack's top-level module is a pack removed: no pins
      // decide it either; the medium review of the high round, 4; nor does a
      // callee lost to one of these: the high review of its medium round, 6)
      if (frozenByHome && !NO_PINS.includes(kind) && !(kind === 'calls' && u != null && NO_PINS.includes(u.root))) continue;
      if (kind === 'not top-level') { await send('not top-level', {name}, {type: 'unload', name}, `${short(name)} unloaded: it is no longer a pack's top-level module`); continue; }
      if (kind === 'withdrawn') { withdrawnTold.add(name); await unloadWithdrawn(name, packOf(name)); continue; }
      if (kind === 'removed') { await send('removed', {name}, {type: 'unload', name}, `${short(name)} removed`); continue; }
      // reason: what the runtime needs to tell every session its own text
      // (#449's moduleMessages: id 9 "off", id 10 "calls" with because);
      // only the reasons the vectors pin are sent. The ceiling sends none:
      // the module may still be turned on, so the runtime tells this notice,
      // which says why it can't simply be turned back on (the Reviewer on
      // A-reason)
      if (kind === 'off') { await send('turned off', {name}, {type: 'unload', name, reason: 'off'}, `${short(name)} turned off`); continue; }
      if (kind === 'ceiling') { await send('turned off', {name}, {type: 'unload', name}, `${short(name)} turned off: the operator's settings don't allow it`); continue; }
      // a credential's, its own or a callee's (its state's own reason:
      // the /code-review medium on L5a, 5): retried and told, never left
      // serving silently (the Fable pass, F4)
      if (kind === 'credential' || (kind === 'calls' && u != null && u.root === 'credential')) {
        const notice = `${short(name)} unloaded: ${u.reason}`;
        await unloadOrTell(name, notice, 'credential', `${short(name)} could not be stopped in place after a credential was removed or changed: ${restartTo('stop it', true)}`, {sayIt: true});
        continue;
      }
      // a caller kept from loading only by a module it calls that is turned
      // off: the runtime tells its line with the way back (availability's
      // becauseOff: a direct callee, the only blocker)
      const why = kind === 'calls' && u != null && u.becauseOff != null ? {reason: 'calls', because: u.becauseOff} : {};
      // (a callee turned off said directly, its way back at the end: the
      // nested reason would not fit the notice cut with "turned off" kept --
      // the closing pass's second medium)
      const said = why.because != null
        ? `${short(name)} unloaded: it calls ${short(why.because)}, which is turned off: \`${chLocal(where, `settings set enabled.${why.because} on`)}\``
        : `${short(name)} unloaded: ${u.reason}`;
      await send('not available', {name}, {type: 'unload', name, ...why}, said);
    }
    // a setting the runtime takes at once is sent; any other waits for the
    // next start, and is said so
    for (const name of LIVE) {
      const was = valueOf(applied, name);
      const now = valueOf(settings, name);
      if (was === now) continue;
      // in the runtime's unit (requestTimeout: seconds), as start passes it
      const reply = await control.request({type: 'set', name, value: runtimeValue(name, now)});
      const took = unanswered(reply) ? null : setMissed.has(name) ? setMissed.get(name) : {value: was};
      // (refused, and back at what it last took: nothing missed)
      if (reply.ok === true || (took != null && took.value === now)) setMissed.delete(name); else setMissed.set(name, took);
      // a loosening is told to the client as well (part 3, section 5); the
      // history holds what was said
      const loosening = loosens(name, was, now);
      const notice = loosening ? loosenedText(name, was, now, reply.ok === true ? false : (reply.code || 'not applied now'))
        : reply.ok === true ? `${name} set to ${shown(name, now)}` : `${name} set to ${shown(name, now)}: applies ${nextStart()} (${reply.code || 'not applied now'})`;
      history({setting: name, change: 'set', notice, ...(reply.ok === true ? {} : {problem: codeShown(reply)})});
      // (a setting applied is said; only one left for a restart needs action: N3)
      if (loosening || reply.ok === true) resolvedToAct(`set:${name}`);
      if (loosening) tell(notice, {fit: false}); else if (reply.ok === true) say(notice); else sayToAct(notice, `set:${name}`, name);
    }
    // a module's settings changed (module.*, kept names: #413 section 4.3):
    // the runtime reads them again and applies each it accepts (its own
    // refusal is its notice and history line); one it could not take is
    // said, and applies at the next load
    const moduleText = (s) => JSON.stringify(Object.entries((s && s.kept) || {}).filter(([n]) => n.startsWith('module.')).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (moduleText(applied) !== moduleText(settings)) {
      const reply = await control.request({type: 'reread', what: 'module-settings'});
      rereadMissed = reply.ok !== true;
      if (reply.ok !== true) {
        const notice = `a module's settings changed: not applied in place (${codeShown(reply)}); they apply at the module's next load`;
        history({setting: 'module.*', change: 'reread', notice, problem: codeShown(reply)});
        say(notice);
      }
    }
    // (and extraCaCerts: the runtime took its TLS trust when it started -- lib/extra-ca.js childEnv -- so a change
    // applies at its next start, said so)
    for (const name of ['moduleSandbox', 'autoUpgrade', 'extraCaCerts']) {
      const was = valueOf(applied, name);
      const now = valueOf(settings, name);
      if (was === now) continue;
      // (a loosening told ends the pending change said before it, so a later one back is said again; the runtime cuts
      // every notice at 200, and a value may be a long path: the "when it applies" tail kept whole, the head cut)
      if (loosens(name, was, now)) {
        resolvedToAct(`set:${name}`);
        const head = loosenedText(name, was, now, false);
        const tail = `, ${loosenedLater()}`;
        const room = NOTICE_MAX - codePoints(tail);
        tell(codePoints(head) + codePoints(tail) <= NOTICE_MAX ? `${head}${tail}` : `${require('./command-line').terminalText(head, room)}${tail}`, {fit: false});
      }
      else sayToAct(`${name} set to ${shown(name, now)}: applies ${nextStart()}`, `set:${name}`, name);
    }
    applied = settings;
    // The reloads in ONE request naming every loaded pack whose modules
    // changed: a part two loaded packs share moves only with both named
    // (countinghouse's PART_VERSION_CONFLICT; the vectors' "a reload of two
    // names that share a part": #83's high review, 1). It goes before any
    // new pack loads, so one that shares a part at its new version meets it
    // there (the medium review of #83's fixes, 4). Packs that share a moved
    // module go together or not at all: one that cannot be reloaded in
    // place keeps the others of its group back too, each said (5).
    const reloads = [];
    const loads = [];
    // an own module whose code changed (its tree; its package version may
    // not), or a module that changed between own and a pack's: unloaded,
    // then loaded -- the runtime's reload switches a module only when its
    // version changes (B-own-add)
    const swaps = [];
    // a loaded unit whose optional part had its start slot and lost its credential while running (removed or changed):
    // unloaded, then loaded again without that part's credential, so it stays up, the part waived (the Fable high on #250, 3)
    const slotDropped = new Map();
    for (const p of load) {
      const was = loaded.get(p.name);
      const drop = (was == null || frozen || av.withoutCredential == null) ? [] : Object.keys(p.modules).filter((m) => av.withoutCredential.has(m)
        && identities.has(m) && !slotGone.has(m) && credentialNow.get(m) != null && (credentialNow.get(m).state === 'removed' || credentialNow.get(m).state === 'changed'));
      if (drop.length > 0) {
        for (const m of drop) slotGone.add(m);
        slotDropped.set(p.name, {part: drop[0], how: credentialNow.get(drop[0]).state});
        swaps.push(p);
        continue;
      }
      // (kept at another unit's code: not swapped again while that holds it)
      if (was != null && guardHolds(p.name, p)) continue;
      if (was != null && sameModules(was.modules, p.modules) && (was.own === true) === (p.own === true) && addedAgain(was, p) == null) continue;
      if (frozen) continue;   // the next start loads it, with its release and runtime
      if (was == null) { loads.push(p); continue; }
      // (or one whose closure holds an own module whose code changed: an own
      // caller is never left calling its callee's old code -- the
      // reviewer's high on #113, 5)
      if (((was.own === true || p.own === true) && ((was.own === true) !== (p.own === true) || was.modules[p.name] !== p.modules[p.name])) || ownCodeChanged(was.modules, p.modules) != null || addedAgain(was, p) != null) { swaps.push(p); continue; }
      if (p.own === true) { reloads.push({p, was, how: 'updated', notice: `${p.short} updated ${shownVersion(p)}`}); continue; }
      const order = compareVersions(p.version, was.version);
      const how = order === 1 ? 'upgraded' : order === -1 ? 'rolled back' : 'updated';
      reloads.push({p, was, how, notice: `${p.short} ${how} ${was.version} → ${p.version}`});
    }
    // callers out first (one no other swapped unit's closure holds), then
    // back in callees first
    const order = [];
    for (const left = [...swaps]; left.length > 0;) {
      const i = left.findIndex((p) => !left.some((q) => q !== p && Object.prototype.hasOwnProperty.call(q.modules, p.name)));
      order.push(left.splice(i === -1 ? 0 : i, 1)[0]);
    }
    // (what each is loaded again with is in run.json before any is unloaded: all of them or none, as one may call
    // another, the old code going on until it can be. One whose credential is gone is unloaded whatever the disk says)
    whole = true;
    heldForRecord.clear();
    const plain = order.filter((p) => !slotDropped.has(p.name));
    for (const p of order) if (slotDropped.has(p.name)) asking.set(p.name, p.modules);
    if (plain.length > 0 && !(await nameInRun(plain))) { plain.forEach(holdForRecord); order.splice(0, order.length, ...order.filter((p) => slotDropped.has(p.name))); }
    for (const p of order) {
      const was = loaded.get(p.name);
      const callee = was != null && was.modules[p.name] === p.modules[p.name] ? ownCodeChanged(was.modules, p.modules) : null;
      const again = callee == null && was != null && was.modules[p.name] === p.modules[p.name] ? addedAgain(was, p) : null;
      const dropped = slotDropped.get(p.name);
      // (business's words, 11-30: what the user loses and keeps first; a changed key binds at the next start, its restart whole)
      const losesNow = dropped != null ? require('./availability').losesIn(av, p, dropped.part) : null;
      const droppedLine = dropped == null ? null : dropped.how === 'removed'
        ? `${p.short}: ${short(dropped.part)}'s credential was removed${losesNow != null ? `, so ${losesNow} from now on` : ''}; the pack goes on working without it`
        : require('./command-line').fitNotice(`${p.short}: ${short(dropped.part)}'s credential was changed${losesNow != null ? `, so ${losesNow}` : ''} until the next start`, `: ${restartBare()}`);
      await send('replaced', {name: p.name}, {type: 'unload', name: p.name}, dropped != null
        ? droppedLine
        : callee != null
        ? `${p.short} unloaded: the code of ${short(callee)}, which it calls, changed; loading it again`
        : again === p.name ? `${p.short} unloaded: you added it again; loading it again`
          : again != null ? `${p.short} unloaded: ${short(again)}, which it calls, was added again; loading it again`
            : `${p.short} unloaded: its code changed; loading the new code`);
      // (a caller out -- its unload done -- for its callee's new code alone: what it ran with, should that callee come
      // back kept at its old code)
      if (callee != null && dropped == null && !loaded.has(p.name)) swappedOut.set(p.name, {callee, modules: {...was.modules}, added: {...(was.added || {})}, plan: planKey(p)});
    }
    loads.unshift(...order.slice().reverse().filter((p) => !loaded.has(p.name)));
    // groups: packs joined by a module that moves in both, a module a pack
    // drops included (it moves from its old version to none: the medium
    // review of the Reviewer's round on #83, 1); each pack's moved set once
    for (const r of reloads) r.moved = new Set([...Object.keys(r.was.modules), ...Object.keys(r.p.modules)].filter((m) => r.was.modules[m] !== r.p.modules[m]));
    const group = new Map(reloads.map((r) => [r.p.name, r.p.name]));
    const root = (n) => (group.get(n) === n ? n : root(group.get(n)));
    for (let i = 0; i < reloads.length; i++) {
      for (let j = i + 1; j < reloads.length; j++) {
        if ([...reloads[j].moved].some((m) => reloads[i].moved.has(m))) group.set(root(reloads[j].p.name), root(reloads[i].p.name));
      }
    }
    const groups = new Map();
    for (const r of reloads) {
      const g = root(r.p.name);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    }
    // each group its own reload: all or none within a group, never across
    // groups, so packs that share nothing never fail together (the
    // Reviewer's check of #83's fixes, 6)
    for (const list of groups.values()) await sendReload(list);
    // a new pack that takes a module at another version than one still
    // loaded waits: beside it, it would conflict. Checked against every
    // loaded pack's versions after the reloads, which covers a held-back
    // group, a refused reload and a refused unload alike (the Reviewer's
    // round on #83, 6); at the same version it loads
    // (module -> [{pack, version}] every loaded pack's, once, kept up to date
    // as each new pack loads: the medium review of the Reviewer's round, 10;
    // a module whose holders hold another version, whichever one, clashes:
    // the runtime holds one version of a module, 3)
    const holders = new Map();
    const hold = (n, modules) => { for (const [m, ver] of Object.entries(modules || {})) { if (!holders.has(m)) holders.set(m, []); holders.get(m).push({pack: n, version: ver}); } };
    for (const [n, v] of loaded) hold(n, v.modules);
    const otherVersion = (m, ver) => (holders.get(m) || []).find((h) => h.version !== ver) || null;
    // the module form: the scenario by its package name, each module by its
    // store directory; no device config is written (--deviceConfigPath
    // names the start's own empty directory: #413 rev 3, P3)
    // (a pack no longer among the loads -- turned off, removed, loaded, or
    // waiting under another release -- has its clash notice forgotten, so
    // a later clash is said again: the medium on #106's round 1, 3)
    for (const n of [...clashSaid.keys()]) if (!loads.some((p) => p.name === n)) { clashSaid.delete(n); resolvedToAct(`clash:${n}`); }
    for (const n of [...swappedOut.keys()]) if (!loads.some((p) => p.name === n && planKey(p) === swappedOut.get(n).plan)) swappedOut.delete(n);
    loadsSent.clear();
    const heldAtLoad = new Map();
    for (let p of loads) {
      let clashes = Object.keys(p.modules).map((m) => [m, otherVersion(m, p.modules[m])]).filter(([, h]) => h != null);
      // A caller unloaded for its callee's new code (in this apply or an earlier one, its plan unchanged since), the
      // callee's load then kept at its old code (another unit holds that, the callee guarded): loaded again at the
      // closure it ran with -- only where that callee is all that differs from the plan, and its old directory is one
      // this ch-local placed (versionOfDir) -- never left out until a restart for a swap that can't happen. Once it is
      // loaded so, it is guarded as the callee is, so it isn't swapped again while the holder holds the old code; a
      // later change of its plan, or the holder letting go, releases that guard, and a later apply swaps it where it can.
      const sw = swappedOut.get(p.name);
      let keptAt = null;
      // (the callee's guard read as guardHolds reads it, without releasing it: a release is the apply's own, which
      // then swaps)
      const calleeGuard = sw != null ? keptGuard.get(sw.callee) : null;
      const guardOn = calleeGuard != null && (calleeGuard.holder == null || loadUnanswered.has(calleeGuard.holder)
        || (loaded.has(calleeGuard.holder) && (loaded.get(calleeGuard.holder).modules || {})[calleeGuard.module] === calleeGuard.version));
      if (sw != null && sw.plan === planKey(p) && guardOn && clashes.length === 1 && clashes[0][0] === sw.callee && clashes[0][1].version === sw.modules[sw.callee]) {
        const m = sw.callee;
        const ran = sw.modules[m];
        const differs = [...new Set([...Object.keys(sw.modules), ...Object.keys(p.modules)])].filter((n) => sw.modules[n] !== p.modules[n]);
        // (an own module's old code only -- a callee that was a pack's module before is the clash: its store version has
        // no own copy, which the load's own copy check would read as gone, held back and tried again on every apply --
        // and its old copy still whole, as an own copy is checked before any load (copyState): one edited since is the
        // clash too, for the same reason)
        const whole = TREE_VERSION.test(ran) && copyState(where, m, ran) === 'intact';
        if (calleeGuard.module === m && calleeGuard.version === ran && differs.length === 1 && differs[0] === m && whole) {
          const dir = TREE_VERSION.test(ran) ? require('./own-tree').copyDir(where, m, ran) : require('./store-paths').versionDir(where, m, ran);
          let real = null;
          try { real = fs.realpathSync.native(dir); } catch { real = null; }
          const at = {...p, modules: {...p.modules, [m]: ran}, dirs: {...p.dirs, [m]: real},
            ...(p.added != null && sw.added[m] !== undefined ? {added: {...p.added, [m]: sw.added[m]}} : {})};
          // (and no other holder of any module of it at another version: every clash checked again at that closure)
          if (real != null && versionOfDir(m, real) === ran && Object.keys(at.modules).every((n) => otherVersion(n, at.modules[n]) == null)) {
            keptAt = {module: m, version: ran, holder: calleeGuard.holder, plan: planKey(p)};
            p = at;
            clashes = [];
          }
        }
      }
      if (clashes.length > 0) {
        const [clash, by] = clashes[0];
        // (a pack turned on may be a loosening: in shared mode no command --
        // the medium on #147's last round, 1)
        const problem = shared ? `${clash} ${shortVersion(p.modules[clash])} is kept at ${shortVersion(by.version)} by ${short(by.pack)}; ${notApplied()}` : `it takes ${clash} ${shortVersion(p.modules[clash])}, which ${short(by.pack)} keeps at ${shortVersion(by.version)} for now; ${restartBare()}`;
        const notice = `${p.short} not loaded in place: ${problem}`;
        // (said once per change, not on every apply: the reviewer's high on
        // #106, 2)
        if (clashSaid.get(p.name) !== notice) {
          clashSaid.set(p.name, notice);
          history({module: p.name, change: 'added', notice, problem});
          sayToAct(notice, `clash:${p.name}`);
        }
        continue;
      }
      if (clashSaid.delete(p.name)) resolvedToAct(`clash:${p.name}`);
      // (an own copy changed since this apply looked, the unload awaited
      // meanwhile: not loaded; the next apply holds it back, and says so)
      const copies = Object.keys(p.added || {}).map((m) => [m, copyState(where, m, p.modules[m])]);
      const [unlike, kind] = copies.find(([m, c]) => c !== 'intact' && m === p.name) || copies.find(([, c]) => c !== 'intact') || [];
      if (unlike != null) {
        heldAtLoad.set(p.name, unlike === p.name ? {kind} : {kind: 'calls', root: kind, via: unlike});
        state.reapply();
        continue;
      }
      if (!(await nameInRun([p]))) { holdForRecord(p); continue; }
      try { await send('added', p, withAllowance({type: 'load', name: p.name, dirs: p.dirs}, p.packages), `${p.short} added ${shownVersion(p)}`); } finally { answered([p]); }
      // (loaded: out of the swapped-out record; loaded at the kept closure: guarded as its callee is)
      if (loaded.has(p.name)) {
        swappedOut.delete(p.name);
        if (keptAt != null && (loaded.get(p.name).modules || {})[keptAt.module] === keptAt.version) keptGuard.set(p.name, keptAt);
      }
      // (what runs of it, as recorded: a kept module at its own version)
      if (loaded.has(p.name)) hold(p.name, loaded.get(p.name).modules);
      // (and loaded: what an optional part waived loses, said only now)
      if (loaded.has(p.name)) tellWaived(p);
    }
    // (loaded, or no longer wanted: said again if it is held back again)
    for (const n of [...recordSaid.keys()]) if (!heldForRecord.has(n)) recordSaid.delete(n);
    // own.json, applied: each entry as it ended (an own.json that could not
    // be read was not applied: the last one seen stands)
    if (ownRead && !closed) {
      let restarted = null;
      // (the next start's sandbox: a client's own option, as now, else what the
      // settings name by then)
      const atRestart = () => {
        const sandboxOk = state.sandboxPassed === true ? state.ownSandboxOk === true
          : enforceAvailable(where, io.platform || process.platform) && valueOf(settings, 'moduleSandbox') !== 'audit';
        if (restarted == null) restarted = availableWith(new Map([...credentialNow].map(([m, s]) => [m, s.restart === true ? {state: 'ok', binding: {variable: null}} : s])), sandboxOk);
        return restarted;
      };
      const stateOf = (name, e) => {
        const was = loaded.get(name);
        // (loaded, but added again since, and not loaded again: again)
        if (was != null && was.own === true && was.version === e.tree) return was.added != null && was.added[name] !== e.addedAt ? {state: 'restart', again: true} : {state: planned.has(name) ? 'waits' : 'loaded'};
        if (heldAtLoad.has(name)) return {state: 'kept', kind: heldAtLoad.get(name).kind};
        const held = av.unavailable.get(name) || av.shadowed.get(name);
        // (a stored key this runtime wasn't started with, its own or a
        // callee's: status finds it usable, and the next start is given it --
        // said so only where nothing else would keep it out of that start)
        if (held != null && (held.kind === 'credential' || (held.kind === 'calls' && held.root === 'credential')) && !atRestart().unavailable.has(name)) return {state: 'restart'};
        if (held != null) return {state: 'kept', ...(typeof held.kind === 'string' ? {kind: held.kind} : {})};
        if (stopped.has(name)) return {state: 'kept', kind: 'stopped'};
        // (of this entry as it is now: one added again, or whose closure moved, is another load; and by the runtime a
        // restart would start: once the home holds another, that one decides)
        const refusal = frozen ? null : loadRefused.get(name);
        const unit = refusal != null ? av.units.find((u) => u.name === name) : null;
        if (unit != null && refusal.plan === planKey(unit)) return {state: 'refused', code: refusal.code, ...refusal.sentence};
        return {state: loadUnanswered.get(name) === e.tree || heldForRecord.has(name) ? 'waits' : 'restart'};
      };
      ownSeen = Object.fromEntries(Object.entries(ownRecord != null ? ownRecord.modules : {}).map(([name, e]) => [name, {addedAt: e.addedAt, ...stateOf(name, e)}]));
      ownAt = readAt;
      writeRun();
    }
    // (a pack loaded, or maybe running, that was given a credential since changed)
    const credentialChanged = [...new Set([...loaded.keys(), ...mayRun, ...loadUnanswered.keys()])].some((name) => [...(keysGiven.get(name) || [])]
      .some((m) => credentialNow.get(m) != null && (credentialNow.get(m).state === 'removed' || credentialNow.get(m).state === 'changed')));
    // (what runs is what is wanted: a reload not answered yes, or one the next start makes, leaves what was there. A
    // pack not loaded doesn't count, nor a setting that always waits for the next start)
    // (nor a load not answered, but one that may have left another version running does, or one whose answer doesn't say
    // what runs, until the runtime refuses it: not loaded, then)
    const mayBeOther = [...mayBe].some(([name, closures]) => (mayRun.has(name) || loadUnanswered.has(name)) && !loadRefused.has(name) && target.has(name)
      && closures.some((c) => !sameModules(c, target.get(name).modules)));
    // (nor is a home upgraded or rolled back under this process, its ch-local one of the runtime's packages, or given
    // another runtime: the next start applies it)
    const asWanted = !runtimeChanged && setMissed.size === 0 && !rereadMissed && !unloadMissed && !loosenLater && !mayBeOther && !credentialChanged
      && [...loaded].every(([name, v]) => target.has(name) && sameModules(v.modules, target.get(name).modules) && !reloadUnclear.has(name) && !mayRunAt.has(name) && !mayBeUnloaded.has(name));
    // (settings that can't be used leave those in effect: not applied)
    const seen = homeSeen != null && require('./home-applied').sameHome(homeSeen, stamps);
    if (!closed && asWanted && stamps != null && whole && unread.size === 0 && !credentialsUnread && settingsUsed && !seen) {
      homeSeen = stamps;
      writeRun();
    } else if (!closed && !asWanted && seen) {
      // (these files applied in full before, and something they need missed since)
      homeSeen = null;
      writeRun();
    }
    // what is held back, as it ended up after the unloads and the loads,
    // under another release's record or runtime too (the reviewer's high on
    // #106, 4 and 9): what is wanted and not loaded, and why. (One frozen
    // in place still serves: not held back.)
    // - availability keeps it out: its reason;
    // - the runtime stopped it: stopped, until its version changes;
    // - available, but not loaded here (a clash, a refused load, another
    //   release's record or runtime): restart, which loads it.
    for (const n of [...loadFailed]) if (!loadsSent.has(n)) loadFailed.delete(n);
    const heldNow = new Map();
    for (const [name, u] of av.unavailable) if (!loaded.has(name)) heldNow.set(name, u);
    for (const u of av.units) {
      if (loaded.has(u.name) || heldNow.has(u.name)) continue;
      if (heldAtLoad.has(u.name)) { heldNow.set(u.name, heldAtLoad.get(u.name)); continue; }
      // (an own module the runtime stopped: this release's runtime refuses
      // it -- refused, with its code; the feature audit, F9)
      if (stopped.has(u.name)) heldNow.set(u.name, stopped.get(u.name).refused === true ? {kind: 'refused', code: stopped.get(u.name).code} : {kind: 'stopped'});
      // (nor one held back as run.json can't be written: it is tried again by itself, and a restart would need that file too)
      else if (!loadFailed.has(u.name) && !heldForRecord.has(u.name)) heldNow.set(u.name, {kind: 'restart'});
    }
    await heldBackNow(heldNow);
  };
  // The held-back file (lib/held-back.js; A-firstrun d1): rewritten when the
  // set changes, then re-read by the runtime. A write or a reread that fails
  // is said once and tried again (sendHeld); the runtime's list is empty
  // after a read it could not make (#490's reread).
  // (off when start passed the runtime no file: nothing would read it; the
  // medium on d1, 3)
  const heldOn = state.heldBack != null;
  // (the text the runtime took; null once a reread reached it and failed:
  // its list is empty then, #490's reread, so any text is sent again: the
  // medium on round 2, 1)
  let heldSent = heldOn ? state.heldBack : null;
  let heldWritten = heldSent;   // the text in the file now
  let heldPending = null;   // the text to send, not yet taken
  let heldGivenUp = null;   // a text not sent again until what is held back changes
  let heldGen = 0;          // one per pending text: a retry for an older one does nothing
  let heldAttempts = 0;
  let heldRetry = null;
  // (the first retry's delay: 1 s; a test's io may shorten it)
  const HELD_FIRST_MS = Number.isInteger(io.heldRetryMs) && io.heldRetryMs > 0 ? io.heldRetryMs : 1000;
  let heldDelay = HELD_FIRST_MS;
  const HELD_TRIES = 5;
  const NOT_REACHED = ['CONTROL_UNKNOWN', ...NEVER_REACHED];
  const clearHeldRetry = () => { if (heldRetry != null) { clearTimeout(heldRetry); heldRetry = null; } };
  // The pending text written (once) and the runtime asked to read it again. A
  // retry sends only this, never a whole apply (the reviewer's round 2 on
  // #106, 1: an apply re-sends refused loads and re-says them). CONTROL_FAILED
  // is any failed read, a passing one on Windows included (#490's reread), so
  // it is tried again, 1 s doubling; but a runtime without the request, or
  // one that can't use the file (no --heldBackFile, a file it judges not
  // this user's), answers so for good: after HELD_TRIES, or at once on
  // CONTROL_UNKNOWN, it is not sent again until the text changes, said once
  // (round 2, 1 and 2). It runs only on the applier's chain, as heldBackNow
  // does, so the two never interleave; gen is the pending text's own.
  const sendHeld = async (gen) => {
    const text = heldPending;
    if (closed || text == null || gen !== heldGen) return;
    heldAttempts += 1;
    let problem = null;
    let reached = false;
    try {
      if (heldWritten !== text) { heldBack.write(runDir, text); heldWritten = text; }
      const reply = await control.request({type: 'reread', what: 'held-back'});
      if (reply == null || reply.ok !== true) {
        problem = (reply && reply.code) || 'failed';
        reached = !NOT_REACHED.includes(problem);
      }
    } catch (e) { problem = e.code || e.message; }
    if (closed) return;
    if (problem == null) { heldSent = text; heldPending = null; clearHeldRetry(); return; }
    if (reached) heldSent = null;
    const final = problem === 'CONTROL_UNKNOWN' || heldAttempts >= HELD_TRIES;
    if (final) {
      heldGivenUp = text;
      heldPending = null;
      clearHeldRetry();
      // (one line for one event: a failure final at its first try says only
      // this; the medium on round 2, 10)
      say(`the runtime did not take the held-back list after ${heldAttempts} ${heldAttempts === 1 ? 'try' : 'tries'} (${problem}); it is sent again when what is held back changes`);
      return;
    }
    if (heldAttempts === 1) say(`the overview may not say which modules are held back for now (${problem}); it is tried again`);
    clearHeldRetry();
    heldRetry = setTimeout(() => { heldRetry = null; chain = chain.then(() => sendHeldSafe(gen), () => sendHeldSafe(gen)); }, heldDelay);
    if (typeof heldRetry.unref === 'function') heldRetry.unref();
    heldDelay *= 2;
  };
  const sendHeldSafe = (gen) => sendHeld(gen).catch(() => {});
  // what is held back now -> sent if the runtime doesn't have it: a new text
  // replaces any retry for an older one, armed or already queued, and starts
  // its own tries from 1 s (round 2, 4; its medium, 2)
  const heldBackNow = async (held) => {
    if (!heldOn || closed) return;
    const text = heldBack.contentOf(where, held, io.platform || process.platform);
    if (text === heldPending || text === heldGivenUp) return;
    if (heldPending == null && text === heldSent) return;
    clearHeldRetry();
    heldGen += 1;
    heldPending = text;
    heldGivenUp = null;
    heldAttempts = 0;
    heldDelay = HELD_FIRST_MS;
    await sendHeld(heldGen);
  };
  // Ended with start (its finally): no timer left to run apply again, and
  // nothing applied after (the reviewer's high on #106, 1: a daemon calls
  // start again on every runtime restart, and an old applier kept running)
  const close = () => {
    closed = true;
    for (const t of [recheck, credentialRetry, heldRetry, runRetry, recordRetry]) if (t != null) clearTimeout(t);
    for (const st of kept.values()) if (st.timer != null) { clearTimeout(st.timer); st.timer = null; }
    recheck = null; credentialRetry = null; heldRetry = null;
  };
  // (after each apply: nothing is being asked any more; one that wasn't whole is applied again by itself)
  const afterApply = () => {
    if (closed) return;
    recordUntil = null;
    if (asking.size > 0) { asking.clear(); writeRun(); }
    // (a file that starts to fail, and the first apply that reads them all: from a second again, a timer already waiting
    // replaced. One that modules.json or a rollback ended early didn't look at the others: they count as before)
    const early = unread.has(where.modulesRecord) || unread.has(where.journal);
    const fresh = [...unread].some((f) => !unreadBefore.has(f)) || (unread.size === 0 && unreadBefore.size > 0);
    unreadBefore = new Set([...unread, ...(early ? unreadBefore : [])]);
    if (unread.size === 0) unreadTold.clear();
    if (fresh) {
      unreadTries = 0;
      clearTimeout(recordRetry);
      recordRetry = null;
      recordDelay = RECORD_FIRST_MS;
    }
    if (whole && unread.size === 0 && !unstamped) { clearTimeout(recordRetry); recordRetry = null; recordDelay = RECORD_FIRST_MS; return; }
    if (recordRetry != null) return;
    recordRetry = recordLater(() => { recordRetry = null; chain = chain.then(recordAgain, recordAgain); return chain; }, recordDelay);
    recordDelay = Math.min(recordDelay * 2, RECORD_MAX_MS);
  };
  const safe = () => (closed ? Promise.resolve() : apply()).catch((err) => sayToAct(fitShared(`a change could not be applied in place (${require('./command-line').terminalText(err.message, 80)})`, `; ${notApplied()}`))).then(afterApply);
  // (while loads wait for run.json, or the home's files can't be read, each try is of the files alone: a whole apply
  // sends again what was refused or not answered, so it comes only once one can be written or read)
  const recordAgain = () => {
    if (closed || (whole && unread.size === 0 && !unstamped)) return undefined;
    let recordWritten = false;
    if (heldForRecord.size > 0) { try { writeRunNow(); recordWritten = true; } catch { /* the next try */ } }
    if (unread.size > 0) {
      if (!recordWritten && ![...unread].some(canRead)) { stillUnread(); afterApply(); return undefined; }
      // (a file read and another not: a failed try too; a rollback first seen by this one waits for the next)
      const seen = rollbackLine;
      return safe().then(() => { if (!closed && unread.size > 0 && (rollbackLine == null || rollbackLine === seen)) stillUnread(); });
    }
    if (heldForRecord.size > 0 && !recordWritten) { afterApply(); return undefined; }
    if (whole && require('./home-applied').homeStamps(where) == null) { afterApply(); return undefined; }
    return safe();
  };
  let chain = Promise.resolve();
  const run = () => { chain = chain.then(safe, safe); return chain; };
  state.reapply = run;
  // a withdrawn pack's unload: the notice rides on it, as any unload's does.
  // A refusal (a runtime busy or mid-reload) is tried again 250 ms later; one
  // refused twice is said once per start, "restart your client now", never
  // "restart to apply"; every later apply tries again, quietly.
  // about: the withdrawn module (the unloaded one, or a module it calls);
  // release: the words for the release that withdrew it
  // An unload that must happen (a withdrawn module, a credential removed
  // or changed): retried once, and if the runtime still refuses or never
  // answers, the sessions are told to restart now, once; never left serving
  // silently (the Fable pass on L5a, F4).
  const unloadOrTell = async (name, notice, change, stuckLine, {sayIt = false} = {}) => {
    const msg = {type: 'unload', name, notice: require('./command-line').fitHeld(notice, short(name))};
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
      const reply = await control.request(msg);
      if (unanswered(reply)) { unloadUnanswered.add(name); mayBeUnloaded.add(name); }
      // (a retry after no answer: not loaded is done, from a runtime that speaks it)
      if (!(reply != null && reply.ok !== true && NEVER_REACHED.includes(reply.code))) dropReloadRetries([name]);
      if (reply.ok === true || notLoadedIsDone(reply, name)) {
        unloadUnanswered.delete(name);
        mayBeUnloaded.delete(name);
        loaded.delete(name);
        keysGiven.delete(name);
        mayRun.delete(name);
        reloadSettled(name);
        loadUnanswered.delete(name);
        unconfirmedSaid.delete(name);
        writeRun();
        history({module: name, change, notice});
        // (said once it happened, never before: the medium on the high round, 1)
        if (sayIt) say(notice);
        if (stuck.delete(name)) tell(`module ${short(name)} is no longer served`);
        return;
      }
      if (attempt === 1) unloadMissed = true;
      if (attempt === 1 && !stuck.has(name)) {
        stuck.add(name);
        history({module: name, change, notice, problem: `${codeShown(reply)}: ${reply.message || ''}`.slice(0, 300)});
        tell(stuckLine, {about: short(name)});
      }
    }
  };
  const unloadWithdrawn = async (name, pack, notice = `module ${short(name)} was withdrawn in this release and is no longer served; ${removeHint(pack || '<pack>', where)}`, {about = name, release = 'this release'} = {}) => {
    const what = about === name ? `module ${short(name)} was withdrawn in ${release}` : `module ${short(about)} was withdrawn in ${release}, and ${short(name)}, which calls it,`;
    // (shared: shorter, within a notice's 200 characters with a launcher path: M3)
    const stuckLine = shared
      ? `${short(name)} (${about === name ? 'withdrawn' : `it calls ${short(about)}, withdrawn`}) could not be stopped here: ${restartBare()}`
      : `${what} could not be stopped in place: ${restartTo('stop it', true)}`;
    await unloadOrTell(name, notice, 'withdrawn', stuckLine);
  };
  // (M5b removed the runtime's load-pack and unload-pack asks, and M6 the
  // pack form: the applier answers none of them; a module is turned on and
  // off at a terminal or as a stored value, #413 section 5.3. L6)
  const stuck = new Set();
  // module-stopped {name, code, when, reason?}: the runtime stopped a
  // top-level module for good, after unloading it itself (when: 'restart'),
  // or refused it in start's own plan or could not load it there (when:
  // 'start', with its sentence for a failed load: lib/start-failure.js). On
  // the applier's chain: out of what is loaded and of run.json's loaded,
  // recorded as stopped, said once to the sessions, and written to the history.
  const moduleStopped = (msg) => {
    const p = chain.then(async () => {
      if (closed) return;
      const name = String(msg && msg.name);
      const code = msg != null && typeof msg.code === 'string' && msg.code !== '' ? msg.code : 'MODULE_STOPPED';
      if (stopped.has(name)) return;
      // kept out at what the runtime was asked to run (start's plan, each
      // load and reload as sent); never asked, at the version the record
      // names now, or the last record read when this one cannot be
      const modules = asked.has(name) ? asked.get(name) : loaded.has(name) ? loaded.get(name).modules || null : null;
      let version = null;
      let known = modules != null;
      if (modules == null) {
        let r = lastRecord;
        try { r = readRecord(where); } catch (err) { /* the last one read */ }
        known = r != null;
        const e = known ? entryOf(r, name) : null;
        version = e != null ? e.version : null;
      }
      // (the user's own module, refused as it was started: this release's
      // runtime refuses it -- the feature audit, F9; a stop later, at a
      // restart, is a stop like any other's. Own by what this start loaded,
      // else by own.json; its tree, so status says it of that code only)
      const was = loaded.get(name);
      const isOwn = (was != null && was.own === true) || (() => { try { const r = readOwnRecord(where); return r != null && Object.prototype.hasOwnProperty.call(r.modules, name); } catch (e) { return false; } })();
      const atStart = msg != null && msg.when === 'start';
      const refused = isOwn && atStart;
      const sentence = atStart ? sentenceOf(msg.reason) : {};
      const shownCode = CODE.test(code) ? code : null;
      const tree = was != null && was.own === true ? was.version : null;
      loaded.delete(name);
      reloadSettled(name);
      stopped.set(name, {code: refused ? (shownCode || 'MODULE_STOPPED') : code, modules, version, known, refused, sentence, tree, added: was != null ? was.added : askedAdded.get(name)});
      if (atStart && !refused) notLoaded.set(name, {code, ...sentence});
      writeRun();
      // (said as the user's own, with where to see why and how to remove it)
      // (one command, which says how to remove it too; the explanation cut
      // before it in either mode, so the command arrives whole within the
      // runtime's notice cut: the final pass on #134, M1)
      const failed = atStart && (!refused || loadFailedAtStart({code, ...sentence}));
      const head = `${short(name)}${refused ? ', your own module,' : ''} is not loaded: ${whyFailed(name, {code, ...sentence})}`;
      const tail = `; ${refused ? `\`${chLocal(where, 'status')}\` says how to add it again or remove it` : restartTo('try it again')}`;
      const notice = failed ? `${head}${tail}` : refused
        ? `${short(name)}, your own module, is not loaded: this release's runtime refuses it${shownCode != null ? ` (${shownCode})` : ''}; \`${chLocal(where, 'status')}\` says why and how to remove it`
        : `${short(name)} stopped (${code}); ${restartBare()}`;
      history({module: name, change: 'stopped', notice, when: atStart ? 'start' : 'restart'});
      // (what to do arrives whole, with a command or without one: the
      // sentence is cut before it. One whose command alone passes the cut is
      // fitted as any other notice)
      const fitted = failed ? fitNotice(head, tail, NOTICE_MAX, short(name)) : null;
      tell(notice, {about: short(name), notice: fitted != null && codePoints(fitted) <= NOTICE_MAX ? fitted : null});
      // (the held-back list follows: applied once more, after this; the
      // reviewer's high on #106, 4)
      if (heldOn) run();
    });
    chain = p.catch(() => {});
    return p;
  };
  return {apply: run, moduleStopped, close};
}

module.exports = {inPlace, ownCodeChanged, recheckAfter};
