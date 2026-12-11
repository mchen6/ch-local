'use strict';
require('./tmp-dirs');
// lib/release-pins.json and lib/release-pins.js (docs/development/
// auto-upgrade.md, "The trust chain", step 5): what a release pins, as data,
// never code. The pins (each with its identity), the runtime lockfile, the
// packs' modules, and each module's description (its credential, calls and
// confirm settings: version 2, #413 section 9.3), the origins derived. A new
// release's file is parsed from the verified bytes in memory; what it adds
// that the user must agree to is listed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {parseReleasePins, additions} = require('../lib/release-pins');

// the shipped file itself, as lib/allowlist.js reads it; and the base a test builds its own release on (test/release-base.js:
// what only a release writes cleared, so the cases hold on main and in the release commit alike)
const shippedFile = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'), 'utf8'));
const shipped = require('./release-base').releaseBase;
const SHA = `sha512-${'A'.repeat(86)}==`;
const pin = (v = '1.2.3') => ({version: v, integrity: SHA, repository: 'mchen6/ch-pack-ci-failure-triage', repositoryId: 1000001, ownerId: 2000002, workflow: '.github/workflows/publish.yml', tag: `v${v}`});
const problemOf = (doc) => parseReleasePins(doc).problem;

test('the shipped file parses (version 2), and lib/allowlist.js reads its packs, descriptions, origins and pins from it, unchanged for its callers', () => {
  const r = parseReleasePins(shippedFile());
  // (and as an upgrade reads it, from its bytes: JSON only, within the size bound)
  assert.strictEqual(parseReleasePins(fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'))).problem, undefined, 'the shipped bytes parse');
  assert.strictEqual(r.problem, undefined, r.problem);
  const {ALLOWLIST, ALLOWED_ORIGINS, originsOf} = require('../lib/allowlist');
  assert.deepStrictEqual(ALLOWLIST.packs, r.pins.packs);
  assert.deepStrictEqual(ALLOWLIST.modules, r.pins.modules);
  assert.deepStrictEqual(ALLOWLIST.runtime, r.pins.runtime);
  assert.deepStrictEqual(ALLOWLIST.pins, r.pins.pins);
  assert.strictEqual(ALLOWLIST.release.version, require('../package.json').version, 'the version is the package\'s');
  // the origins are the descriptions' credentials, each with its variables
  // (fallbackEnv is never described: section 6.1)
  assert.deepStrictEqual(ALLOWED_ORIGINS, originsOf(r.pins.modules));
  assert.deepStrictEqual(ALLOWED_ORIGINS['https://api.githubcopilot.com'], ['GITHUB_TOKEN']);
  assert.ok(Object.isFrozen(ALLOWED_ORIGINS) && Object.isFrozen(ALLOWLIST.packs['ci-failure-triage']), 'read-only');
});

test('self: ch-local\'s own identity, which its provenance must carry (a release cannot pin its own digest)', () => {
  const r = parseReleasePins(shipped());
  assert.deepStrictEqual(r.pins.self, {repository: 'mchen6/ch-local', repositoryId: 1454656051, ownerId: 1168741, workflow: '.github/workflows/publish.yml'});
  for (const mutate of [(d) => { delete d.self; }, (d) => { d.self.repositoryId = '1454656051'; }, (d) => { d.self.tag = 'v1'; }, (d) => { d.self.workflow = 'x'; },
    (d) => { d.pins['@countinghouse/ch-local'] = pin(); }]) {
    const d = shipped();
    mutate(d);
    assert.ok(problemOf(d) != null, String(mutate));
  }
});

test('the runtime lockfile\'s own ch-local entry is this package\'s version, so a release record and the lockfile name one release', () => {
  const own = shippedFile().runtime.lockfile.packages['node_modules/@countinghouse/ch-local'];
  const {version} = require('../package.json');
  assert.strictEqual(own.version, version);
  assert.strictEqual(own.resolved, `file:tarballs/countinghouse-ch-local-${version}.tgz`);
});

test('from bytes, as a new release\'s verified tarball gives them: JSON only, bounded', () => {
  assert.strictEqual(parseReleasePins(Buffer.from(JSON.stringify(shipped()))).problem, undefined);
  assert.match(String(problemOf(Buffer.from('module.exports = {}'))), /not JSON/);
  assert.match(String(problemOf(Buffer.alloc(1024 * 1024 + 1, 0x20))), /over/);
});

test('a pin carries its whole identity, a strict version and a sha512', () => {
  const doc = shipped();
  doc.pins = {'@countinghouse/ch-pack-ci-failure-triage': pin()};
  assert.strictEqual(problemOf(doc), undefined);
  for (const [field, bad] of [['version', '1.2'], ['version', '1.2.3-rc.1'], ['version', '01.2.3'], ['integrity', 'sha1-x'], ['repository', 'nope'], ['repositoryId', '1000001'],
    ['ownerId', 0], ['workflow', 'publish.yml'], ['tag', 'v 1'], ['tag', undefined]]) {
    const d = shipped();
    d.pins = {'@countinghouse/ch-pack-ci-failure-triage': Object.assign(pin(), {[field]: bad})};
    if (bad === undefined) delete d.pins['@countinghouse/ch-pack-ci-failure-triage'][field];
    assert.match(String(problemOf(d)), /pin/, `${field}: ${bad}`);
  }
  // the tag is the version's own: refs/tags/v<version> is the ref provenance holds it to
  const otherTag = shipped();
  otherTag.pins = {'@countinghouse/ch-pack-ci-failure-triage': Object.assign(pin(), {tag: 'v1.2.4'})};
  assert.match(String(problemOf(otherTag)), /tag must be v1\.2\.3/);
  const extra = shipped();
  extra.pins = {'@countinghouse/ch-pack-ci-failure-triage': Object.assign(pin(), {url: 'https://example.invalid/x.tgz'})};
  assert.match(String(problemOf(extra)), /pin/, 'no key beyond the identity');
  const stranger = shipped();
  stranger.pins = {'left-pad': pin()};
  assert.match(String(problemOf(stranger)), /no package of this release/);
});

test('the packs, the module descriptions and the runtime: exact shapes, nothing beyond them', () => {
  const ACCESS = '@countinghouse/ch-access-github';
  const TRIAGE = '@countinghouse/ch-pack-ci-failure-triage';
  const cases = [
    (d) => { d.extra = 1; },
    (d) => { d.v = 1; },
    (d) => { d.packs['ci-failure-triage'].modules = []; },
    (d) => { d.packs['ci-failure-triage'].packages = d.packs['ci-failure-triage'].modules; },
    (d) => { d.packs['ci-failure-triage'].credentials = []; },
    (d) => { d.packs['Bad Name'] = {modules: ['@countinghouse/x']}; },
    (d) => { d.allowedOrigins = {}; },
    (d) => { d.modules[ACCESS].credentials[0].variable = 'not a-variable'; },
    (d) => { d.modules[ACCESS].credentials[0].origin = 'http://api.example.invalid'; },
    (d) => { d.modules[ACCESS].credentials[0].origin = 'https://api.example.invalid/path'; },
    (d) => { d.modules[ACCESS].credentials.push({variable: 'X_TOKEN', origin: 'https://api.example.invalid'}); },
    (d) => { d.modules[ACCESS].extra = 1; },
    (d) => { d.modules['@countinghouse/ch-step-orphan'] = {role: null, credentials: [], calls: [], confirmSettings: {}}; },
    (d) => { delete d.modules[ACCESS]; },
    (d) => { d.modules[TRIAGE].calls.push('@countinghouse/ch-step-elsewhere'); },
    (d) => { d.modules[TRIAGE].confirmSettings = {x: undefined, 'bad name': true}; },
    (d) => { d.runtime.packages = ['countinghouse']; },
    (d) => { d.runtime.lockfile = {lockfileVersion: 2, packages: {}}; },
    (d) => { d.release = {security: 'x'}; }
  ];
  for (const [i, mutate] of cases.entries()) {
    const d = shipped();
    mutate(d);
    assert.ok(problemOf(d) != null, `case ${i}: ${String(mutate)}`);
  }
  // a v1 document is refused with its own line (section 9.3)
  const v1 = shipped();
  v1.v = 1;
  assert.match(String(problemOf(v1)), /version 2|v must be 2|\bv\b/);
});

test('each pack lists every module its own modules call: a call to a module only another pack lists is refused, as a fresh home with that pack alone would lack it', () => {
  const ACCESS = '@countinghouse/ch-access-github';
  const OTHER = '@countinghouse/ch-pack-other';
  const d = shipped();
  d.packs['other-pack'] = {modules: [OTHER]};
  d.modules[OTHER] = {role: 'scenario', credentials: [], calls: [ACCESS], confirmSettings: {}};
  assert.strictEqual(problemOf(d), `release-pins.json: the pack other-pack lists ${OTHER}, which calls ${ACCESS}: the pack must list ${ACCESS} too`);
  // (listed by both packs: one module, installed once)
  d.packs['other-pack'].modules = [ACCESS, OTHER];
  assert.strictEqual(problemOf(d), undefined);
  // (the shipped file and every pack in it: each closed)
  assert.strictEqual(problemOf(shipped()), undefined);
});

test('every module a pack lists is described, so the closure check never passes one over: one left undescribed is refused, in the shipped file and in an upgrade\'s', () => {
  const OTHER = '@countinghouse/ch-pack-other';
  // (a pack whose scenario is left undescribed: its calls would be read nowhere)
  const d = shipped();
  d.packs['other-pack'] = {modules: [OTHER]};
  assert.strictEqual(problemOf(d), `release-pins.json: modules must describe ${OTHER}`);
  // (an upgrade's file is read from its bytes by the same parser: refused the same way)
  assert.strictEqual(parseReleasePins(Buffer.from(JSON.stringify(d))).problem, `release-pins.json: modules must describe ${OTHER}`);
});

test('an optional call is in the closure: a pack whose scenario may call a module (countinghouse.optionalCalls) lists that module too', () => {
  const ACCESS = '@countinghouse/ch-access-github';
  const OTHER = '@countinghouse/ch-pack-other';
  const {describeModule} = require('../lib/describe-module');
  // (the scenario's own manifest, as the runtime takes one: an optional call is in calls too, with what it loses without
  // it; described as the release step describes it, the optional call stays among its calls)
  const friendly = new Map([['ch-access-github', ACCESS], ['ch-pack-other', OTHER]]);
  const manifest = {name: OTHER, countinghouse: {role: 'scenario', calls: ['ch-access-github/githubService.listRuns'],
    optionalCalls: ['ch-access-github/githubService.listRuns'], optionalWithout: {'ch-access-github': 'no run is read'}}};
  const described = describeModule(manifest, friendly);
  assert.deepStrictEqual(described.calls, [ACCESS]);
  const d = shipped();
  d.packs['other-pack'] = {modules: [OTHER]};
  d.modules[OTHER] = described;
  assert.strictEqual(problemOf(d), `release-pins.json: the pack other-pack lists ${OTHER}, which calls ${ACCESS}: the pack must list ${ACCESS} too`);
  d.packs['other-pack'].modules = [ACCESS, OTHER];
  assert.strictEqual(problemOf(d), undefined);
});

test('what a new release adds that needs the user\'s yes, for the installed packs: a module, a credential destination, a new caller of a key, a confirm setting changed', () => {
  const ACCESS = '@countinghouse/ch-access-github';
  const TRIAGE = '@countinghouse/ch-pack-ci-failure-triage';
  const REDACT = '@countinghouse/ch-step-redact';
  const now = parseReleasePins(shipped()).pins;
  assert.deepStrictEqual(additions(now, parseReleasePins(shipped()).pins, ['ci-failure-triage']), []);
  const next = shipped();
  next.packs['ci-failure-triage'].modules.push('@countinghouse/ch-step-new');
  next.modules['@countinghouse/ch-step-new'] = {role: 'part', credentials: [], calls: [ACCESS], confirmSettings: {}};
  next.modules[ACCESS].credentials = [{variable: 'GITHUB_TOKEN', origin: 'https://api.example.invalid'}];
  next.packs['another-pack'] = {modules: ['@countinghouse/ch-pack-another']};
  next.modules['@countinghouse/ch-pack-another'] = {role: 'scenario', credentials: [{variable: 'OTHER_TOKEN', origin: 'https://other.example.invalid'}], calls: [], confirmSettings: {}};
  const parsed = parseReleasePins(next);
  assert.strictEqual(parsed.problem, undefined, parsed.problem);
  const found = additions(now, parsed.pins, ['ci-failure-triage']);
  assert.deepStrictEqual(found.map((x) => [x.kind, x.module]), [
    ['credential', ACCESS],
    ['module', '@countinghouse/ch-step-new'],
    ['keyCaller', '@countinghouse/ch-step-new']
  ]);
  assert.strictEqual(found[0].line, 'ch-access-github\'s key goes to https://api.example.invalid as GITHUB_TOKEN (was https://api.githubcopilot.com as GITHUB_TOKEN)');
  assert.strictEqual(found[2].line, 'ch-step-new now calls ch-access-github, which holds a key');
  assert.ok(!found.some((x) => x.module === '@countinghouse/ch-pack-another'), 'a pack the user has not installed adds nothing to agree to');
  // a confirm setting: its mark gone, or its default changed
  const withConfirm = shipped();
  withConfirm.modules[REDACT].confirmSettings = {strict: true, depth: 3};
  const before = parseReleasePins(withConfirm).pins;
  const changed = shipped();
  changed.modules[REDACT].confirmSettings = {depth: 4};
  const c = additions(before, parseReleasePins(changed).pins, ['ci-failure-triage']);
  assert.deepStrictEqual(c.map((x) => [x.kind, x.setting, x.now]), [['confirm', 'depth', {default: 4}], ['confirm', 'strict', null]]);
  // a part no longer one: those of its settings that need no confirmation
  // could be changed in conversation from then on (the Reviewer's high review of #98, 6)
  assert.strictEqual(now.modules[REDACT].role, 'part', 'the shipped description records the role');
  const promoted = shipped();
  promoted.modules[REDACT].role = 'scenario';
  const r = additions(now, parseReleasePins(promoted).pins, ['ci-failure-triage']);
  assert.deepStrictEqual(r.map((x) => [x.kind, x.module, x.was, x.now]), [['role', REDACT, 'part', 'scenario']]);
  // (a setting marked confirm, or any text setting, needs a confirmation, a
  // terminal's while no client is tested: the line says only what the
  // conversation can change)
  assert.strictEqual(r[0].line, 'ch-step-redact is no longer a part: those of its settings that need no confirmation can now be changed in conversation');
  // anything removed asks nothing
  const fewer = shipped();
  fewer.packs['ci-failure-triage'].modules = fewer.packs['ci-failure-triage'].modules.filter((m) => m !== '@countinghouse/ch-step-dedupe');
  delete fewer.modules['@countinghouse/ch-step-dedupe'];
  // (and its floor, which would otherwise name a module the release lacks)
  delete fewer.floors['@countinghouse/ch-step-dedupe'];
  fewer.modules[TRIAGE].calls = fewer.modules[TRIAGE].calls.filter((m) => m !== '@countinghouse/ch-step-dedupe');
  fewer.modules[ACCESS].credentials = [];
  assert.deepStrictEqual(additions(now, parseReleasePins(fewer).pins, ['ci-failure-triage']), []);
});

// A's shim pins and the Reviewer's ruling: a tag is exactly prefix+version,
// the prefix fixed by the pin's workflow (v for publish.yml, shim-v for
// shim.yml), and a package's kind fixes its workflow
test('the shim section: the six platforms, each package @countinghouse/ch-shim-<platform>, pinned from shim.yml at shim-v<version>', () => {
  const r = parseReleasePins(shipped());
  assert.deepStrictEqual(Object.keys(r.pins.shim.packages).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
  for (const [k, name] of Object.entries(r.pins.shim.packages)) assert.strictEqual(name, `@countinghouse/ch-shim-${k}`);
  const shimPin = (extra = {}) => Object.assign({version: '0.5.0', integrity: SHA, repository: 'mchen6/ch-local', repositoryId: 1454656051, ownerId: 1168741,
    workflow: '.github/workflows/shim.yml', tag: 'shim-v0.5.0'}, extra);
  const ok = shipped();
  ok.pins = {'@countinghouse/ch-shim-linux-x64': shimPin()};
  assert.strictEqual(problemOf(ok), undefined);
  for (const [extra, why] of [[{tag: 'v0.5.0'}, /tag must be shim-v0\.5\.0/], [{workflow: '.github/workflows/publish.yml', tag: 'v0.5.0'}, /from \.github\/workflows\/shim\.yml/],
    [{workflow: '.github/workflows/other.yml'}, /workflow/]]) {
    const d = shipped();
    d.pins = {'@countinghouse/ch-shim-linux-x64': shimPin(extra)};
    assert.match(String(problemOf(d)), why, JSON.stringify(extra));
  }
  // a pack's package is built by publish.yml at v<version>, never shim.yml
  const pack = shipped();
  pack.pins = {'@countinghouse/ch-pack-ci-failure-triage': Object.assign(pin(), {workflow: '.github/workflows/shim.yml', tag: 'shim-v1.2.3'})};
  assert.match(String(problemOf(pack)), /from \.github\/workflows\/publish\.yml/);
  for (const mutate of [(d) => { delete d.shim; }, (d) => { d.shim.packages['freebsd-x64'] = '@countinghouse/ch-shim-freebsd-x64'; },
    (d) => { d.shim.packages['linux-x64'] = '@countinghouse/ch-shim-linux-arm64'; }, (d) => { d.shim.extra = 1; }]) {
    const d = shipped();
    mutate(d);
    assert.ok(problemOf(d) != null, String(mutate));
  }
});

// the review of #42, 5: identity changes to an existing pin or to self block
// an automatic upgrade; a pack the user has not installed is named, never
// blocking (auto never installs it)
test('identityChanges: self, or a pin of the runtime, an installed pack or the shim, changing its repository, IDs or workflow, blocks; another pack\'s is named', () => {
  const {identityChanges} = require('../lib/release-pins');
  const withPins = (edit) => {
    const d = shipped();
    d.packs.other = {modules: ['@countinghouse/ch-pack-other']};
    d.modules['@countinghouse/ch-pack-other'] = {role: 'scenario', credentials: [], calls: [], confirmSettings: {}};
    d.pins = {'@countinghouse/ch-pack-ci-failure-triage': pin(), '@countinghouse/ch-pack-other': Object.assign(pin(), {repository: 'mchen6/ch-pack-other'}), countinghouse: Object.assign(pin('8.0.0'), {repository: 'mchen6/countinghouse'})};
    if (edit) edit(d);
    const r = parseReleasePins(d);
    assert.strictEqual(r.problem, undefined, r.problem);
    return r.pins;
  };
  const now = withPins();
  assert.deepStrictEqual(identityChanges(now, withPins(), ['ci-failure-triage']), {blocking: [], named: []});
  const next = withPins((d) => {
    d.self.repositoryId += 1;
    d.pins.countinghouse.ownerId += 1;
    d.pins['@countinghouse/ch-pack-ci-failure-triage'].repository = 'someone/ch-pack-ci-failure-triage';
    d.pins['@countinghouse/ch-pack-other'].repositoryId += 1;
  });
  const r = identityChanges(now, next, ['ci-failure-triage']);
  assert.deepStrictEqual(r.blocking.sort(), [
    '@countinghouse/ch-pack-ci-failure-triage\'s repository: mchen6/ch-pack-ci-failure-triage -> someone/ch-pack-ci-failure-triage',
    'countinghouse\'s ownerId: 2000002 -> 2000003',
    'self\'s repositoryId: 1454656051 -> 1454656052'
  ].sort());
  assert.deepStrictEqual(r.named, ['@countinghouse/ch-pack-other\'s repositoryId: 1000001 -> 1000002 (the pack other, not installed)']);
});

test('the review of #48: a first pin for a name this install uses (the runtime, an installed pack, the shim) blocks; one for another pack does not', () => {
  const {identityChanges} = require('../lib/release-pins');
  const d = shipped();
  d.packs.other = {modules: ['@countinghouse/ch-pack-other']};
  d.modules['@countinghouse/ch-pack-other'] = {role: 'scenario', credentials: [], calls: [], confirmSettings: {}};
  const now = parseReleasePins(d).pins;
  d.pins = {countinghouse: Object.assign(pin('8.0.0'), {repository: 'mchen6/countinghouse'}), '@countinghouse/ch-pack-other': Object.assign(pin(), {repository: 'mchen6/ch-pack-other'}),
    '@countinghouse/ch-shim-linux-x64': Object.assign(pin(), {repository: 'mchen6/ch-local', workflow: '.github/workflows/shim.yml', tag: `shim-v${pin().version}`})};
  const parsed = parseReleasePins(d);
  assert.strictEqual(parsed.problem, undefined, parsed.problem);
  const r = identityChanges(now, parsed.pins, ['ci-failure-triage']);
  assert.deepStrictEqual(r.blocking.sort(), [
    '@countinghouse/ch-shim-linux-x64: pinned for the first time (mchen6/ch-local, .github/workflows/shim.yml)',
    'countinghouse: pinned for the first time (mchen6/countinghouse, .github/workflows/publish.yml)'
  ]);
  assert.deepStrictEqual(r.named, []);
});

// The reviewer on the redaction fixes (release 1): a home's parts are only as
// new as the release's pins, so the file names a floor per part that carries
// a fix a release must hold, and no pin may go below it.
test('floors: optional; each a strict version of a module some pack lists, or of a runtime package; a pin below its floor refused', () => {
  const d = shipped();
  // the shipped floors: the redaction and GitHub fixes (A-redact), the
  // credential-leak fixes of 11-21 (report's userinfo, pack 1's step names),
  // the runs list that was lost (access-github), pack 1's fixes of 0.7.2 and
  // 0.7.3 with the parts' fixes they need, the known limits in pack 1's
  // README (0.7.4's of the verdict, 0.7.5's of text outside ASCII in
  // assertion values, 0.7.6's intro of one call's GitHub reading); every
  // part's README true of the release; and the runtime
  // whose store refuses a corrupt file it never saw whole, which status's
  // store lines describe (countinghouse 8.0.0)
  assert.deepStrictEqual(d.floors, {countinghouse: '8.0.0', '@countinghouse/ch-access-github': '0.3.2', '@countinghouse/ch-pack-ci-failure-triage': '0.7.6', '@countinghouse/ch-step-dedupe': '0.1.3',
    '@countinghouse/ch-step-error-patterns': '0.3.1', '@countinghouse/ch-step-failure-signature': '0.2.2', '@countinghouse/ch-step-log-clean': '0.2.5',
    '@countinghouse/ch-step-owner-hint': '0.1.3', '@countinghouse/ch-step-redact': '0.2.8', '@countinghouse/ch-step-report': '0.4.6'});
  assert.strictEqual(problemOf(d), undefined);
  const without = shipped();
  delete without.floors;
  assert.strictEqual(problemOf(without), undefined, 'optional');
  for (const [mutate, re] of [
    [(x) => { x.floors = []; }, /floors must be an object/],
    [(x) => { x.floors['@countinghouse/ch-step-nope'] = '1.0.0'; }, /floor for @countinghouse\/ch-step-nope names no module/],
    [(x) => { x.floors['@countinghouse/ch-step-redact'] = '0.2'; }, /floor for @countinghouse\/ch-step-redact is no strict/],
    [(x) => { x.pins['@countinghouse/ch-step-redact'] = Object.assign(pin('0.2.7'), {repository: 'mchen6/ch-step-redact'}); }, /ch-step-redact 0\.2\.7 is below its floor 0\.2\.8/],
    // (the runtime has a floor too: its store's refusal of a corrupt file)
    [(x) => { x.pins.countinghouse = Object.assign(pin('7.1.2'), {repository: 'mchen6/countinghouse'}); }, /countinghouse 7\.1\.2 is below its floor 8\.0\.0/],
    [(x) => { x.floors['@countinghouse/ch-shim-linux-x64'] = '1.0.0'; }, /floor for @countinghouse\/ch-shim-linux-x64 names no module/],
    // (a pack's own module has a floor too: pack 1's README of 0.7.6)
    [(x) => { x.pins['@countinghouse/ch-pack-ci-failure-triage'] = Object.assign(pin('0.7.5'), {repository: 'mchen6/ch-pack-ci-failure-triage'}); }, /ch-pack-ci-failure-triage 0\.7\.5 is below its floor 0\.7\.6/]
  ]) {
    const x = shipped();
    mutate(x);
    assert.match(problemOf(x) || '', re);
  }
  const at = shipped();
  at.pins['@countinghouse/ch-step-redact'] = pin('0.2.8');
  at.pins['@countinghouse/ch-step-redact'].repository = 'mchen6/ch-step-redact';
  assert.strictEqual(problemOf(at), undefined, 'at its floor');
  const runtimeAt = shipped();
  runtimeAt.pins.countinghouse = Object.assign(pin('8.0.0'), {repository: 'mchen6/countinghouse'});
  assert.strictEqual(problemOf(runtimeAt), undefined, 'the runtime at its floor');
});

// the medium on the floors, 1: a pre-release comes before its version, and
// what is no version is below every floor (fail closed)
test('belowFloor: semver precedence, pre-releases below their version, a non-version below every floor', () => {
  const {belowFloor} = require('../lib/release-pins');
  assert.strictEqual(belowFloor('0.2.3', '0.2.3'), false);
  assert.strictEqual(belowFloor('0.2.4', '0.2.3'), false);
  assert.strictEqual(belowFloor('0.10.0', '0.2.3'), false);
  assert.strictEqual(belowFloor('0.2.2', '0.2.3'), true);
  for (const v of ['0.2.3-rc.1', '0.2.2-rc.1', '0.2', 'x', '', undefined]) assert.strictEqual(belowFloor(v, '0.2.3'), true, String(v));
  assert.deepStrictEqual(require('../lib/allowlist').ALLOWLIST.floors, shippedFile().floors, 'the allowlist carries the floors');
});

// (the medium on the docs PR: a key of release this ch-local doesn't read
// marks a later format, as a top-level one does)
test('an unknown key in release is a later format', () => {
  const {parseReleasePins} = require('../lib/release-pins');
  const base = shipped();
  const r = parseReleasePins({...base, release: {...base.release, later: 1}});
  assert.ok(r.problem != null);
  assert.strictEqual(r.later, true);
});

// Every ch-local released so far (1.0.1 included) refuses a whole release whose release-pins.json breaks one of its own
// rules: it installs nothing (the 1.0.1 -> 1.1 gate run, 11-30: a note of 223 characters). This ch-local's validator
// (the first test here) could loosen a rule a later release relies on while 1.0.1 still refuses it, so the shipped
// bytes go through 1.0.1's own validator too: test/fixtures/v1.0.1-release-pins (its README says what each file is).
// Each vendored file's sha256, so the claim that they are 1.0.1's holds without the tag in the checkout: the five whole
// files' as `git show v1.0.1:lib/<f>.js | sha256sum` gives them, the two trimmed ones' as they are (the README).
const V101_SHA256 = {
  'release-pins.js': 'b18d3d0f3e781ebfc41c842e530ceb20357dce762d143b492e1592b94766ff39',
  'names.js': '7cb2f7375ef72529042f4f1de87e2e84a4e58e003c0aaf9f41b8741a465b76d0',
  'release-tags.js': '6c2eb25e4360d4af343bf16c663297fdc612fc47a55881dbc9952f02df76713d',
  'semver-order.js': 'd30826e27032ec9d2dc1e3d57a98c51bab6a2f72358afba40f7b7326587bff69',
  'clean-text.js': '02a58a60e664d5830f7e6122299118fc7256f4bd693ac11b393357e01f6ac7a0',
  'credential-store.js': '4898802520b3a2b2a51a83e68b90a7fef661a89f4dfad4f25cc3d856f52acd58',
  'describe-module.js': '917ce2bd21372b50ccc1bd1592e321c762d273afdcee2bfaec27aee86ee2cc0b'
};
test('the vendored 1.0.1 validator is the one pinned: every file, and nothing else, by its sha256', () => {
  const dir = path.join(__dirname, 'fixtures', 'v1.0.1-release-pins', 'lib');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), Object.keys(V101_SHA256).sort());
  for (const [f, sha] of Object.entries(V101_SHA256)) {
    assert.strictEqual(require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'), sha, f);
  }
});

test('the shipped release-pins.json passes 1.0.1\'s own validator, so a 1.0.1 home can take this release', () => {
  const bytes = fs.readFileSync(path.join(__dirname, '..', 'lib', 'release-pins.json'));
  const r = require('./fixtures/v1.0.1-release-pins/lib/release-pins').parseReleasePins(bytes);
  assert.strictEqual(r.problem, undefined, r.problem);
  assert.notStrictEqual(r.later, true, 'a format 1.0.1 takes for a later one');
  assert.ok(r.pins != null && r.pins.v === 2);
});
