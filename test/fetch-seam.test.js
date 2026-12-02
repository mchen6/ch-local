'use strict';
require('./tmp-dirs');
// Every TLS call ch-local makes in its own process goes through one seam, io.fetch (bin/ch-local.js realIo). That is
// what lets a command outside FETCHES skip the TLS-trust start: its io.fetch refuses to run, and nothing else in it can
// reach the network. So no file of lib/, bin/ or clients/ loads a TLS client module or calls the global fetch, but those named
// here, each with why. (The runtime and npm are child processes, given the setting's trust at each spawn.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// file -> {why, lines: the one line of it allowed, or null for the whole file}
const ALLOWED = {
  'bin/ch-local.js': {why: 'the seam itself: realIo\'s fetch, the global fetch, for the fetching commands only', lines: ['    fetch: (url, options) => globalThis.fetch(url, options),']},
  'lib/extra-ca.js': {why: 'node:tls for the certificate store this process trusts (getCACertificates, setDefaultCACertificates); it connects nowhere', lines: null}
};
const MODULE = `(?:node:)?(?:https|tls|http2|undici)`;
// a TLS client module by require (a string or a template), dynamic import, or process.getBuiltinModule
const TLS_CLIENT = new RegExp(`(?:require|import|getBuiltinModule)\\s*\\(\\s*['"\`]${MODULE}['"\`]`);
// the global fetch: called bare, read off globalThis or global (by a dot or a bracket), or taken by destructuring
const GLOBAL_FETCH = /(?<![.\w$'"`])fetch\s*\(|\b(?:globalThis|global)\s*(?:\.\s*fetch\b|\[\s*['"`]fetch['"`]\s*\])|\{[^}]*\bfetch\b[^}]*\}\s*=\s*(?:globalThis|global)\b/;
const hits = (text) => text.split('\n').filter((l) => TLS_CLIENT.test(l) || GLOBAL_FETCH.test(l));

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

test('no file of lib/, bin/ or clients/ loads a TLS client or calls the global fetch, but the seam\'s own', () => {
  const found = [];
  for (const rel of [...files('lib'), ...files('bin'), ...files('clients')]) {
    const lines = hits(code(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
    const allowed = ALLOWED[rel];
    const left = allowed == null ? lines : allowed.lines == null ? [] : lines.filter((l) => !allowed.lines.includes(l));
    if (left.length > 0) found.push(`${rel}: ${left.map((l) => l.trim()).join(' | ')}`);
  }
  assert.deepStrictEqual(found, []);
  // (each allowed file still does what it is allowed for, its one line exactly where one is named: an entry with no use
  // left is taken out)
  for (const [rel, {lines}] of Object.entries(ALLOWED)) {
    const got = hits(code(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
    if (lines == null) assert.ok(got.length > 0, `${rel} is allowed but uses neither`);
    else assert.deepStrictEqual(got, lines, rel);
  }
});

test('the check finds what it looks for', () => {
  for (const line of ["const https = require('https');", "require('node:tls').connect(1)", "await fetch(url)", "globalThis.fetch(u)", "import('undici')",
    "process.getBuiltinModule('node:https')", "require(`https`)", "globalThis['fetch'](u)", "const {fetch} = globalThis;", "const f = global.fetch;"]) {
    assert.ok(TLS_CLIENT.test(line) || GLOBAL_FETCH.test(line), line);
  }
  for (const line of ['io.fetch(url)', 'npmFetch.fetchTarball(x)', 'const fetchRelease = async () => {}', "const why = 'could not fetch the list';", 'fetch: (u) => io.fetch(u)']) {
    assert.ok(!TLS_CLIENT.test(line) && !GLOBAL_FETCH.test(line), line);
  }
});
