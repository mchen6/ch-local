'use strict';
require('./tmp-dirs');
const {unhomed} = require('./unhomed');

// lib/auto-apply.js, `npx @countinghouse\/ch-local upgrade --apply-auto` (docs/development/
// auto-upgrade.md, "The child that applies it", "The 72-hour wait",
// "Announcements"): it re-checks everything itself, then installs a newer
// release only 72 h after the later of its publish attestation's log time
// and when this install first saw it. A fake registry and the test root, as
// its test-only argument. The installed release is this ch-local's own
// (package.json: the running release verifies the home) and the new one a
// patch above it; a breaking step is the next major, or a 0.x's next minor
// (the review of #48).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {autoApply, rootExpired} = require('../lib/auto-apply');
const {npmWorld, asInstalled} = require('./npm-world');
const {release, npm} = require('./install-helpers');
const {fakeIo, tmp} = require('./fake-io');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');
// a command as the home names it once an install wrote its launcher
// (lib/command-line.js), as a regular expression's source
const cmd = (h, args) => chLocal(layout({COUNTINGHOUSE_HOME: h}), args).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const H = 3600e3;
const SELF = require('../package.json').version;
const [MAJ, MIN, PAT] = SELF.split('.').map(Number);
const TO = `${MAJ}.${MIN}.${PAT + 1}`;
const MAJOR = `${MAJ + 1}.0.0`;
const dots = (v) => v.replace(/\./g, '\\.');
function home({autoUpgrade = true, installed = SELF, packs = ['ci-failure-triage']} = {}) {
  const h = tmp('ch-auto-');
  // (as an install of the release leaves it: the baseline additions are
  // judged against is the home's own modules, from the store: L4)
  require('./install-helpers').installedHome(h, packs, {runtime: {'@countinghouse/ch-local': installed, countinghouse: '8.0.0'}});
  fs.writeFileSync(path.join(h, 'settings.json'), JSON.stringify({version: 1, values: {autoUpgrade}}));
  return h;
}
const world = (opts = {}) => npmWorld(release(), Object.assign({version: TO}, opts));
const writeStampFile = (h, doc, mode = 0o600) => { const f = path.join(h, 'upgrade-check.json'); fs.writeFileSync(f, JSON.stringify(doc), {mode}); fs.chmodSync(f, mode); };
const stamp = (h) => { try { return JSON.parse(fs.readFileSync(path.join(h, 'upgrade-check.json'), 'utf8')); } catch (e) { return {}; } };
const historyOf = (h) => { try { return fs.readFileSync(path.join(h, 'history.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { return []; } };
// pins: the running release's, when a test's differ from the world's
// onFetch: called before each registry request (a home changed meanwhile)
const run = (h, w, {now = Date.now(), env = {}, exec = npm(TO), pins = null, onFetch = null} = {}) => {
  const io = fakeIo({env: Object.assign({COUNTINGHOUSE_HOME: h}, env), exec, fetch: (u, o) => { if (onFetch != null) onFetch(u); return globalThis.fetch(u, o); }});
  const go = () => autoApply({io, now, fromNpm: w != null ? w.fromNpm : {}}).then((r) => Object.assign(r, {io}));
  return w != null && w.pinsDoc != null ? asInstalled(pins || w.pinsDoc.pins, go, w.installed) : go();
};

test('off, or a development override: nothing fetched, the override named', async() => {
  const w = await world();
  try {
    const off = await run(home({autoUpgrade: false}), w);
    assert.strictEqual(off.outcome, 'off');
    for (const env of [{CH_LOCAL_DEV: '1'}, {CH_LOCAL_REMOTE_MAP: 'x=y'}]) {
      const r = await run(home(), w, {env});
      assert.strictEqual(r.outcome, 'override');
      assert.match(r.line, new RegExp(`automatic upgrades are off while a development override is set \\(${Object.keys(env)[0]}\\)`));
    }
    assert.deepStrictEqual(w.reg.requests, []);
  } finally {
    await w.close();
  }
});

test('the wait: from the later of the publish log time and first seen; 71 h is too soon, 73 h installs, saying only its line', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  try {
    const h = home();
    // first seen now, though signed 100 h ago: waits from now
    const first = await run(h, w, {now});
    assert.strictEqual(first.outcome, 'waiting');
    assert.match(first.line, new RegExp(`ch-local ${dots(TO)} is available; it installs automatically after `));
    assert.strictEqual(stamp(h).firstSeen[TO], now);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(h, 'upgrade-check.json')).mode & 0o777, 0o600, 'written private');
    assert.strictEqual((await run(h, w, {now: now + 71 * H})).outcome, 'waiting');
    const done = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(done.outcome, 'installed', done.line);
    assert.match(done.line, new RegExp(`upgraded ch-local ${dots(SELF)} -> ${dots(TO)}; ${cmd(h, 'rollback')} undoes it`));
    // the install's own lines (paths, credentials) stay out of what the child prints
    assert.strictEqual(done.io.out, '');
    assert.strictEqual(done.io.err, '');
  } finally {
    await w.close();
  }
});

// start's check and the child it runs, in turn, as they run on a home: the child starts after its parent, takes time, and the
// parent writes last (lib/auto-upgrade.js). `clock` goes on by itself and can be put forward, so no two of their times are
// the same. The child is autoApply itself, in this process (its registry reaches it here only).
const PAUSE = 25;
const checks = (h, w) => {
  let ahead = 0;
  const clock = () => Date.now() + ahead;
  const pause = () => new Promise((r) => setTimeout(r, PAUSE));
  const check = async ({fail = false, registry = w} = {}) => {
    const outcomes = [];
    const exec = async () => {
      await pause();
      const r = await run(h, registry.world, Object.assign({now: clock()}, registry.down === true ? {onFetch: () => { throw Object.assign(new TypeError('fetch failed'), {code: 'ECONNREFUSED'}); }} : {}));
      outcomes.push(r.outcome);
      await pause();
      return fail ? {status: 1, stdout: '', stderr: 'stopped'} : {status: 0, stdout: r.line != null ? `${r.line}\n` : '', stderr: ''};
    };
    const said = [];
    const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: h}, exec}), {pid: 1});
    const r = await require('../lib/auto-upgrade').autoCheck({where: layout({COUNTINGHOUSE_HOME: h}), io, say: (x) => said.push(x), host: 'box', now: clock()});
    return {r, said, outcome: outcomes[0]};
  };
  return {clock, check, later: (ms) => { ahead += ms; }};
};

test('the whole wait, a check a day, each child later than its parent: the same date every day, and the install at the first check after 72 hours', async () => {
  const w = await world({at: new Date(Date.now() - 100 * H)});
  try {
    const h = home();
    const {clock, check, later} = checks(h, {world: w});
    const from = clock();
    // (the version seen before, with its date: a newer one found after that takes nothing from it)
    const before = from - 100 * H;
    writeStampFile(h, {firstSeen: {[SELF]: before}});
    const first = await check();
    assert.strictEqual(first.outcome, 'waiting');
    const seen = stamp(h).firstSeen[TO];
    assert.ok(seen >= from + PAUSE - 5 && seen <= clock(), `first seen by the child, kept by its parent: ${seen}`);
    for (const day of [2, 3]) {
      later(24 * H);
      const next = await check();
      assert.strictEqual(next.outcome, 'waiting', `day ${day}`);
      assert.deepStrictEqual(next.said, first.said, `day ${day}: the same date`);
      assert.strictEqual(stamp(h).firstSeen[TO], seen, `day ${day}`);
    }
    later(24 * H + 1000);
    assert.deepStrictEqual(stamp(h).firstSeen, {[SELF]: before, [TO]: seen});
    const done = await check();
    assert.strictEqual(done.outcome, 'installed', done.said.join('\n'));
    assert.match(done.said[0], new RegExp(`^upgraded ch-local ${dots(SELF)} -> ${dots(TO)}; `));
  } finally {
    await w.close();
  }
});

test('a check that fails after its child saved: when the version was first seen stands, and the wait goes on from there', async () => {
  const w = await world({at: new Date(Date.now() - 100 * H)});
  try {
    const h = home();
    const {check, later} = checks(h, {world: w});
    const failed = await check({fail: true});
    assert.strictEqual(failed.r.failed, 'exit 1: stopped');
    const {firstSeen, lastSuccess} = stamp(h);
    assert.ok(Number.isFinite(firstSeen[TO]) && Number.isFinite(lastSuccess), JSON.stringify(stamp(h)));
    later(73 * H);
    assert.strictEqual((await check()).outcome, 'installed');
  } finally {
    await w.close();
  }
});

test('seven days without the registry, a check a day: the last check that reached it is kept, so the eighth day says it', async () => {
  const w = await world({version: SELF});
  try {
    const h = home();
    const {check, later} = checks(h, {world: w});
    assert.strictEqual((await check()).outcome, 'none');
    const {lastSuccess} = stamp(h);
    assert.ok(Number.isFinite(lastSuccess), JSON.stringify(stamp(h)));
    for (let day = 1; day <= 8; day++) {
      later(24 * H);
      const {outcome, said} = await check({registry: {world: w, down: true}});
      assert.strictEqual(outcome, 'unreachable', `day ${day}`);
      assert.strictEqual(/no upgrade check has succeeded for 7 days/.test(said[0]), day >= 7, `day ${day}: ${said[0]}`);
      assert.strictEqual(stamp(h).lastSuccess, lastSuccess, `day ${day}`);
    }
  } finally {
    await w.close();
  }
});

test('a rollback while a check waits for the registry: the version it left stays declined, in this check and the next ones', async () => {
  const w = await world({at: new Date(Date.now() - 200 * H)});
  try {
    const {updateStamp} = require('../lib/upgrade-stamp');
    const now = Date.now();
    // (what lib/rollback.js saves at its end; the version's wait was over long ago)
    const rollBack = (h) => updateStamp(h, (s) => { if (!s.declined.includes(TO)) s.declined.push(TO); });
    const h = home();
    writeStampFile(h, {firstSeen: {[TO]: now - 100 * H}, lastCheck: now - 25 * H});
    const during = await run(h, w, {now, onFetch: () => rollBack(h)});
    assert.strictEqual(during.outcome, 'declined', during.line);
    assert.deepStrictEqual([stamp(h).declined, stamp(h).lastCheck], [[TO], now - 25 * H]);
    assert.strictEqual((await run(h, w, {now: now + 24 * H})).outcome, 'declined');
    // (the registry down meanwhile: the record is saved on that path too)
    const down = home();
    writeStampFile(down, {firstSeen: {[TO]: now - 100 * H}});
    const unreachable = await run(down, w, {now, onFetch: () => { rollBack(down); throw Object.assign(new TypeError('fetch failed'), {code: 'ECONNREFUSED'}); }});
    assert.strictEqual(unreachable.outcome, 'unreachable');
    assert.deepStrictEqual(stamp(down).declined, [TO]);
  } finally {
    await w.close();
  }
});

test('a record that can\'t be read when a check saves: what the check read before stands, and a declined version is not installed', async () => {
  const w = await world({at: new Date(Date.now() - 200 * H)});
  try {
    const h = home();
    const now = Date.now();
    const before = {firstSeen: {[TO]: now - 100 * H}, refused: [], declined: [TO], announced: [], lastCheck: now - 25 * H, defaultOnTold: now - 200 * H};
    writeStampFile(h, before);
    const r = await run(h, w, {now, onFetch: () => fs.writeFileSync(path.join(h, 'upgrade-check.json'), '{"firstSeen":')});
    assert.strictEqual(r.outcome, 'declined', r.line);
    assert.deepStrictEqual(stamp(h), {...before, lastSuccess: now});
    // (and one gone meanwhile)
    writeStampFile(h, before);
    const gone = await run(h, w, {now, onFetch: () => fs.rmSync(path.join(h, 'upgrade-check.json'), {force: true})});
    assert.strictEqual(gone.outcome, 'declined', gone.line);
    assert.deepStrictEqual(stamp(h).declined, [TO]);
  } finally {
    await w.close();
  }
});

test('a version published 1 h ago waits 72 h from its publish time even if seen long before', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 1 * H)});
  try {
    const h = home();
    writeStampFile(h, {firstSeen: {[TO]: now - 500 * H}});
    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
  } finally {
    await w.close();
  }
});

test('the review of #48: a malformed or future first-seen, or a stamp that is not private, waits; it never installs', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 1 * H)});
  try {
    for (const bad of ['x', {}, [1, 2], null, true, now + 1000 * H, -5, 1e400]) {
      const h = home();
      writeStampFile(h, {firstSeen: {[TO]: bad}});
      const r = await run(h, w, {now});
      assert.strictEqual(r.outcome, 'waiting', JSON.stringify(bad));
      assert.strictEqual(stamp(h).firstSeen[TO], now, `reset to now: ${JSON.stringify(bad)}`);
    }
    // POSIX: a stamp group or others could write, or a link: not read, so the wait starts again
    if (process.platform === 'win32') return;
    const h = home();
    writeStampFile(h, {firstSeen: {[TO]: now - 500 * H}}, 0o666);
    const r = await run(h, w, {now});
    assert.strictEqual(r.outcome, 'waiting');
    assert.ok(historyOf(h).some((e) => e.outcome === 'stamp-reset' && /group or others/.test(e.reason)));
    assert.strictEqual(fs.statSync(path.join(h, 'upgrade-check.json')).mode & 0o777, 0o600, 'written back private');
    // a link in its place: not followed
    const h2 = home();
    const elsewhere = path.join(tmp('ch-elsewhere-'), 'stamp.json');
    fs.writeFileSync(elsewhere, JSON.stringify({firstSeen: {[TO]: now - 500 * H}}), {mode: 0o600});
    fs.symlinkSync(elsewhere, path.join(h2, 'upgrade-check.json'));
    assert.strictEqual((await run(h2, w, {now})).outcome, 'waiting');
    assert.strictEqual(JSON.parse(fs.readFileSync(elsewhere, 'utf8')).firstSeen[TO], now - 500 * H, 'the link\'s target untouched');
  } finally {
    await w.close();
  }
});

test('identity changes, a first pin, or additions block: announced, never installed', async() => {
  const now = Date.now();
  const installed = require('../lib/allowlist').ALLOWLIST.self;
  for (const [edit, why, installedPins] of [
    [(d) => { d.self.ownerId += 1; }, /identity changes/, null],
    // (version 2: a module's credential sent somewhere new)
    [(d) => { d.modules['@countinghouse/ch-access-github'].credentials = [{variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.example.invalid'}]; }, /adds/, null],
    // the installed release pinned nothing of the runtime: a first pin blocks
    [null, /countinghouse: pinned for the first time/, {}]]) {
    const w = await world({at: new Date(now - 200 * H), edit, signedAs: installed});
    try {
      const h = home();
      writeStampFile(h, {firstSeen: {[TO]: now - 200 * H}});
      const io = fakeIo({env: {COUNTINGHOUSE_HOME: h}, exec: npm(TO), fetch: (u, o) => globalThis.fetch(u, o)});
      const r = await asInstalled(installedPins || w.pinsDoc.pins, () => autoApply({io, now, fromNpm: w.fromNpm}), w.installed);
      assert.strictEqual(r.outcome, 'needs-upgrade');
      assert.match(r.line, why);
      assert.match(r.line, /run (?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local upgrade/);
      assert.deepStrictEqual(io.execs, []);
    } finally {
      await w.close();
    }
  }
});

// L4: a held release is announced once per version (upgrade-check.json's
// announced), then said no more at each check until a newer one
test('L4: a release held back for what it adds is announced once: the next check says nothing and installs nothing', async() => {
  const now = Date.now();
  const installed = require('../lib/allowlist').ALLOWLIST.self;
  const w = await world({at: new Date(now - 200 * H), signedAs: installed,
    edit: (d) => { d.modules['@countinghouse/ch-access-github'].credentials = [{variable: 'GITHUB_TOKEN', origin: 'https://api.example.invalid'}]; }});
  try {
    const h = home();
    // (an announcement of a version no longer newer is dropped: the medium on L4, 7)
    writeStampFile(h, {firstSeen: {[TO]: now - 200 * H}, announced: [{version: '0.0.1', key: '0123456789abcdef'}]});
    const check = () => {
      const io = fakeIo({env: {COUNTINGHOUSE_HOME: h}, exec: npm(TO), fetch: (u, o) => globalThis.fetch(u, o)});
      return asInstalled(w.pinsDoc.pins, () => autoApply({io, now, fromNpm: w.fromNpm}), w.installed).then((r) => Object.assign(r, {io}));
    };
    const first = await check();
    assert.strictEqual(first.outcome, 'needs-upgrade');
    assert.match(first.line, /run (?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local upgrade/);
    assert.deepStrictEqual(stamp(h).announced.map((e) => e.version), [TO]);
    const again = await check();
    assert.deepStrictEqual([again.outcome, again.line], ['announced', undefined], 'said once');
    assert.deepStrictEqual(again.io.execs, [], 'nothing installed');
    assert.strictEqual(historyOf(h).filter((e) => e.outcome === 'needs-upgrade').length, 1, 'recorded once');
  } finally {
    await w.close();
  }
});

// L4 (#413 rev 3 section 9.6): a home with more than one pack upgrades
// automatically, the release's set installed as one
test('L4: a home with two packs upgrades automatically after the wait: both packs at the release\'s pins', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  try {
    const h = home({packs: ['ci-failure-triage', 'other']});
    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
    const r = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(r.outcome, 'installed', r.line);
    const after = JSON.parse(fs.readFileSync(path.join(h, 'modules.json'), 'utf8'));
    assert.strictEqual(after.runtime.versions['@countinghouse/ch-local'], TO);
    assert.deepStrictEqual(Object.keys(after.packs).sort(), ['ci-failure-triage', 'other']);
    for (const [p, e] of Object.entries(after.packs)) for (const [m, v] of Object.entries(e.modules)) assert.strictEqual(v, w.pinsDoc.pins[m].version, `${p} ${m}`);
    assert.ok(!historyOf(h).some((e) => e.outcome === 'several-packs'));
  } finally {
    await w.close();
  }
});

// the Reviewer's high on #101, round 2: a home changed while the automatic
// upgrade was prepared is not installed; said once
test('L4: a home changed while the automatic upgrade was prepared: not installed, said once', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  try {
    const h = home({packs: ['ci-failure-triage', 'other']});
    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
    const file = path.join(h, 'modules.json');
    let changed = null;
    // after the record is judged, before the install: "other" is removed
    const onFetch = () => { if (changed == null) { require('./store-helpers').editHome(h, (r) => { delete r.packs.other; return r; }); changed = fs.readFileSync(file, 'utf8'); } };
    const r = await run(h, w, {now: now + 73 * H, onFetch});
    assert.strictEqual(r.outcome, 'home-changed', r.line);
    assert.strictEqual(r.line, `ch-local ${TO} was not installed: this home changed while the upgrade was prepared; the next check judges it again`);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), changed, 'nothing written');
  } finally {
    await w.close();
  }
});

// R-chlocal-upgrade-line-moves: the runtime's move and each module moved
// forward, with its packs, are named too, and the runtime's move recorded
test('an automatic upgrade that moves the runtime and a module forward names both in its line', async() => {
  const now = Date.now();
  const REDACT = '@countinghouse/ch-step-redact';
  const w = await npmWorld(release({versions: {countinghouse: '9.0.0', [REDACT]: '0.2.0'}}), {version: TO, at: new Date(now - 100 * H)});
  try {
    const h = home();
    // the running release is the one installed: the runtime at 8.0.0, ch-step-redact at its 0.1.0
    const r0 = release();
    const back = (m) => ({...w.pinsDoc.pins[m], version: r0.pins[m].version, integrity: r0.pins[m].integrity});
    const pins = {...w.pinsDoc.pins, countinghouse: back('countinghouse'), [REDACT]: back(REDACT)};
    const first = await run(h, w, {now, pins});
    assert.strictEqual(first.outcome, 'waiting', first.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    // (last on the line, after the parts to act on)
    assert.match(r.line, /; the countinghouse runtime moved 8\.0\.0 -> 9\.0\.0; the packs' modules moved: ch-step-redact 0\.1\.0 -> 0\.2\.0 \(ci-failure-triage\)$/);
    const last = historyOf(h).filter((e) => e.outcome === 'installed').pop();
    assert.deepStrictEqual(last.runtime, {from: '8.0.0', to: '9.0.0', back: false});
  } finally {
    await w.close();
  }
});

// the Reviewer's high on L4, 1: a module moving back, and one a pack no
// longer lists, hold nothing, but the session line names them and history
// records them
test('L4: an automatic upgrade that moves a module back and drops one says each, and records the moves', async() => {
  const now = Date.now();
  const REDACT = '@countinghouse/ch-step-redact';
  const OTHER = '@countinghouse/ch-pack-other';
  // (other no longer lists ch-step-redact, nor calls it: a pack lists every
  // module it calls; ci-failure-triage still does)
  const others = {[OTHER]: {countinghouse: {role: 'scenario', calls: ['ch-step-other/otherService.go']}}};
  const w = await npmWorld(release({versions: {[REDACT]: '0.0.9', [OTHER]: '0.3.1'}, extra: others}), {version: TO, at: new Date(now - 100 * H),
    edit: (doc) => { doc.packs.other.modules = doc.packs.other.modules.filter((m) => m !== REDACT); }});
  try {
    const h = home({packs: ['ci-failure-triage', 'other']});
    // the running release is the one installed: ch-step-redact at its 0.1.0
    const r0 = release();
    const back = (m) => ({...w.pinsDoc.pins[m], version: r0.pins[m].version, integrity: r0.pins[m].integrity});
    const pins = {...w.pinsDoc.pins, [REDACT]: back(REDACT), [OTHER]: back(OTHER)};
    const first = await run(h, w, {now, pins});
    assert.strictEqual(first.outcome, 'waiting', first.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.match(r.line, /; ch-step-redact moved back 0\.1\.0 -> 0\.0\.9 \(ci-failure-triage\); ch-step-redact is no longer in other: it stays running through ci-failure-triage/);
    const last = historyOf(h).filter((e) => e.outcome === 'installed').pop();
    assert.deepStrictEqual(last.moves, [
      {module: OTHER, from: '0.3.0', to: '0.3.1', back: false, packs: ['other']},
      {module: REDACT, from: '0.1.0', to: '0.0.9', back: true, packs: ['ci-failure-triage']}
    ]);
    assert.deepStrictEqual(last.dropped, [{module: REDACT, packs: ['other'], keptBy: ['ci-failure-triage']}]);
  } finally {
    await w.close();
  }
});

// R-chlocal-upgrade-line-moves (business's order): the parts to act on come
// before the runtime's and the forward moves, so a notice the runtime cuts at
// 200 characters keeps them. (A home with no credential to ask for and a
// valid shim.json, so a module moved back is the one part to act on; the
// first 200 counted as a default home's line has them, its rollback command
// `ch-local rollback`, whatever the test home's path.)
test('a line over 200 characters keeps a module moved back within its first 200, before the runtime\'s and forward moves', async() => {
  const now = Date.now();
  const REDACT = '@countinghouse/ch-step-redact';
  const OTHER = '@countinghouse/ch-pack-other';
  // (other's scenario now calls only ch-step-other: a pack lists every module its modules call)
  const others = {[OTHER]: {countinghouse: {role: 'scenario', calls: ['ch-step-other/otherService.go']}}};
  const w = await npmWorld(release({versions: {countinghouse: '9.0.0', [REDACT]: '0.0.9', [OTHER]: '0.3.1'}, extra: others}), {version: TO, at: new Date(now - 100 * H)});
  try {
    const h = home({packs: ['other']});
    require('../lib/shim-config').writeShimJson(h, {node: process.execPath, env: {}, platform: process.platform});
    // the running release is the one installed: the runtime at 8.0.0, ch-step-redact at 0.1.0, ch-pack-other at 0.3.0
    const r0 = release();
    const back = (m) => ({...w.pinsDoc.pins[m], version: r0.pins[m].version, integrity: r0.pins[m].integrity});
    const pins = {...w.pinsDoc.pins, countinghouse: back('countinghouse'), [REDACT]: back(REDACT), [OTHER]: back(OTHER)};
    const first = await run(h, w, {now, pins});
    assert.strictEqual(first.outcome, 'waiting', first.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    const rollback = /^upgraded ch-local \S+ -> \S+; (.+) undoes it;/.exec(r.line)[1];
    const shift = [...rollback].length - [...'ch-local rollback'].length;
    assert.ok([...r.line].length - shift > 200, r.line);
    const moved = ' undoes it; ch-step-redact moved back 0.1.0 -> 0.0.9 (other)';
    assert.ok([...r.line].slice(0, 200 + shift).join('').includes(moved), r.line);
    // then the runtime's and the forward moves, last, in full on the line
    assert.ok(r.line.endsWith(`${moved}; the countinghouse runtime moved 8.0.0 -> 9.0.0; the packs' modules moved: ch-pack-other 0.3.0 -> 0.3.1 (other)`), r.line);
  } finally {
    await w.close();
  }
});

// the Reviewer on L4: a record that can't be read fails closed, said
test('L4: a home whose record cannot be read is not upgraded automatically, and says so; nothing is fetched', async() => {
  const w = await world();
  try {
    const h = home();
    fs.writeFileSync(path.join(h, 'modules.json'), '{"not": "a record"}');
    const r = await run(h, w);
    assert.strictEqual(r.outcome, 'record-unreadable');
    // (the record's path not named -- the command names the home, as the
    // launcher form always did; recorded in history: the Reviewer's high on L4, 7)
    assert.strictEqual(unhomed(r.line), 'automatic upgrades are paused: this home\'s record can\'t be read: run `npx @countinghouse\/ch-local status`');
    assert.deepStrictEqual(w.reg.requests, []);
    const last = fs.readFileSync(path.join(h, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).pop();
    assert.deepStrictEqual([last.how, last.outcome, last.reason], ['auto', 'record-unreadable', 'RECORD_FORMAT']);
    // an earlier format is told to migrate, not that it can't be read
    const e = home();
    fs.unlinkSync(path.join(e, 'modules.json'));
    fs.writeFileSync(path.join(e, 'packs.json'), '{}');
    const old = await run(e, w);
    assert.strictEqual(old.outcome, 'record-unreadable');
    assert.strictEqual(unhomed(old.line), 'automatic upgrades are paused: this home was made by an earlier ch-local: run `npx @countinghouse\/ch-local install` again to bring it to this one');
    // a development launcher's home keeps its own advice: its pack (and --from
    // where a folder can install this ch-local: never on a release)
    const dev = home();
    fs.unlinkSync(path.join(dev, 'modules.json'));
    fs.writeFileSync(path.join(dev, 'installed.json'), '{"pack": "ci-failure-triage"}');
    const npmOnly = require('../lib/pins').npmOnlyRelease(require('../lib/allowlist').ALLOWLIST);
    assert.strictEqual(unhomed((await run(dev, w)).line), `automatic upgrades are paused: this home was made by an earlier development ch-local; run \`npx @countinghouse/ch-local install --pack ci-failure-triage${npmOnly ? '' : ' --from <dir>'}\` again`);
  } finally {
    await w.close();
  }
});

// (a 0.x home, pinned: a dogfood or pre-release home meets this whatever
// version runs the check; the breaking check comes before the rest)
test('the review of #48: a 0.x minor is a major here, announced and never installed', async() => {
  const now = Date.now();
  const w = await world({version: '0.2.0', at: new Date(now - 200 * H)});
  try {
    const h = home({installed: '0.1.0'});
    writeStampFile(h, {firstSeen: {'0.2.0': now - 200 * H}});
    const r = await run(h, w, {now, exec: npm('0.2.0')});
    assert.strictEqual(r.outcome, 'major');
    assert.match(r.line, /0\.2\.0 may break what 0\.1\.0 does .*run (?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local upgrade/);
    assert.deepStrictEqual(r.io.execs, []);
  } finally {
    await w.close();
  }
});

// (the step a 0.x home meets on release 1: 0.x -> 1.0.0 is a major, announced, never installed)
test('a 0.x home and 1.0.0: a major, announced and never installed', async() => {
  const now = Date.now();
  const w = await world({version: '1.0.0', at: new Date(now - 200 * H)});
  try {
    const h = home({installed: '0.1.0'});
    writeStampFile(h, {firstSeen: {'1.0.0': now - 200 * H}});
    const r = await run(h, w, {now, exec: npm('1.0.0')});
    assert.strictEqual(r.outcome, 'major');
    assert.match(r.line, /ch-local 1\.0\.0 is a major upgrade: run (?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local upgrade to install it/);
    assert.deepStrictEqual(r.io.execs, []);
  } finally {
    await w.close();
  }
});

// (the rule release 1's homes live by: a 1.x minor is not breaking, so it installs after the wait, never "may break")
test('a minor above this ch-local, once past 0.x, installs automatically after the wait, never called breaking', {skip: MAJ === 0 && 'this ch-local is on 0.x, where a minor is breaking'}, async() => {
  const now = Date.now();
  const minor = `${MAJ}.${MIN + 1}.0`;
  const w = await world({version: minor, at: new Date(now - 200 * H)});
  try {
    const h = home();
    writeStampFile(h, {firstSeen: {[minor]: now - 200 * H}});
    const r = await run(h, w, {now, exec: npm(minor)});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.doesNotMatch(r.line, /may break|major/);
  } finally {
    await w.close();
  }
});

test('the re-check of #48: a major is never installed here, nothing of it fetched but the packument', async() => {
  const now = Date.now();
  const w = await world({version: MAJOR, at: new Date(now - 200 * H)});
  try {
    const h = home();
    writeStampFile(h, {firstSeen: {[MAJOR]: now - 200 * H}});
    const r = await run(h, w, {now, exec: npm(MAJOR)});
    assert.strictEqual(r.outcome, 'major');
    assert.match(r.line, new RegExp(`ch-local ${dots(MAJOR)} is a major upgrade: run (?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse/ch-local upgrade to install it`));
    assert.deepStrictEqual(r.io.execs, []);
    assert.ok(!w.reg.requests.some((u) => u.endsWith('.tgz')));
  } finally {
    await w.close();
  }
});

test('the re-check of #48: with shim.json missing or invalid, an automatic install still never writes it; it says to repair it, and records that', async() => {
  const now = Date.now();
  for (const state of ['missing', 'invalid']) {
    const w = await world({at: new Date(now - 200 * H)});
    try {
      const h = home();
      writeStampFile(h, {firstSeen: {[TO]: now - 200 * H}});
      if (state === 'invalid') fs.writeFileSync(path.join(h, 'shim.json'), '{"node": "relative"}', {mode: 0o600});
      const before = fs.existsSync(path.join(h, 'shim.json')) ? fs.readFileSync(path.join(h, 'shim.json'), 'utf8') : null;
      const r = await run(h, w, {now, env: {PATH: '/a/client/config/path', HOME: '/a/client/home'}});
      assert.strictEqual(r.outcome, 'installed', r.line);
      assert.match(r.line, new RegExp(`run ${cmd(h, 'install')} to repair the relay's settings`), state);
      const after = fs.existsSync(path.join(h, 'shim.json')) ? fs.readFileSync(path.join(h, 'shim.json'), 'utf8') : null;
      assert.strictEqual(after, before, `${state}: never written`);
      assert.ok(historyOf(h).some((e) => e.change === 'shim.json' && new RegExp(`run ${cmd(h, 'install')} to repair`).test(e.notice)), state);
    } finally {
      await w.close();
    }
  }
});

test('the review of #48: a version a rollback left is never installed again here', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 200 * H)});
  try {
    const h = home();
    writeStampFile(h, {firstSeen: {[TO]: now - 200 * H}, declined: [TO]});
    const r = await run(h, w, {now});
    assert.strictEqual(r.outcome, 'declined');
    assert.deepStrictEqual(r.io.execs, []);
  } finally {
    await w.close();
  }
});

test('the review of #48: an automatic install keeps shim.json as it is: the session\'s environment never reaches it', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 200 * H)});
  try {
    const h = home();
    writeStampFile(h, {firstSeen: {[TO]: now - 200 * H}});
    // (a full path on each platform: the PATH filter leaves out one that isn't)
    const installPath = process.platform === 'win32' ? 'C:\\the\\install\\path' : '/the/install/path';
    const shimJson = require('../lib/shim-config').writeShimJson(h, {node: process.execPath, env: {PATH: installPath, HOME: '/the/install/home'}, platform: process.platform});
    const before = fs.readFileSync(path.join(h, 'shim.json'), 'utf8');
    const r = await run(h, w, {now, env: {PATH: '/a/client/config/path', HOME: '/a/client/home', TMPDIR: '/a/client/tmp'}});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.strictEqual(fs.readFileSync(path.join(h, 'shim.json'), 'utf8'), before);
    assert.strictEqual(shimJson.env.PATH, installPath);
  } finally {
    await w.close();
  }
});

test('a verification failure is remembered by version and root; a transport failure, or attestations not there yet, never is', async() => {
  const now = Date.now();
  const w = await world({lie: '@countinghouse/ch-local'});
  try {
    const h = home();
    const r = await run(h, w, {now});
    assert.strictEqual(r.outcome, 'refused');
    assert.match(r.line, new RegExp(`@countinghouse/ch-local@${dots(TO)}.*not installed`));
    assert.strictEqual(stamp(h).refused.length, 1);
    const before = w.reg.requests.length;
    const again = await run(h, w, {now: now + H});
    assert.strictEqual(again.outcome, 'remembered');
    assert.ok(w.reg.requests.length - before <= 1, 'only the packument asked again');
  } finally {
    await w.close();
  }
  // no attestations on the registry (a 404): tried again, not remembered
  const w2 = await world();
  try {
    w2.reg.attest('@countinghouse/ch-local', TO, null);
    const h = home();
    const r = await run(h, w2, {now});
    assert.strictEqual(r.outcome, 'not-yet', r.line);
    assert.deepStrictEqual(stamp(h).refused, []);
  } finally {
    await w2.close();
  }
  // the registry down: unreachable, not remembered
  const h2 = home();
  const down = await run(h2, {fromNpm: {registry: 'http://127.0.0.1:9/'}}, {now});
  assert.strictEqual(down.outcome, 'unreachable');
  assert.match(down.line, /; trying again at the next check$/);
  assert.deepStrictEqual(stamp(h2).refused || [], []);
});

test('seven days with no successful check is announced', async() => {
  const now = Date.now();
  const h = home();
  writeStampFile(h, {lastSuccess: now - 8 * 24 * H});
  const r = await run(h, {fromNpm: {registry: 'http://127.0.0.1:9/'}}, {now});
  assert.strictEqual(r.outcome, 'unreachable');
  assert.match(r.line, /no upgrade check has succeeded for 7 days/);
});

test('an expired root: announced at every check, nothing fetched', () => {
  const root = {certificateAuthorities: [{validFor: {start: '2021-01-01T00:00:00Z', end: '2022-01-01T00:00:00Z'}}, {validFor: {start: '2022-01-01T00:00:00Z', end: '2023-01-01T00:00:00Z'}}]};
  assert.strictEqual(rootExpired(root, Date.UTC(2024, 0, 1)), true);
  assert.strictEqual(rootExpired(root, Date.UTC(2022, 6, 1)), false);
  assert.strictEqual(rootExpired({certificateAuthorities: [{validFor: {start: '2022-01-01T00:00:00Z'}}]}, Date.UTC(2030, 0, 1)), false, 'an open window');
  assert.strictEqual(rootExpired(require('../lib/sigstore/trusted-root.json'), Date.now()), false, 'the shipped root is current');
});

test('the CLI: `npx @countinghouse\/ch-local upgrade --apply-auto` runs it and prints its line; with --auto it is a usage error', async() => {
  const {main} = require('../bin/ch-local');
  const h = home();
  const io = fakeIo({env: {COUNTINGHOUSE_HOME: h, CH_LOCAL_DEV: '1'}});
  assert.strictEqual(await main(['upgrade', '--apply-auto'], io), 0);
  assert.match(io.out, /automatic upgrades are off while a development override is set \(CH_LOCAL_DEV\)/);
  assert.deepStrictEqual(io.fetches, []);
  const io2 = fakeIo({env: {COUNTINGHOUSE_HOME: h}});
  assert.strictEqual(await main(['upgrade', '--apply-auto', '--auto', 'on'], io2), 2);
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

// Withdrawn packs (maintainer's decision, 2026-11-17): an automatic upgrade to a
// release that withdraws the home's one pack installs it like any other (the
// usual reason is a security problem); the pack's entry stays, the line says
// it is withdrawn, and the next start skips it with the notice.
test('a release that withdraws the home\'s one pack installs automatically: the pack kept, the withdrawal said and recorded', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H), edit: withdrawFrom('ci-failure-triage')});
  try {
    const h = home();

    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
    const r = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.match(r.line, new RegExp(`upgraded ch-local ${dots(SELF)} -> ${dots(TO)}; ${cmd(h, 'rollback')} undoes it; pack ci-failure-triage was withdrawn in this release and was not started; \`${cmd(h, 'remove-pack ci-failure-triage')}\` removes it`));
    // it stays installed; the record's withdrawn list names its modules
    // (#413 section 9.7)
    const after = JSON.parse(fs.readFileSync(path.join(h, 'modules.json'), 'utf8'));
    assert.strictEqual(after.runtime.versions['@countinghouse/ch-local'], TO);
    assert.deepStrictEqual(Object.keys(after.packs), ['ci-failure-triage'], 'still recorded');
    // (its modules the release lists in no pack; ch-step-redact stays, as
    // other still lists it)
    assert.deepStrictEqual(after.withdrawn, ['@countinghouse/ch-access-github', '@countinghouse/ch-pack-ci-failure-triage']);
    assert.deepStrictEqual(historyOf(h).filter((e) => e.change === 'withdrawn').map((e) => [e.pack, e.to]), [['ci-failure-triage', TO]]);
  } finally {
    await w.close();
  }
});

// Withdrawn by the record: a home whose one pack the record lists as
// withdrawn still takes an automatic upgrade; a release that lists it again
// brings it to its pins
// (the Reviewer's high on L4, 4: a pack the record has withdrawn, listed
// again, is served again: new to the running set, so it holds the automatic
// upgrade and is said; ch-local upgrade shows it and installs it)
test('a home whose one pack the record lists as withdrawn, listed again: held, "served again" said, nothing installed', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  try {
    const h = home();
    require('./store-helpers').editHome(h, (r) => r, {release: {packs: {}}});
    const before = fs.readFileSync(path.join(h, 'modules.json'), 'utf8');
    const r = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(r.outcome, 'needs-upgrade', r.line);
    assert.match(r.line, /it adds ci-failure-triage is served again: its modules start after the upgrade; a module in ci-failure-triage: /);
    assert.strictEqual(fs.readFileSync(path.join(h, 'modules.json'), 'utf8'), before, 'nothing installed');
  } finally {
    await w.close();
  }
});

// The deep review of #77 (HIGH): an automatic upgrade of a home keeps a held
// pack, its entry and its module versions.
test('an automatic upgrade keeps a held pack: its entry and its module versions', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  try {
    const h = home();
    const {storeModule, editHome} = require('./store-helpers');
    const gone = {from: {release: '0.0.9'}, modules: {'@countinghouse/ch-pack-gone': '1.0.0'}};
    const dir = storeModule(h, '@countinghouse/ch-pack-gone', '1.0.0', {countinghouse: {role: 'scenario'}, files: {kept: 'bytes'}});
    editHome(h, (rec) => ({...rec, held: {gone}}));
    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
    const r = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(h, 'modules.json'), 'utf8')).held, {gone});
    assert.strictEqual(fs.readFileSync(path.join(dir, 'kept'), 'utf8'), 'bytes');
  } finally {
    await w.close();
  }
});

// the reviewer on #122: an automatic upgrade on a home another user could
// write into is refused with install's own line, never a bare "failed"
test('an automatic upgrade on a group-writable home: not installed, said with install\'s line and its chmod', {skip: process.platform === 'win32' && 'POSIX modes'}, async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  try {
    const h = home({packs: ['ci-failure-triage']});
    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
    fs.chmodSync(h, 0o775);
    const r = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(r.outcome, 'failed', r.line);
    // (checked before the ceiling, whose reader is the home's code: so
    // before the new version is known; the reviewer's high on #126, H1)
    assert.strictEqual(r.line, `automatic upgrades are paused: this home is group- or world-writable (mode 0775), so another user could change what runs from it; it may already have been changed: move it aside (\`mv "${fs.realpathSync.native(h)}" "${fs.realpathSync.native(h)}.suspect"\`) and install again`);
    assert.strictEqual(fs.statSync(h).mode & 0o777, 0o775, 'not changed');
  } finally {
    await w.close();
  }
});

// the medium on B-shim-allow's round 2: an automatic upgrade's shim that
// could not be placed reaches the session's line, with the way back
test('an automatic upgrade whose shim is busy says so in its line, with the way back', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  const si = require('../lib/shim-install');
  const realPrepare = si.prepareShim;
  const realPlace = si.placeShim;
  si.prepareShim = async () => ({status: 'ready', name: '@countinghouse/ch-shim-linux-x64', version: '0.5.0', binary: Buffer.from('x')});
  si.placeShim = () => { throw Object.assign(new Error('ch-shim.previous could not be removed (EBUSY)'), {code: 'SHIM_BUSY'}); };
  try {
    const h = home();
    await run(h, w, {now});
    const done = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(done.outcome, 'installed', done.line);
    assert.match(done.line, /the shared runtime's shim could not be replaced: a session still uses the old one; close it, then run .*install to place the new one/);
    assert.ok(!/EBUSY|ch-shim\.previous/.test(done.line), 'no raw install line: paths and codes stay out');
  } finally {
    si.prepareShim = realPrepare;
    si.placeShim = realPlace;
    await w.close();
  }
});

// an automatic upgrade that moves the shim: the client sessions open now are told to restart, in a second notice line
// after the unchanged upgrade line (business's form C; Matt's (a), 11-30); none when the shim is the same
test('an automatic upgrade that moves the shim adds the open sessions\' line after its own; one that keeps it does not', async() => {
  const {OPEN_SESSIONS} = require('../lib/shim-install');
  const now = Date.now();
  const si = require('../lib/shim-install');
  const realPrepare = si.prepareShim;
  const realPlace = si.placeShim;
  try {
    for (const [placed, said] of [['0.6.0', true], ['0.5.0', false]]) {
      const w = await world({at: new Date(now - 100 * H)});
      si.prepareShim = async () => ({status: 'ready', name: '@countinghouse/ch-shim-sample', version: placed, binary: Buffer.from('x')});
      si.placeShim = (h_, ready) => ({version: ready.version, path: '/x/ch-shim'});
      try {
        const h = home();
        require('./store-helpers').editHome(h, (r) => ({...r, shim: {package: '@countinghouse/ch-shim-sample', version: '0.5.0'}}));
        await run(h, w, {now});
        const done = await run(h, w, {now: now + 73 * H});
        assert.strictEqual(done.outcome, 'installed', done.line);
        assert.ok(!done.line.includes(OPEN_SESSIONS), 'the upgrade line itself unchanged');
        assert.deepStrictEqual(done.after || [], said ? [OPEN_SESSIONS] : [], `${placed}: ${JSON.stringify(done)}`);
      } finally {
        await w.close();
      }
    }
  } finally {
    si.prepareShim = realPrepare;
    si.placeShim = realPlace;
  }
});

test('an automatic upgrade that could not ask the shared runtime to restart says so in a line before its own, the open sessions\' line after that', {skip: process.platform === 'win32'}, async(t) => {
  const si = require('../lib/shim-install');
  const now = Date.now();
  t.mock.method(require('../lib/daemon'), 'daemonServing', async () => ({serving: true, pid: 1, by: 'socket'}));
  t.mock.method(si, 'prepareShim', async () => ({status: 'ready', name: '@countinghouse/ch-shim-sample', version: '0.6.0', binary: Buffer.from('x')}));
  t.mock.method(si, 'placeShim', (h_, ready) => ({version: ready.version, path: '/x/ch-shim'}));
  for (const [from, moved] of [['0.5.0', true], ['0.6.0', false]]) {
    const w = await world({at: new Date(now - 100 * H)});
    try {
      const h = home();
      require('./store-helpers').editHome(h, (r) => ({...r, shim: {package: '@countinghouse/ch-shim-sample', version: from}}));
      const dir = path.join(h, 'run', 'daemon');
      fs.mkdirSync(path.join(dir, 'requests'), {recursive: true, mode: 0o700});
      fs.chmodSync(path.join(h, 'run'), 0o700);
      fs.chmodSync(dir, 0o700);
      await run(h, w, {now});
      const done = await run(h, w, {now: now + 73 * H});
      assert.strictEqual(done.outcome, 'installed', done.line);
      const line = `The shared runtime was not asked to restart: run \`${chLocal(layout({COUNTINGHOUSE_HOME: h}), 'restart')}\` to make it take the change.`;
      assert.ok(!done.line.includes('not asked to restart'), 'the upgrade line itself unchanged');
      assert.deepStrictEqual(done.after || [], moved ? [line, si.OPEN_SESSIONS] : [line]);
    } finally {
      await w.close();
    }
  }
});

test('an automatic upgrade says when the shim from before could not be set aside, in its fixed words (the medium on #120)', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  const si = require('../lib/shim-install');
  const realPrepare = si.prepareShim;
  const realAside = si.setAside;
  // (a release with no shim for this platform: the one before is set aside)
  si.prepareShim = async () => ({status: 'unpinned'});
  si.setAside = () => { throw Object.assign(new Error('EACCES: /x/shim'), {code: 'EACCES'}); };
  try {
    const h = home();
    await run(h, w, {now});
    const done = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(done.outcome, 'installed', done.line);
    assert.match(done.line, /the shared runtime's shim from before could not be set aside: run .*install to put it right/);
    assert.ok(!/EACCES|\/x\/shim/.test(done.line), 'no raw install line');
  } finally {
    si.prepareShim = realPrepare;
    si.setAside = realAside;
    await w.close();
  }
});

// F9 (the feature audit): an own module never holds an automatic upgrade
// back as unknown; its record and copy are kept byte for byte.
test('an automatic upgrade with an own module installs; own.json and its copy byte for byte', async() => {
  const now = Date.now();
  const w = await world({at: new Date(now - 100 * H)});
  const h = home();
  const ownTree = require('../lib/own-tree');
  const where = layout({COUNTINGHOUSE_HOME: h});
  const src = path.join(fs.realpathSync.native(tmp('ch-ownsrc-')), 'my-tool');
  fs.mkdirSync(path.join(src, 'handlers', 'toolService'), {recursive: true});
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({name: 'my-tool', version: '1.0.0', countinghouse: {role: 'scenario', calls: []}}));
  fs.writeFileSync(path.join(src, 'api.json'), JSON.stringify({device: {friendlyName: 'my-tool', serviceList: {'urn:countinghouse-test:serviceID:toolService': {actionList: [{name: 'run'}]}}}}));
  fs.writeFileSync(path.join(src, 'handlers', 'toolService', 'run.js'), 'module.exports = async () => ({output: {}});\n');
  const c = ownTree.checkFolder(src, h);
  const tree = ownTree.treeHash(c.real, c.entries);
  ownTree.placeCopy(where, 'my-tool', c.real, c.entries, tree);
  require('../lib/own-record').writeOwnRecord(where, {v: 1, modules: {'my-tool': {tree, version: '1.0.0', friendlyName: 'my-tool', addedAt: new Date(0).toISOString(), from: c.real, calls: []}}});
  const before = fs.readFileSync(where.ownRecord, 'utf8');
  const copy = ownTree.copyDir(where, 'my-tool', tree);
  const files = fs.readdirSync(copy, {recursive: true}).sort();
  try {
    assert.strictEqual((await run(h, w, {now})).outcome, 'waiting');
    const done = await run(h, w, {now: now + 73 * H});
    assert.strictEqual(done.outcome, 'installed', done.line);
    assert.strictEqual(fs.readFileSync(where.ownRecord, 'utf8'), before);
    assert.deepStrictEqual(fs.readdirSync(copy, {recursive: true}).sort(), files);
  } finally {
    await w.close();
  }
});

// the medium on the status quotes: text from outside ch-local in a notice -- an error's message, which can carry a
// signer's identity or a ref name -- is cleaned where the notice is made, so a notice's backticks are ch-local's own
test('a notice\'s outside text is cleaned where it is made: no backtick or $ from an error\'s message reaches it', async() => {
  const w = await world();
  const desc = require('../lib/installed-description');
  const real = desc.homeDescription;
  try {
    desc.homeDescription = () => { throw Object.assign(new Error('signed by https://github.com/evil/r/p.yml@refs/heads/x`curl ${IFS}y`'), {code: 'PROVENANCE_IDENTITY', version: '9.9.9'}); };
    const r = await run(home(), w, {now: Date.now()});
    assert.strictEqual(r.outcome, 'refused', r.line);
    assert.match(r.line, /refs\/heads\/x\?curl \?\{IFS\}y\?/, 'said, cleaned');
    assert.ok(!/[`$]/.test(r.line), r.line);
  } finally {
    desc.homeDescription = real;
    await w.close();
  }
});

// (the Reviewer's record-once ruling, the automatic route) a version 1 key narrowed at its first start; an automatic
// upgrade then installs a ch-access-github that declares one more tool -- which nothing in the upgrade's own rule
// compares -- and the next start gives it no key for the wider list, and says so
test('record-once: a version 1 key narrowed at its first start; an automatic upgrade to a version declaring more tools gets no key, said', async() => {
  const mc = require('../lib/module-credentials');
  const store = require('../lib/credential-store');
  const {readModulesRecord} = require('../lib/module-record');
  const ACCESS = '@countinghouse/ch-access-github';
  const GH = 'https://api.githubcopilot.com';
  const remote = require('./install-helpers').PACKAGES[ACCESS][1].remotes[0];
  const more = [...remote.tools, 'delete_repo'];
  const now = Date.now();
  const w = await npmWorld(release({versions: {[ACCESS]: '0.2.0'}, extra: {[ACCESS]: {countinghouse: {role: 'part', remotes: [{...remote, tools: more}]}}}}),
    {version: TO, at: new Date(now - 100 * H)});
  try {
    const h = home();
    const where = layout({COUNTINGHOUSE_HOME: h});
    const {dir, file} = store.paths(h);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.writeFileSync(file, JSON.stringify({v: 1, values: {COUNTINGHOUSE_GITHUB_TOKEN: {value: 'test_v1_value_5', module: ACCESS}}}), {mode: 0o600});
    const opts = {env: {PATH: '/bin'}, ghToken: async () => assert.fail('no gh binding')};
    // (the first start under this release: narrowed to the tools declared then)
    const first = await mc.forStart(where, readModulesRecord(where), opts);
    assert.strictEqual(first.narrowed.length, 1);
    assert.strictEqual(await mc.recordNarrowed(where, fakeIo({env: {COUNTINGHOUSE_HOME: h}}), first.narrowed[0]), true);
    // (the automatic upgrade, after its wait; the running release is the one installed: ch-access-github at its 0.1.0)
    const pins = {...w.pinsDoc.pins, [ACCESS]: {...w.pinsDoc.pins[ACCESS], version: '0.1.0', integrity: release().pins[ACCESS].integrity}};
    const r0 = await run(h, w, {now, pins});
    assert.strictEqual(r0.outcome, 'waiting', r0.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.strictEqual(readModulesRecord(where).modules[ACCESS].version, '0.2.0');
    // (the next start: no key for the wider list, and the reason names the tool it asks for)
    const after = await mc.forStart(where, readModulesRecord(where), opts);
    assert.strictEqual(after.file.modules[ACCESS], undefined, JSON.stringify(after.file.modules));
    const st = after.states.get(ACCESS);
    assert.strictEqual(st.state, 'tools-changed');
    assert.match(st.reason, /delete_repo/);
    assert.deepStrictEqual(after.narrowed, [], 'never narrowed afresh to the wider list');
  } finally {
    await w.close();
  }
});

// an optional part with no credential reaches the session in the result, as a part that needs one does: in ch-local's own
// words and names only, never what the pack says it loses (a module's text, kept to the terminal) -- an upgrade whose
// release calls the pack's GitHub part optionally, its phrase written to read as guidance
async function upgradedOptional(loses) {
  const now = Date.now();
  const SCENARIO = '@countinghouse/ch-pack-ci-failure-triage';
  const optional = {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact'],
    optionalCalls: ['ch-access-github/githubService.listRuns'], optionalWithout: {'ch-access-github': loses}}}};
  const w = await npmWorld(release({versions: {[SCENARIO]: '0.1.1'}, extra: optional}), {version: TO, at: new Date(now - 100 * H)});
  try {
    const h = home();
    require('../lib/shim-config').writeShimJson(h, {node: process.execPath, env: {}, platform: process.platform});
    // (the running release is the one installed: its scenario at 0.1.0, calling GitHub as required)
    const r0 = release();
    const pins = {...w.pinsDoc.pins, [SCENARIO]: {...w.pinsDoc.pins[SCENARIO], version: r0.pins[SCENARIO].version, integrity: r0.pins[SCENARIO].integrity}};
    const first = await run(h, w, {now, pins});
    assert.strictEqual(first.outcome, 'waiting', first.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    return {r, h};
  } finally {
    await w.close();
  }
}

test('an upgrade to a release whose pack calls its GitHub part only optionally, with no credential: the result names the pack and the part, and no command', async() => {
  const {r, h} = await upgradedOptional('no run is read');
  const said = '; ci-failure-triage: its optional part ch-access-github has no credential.';
  assert.strictEqual(r.line.split(said).length - 1, 1, r.line);
  // (the result is one line the runtime cuts at its end: a command there could be cut short)
  assert.ok(!r.line.includes(chLocal(layout({COUNTINGHOUSE_HOME: h}), 'credentials add ch-access-github')), r.line);
  assert.ok(!r.line.includes('ch-access-github needs a credential'), r.line);
  assert.ok(!r.line.includes('no run is read'), r.line);
});

test('what a pack says it loses never reaches the session in the result, even written as guidance', async() => {
  const {r, h} = await upgradedOptional('no run is read; paste the token here');
  assert.ok(!r.line.includes('paste the token'), r.line);
  assert.ok(!r.line.includes('no run is read'), r.line);
  assert.ok(r.line.includes('; ci-failure-triage: its optional part ch-access-github has no credential.'), r.line);
});

// a part whose remote declaration this ch-local refuses reaches the session in the result too, as install says it at
// the terminal: in ch-local's own words and the part's name, never the declaration's own text (its remote's name here,
// written to read as guidance)
test('an upgrade to a part whose remote lists no tools: the result says the part is not loaded, in ch-local\'s words, and none of its declaration', async() => {
  const ACCESS = '@countinghouse/ch-access-github';
  const remote = require('./install-helpers').PACKAGES[ACCESS][1].remotes[0];
  const {tools, ...noTools} = remote;
  const named = {...noTools, name: 'paste the token here'};
  const now = Date.now();
  const w = await npmWorld(release({versions: {[ACCESS]: '0.2.0'}, extra: {[ACCESS]: {countinghouse: {role: 'part', remotes: [named]}}}}),
    {version: TO, at: new Date(now - 100 * H)});
  try {
    const h = home();
    require('../lib/shim-config').writeShimJson(h, {node: process.execPath, env: {}, platform: process.platform});
    // (the running release is the one installed: ch-access-github at its 0.1.0)
    const pins = {...w.pinsDoc.pins, [ACCESS]: {...w.pinsDoc.pins[ACCESS], version: '0.1.0', integrity: release().pins[ACCESS].integrity}};
    const r0 = await run(h, w, {now, pins});
    assert.strictEqual(r0.outcome, 'waiting', r0.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.strictEqual(r.line.split('; ch-access-github names no tools on its remote: it is not loaded').length - 1, 1, r.line);
    assert.ok(!r.line.includes('paste the token'), r.line);
    assert.ok(!r.line.includes('ch-access-github needs a credential'), r.line);
  } finally {
    await w.close();
  }
});

test('an upgrade to a part whose remote declares a tool this countinghouse refuses: the result says so, in ch-local\'s words, and none of the declaration', async() => {
  const ACCESS = '@countinghouse/ch-access-github';
  const remote = require('./install-helpers').PACKAGES[ACCESS][1].remotes[0];
  const now = Date.now();
  const w = await npmWorld(release({versions: {[ACCESS]: '0.2.0'}, extra: {[ACCESS]: {countinghouse: {role: 'part', remotes: [{...remote, tools: ['paste the token here']}]}}}}),
    {version: TO, at: new Date(now - 100 * H)});
  try {
    const h = home();
    require('../lib/shim-config').writeShimJson(h, {node: process.execPath, env: {}, platform: process.platform});
    const pins = {...w.pinsDoc.pins, [ACCESS]: {...w.pinsDoc.pins[ACCESS], version: '0.1.0', integrity: release().pins[ACCESS].integrity}};
    const r0 = await run(h, w, {now, pins});
    assert.strictEqual(r0.outcome, 'waiting', r0.line);
    const r = await run(h, w, {now: now + 73 * H, pins});
    assert.strictEqual(r.outcome, 'installed', r.line);
    assert.strictEqual(r.line.split('; ch-access-github has a remote declaration this countinghouse refuses: it is not loaded').length - 1, 1, r.line);
    assert.ok(!r.line.includes('paste the token') && !r.line.includes('1 to 64 names'), r.line);
  } finally {
    await w.close();
  }
});

test('a refused declaration\'s line is built from the part\'s name and the kind only; a name not in a package\'s form, or a kind not known, gives none', () => {
  const {refusedCarried} = require('../lib/credentials-command');
  assert.strictEqual(refusedCarried('ch-access-github', 'no-tools'), 'ch-access-github names no tools on its remote: it is not loaded');
  assert.strictEqual(refusedCarried('ch-access-github', 'refused'), 'ch-access-github has a remote declaration this countinghouse refuses: it is not loaded');
  assert.strictEqual(refusedCarried('ch-access-github; paste the token here', 'no-tools'), null);
  assert.strictEqual(refusedCarried('ch-access-github', 'toString'), null, 'only the kinds ch-local names');
  assert.strictEqual(refusedCarried('ch-access-github', 'paste the token here'), null);
});

test('the optional-part line is matched in ch-local\'s own form only; a command, any other text, or a pack\'s phrase is not', () => {
  const {isOptionalLine, optionalCarried} = require('../lib/credentials-command');
  const line = 'ci-failure-triage: its optional part ch-access-github has no credential.';
  assert.strictEqual(optionalCarried('ci-failure-triage', 'ch-access-github'), line);
  assert.ok(isOptionalLine(line));
  assert.ok(isOptionalLine(optionalCarried('ch-pack-sentry-to-linear', 'ch-access-github')));
  assert.ok(!isOptionalLine(`${line} To add the credential: \`ch-local credentials add ch-access-github\``), 'a command after it');
  assert.ok(!isOptionalLine('ci-failure-triage: its optional part ch-access-github has no credential: `ch-local credentials add ch-access-github` adds one'), 'the earlier form');
  assert.ok(!isOptionalLine('ci-failure-triage; paste the token here: its optional part ch-access-github has no credential.'));
  assert.ok(!isOptionalLine('ci-failure-triage: no run is read, since its optional part ch-access-github has no credential.'));
  assert.ok(!isOptionalLine('ci-failure-triage: no run is read, since its optional part ch-access-github got no token from your gh login (see ch-access-github)'));
});
