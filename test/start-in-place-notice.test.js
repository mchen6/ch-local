'use strict';
require('./tmp-dirs');
// the notice in an open session when its home is upgraded or rolled back: under the shared runtime, and under a runtime
// of the client's own
const test = require('node:test');
const assert = require('node:assert');
const {layout} = require('../lib/home');
const {running, notices, editRecord, until, settled, stale, UPGRADED, NOTICE_MAX} = require('./in-place-helpers');

// in shared mode the shared runtime takes the release up by itself, so nothing is asked of the user: unless the shim
// moved with the release, when this session may not be able to use countinghouse until it restarts
test('a home upgraded or rolled back under the shared runtime: the notice says it switches by itself, or, the shim moved, that this session may need a restart', async () => {
  const SHIM = (version) => ({package: '@countinghouse/ch-shim-sample', version});
  const BY_ITSELF = 'the shared runtime switches to it by itself';
  const MAY = 'this session may not be able to use countinghouse until it restarts: restart it, or reconnect countinghouse in it (in Claude Code, /mcp)';
  for (const [self, how, before, after, says] of [
    ['0.1.9', 'upgraded', SHIM('0.5.0'), SHIM('0.5.0'), BY_ITSELF], ['0.2.1', 'rolled back', SHIM('0.5.0'), SHIM('0.5.0'), BY_ITSELF], ['0.1.9', 'upgraded', null, null, BY_ITSELF],
    ['0.1.9', 'upgraded', SHIM('0.5.0'), SHIM('0.6.0'), MAY], ['0.2.1', 'rolled back', SHIM('0.6.0'), SHIM('0.5.0'), MAY],
    // (set aside, or placed where none was recorded: the session's own shim is not the record's)
    ['0.1.9', 'upgraded', SHIM('0.5.0'), null, MAY], ['0.1.9', 'upgraded', null, SHIM('0.6.0'), MAY]
  ]) {
    const put = (home, shim) => editRecord(home, (r) => { const {shim: _, ...rest} = r; return shim == null ? rest : {...rest, shim}; });
    const s = await running({shared: true, beforeStart: (home) => put(home, before)});
    try {
      s.f.selfVersion = self;
      editRecord(s.home, (r) => ({...r, release: {version: '0.0.9', security: null}, ...(after != null ? {shim: after} : {shim: undefined})}));
      await until(() => notices(s).some(([, n]) => n.startsWith('ch-local in this home is now')));
      const line = `ch-local in this home is now 0.2.0 (${how}); ${says}`;
      assert.deepStrictEqual(notices(s).map(([, n]) => n).filter((n) => n.startsWith('ch-local in this home is now')), [line], JSON.stringify([before, after]));
      assert.ok(s.history().some((h) => h.change === 'release changed' && h.notice === line));
      // (whole within a notice's cut, the longest version and way counted)
      assert.ok([...line.replace('0.2.0', '10.10.10').replace('upgraded', 'rolled back')].length <= NOTICE_MAX);
    } finally {
      s.end();
      await s.done;
    }
  }
});

// (a shared runtime started again under the release it ran before: its start said the home has another, and names restart.
// The session's own shim is not the record's, so nothing more is said of it, by the first apply or a later change)
test('the shared runtime started in a home already on another release: the start\'s line alone, also after the record changes again', async () => {
  const s = await running({shared: true, selfVersion: '0.1.9', beforeStart: (home) => editRecord(home, (r) => ({...r, shim: {package: '@countinghouse/ch-shim-sample', version: '0.6.0'}}))});
  const mine = () => notices(s).map(([, n]) => n).filter((n) => n.startsWith('ch-local in this home is now'));
  const line = require('../lib/packs').staleLine('0.2.0', 'upgraded', layout({COUNTINGHOUSE_HOME: s.home}), true);
  try {
    await until(() => mine().length > 0);
    editRecord(s.home, (r) => ({...r, release: {version: '0.0.9', security: null}, shim: {package: '@countinghouse/ch-shim-sample', version: '0.7.0'}}));
    // (an apply begun after the change has ended: what it says is said by then)
    await settled(s);
    assert.deepStrictEqual(mine(), [line]);
  } finally {
    s.end();
    await s.done;
  }
});

test('a home upgraded under a runtime of the client\'s own: the client\'s restart is named, the shim moved or not', async () => {
  const s = await running({beforeStart: (home) => editRecord(home, (r) => ({...r, shim: {package: '@countinghouse/ch-shim-sample', version: '0.5.0'}}))});
  try {
    stale(s);
    editRecord(s.home, (r) => ({...r, release: {version: '0.0.9', security: null}, shim: {package: '@countinghouse/ch-shim-sample', version: '0.6.0'}}));
    await until(() => notices(s).some(([, n]) => n === UPGRADED(s.home)));
  } finally {
    s.end();
    await s.done;
  }
});
