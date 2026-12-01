'use strict';
require('./tmp-dirs');
// lib/confirm-rule.js: the one rule for where a change is confirmed. A forward upgrade (on verified
// versions) needs no terminal; the weakening operations do, unless the user turned that off; turning it
// off is a loosening, always at a terminal; anything unknown or unreadable is a terminal.
const test = require('node:test');
const assert = require('node:assert');
const {confirmBy, isForward, upgradeOp, atTerminal, OPS} = require('../lib/confirm-rule');

const on = {values: {}};
const off = {values: {confirmAtTerminal: false}};

test('the whole table: each op, with the confirmation at a terminal on and off', () => {
  const want = {
    'forward-upgrade': ['conversation', 'conversation'],
    'upgrade-other': ['terminal', 'conversation'],
    'loosen-setting': ['terminal', 'conversation'],
    'loosen-reset': ['terminal', 'conversation'],
    'rollback-past-fix': ['terminal', 'conversation'],
    uninstall: ['terminal', 'conversation']
  };
  assert.deepStrictEqual(Object.keys(want).sort(), [...OPS].sort());
  for (const [op, [whenOn, whenOff]] of Object.entries(want)) {
    assert.strictEqual(confirmBy(op, {settings: on}), whenOn, `${op}, on`);
    assert.strictEqual(confirmBy(op, {settings: off}), whenOff, `${op}, off`);
  }
});

test('turning the confirmation off is at a terminal, even when it is off already; on is never a loosening', () => {
  for (const settings of [on, off]) {
    assert.strictEqual(confirmBy('loosen-setting', {settings, setting: 'confirmAtTerminal', next: false}), 'terminal');
  }
  // (another setting's loosening follows the opt-out as usual)
  assert.strictEqual(confirmBy('loosen-setting', {settings: off, setting: 'requestTimeout', next: 120000}), 'conversation');
});

test('fail closed: an unknown op, or settings that can\'t be read, is a terminal', () => {
  assert.strictEqual(confirmBy('something-new', {settings: off}), 'terminal');
  assert.strictEqual(confirmBy(undefined), 'terminal');
  assert.strictEqual(confirmBy('uninstall', {settings: {values: {}, error: 'SETTINGS_UNREADABLE'}}), 'terminal');
  assert.strictEqual(confirmBy('uninstall', {settings: null}), 'terminal');
  assert.strictEqual(confirmBy('uninstall', {settings: {values: {confirmAtTerminal: 'false'}}}), 'terminal', 'only the value false turns it off');
  assert.strictEqual(atTerminal({values: {confirmAtTerminal: true}}), true);
});

test('forward is a newer version by semver precedence; a downgrade, the same version or one that can\'t be compared is not', () => {
  assert.strictEqual(isForward('1.0.1', '1.1.0'), true);
  assert.strictEqual(isForward('1.1.0-rc.1', '1.1.0'), true);
  assert.strictEqual(isForward('1.1.0', '1.0.1'), false);
  assert.strictEqual(isForward('1.1.0', '1.1.0'), false);
  assert.strictEqual(isForward('1.1.0', '1.1.0+build.2'), false, 'build metadata is no newer version');
  assert.strictEqual(isForward('1.1.0', 'latest'), false);
  assert.strictEqual(isForward(undefined, '1.2.0'), false);
  const none = {major: false, breaking: false, adds: [], identity: []};
  assert.strictEqual(upgradeOp('1.0.1', '1.1.0', none), 'forward-upgrade');
  // (facts missing or malformed: not forward, fail closed)
  assert.strictEqual(upgradeOp('1.0.1', '1.1.0'), 'upgrade-other');
  assert.strictEqual(upgradeOp('1.0.1', '1.1.0', {major: false}), 'upgrade-other');
  // (run by a ch-local other than the installed one: what it adds is judged against the wrong pins)
  assert.strictEqual(upgradeOp('1.0.1', '1.1.0', {...none, running: '1.1.0'}), 'upgrade-other');
  assert.strictEqual(upgradeOp('1.0.1', '1.1.0', {...none, running: '1.0.1'}), 'forward-upgrade');
  assert.strictEqual(upgradeOp('1.1.0', '1.0.1'), 'upgrade-other');
  // (a newer version an automatic upgrade holds back is not forward: the one place, heldBack)
  const {heldBack} = require('../lib/confirm-rule');
  for (const [facts, why] of [[{major: true}, 'major'], [{breaking: true}, 'breaking'], [{adds: ['the pack x']}, 'adds'], [{identity: ['a new builder']}, 'identity'],
    [{running: '9.0.0'}, 'running']]) {
    const full = {...none, installed: '1.0.1', ...facts};
    assert.strictEqual(heldBack(full), why, JSON.stringify(facts));
    assert.strictEqual(upgradeOp('1.0.1', '1.1.0', full), 'upgrade-other', JSON.stringify(facts));
  }
  assert.strictEqual(heldBack({major: true}), 'unknown', 'partial facts: unknown');
  assert.strictEqual(upgradeOp('1.0.1', '1.0.2', {major: false, breaking: false, adds: [], identity: []}), 'forward-upgrade');
});

// The gates, through the one rule: a loosening setting from the agent's shell is refused unless the
// opt-out is off; turning the opt-out off is refused there; turning it on is never refused
test('settings set: the opt-out off lets a loosening through outside a terminal; turning it off never does; on always does', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const {cliSet} = require('../lib/cli-change');
  const {layout} = require('../lib/home');
  const {fakeIo} = require('./fake-io');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-confirm-'));
  const where = layout({COUNTINGHOUSE_HOME: home});
  const shell = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}});
  // (a loosening: requestTimeout raised, from the default 60 s)
  assert.strictEqual((await cliSet(where, 'requestTimeout', '90s', shell())).code, 2);
  // (turning the opt-out off from the shell: refused)
  assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'off', shell())).code, 2);
  // (at a terminal: asked, and made)
  const tty = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, answers: ['y']}), {interactive: true});
  assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'off', tty)).code, 0, tty.err);
  // (now the loosening passes from the shell, recorded as confirmed in conversation)
  assert.strictEqual((await cliSet(where, 'requestTimeout', '90s', shell())).code, 0);
  const history = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(history.filter((h) => h.setting === 'requestTimeout').pop().confirmed, 'conversation');
  // (off again from the shell, off already: no change, so nothing is loosened or asked)
  assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'off', shell())).code, 0, 'the same value: no change, nothing loosened');
  // (and the counted off still counts: nothing was written; a loosening still passes from the shell)
  assert.strictEqual(history.length, fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').length, 'no line written');
  assert.strictEqual((await cliSet(where, 'requestTimeout', '95s', shell())).code, 0, 'still off');
  // (on, from the shell: a tightening, never refused)
  assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'on', shell())).code, 0);
  assert.strictEqual((await cliSet(where, 'requestTimeout', '100s', shell())).code, 2, 'back at a terminal');
  fs.rmSync(home, {recursive: true, force: true});
});

test('settingsAt: confirmAtTerminal off counts only as the history records it; a hand edit, or a file that can\'t be read, is a terminal', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const {settingsAt, statusLine} = require('../lib/confirm-rule');
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-confirm-'));
  const where = layout({COUNTINGHOUSE_HOME: home});
  try {
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'nothing set: the default');
    assert.match(statusLine(where), /are confirmed at a terminal \(the default\)$/);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'a hand edit');
    assert.match(statusLine(where), /are confirmed at a terminal\. settings\.json says confirmAtTerminal is off, but that wasn't set through ch-local, so it doesn't count; to turn it off, run `.*settings set confirmAtTerminal off` at a terminal$/);
    fs.rmSync(path.join(home, 'settings.json'));
    setSetting(where, 'confirmAtTerminal', 'off', {by: 'cli', mayLoosen: true, confirmed: 'cli'});
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'conversation', 'set by ch-local');
    assert.match(statusLine(where), /are confirmed in conversation too \(confirmAtTerminal is off\)$/);
    // (an operator's ceiling that forbids it, or can't be trusted, read at each gate: a terminal again,
    // whenever it came; the runtime's reader stubbed as test/ceiling.test.js does)
    const ceilingModule = require('../lib/ceiling');
    const reader = (ceiling) => {
      ceilingModule.resetForTests();
      const dir = path.join(where.app, 'node_modules', 'countinghouse', 'lib');
      fs.mkdirSync(dir, {recursive: true});
      fs.writeFileSync(path.join(dir, 'settings-ceiling.js'), `module.exports = {readCeiling: () => (${JSON.stringify(ceiling)})};\n`);
    };
    reader({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: ['confirmAtTerminal'], conversation: true}});
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'forbidden by the ceiling');
    reader({state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it is writable by others'});
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'a ceiling that can\'t be trusted');
    // (the key an operator can write today: "conversation": false forbids conversational loosening entirely)
    reader({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: false}});
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'conversation forbidden by the ceiling');
    assert.match(statusLine(where), /are confirmed at a terminal: this machine's operator ceiling keeps them there, though confirmAtTerminal is off$/);
    assert.strictEqual(ceilingModule.ceilingRefusal(ceilingModule.ceilingFor(where), 'confirmAtTerminal', false).code, 'SETTING_FORBIDDEN_BY_CEILING', 'and off is refused at set');
    assert.strictEqual(ceilingModule.ceilingRefusal(ceilingModule.ceilingFor(where), 'confirmAtTerminal', true), null, 'on never is');
    reader({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: true}});
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'conversation', 'a ceiling that allows it');
    ceilingModule.resetForTests();
    fs.writeFileSync(path.join(home, 'settings.json'), '{not json');
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'unreadable');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// A hand edit never counts, by any route (the Fable high on ch-local#252, 1): start's own report of it, or a
// set from a shell that finds the file already off
test('a hand-edited off stays uncounted after start reports it, and a shell set over it is refused', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const {settingsAt} = require('../lib/confirm-rule');
  const {readSettings} = require('../lib/settings');
  const {reportOutsideEdits} = require('../lib/outside-edits');
  const {cliSet} = require('../lib/cli-change');
  const {layout} = require('../lib/home');
  const {fakeIo} = require('./fake-io');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-confirm-'));
  const where = layout({COUNTINGHOUSE_HOME: home});
  try {
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    // (start reports the outside change, recording what it saw)
    reportOutsideEdits(where, readSettings(where), {say: () => {}});
    assert.ok(fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').includes('changed outside ch-local'), 'reported');
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'a reported hand edit');
    // (off from a shell over the uncounted off: a loosening from on, at a terminal only)
    const shell = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
    assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'off', shell)).code, 2, shell.err);
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'still');
    // (at a terminal it is asked, as a loosening from on, and then counts)
    const tty = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, answers: ['y']}), {interactive: true});
    assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'off', tty)).code, 0, tty.err);
    assert.match(tty.asked.join('|'), /Loosen confirmAtTerminal from on to off\?/);
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'conversation', 'set at a terminal');
    // (a reset puts it back on, and a later hand edit to off doesn't count)
    require('../lib/settings').resetSettings(where, {by: 'cli'});
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'after a reset');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// The gates end to end (the Fable high on ch-local#252, 4): a loosening reset with the opt-out off passes from
// a shell, recorded as confirmed in conversation; a hand-edited off leaves it refused, said
test('settings reset: with confirmAtTerminal off, a loosening reset passes from a shell; a hand-edited off doesn\'t', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const {settings} = require('../lib/settings-command');
  const {setSetting} = require('../lib/settings');
  const {layout} = require('../lib/home');
  const {fakeIo} = require('./fake-io');
  for (const counted of [true, false]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-confirm-'));
    const where = layout({COUNTINGHOUSE_HOME: home});
    try {
      // (a tightened cap: a reset brings it back up, a loosening)
      setSetting(where, 'requestTimeout', '30s', {by: 'cli'});
      if (counted) setSetting(where, 'confirmAtTerminal', 'off', {by: 'cli', mayLoosen: true, confirmed: 'cli'});
      else {
        const file = path.join(home, 'settings.json');
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        doc.values.confirmAtTerminal = false;
        fs.writeFileSync(file, JSON.stringify(doc));
      }
      const shell = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
      const code = await settings({action: 'reset'}, shell);
      if (counted) {
        assert.strictEqual(code, 0, shell.err);
        assert.deepStrictEqual(shell.asked, []);
        const history = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.strictEqual(history.filter((h) => h.change === 'reset').pop().confirmed, 'conversation');
      } else {
        assert.strictEqual(code, 2);
        assert.match(shell.err, /a reset that loosens a guarding setting is confirmed at a terminal: run `[^`]*settings reset` in one/);
        assert.match(shell.err, /settings\.json says confirmAtTerminal is off, but that wasn't set through ch-local, so it doesn't count/);
      }
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  }
});

// The history scan, from the table shared with countinghouse (the same file there, read for its settings tool, which
// shows what ch-local applies): each case's lines and whether the off counts
test('historyCountsOff: the shared table, case by case', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const {historyCountsOff} = require('../lib/confirm-rule');
  const table = require('./fixtures/confirm-at-terminal-history.json');
  assert.ok(table.cases.length >= 15);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-confirm-'));
  try {
    for (const c of table.cases) {
      fs.writeFileSync(path.join(home, 'history.jsonl'), c.lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (c.lines.length > 0 ? '\n' : ''));
      assert.strictEqual(historyCountsOff({home}), c.countsOff, c.name);
    }
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// Matt (11-30, DECISIONS fd19506e; the Fable high on #260, M6): a change that adds trust through extraCaCerts -- a file
// or system -- is confirmed at a terminal always, even with confirmAtTerminal off; none (a tightening) never is refused
test('extraCaCerts: a file or system only at a terminal, even with the confirmations off; none from anywhere', async () => {
  for (const settings of [on, off]) {
    for (const next of ['/etc/ssl/company.pem', 'system']) assert.strictEqual(confirmBy('loosen-setting', {settings, setting: 'extraCaCerts', next}), 'terminal', `${next}`);
  }
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const {cliSet} = require('../lib/cli-change');
  const {layout} = require('../lib/home');
  const {fakeIo} = require('./fake-io');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-confirm-ca-')));
  const where = layout({COUNTINGHOUSE_HOME: home});
  try {
    fs.chmodSync(home, 0o700);
    const pem = path.join(home, 'ca.pem');
    fs.writeFileSync(pem, require('node:tls').rootCertificates[0] + '\n', {mode: 0o644});
    // (the confirmations turned off at a terminal, so the off counts)
    const tty = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, answers: ['y']}), {interactive: true});
    assert.strictEqual((await cliSet(where, 'confirmAtTerminal', 'off', tty)).code, 0, tty.err);
    for (const value of [pem, 'system']) {
      const shell = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
      assert.strictEqual((await cliSet(where, 'extraCaCerts', value, shell)).code, 2, `${value}: ${shell.err}`);
      assert.match(shell.err, /^ch-local: changing extraCaCerts to .+ loosens a guarding setting, which is confirmed at a terminal: run `[^`]*settings set extraCaCerts (?:system|\S+ca\.pem|"[^"]+ca\.pem")` in one; nothing was changed$/m, 'the terminal-only words, naming the command (business, 11-30)');
    }
    assert.strictEqual(require('../lib/settings').readSettings(where).values.extraCaCerts, undefined, 'nothing stored');
    const yes = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, answers: ['y']}), {interactive: true});
    assert.strictEqual((await cliSet(where, 'extraCaCerts', pem, yes)).code, 0, yes.err);
    const shell = fakeIo({env: {COUNTINGHOUSE_HOME: home}});
    assert.strictEqual((await cliSet(where, 'extraCaCerts', 'none', shell)).code, 0, `none from a shell: ${shell.err}`);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
