'use strict';
// The language of what a person reads at a terminal (1.1 phase 1): one
// English table, one renderer, a language data file beside it. English is
// the default and every pipe stays English (an agent's tool reads a pipe);
// another language shows only at a terminal, only when the user set it, and
// only a line every part of which has a translation that passes its checks:
// otherwise the whole line is English. Tested with a pseudo-locale built here
// from the English table, so this file holds no other language's text.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const locale = require('../lib/locale');

const TABLE = {
  'credential.needed': '{module} needs a credential: in your own terminal run `{command}`',
  'status.credential': 'credential {variable} -> {origin} ({source})',
  'source.stored': 'stored',
  'source.gh': 'gh login',
  'ask.add': 'Add it? [y/N] '
};
// xx-TEST: each vowel outside a placeholder or a backticked span marked with a diaeresis (one column each, so the width
// holds), in \u escapes only
const MARK = {a: '\u00e4', e: '\u00eb', i: '\u00ef', o: '\u00f6', u: '\u00fc'};
const pseudo = (t) => t.split(/(\{[A-Za-z0-9]+\}|`[^`]*`)/).map((part, n) => (n % 2 === 1 ? part : part.replace(/[aeiou]/g, (v) => MARK[v]))).join('');
const entry = (id, text = pseudo(TABLE[id])) => ({en: locale.englishHash(TABLE[id]), text});
const dirWith = (data) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-locale-'));
  fs.writeFileSync(path.join(dir, 'xx-TEST.json'), typeof data === 'string' ? data : JSON.stringify(data));
  return dir;
};
const all = () => Object.fromEntries(Object.keys(TABLE).map((id) => [id, entry(id)]));
const at = (dir, extra = {}) => locale.renderer({language: 'xx-TEST', tty: true, dir, table: TABLE, languages: ['en', 'xx-TEST'], ...extra});
test.after(() => {});

test('English by default, word for word, with its placeholders filled', () => {
  const say = locale.renderer({table: TABLE});
  assert.strictEqual(say('credential.needed', {module: 'm', command: 'ch-local credentials add m'}), 'm needs a credential: in your own terminal run `ch-local credentials add m`');
  assert.throws(() => say('credential.needed', {module: 'm'}), /credential\.needed: no field command/);
  assert.throws(() => say('no.such', {}), /no message no\.such/);
});

test('another language shows only at a terminal, only when set, and never with --english', () => {
  const dir = dirWith(all());
  const f = {module: 'm', command: 'ch-local credentials add m'};
  assert.strictEqual(at(dir)('credential.needed', f), 'm n\u00eb\u00ebds \u00e4 cr\u00ebd\u00ebnt\u00ef\u00e4l: \u00efn y\u00f6\u00fcr \u00f6wn t\u00ebrm\u00efn\u00e4l r\u00fcn `ch-local credentials add m`');
  for (const extra of [{tty: false}, {english: true}, {language: 'en'}]) {
    assert.strictEqual(at(dir, extra)('credential.needed', f), locale.renderer({table: TABLE})('credential.needed', f), JSON.stringify(extra));
  }
  // (a language that isn't one of ch-local's is English)
  assert.strictEqual(at(dir, {languages: ['en']})('source.stored', {}), 'stored');
});

test('one line, one language: a line built of several messages is translated only when every one of them is', () => {
  const full = at(dirWith(all()));
  const ref = {variable: 'GITHUB_TOKEN', origin: 'https://api.github.invalid', source: {id: 'source.gh', fields: {}}};
  assert.strictEqual(full('status.credential', ref), 'cr\u00ebd\u00ebnt\u00ef\u00e4l GITHUB_TOKEN -> https://api.github.invalid (gh l\u00f6gg\u00efn)'.replace('l\u00f6gg\u00efn', 'l\u00f6g\u00efn'));
  const {['source.gh']: gone, ...rest} = all();
  assert.strictEqual(at(dirWith(rest))('status.credential', ref), 'credential GITHUB_TOKEN -> https://api.github.invalid (gh login)', 'one part untranslated: all English');
});

test('a translation is dropped, its id in English, when it changes a placeholder or a command, hides a character, is empty, is stale, or is too wide', () => {
  const bad = {
    'credential.needed': entry('credential.needed', 'm n\u00eb\u00ebds `ch-local something else`'),
    'status.credential': entry('status.credential', 'cr\u00ebd\u00ebnt\u00ef\u00e4l {variable} -> {origin}'),
    'source.stored': entry('source.stored', 'st\u0007\u00f6red'),
    'source.gh': entry('source.gh', ''),
    'ask.add': {en: locale.englishHash('Add it? [y/n] '), text: pseudo(TABLE['ask.add'])}
  };
  const data = locale.load('xx-TEST', {dir: dirWith(bad), table: TABLE});
  assert.deepStrictEqual([data.texts.size, data.dropped.sort()], [0, ['credential.needed', 'source.gh', 'source.stored', 'status.credential']]);
  assert.deepStrictEqual(data.stale, ['ask.add']);
  assert.strictEqual(at(dirWith(bad))('source.stored', {}), 'stored');
  // (the budget: the English's display columns plus 20%, a wide character two columns)
  const wide = '\u4e00'.repeat(4);
  // ('gh login' is 8 columns, so 9 fit: five wide characters (10) don't, four (8) do)
  const over = locale.load('xx-TEST', {dir: dirWith({'source.gh': entry('source.gh', '\u4e00'.repeat(5))}), table: TABLE});
  assert.deepStrictEqual([over.texts.size, over.dropped], [0, ['source.gh']]);
  assert.strictEqual(locale.columns(wide), 8);
  assert.deepStrictEqual([locale.columns('gh login'), locale.budget('gh login')], [8, 9]);
  const ok = locale.load('xx-TEST', {dir: dirWith({'source.gh': entry('source.gh', '\u4e00'.repeat(4))}), table: TABLE});
  assert.deepStrictEqual([ok.texts.size, ok.dropped], [1, []]);
});

test('a data file that is missing, unreadable or not an object means the whole language is English; nothing is said on a pipe', () => {
  for (const data of ['{', '[]', '"x"', 'null']) {
    const got = locale.load('xx-TEST', {dir: dirWith(data), table: TABLE});
    assert.deepStrictEqual([got.texts.size, got.broken], [0, true], data);
  }
  const missing = locale.load('xx-TEST', {dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ch-locale-')), table: TABLE});
  assert.deepStrictEqual([missing.texts.size, missing.broken], [0, true]);
  // (an id the table doesn't have is no message)
  const extra = locale.load('xx-TEST', {dir: dirWith({...all(), 'not.a.message': {en: 'x', text: 'y'}}), table: TABLE});
  assert.deepStrictEqual([extra.texts.size, extra.dropped], [5, ['not.a.message']]);
});

test('the language chosen for a stream: the setting, a terminal, and no --english', () => {
  const choose = (o) => locale.languageFor({setting: 'zh-CN', english: false, isatty: () => true, fd: 1, ...o});
  assert.deepStrictEqual([choose({}), choose({setting: undefined}), choose({setting: 'en'}), choose({english: true}), choose({isatty: () => false}), choose({setting: 'fr'})],
    ['zh-CN', 'en', 'en', 'en', 'en', 'en']);
});

test('ch-local ships its language data: zh-CN, empty until its words are written and passed', () => {
  const pkg = require('../package.json');
  assert.ok(pkg.files.includes('locales/'), JSON.stringify(pkg.files));
  const got = locale.load('zh-CN');
  assert.deepStrictEqual([got.broken, got.texts.size], [false, 0]);
  assert.deepStrictEqual(fs.readdirSync(path.join(__dirname, '..', 'locales')), ['zh-CN.json'], 'the folder holds language data only');
});

// The setting, and --english, through the CLI.
const {main} = require('../bin/ch-local');
const {fakeIo, tmp} = require('./fake-io');
const cli = async (home, argv, extra = {}) => {
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {interactive: true}, extra);
  io.ask = async (q) => { io.asked.push(q); return 'y'; };
  return {code: await main(argv, io), io};
};
test('language is a setting the user sets at their terminal: en or zh-CN, recorded, never a loosening', async () => {
  const home = tmp('ch-locale-home-');
  const set = await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  assert.deepStrictEqual([set.code, set.io.asked], [0, []]);
  const got = await cli(home, ['settings', 'get']);
  assert.match(got.io.out, /^language = zh-CN /m);
  const history = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(history.some((e) => e.setting === 'language'), JSON.stringify(history));
  const bad = await cli(home, ['settings', 'set', 'language', 'fr']);
  assert.notStrictEqual(bad.code, 0);
});

test('--english, anywhere in a command, keeps it English; each stream by its own terminal claim', async () => {
  const home = tmp('ch-locale-home-');
  await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  for (const argv of [['--english', 'settings', 'get'], ['settings', 'get', '--english']]) {
    const r = await cli(home, argv, {stdoutTTY: true, stderrTTY: true});
    assert.deepStrictEqual([r.code, r.io.english], [0, true], argv.join(' '));
    assert.strictEqual(locale.forIo(r.io).language('stdout'), 'en');
  }
  const plain = await cli(home, ['settings', 'get'], {stdoutTTY: true});
  assert.deepStrictEqual([locale.forIo(plain.io).language('stdout'), locale.forIo(plain.io).language('stderr')], ['zh-CN', 'en']);
  // (no claim, as a test's io: a pipe)
  assert.strictEqual(locale.forIo((await cli(home, ['settings', 'get'])).io).language('stdout'), 'en');
});
