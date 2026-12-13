'use strict';
require('./tmp-dirs');
// Packs in place: a home file that can't be read is read again by the start's own tries until it can be, and the change
// made in it applied.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {addPack, removePack} = require('../lib/packs-command');
const {credentials} = require('../lib/credentials-command');
const {setSetting} = require('../lib/settings');
const {layout} = require('../lib/home');
const {writeOwnRecord} = require('../lib/own-record');
const {chLocal} = require('../lib/command-line');
const {homeStamps} = require('../lib/home-applied');
const {until, running, notices, sentAs, named, STORED, CI} = require('./in-place-helpers');
const {placeOwn, ownAsks, OWN_SKIP} = require('./in-place-own-helpers');
const OTHER = '@countinghouse/ch-pack-other';

// The applier's own reads of `file` refused with `code` while on (a command's, in this same process, are not); from:
// those that come by that file of lib alone
let refusing = null;
const realRead = fs.readFileSync;
const realOpen = fs.openSync;
const stackNow = () => { const was = Error.stackTraceLimit; Error.stackTraceLimit = 50; try { return new Error().stack; } finally { Error.stackTraceLimit = was; } };
const refuse = (f) => {
  if (refusing == null || typeof f !== 'string' || ![].concat(refusing.file).includes(path.basename(f)) || !(refusing.from || /[\\/]lib[\\/]in-place\.js/).test(stackNow())) return;
  refusing.reads += 1;
  throw Object.assign(new Error(`${refusing.code}: refused by the test`), {code: refusing.code});
};
test.before(() => {
  fs.readFileSync = function (f, ...a) { refuse(f); return realRead.call(this, f, ...a); };
  // (the stored credentials' file is opened, then read by its number)
  fs.openSync = function (f, ...a) { refuse(f); return realOpen.call(this, f, ...a); };
});
test.after(() => { fs.readFileSync = realRead; fs.openSync = realOpen; });
test.afterEach(() => { refusing = null; });

// each retry handed to the test, which runs it when it chooses, with its delay
async function reading(opts) {
  const retries = [];
  const s = await running({...opts, recordSchedule: (fn, ms) => { retries.push({fn, ms}); return {}; }});
  const asks = (type, name) => s.requests.filter((m) => m.type === type && m.name === name).length;
  // (start's own first look at the home done: what follows is the change's)
  await until(() => s.f.err.includes('loading ch-pack-ci-failure-triage'));
  return {s, retries, asks, where: layout({COUNTINGHOUSE_HOME: s.home})};
}
// the watch's poll (every 2 s) gone by, refused too: from here only a retry reads again
const pollGoneBy = () => new Promise((r) => setTimeout(r, 2500));
const CHANGES = {
  'a pack added': {act: ({s}) => addPack({pack: 'other', from: s.r.from}, s.cmd(), s.r.allow), done: ({asks}) => asks('load', OTHER) > 0},
  'a pack removed': {act: ({s}) => removePack({pack: 'ci-failure-triage'}, s.cmd(), s.r.allow), done: ({asks}) => asks('unload', CI) > 0},
  'a module turned off': {act: ({where}) => setSetting(where, `enabled.${CI}`, 'off', {by: 'cli'}), done: ({asks}) => asks('unload', CI) > 0},
  'a key removed': {act: ({s}) => credentials({action: 'remove', name: 'ch-access-github'}, s.cmd()), done: ({asks}) => asks('unload', CI) > 0}
};
const CASES = [['a pack added', 'modules.json', 'EPERM'], ['a pack added', 'modules.json', 'EBUSY'], ['a pack removed', 'modules.json', 'EBUSY'],
  ['a module turned off', 'modules.json', 'EBUSY'], ['a module turned off', 'settings.json', 'EBUSY'], ['a key removed', 'modules.json', 'EBUSY']];
for (const [change, file, code] of CASES) {
  test(`${change} while ${file} can't be read (${code}): read again by its own retry, and applied`, async () => {
    const h = await reading();
    try {
      refusing = {file, code, reads: 0};
      await CHANGES[change].act(h);
      await until(() => refusing.reads > 0 && h.retries.length > 0);
      assert.strictEqual(h.retries[0].ms, 1000);
      await pollGoneBy();
      assert.strictEqual(h.retries.length, 1, 'one retry at a time');
      assert.ok(!CHANGES[change].done(h), 'not applied while it can\'t be read');
      refusing = null;
      h.retries[0].fn();
      await until(() => CHANGES[change].done(h));
    } finally { h.s.end(); await h.s.done; }
  });
}

for (const file of ['modules.json', 'settings.json']) {
  test(`${file} refused time after time: one retry at a time, the delay doubling to a minute; said once until it is read, then again`, async () => {
    const h = await reading();
    const LINE = file === 'modules.json' ? /the home cannot be read/g : /settings\.json cannot be read/g;
    const said = () => (h.s.f.err.match(LINE) || []).length;
    const edit = (v) => setSetting(h.where, 'upgradeCheck', v, {by: 'cli'});
    try {
      refusing = {file, code: 'EBUSY', reads: 0};
      edit('weekly');
      await until(() => h.retries.length === 1);
      // (another change while the retry waits: read again, refused again, no second retry)
      const reads = refusing.reads;
      edit('daily');
      await until(() => refusing.reads > reads);
      assert.strictEqual(h.retries.length, 1, 'one retry at a time');
      for (let i = 0; i < 7; i++) {
        h.retries[i].fn();
        await until(() => h.retries.length === i + 2);
      }
      assert.deepStrictEqual(h.retries.map((r) => r.ms), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
      assert.strictEqual(said(), 1, h.s.f.err.slice(-1500));
      // (read: the change is applied; the next refusal starts over, and is said)
      refusing = null;
      setSetting(h.where, `enabled.${CI}`, 'off', {by: 'cli'});
      await until(() => h.asks('unload', CI) === 1);
      refusing = {file, code: 'EBUSY', reads: 0};
      edit('weekly');
      await until(() => h.retries.length === 9);
      assert.strictEqual(h.retries[8].ms, 1000);
      assert.strictEqual(said(), 2, h.s.f.err.slice(-1500));
    } finally { h.s.end(); await h.s.done; }
  });
}

test('start ended while a retry waits: nothing read or sent after', async () => {
  const h = await reading();
  let sent;
  try {
    refusing = {file: 'modules.json', code: 'EBUSY', reads: 0};
    await CHANGES['a pack removed'].act(h);
    await until(() => h.retries.length === 1);
  } finally { h.s.end(); await h.s.done; sent = h.s.requests.length; }
  const reads = refusing.reads;
  h.retries[0].fn();
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(refusing.reads, reads);
  assert.strictEqual(h.s.requests.length, sent);
  assert.strictEqual(h.retries.length, 1);
});

test('modules.json read and not a record: said, never read again on its own', async () => {
  const h = await reading();
  try {
    fs.writeFileSync(h.where.modulesRecord, '{}\n');
    await until(() => h.s.f.err.includes('is not a ch-local record'));
    assert.strictEqual(h.retries.length, 0);
  } finally { h.s.end(); await h.s.done; }
});

test('a rollback\'s journal there: said only if it is still there at the next try; gone, the change is applied', async () => {
  const h = await reading();
  const said = () => (h.s.f.err.match(/a rollback was interrupted/g) || []).length;
  try {
    fs.writeFileSync(h.where.journal, '{}\n');
    fs.writeFileSync(h.where.settings, JSON.stringify({version: 1, values: {[`enabled.${CI}`]: false}}));
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    assert.deepStrictEqual([said(), h.asks('unload', CI)], [0, 0]);
    h.retries[0].fn();
    await until(() => h.retries.length === 2);
    assert.deepStrictEqual([said(), h.retries[1].ms], [1, 2000]);
    h.retries[1].fn();
    await until(() => h.retries.length === 3);
    assert.strictEqual(said(), 1);
    fs.rmSync(h.where.journal);
    h.retries[2].fn();
    await until(() => h.asks('unload', CI) === 1);
  } finally { h.s.end(); await h.s.done; }
});

test('a rollback\'s journal gone by the next try: nothing said of it', async () => {
  const h = await reading();
  try {
    fs.writeFileSync(h.where.journal, '{}\n');
    fs.writeFileSync(h.where.settings, JSON.stringify({version: 1, values: {[`enabled.${CI}`]: false}}));
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    fs.rmSync(h.where.journal);
    h.retries[0].fn();
    await until(() => h.asks('unload', CI) === 1);
    assert.ok(!/rollback/.test(h.s.f.err), h.s.f.err);
  } finally { h.s.end(); await h.s.done; }
});

for (const shared of [false, true]) {
  for (const what of ['modules.json', 'a rollback\'s journal']) {
    test(`${what} in the way of three tries in a row: the sessions are told, once until it is out of it (${shared ? 'shared' : 'a runtime of its own'})`, async () => {
      const h = await reading({shared});
      const command = (c) => `\`${chLocal(h.where, c)}\``;
      const TEXT = what === 'modules.json' ? `ch-local can't read its records: changes may not apply here yet. It keeps trying; to be sure, ${shared ? `run ${command('restart')}` : 'restart this client'}.`
        : `a rollback is not finished, so changes are not applied here yet: if it was interrupted, run ${command('rollback')} again to finish it`;
      const told = () => notices(h.s).filter(([m, t]) => m === null && sentAs(t, TEXT)).length;
      let secs = 10;
      const edit = () => fs.writeFileSync(h.where.settings, JSON.stringify({version: 1, values: {requestTimeout: (secs += 1) * 1000}}));
      const applied = () => h.s.requests.some((m) => m.type === 'set' && m.name === 'requestTimeout' && m.value === secs);
      const block = () => { if (what === 'modules.json') refusing = {file: what, code: 'EBUSY', reads: 0}; else fs.writeFileSync(h.where.journal, '{}\n'); };
      const unblock = () => { refusing = null; fs.rmSync(h.where.journal, {force: true}); };
      const fail = async () => { const n = h.retries.length; h.retries[n - 1].fn(); await until(() => h.retries.length === n + 1); };
      try {
        for (const round of [1, 2]) {
          block();
          const before = h.retries.length;
          edit();
          await until(() => h.retries.length === before + 1);
          await pollGoneBy();
          await fail();
          await fail();
          assert.strictEqual(told(), round - 1, JSON.stringify(notices(h.s)));
          await fail();
          await until(() => told() === round);
          await fail();
          assert.strictEqual(told(), round, JSON.stringify(notices(h.s)));
          unblock();
          h.retries[h.retries.length - 1].fn();
          await until(applied);
        }
      } finally { h.s.end(); await h.s.done; }
    });
  }
}

test('a try that reads one file and not another is a failed one too: the sessions are told at the third', async () => {
  const h = await reading();
  const told = () => notices(h.s).filter(([, t]) => /can't read its records/.test(t)).length;
  try {
    refusing = {file: ['settings.json', 'own.json'], code: 'EBUSY', reads: 0};
    fs.writeFileSync(h.where.ownRecord, JSON.stringify({v: 1, modules: {}}));
    setSetting(h.where, 'upgradeCheck', 'weekly', {by: 'cli'});
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    refusing.file = 'own.json';
    for (const n of [0, 1]) { h.retries[n].fn(); await until(() => h.retries.length === n + 2); }
    assert.deepStrictEqual([told(), h.retries.map((x) => x.ms)], [0, [1000, 2000, 4000]]);
    h.retries[2].fn();
    await until(() => told() === 1);
  } finally { h.s.end(); await h.s.done; }
});

test('told of a rollback that isn\'t finished; its journal gone, settings.json still not read: told of that too', async () => {
  const h = await reading();
  const told = (re) => notices(h.s).filter(([, t]) => re.test(t)).length;
  const tries = async (k) => { for (let i = 0; i < k; i++) { const n = h.retries.length; h.retries[n - 1].fn(); await until(() => h.retries.length > n); } };
  try {
    refusing = {file: 'settings.json', code: 'EBUSY', reads: 0};
    setSetting(h.where, 'upgradeCheck', 'weekly', {by: 'cli'});
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    // (seen by the apply a change makes: a try looks only at what wasn't read)
    fs.writeFileSync(h.where.journal, '{}\n');
    setSetting(h.where, 'upgradeCheck', 'daily', {by: 'cli'});
    await until(() => h.retries.length === 2);
    await pollGoneBy();
    await tries(4);
    await until(() => told(/a rollback is not finished/) === 1);
    assert.strictEqual(told(/can't read its records/), 0);
    fs.rmSync(h.where.journal);
    await tries(2);
    await until(() => told(/can't read its records/) === 1);
    assert.strictEqual(told(/a rollback is not finished/), 1);
  } finally { h.s.end(); await h.s.done; }
});

test('told that its records can\'t be read, then another file that starts to fail: not told again until all were read', async () => {
  const h = await reading();
  const told = () => notices(h.s).filter(([, t]) => /can't read its records/.test(t)).length;
  const tries = async (k) => { for (let i = 0; i < k; i++) { const n = h.retries.length; h.retries[n - 1].fn(); await until(() => h.retries.length > n); } };
  const start = async (v) => { const n = h.retries.length; setSetting(h.where, 'upgradeCheck', v, {by: 'cli'}); await until(() => h.retries.length > n); await pollGoneBy(); };
  try {
    refusing = {file: ['settings.json'], code: 'EBUSY', reads: 0};
    await start('weekly');
    await tries(3);
    await until(() => told() === 1);
    refusing.file = ['settings.json', 'own.json'];
    const n = h.retries.length;
    fs.writeFileSync(h.where.ownRecord, JSON.stringify({v: 1, modules: {}}));
    await until(() => h.retries.length > n);
    await pollGoneBy();
    await tries(4);
    assert.strictEqual(told(), 1, JSON.stringify(notices(h.s)));
    refusing = null;
    h.retries.at(-1).fn();
    await new Promise((r) => setTimeout(r, 500));
    refusing = {file: ['settings.json'], code: 'EBUSY', reads: 0};
    await start('daily');
    await tries(3);
    await until(() => told() === 2);
  } finally { h.s.end(); await h.s.done; }
});

test('a try that reads none of the files sends nothing: a load the runtime refused is not sent again by it', async () => {
  const h = await reading({answer: (m) => (m.type === 'load' && named(m) === OTHER ? {ok: false, code: 'LOAD_FAILED', message: 'refused by the test'} : {ok: true})});
  try {
    await CHANGES['a pack added'].act(h);
    await until(() => h.asks('load', OTHER) > 0);
    refusing = {file: 'settings.json', code: 'EBUSY', reads: 0};
    setSetting(h.where, 'upgradeCheck', 'weekly', {by: 'cli'});
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    const sent = h.s.requests.filter((m) => m.type !== 'notice').length;
    for (const n of [0, 1, 2]) { h.retries[n].fn(); await until(() => h.retries.length === n + 2); }
    assert.strictEqual(h.s.requests.filter((m) => m.type !== 'notice').length, sent);
  } finally { h.s.end(); await h.s.done; }
});

// own.json: an own module placed and added before the start, with a key of its own
const ORIGIN = 'https://api.mine.example';
const HELD = {held: require('./store-helpers').FIXTURE_HELD};
const ownWithKey = (home) => {
  const a = placeOwn(home, 'my-tool', {remotes: [{name: 'mine', transport: 'streamable-http', url: `${ORIGIN}/mcp/`, credential: {env: 'MY_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['search']}]});
  require('../lib/credential-store').bind(home, 'my-tool', 'MY_TOKEN', {origin: ORIGIN, source: 'stored', value: STORED}, HELD);
  writeOwnRecord(a.where, {v: 1, modules: {'my-tool': a.entry}});
  return a;
};
test('own.json that can\'t be read: the own modules are unloaded, and loaded again by its own retry once it can', {skip: OWN_SKIP}, async () => {
  const h = await reading({beforeStart: ownWithKey});
  const said = () => (h.s.f.err.match(/your own modules are not loaded/g) || []).length;
  const again = (n) => ownAsks(h.s).filter((m) => m.type === 'load').length === n;
  try {
    for (const round of [1, 2]) {
      const before = h.retries.length;
      refusing = {file: 'own.json', code: 'EBUSY', reads: 0};
      setSetting(h.where, 'upgradeCheck', round === 1 ? 'weekly' : 'daily', {by: 'cli'});
      await until(() => ownAsks(h.s).filter((m) => m.type === 'unload').length === round && h.retries.length === before + 1);
      await pollGoneBy();
      assert.deepStrictEqual([said(), again(round - 1)], [round, true]);
      refusing = null;
      h.retries[before].fn();
      await until(() => again(round));
    }
  } finally { h.s.end(); await h.s.done; }
});

test('an own module\'s key removed: the module is unloaded, by the apply\'s one read of own.json', {skip: OWN_SKIP}, async () => {
  const h = await reading({beforeStart: ownWithKey});
  try {
    refusing = {file: 'own.json', code: 'EBUSY', reads: 0, from: /[\\/]lib[\\/]module-credentials\.js/};
    require('../lib/credential-store').unbind(h.s.home, 'my-tool', HELD);
    await until(() => ownAsks(h.s).some((m) => m.type === 'unload'));
  } finally { h.s.end(); await h.s.done; }
});

test('a file that starts to fail while another does: from a second again, the waiting try replaced', async () => {
  const h = await reading();
  try {
    refusing = {file: 'settings.json', code: 'EBUSY', reads: 0};
    setSetting(h.where, 'upgradeCheck', 'weekly', {by: 'cli'});
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    for (const n of [0, 1]) { h.retries[n].fn(); await until(() => h.retries.length === n + 2); }
    refusing.file = ['settings.json', 'own.json'];
    fs.writeFileSync(h.where.ownRecord, JSON.stringify({v: 1, modules: {}}));
    await until(() => h.retries.length === 4);
    assert.deepStrictEqual(h.retries.map((x) => x.ms), [1000, 2000, 4000, 1000]);
  } finally { h.s.end(); await h.s.done; }
});

test('a rollback\'s journal gone, then modules.json that can\'t be read: that is said, and nothing of the rollback', async () => {
  const h = await reading();
  try {
    fs.writeFileSync(h.where.journal, '{}\n');
    setSetting(h.where, 'upgradeCheck', 'weekly', {by: 'cli'});
    await until(() => h.retries.length === 1);
    await pollGoneBy();
    refusing = {file: 'modules.json', code: 'EBUSY', reads: 0};
    fs.rmSync(h.where.journal);
    for (let i = 0; i < 4; i++) { const n = h.retries.length; h.retries[n - 1].fn(); await until(() => h.retries.length > n); await new Promise((r) => setTimeout(r, 50)); }
    assert.match(h.s.f.err, /the home cannot be read \(.*modules\.json/);
    assert.ok(!/rollback/.test(h.s.f.err), h.s.f.err);
  } finally { h.s.end(); await h.s.done; }
});

test('a load that waits for run.json while settings.json can\'t be read: sent once run.json can be written', async (t) => {
  const h = await reading();
  const rename = fs.renameSync;
  let full = true;
  t.mock.method(fs, 'renameSync', (from, to) => { if (full && path.basename(to) === 'run.json') throw Object.assign(new Error('ENOSPC'), {code: 'ENOSPC'}); return rename(from, to); });
  try {
    await CHANGES['a pack added'].act(h);
    await until(() => h.s.f.err.includes('ch-pack-other: the change is not applied here yet'));
    refusing = {file: 'settings.json', code: 'EBUSY', reads: 0};
    const before = h.retries.length;
    fs.writeFileSync(h.where.settings, JSON.stringify({version: 1, values: {}}));
    await until(() => refusing.reads > 0 && h.retries.length > before);
    await pollGoneBy();
    assert.strictEqual(h.asks('load', OTHER), 0);
    full = false;
    h.retries[h.retries.length - 1].fn();
    await until(() => h.asks('load', OTHER) === 1);
  } finally { h.s.end(); await h.s.done; }
});

for (const file of ['own.json', 'credentials.json']) {
  test(`homeSeen while ${file} can't be read: the home before it, until it is read`, {skip: OWN_SKIP}, async () => {
    const s = await running({beforeStart: ownWithKey});
    const where = layout({COUNTINGHOUSE_HOME: s.home});
    const seen = () => JSON.parse(realRead(path.join(s.runDir(), 'run.json'), 'utf8')).homeSeen;
    const now = () => { try { assert.deepStrictEqual(seen(), homeStamps(where)); return true; } catch (err) { return false; } };
    try {
      await until(now);
      const before = seen();
      refusing = {file, code: 'EBUSY', reads: 0};
      setSetting(where, 'upgradeCheck', 'weekly', {by: 'cli'});
      await until(() => refusing.reads > 0);
      await pollGoneBy();
      assert.deepStrictEqual(seen(), before);
      refusing = null;
      await until(now, 20000);
    } finally { s.end(); await s.done; }
  });
}
