'use strict';
require('./tmp-dirs');
// scripts/capture-home.js refuses a capture that holds a path of the machine
// it ran on (the temporary work folder, the user's home, the node binary, the
// npm cache a released capture reads) or the test registry's address: each driven here through the refusal it
// calls (scripts/capture-leaks.js), which removes the capture and names the
// file, never what it holds.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {refuseLeaks} = require('../scripts/capture-leaks');

const REGISTRY = ['http://127.0.0.1:4873', '127.0.0.1:4873'];
// (a folder of its own outside the work folder and the user's home, as the npm cache can be)
const CACHE = path.join(os.tmpdir(), 'ch-capture-leaks-npm-cache');

// a capture in a fresh folder: home/<name> holding `text`; -> {work, dest}
function capture(name, text) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-capture-leaks-'));
  const dest = path.join(work, 'fixture');
  fs.mkdirSync(path.join(dest, 'home'), {recursive: true});
  fs.writeFileSync(path.join(dest, 'home', 'settings.json'), JSON.stringify({moduleSandbox: 'enforce'}));
  fs.writeFileSync(path.join(dest, 'home', name), text);
  return {work, dest};
}

test('a capture holding none of them is kept as it is', () => {
  const {work, dest} = capture('modules.json', JSON.stringify({v: 2, packs: {}}));
  try {
    refuseLeaks(dest, {work, paths: [CACHE], also: REGISTRY});
    assert.ok(fs.existsSync(path.join(dest, 'home', 'modules.json')), 'the capture is still there');
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
  }
});

const cases = [
  ['the temporary work folder', (work) => JSON.stringify({from: path.join(work, 'home', 'own')})],
  ['the user\'s home', () => JSON.stringify({from: path.join(os.homedir(), 'own-src')})],
  ['the node binary', () => JSON.stringify({node: process.execPath})],
  ['the test registry\'s address', () => JSON.stringify({registry: `${REGISTRY[0]}/`})],
  ['the npm cache it read', () => JSON.stringify({cache: path.join(CACHE, '_cacache')})],
];
for (const [what, text] of cases) {
  test(`a capture holding ${what} is refused: the capture removed, the file named`, () => {
    const {work, dest} = capture('modules.json', '');
    try {
      fs.writeFileSync(path.join(dest, 'home', 'modules.json'), text(work));
      assert.throws(() => refuseLeaks(dest, {work, paths: [CACHE], also: REGISTRY}),
        (err) => err.message === `${path.join('home', 'modules.json')} holds a path of this machine's or the test registry's address; nothing was captured`);
      assert.ok(!fs.existsSync(dest), 'the capture is removed');
    } finally {
      fs.rmSync(work, {recursive: true, force: true});
    }
  });
}
