'use strict';
// The language of the words a person reads at a terminal (1.1, phase 1).
//
// What the model can read is always English: another language shows only on
// a stream that is a terminal (an agent's tool reads a pipe), only when the
// user set `language` at their own terminal, never with --english, and only
// for a line every part of which has a translation that passes its checks.
// Otherwise the whole line is English: one line, one language.
//
// The English is one table (lib/messages/en.js: id -> template with {name}
// placeholders); another language is a data file beside it in ch-local's own
// package (locales/<language>.json: id -> {en: the hash of the English it
// was translated from, text}). A translation is dropped, its id shown in
// English, when its English changed since (stale), or when it changes a
// placeholder or a backticked span (a command the user is told to run), holds
// a hidden character, is empty, or is wider than its budget: the English's
// display columns plus 20%, a wide character two columns. A data file that is
// missing or not an object leaves the whole language English.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {HIDDEN_CLASS} = require('./clean-text');

const LANGUAGES = ['en', 'zh-CN'];
const LOCALES = path.join(__dirname, '..', 'locales');
// (a line break is allowed where the English has the same number of them)
const HIDDEN = new RegExp(`[${HIDDEN_CLASS}]`, 'u');
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const SPAN = /`[^`]*`/g;

const englishHash = (template) => crypto.createHash('sha256').update(template).digest('hex').slice(0, 16);
const placeholders = (t) => [...t.matchAll(PLACEHOLDER)].map((m) => m[1]).sort();
const spans = (t) => (t.match(SPAN) || []).sort();
const same = (a, b) => a.length === b.length && a.every((x, n) => x === b[n]);

// East Asian Wide and Fullwidth: two columns in a terminal
const WIDE = [[0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x20000, 0x3fffd]];
const wide = (cp) => WIDE.some(([lo, hi]) => cp >= lo && cp <= hi);
function columns(text) {
  let n = 0;
  for (const ch of text) n += wide(ch.codePointAt(0)) ? 2 : 1;
  return n;
}
// (the English's columns plus 20%, whole columns)
const budget = (english) => Math.floor((columns(english) * 12) / 10);

function fits(english, text) {
  if (typeof text !== 'string' || text === '') return false;
  const breaks = (t) => t.split('\n').length;
  if (breaks(text) !== breaks(english) || text.split('\n').some((line) => HIDDEN.test(line))) return false;
  if (!same(placeholders(text), placeholders(english)) || !same(spans(text), spans(english))) return false;
  return columns(text) <= budget(english);
}

// -> {texts: Map id -> text, dropped: [id], stale: [id], broken}
function load(language, {dir = LOCALES, table = require('./messages/en')} = {}) {
  const none = {texts: new Map(), dropped: [], stale: [], broken: true};
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(dir, `${language}.json`), 'utf8'));
  } catch {
    return none;
  }
  if (data == null || typeof data !== 'object' || Array.isArray(data)) return none;
  const out = {texts: new Map(), dropped: [], stale: [], broken: false};
  for (const [id, entry] of Object.entries(data)) {
    const english = Object.prototype.hasOwnProperty.call(table, id) ? table[id] : null;
    if (english == null || entry == null || typeof entry !== 'object') { out.dropped.push(id); continue; }
    if (entry.en !== englishHash(english)) { out.stale.push(id); continue; }
    if (!fits(english, entry.text)) { out.dropped.push(id); continue; }
    out.texts.set(id, entry.text);
  }
  return out;
}

// The language for one stream: the user's setting, at a terminal, and no --english.
function languageFor({setting, english, isatty, fd, languages = LANGUAGES}) {
  if (english === true || setting == null || setting === 'en' || !languages.includes(setting)) return 'en';
  return isatty(fd) ? setting : 'en';
}

// -> say(id, fields): the line in the chosen language, or all in English. A
// field may itself be a message, {id, fields}, rendered in the same language.
function renderer({language = 'en', tty = false, english = false, dir = LOCALES, table = require('./messages/en'), languages = LANGUAGES} = {}) {
  const chosen = languageFor({setting: language, english, isatty: () => tty, fd: 1, languages});
  const texts = chosen === 'en' ? new Map() : load(chosen, {dir, table}).texts;
  const isRef = (v) => v != null && typeof v === 'object' && typeof v.id === 'string';
  const ids = (id, fields) => [id, ...Object.values(fields || {}).filter(isRef).flatMap((r) => ids(r.id, r.fields))];
  const fill = (id, fields, pick) => {
    if (!Object.prototype.hasOwnProperty.call(table, id)) throw new Error(`no message ${id}`);
    return pick(id).replace(PLACEHOLDER, (m, name) => {
      if (fields == null || !Object.prototype.hasOwnProperty.call(fields, name)) throw new Error(`${id}: no field ${name}`);
      const v = fields[name];
      return isRef(v) ? fill(v.id, v.fields, pick) : String(v);
    });
  };
  return (id, fields = {}) => {
    const translated = texts.size > 0 && ids(id, fields).every((i) => texts.has(i));
    return fill(id, fields, translated ? (i) => texts.get(i) : (i) => table[i]);
  };
}

// A command's renderers, per stream, from its io: the home's `language`
// setting (read once, when first asked; a settings file that can't be read
// is English), io.english, and the io's own terminal claims, stdoutTTY and
// stderrTTY (none: a pipe; only bin/ch-local.js's io claims one,
// test/cli.test.js).
function forIo(io) {
  let setting;
  const settingOf = () => {
    if (setting === undefined) {
      try {
        const {layout} = require('./home');
        const v = require('./settings').readSettings(layout(io.env, io.homedir)).values.language;
        setting = typeof v === 'string' ? v : null;
      } catch {
        setting = null;
      }
    }
    return setting;
  };
  const TTY = {stdout: () => io.stdoutTTY === true, stderr: () => io.stderrTTY === true};
  const language = (stream) => languageFor({setting: settingOf(), english: io.english === true, isatty: TTY[stream], fd: stream});
  return {language, say: (stream) => renderer({language: language(stream), tty: true})};
}

module.exports = {LANGUAGES, englishHash, columns, budget, load, languageFor, renderer, forIo};
