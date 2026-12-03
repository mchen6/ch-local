'use strict';
require('./tmp-dirs');
// lib/control.js: start's side of the runtime's control channel. Requests
// wait for the runtime's {type: 'ready'} (countinghouse #210), at most a
// while for an older runtime that never says it; the teller says a text on
// stderr and tells it to the client, buffered until the channel is there,
// and says on stderr a notice the runtime did not take.
const test = require('node:test');
// (Node 22.16's runner: see test/keep-alive.js)
require('./keep-alive');
const assert = require('node:assert');
const {controlClient, teller} = require('../lib/control');

// a runtime that answers each request ok, and says ready when asked to
function fakeRuntime() {
  let listener = null;
  const sent = [];
  return {
    sent,
    ready: (codes) => listener(codes === undefined ? {type: 'ready'} : {type: 'ready', codes}),
    say: (m) => listener(m),
    child: {send: (m) => { sent.push(m); setImmediate(() => listener({id: m.id, ok: m.type !== 'refuse', code: m.type === 'refuse' ? 'CONTROL_UNKNOWN' : undefined})); }, onMessage: (fn) => { listener = fn; }}
  };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('a request waits for the runtime to say ready; then it goes, in order', async () => {
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 5000});
  const first = c.request({type: 'notice', text: 'a'});
  const second = c.request({type: 'set', name: 'requestTimeout'});
  await tick();
  assert.deepStrictEqual(rt.sent, [], 'nothing before ready');
  rt.ready();
  assert.strictEqual((await first).ok, true);
  assert.strictEqual((await second).ok, true);
  assert.deepStrictEqual(rt.sent.map((m) => m.type), ['notice', 'set']);
});

test('an older runtime that never says ready: requests go after readyMs', async () => {
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 50});
  const t = Date.now();
  assert.strictEqual((await c.request({type: 'notice', text: 'a'})).ok, true);
  assert.ok(Date.now() - t >= 40, 'waited for readyMs');
});

test('the teller: said at once, told once the channel is attached, and a notice not taken is said', async () => {
  const said = [];
  const n = teller((s) => said.push(s));
  n.tell('before');
  assert.deepStrictEqual(said, ['before']);
  assert.ok(n.told.has('before'));
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 0});
  n.attach(c);
  n.tell('after');
  await tick(50);
  assert.deepStrictEqual(rt.sent.filter((m) => m.type === 'notice').map((m) => [m.module, m.text]), [[null, 'before'], [null, 'after']]);
  // the runtime refuses it (an older one without notices): said on stderr
  const refusing = teller((s) => said.push(s));
  refusing.attach({request: async () => ({ok: false, code: 'CONTROL_UNKNOWN'})});
  refusing.tell('lost?');
  await tick();
  assert.ok(said.includes('the client was not told: lost? (CONTROL_UNKNOWN)'), said.join('\n'));
});

test('the teller: a control whose request rejects, or throws, is said on stderr; nothing is left unhandled', async () => {
  const said = [];
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const rejecting = teller((s) => said.push(s));
    rejecting.attach({request: () => Promise.reject(Object.assign(new Error('gone'), {code: 'ERR_IPC_CHANNEL_CLOSED'}))});
    rejecting.tell('one');
    const throwing = teller((s) => said.push(s));
    throwing.attach({request: () => { throw Object.assign(new Error('no'), {code: 'EPIPE'}); }});
    throwing.tell('two');
    await tick(50);
    assert.ok(said.includes('the client was not told: one (ERR_IPC_CHANNEL_CLOSED)'), said.join('\n'));
    assert.ok(said.includes('the client was not told: two (EPIPE)'), said.join('\n'));
    assert.deepStrictEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('the runtime asks start (may-elicit): answered by its r-id, with no type; unknown and throwing requests answer ok: false', async () => {
  let listener = null;
  const sent = [];
  const c = controlClient({send: (m) => sent.push(m), onMessage: (fn) => { listener = fn; }}, {readyMs: 0});
  c.onRequest('may-elicit', async (m) => ({mayElicit: false, why: `asked for ${m.client.name}`}));
  c.onRequest('boom', async () => { const e = new Error('no'); e.code = 'CONDITIONS_FAILED'; throw e; });
  listener({id: 'r1', type: 'may-elicit', client: {name: 'claude-code', version: '2.1.323'}});
  listener({id: 'r2', type: 'nope'});
  listener({id: 'r3', type: 'boom'});
  listener({id: 7, type: 'may-elicit', client: {name: 'x'}});   // not a runtime request id: ignored
  await tick();
  assert.deepStrictEqual([...sent].sort((a, b) => a.id.localeCompare(b.id)), [
    {id: 'r1', ok: true, mayElicit: false, why: 'asked for claude-code'},
    {id: 'r2', ok: false, code: 'CONTROL_UNKNOWN'},
    {id: 'r3', ok: false, code: 'CONDITIONS_FAILED'}
  ]);
});

test('close() settles every pending request at once, CONTROL_GONE, and refuses later ones (the review of #34)', async () => {
  const {controlClient} = require('../lib/control');
  let deliver = null;
  const c = controlClient({send: () => {}, onMessage: (fn) => { deliver = fn; }}, {timeoutMs: 30000, readyMs: 0});
  deliver({type: 'ready'});
  const pending = c.request({type: 'restore'});
  await new Promise((r) => setTimeout(r, 20));
  const t0 = Date.now();
  c.close();
  const answer = await pending;
  assert.strictEqual(answer.ok, false);
  assert.strictEqual(answer.code, 'CONTROL_GONE');
  assert.ok(Date.now() - t0 < 1000, 'at once, not at the 30 s timeout');
  assert.strictEqual((await c.request({type: 'x'})).code, 'CONTROL_GONE');
});

// (the runtime cuts a notice at 200 characters: what the client is told is
// fitted around its command; what is said here is whole)
test('the teller: a line past a notice\'s cut is told fitted, its command whole, and said whole; so is one told before the channel is there', async () => {
  const said = [];
  const n = teller((s) => said.push(s));
  const cmd = `node "/home/${'u'.repeat(90)}/bin/ch-local.js" restart`;
  const line = (w) => `${w} could not be stopped in place after a credential was removed or changed: run \`${cmd}\` now to stop it`;
  assert.ok([...line('before')].length > 200);
  n.tell(line('before'));
  const rt = fakeRuntime();
  n.attach(controlClient(rt.child, {readyMs: 0}));
  n.tell(line('after'));
  n.tell('short');
  await tick(50);
  const sent = rt.sent.filter((m) => m.type === 'notice').map((m) => m.text);
  assert.deepStrictEqual(said, [line('before'), line('after'), 'short']);
  assert.ok(n.told.has(line('before')));
  assert.strictEqual(sent.length, 3);
  for (const [i, w] of [[0, 'before'], [1, 'after']]) {
    assert.ok([...sent[i]].length <= 200, sent[i]);
    assert.ok(sent[i].startsWith(w) && sent[i].endsWith(`\`${cmd}\` now to stop it`), sent[i]);
  }
  assert.strictEqual(sent[2], 'short');
});

// (the runtime cuts a line with no command itself, and cleans it: quotes and
// paths are not rewritten here)
test('the teller: a line past the cut with no command, or told as it is, reaches the runtime as it is', async () => {
  const n = teller(() => {});
  const rt = fakeRuntime();
  n.attach(controlClient(rt.child, {readyMs: 0}));
  const plain = `could not do it (EPERM, rename "C:\\Users\\me\\${'d'.repeat(200)}" -> "x")`;
  const upgraded = `upgraded ch-local 0.1.0 -> 0.1.1; node "/home/alexandra/.countinghouse/bin/ch-local.js" rollback undoes it; pack foo was withdrawn in this release and was not started; \`node "/home/alexandra/.countinghouse/bin/ch-local.js" remove-pack foo\` removes it`;
  n.tell(plain);
  n.tell(upgraded, {fit: false});
  await tick(50);
  assert.deepStrictEqual(rt.sent.filter((m) => m.type === 'notice').map((m) => m.text), [plain, upgraded]);
});

// The codes the runtime answers with, as THIS runtime said them in its ready
// (countinghouse's control channel): never read from what is installed on
// disk, which an upgrade changes under a runtime still running. Anything but
// a bounded list of CONTROL_ names is not knowing them, and an older runtime
// that sends none, or no ready at all, does not speak them.
test('speaks: the codes of this runtime\'s ready, a bounded list of CONTROL_ names; none, or anything else, is not knowing them', async () => {
  const said = async (codes) => { const rt = fakeRuntime(); const c = controlClient(rt.child, {readyMs: 5000}); rt.ready(codes); await tick(); return c; };
  const c = await said(['CONTROL_FAILED', 'CONTROL_LOADED_ALREADY', 'CONTROL_NOT_LOADED']);
  assert.deepStrictEqual([c.speaks('CONTROL_LOADED_ALREADY'), c.speaks('CONTROL_NOT_LOADED'), c.speaks('CONTROL_STILL_UNLOADING')], [true, true, false]);
  for (const codes of [undefined, null, 'CONTROL_LOADED_ALREADY', [7], ['loaded-already'], Array.from({length: 65}, (x, i) => `CONTROL_X${i}`)]) {
    assert.strictEqual((await said(codes)).speaks('CONTROL_LOADED_ALREADY'), false, String(JSON.stringify(codes)).slice(0, 60));
  }
  // (no ready: an older runtime still, gone past readyMs)
  const rt = fakeRuntime();
  const old = controlClient(rt.child, {readyMs: 10});
  await tick(40);
  assert.strictEqual(old.speaks('CONTROL_LOADED_ALREADY'), false);
});

// The runtime's ready names the optional row keys it reads in a restore
// (countinghouse lib/control-channel.js restoreReads): the daemon sends one
// only to a runtime that named it, so a restore is built when it goes, after
// the ready, never when it is queued.
test('a request given as a function is built when it goes, after ready: it sees the runtime\'s restoreReads', async () => {
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 5000});
  assert.strictEqual(c.reads(), null, 'unknown before ready');
  const p = c.request(() => ({type: 'restore', reads: c.reads()}));
  await tick();
  rt.say({type: 'ready', codes: ['CONTROL_BAD_RESTORE'], restoreReads: ['tighteningsLost', 'aKeyOfLater']});
  assert.strictEqual((await p).ok, true);
  assert.deepStrictEqual(rt.sent[0].reads, ['tighteningsLost', 'aKeyOfLater'], 'a name it doesn\'t know is handed on: the table reads only its own');
});

test('restoreReads: an older runtime\'s ready (none), or one not a bounded list of key names, is read as none', async () => {
  for (const restoreReads of [undefined, 'tighteningsLost', [1], ['a b'], ['x'.repeat(65)], Array.from({length: 17}, (_, i) => `k${i}`)]) {
    const rt = fakeRuntime();
    const c = controlClient(rt.child, {readyMs: 5000});
    rt.say(restoreReads === undefined ? {type: 'ready'} : {type: 'ready', restoreReads});
    assert.deepStrictEqual(c.reads(), [], JSON.stringify(restoreReads));
  }
  // and the ready's wait running out (a runtime that never said it, or one
  // slow to): unknown, never none -- what a slow runtime reads is not known
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 0});
  await c.request({type: 'notice', text: 'a'});
  assert.strictEqual(c.reads(), null);
});

test('restoreReads: a name not of a key\'s shape is ignored, the others kept', () => {
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 5000});
  rt.say({type: 'ready', restoreReads: ['tighteningsLost', 'packs_dropped', 7]});
  assert.deepStrictEqual(c.reads(), ['tighteningsLost']);
});

test('a request\'s builder never runs for a runtime that has ended: CONTROL_GONE, nothing built', async () => {
  const rt = fakeRuntime();
  const c = controlClient(rt.child, {readyMs: 30});
  let built = 0;
  const p = c.request(() => { built++; return {type: 'restore'}; });
  c.close();
  const answer = await p;
  await tick(60);
  assert.strictEqual(answer.code, 'CONTROL_GONE');
  assert.strictEqual(built, 0);
  assert.deepStrictEqual(rt.sent, []);
});
