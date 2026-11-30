'use strict';
require('./tmp-dirs');
// Optional calls (pack 2's design, the Reviewer's rulings, business's words, 11-30): a pack whose part it calls only
// optionally has no credential starts with that part loaded (the runtime disables its remote) and tells, once, what it
// loses and the command that adds one; a credential set but refused still keeps the pack out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {start} = require('../lib/start');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm, record} = require('./install-helpers');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');

const SCENARIO = '@countinghouse/ch-pack-ci-failure-triage';

async function optionalHome() {
  const home = tmp('ch-home-');
  const r = release();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npm()}), r.allow), 0);
  const where = layout({COUNTINGHOUSE_HOME: home});
  const dir = require('../lib/store-paths').versionDir(where, SCENARIO, record(home).modules[SCENARIO].version);
  const pj = path.join(dir, 'package.json');
  const mode = fs.statSync(pj).mode;
  fs.chmodSync(dir, 0o755); fs.chmodSync(pj, 0o644);
  const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
  const toGithub = pkg.countinghouse.calls.filter((c) => c.startsWith('ch-access-github/'));
  fs.writeFileSync(pj, JSON.stringify({...pkg, countinghouse: {...pkg.countinghouse, optionalCalls: toGithub, optionalWithout: {'ch-access-github': 'no run is read'}}}));
  fs.chmodSync(pj, mode);
  return {home, where};
}

async function startOnce(home) {
  const f = fakeIo({env: {COUNTINGHOUSE_HOME: home}, homedir: '/nowhere'});
  Object.assign(f, {pid: 4242, hostname: 'box-1', cwd: home, alive: () => true, trapSignals: () => () => {}, exit: () => {}});
  let args = null;
  let end = null;
  f.spawn = (c, a) => { args = a; return {kill: () => {}, exited: new Promise((resolve) => { end = resolve; }), send: () => {}, onMessage: (fn) => setImmediate(() => fn({type: 'ready'}))}; };
  const done = start({passThrough: []}, f);
  for (let i = 0; end == null && i < 500; i++) await new Promise((res) => setTimeout(res, 10));
  if (end != null) end(0);
  await done;
  return {args, err: f.err};
}

test('start: a pack whose optional part has no credential starts with the part, telling what it loses, once', async () => {
  const {home, where} = await optionalHome();
  const {args, err} = await startOnce(home);
  assert.ok(args != null, `started: ${err}`);
  const line = `ch-pack-ci-failure-triage: on; its optional part ch-access-github has no credential, so no run is read: \`${chLocal(where, 'credentials add ch-access-github')}\` adds one`;
  assert.strictEqual(err.split(line).length - 1, 1, err);
  // (the part is loaded with the pack: its directory is among the parts the runtime is given)
  assert.ok(args.some((a, i) => args[i - 1] === '--partDir' && a.includes('ch-access-github')), JSON.stringify(args.filter((a, i) => args[i - 1] === '--partDir')));
});
