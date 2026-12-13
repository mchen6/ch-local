'use strict';
require('./tmp-dirs');
// ch-local rollback [--yes] (plan Task 12; business review, 2026-11-12): an
// install over an existing one (today's upgrade, until upgrade installs from
// npm) keeps the previous release's programs, and rollback returns to them in
// one step, one level back.
// - It restores programs only (the runtime, packs and parts, and their record);
//   caches, usage records, settings, the identity secret and client entries stay.
// - A pack the older release lacks stays recorded but is not loaded, and status
//   says it needs the newer release.
// - Undoing a release marked as a security fix names it, says what it fixed
//   and asks; without a terminal it refuses unless --yes.
// - One pack got worse: that is remove-pack on the current release.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack, status} = require('../lib/packs-command');
const {rollback} = require('../lib/rollback');
const {installedPacks} = require('../lib/packs');
const {main} = require('../bin/ch-local');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm, pkgDir, record} = require('./install-helpers');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');
// a command as the home names it once an install wrote its launcher
// (lib/command-line.js), as a regular expression's source
const cmd = (h, args) => chLocal(layout({COUNTINGHOUSE_HOME: h}), args).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const REDACT = '@countinghouse/ch-step-redact';
const versionOf = (home, name) => JSON.parse(fs.readFileSync(path.join(pkgDir(home, name), 'package.json'), 'utf8')).version;
const DATA = {
  'store/kv.json': '{"k": 1}', 'store/.identity-secret': 'secret-identity', 'module_data/ch-access-github/x': 'x', 'usage/2026-11-12/1-2.jsonl': '{}\n',
  'data/pack-ci-failure-triage/acme__widgets/fingerprints.json': '{"version": 1, "runs": {}}', 'settings.json': '{"autoUpgrade": false}',
  'installed-clients.json': '{"entries": []}', 'auth.json': '{"keys": []}'
};

// Release 1, then release 2 over it (redact 0.1.0 -> 0.2.0), and some data.
async function upgraded({security = null} = {}) {
  const home = tmp('ch-home-');
  const r1 = release();
  r1.allow.release = {version: '0.2.0', security: null};
  const r2 = release({versions: {[REDACT]: '0.2.0'}});
  r2.allow.release = {version: '0.3.0', security};
  const io = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r1.from}, io(), r1.allow), 0);
  for (const [rel, body] of Object.entries(DATA)) { fs.mkdirSync(path.dirname(path.join(home, rel)), {recursive: true}); fs.writeFileSync(path.join(home, rel), body); }
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, io(), r2.allow), 0);
  return {home, r1, r2};
}
const rio = (home, extra = {}) => Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, ...extra}), {interactive: true}, extra.interactive === false ? {interactive: false} : {});

test('an install over an existing one keeps the previous release; rollback returns to it, keeping caches, usage, settings and the secret', async () => {
  const s = await upgraded();
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0');
  assert.strictEqual(record(s.home).release.version, '0.3.0');
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 0, io.err);
  assert.strictEqual(versionOf(s.home, REDACT), '0.1.0', 'the previous release\'s programs');
  assert.strictEqual(record(s.home).release.version, '0.2.0');
  for (const [rel, body] of Object.entries(DATA)) assert.strictEqual(fs.readFileSync(path.join(s.home, rel), 'utf8'), body, `${rel} is kept as it was`);
  assert.match(io.out, /rolled back from ch-local 0\.3\.0 to 0\.2\.0/);
  assert.match(io.out, /caches, usage records, settings and the identity secret are unchanged/);
  // One level, both ways: a second rollback returns to the newer release.
  const again = rio(s.home);
  assert.strictEqual(await rollback({}, again), 0, again.err);
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0');
  assert.ok(!fs.readdirSync(s.home).some((n) => n.startsWith('previous.')), 'no swap directory left');
});

test('with nothing kept, rollback says so and changes nothing', async () => {
  const home = tmp('ch-home-');
  const r = release();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()}), r.allow), 0);
  const io = rio(home);
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.err, /no previous release is kept/);
  const none = rio(path.join(tmp('ch-parent-'), 'missing'));
  assert.strictEqual(await rollback({}, none), 1);
  assert.match(none.err, /nothing is installed/);
});

test('a pack the older release lacks stays recorded but is not loaded, and status says it needs the newer release', async () => {
  const s = await upgraded();
  assert.strictEqual(await addPack({pack: 'other', from: s.r2.from}, fakeIo({env: {COUNTINGHOUSE_HOME: s.home}}), s.r2.allow), 0);
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 0, io.err);
  const rec = record(s.home);
  assert.deepStrictEqual(Object.keys(rec.packs), ['ci-failure-triage']);
  assert.deepStrictEqual(Object.keys(rec.held), ['other']);
  assert.deepStrictEqual(rec.held.other.from, {release: '0.3.0'});
  assert.deepStrictEqual(installedPacks(require('../lib/home').layout({COUNTINGHOUSE_HOME: s.home})).map((p) => p.name), ['ci-failure-triage'], 'start loads only what this release has');
  assert.match(io.out, /the pack "other" needs ch-local 0\.3\.0; it stays recorded and is not loaded/);
  const st = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}});
  await status({}, st);
  assert.match(st.out, /^other: installed under ch-local 0\.3\.0; this release does not have it, so it is not loaded$/m);
  // Forward again: the newer release has it.
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  assert.deepStrictEqual(Object.keys(record(s.home).packs).sort(), ['ci-failure-triage', 'other']);
  assert.strictEqual(record(s.home).held, undefined);
});

test('rolling back a security-fix release names it and asks; no keeps it; without a terminal it refuses, --yes too, unless confirmAtTerminal is off', async () => {
  const fixes = 'ch-step-redact missed tokens inside URLs';
  const s = await upgraded({security: {fixes}});
  const no = rio(s.home, {answers: ['no']});
  assert.strictEqual(await rollback({}, no), 1);
  assert.ok(no.asked.length === 1 && no.asked[0].includes('ch-local 0.3.0') && no.asked[0].includes(fixes), no.asked.join('|'));
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0', 'unchanged on no');
  const headless = rio(s.home, {interactive: false});
  assert.strictEqual(await rollback({}, headless), 2);
  assert.match(headless.err, /0\.3\.0 is a security fix \(ch-step-redact missed tokens inside URLs\); rolling back past it is confirmed at a terminal: run .*rollback in one; nothing changed/);
  assert.deepStrictEqual(headless.asked, []);
  // (--yes no longer covers it)
  // (and there is no --yes to cover it)
  assert.strictEqual(require('../bin/ch-local.js').parseCommand(['rollback', '--yes']), null);
  // (a hand-edited off doesn't count: still refused, and said)
  const settingsFile = require('path').join(s.home, 'settings.json');
  require('fs').writeFileSync(settingsFile, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
  const edited = rio(s.home, {interactive: false});
  assert.strictEqual(await rollback({}, edited), 2);
  assert.match(edited.err, /settings\.json says confirmAtTerminal is off, but that wasn't set through ch-local, so it doesn't count/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0', 'unchanged after a hand edit');
  require('fs').rmSync(settingsFile);
  // (the user's confirmAtTerminal off: confirmed in conversation, the client's approval of the command its yes)
  // (as ch-local sets it, recorded: a hand edit would not count, lib/confirm-rule.js settingsAt)
  require('../lib/settings').setSetting(require('../lib/home').layout({COUNTINGHOUSE_HOME: s.home}), 'confirmAtTerminal', 'off', {by: 'cli', mayLoosen: true, confirmed: 'cli'});
  const forced = rio(s.home, {interactive: false});
  assert.strictEqual(await rollback({}, forced), 0, forced.err);
  assert.strictEqual(versionOf(s.home, REDACT), '0.1.0');
  assert.match(forced.out, /undid the security fix in ch-local 0\.3\.0/);
  const yes = await upgraded({security: {fixes}});
  const io = rio(yes.home, {answers: ['yes']});
  assert.strictEqual(await rollback({}, io), 0, io.err);
});

// The release returned to against the one left: past a security fix only where it isn't higher
const FIXES = 'ch-step-redact missed tokens inside URLs';
// a home rolled back once, from 0.3.0 to 0.2.0: a release marked as a security fix, the higher one kept
async function rolledBack() {
  const s = await upgraded();
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  const {modulesRecord, previousModulesRecord} = layout({COUNTINGHOUSE_HOME: s.home});
  // left: the release installed now; to: the kept one, the one returned to, which says it was rolled back to `left`;
  // now, kept: more fields of either record
  const numbered = (left, to, {now = {}, kept = {}} = {}) => {
    for (const [file, version, security, more] of [[modulesRecord, left, {fixes: FIXES}, now], [previousModulesRecord, to, null, {rolledBackTo: left, ...kept}]]) {
      const r = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...r, release: {version, security}, ...more}));
    }
  };
  numbered('0.2.0', '0.3.0');
  return {...s, numbered};
}

test('rollback that returns to a higher release asks nothing and speaks of no security fix, at a terminal and without one', async () => {
  for (const interactive of [true, false]) {
    for (const [left, to] of [['0.2.0', '0.3.0'], ['1.9.0', '1.10.0'], ['1.1.9', '1.1.10'], ['9.0.0', '10.0.0']]) {
      const why = `${left} to ${to}, ${interactive ? 'at a terminal' : 'without one'}`;
      const s = await rolledBack();
      s.numbered(left, to);
      const io = rio(s.home, {interactive});
      assert.strictEqual(await rollback({}, io), 0, `${why}: ${io.err}`);
      assert.deepStrictEqual([io.asked, io.err], [[], ''], why);
      assert.strictEqual(versionOf(s.home, REDACT), '0.2.0', `${why}: the higher release's programs`);
      assert.strictEqual(record(s.home).release.version, to, why);
      assert.ok(io.out.startsWith(`rolled back from ch-local ${left} to ${to}: the runtime, packs and parts\n`), `${why}: ${io.out}`);
      assert.doesNotMatch(io.out, /security fix/, why);
      assert.match(io.out, /^`.*rollback` again returns to the older release$/m, why);
      assert.ok(!('rolledBackTo' in record(s.home)), `${why}: the field stays with the kept release`);
    }
  }
});

test('rollback from a release marked as a security fix asks wherever the one returned to isn\'t known to be higher', async () => {
  const s = await rolledBack();
  for (const [left, to, more, why] of [
    ['0.3.0', '0.2.0', {}, 'lower'], ['1.10.0', '1.9.0', {}, 'lower, by number'], ['10.0.0', '9.0.0', {}, 'lower, by number'], ['0.3.0', '0.3.0', {}, 'equal'],
    ['0.3.0-next', '0.4.0', {}, 'a development version left'], ['0.3.0', '0.4.0-next', {}, 'a development version returned to'], ['0.3.0', '0.4.0+build', {}, 'build metadata'],
    ['0.3.0', '0.4.0', {now: {unreleased: true}}, 'an unreleased home left'], ['0.3.0', '0.4.0', {kept: {unreleased: true}}, 'an unreleased home returned to'],
    ['0.3.0', '0.04.0', {}, 'not a version'],
    ['0.2.5', '0.3.0', {kept: {rolledBackTo: '0.2.0'}}, 'kept by a rollback to another release'],
    ['0.2.0', '0.3.0', {kept: {rolledBackTo: undefined}}, 'not known to be kept by a rollback'], ['0.2.0', '0.3.0', {kept: {rolledBackTo: ['0.2.0']}}, 'no version named'],
    ['0.3.0', null, {}, 'no version kept'], [null, '0.4.0', {}, 'no version left']
  ]) {
    s.numbered(left, to, {now: {unreleased: false, ...more.now}, kept: {unreleased: false, ...more.kept}});
    const says = `${why}: ${left} to ${to}`;
    const named = (v) => (v != null ? v : 'an unnamed release');
    const headless = rio(s.home, {interactive: false});
    assert.strictEqual(await rollback({}, headless), 2, says + headless.out);
    assert.ok(headless.err.includes(`ch-local ${named(left)} is a security fix (${FIXES}); rolling back past it is confirmed at a terminal`), says + headless.err);
    const no = rio(s.home, {answers: ['no']});
    assert.strictEqual(await rollback({}, no), 1, says + no.err);
    assert.ok(no.asked.length === 1 && no.asked[0].includes(`ch-local ${named(left)} is a security fix: ${FIXES}. Roll back to ${named(to)} anyway?`), says + no.asked.join('|'));
    assert.strictEqual(versionOf(s.home, REDACT), '0.1.0', `${says}: nothing changed`);
  }
  // (and it is said as undone after a yes, the last line as ever)
  s.numbered('0.3.0', '0.3.0', {now: {unreleased: false}, kept: {unreleased: false}});
  const yes = rio(s.home, {answers: ['yes']});
  assert.strictEqual(await rollback({}, yes), 0, yes.err);
  assert.match(yes.out, /^undid the security fix in ch-local 0\.3\.0 \(ch-step-redact missed tokens inside URLs\)$/m);
  assert.match(yes.out, /rollback` again returns to the newer release; if one pack got worse, `.*remove-pack <name>` on the newer release is the way$/m);
});

// The kept release is known to be the higher one by what the rollback that kept it wrote
test('a rollback records, with the release it keeps, the one it went back to; an interrupted one that is finished does too', async () => {
  for (const interrupted of [false, true]) {
    const s = await upgraded();
    const {modulesRecord, previousModulesRecord} = layout({COUNTINGHOUSE_HOME: s.home});
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    // (the release returned to, marked as a security fix: the way up from it is what asks or doesn't)
    const older = read(previousModulesRecord);
    fs.writeFileSync(previousModulesRecord, JSON.stringify({...older, release: {version: '0.2.0', security: {fixes: FIXES}}}));
    if (interrupted) await killedAfterSwap(s.home);
    assert.strictEqual(await rollback({}, rio(s.home)), 0);
    assert.deepStrictEqual([read(modulesRecord).release.version, read(modulesRecord).rolledBackTo], ['0.2.0', undefined]);
    assert.deepStrictEqual([read(previousModulesRecord).release.version, read(previousModulesRecord).rolledBackTo], ['0.3.0', '0.2.0']);
    const up = rio(s.home, {interactive: false});
    assert.strictEqual(await rollback({}, up), 0, up.err);
    assert.deepStrictEqual([read(modulesRecord).release.version, read(modulesRecord).rolledBackTo], ['0.3.0', undefined]);
    assert.deepStrictEqual([read(previousModulesRecord).release.version, read(previousModulesRecord).rolledBackTo], ['0.2.0', '0.3.0']);
  }
});

test('a home whose record could not be read, installed over with a lower release that is a security fix: rollback asks', async () => {
  const s = await upgraded();
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  const {modulesRecord} = layout({COUNTINGHOUSE_HOME: s.home});
  fs.writeFileSync(modulesRecord, '{');
  const fix = release();
  fix.allow.release = {version: '0.2.5', security: {fixes: FIXES}};
  const over = rio(s.home, {exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: fix.from}, over, fix.allow), 0, over.err);
  assert.strictEqual(record(s.home).release.version, '0.2.5');
  const headless = rio(s.home, {interactive: false});
  assert.strictEqual(await rollback({}, headless), 2, headless.out);
  assert.ok(headless.err.includes(`ch-local 0.2.5 is a security fix (${FIXES}); rolling back past it`), headless.err);
});

test('rollback holds the home\'s lock', async () => {
  const s = await upgraded();
  fs.writeFileSync(path.join(s.home, 'packs.lock'), JSON.stringify({pid: process.pid, host: require('../lib/lock').lockHost(), at: 'x'}));
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.err, /is changing this home/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0');
});

test('uninstall removes the kept release with the program', async () => {
  const s = await upgraded();
  assert.ok(fs.existsSync(path.join(s.home, 'previous', 'app')));
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, homedir: tmp('ch-user-'), answers: ['yes']});
  assert.strictEqual(await require('../lib/uninstall').uninstall({keepData: true}, Object.assign(io, {interactive: true})), 0, io.err);
  assert.ok(!fs.existsSync(path.join(s.home, 'previous')));
  assert.ok(fs.existsSync(path.join(s.home, 'store', 'kv.json')), '--keep-data keeps the data');
});

test('the CLI takes rollback, and rollback makes no network call', async () => {
  const s = await upgraded();
  const saved = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network call'); };
  try {
    const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: s.home}}), {interactive: false});
    assert.strictEqual(await main(['rollback'], io), 0, io.err);
    assert.deepStrictEqual(io.fetches, []);
    assert.strictEqual(await main(['rollback', 'extra'], fakeIo({env: {COUNTINGHOUSE_HOME: s.home}})), 2);
  } finally {
    globalThis.fetch = saved;
  }
});

// /code-review medium on rollback.
const realRename = fs.renameSync;
function failRename(match, code = 'EBUSY') {
  fs.renameSync = (a, b) => { if (match(String(a), String(b))) { const e = new Error(code); e.code = code; throw e; } return realRename(a, b); };
}

test('a rename that fails part-way puts everything back: the newer release is never lost', async () => {
  for (const [why, match] of [
    ['the current app cannot be moved aside', (a) => a.endsWith(path.sep + 'app') && !a.includes('previous')],
    ['the kept app cannot be moved in', (a) => a.endsWith(path.join('previous', 'app'))],
    ['the current app cannot be kept', (a, b) => a.includes(`${path.sep}previous.`) && b.endsWith(path.join('previous', 'app'))]
  ]) {
    const s = await upgraded();
    const io = rio(s.home);
    failRename(match);
    let code;
    try { code = await rollback({}, io); } finally { fs.renameSync = realRename; }
    assert.strictEqual(code, 1, why);
    assert.match(io.err, /could not .* \(EBUSY\); is a client running it\? nothing changed/, why);
    assert.strictEqual(versionOf(s.home, REDACT), '0.2.0', `${why}: the newer release is in place`);
    assert.ok(fs.existsSync(path.join(s.home, 'previous', 'app', 'node_modules')), `${why}: the kept release is kept`);
    assert.strictEqual(record(s.home).release.version, '0.3.0');
    assert.ok(!fs.existsSync(path.join(s.home, 'rollback.journal')), why);
    assert.ok(!fs.readdirSync(s.home).some((n) => n.startsWith('previous.')), why);
  }
});

test('a rollback interrupted after the swap is finished by the next rollback; meanwhile every command says so', async () => {
  const s = await upgraded();
  const rec = require('../lib/module-record');
  const realWrite = rec.writeRecordAsIs;
  let calls = 0;
  rec.writeRecordAsIs = (...a) => { calls++; if (calls === 2) throw new Error('killed'); return realWrite(...a); };
  try {
    await assert.rejects(rollback({}, rio(s.home)), /killed/);
  } finally {
    rec.writeRecordAsIs = realWrite;
  }
  assert.ok(fs.existsSync(path.join(s.home, 'rollback.journal')));
  const st = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}});
  assert.strictEqual(await status({}, st), 1);
  assert.match(st.err, new RegExp(`a rollback was interrupted; run \`${cmd(s.home, 'rollback')}\` to finish it`));
  const fin = rio(s.home);
  assert.strictEqual(await rollback({}, fin), 0, fin.err);
  assert.match(fin.out, /finished the interrupted rollback to 0\.2\.0/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.1.0');
  assert.strictEqual(record(s.home).release.version, '0.2.0', 'the record matches the app');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'previous', 'modules.json'), 'utf8')).release.version, '0.3.0');
  assert.ok(!fs.existsSync(path.join(s.home, 'rollback.journal')));
});

test('a kept release older than rollback itself is refused: it could never come back', async () => {
  const s = await upgraded();
  const file = path.join(s.home, 'previous', 'modules.json');
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete kept.release;
  fs.writeFileSync(file, JSON.stringify(kept));
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.err, /the kept release predates rollback, so it could not return you here; install it again instead/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0');
});

// #413 section 10: a kept release from before the module store keeps its
// record as packs.json, which this release does not read
test('a kept release from before the module store is refused: it could not return you here', async () => {
  const s = await upgraded();
  const prev = path.join(s.home, 'previous');
  fs.renameSync(path.join(prev, 'modules.json'), path.join(prev, 'packs.json'));
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.err, /the kept release predates the module store, so it could not return you here; install it again instead/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0', 'nothing changed');
});

test('held packs: remove-pack removes one, uninstall names its credentials, and an install over them keeps them held', async () => {
  const {removePack} = require('../lib/packs-command');
  const s = await upgraded();
  assert.strictEqual(await addPack({pack: 'other', from: s.r2.from}, fakeIo({env: {COUNTINGHOUSE_HOME: s.home}}), s.r2.allow), 0);
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  const u = await upgraded();
  assert.strictEqual(await addPack({pack: 'other', from: u.r2.from}, fakeIo({env: {COUNTINGHOUSE_HOME: u.home}}), u.r2.allow), 0);
  assert.strictEqual(await rollback({}, rio(u.home)), 0);
  const un = fakeIo({env: {COUNTINGHOUSE_HOME: u.home}, homedir: tmp('ch-user-'), answers: ['yes']});
  // the running release (after the rollback, r1's) lists other: held only
  // because the restored record lacked it; its pins give its credential (in
  // version 2, a description of one of its modules: #413 section 9.3)
  const STEP = '@countinghouse/ch-step-other';
  un.release = {...u.r1.allow, modules: {...u.r1.allow.modules, [STEP]: {...u.r1.allow.modules[STEP], credentials: [{variable: 'OTHER_TOKEN', origin: 'https://other.example.invalid'}]}}};
  assert.strictEqual(await require('../lib/uninstall').uninstall({}, Object.assign(un, {interactive: true})), 0, un.err);
  assert.match(un.out, /revoke the credentials you gave it: .*OTHER_TOKEN/i, 'a held pack\'s credential is named too');
  const again = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: s.r1.from}, again, s.r1.allow), 0, again.err);
  // nothing deleted (the deep review of #77): carried as held, not dropped
  assert.doesNotMatch(again.out, /the pack "other" was dropped/);
  assert.ok(record(s.home).held.other != null, JSON.stringify(record(s.home).held));
  // Remove a held pack.
  const t2 = await upgraded();
  assert.strictEqual(await addPack({pack: 'other', from: t2.r2.from}, fakeIo({env: {COUNTINGHOUSE_HOME: t2.home}}), t2.r2.allow), 0);
  assert.strictEqual(await rollback({}, rio(t2.home)), 0);
  const rm = fakeIo({env: {COUNTINGHOUSE_HOME: t2.home}});
  assert.strictEqual(await removePack({pack: 'other'}, rm), 0, rm.err);
  assert.match(rm.out, /removed the held pack "other"/);
  assert.strictEqual(record(t2.home).held, undefined);
});

test('rolling forward labels a pack added under the older release by that release', async () => {
  const s = await upgraded();
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  assert.strictEqual(await addPack({pack: 'other', from: s.r1.from}, fakeIo({env: {COUNTINGHOUSE_HOME: s.home}}), s.r1.allow), 0);
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  assert.strictEqual(record(s.home).held.other.from.release, '0.2.0');
});

// The /code-review medium of rollback-2 (2026-11-12).

// Stops a rollback after its swap, before either record is written: the
// journal stays and the apps are already swapped.
async function killedAfterSwap(home) {
  const rec = require('../lib/module-record');
  const realWrite = rec.writeRecordAsIs;
  rec.writeRecordAsIs = () => { throw new Error('killed'); };
  try {
    await assert.rejects(rollback({}, rio(home)), /killed/);
  } finally {
    rec.writeRecordAsIs = realWrite;
  }
  assert.ok(fs.existsSync(path.join(home, 'rollback.journal')));
}

test('an install while a rollback is interrupted refuses and moves nothing', async () => {
  const s = await upgraded();
  await killedAfterSwap(s.home);
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm()});
  const listing = (dir) => fs.readdirSync(dir, {recursive: true}).sort();
  const appBefore = listing(path.join(s.home, 'app'));
  const storeBefore = listing(path.join(s.home, 'module-store'));
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: s.r2.from}, io, s.r2.allow), 1);
  assert.match(io.err, new RegExp(`a rollback was interrupted; run \`${cmd(s.home, 'rollback')}\` to finish it`));
  assert.ok(fs.existsSync(path.join(s.home, 'rollback.journal')), 'the journal is kept');
  // the modules are in the store: nothing of either release moved
  assert.deepStrictEqual(listing(path.join(s.home, 'app')), appBefore, 'the swapped app is untouched');
  assert.deepStrictEqual(listing(path.join(s.home, 'module-store')), storeBefore, 'the module store is untouched');
  assert.ok(fs.existsSync(path.join(s.home, 'previous', 'app', 'node_modules')), 'the newer release is kept');
  const fin = rio(s.home);
  assert.strictEqual(await rollback({}, fin), 0, fin.err);
  assert.strictEqual(record(s.home).release.version, '0.2.0');
});

test('a stale marker from an earlier rollback does not make a finished swap look undone', async () => {
  const s = await upgraded();
  // An earlier rollback that died between its marker and its journal left
  // this in the release that is now kept.
  fs.writeFileSync(path.join(s.home, 'previous', 'app', '.ch-local-rollback-newer'), '2026-01-01T00:00:00.000Z');
  await killedAfterSwap(s.home);
  const fin = rio(s.home);
  assert.strictEqual(await rollback({}, fin), 0, fin.err);
  assert.match(fin.out, /finished the interrupted rollback to 0\.2\.0/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.1.0');
  assert.strictEqual(record(s.home).release.version, '0.2.0', 'the record matches the app');
});

test('an interrupted rollback whose apps are not where it can tell refuses and keeps its journal', async () => {
  const s = await upgraded();
  await killedAfterSwap(s.home);
  fs.rmSync(path.join(s.home, 'app'), {recursive: true, force: true});
  fs.rmSync(path.join(s.home, 'previous', 'app'), {recursive: true, force: true});
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.err, /cannot tell how far the interrupted rollback got/);
  assert.ok(fs.existsSync(path.join(s.home, 'rollback.journal')), 'the journal is kept');
});

test('reinstalling the current release keeps the release rollback returns to', async () => {
  const s = await upgraded();
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: s.r2.from}, io, s.r2.allow), 0, io.err);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'previous', 'modules.json'), 'utf8')).release.version, '0.2.0');
  const rb = rio(s.home);
  assert.strictEqual(await rollback({}, rb), 0, rb.err);
  assert.match(rb.out, /rolled back from ch-local 0\.3\.0 to 0\.2\.0/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.1.0');
});

test('uninstall removes an interrupted rollback\'s aside directory too', async () => {
  const s = await upgraded();
  fs.mkdirSync(path.join(s.home, 'previous.ab12cd34', 'app'), {recursive: true});
  fs.writeFileSync(path.join(s.home, 'previous.ab12cd34', 'app', 'x'), 'x');
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, homedir: tmp('ch-user-'), answers: ['yes']});
  assert.strictEqual(await require('../lib/uninstall').uninstall({}, Object.assign(io, {interactive: true})), 0, io.err);
  assert.ok(!fs.existsSync(s.home), 'nothing is left');
});

test('with the current release\'s programs missing, rollback refuses by name', async () => {
  const s = await upgraded();
  fs.rmSync(path.join(s.home, 'app'), {recursive: true, force: true});
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.err, /the current release's programs are missing/);
  assert.ok(fs.existsSync(path.join(s.home, 'previous', 'app')), 'the kept release is kept');
});

test('a pack removed on the newer release that the older one has comes back, and rollback says so', async () => {
  const {removePack} = require('../lib/packs-command');
  const s = await upgraded();
  assert.strictEqual(await removePack({pack: 'ci-failure-triage'}, fakeIo({env: {COUNTINGHOUSE_HOME: s.home}})), 0);
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 0, io.err);
  assert.match(io.out, new RegExp(`the pack "ci-failure-triage" comes back with ch-local 0\\.2\\.0; \`${cmd(s.home, 'remove-pack ci-failure-triage')}\` removes it again`));
});

test('a security confirmation answered other than yes says that only yes confirms', async () => {
  const s = await upgraded({security: {fixes: 'x'}});
  const io = rio(s.home, {answers: ['y']});
  assert.strictEqual(await rollback({}, io), 1);
  assert.match(io.out, /nothing changed: only "yes" confirms/);
  assert.strictEqual(versionOf(s.home, REDACT), '0.2.0');
});

test('a running daemon is told: a rollback appends an upgrade request, after the home\'s lock is released (the review of #35)', {skip: process.platform === 'win32'}, async () => {
  const s = await upgraded();
  const dir = path.join(s.home, 'run', 'daemon');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(path.join(s.home, 'run'), 0o700);
  fs.chmodSync(dir, 0o700);
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 0, io.err);
  const lines = fs.readFileSync(path.join(dir, 'requests'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(lines.map((l) => l.op), ['upgrade']);
  assert.ok(!fs.existsSync(path.join(s.home, 'packs.lock')), 'and the home\'s lock was released');
  // a rollback that changes nothing asks for nothing
  fs.rmSync(path.join(dir, 'requests'));
  const none = rio(s.home);
  fs.rmSync(path.join(s.home, 'previous'), {recursive: true, force: true});
  assert.notStrictEqual(await rollback({}, none), 0);
  assert.ok(!fs.existsSync(path.join(dir, 'requests')));
});

test('a shared runtime serves and the upgrade request can\'t be written: rollback names the restart; written, or none serving, it does not', {skip: process.platform === 'win32'}, async (t) => {
  let serving = true;
  t.mock.method(require('../lib/daemon'), 'daemonServing', async () => ({serving, pid: 1, by: 'socket'}));
  const s = await upgraded();
  const dir = path.join(s.home, 'run', 'daemon');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(path.join(s.home, 'run'), 0o700);
  fs.chmodSync(dir, 0o700);
  const line = `The shared runtime was not asked to restart: run \`${chLocal(layout({COUNTINGHOUSE_HOME: s.home}), 'restart')}\` to make it take the change.`;
  const asked = rio(s.home);
  assert.strictEqual(await rollback({}, asked), 0, asked.err);
  assert.ok(!asked.out.includes('was not asked to restart'), asked.out);
  // (the requests file can't be opened)
  fs.rmSync(path.join(dir, 'requests'));
  fs.mkdirSync(path.join(dir, 'requests'));
  const not = rio(s.home);
  assert.strictEqual(await rollback({}, not), 0, not.err);
  assert.ok(not.out.split('\n').includes(line), not.out);
  serving = false;
  const none = rio(s.home);
  assert.strictEqual(await rollback({}, none), 0, none.err);
  assert.ok(!none.out.includes('was not asked to restart'), none.out);
});

// the native shim (lib/shim-install.js): rollback brings it in line with the
// release it restores, by the restored record's shim version and which
// binary on disk is that version (versions.json, by content)
const OPEN_SESSIONS = 'client sessions already open may not be able to use countinghouse until they restart: restart them, or reconnect countinghouse in each (in Claude Code, /mcp)';
test('rollback swaps the shim with the release: the restored record\'s shim comes back, and again forward', async () => {
  const s = await upgraded();
  const patch = (file, shim) => { const rec = JSON.parse(fs.readFileSync(file, 'utf8')); if (shim == null) delete rec.shim; else rec.shim = shim; fs.writeFileSync(file, JSON.stringify(rec)); };
  patch(path.join(s.home, 'modules.json'), {package: '@countinghouse/ch-shim-linux-x64', version: '0.6.0'});
  patch(path.join(s.home, 'previous', 'modules.json'), {package: '@countinghouse/ch-shim-linux-x64', version: '0.5.0'});
  const dir = path.join(s.home, 'shim');
  fs.mkdirSync(dir);
  const exe = process.platform === 'win32' ? 'ch-shim.exe' : 'ch-shim';
  const prev = 'ch-shim.previous';
  fs.writeFileSync(path.join(dir, exe), 'new');
  fs.writeFileSync(path.join(dir, prev), 'old');
  const sha = (t) => require('node:crypto').createHash('sha512').update(t).digest('hex');
  fs.writeFileSync(path.join(dir, 'versions.json'), JSON.stringify({[sha('new')]: '0.6.0', [sha('old')]: '0.5.0'}), {mode: 0o600});
  if (process.platform !== 'win32') fs.chmodSync(path.join(dir, 'versions.json'), 0o600);
  // (the shim changed back: the client sessions open now are told to restart, business's words, 11-30)
  const back = rio(s.home);
  assert.strictEqual(await rollback({}, back), 0);
  assert.ok(back.out.endsWith(`\n${OPEN_SESSIONS}\n`), back.out);
  assert.strictEqual(fs.readFileSync(path.join(dir, exe), 'utf8'), 'old');
  assert.strictEqual(record(s.home).shim.version, '0.5.0');
  const forward = rio(s.home);
  assert.strictEqual(await rollback({}, forward), 0);
  assert.ok(forward.out.endsWith(`\n${OPEN_SESSIONS}\n`), forward.out);
  assert.strictEqual(fs.readFileSync(path.join(dir, exe), 'utf8'), 'new');
  // a rollback finished twice (interrupted, then resumed) aligns by what is
  // there: the second pass moves nothing
  const {alignShim} = require('../lib/shim-install');
  assert.strictEqual(alignShim(s.home, {restored: record(s.home).shim}), 'nothing');
  assert.strictEqual(fs.readFileSync(path.join(dir, exe), 'utf8'), 'new');
});

test('the review of #48: the version rolled back from is declined, so the automatic upgrade never installs it again', async () => {
  const s = await upgraded();
  const left = record(s.home).runtime.versions['@countinghouse/ch-local'];
  const io = rio(s.home);
  assert.strictEqual(await rollback({}, io), 0);
  // (no shim on either side: nothing for open sessions is said)
  assert.ok(!io.out.includes('client sessions already open'), io.out);
  const {stamp, problem} = require('../lib/upgrade-stamp').readStamp(s.home);
  assert.strictEqual(problem, null);
  assert.deepStrictEqual(stamp.declined, [left]);
  // rolling back again keeps it once
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  assert.deepStrictEqual(require('../lib/upgrade-stamp').readStamp(s.home).stamp.declined, [left]);
});

// Withdrawn by the record (#413 section 9.7): each record's withdrawn list is
// derived by the release that wrote it, from its own pins, so a rollback
// swaps the records as they are, never re-deriving either
test('a rollback round trip keeps each record\'s own withdrawn list', async () => {
  const s = await upgraded();
  const f = path.join(s.home, 'modules.json');
  const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({...cur, withdrawn: ['@countinghouse/ch-step-redact']}));
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  assert.deepStrictEqual(record(s.home).withdrawn, [], 'the older release withdrew nothing');
  assert.strictEqual(await rollback({}, rio(s.home)), 0);
  assert.deepStrictEqual(record(s.home).withdrawn, ['@countinghouse/ch-step-redact'], 'the newer release\'s own list, as it wrote it');
});

// L4 (#413 rev 3 section 9.6): a release over several packs, and its
// rollback. Release 0.2.0 has both packs at ch-step-redact 0.1.0 and
// ch-step-other 0.2.0; release 0.3.0 moves ch-step-redact to 0.2.0 and
// ch-step-other to 0.3.0, installed as one. Rollback returns every pack to
// the kept record; the module store keeps every version either record names,
// and collection sweeps none of them; forward again is the newer set.
test('L4: two packs moved as one release, and rolled back: each pack\'s versions come back, the store keeps both records\' versions through collection, forward again', async () => {
  const home = tmp('ch-home-');
  const OTHER = '@countinghouse/ch-step-other';
  const r1 = release();
  r1.allow.release = {version: '0.2.0', security: null};
  const r2 = release({versions: {[REDACT]: '0.2.0', [OTHER]: '0.3.0'}});
  r2.allow.release = {version: '0.3.0', security: null};
  const io = () => fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r1.from}, io(), r1.allow), 0);
  assert.strictEqual(await addPack({pack: 'other', from: r1.from}, io(), r1.allow), 0);
  // the newer release, installed as one: both packs move (lib/install-plan.js touchedPacks)
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, io(), r2.allow), 0);
  const at = (rec) => Object.fromEntries(Object.entries(rec.packs).map(([p, e]) => [p, [e.modules[REDACT], e.modules[OTHER] || null]]));
  assert.deepStrictEqual(at(record(home)), {'ci-failure-triage': ['0.2.0', null], other: ['0.2.0', '0.3.0']});
  const rb = rio(home);
  assert.strictEqual(await rollback({}, rb), 0, rb.err);
  assert.deepStrictEqual(at(record(home)), {'ci-failure-triage': ['0.1.0', null], other: ['0.1.0', '0.2.0']}, 'every pack back to the kept record');
  assert.strictEqual(record(home).modules[REDACT].version, '0.1.0', 'the older version is the one that loads');
  // the store keeps both records' versions, collection included
  const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
  const stored = (m, v) => fs.existsSync(path.join(home, 'module-store', ...m.split('/'), v));
  require('../lib/gc').collectStore(where, {alive: () => false});
  for (const [m, v] of [[REDACT, '0.1.0'], [REDACT, '0.2.0'], [OTHER, '0.2.0'], [OTHER, '0.3.0']]) assert.ok(stored(m, v), `${m} ${v} kept`);
  // forward again: the newer set, from the store
  assert.strictEqual(await rollback({}, rio(home)), 0);
  assert.deepStrictEqual(at(record(home)), {'ci-failure-triage': ['0.2.0', null], other: ['0.2.0', '0.3.0']});
});


// the reviewer's Fable high on #126, F5: a journal names the folder it set
// aside as previous.<8 hex>, nothing else, so a journal written by another
// can't send the rollback's renames elsewhere
test('an interrupted rollback\'s journal that names any other folder is refused, nothing moved', async () => {
  const s = await upgraded();
  await killedAfterSwap(s.home);
  const file = path.join(s.home, 'rollback.journal');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.aside = '../elsewhere';
  fs.writeFileSync(file, JSON.stringify(j));
  const listing = (dir) => fs.readdirSync(dir, {recursive: true}).sort();
  const before = listing(s.home);
  const io = rio(s.home);
  assert.notStrictEqual(await rollback({}, io), 0);
  assert.match(io.err, /names no folder a rollback sets aside/);
  assert.deepStrictEqual(listing(s.home), before, 'nothing moved');
});
