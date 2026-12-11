'use strict';
// What scripts/capture-home.js refuses to put in a fixture (fixtures are
// public): a path of the machine it ran on -- the capture's temporary work
// folder (the home is under it), the user's home, the node binary, and any
// path the capture adds (the npm cache a released capture reads) -- and any
// string the capture adds (the test registry's address). Each path in either
// spelling, as given and by its real path (/private/var on macOS, the long
// name for an 8.3 one on Windows), and as JSON writes it, since a reader can
// record any of them.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function leaksOf({work, paths = [], also = []}) {
  const realOf = (x) => { try { return fs.realpathSync.native(x); } catch (e) { return x; } };
  const raw = [...new Set([work, os.homedir(), process.execPath, ...paths].flatMap((x) => [x, realOf(x)]))].filter((x) => typeof x === 'string' && x.length >= 4);
  return [...raw, ...raw.map((x) => JSON.stringify(x).slice(1, -1)), ...also];
}

// A capture built in `dest` that holds any of them is refused: dest removed,
// and the error names the file, never the string it holds.
function refuseLeaks(dest, {work, paths = [], also = []}) {
  const leaks = leaksOf({work, paths, also});
  const walk = (dir) => fs.readdirSync(dir, {withFileTypes: true}).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    const text = fs.readFileSync(p, 'latin1');
    if (leaks.some((l) => text.includes(l))) {
      const rel = path.relative(dest, p);
      fs.rmSync(dest, {recursive: true, force: true});
      throw new Error(`${rel} holds a path of this machine's or the test registry's address; nothing was captured`);
    }
  });
  walk(dest);
}

module.exports = {leaksOf, refuseLeaks};
