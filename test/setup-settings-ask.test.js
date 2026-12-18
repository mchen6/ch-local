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

// status, at the user's own terminal, names each required setting the pack's closure leaves unset (the pack's own, or
// a part's), with the command that sets it, in place of "on": the runtime refuses the pack's calls until it is set
const {status} = require('../lib/packs-command');
const {chLocal} = require('../lib/command-line');
const {layout} = require('../lib/home');
const githubKey = (home) => require('../lib/credential-store').bind(home, '@countinghouse/ch-access-github', 'GITHUB_TOKEN',
  {origin: 'https://api.githubcopilot.com', source: 'stored', value: 'test-stored-value-1'}, {held: require('./store-helpers').FIXTURE_HELD});
const packLine = (out) => (out.split('\n').find((l) => /^  ch-pack-ci-failure-triage \S+ +/.test(l)) || '').replace(/^ +\S+ \S+ +/, '');
const statusLine = async (home, r) => {
  const io = Object.assign(person(home, {interactive: false}), {release: r.allow});
  assert.strictEqual(await status({}, io), 0, io.err);
  return packLine(io.out);
};
const setCmd = (home, name) => chLocal(layout({COUNTINGHOUSE_HOME: home}), `settings set ${name}`);

test('status names a required setting of the pack left unset, with the command that sets it, in place of on', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {interactive: false}), r.allow), 0);
  githubKey(home);
  assert.strictEqual(await statusLine(home, r),
    `not ready: needs ch-pack-ci-failure-triage.org (run \`${setCmd(home, 'ch-pack-ci-failure-triage.org')}\` in your own terminal); tools: ci_failure_triage`);
});

test('status names a part\'s required setting left unset on its pack\'s line, and each one when there are two', async () => {
  const home = tmp('ch-home-');
  const r = release({extra: {
    [SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact'], settings: SETTINGS}},
    '@countinghouse/ch-step-redact': {countinghouse: {role: 'part', settings: {team: {type: 'string', maxLength: 16, required: true, title: 'Team key'}}}}
  }});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {interactive: false}), r.allow), 0);
  githubKey(home);
  assert.strictEqual(await statusLine(home, r),
    `not ready: needs ch-pack-ci-failure-triage.org and ch-step-redact.team (run \`${setCmd(home, 'ch-pack-ci-failure-triage.org')}\` and \`${setCmd(home, 'ch-step-redact.team')}\` in your own terminal); tools: ci_failure_triage`);
});

test('status says on once every required setting is set, and says nothing of one that isn\'t required', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {answers: ['acme-example']}), r.allow), 0);
  githubKey(home);
  assert.strictEqual(fileValues(home)[STORED('org')], 'acme-example');
  assert.strictEqual(await statusLine(home, r), 'on; tools: ci_failure_triage');
});

// (fail closed: a closure that declares settings the installed countinghouse can't check is never "on")
test('status never says on when a pack\'s settings can\'t be checked: it says why, and a pack that declares none stays on', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  // (a runtime with no settings reader: the npm stub alone)
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}, exec: require('./install-helpers').npm()}), {interactive: false});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, io, r.allow), 0, io.err);
  githubKey(home);
  const again = chLocal(layout({COUNTINGHOUSE_HOME: home}), 'install');
  assert.strictEqual(await statusLine(home, r),
    `settings not checked: the installed countinghouse can't check a module's settings, so nothing is known about them; install ch-local again to repair it (\`${again}\`); tools: ci_failure_triage`);
  // (the same home, no module declaring a setting: nothing to check, on)
  const plain = tmp('ch-home-');
  const r2 = release();
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: plain}, exec: require('./install-helpers').npm()}), {interactive: false}), r2.allow), 0);
  githubKey(plain);
  assert.strictEqual(await statusLine(plain, r2), 'on; tools: ci_failure_triage');
});

// (in effect, as the runtime decides it: countinghouse's effective and unsetRequired, through the installed reader)
const writeStored = (home, values) => {
  const file = path.join(home, 'settings.json');
  const now = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {version: 1, values: {}};
  fs.writeFileSync(file, JSON.stringify({version: 1, values: {...now.values, ...values}}, null, 2) + '\n');
};
test('status takes a setting as the runtime does: a stored empty text, or a value the module no longer accepts, is none; a valid default is one', async () => {
  const MODES = {mode: {type: 'enum', values: ['fast', 'slow'], required: true, title: 'Mode'}};
  // a stored empty text: unset
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {interactive: false}), r.allow), 0);
  githubKey(home);
  writeStored(home, {[STORED('org')]: ''});
  assert.match(await statusLine(home, r), /^not ready: needs ch-pack-ci-failure-triage\.org \(run /);
  // a stored value the declaration no longer allows: unset
  const home2 = tmp('ch-home-');
  const r2 = releaseWith(MODES);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r2.from}, person(home2, {interactive: false}), r2.allow), 0);
  githubKey(home2);
  writeStored(home2, {[STORED('mode')]: 'medium'});
  assert.match(await statusLine(home2, r2), /^not ready: needs ch-pack-ci-failure-triage\.mode \(run /);
  // a valid default, nothing stored: in effect, on (and install asks nothing of it)
  const home3 = tmp('ch-home-');
  const r3 = releaseWith({mode: {...MODES.mode, default: 'fast'}});
  const io3 = person(home3, {interactive: true});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r3.from}, io3, r3.allow), 0, io3.err);
  assert.deepStrictEqual(asksFor(io3, 'mode'), []);
  githubKey(home3);
  assert.strictEqual(await statusLine(home3, r3), 'on; tools: ci_failure_triage');
});

test('status: a required setting the operator\'s ceiling fixes to no value is not ready, and no command is offered for it', async (t) => {
  t.after(() => require('../lib/ceiling').resetForTests());
  const ceiling = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], moduleSettings: {conversation: true, byModule: {[SCENARIO]: {org: {fixed: ''}}}}}};
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {interactive: false, ceiling}), r.allow), 0);
  githubKey(home);
  assert.strictEqual(await statusLine(home, r), 'not ready: the operator\'s ceiling leaves ch-pack-ci-failure-triage.org with no value; tools: ci_failure_triage');
});

test('status: a ceiling that fixes a setting the module doesn\'t declare is the runtime\'s refusal, never on', async (t) => {
  t.after(() => require('../lib/ceiling').resetForTests());
  const ceiling = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], moduleSettings: {conversation: true, byModule: {[SCENARIO]: {oldName: {fixed: 'a'}}}}}};
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {answers: ['acme-example'], ceiling}), r.allow), 0);
  githubKey(home);
  assert.match(await statusLine(home, r), /^not ready: the runtime refuses ch-pack-ci-failure-triage's settings \(the operator's ceiling fixes a setting this version does not declare\); tools: ci_failure_triage$/);
});

test('status checks a setting against the net a start grants: none under enforce, the declared one under audit', async () => {
  const HOST = {host: {type: 'string', format: 'hostname', maxLength: 64, required: true, title: 'Host'}};
  const home = tmp('ch-home-');
  const r = release({extra: {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact'], settings: HOST, permissions: {net: [{host: 'api.example.invalid'}]}}}}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {interactive: false}), r.allow), 0);
  githubKey(home);
  writeStored(home, {[STORED('host')]: 'api.example.invalid'});
  // (enforce, the default: a start passes no module policy, so no net is granted, and the runtime takes it as unset)
  assert.match(await statusLine(home, r), /^not ready: needs ch-pack-ci-failure-triage\.host \(run /);
  writeStored(home, {moduleSandbox: 'audit'});
  assert.strictEqual(await statusLine(home, r), 'on; tools: ci_failure_triage');
});

test('install asks a required setting stored as an empty text again, as the runtime takes it as unset', async () => {
  const home = tmp('ch-home-');
  const r = releaseWith(SETTINGS);
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {answers: ['acme-example']}), r.allow), 0);
  writeStored(home, {[STORED('org')]: ''});
  const again = person(home, {answers: ['other-example']});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, again, r.allow), 0, again.err);
  assert.strictEqual(asksFor(again, 'org').length, 1);
  assert.strictEqual(fileValues(home)[STORED('org')], 'other-example');
});

test('status takes the sandbox a start runs with: audit stored under a ceiling that forbids it is enforce, so a hostname setting has no net', async (t) => {
  t.after(() => require('../lib/ceiling').resetForTests());
  const HOST = {host: {type: 'string', format: 'hostname', maxLength: 64, required: true, title: 'Host'}};
  const ceiling = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: ['moduleSandbox'], moduleSettings: {conversation: true, byModule: {}}}};
  const home = tmp('ch-home-');
  const r = release({extra: {[SCENARIO]: {countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns', 'ch-step-redact/redactService.redact'], settings: HOST, permissions: {net: [{host: 'api.example.invalid'}]}}}}});
  assert.strictEqual(await install({pack: 'ci-failure-triage', from: r.from}, person(home, {interactive: false, ceiling}), r.allow), 0);
  githubKey(home);
  writeStored(home, {[STORED('host')]: 'api.example.invalid', moduleSandbox: 'audit'});
  assert.match(await statusLine(home, r), /^not ready: needs ch-pack-ci-failure-triage\.host \(run /);
});
