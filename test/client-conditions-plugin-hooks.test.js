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
const {catalogued} = require('../lib/client-conditions-fixtures');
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
  const ask = (extraEnv = {}) => catalogued(path.join(home, '.claude')) || clientConditions({client: CC, home, cwd, env: Object.assign({}, env, extraEnv), managedFile: managed, parentCommandLines: () => [['claude']], stopAt: root});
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
  // (another plugin's entry, from elsewhere: not one read in place)
  w.catalog([{name: 'other', source: {source: 'github', repo: 'o/other'}, hooks: HOOKS}, {name: 'p', source: './p', hooks: PLAIN}]);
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

test('a hook found is the answer, whatever else: beside a hooks module, or with another catalog unreadable', () => {
  let w = world();
  w.write(path.join(w.plugin, 'hooks', 'hooks.json'), {hooks: HOOKS.hooks, modules: ['./mod.js']});
  assert.deepStrictEqual(w.ask(), HOOKED, 'beside a hooks module');
  w = world();
  w.write(path.join(w.plugin, '.claude-plugin', 'plugin.json'), {name: 'p', hooks: {modules: ['./mod.js']}});
  w.catalog([{name: 'p', source: './p', hooks: HOOKS}]);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a module in plugin.json, a hook in the entry');
  w = world();
  w.write(path.join(w.plugin, 'hooks', 'hooks.json'), HOOKS);
  w.catalog([]);
  fs.writeFileSync(path.join(w.root, 'mkt-src', '.claude-plugin', 'marketplace.json'), '{"plugins": ');
  assert.deepStrictEqual(w.ask(), HOOKED, 'a catalog unreadable never hides a plugin\'s own hook');
});

test('the marketplaces\' record: one that isn\'t a record, or a relative installLocation, is unreadable; every entry of a name read', () => {
  let w = world();
  w.write(path.join(w.plugins, 'known_marketplaces.json'), {mkt: {installLocation: 'rel/dir'}});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'relative');
  w = world();
  w.write(path.join(w.plugins, 'known_marketplaces.json'), {mkt: 'x'});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'not a record');
  w = world();
  w.catalog([{name: 'p', source: './p', hooks: PLAIN}, {name: 'p', source: './p', hooks: HOOKS}]);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a later entry of the same name');
});

test('a .claude/skills plugin\'s plugin.json naming skills outside it: unreadable; the plugin this process is, found there: no unreadable', () => {
  let w = world();
  w.write(path.join(w.home, '.claude', 'skills', 'my-plugin', '.claude-plugin', 'plugin.json'), {name: 'my-plugin', skills: path.join(w.root, 'elsewhere')});
  assert.deepStrictEqual(w.ask(), UNREADABLE);
  w = world();
  const mine = path.join(w.home, '.claude', 'skills', 'my-plugin');
  w.write(path.join(mine, '.claude-plugin', 'plugin.json'), {name: 'my-plugin'});
  assert.deepStrictEqual(w.ask({CLAUDE_PLUGIN_ROOT: mine}), YES);
});

test('the plugin cache set elsewhere: the records and synced plugins in <config>/plugins still read', () => {
  const w = world();
  const cache = path.join(w.root, 'cache-elsewhere');
  fs.mkdirSync(path.join(cache, 'cache'), {recursive: true});
  w.write(path.join(w.plugins, 'synced', 'acct-1', 'mkt', 'p', 'hooks', 'hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask({CLAUDE_CODE_PLUGIN_CACHE_DIR: cache}), HOOKED);
});

const GH = {source: 'github', repo: 'o/r'};
// (a marketplace record and its catalog, written as given: a test that sets its own leaves catalogued() alone)
const record = (w, markets) => w.write(path.join(w.plugins, 'known_marketplaces.json'), markets);
const cached = (w, m, p, v = '1.0.0') => { const d = path.join(w.plugins, 'cache', m, p, v); w.write(path.join(d, '.claude-plugin', 'plugin.json'), {name: p}); return d; };

test('a real-shaped install (a hosted marketplace, its folder holding the catalog, an entry with no hooks) stays readable', () => {
  const w = world();
  const at = path.join(w.plugins, 'marketplaces', 'mkt');
  record(w, {mkt: {source: GH, installLocation: at}});
  w.write(path.join(at, '.claude-plugin', 'marketplace.json'), {name: 'mkt', owner: {name: 'o'}, plugins: [{name: 'p', source: GH}]});
  assert.deepStrictEqual(w.ask(), YES);
});

test('a cached plugin whose marketplace matched no catalog the scan read: unreadable, failing closed (a record gone, a catalog missing)', () => {
  let w = world();
  record(w, {});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'no record of its marketplace');
  w = world();
  record(w, {mkt: {source: GH, installLocation: path.join(w.root, 'gone')}});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'its catalog missing');
  // (a hook found is the answer all the same)
  w = world();
  record(w, {});
  w.write(path.join(w.plugin, 'hooks', 'hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a hook found');
});

test('a catalog that is a file: read itself, wherever the record names it', () => {
  let w = world();
  const file = path.join(w.plugins, 'marketplaces', 'mkt.json');
  record(w, {mkt: {source: {source: 'url', url: 'https://example.invalid/m.json'}, installLocation: file}});
  w.write(file, {name: 'mkt', owner: {name: 'o'}, plugins: [{name: 'p', source: GH, hooks: HOOKS}]});
  assert.deepStrictEqual(w.ask(), HOOKED, 'a url source');
  w = world();
  const own = path.join(w.root, 'elsewhere', 'marketplace.json');
  record(w, {mkt: {source: {source: 'file', path: own}, installLocation: own}});
  w.write(own, {name: 'mkt', owner: {name: 'o'}, plugins: [{name: 'p', source: GH, hooks: HOOKS}]});
  assert.deepStrictEqual(w.ask(), HOOKED, 'a file source');
});

test('names as the client spells its cache folders: a dot in the marketplace\'s or the plugin\'s name is a -', () => {
  let w = world();
  cached(w, 'acme-tools', 'p');
  const at = path.join(w.plugins, 'marketplaces', 'acme.tools');
  record(w, {mkt: {source: GH, installLocation: path.join(w.plugins, 'marketplaces', 'mkt')}, 'acme.tools': {source: GH, installLocation: at}});
  w.write(path.join(w.plugins, 'marketplaces', 'mkt', '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH}]});
  w.write(path.join(at, '.claude-plugin', 'marketplace.json'), {name: 'acme.tools', plugins: [{name: 'p', source: GH, hooks: HOOKS}]});
  assert.deepStrictEqual(w.ask(), HOOKED, 'acme.tools');
  w = world();
  cached(w, 'mkt', 'p-q');
  const m = path.join(w.plugins, 'marketplaces', 'mkt');
  record(w, {mkt: {source: GH, installLocation: m}});
  w.write(path.join(m, '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH}, {name: 'p.q', source: GH, hooks: HOOKS}]});
  assert.deepStrictEqual(w.ask(), HOOKED, 'p.q');
});

test('a seed folder\'s cached plugin is judged with its entries, from the seed\'s own catalogs (a folder or a .json file)', () => {
  for (const asFile of [false, true]) {
    const w = world();
    const seed = path.join(w.root, 'seed');
    w.write(path.join(seed, 'cache', 'smkt', 'sp', '1.0.0', '.claude-plugin', 'plugin.json'), {name: 'sp'});
    const cat = {name: 'smkt', owner: {name: 'o'}, plugins: [{name: 'sp', source: GH, hooks: HOOKS}]};
    if (asFile) w.write(path.join(seed, 'marketplaces', 'smkt.json'), cat);
    else w.write(path.join(seed, 'marketplaces', 'smkt', '.claude-plugin', 'marketplace.json'), cat);
    assert.deepStrictEqual(w.ask({CLAUDE_CODE_PLUGIN_SEED_DIR: seed}), HOOKED, asFile ? 'a .json' : 'a folder');
  }
});

test('a project\'s .claude/skills: a hidden folder is adopted too; the folder itself may be a plugin', () => {
  let w = world();
  const d = path.join(w.project, '.claude', 'skills', '.x');
  w.write(path.join(d, '.claude-plugin', 'plugin.json'), {name: 'x'});
  w.write(path.join(d, 'hooks', 'hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask(), HOOKED, 'a hidden folder, in a project\'s');
  w = world();
  const skills = path.join(w.project, '.claude', 'skills');
  w.write(path.join(skills, '.claude-plugin', 'plugin.json'), {name: 'skills'});
  w.write(path.join(skills, 'hooks', 'hooks.json'), HOOKS);
  assert.deepStrictEqual(w.ask(), HOOKED, 'the folder itself');
});

test('a plugin read in place from a local marketplace (a directory or file source, a relative entry): judged with its entry', () => {
  for (const kind of ['directory', 'file']) {
    const w = world();
    const at = path.join(w.root, 'dev-mkt');
    const file = path.join(at, '.claude-plugin', 'marketplace.json');
    w.write(file, {name: 'dev', owner: {name: 'o'}, plugins: [{name: 'dp', source: './dp'}]});
    w.write(path.join(at, 'dp', '.claude-plugin', 'plugin.json'), {name: 'dp'});
    w.write(path.join(at, 'dp', 'hooks', 'hooks.json'), HOOKS);
    record(w, {mkt: {source: GH, installLocation: path.join(w.plugins, 'marketplaces', 'mkt')}, dev: {source: {source: kind, path: kind === 'file' ? file : at}, installLocation: kind === 'file' ? file : at}});
    w.write(path.join(w.plugins, 'marketplaces', 'mkt', '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH}]});
    assert.deepStrictEqual(w.ask(), HOOKED, kind);
  }
  // (an entry that leaves the marketplace's folder: unreadable)
  const w = world();
  const at = path.join(w.root, 'dev-mkt');
  w.write(path.join(at, '.claude-plugin', 'marketplace.json'), {name: 'dev', plugins: [{name: 'dp', source: '../outside'}]});
  record(w, {mkt: {source: GH, installLocation: path.join(w.plugins, 'marketplaces', 'mkt')}, dev: {source: {source: 'directory', path: at}, installLocation: at}});
  w.write(path.join(w.plugins, 'marketplaces', 'mkt', '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH}]});
  assert.deepStrictEqual(w.ask(), UNREADABLE, 'leaves it');
});

test('a marketplace the user\'s settings declare (extraKnownMarketplaces), not in the record: its catalog read', () => {
  const w = world();
  const at = path.join(w.root, 'dev-mkt');
  w.write(path.join(at, '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH, hooks: HOOKS}]});
  record(w, {});
  w.write(path.join(w.home, '.claude', 'settings.json'), {extraKnownMarketplaces: {mkt: {source: {source: 'directory', path: at}}}});
  assert.deepStrictEqual(w.ask(), HOOKED);
});

test('a local marketplace\'s bare entry name is under the catalog\'s plugin root (or its own folder): read in place', () => {
  for (const [root, where] of [['./plugins', ['plugins', 'p']], [undefined, ['p']], ['.', ['p']]]) {
    const w = world();
    const at = path.join(w.root, 'dev');
    w.write(path.join(at, '.claude-plugin', 'marketplace.json'), Object.assign({name: 'dev', owner: {name: 'o'}, plugins: [{name: 'p', source: 'p'}]}, root !== undefined ? {metadata: {pluginRoot: root}} : {}));
    w.write(path.join(at, ...where, 'hooks', 'hooks.json'), HOOKS);
    record(w, {mkt: {source: GH, installLocation: path.join(w.plugins, 'marketplaces', 'mkt')}, dev: {source: {source: 'directory', path: at}, installLocation: at}});
    w.write(path.join(w.plugins, 'marketplaces', 'mkt', '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH}]});
    assert.deepStrictEqual(w.ask(), HOOKED, String(root));
  }
});

test('a recorded catalog file inside .claude-plugin: its relative entries judged under that folder and the one above', () => {
  for (const under of [['.claude-plugin', 'p'], ['p']]) {
    const w = world();
    const at = path.join(w.root, 'dev');
    const file = path.join(at, '.claude-plugin', 'marketplace.json');
    w.write(file, {name: 'dev', owner: {name: 'o'}, plugins: [{name: 'p', source: './p'}]});
    w.write(path.join(at, ...under, 'hooks', 'hooks.json'), HOOKS);
    record(w, {mkt: {source: GH, installLocation: path.join(w.plugins, 'marketplaces', 'mkt')}, dev: {source: {source: 'file', path: file}, installLocation: file}});
    w.write(path.join(w.plugins, 'marketplaces', 'mkt', '.claude-plugin', 'marketplace.json'), {name: 'mkt', plugins: [{name: 'p', source: GH}]});
    assert.deepStrictEqual(w.ask(), HOOKED, under.join('/'));
  }
});
