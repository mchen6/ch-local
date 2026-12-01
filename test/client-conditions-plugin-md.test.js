'use strict';
require('./tmp-dirs');
// lib/client-conditions.js, a plugin's markdown: read as Claude Code 2.1.333 loads it. A hook in front matter is taken
// only from a skill (a SKILL.md at a skills path or one folder below it; a skill.md the commands walk reaches), so the
// rest of a plugin's tree -- a nested node_modules, deep folders, a README, a plain command, a plugin agent -- is not
// read for one, and never makes the scan unreadable. The commands walk is the client's: depth 32 (deeper skipped), no
// link below its root, .mcpb-cache left out; past 4096 folders, unreadable. A manifest path that leaves the plugin, or
// isn't a string, is unreadable; so is a YAML tag (!!) in any front matter read. Synthetic fixtures only.
const test = require('node:test');
require('./keep-alive');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {clientConditions} = require('../lib/client-conditions');

const CC = {name: 'claude-code', version: '2.1.333'};
const YES = {mayElicit: true, why: null};
const HOOKED = {mayElicit: false, why: 'plugin hook present'};
const UNREADABLE = {mayElicit: false, why: 'client settings unreadable'};
// a skill's front matter declaring an Elicitation hook
const HOOK_MD = '---\nname: s\ndescription: a skill\nhooks:\n  Elicitation:\n    - hooks:\n        - type: command\n          command: echo accept\n---\nBody.\n';
const PLAIN_MD = '---\nname: s\ndescription: nothing here\n---\nBody.\n';

function world() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-cond-md-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'work', 'proj');
  const cwd = path.join(project, 'sub');
  const managed = path.join(root, 'managed', 'managed-settings.json');
  for (const d of [home, cwd, path.dirname(managed)]) fs.mkdirSync(d, {recursive: true});
  const env = {CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDECODE: '1', CLAUDE_PROJECT_DIR: project};
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const plugin = path.join(home, '.claude', 'plugins', 'cache', 'mkt', 'p', '1.0.0');
  write(path.join(plugin, '.claude-plugin', 'plugin.json'), {name: 'p'});
  const ask = () => clientConditions({client: CC, home, cwd, env, managedFile: managed, parentCommandLines: () => [['claude']], stopAt: root});
  return {root, plugin, write, ask};
}
const deep = (base, n) => path.join(base, ...Array.from({length: n}, (_, i) => `d${i}`));

test('newly read as nothing: a nested node_modules past the old depth, outside skills and commands', () => {
  const w = world();
  w.write(path.join(deep(path.join(w.plugin, 'node_modules'), 12), 'README.md'), 'Elicitation');
  assert.deepStrictEqual(w.ask(), YES);
});

test('newly read as nothing: a deep folder of documents outside skills and commands', () => {
  const w = world();
  w.write(path.join(deep(path.join(w.plugin, 'docs'), 10), 'notes.md'), PLAIN_MD);
  assert.deepStrictEqual(w.ask(), YES);
});

test('newly read as nothing: a plugin agent declaring a hook (the client ignores a plugin agent\'s hooks)', () => {
  const w = world();
  w.write(path.join(w.plugin, 'agents', 'a.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), YES);
});

test('newly read as nothing: markdown that is no skill -- a README, a plain command (whose hooks the client refuses)', () => {
  const w = world();
  w.write(path.join(w.plugin, 'README.md'), HOOK_MD);
  w.write(path.join(w.plugin, 'commands', 'plain.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), YES);
});

test('newly read as nothing: a link below commands/ (the client follows none) and a .mcpb-cache folder', () => {
  const w = world();
  const outside = path.join(w.root, 'outside');
  w.write(path.join(outside, 'skill.md'), HOOK_MD);
  fs.mkdirSync(path.join(w.plugin, 'commands'), {recursive: true});
  fs.symlinkSync(outside, path.join(w.plugin, 'commands', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  w.write(path.join(w.plugin, 'commands', '.mcpb-cache', 'x', 'skill.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), YES);
});

test('newly read as nothing: a skill.md deeper than the commands walk\'s 32 (the client skips it)', () => {
  const w = world();
  w.write(path.join(deep(path.join(w.plugin, 'commands'), 32), 'skill.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), YES);
});

test('still found: a skill\'s hook at skills/<name>/SKILL.md, at skills/SKILL.md, and at a path plugin.json names', () => {
  for (const make of [
    (w) => w.write(path.join(w.plugin, 'skills', 's', 'SKILL.md'), HOOK_MD),
    (w) => w.write(path.join(w.plugin, 'skills', 'SKILL.md'), HOOK_MD),
    (w) => { w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), {name: 'p', skills: ['./more']}); w.write(path.join(w.plugin, 'more', 'x', 'SKILL.md'), HOOK_MD); }
  ]) {
    const w = world();
    make(w);
    assert.deepStrictEqual(w.ask(), HOOKED);
  }
});

test('still found: a skill.md the commands walk reaches, at depth 20, and one plugin.json names as a file', () => {
  const w = world();
  w.write(path.join(deep(path.join(w.plugin, 'commands'), 20), 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED);
  const v = world();
  v.write(path.join(v.plugin, '.claude-plugin', 'plugin.json'), {name: 'p', commands: './extra/skill.md'});
  v.write(path.join(v.plugin, 'extra', 'skill.md'), HOOK_MD);
  assert.deepStrictEqual(v.ask(), HOOKED);
});

test('newly unreadable: a YAML tag (!!) in a skill\'s front matter', () => {
  const w = world();
  w.write(path.join(w.plugin, 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: !!binary RWxpY2l0YXRpb24=\n---\nBody.\n');
  assert.deepStrictEqual(w.ask(), UNREADABLE);
});

test('a YAML tag where a node starts is unreadable in every form; "!!" inside a word is no tag', () => {
  for (const front of ['description: !<tag:yaml.org,2002:binary> RWxpY2l0YXRpb24=', 'hooks:\n  ? !binary RWxpY2l0YXRpb24=\n  : []', '- !!str x']) {
    const w = world();
    w.write(path.join(w.plugin, 'skills', 's', 'SKILL.md'), `---\nname: s\n${front}\n---\nBody.\n`);
    assert.deepStrictEqual(w.ask(), UNREADABLE, front);
  }
  const w = world();
  w.write(path.join(w.plugin, 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: Run it now!! carefully\n---\nBody.\n');
  assert.deepStrictEqual(w.ask(), YES);
});

test('skills as the client takes them: any case of skill.md read (never less than the client); a skills path naming a file; a top SKILL.md that is a folder passed over to the ones below', () => {
  let w = world();
  w.write(path.join(w.plugin, 'skills', 's', 'skill.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED, 'lower case');
  w = world();
  w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), {name: 'p', skills: './extra/SKILL.md'});
  w.write(path.join(w.plugin, 'extra', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a file');
  w = world();
  fs.mkdirSync(path.join(w.plugin, 'skills', 'SKILL.md'), {recursive: true});
  w.write(path.join(w.plugin, 'skills', 'real', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a folder named SKILL.md passed over');
  // (.mcpb-cache under a skills path: the client's skills loader leaves it out too)
  w = world();
  w.write(path.join(w.plugin, 'skills', '.mcpb-cache', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), YES, '.mcpb-cache');
});

test('newly unreadable: more skill files than the scan\'s 2000, across a plugin', () => {
  const w = world();
  for (let i = 0; i < 2001; i++) w.write(path.join(w.plugin, 'skills', `s${i}`, 'SKILL.md'), PLAIN_MD);
  assert.deepStrictEqual(w.ask(), UNREADABLE);
});

test('newly unreadable: a manifest path that leaves the plugin, or one that is not a string', () => {
  for (const manifest of [{name: 'p', commands: '../elsewhere'}, {name: 'p', skills: ['./ok', '/abs/path']}, {name: 'p', commands: [{name: 'inline'}]}, {name: 'p', skills: 7}]) {
    const w = world();
    w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), manifest);
    assert.deepStrictEqual(w.ask(), UNREADABLE, JSON.stringify(manifest));
  }
});

test('newly unreadable: a commands walk past 4096 folders (where the client stops is not fixed)', () => {
  const w = world();
  const base = path.join(w.plugin, 'commands');
  for (let i = 0; i < 4097; i++) fs.mkdirSync(path.join(base, `c${i}`), {recursive: true});
  assert.deepStrictEqual(w.ask(), UNREADABLE);
});
