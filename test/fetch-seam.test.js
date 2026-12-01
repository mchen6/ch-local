'use strict';
// Every TLS call ch-local makes in its own process goes through one seam, io.fetch (bin/ch-local.js realIo). That is
// what lets a command outside FETCHES skip the TLS-trust start: its io.fetch refuses to run, and nothing else in it can
// reach the network. So no file of lib/ or bin/ loads a TLS client module or calls the global fetch, but those named
// here, each with why. (The runtime and npm are child processes, given the setting's trust at each spawn.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ALLOWED = {
  'bin/ch-local.js': 'the seam itself: realIo\'s fetch, the global fetch, for the fetching commands only',
  'lib/extra-ca.js': 'node:tls for the certificate store this process trusts (getCACertificates, setDefaultCACertificates); it connects nowhere'
};
const TLS_CLIENT = /require\(\s*['"](?:node:)?(?:https|tls|http2|undici)['"]\s*\)|\bimport\s*\(\s*['"](?:node:)?(?:https|tls|http2|undici)['"]/;
const GLOBAL_FETCH = /(?:globalThis\.|global\.|(?<![.\w$]))fetch\s*\(/;

function files(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), {withFileTypes: true})) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...files(rel));
    else if (/\.[cm]?js$/.test(e.name)) out.push(rel);
  }
  return out;
}
// (comments aside: a line that only says the words is no call)
const code = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('no file of lib/ or bin/ loads a TLS client or calls the global fetch, but the seam\'s own', () => {
  const found = [];
  for (const rel of [...files('lib'), ...files('bin')]) {
    const text = code(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    if ((TLS_CLIENT.test(text) || GLOBAL_FETCH.test(text)) && !Object.prototype.hasOwnProperty.call(ALLOWED, rel)) found.push(rel);
  }
  assert.deepStrictEqual(found, []);
  // (each allowed file still does what it is allowed for: an entry with no use left is taken out)
  for (const rel of Object.keys(ALLOWED)) {
    const text = code(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.ok(TLS_CLIENT.test(text) || GLOBAL_FETCH.test(text), `${rel} is allowed but uses neither`);
  }
});

test('the check finds what it looks for', () => {
  for (const line of ["const https = require('https');", "require('node:tls').connect(1)", "await fetch(url)", "globalThis.fetch(u)", "import('undici')"]) {
    assert.ok(TLS_CLIENT.test(line) || GLOBAL_FETCH.test(line), line);
  }
  for (const line of ['io.fetch(url)', 'npmFetch.fetchTarball(x)', 'const fetchRelease = async () => {}']) {
    assert.ok(!TLS_CLIENT.test(line) && !GLOBAL_FETCH.test(line), line);
  }
});
