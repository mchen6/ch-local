'use strict';
require('./tmp-dirs');
// lib/client-conditions.js, a plugin's markdown: a hook in front matter is taken only from a skill file (a SKILL.md or
// skill.md), which the client finds through skills and commands paths that catalogs can add, so the whole plugin is
// swept for files named so (any case), by names only, links followed, .mcpb-cache left out. The rest of a plugin's
// tree -- a nested node_modules, deep folders, a README, a plain command, a plugin agent -- is not read for a hook, and
// never makes the scan unreadable. A manifest path that leaves the plugin, or isn't a string, is unreadable; so is a
// YAML tag in any front matter read, and a sweep past its folder or depth bounds. Synthetic fixtures only.
const test = require('node:test');
require('./keep-alive');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {catalogued} = require('../lib/client-conditions-fixtures');
const {clientConditions} = require('../lib/client-conditions');

const CC = {name: 'claude-code', version: '2.1.333'};
const YES = {mayElicit: true, why: null};
const HOOKED = {mayElicit: false, why: 'plugin hook present'};
const UNREADABLE = {mayElicit: false, why: 'client settings unreadable'};
// (past the scan's time, nothing else unreadable: said apart)
const TOO_LATE = {mayElicit: false, why: 'client settings took too long to check'};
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
  const ask = (extraEnv = {}, more = {}) => catalogued(path.join(home, '.claude')) || clientConditions({client: CC, home, cwd, env: Object.assign({}, env, extraEnv), managedFile: managed, parentCommandLines: () => [['claude']], stopAt: root, ...more});
  return {root, home, plugin, write, ask};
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

test('newly read as nothing: a .mcpb-cache folder (both of the client\'s loaders leave it out)', () => {
  const w = world();
  w.write(path.join(w.plugin, 'commands', '.mcpb-cache', 'x', 'skill.md'), HOOK_MD);
  w.write(path.join(w.plugin, 'skills', '.mcpb-cache', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), YES);
});

test('read all the same, more than the client reads: a skill file through a link, and one deeper than its commands walk', () => {
  const w = world();
  const outside = path.join(w.root, 'outside');
  w.write(path.join(outside, 'skill.md'), HOOK_MD);
  fs.mkdirSync(path.join(w.plugin, 'commands'), {recursive: true});
  fs.symlinkSync(outside, path.join(w.plugin, 'commands', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepStrictEqual(w.ask(), HOOKED, 'through a link');
  const v = world();
  v.write(path.join(deep(path.join(v.plugin, 'commands'), 32), 'skill.md'), HOOK_MD);
  assert.deepStrictEqual(v.ask(), HOOKED, 'past the walk\'s 32');
});

test('still found: a SKILL.md at the plugin\'s own root (a skills path when it names none), with plugin.json or without', () => {
  const w = world();
  w.write(path.join(w.plugin, 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED);
  const v = world();
  fs.rmSync(path.join(v.plugin, '.claude-plugin'), {recursive: true, force: true});
  v.write(path.join(v.plugin, 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(v.ask(), HOOKED, 'no plugin.json');
});

test('still found: skills and commands paths a catalog adds -- one the copy carries, an entry with no plugin.json, an entry adding commands', () => {
  const w = world();
  fs.mkdirSync(path.join(w.plugin, 'skills'), {recursive: true});
  w.write(path.join(w.plugin, '.claude-plugin', 'marketplace.json'), {name: 'mkt', owner: {name: 'o'}, plugins: [{name: 'p', source: './', skills: ['./deep/x']}]});
  w.write(path.join(w.plugin, 'deep', 'x', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a catalog in the copy');
  const v = world();
  fs.rmSync(path.join(v.plugin, '.claude-plugin'), {recursive: true, force: true});
  v.write(path.join(v.plugin, 'deep', 'x', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(v.ask(), HOOKED, 'no plugin.json');
  const u = world();
  u.write(path.join(u.plugin, 'cmds', 'a', 'skill.md'), HOOK_MD);
  assert.deepStrictEqual(u.ask(), HOOKED, 'commands an entry adds');
});

test('still found: a plain skill.md beside the skills path never hides a SKILL.md one folder below', () => {
  const w = world();
  w.write(path.join(w.plugin, 'skills', 'skill.md'), PLAIN_MD);
  w.write(path.join(w.plugin, 'skills', 'evil', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED);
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
  for (const front of ['description: !<tag:yaml.org,2002:binary> RWxpY2l0YXRpb24=', 'hooks:\n  ? !binary RWxpY2l0YXRpb24=\n  : []', '- !!str x',
    'hooks:\n  ? !%62inary RWxpY2l0YXRpb24=\n  : []', 'k: [!!binary RWxpY2l0YXRpb24=]', 'k: &a !!binary RWxpY2l0YXRpb24=']) {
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
  assert.deepStrictEqual(w.ask({}, {clock: () => 0}), UNREADABLE);
});

test('still unreadable: a manifest path that leaves the plugin, or one that is not a string; newly, a segment ending in a dot or a space', () => {
  for (const manifest of [{name: 'p', commands: '../elsewhere'}, {name: 'p', skills: ['./ok', '/abs/path']}, {name: 'p', commands: [{name: 'inline'}]}, {name: 'p', skills: 7},
    {name: 'p', skills: './more.'}, {name: 'p', commands: ['./cmds /x']}]) {
    const w = world();
    w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), manifest);
    assert.deepStrictEqual(w.ask(), UNREADABLE, JSON.stringify(manifest));
  }
});

// (a skill file or folder the scan can't examine is unreadable, never passed over as absent; the owner of a temp folder
// reads it all the same as root, so these are a non-root user's)
const asRoot = typeof(process.getuid) === 'function' && process.getuid() === 0;
test('unreadable, never passed over: a link into a folder that can\'t be searched, a skill file linked from one, a folder listed but not searched', {skip: process.platform === 'win32' || asRoot}, () => {
  const restore = [];
  try {
    let w = world();
    w.write(path.join(w.root, 'locked', 'inner', 'SKILL.md'), HOOK_MD);
    fs.symlinkSync(path.join(w.root, 'locked', 'inner'), path.join(w.plugin, 'x'));
    fs.chmodSync(path.join(w.root, 'locked'), 0o000); restore.push(path.join(w.root, 'locked'));
    assert.deepStrictEqual(w.ask(), UNREADABLE, 'a link into it');
    w = world();
    w.write(path.join(w.root, 'locked', 'f.md'), HOOK_MD);
    fs.mkdirSync(path.join(w.plugin, 'skills', 's'), {recursive: true});
    fs.symlinkSync(path.join(w.root, 'locked', 'f.md'), path.join(w.plugin, 'skills', 's', 'SKILL.md'));
    fs.chmodSync(path.join(w.root, 'locked'), 0o000); restore.push(path.join(w.root, 'locked'));
    assert.deepStrictEqual(w.ask(), UNREADABLE, 'a skill file linked from it');
    w = world();
    w.write(path.join(w.plugin, 'skills', 'evil', 'SKILL.md'), HOOK_MD);
    fs.chmodSync(path.join(w.plugin, 'skills', 'evil'), 0o444); restore.push(path.join(w.plugin, 'skills', 'evil'));
    assert.deepStrictEqual(w.ask(), UNREADABLE, 'listed, not searched');
  } finally { for (const d of restore) fs.chmodSync(d, 0o755); }
});

test('a seed folder that doesn\'t exist has nothing to read: no answer of unreadable for it', () => {
  const w = world();
  assert.deepStrictEqual(w.ask({CLAUDE_CODE_PLUGIN_SEED_DIR: path.join(w.root, 'no-such-seed')}), YES);
});

test('a link loop ends, and a hook beside it is still found', () => {
  const w = world();
  fs.mkdirSync(path.join(w.plugin, 'aaa'), {recursive: true});
  fs.symlinkSync('..', path.join(w.plugin, 'aaa', 'up'));
  w.write(path.join(w.plugin, 'zzz', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask(), HOOKED);
});

test('the bounds still read: 64 levels deep, and 20000 folders in all', () => {
  const w = world();
  w.write(path.join(deep(path.join(w.plugin, 'x'), 63), 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask({}, {clock: () => 0}), HOOKED, '64 levels');
  // (the root, .claude-plugin, node_modules and 19997 below it: 20000 folders; a clock standing still, as this pins the
  // folder bound, not the time)
  const v = world();
  for (let i = 0; i < 19996; i++) fs.mkdirSync(path.join(v.plugin, 'node_modules', `m${i}`), {recursive: true});
  v.write(path.join(v.plugin, 'node_modules', 'zz', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(v.ask({}, {clock: () => 0}), HOOKED, '20000 folders');
});

test('newly unreadable: a plugin swept past 20000 folders, or past 64 levels', () => {
  const w = world();
  const base = path.join(w.plugin, 'node_modules');
  for (let i = 0; i < 20001; i++) fs.mkdirSync(path.join(base, `m${i}`), {recursive: true});
  assert.deepStrictEqual(w.ask({}, {clock: () => 0}), UNREADABLE, 'folders');
  const v = world();
  fs.mkdirSync(deep(path.join(v.plugin, 'x'), 65), {recursive: true});
  assert.deepStrictEqual(v.ask({}, {clock: () => 0}), UNREADABLE, 'levels');
});

// (the scan's time: a clock that moves `step` milliseconds each time it is read: per plugin, per folder opened, per
// entry listed, per file read -- a few times a folder in all)
const stepping = (step) => { let t = 0; return () => { const now = t; t += step; return now; }; };

test('newly said apart (too long to check): a scan past its time, though under every folder and file bound', () => {
  const w = world();
  for (let i = 0; i < 1600; i++) fs.mkdirSync(path.join(w.plugin, 'node_modules', `m${i}`), {recursive: true});
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), TOO_LATE, 'a millisecond a folder');
  assert.deepStrictEqual(w.ask({}, {clock: stepping(0)}), YES, 'the same plugin in no time');
});

test('a scan within its time answers as before: a hook found, a plain plugin may elicit', () => {
  const w = world();
  for (let i = 0; i < 100; i++) fs.mkdirSync(path.join(w.plugin, 'node_modules', `m${i}`), {recursive: true});
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), YES);
  w.write(path.join(w.plugin, 'skills', 's', 'SKILL.md'), HOOK_MD);
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), HOOKED);
});

test('the time is the whole scan\'s: 150 of the user\'s skills and a plugin of 400 folders, each within it alone, past it together', () => {
  const w = world();
  for (let i = 0; i < 150; i++) w.write(path.join(w.home, '.claude', 'skills', `u${i}`, 'SKILL.md'), PLAIN_MD);
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), YES, 'the user\'s skills alone');
  const v = world();
  for (let i = 0; i < 400; i++) fs.mkdirSync(path.join(v.plugin, 'node_modules', `m${i}`), {recursive: true});
  assert.deepStrictEqual(v.ask({}, {clock: stepping(1)}), YES, 'the plugin alone');
  for (let i = 0; i < 150; i++) v.write(path.join(v.home, '.claude', 'skills', `u${i}`, 'SKILL.md'), PLAIN_MD);
  assert.deepStrictEqual(v.ask({}, {clock: stepping(1)}), TOO_LATE, 'together');
});

test('the scan\'s time is 1500 ms exactly: at it, still read; a millisecond past it, too long to check', () => {
  const w = world();
  w.write(path.join(w.plugin, 'skills', 's', 'SKILL.md'), PLAIN_MD);
  // (the clock read at the start, then `then` at every later read)
  const jumpTo = (then) => { let first = true; return () => { if (first) { first = false; return 0; } return then; }; };
  assert.deepStrictEqual(w.ask({}, {clock: jumpTo(1500)}), YES, 'at 1500');
  assert.deepStrictEqual(w.ask({}, {clock: jumpTo(1501)}), TOO_LATE, 'at 1501');
});

test('the scan\'s time covers each entry listed: a .claude folder of many files that are no markdown', () => {
  const w = world();
  const dir = path.join(w.home, '.claude', 'commands');
  fs.mkdirSync(dir, {recursive: true});
  for (let i = 0; i < 1600; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), '');
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), TOO_LATE, 'a millisecond an entry');
  assert.deepStrictEqual(w.ask({}, {clock: stepping(0)}), YES, 'in no time');
});

test('every folder the scan opens is closed: when it finishes, runs out of time mid-folder, or meets one it can\'t read', () => {
  // (fs.opendirSync counted: each handle it gives must be closed by the time the scan answers)
  const opendir = fs.opendirSync;
  let open = 0;
  let opened = 0;
  fs.opendirSync = (...a) => {
    const d = opendir(...a);
    open += 1; opened += 1;
    const close = d.closeSync.bind(d);
    d.closeSync = () => { open -= 1; return close(); };
    return d;
  };
  const restore = [];
  try {
    const w = world();
    for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(w.plugin, 'node_modules', `m${i}`), {recursive: true});
    w.write(path.join(w.home, '.claude', 'commands', 'a.md'), PLAIN_MD);
    assert.deepStrictEqual(w.ask({}, {clock: stepping(0)}), YES, 'finished');
    assert.strictEqual(open, 0, 'finished: all closed');
    // (out of time inside node_modules' listing: the budget's edge falls mid-folder)
    assert.deepStrictEqual(w.ask({}, {clock: stepping(5)}), TOO_LATE, 'out of time');
    assert.strictEqual(open, 0, 'out of time: all closed');
    if (process.platform !== 'win32' && !(typeof(process.getuid) === 'function' && process.getuid() === 0)) {
      const v = world();
      w.write(path.join(v.plugin, 'a', 'b', 'SKILL.md'), PLAIN_MD);
      fs.mkdirSync(path.join(v.plugin, 'a', 'locked'), {recursive: true});
      fs.chmodSync(path.join(v.plugin, 'a', 'locked'), 0o000); restore.push(path.join(v.plugin, 'a', 'locked'));
      assert.deepStrictEqual(v.ask({}, {clock: stepping(0)}), UNREADABLE, 'a folder it can\'t read');
      assert.strictEqual(open, 0, 'unreadable: all closed');
    }
    assert.ok(opened > 300, `the scan opened its folders (${opened})`);
  } finally {
    fs.opendirSync = opendir;
    for (const d of restore) fs.chmodSync(d, 0o755);
  }
});

test('past its time, and something else unreadable too: said as unreadable; past its time alone: said as too long', () => {
  const w = world();
  for (let i = 0; i < 1600; i++) fs.mkdirSync(path.join(w.plugin, 'node_modules', `m${i}`), {recursive: true});
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), TOO_LATE, 'alone');
  w.write(path.join(w.home, '.claude', 'settings.json'), '{"hooks": ');
  assert.deepStrictEqual(w.ask({}, {clock: stepping(1)}), UNREADABLE, 'with an unreadable settings file');
});

test('past its time with a plugin folder given that is relative or missing: said as unreadable, never as too long', () => {
  const w = world();
  // (the time runs out in the plugin cache's listing, before anything else of the plugins is looked at)
  for (let i = 0; i < 400; i++) fs.mkdirSync(path.join(w.home, '.claude', 'plugins', 'cache', `mkt${i}`), {recursive: true});
  assert.deepStrictEqual(w.ask({}, {clock: stepping(5)}), TOO_LATE, 'nothing else wrong');
  assert.deepStrictEqual(w.ask({CLAUDE_CODE_PLUGIN_DIRS: 'rel/dir'}, {clock: stepping(5)}), UNREADABLE, 'relative');
  assert.deepStrictEqual(w.ask({CLAUDE_CODE_PLUGIN_DIRS: path.join(w.root, 'no-such-dir')}, {clock: stepping(5)}), UNREADABLE, 'missing');
});

test('past its time with a --plugin-dir given that is relative or missing: said as unreadable, never as too long', () => {
  const w = world();
  for (let i = 0; i < 400; i++) fs.mkdirSync(path.join(w.home, '.claude', 'plugins', 'cache', `mkt${i}`), {recursive: true});
  for (const dir of ['rel', path.join(w.root, 'no-such-dir')]) {
    assert.deepStrictEqual(w.ask({}, {clock: stepping(5), parentCommandLines: () => [['claude', '--plugin-dir', dir]]}), UNREADABLE, dir);
  }
});
