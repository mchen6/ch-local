'use strict';
require('./tmp-dirs');
// the notice in an open session when its home is upgraded or rolled back: under the shared runtime, and under a runtime
// of the client's own
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {layout} = require('../lib/home');
const {chLocal} = require('../lib/command-line');
const {sharedStaleLine, staleLine, byItselfLine} = require('../lib/packs');
const {running, notices, editRecord, until, settled, stale, UPGRADED, NOTICE_MAX} = require('./in-place-helpers');

// in shared mode the shared runtime usually takes the release up by itself, so the notice says that, and the command for
// when it doesn't: unless the shim moved with the release, when this session may not be able to use countinghouse until
// it restarts
test('a home upgraded or rolled back under the shared runtime: the notice says it usually restarts by itself, and how to restart it, or, the shim moved, that this session may need a restart', async () => {
  const SHIM = (version) => ({package: '@countinghouse/ch-shim-sample', version});
  const MAY = '; this session may not be able to use countinghouse until it restarts: restart it, or reconnect countinghouse in it (in Claude Code, /mcp)';
  for (const [self, how, before, after, says] of [
    ['0.1.9', 'upgraded', SHIM('0.5.0'), SHIM('0.5.0'), null], ['0.2.1', 'rolled back', SHIM('0.5.0'), SHIM('0.5.0'), null], ['0.1.9', 'upgraded', null, null, null],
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
      const head = `ch-local in this home is now 0.2.0 (${how})`;
      // (which of the lines: by the length of this home's path, the next test)
      const line = says != null ? `${head}${says}` : sharedStaleLine('0.2.0', how, before, after, layout({COUNTINGHOUSE_HOME: s.home}));
      assert.deepStrictEqual(notices(s).map(([, n]) => n).filter((n) => n.startsWith('ch-local in this home is now')), [line], JSON.stringify([before, after]));
      assert.ok(s.history().some((h) => h.change === 'release changed' && h.notice === line));
      // (whole within a notice's cut, the longest version and way counted)
      if (says != null) assert.ok([...line.replace('0.2.0', '10.10.10').replace('upgraded', 'rolled back')].length <= NOTICE_MAX);
    } finally {
      s.end();
      await s.done;
    }
  }
});

test('the notice of a release change under the shared runtime: whole in a default home on every system, the command alone where it doesn\'t fit; never cut', () => {
  const command = (p) => `\`node "${p}" restart\``;
  for (const [installed, how, file, whole] of [
    ['10.10.10', 'rolled back', '/home/alexandra/.countinghouse/bin/ch-local.js', true],
    ['10.10.10', 'rolled back', '/Users/firstname.lastname/.countinghouse/bin/ch-local.js', true],
    ['10.10.10', 'rolled back', 'C:\\Users\\firstname.lastname\\AppData\\Local\\countinghouse\\bin\\ch-local.js', true],
    ['1.1.0', 'upgraded', 'C:\\Users\\firstname.longer-lastname\\AppData\\Local\\countinghouse\\bin\\ch-local.js', true],
    ['1.1.0', 'upgraded', `/${'h'.repeat(100)}/bin/ch-local.js`, false]
  ]) {
    const head = `ch-local in this home is now ${installed} (${how})`;
    const line = byItselfLine(head, command(file));
    assert.strictEqual(line, whole ? `${head}. The runtime usually restarts by itself; to do it now, run ${command(file)}` : null, file);
    if (whole) assert.ok([...line].length <= NOTICE_MAX, file);
  }
  // (with the home's own launcher, the command is the launcher's, whole)
  const where = layout({COUNTINGHOUSE_HOME: path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-long-'))), 'h'.repeat(80))});
  fs.mkdirSync(path.dirname(where.launcher), {recursive: true});
  fs.writeFileSync(where.launcher, '');
  assert.strictEqual(sharedStaleLine('0.2.0', 'upgraded', null, null, where), staleLine('0.2.0', 'upgraded', where, true));
  assert.ok(chLocal(where, 'restart').startsWith('node '));
  assert.ok(staleLine('0.2.0', 'upgraded', where, true).includes(`\`${chLocal(where, 'restart')}\``));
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
