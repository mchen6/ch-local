'use strict';
require('./tmp-dirs');
// Automatic upgrades on by default (docs/development/auto-upgrade.md, "On by
// default"; drafted on one reading, pending the maintainer's ruling): a home
// whose autoUpgrade was never set is told once what they do and how to turn
// them off, and they are on from the check after that notice. A stored value
// wins either way: a stored off (a 1.0 home that answered no) is never turned
// on, and nothing is said. The operator's ceiling still forbids them, before
// anything is said. The registry is a stand-in: no network here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {autoCheck} = require('../lib/auto-upgrade');
const {autoApply} = require('../lib/auto-apply');
const {markTold} = require('../lib/auto-default');
const {setSetting, readSettings, listSettings} = require('../lib/settings');
const {install} = require('../lib/install');
const {layout} = require('../lib/home');
const {chLocal} = require('../lib/command-line');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm} = require('./install-helpers');
const {npmWorld} = require('./npm-world');

const SELF = require('../package.json').version;
const [MAJ, MIN, PAT] = SELF.split('.').map(Number);
const TO = `${MAJ}.${MIN}.${PAT + 1}`;

// the home's installed runtime at a version: AUTO_FLAG_RUNTIME's, one whose settings tool shows what start gives it (the
// default here), or an older one
function runtimeAt(where, version) {
  const pj = path.join(where.app, 'node_modules', 'countinghouse', 'package.json');
  // (the test installs place no runtime package.json: made where there is none)
  if (!fs.existsSync(pj)) { fs.mkdirSync(path.dirname(pj), {recursive: true}); fs.writeFileSync(pj, JSON.stringify({name: 'countinghouse', version})); return; }
  const mode = fs.statSync(pj).mode;
  fs.chmodSync(pj, 0o644);
  fs.writeFileSync(pj, JSON.stringify({...JSON.parse(fs.readFileSync(pj, 'utf8')), version}));
  fs.chmodSync(pj, mode);
}

// a home as an install leaves it, autoUpgrade unset, and the notice not yet given (as a 1.0 home that was never asked)
async function home({runtime = require('../lib/auto-default').AUTO_FLAG_RUNTIME} = {}) {
  const h = tmp('ch-home-');
  const r = release();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, fakeIo({env: {COUNTINGHOUSE_HOME: h}, exec: npm()}), r.allow), 0);
  const where = layout({COUNTINGHOUSE_HOME: h});
  runtimeAt(where, runtime);
  fs.rmSync(path.join(h, 'upgrade-check.json'), {force: true});
  assert.strictEqual(readSettings(where).values.autoUpgrade, undefined, 'unset');
  return {h, where};
}
const child = (answer = {status: 0, stdout: ''}) => {
  const runs = [];
  return {runs, exec: async(cmd, args, opts) => { runs.push({cmd, args, opts}); return answer; }};
};
const shell = {PATH: '/usr/bin', HOME: '/home/u', LANG: 'C', TMPDIR: '/tmp'};
const check = (where, now) => {
  const said = [];
  const c = child();
  const io = Object.assign(fakeIo({env: shell, exec: c.exec}), {pid: 1, platform: 'linux'});
  return autoCheck({where, io, say: (x) => said.push(x), host: 'box', now}).then((r) => ({r, said, runs: c.runs}));
};
const stampOf = (h) => { try { return JSON.parse(fs.readFileSync(path.join(h, 'upgrade-check.json'), 'utf8')); } catch (e) { return {}; } };
const DAY = 24 * 3600e3;
const reader = (h, ceiling) => {
  require('../lib/ceiling').resetForTests();
  const dir = path.join(layout({COUNTINGHOUSE_HOME: h}).app, 'node_modules', 'countinghouse', 'lib');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'settings-ceiling.js'), `module.exports = {readCeiling: () => (${JSON.stringify(ceiling)})};\n`);
};
test.afterEach(() => require('../lib/ceiling').resetForTests());

test('unset: the first check says the notice once, records it, and runs no child; the next check runs it', async () => {
  const {h, where} = await home();
  const now = Date.now();
  const first = await check(where, now);
  assert.deepStrictEqual([first.r.checked, first.r.why, first.runs.length], [false, 'told', 0]);
  assert.strictEqual(first.said.length, 1, JSON.stringify(first.said));
  // (the approved words: a home named by COUNTINGHOUSE_HOME, as here, passes the cut even shortened, so its
  // explanation is cut and the command arrives whole; the default home's: exactly below)
  assert.match(first.said[0], /^automatic upgrades are now on[:;] /);
  assert.ok(first.said[0].endsWith(`. To turn them off: \`${chLocal(where, 'upgrade --auto off')}\``), first.said[0]);
  assert.ok([...first.said[0]].length <= require('../lib/command-line').NOTICE_MAX, 'within the runtime\'s notice cut');
  assert.strictEqual(stampOf(h).defaultOnTold, now, 'when it was said, kept');
  const told = require('../lib/history').lastHistory(where, (e) => e.by === 'auto-upgrade' && e.change === 'upgrade check');
  assert.strictEqual(told.outcome, 'told');
  assert.strictEqual(readSettings(where).values.autoUpgrade, undefined, 'nothing stored: a default, never a choice made for the person');
  const next = await check(where, now + 60e3);
  assert.deepStrictEqual([next.r.checked, next.runs.length], [true, 1], 'on from the next check');
  assert.deepStrictEqual(next.said, [], 'said once only');
});

test('a stored value wins: off is never turned on and nothing is said; on runs with no notice', async () => {
  const off = await home();
  setSetting(off.where, 'autoUpgrade', 'off', {by: 'cli'});
  for (const dt of [0, 2 * DAY]) {
    const r = await check(off.where, Date.now() + dt);
    assert.deepStrictEqual([r.r.checked, r.r.why, r.runs.length, r.said], [false, 'off', 0, []]);
  }
  assert.strictEqual(stampOf(off.h).defaultOnTold, undefined);
  const on = await home();
  setSetting(on.where, 'autoUpgrade', 'on', {by: 'cli', mayLoosen: true});
  const r = await check(on.where, Date.now());
  assert.deepStrictEqual([r.r.checked, r.runs.length, r.said], [true, 1, []]);
});

test('the operator\'s ceiling forbids it, before anything is said; upgradeCheck never says nothing either', async () => {
  const a = await home();
  reader(a.h, {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: ['autoUpgrade'], conversation: true}});
  const r = await check(a.where, Date.now());
  assert.deepStrictEqual([r.r.checked, r.r.why, r.runs.length, r.said], [false, 'ceiling', 0, []]);
  assert.strictEqual(stampOf(a.h).defaultOnTold, undefined, 'not told: it would not be on');
  require('../lib/ceiling').resetForTests();
  const b = await home();
  setSetting(b.where, 'upgradeCheck', 'never', {by: 'cli'});
  const n = await check(b.where, Date.now());
  assert.deepStrictEqual([n.r.why, n.said], ['never', []]);
});

test('settings that can\'t be read are off: nothing said, nothing run', async () => {
  const {h, where} = await home();
  fs.writeFileSync(path.join(h, 'settings.json'), '{not json');
  const r = await check(where, Date.now());
  assert.deepStrictEqual([r.r.checked, r.r.why, r.runs.length, r.said], [false, 'off', 0, []]);
});

test('the child (upgrade --apply-auto): unset and not told is off; unset and told goes as a stored on does', async () => {
  const w = await npmWorld(release(), {version: TO});
  try {
    const h = tmp('ch-auto-');
    // (a runtime whose settings tool shows what start gives it: F2's gate open)
    require('./install-helpers').installedHome(h, ['ci-failure-triage'], {runtime: {'@countinghouse/ch-local': SELF, countinghouse: require('../lib/auto-default').AUTO_FLAG_RUNTIME}});
    runtimeAt(layout({COUNTINGHOUSE_HOME: h}), require('../lib/auto-default').AUTO_FLAG_RUNTIME);
    fs.writeFileSync(path.join(h, 'settings.json'), JSON.stringify({version: 1, values: {}}));
    const run = () => autoApply({io: fakeIo({env: {COUNTINGHOUSE_HOME: h}, exec: npm(TO)}), now: Date.now(), fromNpm: w.fromNpm});
    assert.strictEqual((await run()).outcome, 'off', 'never told: off, the child never tells');
    assert.deepStrictEqual(w.reg.requests, [], 'nothing fetched');
    fs.writeFileSync(path.join(h, 'upgrade-check.json'), JSON.stringify({defaultOnTold: Date.now() - 60e3}), {mode: 0o600});
    const told = await run();
    fs.writeFileSync(path.join(h, 'settings.json'), JSON.stringify({version: 1, values: {autoUpgrade: true}}));
    fs.writeFileSync(path.join(h, 'upgrade-check.json'), JSON.stringify({defaultOnTold: Date.now() - 60e3}), {mode: 0o600});
    const stored = await run();
    assert.notStrictEqual(told.outcome, 'off');
    assert.strictEqual(told.outcome, stored.outcome, `told ${JSON.stringify(told)}; stored on ${JSON.stringify(stored)}`);
  } finally {
    await w.close();
  }
});

test('install: unset is a notice, never a question, at a terminal or without one; it counts as told; a stored value is left unsaid', async () => {
  const {offerAuto} = require('../lib/upgrade');
  for (const interactive of [true, false]) {
    const {h, where} = await home();
    const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: h}, answers: ['no']}), {interactive});
    await offerAuto(io);
    assert.deepStrictEqual(io.asked, [], 'no question');
    // (the approved words, whole)
    const {hintCommand} = require('../lib/command-line');
    const cmd = (args) => hintCommand(where, args, io.platform);
    assert.ok(io.out.includes(`automatic upgrades are on: when it starts, ch-local checks for a new release once a day, or as upgradeCheck sets it (weekly, or never: then nothing installs automatically), and installs it 72 hours or more after it's published, once its pins and provenance check out. A major version, a version you rolled back from, or one that adds to what you have or changes its identity, waits for you to run ${cmd('upgrade')}. ${cmd('rollback')} returns to the version before while it's kept. They begin at the next check; to turn them off: ${cmd('upgrade --auto off')}\n`), io.out);
    assert.strictEqual(readSettings(where).values.autoUpgrade, undefined, 'nothing stored');
    assert.strictEqual(typeof stampOf(h).defaultOnTold, 'number', 'told at install');
  }
  const {h, where} = await home();
  setSetting(where, 'autoUpgrade', 'off', {by: 'cli'});
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: h}}), {interactive: true});
  await offerAuto(io);
  assert.deepStrictEqual([io.out, io.asked], ['', []]);
  assert.strictEqual(stampOf(h).defaultOnTold, undefined);
});

test('the default is on, so every comparison sees it: a reset of a stored off is a loosening, --auto off from unset a tightening, settings list on', async () => {
  const {planReset, planSetting} = require('../lib/settings');
  const {h, where} = await home();
  const row = () => listSettings(where).find((s) => s.name === 'autoUpgrade');
  assert.deepStrictEqual([row().value, row().default], [true, true], 'on by default');
  const off = planSetting(where, 'autoUpgrade', 'off');
  assert.deepStrictEqual([off.old, off.next, off.loosened], [true, false, false], 'from unset: on to off, a tightening');
  setSetting(where, 'autoUpgrade', 'off', {by: 'cli'});
  assert.strictEqual(row().value, false);
  // (a reset back to the default turns them on: asked, as every loosening is)
  assert.deepStrictEqual(planReset(where).loosens, [{name: 'autoUpgrade', old: false, new: true}]);
  const on = planSetting(where, 'autoUpgrade', 'on');
  assert.strictEqual(on.loosened, true);
  assert.ok(fs.existsSync(h));
});

test('install says it once: a second install --pack is said nothing; a stamp that can\'t be written is said nothing, and the install is not failed', async () => {
  const {offerAuto} = require('../lib/upgrade');
  const {h} = await home();
  const first = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: h}}), {interactive: false});
  await offerAuto(first);
  assert.match(first.out, /^automatic upgrades are on: /);
  const second = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: h}}), {interactive: false});
  await offerAuto(second);
  assert.strictEqual(second.out, '', 'once');
  const b = await home();
  // (upgrade-check.json a directory with something in it: the stamp can't be written over it)
  fs.mkdirSync(path.join(b.h, 'upgrade-check.json', 'x'), {recursive: true});
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: b.h}}), {interactive: false});
  await offerAuto(io);
  assert.strictEqual(io.out, '', 'not recorded: not said (start tells instead)');
});

test('two starts at once tell once: a check holding the lock leaves the tell to it', async () => {
  const {h, where} = await home();
  const now = Date.now();
  fs.writeFileSync(path.join(h, 'upgrade-check.lock'), String(now - 1000));
  const r = await check(where, now);
  assert.deepStrictEqual([r.r.why, r.said, stampOf(h).defaultOnTold], ['another start is checking', [], undefined]);
  fs.rmSync(path.join(h, 'upgrade-check.lock'));
  const told = await check(where, now + 1000);
  assert.strictEqual(told.r.why, 'told');
  assert.ok(!fs.existsSync(path.join(h, 'upgrade-check.lock')), 'the lock is released');
});

test('a start that noted its time before another one told: the first tell stands, and it isn\'t said again', () => {
  const h = tmp('ch-told-');
  const before = Date.now() - 50;
  assert.strictEqual(markTold(h, {now: before + 20}), true);
  assert.strictEqual(markTold(h, {now: before}), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h, 'upgrade-check.json'), 'utf8')).defaultOnTold, before + 20);
});

test('under a development override a home never set is told nothing, at install or at start, and nothing runs', async () => {
  const {offerAuto} = require('../lib/upgrade');
  for (const env of [{CH_LOCAL_DEV: '1'}, {CH_LOCAL_REMOTE_MAP: 'https://x.invalid=http://y.invalid'}]) {
    const {h, where} = await home();
    const io = Object.assign(fakeIo({env: Object.assign({COUNTINGHOUSE_HOME: h}, env)}), {interactive: false});
    await offerAuto(io);
    assert.strictEqual(io.out, '', 'install says nothing');
    const said = [];
    const c = child();
    const r = await autoCheck({where, io: Object.assign(fakeIo({env: Object.assign({}, shell, env), exec: c.exec}), {pid: 1, platform: 'linux'}), say: (x) => said.push(x), host: 'box', now: Date.now()});
    assert.deepStrictEqual([r.checked, r.why, said, c.runs.length, stampOf(h).defaultOnTold], [false, 'override', [], 0, undefined], JSON.stringify(env));
  }
  // an unreleased install, by its record
  const {h, where} = await home();
  require('./store-helpers').editHome(h, (rec) => ({...rec, unreleased: true}));
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: h}}), {interactive: false});
  await offerAuto(io);
  assert.strictEqual(io.out, '');
  const r = await check(where, Date.now());
  assert.deepStrictEqual([r.r.why, r.said], ['override', []]);
});

// The start line in the words approved for 1.1, counted with the real command, in their order: the full line if it fits the
// runtime's cut; else without "or changes what you have" (the default home's, exactly 200); else the third form (a home named
// by COUNTINGHOUSE_HOME); its explanation cut, the command whole, only where even that won't fit.
test('the start line: the approved words in their order, always within the cut with the command whole', () => {
  const {defaultOnLine} = require('../lib/auto-default');
  const {NOTICE_MAX} = require('../lib/command-line');
  const os = require('node:os');
  const SHORT = 'automatic upgrades are now on: a new release installs 72 h after it\'s published; a major version or anything that adds waits for you';
  const THIRD = 'automatic upgrades are now on; a major version or an addition waits for you';
  const off = (w) => `. To turn them off: \`${chLocal(w, 'upgrade --auto off')}\``;
  // (the default home, unnamed: on Windows its place comes from LOCALAPPDATA, which a test run may lack -- given here,
  // only as where the default home would be; nothing is written)
  const def = layout(process.platform === 'win32' ? {LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local'} : {}, os.homedir);
  assert.strictEqual(defaultOnLine(def), `${SHORT}${off(def)}`, 'the default home: the shortened form, whole');
  if (process.platform === 'win32') {
    // (Windows: a command names no home yet -- command-line.js homePrefix -- so a named home's line is the default's
    // shortened form, whole; an absolute path there, only as where that home would be: nothing is written)
    const named = layout({COUNTINGHOUSE_HOME: require('node:path').join(os.tmpdir(), '.countinghouse-r1')}, os.homedir);
    assert.strictEqual(defaultOnLine(named), `${SHORT}${off(named)}`, 'Windows: a named home, the shortened form, whole');
    assert.ok([...defaultOnLine(named)].length <= NOTICE_MAX);
    return;
  }
  const named = layout({COUNTINGHOUSE_HOME: '/home/someone/.countinghouse-r1'}, os.homedir);
  assert.strictEqual(defaultOnLine(named), `${THIRD}${off(named)}`, 'a named home: the third form, whole');
  // (a path long enough that no form fits whole, short enough that the command does: the explanation cut)
  const far = layout({COUNTINGHOUSE_HOME: `/home/someone/${'alexandra'.repeat(8)}`}, os.homedir);
  const cut = defaultOnLine(far);
  assert.ok([...cut].length <= NOTICE_MAX, cut);
  assert.ok(cut.endsWith(`\`${chLocal(far, 'upgrade --auto off')}\``), 'the command whole');
  assert.match(cut, /^automatic upgrades .*…\. To turn them off: /, 'the third form, its explanation cut before the command');
  for (const w of [def, named]) assert.ok([...defaultOnLine(w)].length <= NOTICE_MAX);
});

// The Fable high review of #241, F2: a runtime older than AUTO_FLAG_RUNTIME shows the file's value, else off, and takes
// an off with nothing stored as no change; so a home never set stays off there, told nothing, nothing run, until the
// runtime can show it. A stored on is the person's own, and goes on as before.
test('a runtime that can\'t show it: a home never set is off, told nothing, nothing run; a stored on still on', async () => {
  const {autoState, runtimeShowsAuto} = require('../lib/auto-default');
  const {h, where} = await home({runtime: '8.0.0'});
  assert.strictEqual(runtimeShowsAuto(where), false);
  const told = JSON.stringify({defaultOnTold: Date.now() - 60e3});
  assert.strictEqual(autoState(readSettings(where), JSON.parse(told), {runtimeShows: false}), 'off', 'told, but the runtime can\'t show it: off');
  const {r, said, runs} = await check(where, Date.now());
  assert.deepStrictEqual([said, runs.length, r.checked], [[], 0, false], JSON.stringify(said));
  assert.ok(!fs.existsSync(path.join(h, 'upgrade-check.json')) || JSON.parse(fs.readFileSync(path.join(h, 'upgrade-check.json'), 'utf8')).defaultOnTold === undefined, 'not recorded as told');
  setSetting(where, 'autoUpgrade', 'on', {by: 'cli', mayLoosen: true});
  assert.strictEqual(autoState(readSettings(where), null, {runtimeShows: false}), 'on', 'a stored on is the person\'s own');
  // (the runtime upgraded to one that shows it: a home never set goes as before)
  runtimeAt(where, require('../lib/auto-default').AUTO_FLAG_RUNTIME);
  assert.strictEqual(runtimeShowsAuto(where), true);
});
