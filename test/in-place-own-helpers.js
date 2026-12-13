'use strict';
// What the start-in-place tests of own modules share: one placed as add-module
// places it (placeOwn), and the asks the runtime got for it.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {tmp} = require('./fake-io');
const {layout} = require('../lib/home');
const {named} = require('./in-place-helpers');
const ownTree = require('../lib/own-tree');

function placeOwn(home, name, {calls = [], body = '', remotes = undefined} = {}) {
  const where = layout({COUNTINGHOUSE_HOME: home});
  const src = path.join(fs.realpathSync.native(tmp('ch-ownsrc-')), name);
  fs.mkdirSync(path.join(src, 'handlers', 'toolService'), {recursive: true});
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({name, version: '1.0.0', countinghouse: {role: 'scenario', calls, ...(remotes != null ? {remotes} : {})}}));
  fs.writeFileSync(path.join(src, 'api.json'), JSON.stringify({device: {friendlyName: name, serviceList: {'urn:countinghouse-test:serviceID:toolService': {actionList: [{name: 'run'}]}}}}));
  fs.writeFileSync(path.join(src, 'handlers', 'toolService', 'run.js'), `module.exports = async () => ({output: {}});\n${body}`);
  const c = ownTree.checkFolder(src, home);
  assert.strictEqual(c.problems, undefined, JSON.stringify(c.problems));
  const tree = ownTree.treeHash(c.real, c.entries);
  ownTree.placeCopy(where, name, c.real, c.entries, tree);
  return {where, tree, entry: {tree, version: '1.0.0', friendlyName: name, addedAt: new Date(0).toISOString(), from: c.real, calls}};
}
const ownAsks = (s, name = 'my-tool') => s.requests.filter((m) => ['load', 'unload', 'reload'].includes(m.type) && named(m) === name);
const OWN_SKIP = process.platform === 'win32' && 'own modules run only under enforce (Windows: countinghouse#195)';

const asksOf = (s, at = 0) => s.requests.slice(at).filter((m) => ['load', 'unload', 'reload'].includes(m.type)).map((m) => `${m.type} ${named(m)}`);

module.exports = {placeOwn, ownAsks, OWN_SKIP, asksOf};
