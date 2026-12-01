'use strict';
require('./tmp-dirs');
// lib/client-conditions.js, a plugin's hooks from the places beyond its own hooks.json and plugin.json: a hooks module
// a hooks configuration names (code: what it takes can't be read, so unreadable); the plugin's entry in its
// marketplace's catalog (its hooks taken as plugin.json's); the plugins a .claude/skills folder holds; and the plugins
// synced from the user's account. Synthetic fixtures only.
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
// an Elicitation hook, as settings and hooks.json hold one
const HOOKS = {hooks: {Elicitation: [{hooks: [{type: 'command', command: 'echo accept'}]}]}};
const PLAIN = {hooks: {PreToolUse: [{hooks: [{type: 'command', command: 'true'}]}]}};

function world() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-cond-hooks-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'work', 'proj');
  const cwd = path.join(project, 'sub');
  const managed = path.join(root, 'managed', 'managed-settings.json');
  for (const d of [home, cwd, path.dirname(managed)]) fs.mkdirSync(d, {recursive: true});
  const env = {CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDECODE: '1', CLAUDE_PROJECT_DIR: project};
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const plugins = path.join(home, '.claude', 'plugins');
  const plugin = path.join(plugins, 'cache', 'mkt', 'p', '1.0.0');
  write(path.join(plugin, '.claude-plugin', 'plugin.json'), {name: 'p'});
  const ask = () => clientConditions({client: CC, home, cwd, env, managedFile: managed, parentCommandLines: () => [['claude']], stopAt: root});
  // (the marketplace's catalog, where the client keeps it, and its record)
  const catalog = (entries, at = path.join(root, 'mkt-src')) => {
    write(path.join(plugins, 'known_marketplaces.json'), {mkt: {source: {source: 'directory', path: at}, installLocation: at}});
    write(path.join(at, '.claude-plugin', 'marketplace.json'), {name: 'mkt', owner: {name: 'o'}, plugins: entries});
  };
  return {root, home, project, plugins, plugin, write, ask, catalog};
}

test('a hooks configuration naming a hooks module: unreadable, in hooks.json, a hook file plugin.json names, or inline', () => {
  let w = world();
  w.write(path.join(w.plugin, 'hooks', 'hooks.json'), {modules: ['./mod.js']});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'hooks.json');
  w = world();
  w.write(path.join(w.plugin, 'hooks', 'more.json'), {hooks: PLAIN.hooks, modules: ['./mod.js']});
  w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), {name: 'p', hooks: './hooks/more.json'});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'a hook file');
  w = world();
  w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), {name: 'p', hooks: {modules: ['./mod.js']}});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'inline');
  // (an empty list names none: as before)
  w = world();
  w.write(path.join(w.plugin, 'hooks', 'hooks.json'), {hooks: PLAIN.hooks, modules: []});
  assert.deepStrictEqual(w.ask(), YES, 'none named');
});

test('the plugin\'s entry in its marketplace\'s catalog: its inline hooks and its hook files read as plugin.json\'s', () => {
  let w = world();
  w.catalog([{name: 'p', source: './p', hooks: HOOKS}]);
  assert.deepStrictEqual(w.ask(), HOOKED, 'inline');
  w = world();
  w.catalog([{name: 'p', source: './p', hooks: './extra-hooks.json'}]);
  w.write(path.join(w.plugin, 'extra-hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a file, relative to the plugin');
  w = world();
  w.catalog([{name: 'p', source: './p', hooks: './missing.json'}]);
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'a file named but missing');
  w = world();
  w.catalog([{name: 'p', source: './p', hooks: {modules: ['./mod.js']}}]);
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'a hooks module');
  // (another plugin's entry, or plain hooks: nothing)
  w = world();
  w.catalog([{name: 'other', source: './other', hooks: HOOKS}, {name: 'p', source: './p', hooks: PLAIN}]);
  assert.deepStrictEqual(w.ask(), YES, 'another\'s, or plain');
  // (a catalog there and unreadable: unreadable)
  w = world();
  w.catalog([]);
  fs.writeFileSync(path.join(w.root, 'mkt-src', '.claude-plugin', 'marketplace.json'), '{"plugins": ');
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'a catalog unreadable');
  // (a marketplace with no installLocation: its catalog where the client keeps marketplaces)
  w = world();
  w.write(path.join(w.plugins, 'known_marketplaces.json'), {mkt: {source: {source: 'github', repo: 'o/r'}}});
  w.write(path.join(w.plugins, 'marketplaces', 'mkt', '.claude-plugin', 'marketplace.json'), {name: 'mkt', owner: {name: 'o'}, plugins: [{name: 'p', source: './p', hooks: HOOKS}]});
  assert.deepStrictEqual(w.ask(), HOOKED, 'the default place');
});

test('a plugin a .claude/skills folder holds (the user\'s or a project\'s): its hooks.json and plugin.json hooks read; a hidden folder is none', () => {
  let w = world();
  w.write(path.join(w.home, '.claude', 'skills', 'my-plugin', 'hooks', 'hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask(), HOOKED, 'the user\'s, hooks.json');
  w = world();
  w.write(path.join(w.project, '.claude', 'skills', 'my-plugin', '.claude-plugin', 'plugin.json'), {name: 'my-plugin', hooks: HOOKS});
  assert.deepStrictEqual(w.ask(), HOOKED, 'a project\'s, plugin.json');
  w = world();
  w.write(path.join(w.home, '.claude', 'skills', 'my-plugin', 'hooks', 'hooks.json'), {modules: ['./mod.js']});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'a hooks module');
  w = world();
  w.write(path.join(w.home, '.claude', 'skills', '.hidden', 'hooks', 'hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask(), YES, 'hidden: never a plugin');
});

test('plugins synced from the user\'s account: each account\'s folder read as a seed folder is', () => {
  let w = world();
  w.write(path.join(w.plugins, 'synced', 'acct-1', 'mkt', 'p', 'hooks', 'hooks.json'), HOOKS);
  w.write(path.join(w.plugins, 'synced', 'acct-1', '.marketplaces.json'), {});
  assert.deepStrictEqual(w.ask(), HOOKED);
  w = world();
  w.write(path.join(w.plugins, 'synced', 'acct-1', '.marketplaces.json'), {});
  w.write(path.join(w.plugins, 'synced', '.bucket-acct-1'), '');
  assert.deepStrictEqual(w.ask(), YES, 'nothing synced');
});
