'use strict';
require('./tmp-dirs');
// A pack's required settings at setup: after the keys, each setting one of
// the pack's modules declares `required: true` and has no value for is asked
// at a terminal, through `settings set`'s own path (the runtime's reader
// checks it; a setting that asks before a change still asks); off a
// terminal it is named, with the command that sets it. A value stored, a
// setting not required and one the operator's ceiling fixes are not asked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {install} = require('../lib/install');
const {addPack} = require('../lib/packs-command');
const {fakeIo, tmp} = require('./fake-io');
const {release, npm} = require('./install-helpers');
const {writeRuntime} = require('./module-settings-reader');

const SCENARIO = '@countinghouse/ch-pack-ci-failure-triage';
const OTHER = '@countinghouse/ch-pack-other';
const SETTINGS = {
  org: {type: 'string', maxLength: 16, required: true, title: 'Organization', description: 'The slug of the organization to read.'},
  units: {type: 'enum', values: ['metric', 'imperial'], default: 'metric', title: 'Units'},
  note: {type: 'string', maxLength: 200, title: 'Note'}
};
const CONFIRMED = {team: {type: 'string', maxLength: 16, required: true, confirm: true, title: 'Team key', description: 'The team to file into.'}};

// the runtime npm installs into the app, with its reader (and, given, the
// operator's ceiling), as an installed runtime holds them
const npmWithRuntime = (ceiling = null) => {
  const inner = npm();
  return (cmd, args, opts) => {
    const out = inner(cmd, args, opts);
    if (args.includes('ci')) writeRuntime(path.join(opts.cwd, 'node_modules', 'countinghouse', 'lib'), {ceiling});
    return out;
  };
};
// the person at setup (answers: what each question gets, in order)
const person = (home, {interactive = true, answers = [], ceiling = null} = {}) => {
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: npmWithRuntime(ceiling)}), {interactive});
  const left = [...answers];
  io.asked = [];
  io.ask = async (q) => { io.asked.push(q); return left.length > 0 ? left.shift() : ''; };
  return io;
};
const releaseWith = (settings, other = null) => release({extra: {
  [SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact'], settings}},
  ...(other != null ? {[OTHER]: {countinghouse: {role: 'scenario', calls: ['ch-step-redact/redactService.redact'], settings: other}}} : {})
}});
const fileValues = (home) => (fs.existsSync(path.join(home, 'settings.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).values : {});
const STORED = (s, m = SCENARIO) => `module.${m}.${s}`;
const LATER = (s, m = 'ch-pack-ci-failure-triage') => new RegExp(`^${s} for ${m} is not set; set it later in your own terminal with \`[^\`]* settings set ${m}\\.${s}\`$`, 'm');
const NEEDS = (s, m = 'ch-pack-ci-failure-triage') => new RegExp(`^${m} needs ${s}: in your own terminal run \`[^\`]* settings set ${m}\\.${s}\`$`, 'm');
const asksFor = (io, s) => io.asked.filter((q) => q.startsWith(`${s} for `));

test('install --pack at a terminal asks each required setting left unset, with its description, and stores the answer as settings set does', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  const io = person(home, {answers: ['acme-example']});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.match(io.err, /^ch-pack-ci-failure-triage's org: The slug of the organization to read\.$/m);
  assert.deepStrictEqual(asksFor(io, 'org'), ['org for ch-pack-ci-failure-triage (text of at most 16 characters): ']);
  assert.strictEqual(fileValues(home)[STORED('org')], 'acme-example');
  // a setting that is not required, set or not, is never asked
  assert.deepStrictEqual(io.asked.filter((q) => /^(units|note) for /.test(q)), []);
  assert.doesNotMatch(io.err, LATER('org'));
});

test('an empty answer stores nothing and says how to set it later; a value the reader refuses is said, then the same line', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  const empty = person(home, {answers: ['']});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, empty, r.allow), 0, empty.err);
  assert.strictEqual(asksFor(empty, 'org').length, 1);
  assert.match(empty.err, LATER('org'));
  assert.strictEqual(fileValues(home)[STORED('org')], undefined);
  // the reader's refusal (too long for maxLength 16), then the line; nothing stored
  const home2 = tmp('ch-home-');
  const refused = person(home2, {answers: ['an-organization-slug-too-long']});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, refused, r.allow), 0, refused.err);
  assert.match(refused.err, /^ch-local: org is text of at most 16 characters[^\n]*\n[^\n]*org for ch-pack-ci-failure-triage is not set; set it later/m);
  assert.strictEqual(fileValues(home2)[STORED('org')], undefined);
});

test('off a terminal nothing is asked: each required setting left unset is named with the command that sets it', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  const io = person(home, {interactive: false});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.deepStrictEqual(io.asked, []);
  assert.match(io.err, NEEDS('org'));
  assert.doesNotMatch(io.err, /needs (units|note):/);
  assert.strictEqual(fileValues(home)[STORED('org')], undefined);
});

test('a required setting with a value stored, or fixed by the operator\'s ceiling, is not asked', async (t) => {
  t.after(() => require('../lib/ceiling').resetForTests());
  const r = releaseWith(SETTINGS);
  // stored before the pack is installed again
  const home = tmp('ch-home-');
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {answers: ['acme-example']}), r.allow), 0);
  const again = person(home, {answers: ['other-example']});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, again, r.allow), 0, again.err);
  assert.deepStrictEqual(asksFor(again, 'org'), []);
  assert.doesNotMatch(again.err, /org for ch-pack-ci-failure-triage is not set|needs org:/);
  assert.strictEqual(fileValues(home)[STORED('org')], 'acme-example');
  // fixed by the operator: neither asked nor named
  const ceiling = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], moduleSettings: {conversation: true, byModule: {[SCENARIO]: {org: {fixed: 'acme-example'}}}}}};
  const home2 = tmp('ch-home-');
  const fixed = person(home2, {ceiling});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, fixed, r.allow), 0, fixed.err);
  assert.deepStrictEqual(asksFor(fixed, 'org'), []);
  assert.doesNotMatch(fixed.err, /org for ch-pack-ci-failure-triage|needs org:/);
});

test('a required setting that asks before a change still asks: declined, nothing is stored and the later line is said', async () => {
  const r = releaseWith({...SETTINGS, ...CONFIRMED});
  const home = tmp('ch-home-');
  const io = person(home, {answers: ['acme-example', 'OPS', 'n']});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.strictEqual(fileValues(home)[STORED('org')], 'acme-example');
  assert.strictEqual(asksFor(io, 'team').length, 1);
  assert.strictEqual(io.asked.filter((q) => /^Change team for ch-pack-ci-failure-triage|team for ch-pack-ci-failure-triage from /.test(q) || /\[y\/N\] $/.test(q)).length, 1);
  assert.strictEqual(fileValues(home)[STORED('team')], undefined);
  assert.match(io.err, LATER('team'));
});

test('add-pack asks the added pack\'s required settings left unset, and only its own', async () => {
  const r = releaseWith(SETTINGS, CONFIRMED);
  const home = tmp('ch-home-');
  // the first pack, its org given
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {answers: ['acme-example']}), r.allow), 0);
  const io = person(home, {answers: ['OPS', 'y']});
  assert.strictEqual(await addPack({pack: 'other', from: r.from}, io, r.allow), 0, io.err);
  assert.match(io.err, /^ch-pack-other's team: The team to file into\.$/m);
  assert.strictEqual(asksFor(io, 'team').length, 1);
  assert.deepStrictEqual(asksFor(io, 'org'), []);
  assert.strictEqual(fileValues(home)[STORED('team', OTHER)], 'OPS');
});

test('a ceiling that cannot be trusted changes no setting: each required setting is named, not asked', async (t) => {
  t.after(() => require('../lib/ceiling').resetForTests());
  const r = releaseWith(SETTINGS);
  const home = tmp('ch-home-');
  const io = person(home, {answers: ['acme-example'], ceiling: {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'the file is not owned by root'}});
  const code = await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow);
  assert.strictEqual(code, 0, io.err);
  assert.deepStrictEqual(asksFor(io, 'org'), []);
  assert.match(io.err, NEEDS('org'));
  assert.strictEqual(fileValues(home)[STORED('org')], undefined);
});

test('a question that fails at the terminal ends no setup: the setting is said as not set, and the next is still asked', async () => {
  const r = releaseWith({...SETTINGS, ...CONFIRMED});
  const home = tmp('ch-home-');
  const io = person(home);
  let n = 0;
  io.ask = async (q) => { io.asked.push(q); n += 1; if (n === 1) throw new Error('the terminal went away'); return n === 2 ? 'OPS' : 'y'; };
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  assert.match(io.err, LATER('org'));
  assert.strictEqual(asksFor(io, 'team').length, 1);
  assert.strictEqual(fileValues(home)[STORED('team')], 'OPS');
});
