'use strict';
require('./tmp-dirs');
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

test('another language shows only at a terminal, only when set, and never when English is forced', () => {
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

test('ch-local ships its language data: zh-CN, every entry an id of the table that passes its checks, or one of countinghouse\'s forms', () => {
  const pkg = require('../package.json');
  assert.ok(pkg.files.includes('locales/'), JSON.stringify(pkg.files));
  const got = locale.load('zh-CN');
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'zh-CN.json'), 'utf8'));
  // (countinghouse's own forms: the runtime checks them against its English, and the acceptance run checks that it takes every one)
  const runtime = Object.keys(data).filter((id) => id.startsWith('runtime.form.'));
  assert.ok(runtime.length > 0, 'countinghouse\'s forms are in the data');
  assert.ok(runtime.every((id) => /^[0-9a-f]{16}$/.test(data[id].en) && typeof data[id].text === 'string' && data[id].text !== '' && !data[id].text.includes('\n')), 'each in its shape');
  assert.deepStrictEqual([got.broken, got.dropped, got.stale], [false, runtime, []], 'every entry of ch-local\'s own passes its checks; countinghouse\'s are not its own');
  // (every English id is translated or not yet: an entry in the data is never one the table lacks, never failing)
  const table = require('../lib/messages/en');
  assert.ok(Object.keys(data).filter((id) => !runtime.includes(id)).every((id) => Object.prototype.hasOwnProperty.call(table, id) && got.texts.has(id)));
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
  assert.match(set.io.out, /^language: en -> zh-CN; the questions ch-local asks at your terminal use it from the next one on \(other output stays in English\)$/m);
  const got = await cli(home, ['settings', 'get']);
  assert.match(got.io.out, /^language = zh-CN /m);
  const history = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(history.some((e) => e.setting === 'language'), JSON.stringify(history));
  const bad = await cli(home, ['settings', 'set', 'language', 'fr']);
  assert.notStrictEqual(bad.code, 0);
});

test('CH_LOCAL_ENGLISH keeps a command English, any value but empty; a leading --english is no flag; each stream by its own terminal claim', async () => {
  const home = tmp('ch-locale-home-');
  await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  // (an environment variable that can only force English: a 1.0 launcher ignores it, so the skill can pass it to any home)
  for (const value of ['1', 'yes', '0']) {
    const r = await cli(home, ['settings', 'get'], {env: {COUNTINGHOUSE_HOME: home, CH_LOCAL_ENGLISH: value}, stdoutTTY: true, stderrTTY: true});
    assert.deepStrictEqual([r.code, locale.forIo(r.io).language('stdout'), locale.forIo(r.io).language('stderr')], [0, 'en', 'en'], value);
  }
  const empty = await cli(home, ['settings', 'get'], {env: {COUNTINGHOUSE_HOME: home, CH_LOCAL_ENGLISH: ''}, stdoutTTY: true});
  assert.strictEqual(locale.forIo(empty.io).language('stdout'), 'zh-CN', 'an empty value is unset');
  // (the flag is gone: a leading --english is an unknown command, as on 1.0)
  const flag = await cli(home, ['--english', 'settings', 'get']);
  assert.strictEqual(flag.code, 2);
  const plain = await cli(home, ['settings', 'get'], {stdoutTTY: true});
  assert.deepStrictEqual([locale.forIo(plain.io).language('stdout'), locale.forIo(plain.io).language('stderr')], ['zh-CN', 'en']);
  // (no claim, as a test's io: a pipe)
  assert.strictEqual(locale.forIo((await cli(home, ['settings', 'get'])).io).language('stdout'), 'en');
});

// From /code-review medium on the infrastructure.
test('a stream that is neither stdout nor stderr is a programming error in every language, never a crash only a zh-CN user meets', async () => {
  const home = tmp('ch-locale-home-');
  for (const language of ['en', 'zh-CN']) {
    await cli(home, ['settings', 'set', 'language', language]);
    const {io} = await cli(home, ['settings', 'get'], {stdoutTTY: true, stderrTTY: true});
    assert.throws(() => locale.forIo(io).language('stdin'), /no stream stdin/, language);
  }
});

test('a translation keeps the commands in their order, and every backtick', () => {
  const T = {'two.steps': 'run `ch-local uninstall` then `ch-local install`'};
  const hash = locale.englishHash(T['two.steps']);
  const swapped = {'two.steps': {en: hash, text: 'r\u00fcn `ch-local install` th\u00ebn `ch-local uninstall`'}};
  const stray = {'two.steps': {en: hash, text: 'r\u00fcn `ch-local uninstall` th\u00ebn `ch-local install` `'}};
  const kept = {'two.steps': {en: hash, text: 'r\u00fcn `ch-local uninstall` th\u00ebn `ch-local install`'}};
  for (const [data, n] of [[swapped, 0], [stray, 0], [kept, 1]]) {
    assert.strictEqual(locale.load('xx-TEST', {dir: dirWith(data), table: T}).texts.size, n, JSON.stringify(data));
  }
  // (placeholders may move: word order differs between languages)
  const P = {'moved': '{a} before {b}'};
  assert.strictEqual(locale.load('xx-TEST', {dir: dirWith({moved: {en: locale.englishHash(P.moved), text: '{b} \u00e4ft\u00ebr {a}'}}), table: P}).texts.size, 1);
});

test('columns: a combining mark takes none, an emoji two', () => {
  assert.deepStrictEqual([locale.columns('e\u0301'), locale.columns('\u{1F600}'), locale.columns('ab')], [1, 2, 2]);
});

test('the languages are one list: the setting takes exactly the ones the renderer knows', () => {
  assert.deepStrictEqual(require('../lib/settings').ALLOWLIST.language.values, locale.LANGUAGES);
});

test('one renderer per stream, and the data read once', () => {
  const io = {env: {COUNTINGHOUSE_HOME: tmp('ch-locale-home-')}, homedir: () => '/nonexistent', stdoutTTY: true};
  const ctx = locale.forIo(io);
  assert.ok(ctx.say('stdout') === ctx.say('stdout'));
});

test('the language comes from the home the command runs on, when it names one', async () => {
  const a = tmp('ch-locale-home-');
  const b = tmp('ch-locale-home-');
  await cli(a, ['settings', 'set', 'language', 'zh-CN']);
  const {layout} = require('../lib/home');
  const io = {env: {COUNTINGHOUSE_HOME: b}, homedir: () => '/nonexistent', stdoutTTY: true};
  assert.deepStrictEqual([locale.forIo(io).language('stdout'), locale.forIo(io, {where: layout({COUNTINGHOUSE_HOME: a}, () => '/nonexistent')}).language('stdout')], ['en', 'zh-CN']);
});

// The questions a command asks at a terminal (phase 1's sites common to both lists under review): each in the table,
// each translatable, and one end to end through a real command.
const EN = require('../lib/messages/en');
const pseudoAll = () => Object.fromEntries(Object.entries(EN).map(([id, t]) => [id, {en: locale.englishHash(t), text: pseudo(t)}]));
const pseudoDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-locale-'));
  fs.writeFileSync(path.join(dir, 'zh-CN.json'), JSON.stringify(pseudoAll()));
  return dir;
};
test('every template in the table passes its own checks as a translation of the same shape', () => {
  const got = locale.load('zh-CN', {dir: pseudoDir()});
  assert.deepStrictEqual([got.dropped, got.stale, got.texts.size], [[], [], Object.keys(EN).length]);
  for (const id of Object.keys(EN)) assert.ok(id.startsWith('ask.') || id.startsWith('value.'), id);
});

test('uninstall asks in the language set, at a terminal; in English with CH_LOCAL_ENGLISH, or on a pipe', async () => {
  const home = tmp('ch-locale-home-');
  await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  const dir = pseudoDir();
  const ask = async (extra) => {
    const r = await cli(home, ['uninstall'], {localesDir: dir, ...extra});
    return r.io.asked[0];
  };
  const english = `Remove the client entries and ch-local's files in ${home}? (yes/no) `;
  assert.strictEqual(await ask({stdoutTTY: true, stderrTTY: true}), pseudo(EN['ask.uninstall']).replace('{home}', home));
  assert.strictEqual(await ask({stdoutTTY: true, stderrTTY: true, env: {COUNTINGHOUSE_HOME: home, CH_LOCAL_ENGLISH: '1'}}), english);
  assert.strictEqual(await ask({stdoutTTY: true}), english, 'stderr, where the question goes, is a pipe');
});

// The shipped zh-CN data, end to end (its words read from the data file, so this file holds no other language's text).
test('with the shipped data, uninstall asks in zh-CN at a terminal, and in English with CH_LOCAL_ENGLISH', async () => {
  const home = tmp('ch-locale-home-');
  await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'zh-CN.json'), 'utf8'));
  const ask = async (extra) => (await cli(home, ['uninstall'], {stdoutTTY: true, stderrTTY: true, ...extra})).io.asked[0];
  assert.strictEqual(await ask({}), data['ask.uninstall'].text.replace('{home}', home));
  assert.strictEqual(await ask({env: {COUNTINGHOUSE_HOME: home, CH_LOCAL_ENGLISH: '1'}}), `Remove the client entries and ch-local's files in ${home}? (yes/no) `);
  // (every question the table has is in the data, each current: none waits for its translation)
  const table = require('../lib/messages/en');
  assert.deepStrictEqual(Object.keys(data).filter((id) => !id.startsWith('runtime.form.')), Object.keys(table));
  // (the gh offer's question with each of its rights sentences, all in the data's words: never half English)
  const say = locale.renderer({language: 'zh-CN', tty: true});
  for (const rights of ['value.ghWrite', 'value.ghFineGrained', 'value.ghUnknown']) {
    assert.strictEqual(say('ask.ghToken', {module: 'm', rights: {id: rights}}), data['ask.ghToken'].text.replace('{module}', 'm').replace('{rights}', data[rights].text));
  }
});

// Phase 1 is the questions a person answers at a terminal, nothing else: every other line stays English until a client
// can say a command is an agent's (one could run it on a pseudo-terminal). Pinned both ways: in the code, every use of
// the language goes straight into a question; and run, no command's own output shows another language.
test('only a question is ever in another language: every use of the renderer in lib/ is a question\'s own text', () => {
  const lib = path.join(__dirname, '..', 'lib');
  const uses = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.js') || p === path.join(lib, 'locale.js') || p === path.join(lib, 'messages', 'en.js')) continue;
      fs.readFileSync(p, 'utf8').split('\n').forEach((line, n) => {
        if (/locale'\)|messages\/en'\)/.test(line)) uses.push({at: `${path.relative(lib, p)}:${n + 1}`, line});
      });
    }
  };
  walk(lib);
  assert.ok(uses.length >= 11, `found ${uses.length}`);
  for (const {at, line} of uses) {
    // (the setting's list of languages, or a question: the renderer's text handed whole to io.ask or io.readHidden)
    const listed = /require\('\.\/locale'\)\.LANGUAGES\b/.test(line) && !/forIo|renderer|say\(/.test(line);
    const asked = /\bio\.(ask|readHidden)\((?:questionOf\([^)]*, )?(?:keepData \? )?require\('\.\/locale'\)\.forIo\(io(?:, \{where\})?\)\.say\('stderr'\)/.test(line);
    assert.ok(listed || asked, `${at}: ${line.trim()}`);
  }
});

test('only a question is ever in another language: with every message translated, at a terminal, each command\'s own output is English', async () => {
  const dir = pseudoDir();
  const MARKED = /[\u00e4\u00eb\u00ef\u00f6\u00fc]/;
  const runs = [['status'], ['settings', 'get'], ['settings', 'set', 'autoUpgrade', 'off'], ['settings', 'set', 'autoUpgrade', 'on'],
    ['settings', 'reset'], ['upgrade', '--check'], ['credentials', 'list'], ['uninstall']];
  let asked = 0;
  for (const answer of ['y', 'n']) {
    const home = tmp('ch-locale-only-');
    await cli(home, ['settings', 'set', 'language', 'zh-CN']);
    for (const argv of runs) {
      const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: home}}), {interactive: true, stdoutTTY: true, stderrTTY: true, localesDir: dir});
      io.ask = async (q) => { io.asked.push(q); return answer; };
      await main(argv, io);
      asked += io.asked.filter((q) => MARKED.test(q)).length;
      assert.ok(!MARKED.test(io.out), `${argv.join(' ')} (${answer}) stdout: ${io.out}`);
      assert.ok(!MARKED.test(io.err), `${argv.join(' ')} (${answer}) stderr: ${io.err}`);
    }
  }
  assert.ok(asked >= 3, `questions asked in the pseudo-language: ${asked}`);
});

// (a settings file that isn't valid holds no language either: a reset of it asks in English, its sentence about the file
// never inside another language's question)
test('a reset of a settings file that is not valid asks in English, the language set in it unread', async () => {
  const home = tmp('ch-locale-bad-');
  await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  const file = path.join(home, 'settings.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.values.maxOutputBytes = 'lots';
  fs.writeFileSync(file, JSON.stringify(stored));
  const r = await cli(home, ['settings', 'reset'], {stdoutTTY: true, stderrTTY: true, localesDir: pseudoDir()});
  assert.strictEqual(r.io.asked[0], EN['ask.resetLoosens'].replace('{what}', 'the settings file is not valid, so what it holds is not known'));
});

test('a language this ch-local doesn\'t know, stored (a later version\'s), keeps the file valid and shows English; set refuses it', async () => {
  const home = tmp('ch-locale-later-');
  await cli(home, ['settings', 'set', 'language', 'zh-CN']);
  const file = path.join(home, 'settings.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.values.language = 'ja';
  fs.writeFileSync(file, JSON.stringify(stored));
  const read = require('../lib/settings').readSettings(require('../lib/home').layout({COUNTINGHOUSE_HOME: home}));
  assert.deepStrictEqual([read.error, read.values.language], [undefined, 'ja']);
  const asked = await cli(home, ['uninstall'], {stdoutTTY: true, stderrTTY: true, localesDir: pseudoDir()});
  assert.strictEqual(asked.io.asked[0], EN['ask.uninstall'].replace('{home}', home));
  const set = await cli(home, ['settings', 'set', 'language', 'ja']);
  assert.notStrictEqual(set.code, 0);
  for (const bad of ['', 'x'.repeat(40), 'zh CN', '../x']) {
    stored.values.language = bad;
    fs.writeFileSync(file, JSON.stringify(stored));
    assert.ok(require('../lib/settings').readSettings(require('../lib/home').layout({COUNTINGHOUSE_HOME: home})).error != null, JSON.stringify(bad));
  }
});

test('a question asks in the language of the home its command runs on, not the environment\'s', async () => {
  const mine = tmp('ch-locale-mine-');
  const other = tmp('ch-locale-other-');
  await cli(other, ['settings', 'set', 'language', 'zh-CN']);
  await cli(other, ['settings', 'set', 'autoUpgrade', 'off']);
  const {layout} = require('../lib/home');
  const io = Object.assign(fakeIo({env: {COUNTINGHOUSE_HOME: mine}}), {interactive: true, stdoutTTY: true, stderrTTY: true, localesDir: pseudoDir()});
  io.ask = async (q) => { io.asked.push(q); return 'n'; };
  await require('../lib/cli-change').cliSet(layout({COUNTINGHOUSE_HOME: other}), 'autoUpgrade', 'on', io);
  assert.strictEqual(io.asked.length, 1, 'asked');
  assert.ok(/[\u00e4\u00eb\u00ef\u00f6\u00fc]/.test(io.asked[0]), io.asked[0]);
});
