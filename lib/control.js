'use strict';
// start's side of the runtime's control channel (packs in place, part 2, plan
// Task B3; countinghouse's lib/control-channel.js): requests sent one at a
// time over the child's IPC fd, each answered by its id. A runtime that does
// not take control requests (one older than the channel) never answers: each
// request then fails at its timeout, and start says a restart is needed.
const TIMEOUT_MS = 30000;
// The runtime says {type: 'ready'} once it listens (countinghouse #210): a
// request sent before that was lost. Requests wait for it, and at most this
// long for an older runtime that never says it.
const READY_MS = 10000;
// The codes the runtime answers with, as its ready names them (countinghouse's
// control channel, CONTROL_CODES): THIS runtime's, said by it when it starts,
// never read from what is installed on disk, which an upgrade changes under a
// runtime still running. Kept only as a bounded list of CONTROL_ names; an
// older runtime sends none (or no ready at all), and is taken as not knowing
// them, so its answers are read as the older runtime's (fail closed).
const MAX_CODES = 64;
const CODE_NAME = /^CONTROL_[A-Z0-9_]{1,60}$/;
const codesOf = (v) => (Array.isArray(v) && v.length <= MAX_CODES && v.every((c) => typeof c === 'string' && CODE_NAME.test(c)) ? new Set(v) : null);
// The optional restore row keys the runtime reads, as its ready names them
// (restoreReads): a list of at most MAX_READS, of which the names of a
// key's shape are kept and any other entry ignored. What reads them takes
// only the names it keeps, so a later runtime's other names cost nothing.
// Not a list, or a longer one, is read as none: nothing optional is sent.
// (Neither reading loosens anything: a key the table keeps is a refusal,
// and a row it can't send is never resumed.) Until a ready arrives the
// reads are unknown (null), a ready wait that ran out included: what a
// slow runtime reads is not known.
const MAX_READS = 16;
const KEY_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const readsOf = (v) => Object.freeze(Array.isArray(v) && v.length <= MAX_READS ? v.filter((k) => typeof k === 'string' && KEY_NAME.test(k)) : []);

// child: {send(msg), onMessage(fn)}. -> {request(msg) -> Promise<reply>,
// onRequest(type, async (msg) -> fields)}
//
// The runtime asks start too (countinghouse part 3 P2, Task 4: may-elicit):
// {id: 'r<n>', type, ...}, answered {id, ok: true, ...fields} or {id, ok:
// false, code}, with no type (the runtime routes a reply by that).
function controlClient(child, {timeoutMs, readyMs} = {}) {
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) timeoutMs = TIMEOUT_MS;
  if (!(Number.isFinite(readyMs) && readyMs >= 0)) readyMs = READY_MS;
  let next = 1;
  let codes = null;   // this runtime's, from its ready, or null
  let reads = null;   // its restoreReads, from its ready; null (unknown) until then
  let isReady = null;
  const ready = new Promise((resolve) => { isReady = resolve; });
  // (the runtime's own ready, never the timeout's nor a close's: a start's progress, the daemon's to see)
  let toldReady = false;
  const readyFns = [];
  const readyTimer = setTimeout(() => isReady(), readyMs);
  if (typeof readyTimer.unref === 'function') readyTimer.unref();
  let chain = ready;
  const waiting = new Map();
  const handlers = new Map();
  const tellers = new Map();
  const answer = (m) => { try { child.send(m); } catch (err) { /* the runtime has gone */ } };
  child.onMessage((m) => {
    if (m != null && m.type === 'ready' && m.id === undefined) {
      codes = codesOf(m.codes); reads = readsOf(m.restoreReads); clearTimeout(readyTimer); isReady();
      if (!toldReady) { toldReady = true; for (const fn of readyFns.splice(0)) { try { fn(); } catch (err) { /* the caller's own */ } } }
      return;
    }
    // an unasked message, {type, ...} with no id (a session runtime's
    // 'listening', countinghouse C3): to its teller, if one is set
    if (m != null && m.id === undefined && typeof m.type === 'string') {
      const fn = tellers.get(m.type);
      if (fn != null) { try { fn(m); } catch (err) { /* the teller's own */ } }
      return;
    }
    if (m != null && typeof m.id === 'string' && /^r\d+$/.test(m.id) && typeof m.type === 'string') {
      const handler = handlers.get(m.type);
      if (handler == null) { answer({id: m.id, ok: false, code: 'CONTROL_UNKNOWN'}); return; }
      Promise.resolve().then(() => handler(m)).then(
        (fields) => answer({...fields, id: m.id, ok: true}),
        (err) => answer({id: m.id, ok: false, code: (err != null && typeof err.code === 'string') ? err.code : 'CONTROL_FAILED'}));
      return;
    }
    const w = (m != null) ? waiting.get(m.id) : null;
    if (w == null) return;
    waiting.delete(m.id);
    clearTimeout(w.timer);
    w.resolve(m);
  });
  let closed = false;
  const once = (msg) => new Promise((resolve) => {
    if (closed) return resolve({ok: false, code: 'CONTROL_GONE', message: 'the runtime has ended'});
    const id = next++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({id, ok: false, code: 'CONTROL_NO_ANSWER', message: `the runtime did not answer within ${timeoutMs} ms`});
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    waiting.set(id, {resolve, timer});
    try {
      child.send({...msg, id});
    } catch (err) {
      waiting.delete(id);
      clearTimeout(timer);
      resolve({id, ok: false, code: 'CONTROL_SEND_FAILED', message: err.message});
    }
  });
  return {
    // whether this runtime answers with `code` (false until its ready says so)
    speaks: (code) => codes != null && codes.has(code),
    // the optional restore row keys its ready named (null, unknown, until then)
    reads: () => reads,
    onRequest: (type, fn) => { handlers.set(type, fn); },
    onTold: (type, fn) => { tellers.set(type, fn); },
    // fn() once the runtime itself says it is ready (never on the ready wait's timeout, nor a close)
    onReady: (fn) => { if (toldReady) { try { fn(); } catch (err) { /* the caller's own */ } } else readyFns.push(fn); },
    // the runtime has ended: every pending request is settled now,
    // CONTROL_GONE, never left to its timeout, and later ones answer the same
    close: () => {
      closed = true;
      clearTimeout(readyTimer);
      isReady();
      for (const [id, w] of waiting) { clearTimeout(w.timer); w.resolve({id, ok: false, code: 'CONTROL_GONE', message: 'the runtime has ended'}); }
      waiting.clear();
    },
    // msg, or a function that builds it when it goes (after the ready, and
    // the requests before it)
    request: (msg) => {
      const p = chain.then(() => {
        // (a runtime that has ended: nothing built, as nothing is sent -- a
        // builder may take something once, as the table's restore takes its
        // reset list)
        if (closed) return {ok: false, code: 'CONTROL_GONE', message: 'the runtime has ended'};
        let m = msg;
        // (a builder that throws answers as a request that failed: never a
        // rejection left to the caller)
        try { if (typeof msg === 'function') m = msg(); } catch (err) { return {ok: false, code: 'CONTROL_FAILED', message: 'the request could not be built'}; }
        return once(m);
      });
      chain = p.catch(() => {});
      return p;
    }
  };
}

// Never silent (countinghouse part 3, section 5): a text said on stderr and
// told to the client as a notice (the next result of any tool, and
// notifications/message). Buffered until the control channel is attached,
// then sent; one the runtime did not take is said on stderr, so nothing is
// lost unsaid. told: every text so far, so the applier repeats none of
// start's. A notice goes to every open session (countinghouse M5a: no
// session has a view of its own); it names the module it is about, or null
// (the module form's notice: {type: 'notice', module, text}).
// -> {tell(text, {module, fit, about}?), attach(control), told}
function teller(say) {
  const buffered = [];
  const told = new Set();
  let control = null;
  // never a rejection left unhandled (that ends start on Node 15 and later):
  // a request that rejects is said, like one the runtime did not take
  const notTold = (text, code) => say(`the client was not told: ${text} (${code || 'failed'})`);
  const send = ({text, module}) => {
    let p;
    try { p = Promise.resolve(control.request({type: 'notice', module, text})); } catch (e) { p = Promise.reject(e); }
    p.then((r) => { if (r == null || r.ok !== true) notTold(text, r && r.code); }, (e) => notTold(text, e && e.code));
  };
  return {
    told,
    // (said whole; told fitted to the runtime's notice cut, its command whole.
    // A line with no command is told as it is, and so is one whose writer says
    // so, as where it quotes a stored value or puts its commands first: the
    // runtime cuts it at the end. about: the module it is about, named as long
    // as its name fits beside the command; notice: what the client is told
    // instead, by a writer that fitted it; or the notices, in order, that one line in the terminal is to the client:
    // an optional part's meaning and its command, each whole)
    tell(text, {module = null, fit = true, about = null, notice: given = null} = {}) {
      say(text);
      told.add(text);
      const notices = Array.isArray(given) ? given : [given != null ? given : (fit && /`[^`]*`/.test(text) ? require('./command-line').fitHeld(text, about) : text)];
      for (const notice of notices) if (control != null) send({text: notice, module}); else buffered.push({text: notice, module});
    },
    attach(c) {
      control = c;
      buffered.splice(0).forEach(send);
    }
  };
}

module.exports = {controlClient, teller, TIMEOUT_MS, READY_MS};
