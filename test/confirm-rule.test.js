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
  assert.strictEqual(upgradeOp('1.0.1', '1.1.0'), 'forward-upgrade');
  assert.strictEqual(upgradeOp('1.1.0', '1.0.1'), 'upgrade-other');
  // (a newer version an automatic upgrade holds back is not forward: the one place, heldBack)
  for (const facts of [{major: true}, {breaking: true}, {adds: ['the pack x']}, {identity: ['a new publisher']}]) {
    assert.strictEqual(upgradeOp('1.0.1', '2.0.0', facts), 'upgrade-other', JSON.stringify(facts));
  }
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
    reader({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: true}});
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'conversation', 'a ceiling that allows it');
    ceilingModule.resetForTests();
    fs.writeFileSync(path.join(home, 'settings.json'), '{not json');
    assert.strictEqual(confirmBy('uninstall', {settings: settingsAt(where)}), 'terminal', 'unreadable');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
