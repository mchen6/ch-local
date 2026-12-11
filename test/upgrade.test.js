'use strict';
require('./tmp-dirs');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {upgrade} = require('../lib/upgrade');
const {latestVersions} = require('../lib/registry');
const {fakeIo, tmp} = require('./fake-io');
const {unhomed} = require('./unhomed');

function setup(versions = {'@countinghouse/ch-local': '0.2.0', '@countinghouse/ch-step-redact': '0.1.0'}, {unreleased = false} = {}) {
  const home = tmp('ch-home-');
  const runtime = Object.fromEntries(Object.entries(versions).filter(([n]) => n === '@countinghouse/ch-local' || n === 'countinghouse'));
  const given = Object.fromEntries(Object.entries(versions).filter(([n]) => runtime[n] == null));
  // the pack's modules (its scenario when none is given): modules.json by
  // its own writer
  const pack = Object.keys(given).length > 0 ? given : {'@countinghouse/ch-pack-ci-failure-triage': '0.1.0'};
  require('./store-helpers').writeHome(home, {'ci-failure-triage': pack}, {runtime, unreleased});
  return {home, done: () => fs.rmSync(home, {recursive: true, force: true})};
}
// The npm registry's abbreviated metadata, by package.
const registry = (latest) => async (url) => {
  const name = decodeURIComponent(url.replace('https://registry.npmjs.org/', ''));
  return {ok: true, status: 200, json: async () => ({name, 'dist-tags': {latest: latest[name]}})};
};

// `npx @countinghouse\/ch-local upgrade` from npm (docs/development/auto-upgrade.md): the newer
// ch-local, checked by its provenance, its pins read from its verified bytes,
// shown with what it adds, and on a yes installed through install. A fake
// registry and the test root reach it only as its test-only argument.
const {npmWorld, asInstalled} = require('./npm-world');
const {release, npm} = require('./install-helpers');
// a command as the home names it once an install wrote its launcher
// (lib/command-line.js), as a regular expression's source
const cmd = (h, args) => require('../lib/command-line').chLocal(require('../lib/home').layout({COUNTINGHOUSE_HOME: h}), args).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const recordOf = (home) => JSON.parse(fs.readFileSync(path.join(home, 'modules.json'), 'utf8'));
const historyOf = (home) => { try { return fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch (e) { return []; } };
const realFetch = (url, opts) => globalThis.fetch(url, opts);
// at a terminal: the yes is a person's (the review of #48)
const tty = (opts) => Object.assign(fakeIo(opts), {interactive: true});

test('upgrade shows the installed and the newer ch-local, checked; a no changes nothing', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
    const before = fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8');
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /ch-local 0\.1\.0 -> 0\.2\.0, its provenance checked/);
    assert.match(io.out, /nothing changed/);
    assert.strictEqual(io.asked.length, 1);
    assert.deepStrictEqual(io.execs, []);
    assert.strictEqual(fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8'), before);
  } finally {
    await w.close();
    s.done();
  }
});

test('nothing newer: up to date, nothing asked; a major: checked, shown as a major, and installed only on a yes at a terminal', async () => {
  const s = setup({'@countinghouse/ch-local': '0.2.0'});
  const w = await npmWorld(release());
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /everything is up to date/);
    assert.deepStrictEqual(io.asked, []);
  } finally {
    await w.close();
    s.done();
  }
  const s2 = setup({'@countinghouse/ch-local': '0.1.0'});
  const w2 = await npmWorld(release(), {version: '1.0.0'});
  try {
    const no = tty({env: {COUNTINGHOUSE_HOME: s2.home}, answers: ['no'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, no, w2.fromNpm), 0, no.err);
    assert.match(no.out, /ch-local 0\.1\.0 -> 1\.0\.0, its provenance checked/);
    assert.match(no.out, /ch-local 1\.0\.0 is a major upgrade: it may change how things work \(an automatic upgrade never takes it\)/);
    assert.strictEqual(no.asked.length, 1);
    assert.deepStrictEqual(no.execs, []);
    const piped = fakeIo({env: {COUNTINGHOUSE_HOME: s2.home}, answers: ['yes'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, piped, w2.fromNpm), 2, 'no terminal: nothing installed');
    const yes = tty({env: {COUNTINGHOUSE_HOME: s2.home}, answers: ['yes'], exec: npm('1.0.0'), fetch: realFetch});
    assert.strictEqual(await upgrade({}, yes, w2.fromNpm), 0, yes.err);
    assert.match(yes.out, /upgraded ch-local 0\.1\.0 -> 1\.0\.0/);
    assert.strictEqual(recordOf(s2.home).runtime.versions['@countinghouse/ch-local'], '1.0.0');
  } finally {
    await w2.close();
    s2.done();
  }
});

test('a development override in force: upgrade refuses, naming it, and fetches nothing', async () => {
  for (const env of [{CH_LOCAL_DEV: '1'}, {CH_LOCAL_REMOTE_MAP: 'https://api.githubcopilot.com=http://127.0.0.1:1'}]) {
    const s = setup({'@countinghouse/ch-local': '0.1.0'});
    try {
      const io = fakeIo({env: Object.assign({COUNTINGHOUSE_HOME: s.home}, env), fetch: realFetch});
      assert.strictEqual(await upgrade({}, io), 1);
      assert.match(io.err, new RegExp(`upgrades are off while a development override is set \\(${Object.keys(env)[0]}\\)`));
      assert.deepStrictEqual(io.fetches, []);
    } finally {
      s.done();
    }
  }
});

test('a release whose provenance fails is never offered: said, recorded, nothing asked or installed', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release(), {lie: '@countinghouse/ch-local'});
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 1);
    assert.match(io.err, /@countinghouse\/ch-local@0\.2\.0 .*not installed \(PROVENANCE_IDENTITY\)/);
    assert.deepStrictEqual(io.asked, []);
    assert.deepStrictEqual(io.execs, []);
    const h = historyOf(s.home).filter((e) => e.kind === 'upgrade');
    assert.deepStrictEqual(h.map((e) => [e.how, e.outcome, e.to]), [['cli', 'refused', '0.2.0']]);
  } finally {
    await w.close();
    s.done();
  }
});

test('a yes installs the new release from npm through install, recorded in history, rollback named', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], '0.2.0');
    assert.match(io.out, new RegExp(`upgraded ch-local 0\\.1\\.0 -> 0\\.2\\.0; ${cmd(s.home, 'rollback')} undoes it`));
    const h = historyOf(s.home).filter((e) => e.kind === 'upgrade');
    assert.deepStrictEqual(h.map((e) => [e.how, e.outcome, e.from, e.to]), [['cli', 'installed', '0.1.0', '0.2.0']]);
    assert.ok(io.fetches.every((u) => u.startsWith(w.reg.url)), 'the fake registry only');
    // the bytes whose pins were read are the bytes installed: fetched once
    assert.strictEqual(w.reg.requests.filter((u) => /ch-local-0\.2\.0\.tgz$/.test(u)).length, 1);
  } finally {
    await w.close();
    s.done();
  }
});

test('identity changes are shown before the question, marked as never taken automatically', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const installed = require('../lib/allowlist').ALLOWLIST.self;
  // the new release names another owner ID for itself; its certificate is
  // still the installed identity's, so it verifies
  const w = await npmWorld(release(), {edit: (doc) => { doc.self.ownerId += 1; }, signedAs: installed});
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, new RegExp(`its identity changes \\(an automatic upgrade never takes these\\):\\n  self's ownerId: ${installed.ownerId} -> ${installed.ownerId + 1}`));
  } finally {
    await w.close();
    s.done();
  }
});

test('what the new release adds is shown before the question', async () => {
  // (the installed release is this ch-local's own, package.json's: the
  // running release's pins verify the home; the new one a minor above it)
  const self = require('../package.json').version;
  const [maj, min] = self.split('.').map(Number);
  const s = setup({'@countinghouse/ch-local': self});
  // (as an install leaves it: additions are judged against the home's own
  // modules, from the store: L4)
  require('./install-helpers').installedHome(s.home, ['ci-failure-triage'], {runtime: {'@countinghouse/ch-local': self}});
  // (version 2: a module's key sent to a new origin)
  const w = await npmWorld(release(), {version: `${maj}.${min + 1}.0`, edit: (doc) => { doc.modules['@countinghouse/ch-access-github'].credentials = [{variable: 'GITHUB_TOKEN', origin: 'https://api.example.invalid'}]; }});
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
    // (the running ch-local is the installed release: its pins verify the
    // store's modules, the Reviewer's high on L4, 3)
    assert.strictEqual(await asInstalled(w.pinsDoc.pins, () => upgrade({}, io, w.fromNpm), w.installed), 0, io.err);
    assert.match(io.out, /it adds:\n  ch-access-github's key goes to https:\/\/api\.example\.invalid as GITHUB_TOKEN \(was https:\/\/api\.githubcopilot\.com as GITHUB_TOKEN\)\n/);
    // (a minor past 0.x is not breaking: never said to be)
    if (maj > 0) assert.doesNotMatch(io.out, /may break/);
  } finally {
    await w.close();
    s.done();
  }
});

test('the registry is asked for abbreviated metadata, one package per request', async () => {
  const io = fakeIo({fetch: registry({'@countinghouse/ch-local': '1.0.0'})});
  assert.deepStrictEqual(await latestVersions(['@countinghouse/ch-local'], io), {'@countinghouse/ch-local': '1.0.0'});
  assert.deepStrictEqual(io.fetches, ['https://registry.npmjs.org/@countinghouse%2Fch-local']);
});

// (Windows names a home that is not the default in words, beside each command)
test('the automatic-upgrade sentences name a home that is not the default, on Windows too', () => {
  const {autoWaits, autoBack} = require('../lib/upgrade');
  const where = {home: path.resolve('/home/dev/ch')};
  const {homeNote, homePrefix} = require('../lib/command-line');
  const home = homeNote(where, 'win32');
  assert.match(home, /COUNTINGHOUSE_HOME set to/);
  const prefix = homePrefix(where, 'linux');
  assert.match(prefix, /^COUNTINGHOUSE_HOME="[^"]+" $/);
  assert.ok(autoWaits(where, 'linux').endsWith(`waits for your own \`${prefix}npx @countinghouse/ch-local upgrade\``), autoWaits(where, 'linux'));
  assert.ok(autoBack(where, 'linux').startsWith(`\`${prefix}npx @countinghouse/ch-local rollback\` returns`), autoBack(where, 'linux'));
  assert.ok(autoWaits(where, 'win32').endsWith(`waits for your own \`npx @countinghouse/ch-local upgrade\`${home}`), autoWaits(where, 'win32'));
  assert.ok(autoBack(where, 'win32').startsWith(`\`npx @countinghouse/ch-local rollback\`${home} returns`), autoBack(where, 'win32'));
});

test('the automatic-upgrade setting is on by default, stored on request, and asks the network nothing', async () => {
  const s = setup();
  try {
    // on from unset where automatic upgrades aren't on yet (the person not told, or a runtime that can't show it):
    // a loosening from off, asked at a terminal, though on is the default (the Fable high review of #241, F3; a stored
    // off is asked too: test/ceiling.test.js, test/auto-default.test.js)
    const on = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['y']}), {interactive: true});
    assert.strictEqual(await upgrade({auto: 'on'}, on), 0);
    assert.deepStrictEqual(on.asked, ['Loosen autoUpgrade from off to on? This is kept until you change it back. [y/N] ']);
    // (not at a terminal: refused, nothing stored)
    const other = setup();
    try {
      const no = fakeIo({env: {COUNTINGHOUSE_HOME: other.home}});
      assert.strictEqual(await upgrade({auto: 'on'}, no), 2);
      assert.ok(!fs.existsSync(path.join(other.home, 'settings.json')) || JSON.parse(fs.readFileSync(path.join(other.home, 'settings.json'), 'utf8')).values.autoUpgrade === undefined, 'nothing stored');
    } finally {
      other.done();
    }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'settings.json'), 'utf8')), {version: 1, values: {autoUpgrade: true}});
    const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: s.home});
    const command = (args, platform) => require('../lib/command-line').hintCommand(where, args, platform);
    for (const platform of ['linux', 'win32']) {
      const here = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: s.home}}), {platform});
      assert.strictEqual(await upgrade({auto: 'on'}, here), 0);
      const said = `automatic upgrades are on: start checks for new versions once a day, or as upgradeCheck sets it (weekly, or never: then nothing installs automatically); a new one, checked by its pins and its provenance, installs automatically at a check 72 hours or more after it was published and first seen here, and runs new code with your keys; a major or breaking version, a version you rolled back from, or one that adds to what you have or changes its identity, always waits for your own ${command('upgrade', platform)}; ${command('rollback', platform)} returns to the version before, while it is kept\n`;
      assert.ok(here.out.includes(said), here.out);
    }
    assert.strictEqual(await upgrade({auto: 'off'}, fakeIo({env: {COUNTINGHOUSE_HOME: s.home}})), 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'settings.json'), 'utf8')), {version: 1, values: {autoUpgrade: false}});
    assert.deepStrictEqual(on.fetches, []);
  } finally {
    s.done();
  }
});

test('upgrade refuses over an unreleased install until a clean install from a release, and asks the network nothing', async () => {
  const s = setup(undefined, {unreleased: true});
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}});
    assert.strictEqual(await upgrade({}, io), 1);
    assert.match(io.err, /unreleased install.*clean install from a release/);
    // (the way out this ch-local takes: from npm on a release, no --from)
    const npmOnly = require('../lib/pins').npmOnlyRelease(require('../lib/allowlist').ALLOWLIST);
    assert.ok(io.err.includes(require('../lib/upgrade').unreleasedAdvice(require('../lib/home').layout({COUNTINGHOUSE_HOME: s.home}), npmOnly)), io.err);
    assert.deepStrictEqual(io.fetches, []);
  } finally {
    s.done();
  }
});

// A released ch-local installs only from npm, so an unreleased home's way out
// is a clean install from npm; a folder only where a folder can install it
test('an unreleased home is told to reinstall from npm on a release, from a folder otherwise', () => {
  const {unreleasedAdvice} = require('../lib/upgrade');
  const w = require('../lib/home').layout({COUNTINGHOUSE_HOME: tmp('ch-home-')});
  // (on a release: npx @latest, a published copy -- never the home's own launcher, the development build; on Windows with
  // the home said beside it, as every npx hint says it)
  const {npxLatest, homeNote} = require('../lib/command-line');
  assert.strictEqual(unreleasedAdvice(w, true), `reinstall with \`${npxLatest(w, 'install --pack <name>')}\`${homeNote(w)} first`);
  assert.strictEqual(unreleasedAdvice(w, true, 'win32'), `reinstall with \`${npxLatest(w, 'install --pack <name>', 'win32')}\`${homeNote(w, 'win32')} first`);
  assert.ok(/\(with COUNTINGHOUSE_HOME set to .+\) first$/.test(unreleasedAdvice(w, true, 'win32')), 'the home named on Windows');
  // (before a release: from a folder, the command as every hint writes it -- the home said beside an npx one on Windows)
  assert.strictEqual(unreleasedAdvice(w, false), `reinstall with ${require('../lib/command-line').hintCommand(w, 'install --pack <name> --from <release directory>')} first`);
  assert.ok(unreleasedAdvice(w, false).includes('install --pack <name> --from <release directory>'));
});

// install's notice (no question) that automatic upgrades are on by default: test/auto-default.test.js

// the review of #48 --------------------------------------------------------

test('the yes is a person\'s at a terminal: a piped answer installs nothing; a no and an override are recorded too', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release());
  try {
    const piped = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, piped, w.fromNpm), 2);
    // (a 0.x minor, held back from --yes: at a terminal; a newer version nothing holds back names --yes, below)
    assert.match(piped.err, /installing 0\.2\.0 is confirmed at a terminal: run (?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local upgrade in one; nothing changed/);
    assert.deepStrictEqual([piped.asked.length, piped.execs.length], [0, 0]);
    const no = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, no, w.fromNpm), 0);
    // a 0.x minor: shown as one that may break, still asked
    assert.match(no.out, /under semver a 0\.x minor or 0\.0\.x patch may break what works now/);
    const over = tty({env: {COUNTINGHOUSE_HOME: s.home, CH_LOCAL_DEV: '1'}, answers: ['yes'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, over, w.fromNpm), 1);
    assert.deepStrictEqual(historyOf(s.home).map((e) => [e.outcome, e.reason || null]),
      [['no-terminal', null], ['declined', null], ['override', 'CH_LOCAL_DEV']]);
  } finally {
    await w.close();
    s.done();
  }
});

// --yes (lib/confirm-rule.js): a newer version needs no terminal, the user's --yes its yes; at a terminal it
// skips the question; it never confirms a version that is not newer
// (the running release's pins are the world's, as test/auto-apply.test.js runs it: so a newer patch of it
// adds nothing and changes no identity)
const asRunning = (w, go) => asInstalled(w.pinsDoc.pins, go, w.installed);
// (a home as an install of this release leaves it, offered its next patch, as test/auto-apply.test.js does)
const SELF_VERSION = require('../package.json').version;
const NEXT_PATCH = SELF_VERSION.replace(/\.(\d+)$/, (m, p) => `.${Number(p) + 1}`);
const installedAt = (version) => {
  const home = tmp('ch-home-');
  require('./install-helpers').installedHome(home, ['ci-failure-triage'], {runtime: {'@countinghouse/ch-local': version, countinghouse: '8.0.0'}});
  return {home, done: () => fs.rmSync(home, {recursive: true, force: true})};
};

test('upgrade --yes installs a newer version that breaks and adds nothing outside a terminal, and at one without asking', async () => {
  for (const at of [fakeIo, tty]) {
    const s = installedAt(SELF_VERSION);
    // (a patch: nothing held back, lib/confirm-rule.js heldBack)
    const w = await npmWorld(release(), {version: NEXT_PATCH});
    try {
      const io = at({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm(NEXT_PATCH), fetch: realFetch});
      assert.strictEqual(await asRunning(w, () => upgrade({yes: true}, io, w.fromNpm)), 0, io.err + io.out);
      assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], NEXT_PATCH);
      assert.deepStrictEqual(io.asked, []);
    } finally {
      await w.close();
      s.done();
    }
  }
});

test('upgrade --check names --yes for a newer version nothing holds back', async () => {
  const s = installedAt(SELF_VERSION);
  const w = await npmWorld(release(), {version: NEXT_PATCH});
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, fetch: realFetch});
    assert.strictEqual(await asRunning(w, () => upgrade({check: true}, io, w.fromNpm)), 0, io.err);
    assert.match(io.out, new RegExp(`To install it: \`${cmd(s.home, 'upgrade --yes')}\`, or \`${cmd(s.home, 'upgrade')}\` in your own terminal\\n$`));
  } finally {
    await w.close();
    s.done();
  }
});

// (the line that stops a plain piped `upgrade`: a newer version nothing holds back, no --yes, no terminal)
test('a newer version nothing holds back, without --yes and without a terminal: needs your yes, nothing installed', async () => {
  const s = installedAt(SELF_VERSION);
  const w = await npmWorld(release(), {version: NEXT_PATCH});
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(NEXT_PATCH), fetch: realFetch});
    assert.strictEqual(await asRunning(w, () => upgrade({}, io, w.fromNpm)), 2);
    assert.match(io.err, new RegExp(`installing ${NEXT_PATCH.replace(/\./g, '\\.')} needs your yes: run \\S*.*upgrade --yes`));
    assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], SELF_VERSION);
    assert.deepStrictEqual([io.asked, io.execs], [[], []]);
  } finally {
    await w.close();
    s.done();
  }
});

// --yes against what it adds, and against where its packages are built from, end to end
test('upgrade --yes never takes a newer patch that adds modules, or whose packages are built elsewhere', async () => {
  // (adds: a home without the pack's parts, run as the world's release)
  const s = setup({'@countinghouse/ch-local': SELF_VERSION});
  const w = await npmWorld(release(), {version: NEXT_PATCH});
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm(NEXT_PATCH), fetch: realFetch});
    assert.strictEqual(await asRunning(w, () => upgrade({yes: true}, io, w.fromNpm)), 2);
    assert.match(io.err, /adds modules to what you have/);
    assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], SELF_VERSION);
  } finally {
    await w.close();
    s.done();
  }
  // (identity: the installed home, judged by this ch-local's own pins, which the world's builds don't match)
  const s2 = installedAt(SELF_VERSION);
  const w2 = await npmWorld(release(), {version: NEXT_PATCH});
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s2.home}, exec: npm(NEXT_PATCH), fetch: realFetch});
    assert.strictEqual(await upgrade({yes: true}, io, w2.fromNpm), 2);
    assert.match(io.out, /its identity changes/);
    assert.match(io.err, /--yes confirms only a newer version that isn't marked as breaking and adds no modules; /);
    assert.strictEqual(recordOf(s2.home).runtime.versions['@countinghouse/ch-local'], SELF_VERSION);
  } finally {
    await w2.close();
    s2.done();
  }
});

// (run by a ch-local other than the installed one -- npx of another version -- what the new version adds is judged
// against the wrong pins: --yes refused, the installed launcher named first)
test('upgrade --yes from a ch-local that is not the installed one: refused, naming the installed one', async () => {
  const s = installedAt(SELF_VERSION);
  const w = await npmWorld(release(), {version: NEXT_PATCH});
  try {
    const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm(NEXT_PATCH), fetch: realFetch}), {selfVersion: '99.0.0'});
    assert.strictEqual(await asRunning(w, () => upgrade({yes: true}, io, w.fromNpm)), 2);
    assert.match(io.err, /the ch-local running this \(99\.0\.0\) is not the installed one/);
    assert.match(io.err, new RegExp(`run the installed one \\(\`${cmd(s.home, 'upgrade --yes')}\`\\), or \`${cmd(s.home, 'upgrade')}\` in a terminal; nothing changed`));
    assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], SELF_VERSION);
  } finally {
    await w.close();
    s.done();
  }
});

test('upgrade --yes never takes a newer version an automatic upgrade holds back: a 0.x minor, a major', async () => {
  for (const [installed, offered, why] of [['0.1.0', undefined, /0\.2\.0 may break what works now/], ['0.2.0', '1.0.0', /1\.0\.0 is a major version/]]) {
    const s = setup({'@countinghouse/ch-local': installed});
    const w = await npmWorld(release(), offered ? {version: offered} : {});
    try {
      const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm(), fetch: realFetch});
      assert.strictEqual(await upgrade({yes: true}, io, w.fromNpm), 2);
      assert.match(io.err, /--yes confirms only a newer version that isn't marked as breaking and adds no modules; /);
      assert.match(io.err, why);
      assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], installed);
      assert.deepStrictEqual([io.asked, io.execs], [[], []]);
    } finally {
      await w.close();
      s.done();
    }
  }
});

test('with confirmAtTerminal off, a newer version outside a terminal needs no --yes either', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release());
  try {
    require('../lib/settings').setSetting(require('../lib/home').layout({COUNTINGHOUSE_HOME: s.home}), 'confirmAtTerminal', 'off', {by: 'cli', mayLoosen: true, confirmed: 'cli'});
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], '0.2.0');
    assert.deepStrictEqual(io.asked, []);
  } finally {
    await w.close();
    s.done();
  }
});

// (an older release is never offered: up to date, nothing installed; the --yes refusal for one that is
// offered and not newer is the rule's, lib/confirm-rule.js upgradeOp)
test('upgrade --yes never installs a version that is not newer', async () => {
  const s = setup({'@countinghouse/ch-local': '0.3.0'});
  const w = await npmWorld(release());
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({yes: true}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /everything is up to date/);
    assert.strictEqual(recordOf(s.home).runtime.versions['@countinghouse/ch-local'], '0.3.0');
    assert.deepStrictEqual([io.asked, io.execs], [[], []]);
  } finally {
    await w.close();
    s.done();
  }
});

// A release that withdraws the pack `name`: its entry and the pins of its
// packages that nothing else in the release uses are gone, as a real one's are.
const withdrawFrom = (name) => (doc) => {
  const gone = doc.packs[name].modules;
  delete doc.packs[name];
  const used = new Set([...doc.runtime.packages, ...Object.values(doc.packs).flatMap((p) => p.modules)]);
  // (version 2: a module no pack lists has no description either)
  for (const pkg of gone) if (!used.has(pkg)) { delete doc.pins[pkg]; if (doc.modules != null) delete doc.modules[pkg]; }
};

// Withdrawn packs (maintainer's decision, 2026-11-17): a release that no longer
// lists the home's one pack still upgrades (a pack is usually withdrawn for a
// security problem: staying on the old release would keep running it). The
// runtime is installed; the pack's record entry, its files and its data stay
// byte for byte; the notice is said and recorded, as information; start then
// skips the pack.
test('a release that withdraws the home\'s one pack upgrades: the runtime installed, the pack kept byte for byte, the notice said and recorded', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release(), {edit: withdrawFrom('ci-failure-triage')});
  try {
    const {layout} = require('../lib/home');
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    const entry = recordOf(s.home).packs['ci-failure-triage'];
    // the pack's scenario in the module store
    const dir = require('./store-helpers').storeModule(s.home, '@countinghouse/ch-pack-ci-failure-triage', '0.1.0',
      {countinghouse: {role: 'scenario'}, files: {'pack-file': 'the pack\'s own bytes'}});
    fs.mkdirSync(path.join(where.moduleData, 'ch-pack-ci-failure-triage'), {recursive: true});
    fs.writeFileSync(path.join(where.moduleData, 'ch-pack-ci-failure-triage', 'state.json'), '{"kept":true}');
    const bytes = () => ({pack: fs.readFileSync(path.join(dir, 'pack-file'), 'utf8'), data: fs.readFileSync(path.join(where.moduleData, 'ch-pack-ci-failure-triage', 'state.json'), 'utf8')});
    const before = bytes();
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    // said before the question, and after the install
    assert.match(io.out, /it withdraws:\n  ci-failure-triage \(it stays installed and is not started after the upgrade; `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local remove-pack ci-failure-triage` removes it\)/);
    assert.match(io.out, new RegExp(`upgraded ch-local 0\\.1\\.0 -> 0\\.2\\.0; ${cmd(s.home, 'rollback')} undoes it`));
    assert.match(io.out, new RegExp(`pack ci-failure-triage was withdrawn in this release and was not started; \`${cmd(s.home, 'remove-pack ci-failure-triage')}\` removes it`));
    assert.doesNotMatch(io.out, /was dropped/);
    const after = recordOf(s.home);
    assert.strictEqual(after.runtime.versions['@countinghouse/ch-local'], '0.2.0', 'the runtime upgraded');
    // the pack stays recorded as it was; the record's withdrawn list names its
    // modules, so start and a running start's applier never load it (#413
    // section 9.7)
    assert.deepStrictEqual(after.packs['ci-failure-triage'], entry, 'its entry kept');
    assert.deepStrictEqual(after.withdrawn, ['@countinghouse/ch-pack-ci-failure-triage']);
    assert.deepStrictEqual(bytes(), before, 'its files and data byte for byte');
    const h = historyOf(s.home);
    assert.deepStrictEqual(h.filter((e) => e.kind === 'upgrade').map((e) => [e.outcome, e.to]), [['installed', '0.2.0']]);
    assert.deepStrictEqual(h.filter((e) => e.change === 'withdrawn').map((e) => [e.pack, e.to]), [['ci-failure-triage', '0.2.0']]);
  } finally {
    await w.close();
    s.done();
  }
});

// The runtime-only install (a release that withdraws the pack) runs every
// check a pack install runs on the runtime's packages: their pins, their
// sha512 integrity and their provenance (lib/install.js: names, the pinned
// and lockfile checks, fetchRelease, loadTarballs, lockfileProblem, npm ci,
// the installed version); it skips only placing the pack. A runtime package
// whose provenance or integrity fails is refused: nothing installed, the
// record unchanged.
test('a release that withdraws the pack: its runtime packages are verified as any install\'s; a bad provenance or integrity installs nothing', async () => {
  for (const [what, opts] of [
    ['provenance', {lie: 'countinghouse', edit: withdrawFrom('ci-failure-triage')}],
    ['integrity', {edit: (doc) => { withdrawFrom('ci-failure-triage')(doc); doc.pins.countinghouse.integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`; }}]
  ]) {
    const s = setup({'@countinghouse/ch-local': '0.1.0'});
    const w = await npmWorld(release(), opts);
    try {
      const before = fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8');
      const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
      assert.strictEqual(await upgrade({}, io, w.fromNpm), 1, `${what}: ${io.err}`);
      assert.match(io.out, /it withdraws:/, `${what}: the runtime-only path`);
      assert.match(io.err, /countinghouse/, `${what}: the package named`);
      assert.match(io.err, /the upgrade to 0\.2\.0 failed; nothing changed/, what);
      assert.deepStrictEqual(io.execs, [], `${what}: npm never ran`);
      assert.strictEqual(fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8'), before, `${what}: the record unchanged`);
      assert.deepStrictEqual(historyOf(s.home).filter((e) => e.kind === 'upgrade').map((e) => e.outcome), ['failed'], what);
      assert.deepStrictEqual(historyOf(s.home).filter((e) => e.change === 'withdrawn'), [], `${what}: no withdrawal recorded`);
    } finally {
      await w.close();
      s.done();
    }
  }
});

// Withdrawn by the record (#413 section 9.7): a home whose one pack the
// record's withdrawn list names (an earlier upgrade's pins wrote it) still
// upgrades: a later release may be the security fix it needs. A release that
// lists it again brings it to its pins, with nothing to add back.
test('a home whose one pack the record lists as withdrawn still upgrades; a release that lists it again brings it to its pins', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  require('./store-helpers').editHome(s.home, (r) => r, {release: {packs: {}}});
  assert.deepStrictEqual(recordOf(s.home).withdrawn, ['@countinghouse/ch-pack-ci-failure-triage']);
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /upgraded ch-local 0\.1\.0 -> 0\.2\.0/);
    const rec = recordOf(s.home);
    assert.deepStrictEqual(rec.withdrawn, [], 'listed again: no longer withdrawn');
    assert.strictEqual(rec.packs['ci-failure-triage'].modules['@countinghouse/ch-pack-ci-failure-triage'], '0.1.0', 'at this release\'s pins');
    assert.doesNotMatch(io.out, /adds it back/);
  } finally {
    await w.close();
    s.done();
  }
});

// The deep review of #77 (HIGH): a later full upgrade keeps a held pack (one
// a rollback's restored release lacked), its entry and its module versions
// in the store (the maintainer's "nothing deleted").
test('a full upgrade keeps a held pack: its entry and its module versions', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const {storeModule, editHome} = require('./store-helpers');
  const gone = {from: {release: '0.0.9'}, modules: {'@countinghouse/ch-pack-gone': '1.0.0'}};
  const dir = storeModule(s.home, '@countinghouse/ch-pack-gone', '1.0.0', {countinghouse: {role: 'scenario'}, files: {kept: 'the pack\'s own bytes'}});
  editHome(s.home, (r) => ({...r, held: {gone}}));
  const nw = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, nw.fromNpm), 0, io.err);
    assert.deepStrictEqual(recordOf(s.home).held, {gone}, 'held as it was');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'kept'), 'utf8'), 'the pack\'s own bytes', 'its store version kept');
  } finally {
    await nw.close();
    s.done();
  }
});

// the medium review of L1a-2, 1: a pack the record lists as withdrawn is no
// pack an upgrade serves, so one live pack beside it still upgrades
test('a home with one pack and one the record lists as withdrawn upgrades: not "several packs"', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const {editHome} = require('./store-helpers');
  editHome(s.home, (r) => ({...r, packs: {...r.packs, gone: {from: {release: '0.0.9'}, modules: {'@countinghouse/ch-pack-gone': '1.0.0'}}}}),
    {release: {packs: {'ci-failure-triage': {packages: Object.keys(recordOf(s.home).packs['ci-failure-triage'].modules)}}}});
  assert.deepStrictEqual(recordOf(s.home).withdrawn, ['@countinghouse/ch-pack-gone']);
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /upgraded ch-local 0\.1\.0 -> 0\.2\.0/);
    assert.ok(!historyOf(s.home).some((e) => e.outcome === 'several-packs'));
    assert.ok(recordOf(s.home).packs.gone != null, 'the withdrawn pack stays recorded');
  } finally {
    await w.close();
    s.done();
  }
});

// L4 (#413 rev 3 section 9.6): a release is a tested set, installed as one.
// Two packs share ch-step-redact at 0.2.0; ch-step-other is at 0.1.0. The
// release pins ch-step-redact at 0.1.0 (back) and ch-step-other at 0.2.0.
const TRIAGE_MODS = {'@countinghouse/ch-pack-ci-failure-triage': '0.1.0', '@countinghouse/ch-access-github': '0.1.0', '@countinghouse/ch-step-redact': '0.2.0'};
const OTHER_MODS = {'@countinghouse/ch-pack-other': '0.3.0', '@countinghouse/ch-step-redact': '0.2.0', '@countinghouse/ch-step-other': '0.1.0'};
function twoPacks() {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const {storeModule, editHome} = require('./store-helpers');
  // (the store holds the versions the release does not pin, which it must
  // keep, never sweep; one it pins comes from the release itself: install
  // never puts other contents under a version the record names)
  for (const [m, v] of [['@countinghouse/ch-step-redact', '0.2.0'], ['@countinghouse/ch-step-other', '0.1.0']]) storeModule(s.home, m, v, {countinghouse: {role: 'part'}, files: {kept: `${m}@${v}`}});
  editHome(s.home, (r) => ({...r, packs: {'ci-failure-triage': {from: {release: '0.1.0'}, modules: TRIAGE_MODS}, other: {from: {release: '0.1.0'}, modules: OTHER_MODS}}}));
  return s;
}
const stored = (home, m, v) => path.join(home, 'module-store', ...m.split('/'), v);

test('L4: a home with two packs upgrades as one release: every pack to its pins, no version asked, each moving module said once with its packs, a move back said', async () => {
  const s = twoPacks();
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /its modules move:\n  ch-step-other 0\.1\.0 -> 0\.2\.0 \(other\)\n  ch-step-redact 0\.2\.0 -> 0\.1\.0, back to an earlier version \(ci-failure-triage, other\)\n/);
    assert.strictEqual(io.asked.length, 1, 'one question, the upgrade\'s own');
    assert.match(io.out, new RegExp(`upgraded ch-local 0\\.1\\.0 -> 0\\.2\\.0; ${cmd(s.home, 'rollback')} undoes it`));
    const rec = recordOf(s.home);
    assert.strictEqual(rec.packs['ci-failure-triage'].modules['@countinghouse/ch-step-redact'], '0.1.0');
    assert.deepStrictEqual(rec.packs.other.modules, {'@countinghouse/ch-pack-other': '0.3.0', '@countinghouse/ch-step-redact': '0.1.0', '@countinghouse/ch-step-other': '0.2.0'});
    assert.strictEqual(rec.modules['@countinghouse/ch-step-redact'].version, '0.1.0', 'the version that loads is the one the preview said');
    assert.ok(!historyOf(s.home).some((e) => e.outcome === 'several-packs'));
  } finally {
    await w.close();
    s.done();
  }
});

// the Reviewer on the L4 plan: a module moves back in one pack while another
// pack (here withdrawn by the release, so not moved) holds it at the newer
// version. The preview, what the store keeps and which version loads agree.
test('L4: a module moving back in one pack while a withdrawn pack holds it newer: said for the pack that moves it, both versions kept, the moved one loads', async () => {
  const s = twoPacks();
  const w = await npmWorld(release(), {edit: withdrawFrom('other')});
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    // (the running release serves both packs: start's rule, the Reviewer's
    // high on #101, round 2)
    assert.strictEqual(await asInstalled(w.pinsDoc.pins, () => upgrade({}, io, w.fromNpm), w.installed), 0, io.err);
    assert.match(io.out, /it withdraws:\n  other /);
    assert.match(io.out, /its modules move:\n  ch-step-redact 0\.2\.0 -> 0\.1\.0, back to an earlier version \(ci-failure-triage\)\n/);
    assert.doesNotMatch(io.out, /ch-step-other 0\.1\.0 ->/, 'a withdrawn pack\'s modules do not move');
    const rec = recordOf(s.home);
    assert.strictEqual(rec.packs['ci-failure-triage'].modules['@countinghouse/ch-step-redact'], '0.1.0');
    assert.strictEqual(rec.packs.other.modules['@countinghouse/ch-step-redact'], '0.2.0', 'the withdrawn pack keeps its own');
    assert.strictEqual(rec.modules['@countinghouse/ch-step-redact'].version, '0.1.0', 'the live pack\'s version loads, as the preview said');
    for (const v of ['0.1.0', '0.2.0']) assert.ok(fs.existsSync(stored(s.home, '@countinghouse/ch-step-redact', v)), `ch-step-redact ${v} kept in the store`);
    assert.strictEqual(fs.readFileSync(path.join(stored(s.home, '@countinghouse/ch-step-redact', '0.2.0'), 'kept'), 'utf8'), '@countinghouse/ch-step-redact@0.2.0');
  } finally {
    await w.close();
    s.done();
  }
});

// L4 (#413 rev 3 sections 9.3 and 9.6; C's L4 notes): additions are judged
// against what the home has installed, each module described from the store
// at the version the record names, not against the bundled pins of the
// ch-local that runs. Here the home keeps ch-access-github at 0.0.9, whose
// manifest declares no key; the release's sends one, so it is said, though
// the bundled pins already describe that key.
test('L4: what a release adds is judged against the home\'s installed modules, not the bundled pins: a key a module kept off its pin never sent is said', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const {storeModule, editHome} = require('./store-helpers');
  storeModule(s.home, '@countinghouse/ch-access-github', '0.0.9', {countinghouse: {role: 'part'}});
  editHome(s.home, (r) => ({...r, packs: {'ci-failure-triage': {from: {release: '0.1.0'},
    modules: {'@countinghouse/ch-pack-ci-failure-triage': '0.1.0', '@countinghouse/ch-access-github': '0.0.9', '@countinghouse/ch-step-redact': '0.1.0'}}}}));
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /it adds:\n(  .*\n)*  ch-access-github sends a key \(GITHUB_TOKEN\) to https:\/\/api\.githubcopilot\.com/);
  } finally {
    await w.close();
    s.done();
  }
});

// R-chlocal-upgrade-line-moves (business's words): the automatic upgrade's
// line names the runtime's move and every forward move, each module with its
// packs, after the parts to act on; back moves and drops keep their words; the
// preview gains the runtime
test('the upgrade line names the runtime\'s move and each module that moved forward, with its packs; the preview names the runtime too', () => {
  const {autoMovesText, forwardMovesText, movesLines, runtimeMove} = require('../lib/upgrade');
  const moved = {moves: [
    {module: '@countinghouse/ch-access-github', from: '0.3.2', to: '0.7.0', back: false, packs: ['ci-failure-triage', 'sentry-to-linear']},
    {module: '@countinghouse/ch-step-log-clean', from: '0.3.0', to: '0.2.9', back: true, packs: ['ci-failure-triage']},
    {module: '@countinghouse/ch-step-redact', from: '0.2.8', to: '0.2.9', back: false, packs: ['ci-failure-triage']}
  ], dropped: [{module: '@countinghouse/ch-step-old', packs: ['sentry-to-linear'], keptBy: []}]};
  const runtime = runtimeMove({runtime: {versions: {countinghouse: '8.0.1'}}}, {pins: {countinghouse: {version: '9.0.0'}}});
  assert.deepStrictEqual(runtime, {from: '8.0.1', to: '9.0.0', back: false});
  assert.strictEqual(autoMovesText(moved, runtime),
    '; ch-step-log-clean moved back 0.3.0 -> 0.2.9 (ci-failure-triage)' +
    '; ch-step-old is no longer in sentry-to-linear: it stays installed and is not started');
  assert.strictEqual(forwardMovesText(moved, runtime),
    '; the countinghouse runtime moved 8.0.1 -> 9.0.0' +
    '; the packs\' modules moved: ch-access-github 0.3.2 -> 0.7.0 (ci-failure-triage, sentry-to-linear), ch-step-redact 0.2.8 -> 0.2.9 (ci-failure-triage)');
  assert.deepStrictEqual(movesLines(moved, runtime), [
    'its runtime and modules move:\n  the countinghouse runtime 8.0.1 -> 9.0.0\n' +
    '  ch-access-github 0.3.2 -> 0.7.0 (ci-failure-triage, sentry-to-linear)\n' +
    '  ch-step-log-clean 0.3.0 -> 0.2.9, back to an earlier version (ci-failure-triage)\n' +
    '  ch-step-redact 0.2.8 -> 0.2.9 (ci-failure-triage)',
    'it no longer lists:\n  ch-step-old (sentry-to-linear): it stays installed and is not started']);
  // (no move: nothing said; a record with no runtime version, or a release with no runtime pin: nothing)
  assert.strictEqual(runtimeMove({runtime: {versions: {countinghouse: '9.0.0'}}}, {pins: {countinghouse: {version: '9.0.0'}}}), null);
  assert.strictEqual(runtimeMove({runtime: {versions: {}}}, {pins: {countinghouse: {version: '9.0.0'}}}), null);
  assert.strictEqual(runtimeMove({runtime: {versions: {countinghouse: '8.0.1'}}}, {pins: {}}), null);
  assert.strictEqual(autoMovesText({moves: [], dropped: []}), '');
  assert.strictEqual(forwardMovesText({moves: [], dropped: []}, null), '');
  assert.deepStrictEqual(movesLines({moves: [], dropped: []}, null), []);
  // (no runtime move: the block keeps its heading)
  assert.deepStrictEqual(movesLines({moves: moved.moves.slice(0, 1), dropped: []}, null), ['its modules move:\n  ch-access-github 0.3.2 -> 0.7.0 (ci-failure-triage, sentry-to-linear)']);
  // (only the runtime moving: the preview's block holds it alone)
  assert.deepStrictEqual(movesLines({moves: [], dropped: []}, runtime), ['its runtime and modules move:\n  the countinghouse runtime 8.0.1 -> 9.0.0']);
  // (a release that pins an earlier runtime: said as moving back, as a module's is)
  const earlier = runtimeMove({runtime: {versions: {countinghouse: '9.0.0'}}}, {pins: {countinghouse: {version: '8.5.0'}}});
  assert.deepStrictEqual(earlier, {from: '9.0.0', to: '8.5.0', back: true});
  // (first on the line, with the modules moved back: never what a cut takes)
  assert.strictEqual(autoMovesText(moved, earlier), '; the countinghouse runtime moved back 9.0.0 -> 8.5.0' +
    '; ch-step-log-clean moved back 0.3.0 -> 0.2.9 (ci-failure-triage)' +
    '; ch-step-old is no longer in sentry-to-linear: it stays installed and is not started');
  assert.strictEqual(forwardMovesText({moves: [], dropped: []}, earlier), '');
  assert.deepStrictEqual(movesLines({moves: [], dropped: []}, earlier), ['its runtime and modules move:\n  the countinghouse runtime 9.0.0 -> 8.5.0, back to an earlier version']);
});

test('the preview names the runtime\'s move in its moves block', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0', countinghouse: '8.0.0'});
  const w = await npmWorld(release({versions: {countinghouse: '9.0.0'}}));
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /its runtime and modules move:\n  the countinghouse runtime 8\.0\.0 -> 9\.0\.0\n/);
  } finally {
    await w.close();
    s.done();
  }
});

// the medium on L4, 4 and 5: moves and drops are judged per pack, against
// that pack's own list in the new release; a pack the release lists again
// (relisted after a withdrawal) is counted
test('L4: releaseMoves judges each pack against its own new list: a module moved to a pack not installed is no longer listed here; a relisted pack\'s moves are said', () => {
  const {releaseMoves} = require('../lib/upgrade');
  const record = {packs: {a: {modules: {m: '1.0.0', p: '1.0.0'}}, back: {modules: {q: '2.0.0'}}},
    modules: {m: {version: '1.0.0'}, p: {version: '1.0.0'}, q: {version: '2.0.0'}}};
  // m now listed only under y (not installed); back relisted, q moving back
  const allow = {packs: {a: {modules: ['p']}, y: {modules: ['m']}, back: {modules: ['q']}}, pins: {m: {version: '1.1.0'}, p: {version: '1.0.1'}, q: {version: '1.9.0'}}};
  assert.deepStrictEqual(releaseMoves(record, allow, ['a', 'back']), {
    moves: [{module: 'p', from: '1.0.0', to: '1.0.1', back: false, packs: ['a']}, {module: 'q', from: '2.0.0', to: '1.9.0', back: true, packs: ['back']}],
    dropped: [{module: 'm', packs: ['a'], keptBy: []}]
  });
  // (a module one pack drops and another moved pack keeps stays running
  // through it: the Reviewer's high on L4, 6)
  const both = {packs: {a: {modules: {m: '1.0.0'}}, b: {modules: {m: '1.0.0'}}}, modules: {m: {version: '1.0.0'}}};
  const keep = {packs: {a: {modules: []}, b: {modules: ['m']}}, pins: {m: {version: '1.0.0'}}};
  const r = releaseMoves(both, keep, ['a', 'b']);
  assert.deepStrictEqual(r.dropped, [{module: 'm', packs: ['a'], keptBy: ['b']}]);
  assert.deepStrictEqual(require('../lib/upgrade').movesLines(r), ['it no longer lists:\n  m (a): it stays running through b']);
  // a pack not served (withdrawn in the record, say) keeps nothing running
  assert.deepStrictEqual(releaseMoves(both, keep, ['a', 'b'], ['a']).dropped, [{module: 'm', packs: ['a'], keptBy: []}]);
});

// the medium on L4, 3: every pack an install moves is held to the operator's
// allowlist, not only the one named
test('L4: an upgrade moving a pack the operator\'s allowlist refuses moves nothing, and says which', async () => {
  const s = twoPacks();
  // the runtime's ceiling reader, as an installed runtime has it: the
  // triage pack's modules only
  const dir = path.join(s.home, 'app', 'node_modules', 'countinghouse', 'lib');
  fs.mkdirSync(dir, {recursive: true});
  const ceiling = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: true,
    modules: ['@countinghouse/ch-pack-ci-failure-triage', '@countinghouse/ch-access-github', '@countinghouse/ch-step-redact']}};
  fs.writeFileSync(path.join(dir, 'settings-ceiling.js'), `module.exports = {readCeiling: () => (${JSON.stringify(ceiling)})};\n`);
  require('../lib/ceiling').resetForTests();
  const w = await npmWorld(release());
  try {
    const before = recordOf(s.home);
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.notStrictEqual(await upgrade({}, io, w.fromNpm), 0);
    assert.match(io.err, /the pack "other" is not allowed on this machine/);
    assert.deepStrictEqual(recordOf(s.home).packs, before.packs, 'nothing moved');
  } finally {
    require('../lib/ceiling').resetForTests();
    await w.close();
    s.done();
  }
});


// the Reviewer's high on L4, 4: a pack the record has withdrawn that the
// release lists again is served again: the preview says so, its modules are
// what it adds, and its credentials are asked for, though nothing else of
// the home is served
test('L4: a withdrawn pack listed again: "served again" before the question; installed as a pack, its credentials asked', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  require('./install-helpers').installedHome(s.home, ['ci-failure-triage'], {runtime: {'@countinghouse/ch-local': '0.1.0'}});
  require('./store-helpers').editHome(s.home, (r) => r, {release: {packs: {}}});
  assert.ok(recordOf(s.home).withdrawn.length > 0);
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await asInstalled(w.pinsDoc.pins, () => upgrade({}, io, w.fromNpm), w.installed), 0, io.err);
    assert.match(io.out, /it adds:\n  ci-failure-triage is served again: its modules start after the upgrade\n/);
    assert.deepStrictEqual(recordOf(s.home).withdrawn, []);
    assert.ok(io.err.split('\n').includes(`ch-access-github needs a credential: in your own terminal run \`node "${require('fs').realpathSync.native(require('path').join(s.home, 'bin', 'ch-local.js'))}" credentials add ch-access-github\``), io.err);
  } finally {
    await w.close();
    s.done();
  }
});

// the Reviewer's high on #101, round 2: install acts only on the record the
// upgrade judged; a home changed during the question or the fetch refuses,
// and nothing is written
const changedDuring = async (s, w, {when, change}) => {
  const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
  if (when === 'question') {
    const ask = io.ask;
    io.ask = async (q) => { change(); return ask(q); };
  } else {
    const write = io.stdout.write.bind(io.stdout);
    io.stdout.write = (x) => { if (/^fetching \d+ package/.test(String(x))) change(); return write(x); };
  }
  const code = await asInstalled(w.pinsDoc.pins, () => upgrade({}, io, w.fromNpm), w.installed);
  return {code, io};
};
test('L4: a home changed while the upgrade was prepared refuses: a pack added during the question, one removed or a rollback during the fetch', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  require('./install-helpers').installedHome(s.home, ['ci-failure-triage', 'other'], {runtime: {'@countinghouse/ch-local': '0.1.0'}});
  const file = path.join(s.home, 'modules.json');
  const both = fs.readFileSync(file, 'utf8');
  require('./store-helpers').editHome(s.home, (r) => { delete r.packs.other; return r; });
  const one = fs.readFileSync(file, 'utf8');
  const w = await npmWorld(release());
  try {
    const cases = [
      ['a pack added during the question', one, 'question', () => fs.writeFileSync(file, both)],
      ['a pack removed during the fetch', both, 'fetch', () => fs.writeFileSync(file, one)],
      // (a rollback: the same packs, another version)
      ['a rollback during the fetch', one, 'fetch', () => {
        const r = JSON.parse(one);
        r.packs['ci-failure-triage'].modules['@countinghouse/ch-step-redact'] = '0.0.9';
        r.modules['@countinghouse/ch-step-redact'].version = '0.0.9';
        fs.writeFileSync(file, JSON.stringify(r));
      }]
    ];
    for (const [what, start, when, change] of cases) {
      fs.writeFileSync(file, start);
      let changed = null;
      const {code, io} = await changedDuring(s, w, {when, change: () => { change(); changed = fs.readFileSync(file, 'utf8'); }});
      assert.strictEqual(code, 1, `${what}: ${io.err}`);
      assert.match(io.err, /this home changed while the upgrade was prepared; run it again; nothing was installed/, what);
      // the record is the changed one, untouched: no pack it lacks is written back
      assert.strictEqual(fs.readFileSync(file, 'utf8'), changed, `${what}: nothing written`);
    }
  } finally {
    await w.close();
    s.done();
  }
});

// the medium on #101 round 2, 3: a pack the record holds as live that
// neither the running release nor the new one lists is withdrawn by this
// upgrade (its modules go into the record's withdrawn list), so it is said
test('releaseSelection: start\'s running rule; withdrawn is every pack the record has not withdrawn that the release does not list', () => {
  const {releaseSelection} = require('../lib/packs');
  const rec = {packs: {a: {modules: {m: '1.0.0'}}, x: {modules: {n: '1.0.0'}}, w: {modules: {k: '1.0.0'}}}, modules: {m: {version: '1.0.0'}, n: {version: '1.0.0'}, k: {version: '1.0.0'}}, withdrawn: ['k']};
  const running = {packs: {a: {modules: ['m']}, w: {modules: ['k']}}};
  // the new release lists a and w (w served again), not x
  assert.deepStrictEqual(releaseSelection(rec, {packs: {a: {modules: ['m']}, w: {modules: ['k']}}}, running), {withdrawn: ['x'], served: ['a', 'w'], target: {pack: 'a'}});
  // it lists only w: a is withdrawn, w is the target
  assert.deepStrictEqual(releaseSelection(rec, {packs: {w: {modules: ['k']}}}, running), {withdrawn: ['a', 'x'], served: ['w'], target: {pack: 'w'}});
  // none: the runtime only
  assert.deepStrictEqual(releaseSelection(rec, {packs: {}}, running).target, {runtimeOnly: true});
});

// A-own-skill's easy upgrades (the reviewer's approval, 11-20): `upgrade
// --check` is upgrade's own find and lines up to its question, then the
// install line for the user's own terminal; nothing asked or installed, no
// terminal needed, nothing in history; its result in upgrade-available.json
const availableOf = (home) => JSON.parse(fs.readFileSync(path.join(home, 'upgrade-available.json'), 'utf8'));
test('upgrade --check: what upgrade shows, then the install line for the user\'s own terminal; nothing asked, installed or recorded, no terminal needed; its result written', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release());
  try {
    // (no terminal: fakeIo is not interactive)
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, fetch: realFetch});
    const before = fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8');
    assert.strictEqual(await upgrade({check: true}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /ch-local 0\.1\.0 -> 0\.2\.0, its provenance checked/);
    // (a 0.x minor, held back from --yes: a terminal; a patch names --yes, below)
    assert.match(io.out, new RegExp(`To install it, run in your own terminal: \`${cmd(s.home, 'upgrade')}\`\\n$`));
    assert.deepStrictEqual(io.asked, []);
    assert.deepStrictEqual(io.execs, []);
    assert.strictEqual(fs.readFileSync(path.join(s.home, 'modules.json'), 'utf8'), before, 'nothing installed');
    assert.deepStrictEqual(historyOf(s.home).filter((e) => e.kind === 'upgrade'), [], 'nothing recorded');
    const a = availableOf(s.home);
    assert.match(a.checkedAt, /^\d{4}-\d\d-\d\dT/);
    assert.deepStrictEqual({...a, checkedAt: null}, {v: 1, checkedAt: null, installed: '0.1.0', available: '0.2.0', major: false, breaking: true, plugin: null});
    assert.ok(!fs.existsSync(path.join(s.home, 'upgrade-check.json')), 'never the automatic upgrade\'s stamp');
  } finally {
    await w.close();
    s.done();
  }
});

test('upgrade --check: up to date, said and written as none available; a check that can\'t be made leaves no result standing, exit 1', async () => {
  const s = setup({'@countinghouse/ch-local': '0.2.0'});
  const w = await npmWorld(release());
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, fetch: realFetch});
    assert.strictEqual(await upgrade({check: true}, io, w.fromNpm), 0, io.err);
    assert.match(io.out, /everything is up to date/);
    assert.strictEqual(availableOf(s.home).available, null);
  } finally {
    await w.close();
  }
  // (a release whose provenance fails, over the home now at 0.1.0)
  const rec = recordOf(s.home);
  rec.runtime.versions['@countinghouse/ch-local'] = '0.1.0';
  require('./store-helpers').writeHome(s.home, {'ci-failure-triage': {'@countinghouse/ch-pack-ci-failure-triage': '0.1.0'}}, {runtime: rec.runtime.versions});
  const bad = await npmWorld(release(), {lie: '@countinghouse/ch-local'});
  try {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, fetch: realFetch});
    assert.strictEqual(await upgrade({check: true}, io, bad.fromNpm), 1);
    assert.match(io.err, /PROVENANCE_IDENTITY/);
    assert.ok(!fs.existsSync(path.join(s.home, 'upgrade-available.json')), 'no earlier answer left standing (the medium on the easy upgrades, 3)');
    assert.deepStrictEqual(historyOf(s.home).filter((e) => e.kind === 'upgrade'), [], 'nothing recorded by a check');
  } finally {
    await bad.close();
    s.done();
  }
});

// the plugin step: Claude Code's own steps, said whenever the release's
// plugin version differs from the installed release's (this ch-local's own
// manifest here: the test home has no installed app); never when the same
test('the plugin step: said when the release\'s plugin version moved (check and install), not when it is the same', async () => {
  const own = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'clients', 'claude-code', '.claude-plugin', 'plugin.json'), 'utf8')).version;
  const STEP = /If you use the ch-packs plugin in Claude Code, it (moves|moved) with this release \(([\d.]+) -> ([\d.]+)\): (after the upgrade, )?run `claude plugin marketplace update ch-packs`, then `claude plugin update ch-packs@ch-packs`, then restart Claude Code\./;
  // (newer only: an older one in the release is never a "move": the medium, 5)
  for (const [plugin, said] of [['9.9.9', true], [own, false], ['0.0.1', false]]) {
    const s = setup({'@countinghouse/ch-local': '0.1.0'});
    const w = await npmWorld(release(), {plugin});
    try {
      const check = fakeIo({env: {COUNTINGHOUSE_HOME: s.home}, fetch: realFetch});
      assert.strictEqual(await upgrade({check: true}, check, w.fromNpm), 0, check.err);
      const m = STEP.exec(check.out);
      assert.strictEqual(m != null, said, `${plugin}: ${check.out}`);
      if (said) assert.deepStrictEqual([m[1], m[2], m[3], m[4]], ['moves', own, '9.9.9', 'after the upgrade, ']);
      assert.deepStrictEqual(availableOf(s.home).plugin, {installed: own, latest: plugin});
      // (the install writes the new release's manifest into the home's app,
      // as a real one does: the step compares with the one before it)
      const exec = npm();
      // (npm runs in the app's staging directory, which then becomes the app:
      // the manifest goes where npm ran)
      let wrote = false;
      const manifestAfterInstall = async (cmd, args, opts = {}) => {
        const r = await exec(cmd, args, opts);
        if (opts.cwd != null && fs.existsSync(path.join(opts.cwd, 'node_modules', '@countinghouse', 'ch-local'))) {
          const dir = path.join(opts.cwd, 'node_modules', '@countinghouse', 'ch-local', 'clients', 'claude-code', '.claude-plugin');
          fs.mkdirSync(dir, {recursive: true});
          fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({name: 'ch-packs', version: plugin}));
          wrote = true;
        }
        return r;
      };
      const yes = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: manifestAfterInstall, fetch: realFetch});
      assert.strictEqual(await upgrade({}, yes, w.fromNpm), 0, yes.err);
      assert.ok(wrote, 'premise: the install\'s npm wrote the new manifest');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.home, 'app', 'node_modules', '@countinghouse', 'ch-local', 'clients', 'claude-code', '.claude-plugin', 'plugin.json'), 'utf8')).version, plugin, 'premise: the home\'s app holds it now');
      const n = STEP.exec(yes.out);
      assert.strictEqual(n != null, said, `${plugin} installed: ${yes.out}`);
      if (said) assert.strictEqual(n[1], 'moved');
      // (an install leaves no check result for the release before it: the
      // medium on the easy upgrades, 3)
      assert.ok(!fs.existsSync(path.join(s.home, 'upgrade-available.json')), 'forgotten by the install');
    } finally {
      await w.close();
      s.done();
    }
  }
});

// the medium on the easy upgrades, 1: --check is never taken with another
// mode (--apply-auto would install)
test('upgrade --check with --apply-auto or --auto: refused as usage, nothing run', async () => {
  const {main} = require('../bin/ch-local');
  for (const argv of [['upgrade', '--check', '--apply-auto'], ['upgrade', '--apply-auto', '--check'], ['upgrade', '--check', '--auto', 'on']]) {
    const io = fakeIo({env: {COUNTINGHOUSE_HOME: tmp('ch-home-')}});
    assert.strictEqual(await main(argv, io), 2, JSON.stringify(argv));
    assert.match(io.err, /usage: ch-local/);
    assert.deepStrictEqual([io.fetches, io.execs], [[], []]);
  }
});

// the medium on B-shim-allow, 6: the allow an upgrade installs with carries
// the release's shim (releaseAllow), never one a test made by hand
test('an upgrade installs with an allow that carries the release\'s shim', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release());
  const inst = require('../lib/install');
  const real = inst.install;
  let seen = null;
  inst.install = async (opts, io, allow, fromNpm) => { seen = allow; return real(opts, io, allow, fromNpm); };
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
    const shipped = require('../lib/release-pins').parseReleasePins(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'), 'utf8'))).pins;
    assert.ok(seen != null && seen.shim != null, 'install was given the shim');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(seen.shim)), JSON.parse(JSON.stringify(shipped.shim)));
  } finally {
    inst.install = real;
    await w.close();
    s.done();
  }
});

// an upgrade that changes the shared runtime's shim: the client sessions open now keep the shim they started with until
// they restart, so the closing line says so (business's words, 11-30); one that leaves the shim as it was says nothing
test('an upgrade that changes the shim closes with the open sessions\' line; one that keeps it does not', async () => {
  const OPEN = 'client sessions already open may not be able to use countinghouse until they restart: restart them, or reconnect countinghouse in each (in Claude Code, /mcp)';
  const {editHome} = require('./store-helpers');
  const inst = require('../lib/install');
  const real = inst.install;
  for (const [after, said] of [['0.6.0', true], ['0.5.0', false], [null, true]]) {
    const s = setup({'@countinghouse/ch-local': '0.1.0'});
    editHome(s.home, (r) => ({...r, shim: {package: '@countinghouse/ch-shim-test', version: '0.5.0'}}));
    const w = await npmWorld(release());
    // (the shim as the install left it: placed at a new version, the same one, or set aside)
    inst.install = async (...args) => {
      const code = await real(...args);
      editHome(s.home, (r) => { const {shim, ...rest} = r; return after == null ? rest : {...rest, shim: {package: '@countinghouse/ch-shim-test', version: after}}; });
      return code;
    };
    try {
      const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
      assert.strictEqual(await upgrade({}, io, w.fromNpm), 0, io.err);
      assert.strictEqual(io.out.includes(`\n${OPEN}\n`), said, `${after}: ${io.out}`);
    } finally {
      inst.install = real;
      await w.close();
      s.done();
    }
  }
});

// the medium on the upgrade fix (A1): a release whose pins are in a later
// format this ch-local can't read names the way out, a fresh install by npx
// of the latest, on THIS home (COUNTINGHOUSE_HOME named when it is not the
// default); a broken pins file is refused plainly
test('upgrade against a release in a later pins format names the npx install of the latest, on this home', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release(), {edit: (d) => { d.v = 3; }});
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: [], fetch: realFetch});
    assert.notStrictEqual(await upgrade({check: true}, io, w.fromNpm), 0);
    const want = process.platform === 'win32'
      ? `\`npx @countinghouse/ch-local@latest install --pack ci-failure-triage\` (with COUNTINGHOUSE_HOME set to "${s.home}")`
      : `\`COUNTINGHOUSE_HOME="${s.home}" npx @countinghouse/ch-local@latest install --pack ci-failure-triage\``;
    assert.ok(io.err.includes(`this ch-local can't read that release's pins; to move to it, install it afresh: ${want} (a fresh install: it shows what it installs and asks you again, rather than comparing with what you have)`), io.err);
    assert.doesNotMatch(io.err, /@countinghouse\/ch-local@0\.2\.0: @countinghouse\/ch-local@0\.2\.0/, 'its name once');
  } finally {
    await w.close();
    s.done();
  }
});

// K3 (the feature audit): upgrade and upgrade --check say a release's
// security marking and its own change notes before anything is asked,
// cleaned as any text ch-local did not write (a note holding a hidden
// character is refused with the release: the next test).
test('upgrade and upgrade --check show the release\'s security marking and its change notes, cleaned, before the question', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  const w = await npmWorld(release(), {edit: (doc) => {
    doc.release.security = {fixes: 'a credential no longer reaches a module it was not added for'};
    doc.release.notes = ['the triage tool says which test failed', 'owner hints name later commits too'];
  }});
  try {
    for (const check of [false, true]) {
      const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['no'], fetch: realFetch});
      assert.strictEqual(await upgrade(check ? {check: true} : {}, io, w.fromNpm), 0, io.err);
      assert.match(io.out, /ch-local 0\.2\.0 is a security fix: a credential no longer reaches a module it was not added for\n/);
      assert.match(io.out, /changes in 0\.2\.0:\n  - the triage tool says which test failed\n  - owner hints name later commits too\n/);
      if (!check) assert.ok(io.out.indexOf('changes in 0.2.0') < io.out.indexOf('nothing changed'));
    }
  } finally {
    await w.close();
    s.done();
  }
});

test('a release\'s notes: null, or 1 to 8 plain strings of at most 200 characters; release is {security} or {security, notes}', () => {
  const {parseReleasePins} = require('../lib/release-pins');
  // (the release base: notes not set, so "may be omitted" tests omission on main and in a release commit alike)
  const base = require('./release-base').releaseBase();
  const withNotes = (notes) => ({...base, release: {...base.release, notes}});
  for (const ok of [null, ['one'], Array.from({length: 8}, (_, i) => `note ${i}`), ['x'.repeat(200)]]) {
    assert.strictEqual(parseReleasePins(withNotes(ok)).problem, undefined, JSON.stringify(ok));
  }
  assert.strictEqual(parseReleasePins(base).problem, undefined, 'notes may be omitted');
  for (const bad of [[], Array.from({length: 9}, () => 'n'), ['x'.repeat(201)], [''], [3], 'one', [`a${String.fromCharCode(7)}b`]]) {
    const r = parseReleasePins(withNotes(bad));
    assert.match(String(r.problem), /release\.notes/, JSON.stringify(bad));
    assert.strictEqual(r.later, false, 'a known key: not a later format');
  }
});

// F9 (the feature audit): own modules survive an upgrade -- known, never an
// unknown that holds it back, their record and copies byte for byte, and
// still loaded after it (availability over the upgraded home).
const ownTree = require('../lib/own-tree');
const {writeOwnRecord} = require('../lib/own-record');
function placeOwn(home, name) {
  const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
  const src = path.join(fs.realpathSync.native(tmp('ch-ownsrc-')), name);
  fs.mkdirSync(path.join(src, 'handlers', 'toolService'), {recursive: true});
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({name, version: '1.0.0', countinghouse: {role: 'scenario', calls: []}}));
  fs.writeFileSync(path.join(src, 'api.json'), JSON.stringify({device: {friendlyName: name, serviceList: {'urn:countinghouse-test:serviceID:toolService': {actionList: [{name: 'run'}]}}}}));
  fs.writeFileSync(path.join(src, 'handlers', 'toolService', 'run.js'), 'module.exports = async () => ({output: {}});\n');
  const c = ownTree.checkFolder(src, home);
  assert.strictEqual(c.problems, undefined, JSON.stringify(c.problems));
  const tree = ownTree.treeHash(c.real, c.entries);
  ownTree.placeCopy(where, name, c.real, c.entries, tree);
  writeOwnRecord(where, {v: 1, modules: {[name]: {tree, version: '1.0.0', friendlyName: name, addedAt: new Date(0).toISOString(), from: c.real, calls: []}}});
  return {where, tree};
}
const snapshot = (dir) => {
  const out = {};
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const r = path.join(rel, e.name); if (e.isDirectory()) walk(path.join(d, e.name), r); else out[r] = fs.readFileSync(path.join(d, e.name), 'utf8'); } };
  walk(dir, '');
  return out;
};
test('an upgrade with an own module: installed, not held back; own.json and its copy byte for byte; it still loads after', async () => {
  const s = setup({'@countinghouse/ch-local': '0.1.0'});
  require('./install-helpers').installedHome(s.home, ['ci-failure-triage'], {runtime: {'@countinghouse/ch-local': '0.1.0'}});
  const o = placeOwn(s.home, 'my-tool');
  const ownBefore = fs.readFileSync(o.where.ownRecord, 'utf8');
  const copyBefore = snapshot(path.join(s.home, 'own'));
  const w = await npmWorld(release());
  try {
    const io = tty({env: {COUNTINGHOUSE_HOME: s.home}, answers: ['yes'], exec: npm(), fetch: realFetch});
    assert.strictEqual(await asInstalled(w.pinsDoc.pins, () => upgrade({}, io, w.fromNpm), w.installed), 0, io.err);
    assert.match(io.out, /upgraded ch-local 0\.1\.0 -> 0\.2\.0/);
    assert.doesNotMatch(io.out + io.err, /my-tool/, 'an own module is nothing an upgrade asks or says');
    assert.strictEqual(fs.readFileSync(o.where.ownRecord, 'utf8'), ownBefore);
    assert.deepStrictEqual(snapshot(path.join(s.home, 'own')), copyBefore);
    const {availability} = require('../lib/availability');
    const seams = {ceiling: () => null, off: () => null, credential: () => null};
    const av = availability(o.where, recordOf(s.home), {release: w.pinsDoc.pins, seams, own: {record: require('../lib/own-record').readOwnRecord(o.where), sandboxOk: true}});
    assert.ok(av.units.some((u) => u.name === 'my-tool' && u.own === true), JSON.stringify([...av.unavailable]));
  } finally {
    await w.close();
    // (an own copy is read-only: made writable to be removed)
    const open = (d) => { fs.chmodSync(d, 0o700); for (const e of fs.readdirSync(d, {withFileTypes: true})) { const f = path.join(d, e.name); if (e.isDirectory()) open(f); else fs.chmodSync(f, 0o600); } };
    try { open(path.join(s.home, 'own')); } catch (e) { /* none */ }
    s.done();
  }
});
