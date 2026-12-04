'use strict';
require('./tmp-dirs');
// lib/session-table.js: ch-local daemon's in-memory session table (C3), in
// the shapes agreed with countinghouse (#255, N3, #252 rev 2). The runtime
// refuses a whole restore over one bad row, so the table keeps only what
// the runtime's check (lib/session-transport/restore.js) accepts.
const test = require('node:test');
const assert = require('node:assert');
const {createSessionTable, MAX_ROWS, MAX_DECLINES, DECLINE_KEEP_MS, EMPTY_STATE, KEEPS, MAX_UNKEPT, MAX_STATE_BYTES} = require('../lib/session-table');

const ID = (n) => n.toString(16).padStart(32, '0');
const HASH = 'f'.repeat(64);
const HASH2 = HASH.replace(/f$/, 'e');
const STATE = {overrides: [{name: 'requestTimeout', value: 120000, loosening: true, over: 30000, version: null}], locks: ['pack'], formsLeft: 2};

test('a fresh table restores empty', () => {
  assert.deepStrictEqual(createSessionTable().restore(), {type: 'restore', sessions: [], declines: [], reset: []});
});

test('a session is restored once it has a resume hash: its latest hash and state; its end drops it', () => {
  const t = createSessionTable();
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: STATE}), true);
  assert.deepStrictEqual(t.restore().sessions, [], 'no hash yet: nothing to resume by');
  t.told({type: 'session-resume', session: ID(1), hash: 'a'.repeat(64)});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-resume', session: ID(2), hash: HASH.replace(/f$/, 'e')});
  assert.deepStrictEqual(t.restore().sessions, [{session: ID(1), resume: HASH, state: STATE}, {session: ID(2), resume: HASH.replace(/f$/, 'e'), state: EMPTY_STATE}]);
  t.told({type: 'session-gone', session: ID(2)});
  assert.deepStrictEqual(t.restore().sessions.map((r) => r.session), [ID(1)]);
});

test('the empty state is the runtime\'s fresh one', () => {
  assert.deepStrictEqual(EMPTY_STATE, {overrides: [], locks: [], formsLeft: 3});
});

test('a state the runtime would refuse is never kept, and drops that session\'s whole row', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: STATE});
  const bad = [
    {overrides: [], locks: [], formsLeft: 4},
    {overrides: [], locks: ['pack', 'pack'], formsLeft: 3},
    {overrides: [{name: 'secret', value: 1, loosening: false, over: null, version: null}], locks: [], formsLeft: 3},
    {overrides: [{name: 'pack.one', value: true, loosening: false, over: null, version: null}], locks: [], formsLeft: 3},
    {overrides: [{name: 'maxOutputBytes', value: 1, loosening: true, over: null, version: null}], locks: [], formsLeft: 3},
    {overrides: [], locks: [], formsLeft: 3, nonce: 'x'}
  ];
  for (const state of bad) {
    assert.strictEqual(t.told({type: 'session-state', session: ID(1), state}), false, JSON.stringify(state));
  }
  assert.deepStrictEqual(t.restore().sessions, [], 'the whole row goes (#34 review): its resume is refused, and the shim replays only-tighter');
});

// B's next export (the distinct kinds with one unanswered form): an optional
// `unanswered`, the known kind names (module among them), distinct; any
// other key still drops the row.
test('a state with unanswered is kept; a bad unanswered, or an unknown key beside it, drops the row', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  // a kind not locked (STATE locks pack), with a form spent (formsLeft 2),
  // as the runtime requires
  const withIt = Object.assign({}, STATE, {unanswered: ['maxOutputBytes', 'requestTimeout']});
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: withIt}), true);
  assert.deepStrictEqual(t.restore().sessions, [{session: ID(1), resume: HASH, state: withIt}]);
  // module's, and every kind at once (none locked, a form spent): kept, as
  // the runtime's restore.js keeps them
  for (const unanswered of [['module'], ['maxOutputBytes', 'module', 'pack', 'requestTimeout']]) {
    const k = createSessionTable({warn: () => {}});
    k.told({type: 'session-resume', session: ID(3), hash: HASH});
    const st = {overrides: [], locks: [], formsLeft: 0, unanswered};
    assert.strictEqual(k.told({type: 'session-state', session: ID(3), state: st}), true, JSON.stringify(unanswered));
  }
  // a kind of a kind's shape ch-local has none of (one a newer runtime knows)
  // is kept and handed on exactly as told: the runtime drops what it doesn't
  // know (the Reviewer's high review of #96)
  const w = createSessionTable({warn: () => {}});
  w.told({type: 'session-resume', session: ID(4), hash: HASH});
  const withOther = Object.assign({}, STATE, {unanswered: ['other']});
  assert.strictEqual(w.told({type: 'session-state', session: ID(4), state: withOther}), true);
  assert.deepStrictEqual(w.restore().sessions[0].state, withOther, 'handed on as told');
  // the row is still judged whole: locked and unanswered at once, or
  // unanswered with no form spent, refuses it
  for (const st of [{overrides: [], locks: ['locale'], unanswered: ['locale'], formsLeft: 1}, {overrides: [], locks: [], unanswered: ['locale'], formsLeft: 3}]) {
    const x = createSessionTable({warn: () => {}});
    x.told({type: 'session-resume', session: ID(5), hash: HASH});
    assert.strictEqual(x.told({type: 'session-state', session: ID(5), state: st}), false, JSON.stringify(st));
    assert.deepStrictEqual(x.restore().sessions, []);
  }
  for (const unanswered of [['other-kind'], ['pack', 'pack'], 'pack', [1], ['pack', 'maxOutputBytes', 'requestTimeout', 'pack'], ['other', 'other']]) {
    const u = createSessionTable({warn: () => {}});
    u.told({type: 'session-resume', session: ID(2), hash: HASH});
    assert.strictEqual(u.told({type: 'session-state', session: ID(2), state: Object.assign({}, STATE, {unanswered})}), false, JSON.stringify(unanswered));
  }
  const v = createSessionTable({warn: () => {}});
  v.told({type: 'session-resume', session: ID(3), hash: HASH});
  assert.strictEqual(v.told({type: 'session-state', session: ID(3), state: Object.assign({}, STATE, {unanswered: ['pack'], nonce: 'x'})}), false, 'still no other key');
  assert.deepStrictEqual(v.restore().sessions, []);
});

test('bad ids and hashes are refused; past the row cap a new session is not kept', () => {
  const t = createSessionTable({warn: () => {}});
  assert.strictEqual(t.told({type: 'session-resume', session: 'not-hex', hash: HASH}), false);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: 'F'.repeat(64)}), false);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: 'f'.repeat(63)}), false);
  assert.strictEqual(t.told({type: 'nonsense'}), false);
  assert.strictEqual(t.told(null), false);
  for (let i = 0; i < MAX_ROWS; i++) assert.strictEqual(t.told({type: 'session-resume', session: ID(i), hash: HASH}), true);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(MAX_ROWS), hash: HASH}), false);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(0), hash: HASH}), true, 'an existing one still updates');
  assert.strictEqual(t.size(), MAX_ROWS);
});

test('declines: a module setting\'s are the one kind module (the runtime\'s), kept as told', () => {
  const now = 1000000000000;
  const t = createSessionTable({now: () => now});
  assert.strictEqual(t.told({type: 'decline', kind: 'module', at: now}), true);
  assert.deepStrictEqual(t.restore().declines, [{kind: 'module', at: now}]);
});

test('declines: the runtime\'s kinds (or a kind\'s shape, handed on), a past epoch ms; kept DECLINE_KEEP_MS; at most MAX_DECLINES, the newest', () => {
  let now = 1000000000000;
  const t = createSessionTable({now: () => now});
  assert.strictEqual(t.told({type: 'decline', kind: 'pack', at: now}), true);
  for (const bad of [{kind: 'other-kind', at: now}, {kind: '9lives', at: now}, {kind: 'pack', at: -5}, {kind: 'pack', at: 1.5}, {kind: 'pack', at: now + 61000}, {kind: 'pack', at: now, session: ID(1)}]) {
    assert.strictEqual(t.told(Object.assign({type: 'decline'}, bad)), false, JSON.stringify(bad));
  }
  assert.deepStrictEqual(t.restore().declines, [{kind: 'pack', at: now}]);
  now += DECLINE_KEEP_MS + 1;
  assert.deepStrictEqual(t.restore().declines, []);
  for (let i = 0; i < MAX_DECLINES + 5; i++) t.told({type: 'decline', kind: 'requestTimeout', at: now});
  assert.strictEqual(t.restore().declines.length, MAX_DECLINES);
});

// countinghouse's UserWindow.load (lib/settings-confirm.js LOAD_KEEP_MS)
// takes the declines of two 30-minute windows: a lock runs 30 minutes from
// its third decline, so declines at 0, 0 and 29 min lock until 59. A restart
// at 31 must still be handed all three, or the lock ends 28 minutes early.
test('past MAX_DECLINES, a decline of a kind ch-local doesn\'t know goes first: it never pushes out one that starts a lock', () => {
  const t = createSessionTable({warn: () => {}});
  const now = Date.now();
  t.told({type: 'decline', kind: 'module', at: now - 5000});
  for (let i = 0; i < MAX_DECLINES; i++) t.told({type: 'decline', kind: 'zzz', at: now - 4000});
  const kept = t.restore().declines;
  assert.strictEqual(kept.length, MAX_DECLINES);
  assert.ok(kept.some((d) => d.kind === 'module'), 'the module decline kept');
});

test('declines are kept two windows (60 minutes): one 59 minutes old reaches a restart, one 61 minutes old does not', () => {
  let now = 1000000000000;
  const t = createSessionTable({now: () => now});
  assert.strictEqual(DECLINE_KEEP_MS, 60 * 60 * 1000);
  const old = now;
  assert.strictEqual(t.told({type: 'decline', kind: 'pack', at: old}), true);
  now = old + 59 * 60 * 1000;
  assert.deepStrictEqual(t.restore().declines, [{kind: 'pack', at: old}], '59 minutes old: still handed to a restart');
  now = old + 61 * 60 * 1000;
  assert.deepStrictEqual(t.restore().declines, [], '61 minutes old: gone');
});

// a restore the current runtime refused (#34 review): the rows earlier
// runtimes told are never told gone by it, so they go; what it told since its
// start is its own and stays, as do the declines
test('refused() drops the rows told before the current generation, and their resets; the current generation\'s rows and every decline stay', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  // (a handoff's row that lost a loosening: its reset is pending)
  t.seed({sessions: [{session: ID(1), resume: HASH, state: STATE}], declines: [{kind: 'pack', at}]});
  t.told({type: 'session-resume', session: ID(2), hash: HASH});
  t.nextGeneration();
  t.told({type: 'session-resume', session: ID(3), hash: HASH2});
  t.told({type: 'decline', kind: 'enabled', at});
  t.refused('CONTROL_RESTORE_DONE');
  assert.strictEqual(t.size(), 1);
  // (its reset went with it: the session made again before the next restore is never told it lost a loosening)
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  assert.deepStrictEqual(t.restore(), {type: 'restore', sessions: [{session: ID(3), resume: HASH2, state: EMPTY_STATE}, {session: ID(1), resume: HASH, state: EMPTY_STATE}], declines: [{kind: 'pack', at}, {kind: 'enabled', at}], reset: []});
});

// (unreachable today: a runtime that refused its restore never holds an
// earlier runtime's session id, each new session's 16 random bytes. Pinned
// anyway, the fail-closed way)
test('only a state kept in the current generation stamps a row again: a resume alone does not, so the earlier state goes at a refusal', () => {
  const t = createSessionTable({warn: () => {}});
  for (const n of [1, 2, 3]) t.told({type: 'session-resume', session: ID(n), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: STATE});
  t.nextGeneration();
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH2}), true);
  assert.strictEqual(t.told({type: 'session-state', session: ID(2), state: STATE}), true);
  t.refused('CONTROL_RESTORE_DONE');
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((r) => r.session), [ID(2)], 'a resume alone left ID(1) an earlier runtime\'s: it goes');
});

// a state exactly MAX_STATE_BYTES - 10 bytes long, unmarked: valid, but the
// mark added back (23 bytes) no longer fits
const nearlyFull = () => {
  const locks = [];
  const st = () => ({overrides: [], locks, formsLeft: 3});
  const size = () => Buffer.byteLength(JSON.stringify(st()));
  for (let i = 0; size() < MAX_STATE_BYTES - 75; i++) locks.push('k' + String(i).padStart(49, '0'));
  locks.push('z' + 'a'.repeat(MAX_STATE_BYTES - 13 - size() - 1));
  assert.strictEqual(size(), MAX_STATE_BYTES - 10);
  return st();
};

test('a marked row the current runtime tells of (a bad state, or a state the mark no longer fits) is its own: it stays at a refusal, marked, and a later good state keeps the mark', () => {
  const t = createSessionTable({warn: () => {}});
  for (const n of [4, 5]) {
    t.told({type: 'session-resume', session: ID(n), hash: HASH});
    t.told({type: 'session-state', session: ID(n), state: MARKED});
  }
  t.nextGeneration();
  assert.strictEqual(t.told({type: 'session-state', session: ID(4), state: {overrides: 'x', locks: [], formsLeft: 3}}), false);
  assert.strictEqual(t.told({type: 'session-state', session: ID(5), state: nearlyFull()}), false);
  t.refused('CONTROL_RESTORE_DONE');
  assert.strictEqual(t.size(), 2, 'neither dropped: dropped, a later good state would make it again, unmarked');
  assert.strictEqual(t.told({type: 'session-state', session: ID(4), state: STATE}), true);
  const r = t.restore(KEEPS).sessions;
  assert.deepStrictEqual(r.map((x) => x.session), [ID(4), ID(5)]);
  assert.ok(r.every((x) => x.state.tighteningsLost === true), 'both still marked');
});

// Declines carry their generation too. CONTROL_BAD_RESTORE: the refused
// restore may have held a decline that runtime won't take (an older one), so
// earlier generations' declines go, as every row of theirs does; the
// refusing runtime's own stay. CONTROL_RESTORE_DONE: nothing was judged bad,
// so every decline stays. Any other code, or none: every decline stays too
// (a code not known judges nothing the table can act on; kept is tighter)
test('a refusal\'s declines: a bad restore drops the earlier generations\' and keeps the refusing runtime\'s own; a late restore, or a code not known, keeps every one', () => {
  // (a code the table doesn't know, or none, keeps every decline: only a bad restore drops)
  const all = ['pack', 'zKindLater', 'enabled'];
  for (const [code, kinds] of [['CONTROL_BAD_RESTORE', ['enabled']], ['CONTROL_RESTORE_DONE', all], ['CONTROL_SOMETHING_LATER', all], [undefined, all]]) {
    const t = createSessionTable({warn: () => {}});
    const at = Date.now();
    t.told({type: 'decline', kind: 'pack', at});
    t.told({type: 'decline', kind: 'zKindLater', at});
    t.nextGeneration();
    t.told({type: 'decline', kind: 'enabled', at});
    t.restore(KEEPS);   // (the restore it refuses: every decline handed)
    t.refused(code);
    const r = t.restore(KEEPS);
    assert.deepStrictEqual(r.declines, kinds.map((kind) => ({kind, at})), String(code));
  }
});

test('a late restore (the runtime already serving) forgets only earlier generations\' traces: the current runtime\'s own stays through it and its refusal, and that session\'s resume makes no row', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-state', session: ID(1), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.nextGeneration();
  t.told({type: 'session-state', session: ID(2), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.restore(KEEPS);
  t.refused('CONTROL_RESTORE_DONE');
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), true, 'an earlier runtime\'s trace is forgotten at the restore');
  assert.strictEqual(t.told({type: 'session-resume', session: ID(2), hash: HASH}), false, 'the current runtime\'s own trace stays');
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((r) => r.session), [ID(1)], 'ID(2) never restored');
});

test('past MAX_UNKEPT in the current generation before a late restore: that restore and the next start\'s both hand no session; the one after is as usual', () => {
  const t = createSessionTable({warn: () => {}});
  t.nextGeneration();
  for (let i = 0; i <= MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: {overrides: 'x', locks: [], formsLeft: 3}});
  assert.deepStrictEqual(t.restore(KEEPS).sessions, []);
  t.refused('CONTROL_RESTORE_DONE');
  // (the live runtime may tell a forgotten session's resume after it)
  t.told({type: 'session-resume', session: ID(2), hash: HASH});
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions, [], 'the forgotten ones were that runtime\'s: any row it told may be one');
  t.told({type: 'session-resume', session: ID(3), hash: HASH});
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((r) => r.session), [ID(3)]);
});

test('a generation starts only at nextGeneration(): a restore starts none, so what was told before and after it in one generation stays at a refusal', () => {
  const t = createSessionTable({warn: () => {}});
  t.nextGeneration();
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.restore(KEEPS);
  t.told({type: 'session-resume', session: ID(2), hash: HASH});
  t.refused('CONTROL_BAD_RESTORE');
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((r) => r.session), [ID(1), ID(2)]);
});

test('the shared vectors\' restoreRows (#270): each accepted row is kept as told, each refused one never (one shape with countinghouse\'s restore.js and B2)', () => {
  const V = require('./vectors/restore-rows.json').restoreRows;
  const t = createSessionTable({warn: () => {}});
  for (const row of V.accepted) {
    assert.strictEqual(t.told({type: 'session-resume', session: row.session, hash: row.resume}), true);
    assert.strictEqual(t.told({type: 'session-state', session: row.session, state: row.state}), true, JSON.stringify(row));
  }
  assert.deepStrictEqual(t.restore().sessions, V.accepted);
  // the table is fed by told messages and handoffs, never raw rows: whatever
  // a refused row's parts are, what it hands a runtime is never that row, and
  // is always exactly {session, resume, state}
  for (const c of V.refused) {
    const u = createSessionTable({warn: () => {}});
    u.seed({sessions: [c.row], declines: []});
    for (const out of u.restore().sessions) {
      assert.deepStrictEqual(Object.keys(out).sort(), ['resume', 'session', 'state'], c.why);
      assert.notDeepStrictEqual(out, c.row, `${c.why}: never handed on as it was`);
    }
  }
});

test('restore carries reset: the sessions a handoff took loosenings from, once (the Reviewer\'s ruling on #35)', () => {
  const t = createSessionTable();
  const state = {overrides: [{name: 'requestTimeout', value: 120000, loosening: true, over: 30000, version: null}], locks: [], formsLeft: 3};
  t.seed({sessions: [{session: ID(1), resume: HASH, state}, {session: ID(2), resume: HASH.replace(/f$/, 'e'), state: EMPTY_STATE}], declines: []});
  assert.deepStrictEqual(t.restore().reset, [ID(1)]);
  assert.deepStrictEqual(t.restore().reset, [], 'told once: the next runtime is not told again');
  assert.deepStrictEqual(createSessionTable().restore(), {type: 'restore', sessions: [], declines: [], reset: []});
});

// L3 (#413 section 10): a handoff from a daemon of the pack form keeps
// the kind pack as it was told, and hands a stale pack.* override on for the
// runtime to drop and tell. A runtime before M5b takes pack as it is; one
// with M5b (countinghouse #449) maps it to enabled on restore, per row,
// locks, declines and unanswered forms kept (the Reviewer's ruling), so
// ch-local hands on what it was told and never rewrites a kind.
test('seed keeps the kind pack as told, for the runtime to take or map; hands a stale pack.* override on for the runtime to drop and tell', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  const state = {overrides: [
    {name: 'pack.weather', value: false, loosening: false, over: null, version: '1.0.0'},
    {name: 'requestTimeout', value: 20000, loosening: false, over: null, version: null}
  ], locks: ['pack', 'maxOutputBytes'], unanswered: [], formsLeft: 1};
  const other = {overrides: [], locks: [], unanswered: ['pack'], formsLeft: 2};
  const r = t.seed({sessions: [{session: ID(1), resume: HASH, state}, {session: ID(2), resume: HASH.replace(/f$/, 'e'), state: other}],
    declines: [{kind: 'pack', at}, {kind: 'module', at}]});
  assert.deepStrictEqual(r, {kept: 2, loosened: 0});
  const out = t.restore();
  const s1 = out.sessions.find((s) => s.session === ID(1)).state;
  assert.deepStrictEqual(s1.overrides, [{name: 'requestTimeout', value: 20000, loosening: false, over: null, version: null},
    {name: 'pack.weather', value: false, loosening: false, over: null, version: '1.0.0'}], 'the tightening kept; the stale pack override handed on for the runtime');
  assert.deepStrictEqual(s1.locks, ['pack', 'maxOutputBytes'], 'the kind pack as it is: a runtime before M5b takes it, one with M5b maps it to enabled');
  assert.deepStrictEqual(out.sessions.find((s) => s.session === ID(2)).state.unanswered, ['pack']);
  assert.deepStrictEqual(out.declines.map((d) => d.kind), ['pack', 'module']);
  assert.deepStrictEqual(out.reset, [], 'the runtime tells it, naming the pack (packsDropped)');
});

test('the table takes the kind enabled from a runtime that sends it', () => {
  const t = createSessionTable({warn: () => {}});
  assert.strictEqual(t.told({type: 'decline', kind: 'enabled', at: Date.now()}), true);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), true);
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: {overrides: [], locks: ['enabled'], formsLeft: 2}}), true);
});

// M5b (countinghouse #449): a session that declined an enabled.* form, or
// left one unanswered, or is locked from them, keeps that across a daemon's
// handoff, as told: restored to the runtime, and seeded into the next
// daemon's table and restored again, never dropped.
test('a handoff keeps the kind enabled: a lock, an unanswered form and a decline, restored and seeded on as told', () => {
  const at = Date.now();
  const t = createSessionTable({warn: () => {}});
  const locked = {overrides: [], locks: ['enabled'], formsLeft: 1};
  const asking = {overrides: [], locks: [], unanswered: ['enabled'], formsLeft: 2};
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: locked});
  t.told({type: 'session-resume', session: ID(2), hash: HASH2});
  t.told({type: 'session-state', session: ID(2), state: asking});
  assert.strictEqual(t.told({type: 'decline', kind: 'enabled', at}), true);
  const first = t.restore();
  assert.deepStrictEqual(first.sessions, [{session: ID(1), resume: HASH, state: locked}, {session: ID(2), resume: HASH2, state: asking}]);
  assert.deepStrictEqual(first.declines, [{kind: 'enabled', at}]);
  // the next daemon: seeded with what this one handed on
  const next = createSessionTable({warn: () => {}});
  assert.deepStrictEqual(next.seed({sessions: first.sessions, declines: first.declines}), {kept: 2, loosened: 0});
  const second = next.restore();
  assert.deepStrictEqual(second.sessions, first.sessions);
  assert.deepStrictEqual(second.declines, first.declines);
});

// A session the runtime refused because a tightening of its own could not be
// kept: its told state carries tighteningsLost: true (countinghouse
// lib/session-state.js), told only to a daemon whose restore said it keeps
// it. The table keeps it, and hands it only to a runtime whose ready named
// it, saying so in tells; to any other runtime the row is left out, so it is
// never resumed looser (its resume refused, its client a new session).
const MARKED = Object.assign({}, STATE, {tighteningsLost: true});

test('a state with tighteningsLost: true is kept; a mark not exactly true drops the row', () => {
  const t = createSessionTable();
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), true);
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: MARKED}), true);
  assert.deepStrictEqual(KEEPS, ['tighteningsLost']);
  assert.deepStrictEqual(t.restore(KEEPS).sessions, [{session: ID(1), resume: HASH, state: MARKED}]);
  for (const mark of [false, 'true', 1, null]) {
    const u = createSessionTable();
    u.told({type: 'session-resume', session: ID(1), hash: HASH});
    assert.strictEqual(u.told({type: 'session-state', session: ID(1), state: Object.assign({}, STATE, {tighteningsLost: mark})}), false, String(mark));
    assert.strictEqual(u.size(), 0, `${mark}: the row dropped`);
  }
});

test('restore(reads): a marked row and tells only to a runtime that reads the mark; to any other, the marked row left out and no tells', () => {
  const table = () => {
    const t = createSessionTable();
    t.told({type: 'session-resume', session: ID(1), hash: HASH});
    t.told({type: 'session-state', session: ID(1), state: MARKED});
    t.told({type: 'session-resume', session: ID(2), hash: HASH2});
    t.told({type: 'session-state', session: ID(2), state: STATE});
    return t;
  };
  for (const reads of [undefined, [], ['aKeyOfLater'], 'tighteningsLost']) {
    const r = table().restore(reads);
    assert.deepStrictEqual(r.sessions, [{session: ID(2), resume: HASH2, state: STATE}], JSON.stringify(reads));
    assert.strictEqual('tells' in r, false, JSON.stringify(reads));
  }
  const r = table().restore(['aKeyOfLater', 'tighteningsLost']);
  assert.deepStrictEqual(r.sessions, [{session: ID(1), resume: HASH, state: MARKED}, {session: ID(2), resume: HASH2, state: STATE}]);
  assert.deepStrictEqual(r.tells, ['tighteningsLost']);
  // a runtime that reads it is told the table keeps it even with no row marked
  assert.deepStrictEqual(createSessionTable().restore(['tighteningsLost']), {type: 'restore', sessions: [], declines: [], reset: [], tells: ['tighteningsLost']});
});

test('a handoff keeps the mark: seeded into the next daemon, restored to a runtime that reads it', () => {
  const t = createSessionTable();
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  const tight = {overrides: [{name: 'requestTimeout', value: 20000, loosening: false, over: null, version: null}], locks: ['enabled'], formsLeft: 1, tighteningsLost: true};
  t.told({type: 'session-state', session: ID(1), state: tight});
  const next = createSessionTable();
  assert.deepStrictEqual(next.seed(t.restore(KEEPS)), {kept: 1, loosened: 0});
  assert.deepStrictEqual(next.restore(KEEPS).sessions, [{session: ID(1), resume: HASH, state: tight}]);
});

test('a marked row left out for a runtime that can\'t read the mark leaves the table, its reset with it: that runtime never tells it gone', () => {
  const t = createSessionTable();
  // seeded from a handoff that dropped its confirmed loosening: reset holds it
  const loose = {name: 'maxOutputBytes', value: 268435456, loosening: true, over: 1048576, version: null};
  assert.deepStrictEqual(t.seed({sessions: [{session: ID(1), resume: HASH, state: {overrides: [loose], locks: [], formsLeft: 3, tighteningsLost: true}},
    {session: ID(2), resume: HASH2, state: EMPTY_STATE}], declines: []}).kept, 2);
  const r = t.restore([]);
  assert.deepStrictEqual(r.sessions.map((x) => x.session), [ID(2)]);
  assert.deepStrictEqual(r.reset, []);
  assert.strictEqual(t.size(), 1, 'the marked row is gone');
  // a later runtime that reads the mark gets nothing of it
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((x) => x.session), [ID(2)]);
});

test('the mark is sticky: a later unmarked state for that session keeps it (a refused session is never unrefused by a tell)', () => {
  const t = createSessionTable();
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: MARKED});
  const later = {overrides: [], locks: ['enabled', 'maxOutputBytes', 'module', 'requestTimeout'], formsLeft: 3};
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: later}), true);
  assert.deepStrictEqual(t.restore(KEEPS).sessions, [{session: ID(1), resume: HASH, state: Object.assign({}, later, {tighteningsLost: true})}]);
  // and a session told gone is gone, its mark with it
  t.told({type: 'session-gone', session: ID(1)});
  assert.strictEqual(t.size(), 0);
});

test('a full table of marked rows a runtime can\'t read: its restore frees them, and a new session is kept after it', () => {
  const t = createSessionTable();
  const id = (i) => i.toString(16).padStart(32, '0');
  for (let i = 1; i <= MAX_ROWS; i++) {
    t.told({type: 'session-resume', session: id(i), hash: HASH});
    t.told({type: 'session-state', session: id(i), state: MARKED});
  }
  assert.strictEqual(t.size(), MAX_ROWS);
  assert.strictEqual(t.told({type: 'session-resume', session: id(MAX_ROWS + 1), hash: HASH}), false, 'full: not kept');
  assert.deepStrictEqual(t.restore([]).sessions, []);
  assert.strictEqual(t.size(), 0);
  assert.strictEqual(t.told({type: 'session-resume', session: id(MAX_ROWS + 1), hash: HASH}), true);
});

test('restore with reads unknown (no ready: its wait ran out): marked rows held back, and kept for a later restore', () => {
  const t = createSessionTable();
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: MARKED});
  for (const reads of [null, undefined]) {
    const r = t.restore(reads);
    assert.deepStrictEqual(r.sessions, []);
    assert.strictEqual('tells' in r, false);
    assert.strictEqual(t.size(), 1, String(reads));
  }
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((x) => x.session), [ID(1)]);
});

test('a bad state told for a marked row never unmarks it: the row stays as it was, and a later unmarked state keeps the mark', () => {
  const t = createSessionTable();
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: MARKED});
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: {overrides: 'x', locks: [], formsLeft: 3}}), false);
  assert.strictEqual(t.size(), 1);
  const later = {overrides: [], locks: [], formsLeft: 3};
  t.told({type: 'session-state', session: ID(1), state: later});
  assert.deepStrictEqual(t.restore(KEEPS).sessions, [{session: ID(1), resume: HASH, state: Object.assign({}, later, {tighteningsLost: true})}]);
});

test('a bad state told for an unmarked row drops it with its reset entry', () => {
  const t = createSessionTable();
  const loose = {name: 'maxOutputBytes', value: 268435456, loosening: true, over: 1048576, version: null};
  t.seed({sessions: [{session: ID(1), resume: HASH, state: {overrides: [loose], locks: [], formsLeft: 3}}], declines: []});
  t.told({type: 'session-state', session: ID(1), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: EMPTY_STATE});
  assert.deepStrictEqual(t.restore(KEEPS).reset, []);
});

// the shared vectors' restoreRows.lostMark (countinghouse's restore.js): the
// table keeps what the runtime reads, sends each accepted row as it is with
// the vectors' tells, never sends a mark without them, and never keeps a mark
// that is not true
test('the shared vectors\' lostMark: each accepted row kept and sent with tells; a mark only with tells; a mark not true never kept', () => {
  const L = require('./vectors/restore-rows.json').restoreRows.lostMark;
  assert.deepStrictEqual([...KEEPS], L.restoreReads);
  for (const c of L.accepted) {
    const t = createSessionTable();
    assert.strictEqual(t.told({type: 'session-resume', session: c.row.session, hash: c.row.resume}), true, c.why);
    assert.strictEqual(t.told({type: 'session-state', session: c.row.session, state: c.row.state}), true, c.why);
    const r = t.restore(L.restoreReads);
    assert.deepStrictEqual(r.sessions, [c.row], c.why);
    assert.deepStrictEqual(r.tells, L.tells, c.why);
    // to a runtime that doesn't read the mark: a marked row never, so never without tells
    const marked = c.row.state.tighteningsLost === true;
    const other = createSessionTable();
    other.told({type: 'session-resume', session: c.row.session, hash: c.row.resume});
    other.told({type: 'session-state', session: c.row.session, state: c.row.state});
    const o = other.restore([]);
    assert.strictEqual('tells' in o, false, c.why);
    assert.deepStrictEqual(o.sessions.length, marked ? 0 : 1, c.why);
  }
  for (const c of L.refused.filter((x) => x.row.state.tighteningsLost !== undefined && x.row.state.tighteningsLost !== true)) {
    const t = createSessionTable();
    t.told({type: 'session-resume', session: c.row.session, hash: c.row.resume});
    assert.strictEqual(t.told({type: 'session-state', session: c.row.session, state: c.row.state}), false, c.why);
  }
});

// a handoff is JSON any process of this user could write: a "__proto__" key in
// a state never becomes the row's prototype (read through it, the row would
// be marked; serialized, unmarked). The mark is read one way, an own property
// exactly true, and such a state is refused, as any other key is
test('a handoff state carrying "__proto__" is refused: it never reads as marked, nor is handed on unmarked', () => {
  const t = createSessionTable();
  const handoff = JSON.parse(`{"sessions":[{"session":"${ID(1)}","resume":"${HASH}","state":{"__proto__":{"tighteningsLost":true},"overrides":[],"locks":[],"formsLeft":3}}],"declines":[]}`);
  assert.deepStrictEqual(t.seed(handoff), {kept: 0, loosened: 0});
  assert.strictEqual(t.size(), 0);
  assert.deepStrictEqual(t.restore(KEEPS.slice()).sessions, []);
});

// a marked row with no resume hash is never restored, so a runtime that can't
// read the mark frees it as it frees one with a hash (held only while the
// reads are unknown)
test('a marked row with no resume hash is freed by a restore to a runtime that can\'t read the mark; kept while the reads are unknown', () => {
  const t = createSessionTable();
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: Object.assign({}, EMPTY_STATE, {tighteningsLost: true})}), true);
  t.restore(null);
  assert.strictEqual(t.size(), 1, 'reads unknown: kept');
  t.restore([]);
  assert.strictEqual(t.size(), 0, 'a known non-reader: freed');
});

// A state the table never kept (the table full, or a state it refuses) leaves
// a trace: that session's later resume hash makes no row, so a restart never
// restores it at the empty state, looser than it was (its runtime told the
// state once, and tells it again only when it changes). The trace goes with
// the session's end, and with a restore: the new runtime never had that
// session, so what it tells of it is whole.
const BIG = {name: 'maxOutputBytes', value: 512 * 1024 * 1024, loosening: false, over: null, version: null};

test('a marked state not kept because the table is full: a later resume hash makes no row, and a restart never restores it unmarked', () => {
  const t = createSessionTable({warn: () => {}});
  for (let i = 1; i <= MAX_ROWS; i++) t.told({type: 'session-resume', session: ID(i), hash: HASH});
  const s = ID(MAX_ROWS + 1);
  assert.strictEqual(t.told({type: 'session-state', session: s, state: MARKED}), false, 'full: not kept');
  t.told({type: 'session-gone', session: ID(1)});
  assert.strictEqual(t.told({type: 'session-resume', session: s, hash: HASH2}), false, 'its resume hash makes no row');
  assert.strictEqual(t.told({type: 'session-state', session: s, state: EMPTY_STATE}), false, 'nor a later state');
  const r = t.restore(KEEPS);
  assert.strictEqual(r.sessions.some((x) => x.session === s), false);
  assert.strictEqual(r.sessions.length, MAX_ROWS - 1);
});

test('a marked state the table refuses (outside its bounds) on an unmarked row: the row goes, and a later resume hash makes none', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.told({type: 'session-state', session: ID(1), state: STATE});
  const out = {overrides: [BIG], locks: [], formsLeft: 3, tighteningsLost: true};
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: out}), false);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH2}), false);
  assert.deepStrictEqual(t.restore(KEEPS).sessions, []);
  assert.strictEqual(t.size(), 0);
});

test('an unmarked state the table refuses: a later resume hash makes no row either (its tightenings were in it)', () => {
  const t = createSessionTable({warn: () => {}});
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: {overrides: [BIG], locks: ['pack'], formsLeft: 3}}), false);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), false);
  assert.deepStrictEqual(t.restore(KEEPS).sessions, []);
});

test('a state not kept is forgotten at the session\'s end, and at a restore (a new runtime tells it whole)', () => {
  const t = createSessionTable({warn: () => {}});
  const bad = {overrides: 'x', locks: [], formsLeft: 3};
  t.told({type: 'session-state', session: ID(1), state: bad});
  t.told({type: 'session-gone', session: ID(1)});
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), true, 'gone: forgotten');
  t.told({type: 'session-state', session: ID(2), state: bad});
  // (a new runtime starts a generation before its restore: the daemon's startRuntime)
  t.nextGeneration();
  t.restore(KEEPS);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(2), hash: HASH}), true, 'restored to a new runtime: forgotten');
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((x) => x.session), [ID(1), ID(2)]);
});

test('past MAX_UNKEPT states not kept, the next restore hands no session and the table starts over; declines are kept', () => {
  const warned = [];
  const t = createSessionTable({warn: (w) => warned.push(w)});
  t.told({type: 'decline', kind: 'pack', at: Date.now()});
  for (let i = 1; i <= 3; i++) t.told({type: 'session-resume', session: ID(i), hash: HASH});
  const bad = {overrides: 'x', locks: [], formsLeft: 3};
  for (let i = 0; i <= MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: bad});
  t.nextGeneration();
  const r = t.restore(KEEPS);
  assert.deepStrictEqual(r.sessions, [], 'one it forgot could be among them: none is handed');
  assert.deepStrictEqual(r.tells, KEEPS, 'the runtime still learns the table keeps the mark');
  assert.strictEqual(r.declines.length, 1);
  assert.strictEqual(t.size(), 0, 'rows a runtime is never handed are never told gone: they go');
  assert.ok(warned.some((w) => /no session/.test(w)), warned.join(' | '));
  // and the table is as new after it
  t.told({type: 'session-resume', session: ID(1000), hash: HASH});
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((x) => x.session), [ID(1000)]);
});

test('MAX_UNKEPT states not kept, and no more: the restore is as usual', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  const bad = {overrides: 'x', locks: [], formsLeft: 3};
  for (let i = 0; i < MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: bad});
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((x) => x.session), [ID(1)]);
});

test('a session not kept, then told gone: a new session after it, sharing nothing, is kept and restored as usual', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-state', session: ID(1), state: {overrides: 'x', locks: [], formsLeft: 3}});
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), false, 'not kept: no row');
  t.told({type: 'session-gone', session: ID(1)});
  assert.strictEqual(t.told({type: 'session-resume', session: ID(2), hash: HASH2}), true);
  assert.strictEqual(t.told({type: 'session-state', session: ID(2), state: STATE}), true);
  assert.deepStrictEqual(t.restore(KEEPS).sessions, [{session: ID(2), resume: HASH2, state: STATE}]);
});

test('past MAX_UNKEPT by the full table (sessions it had no room for): the next restore hands no session', () => {
  const t = createSessionTable({warn: () => {}});
  for (let i = 1; i <= MAX_ROWS; i++) t.told({type: 'session-resume', session: ID(i), hash: HASH});
  assert.ok(MAX_UNKEPT > MAX_ROWS, 'a full table and a burst beside it, before every session is refused');
  for (let i = 0; i < MAX_UNKEPT; i++) assert.strictEqual(t.told({type: 'session-state', session: ID(5000 + i), state: STATE}), false);
  assert.strictEqual(t.restore(KEEPS.slice()).sessions.length, MAX_ROWS, 'at the bound: as usual');
  for (let i = 1; i <= MAX_ROWS; i++) t.told({type: 'session-resume', session: ID(i), hash: HASH});
  for (let i = 0; i <= MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(5000 + i), state: STATE});
  assert.deepStrictEqual(t.restore(KEEPS).sessions, []);
});

test('past MAX_UNKEPT, a handoff carries no session: the next daemon seeds none', () => {
  const t = createSessionTable({warn: () => {}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  for (let i = 0; i <= MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: {overrides: 'x', locks: [], formsLeft: 3}});
  const next = createSessionTable({warn: () => {}});
  assert.deepStrictEqual(next.seed(t.restore(KEEPS)), {kept: 0, loosened: 0});
  assert.strictEqual(next.size(), 0);
});

test('restore(reads, {sessions: false}) (the daemon\'s, when a runtime before still runs): no session, the rows and resets gone; declines and tells as usual', () => {
  const warned = [];
  const t = createSessionTable({warn: (w) => warned.push(w)});
  const loose = {name: 'maxOutputBytes', value: 268435456, loosening: true, over: 1048576, version: null};
  t.seed({sessions: [{session: ID(1), resume: HASH, state: {overrides: [loose], locks: [], formsLeft: 3}}], declines: [{kind: 'pack', at: Date.now()}]});
  t.told({type: 'session-resume', session: ID(2), hash: HASH2});
  const r = t.restore(KEEPS.slice(), {sessions: false});
  assert.deepStrictEqual(r.sessions, []);
  assert.deepStrictEqual(r.reset, []);
  assert.deepStrictEqual(r.tells, KEEPS);
  assert.strictEqual(r.declines.length, 1);
  assert.strictEqual(t.size(), 0, 'rows no runtime is handed are never told gone: they go');
  assert.deepStrictEqual(warned, [], 'the daemon says why, not the table');
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  assert.deepStrictEqual(t.restore(KEEPS).reset, [], 'its reset went with the rows');
});

// refused() runs only when the current runtime refused its restore, after
// that restore() already forgot every trace: one there now was told since,
// by a live runtime, and stays
test('refused() keeps what was not kept: a trace told after the restore stays, and that session\'s resume still makes no row', () => {
  const t = createSessionTable({warn: () => {}});
  t.nextGeneration();
  t.restore(KEEPS);
  assert.strictEqual(t.told({type: 'session-state', session: ID(1), state: {overrides: 'x', locks: [], formsLeft: 3}}), false);
  t.refused('CONTROL_BAD_RESTORE');
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), false, 'the trace outlives refused()');
  assert.deepStrictEqual(t.restore(KEEPS).sessions, []);
});

test('refused() keeps the overflow: past MAX_UNKEPT, a refused() still leaves the next restore handing no session', () => {
  const t = createSessionTable({warn: () => {}});
  t.nextGeneration();
  t.restore(KEEPS);
  for (let i = 0; i <= MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.refused('CONTROL_BAD_RESTORE');
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions, [], 'the next runtime is handed no session');
});

test('past MAX_UNKEPT: the bound is said once, as it is passed; the restore that hands no session says so, once', () => {
  const warned = [];
  const t = createSessionTable({warn: (w) => warned.push(w)});
  const bad = {overrides: 'x', locks: [], formsLeft: 3};
  const passed = `more than ${MAX_UNKEPT} sessions' states were not kept; the next restart restores no session`;
  const restored = 'this restart restores no session: more states were not kept than the table remembers';
  for (let i = 0; i < MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: bad});
  assert.strictEqual(warned.filter((w) => w === passed).length, 0, 'at the bound: not said');
  for (let i = MAX_UNKEPT; i < MAX_UNKEPT + 3; i++) t.told({type: 'session-state', session: ID(1000 + i), state: bad});
  assert.strictEqual(warned.filter((w) => w === passed).length, 1, 'past it: said once, however many more');
  assert.strictEqual(warned.filter((w) => w === restored).length, 0);
  t.nextGeneration();
  t.restore(KEEPS);
  assert.strictEqual(warned.filter((w) => w === restored).length, 1);
  t.nextGeneration();
  t.restore(KEEPS);
  assert.strictEqual(warned.filter((w) => w === restored).length, 1, 'the next restore is as usual');
});

test('past MAX_UNKEPT, the restore that hands no session drops the handoff\'s reset too: never told to a later runtime', () => {
  const t = createSessionTable({warn: () => {}});
  const loose = {name: 'maxOutputBytes', value: 268435456, loosening: true, over: 1048576, version: null};
  t.seed({sessions: [{session: ID(1), resume: HASH, state: {overrides: [loose], locks: [], formsLeft: 3}}], declines: []});
  for (let i = 0; i <= MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: {overrides: 'x', locks: [], formsLeft: 3}});
  assert.deepStrictEqual(t.restore(KEEPS).reset, []);
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  assert.deepStrictEqual(t.restore(KEEPS).reset, [], 'its reset went with the rows');
});

// (a restore that hands no session, built late: the runtime already serves,
// and its own rows go with the rest; their sessions run on in it, and a
// later resume of one alone would restore it at the empty state)
test('a late restore that hands no session remembers the current runtime\'s own rows as not kept: their later resume makes no row', () => {
  for (const how of ['sessions: false']) {
    const t = createSessionTable({warn: () => {}});
    t.told({type: 'session-resume', session: ID(9), hash: HASH});
    t.nextGeneration();
    t.told({type: 'session-resume', session: ID(1), hash: HASH});
    t.told({type: 'session-state', session: ID(1), state: STATE});
    assert.deepStrictEqual(t.restore(KEEPS, {sessions: false}).sessions, [], how);
    assert.strictEqual(t.told({type: 'session-resume', session: ID(1), hash: HASH}), false, `${how}: its resume alone makes no row`);
    t.nextGeneration();
    assert.deepStrictEqual(t.restore(KEEPS).sessions, [], `${how}: never restored looser than it was`);
  }
});

test('seed() runs only before the first runtime starts: after nextGeneration() it takes nothing', () => {
  const t = createSessionTable({warn: () => {}});
  t.nextGeneration();
  const r = t.seed({sessions: [{session: ID(3), resume: HASH, state: {overrides: [], locks: ['pack'], formsLeft: 1}}], declines: [{kind: 'pack', at: Date.now()}]});
  assert.deepStrictEqual(r, {kept: 0, loosened: 0});
  assert.strictEqual(t.size(), 0);
});

test('earlier generations\' traces don\'t count toward MAX_UNKEPT: a runtime telling before its late restore passes the bound only on its own', () => {
  const warned = [];
  const t = createSessionTable({warn: (m) => warned.push(m)});
  t.nextGeneration();
  for (let i = 0; i < MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.nextGeneration();
  // (until the purge, a trace still holds: the move alone frees no id)
  assert.strictEqual(t.told({type: 'session-resume', session: ID(1000), hash: HASH}), false, 'an earlier trace holds after the move');
  t.told({type: 'session-state', session: ID(5), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.told({type: 'session-resume', session: ID(6), hash: HASH});
  t.told({type: 'session-state', session: ID(6), state: STATE});
  assert.ok(!warned.some((m) => m.includes('were not kept')), 'no bound passed');
  assert.deepStrictEqual(t.restore(KEEPS).sessions.map((r) => r.session), [ID(6)]);
  assert.strictEqual(t.told({type: 'session-resume', session: ID(5), hash: HASH}), false, 'its own trace stays');
});

test('told(decline, {gen}): a replaced runtime\'s decline carries its own, earlier generation; one not earlier is the current one\'s', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  const one = t.nextGeneration();
  const two = t.nextGeneration();
  assert.deepStrictEqual([one, two], [1, 2], 'nextGeneration() answers the generation it starts');
  t.told({type: 'decline', kind: 'zKindLater', at}, {gen: one});
  t.told({type: 'decline', kind: 'pack', at}, {gen: two + 5});
  t.told({type: 'decline', kind: 'enabled', at});
  t.restore(KEEPS);
  t.refused('CONTROL_BAD_RESTORE');
  assert.deepStrictEqual(t.restore(KEEPS).declines, [{kind: 'pack', at}, {kind: 'enabled', at}]);
});

test('a bad restore drops only the earlier declines it was handed: one an earlier runtime tells after the restore was built stays', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  t.told({type: 'decline', kind: 'zKindLater', at});
  const one = t.nextGeneration();
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).declines.map((d) => d.kind), ['zKindLater']);
  // (the replaced runtime, still running, after the restore went out)
  t.told({type: 'decline', kind: 'pack', at}, {gen: one});
  t.refused('CONTROL_BAD_RESTORE');
  assert.deepStrictEqual(t.restore(KEEPS).declines.map((d) => d.kind), ['pack'], 'never handed: not what it refused');
});

test('a no-session restore that traces the live runtime\'s rows past the bound says nothing then: the next restore says it', () => {
  const warned = [];
  const t = createSessionTable({warn: (m) => warned.push(m)});
  t.nextGeneration();
  for (let i = 0; i < MAX_UNKEPT; i++) t.told({type: 'session-state', session: ID(1000 + i), state: {overrides: 'x', locks: [], formsLeft: 3}});
  t.told({type: 'session-resume', session: ID(1), hash: HASH});
  warned.length = 0;
  assert.deepStrictEqual(t.restore(KEEPS, {sessions: false}).sessions, []);
  assert.deepStrictEqual(warned, [], 'a handoff\'s restore, the daemon exiting: no restart follows on this table');
  t.nextGeneration();
  assert.deepStrictEqual(t.restore(KEEPS).sessions, []);
  assert.strictEqual(warned.length, 1);
});

test('told(m, opts): a gen that is no earlier generation, or opts null, counts as the current one', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  t.told({type: 'decline', kind: 'zKindLater', at});
  t.nextGeneration();
  t.nextGeneration();
  assert.strictEqual(t.told({type: 'decline', kind: 'pack', at}, null), true);
  t.told({type: 'decline', kind: 'enabled', at}, {gen: 0});
  t.told({type: 'decline', kind: 'pack', at: at + 1}, {gen: -1});
  t.told({type: 'decline', kind: 'enabled', at: at + 1}, {gen: 1.5});
  t.restore(KEEPS);
  t.refused('CONTROL_BAD_RESTORE');
  assert.deepStrictEqual(t.restore(KEEPS).declines.map((d) => d.kind), ['pack', 'enabled', 'pack', 'enabled']);
});

test('past MAX_DECLINES, earlier generations\' declines go before the current runtime\'s own', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  const one = t.nextGeneration();
  t.nextGeneration();
  t.told({type: 'decline', kind: 'enabled', at});
  for (let i = 0; i < MAX_DECLINES; i++) t.told({type: 'decline', kind: 'pack', at: at + 1}, {gen: one});
  const r = t.restore(KEEPS).declines;
  assert.strictEqual(r.length, MAX_DECLINES);
  assert.strictEqual(r[0].kind, 'enabled', 'the current runtime\'s own stays');
});

test('past MAX_DECLINES with every decline the current runtime\'s, a replaced runtime\'s decline just told stays: the oldest goes', () => {
  const t = createSessionTable({warn: () => {}});
  const at = Date.now();
  const one = t.nextGeneration();
  t.nextGeneration();
  t.told({type: 'decline', kind: 'enabled', at});
  for (let i = 1; i < MAX_DECLINES; i++) t.told({type: 'decline', kind: 'pack', at: at + 1});
  t.told({type: 'decline', kind: 'enabled', at: at + 2}, {gen: one});
  const r = t.restore(KEEPS).declines;
  assert.strictEqual(r.length, MAX_DECLINES);
  assert.strictEqual(r[0].kind, 'pack', 'the oldest went');
  assert.deepStrictEqual(r[r.length - 1], {kind: 'enabled', at: at + 2}, 'the one just told stays');
});
