// Frozen: 1.0.1's credentials.json parser, verbatim from lib/credential-store.js at v1.0.1 (lines 51-83 and 138-188),
// but for this header, PACKAGE inlined from lib/names.js at v1.0.1 and the export below. A home written by a later ch-local must still
// parse here: a rollback to 1.0.x reads the same file (the Reviewer's ruling on 2b). Never edit; test/credentials.test.js
// pins its sha256.
'use strict';
const MAX_ENTRIES = 64;
// a variable, as the runtime reads a declaration's (countinghouse
// lib/remote/declaration.js VARIABLE, copied: test/credentials.test.js
// pins the copy), so every declaration the runtime takes can get a key (the
// Reviewer's high review of L5a, 2)
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// a value: 8 to 4096 visible ASCII characters, no space, so that it is a
// safe header value (section 6.2)
const VALUE = /^[\x21-\x7e]{8,4096}$/;
// version 1's own value grammar (its entries are read as they were written)
const V1_VALUE = /^[A-Za-z0-9_]{8,255}$/;
const SOURCES = ['gh', 'stored'];
// the one origin a gh login's token is ever for (section 6.8): an entry
// that pairs gh with another is refused at add, and at use for its module
// alone (lib/module-credentials.js stateOf), so one hand-written entry never
// takes the whole store down (the Fable pass on L5a, F5)
const GH_ORIGIN = 'https://api.githubcopilot.com';
// an https origin as the runtime reads a declaration's: scheme, host and
// port, nothing else (the same string URL.origin gives back)
function isOrigin(o) {
  if (typeof o !== 'string') return false;
  let u;
  try { u = new URL(o); } catch (e) { return false; }
  return u.protocol === 'https:' && u.origin === o;
}
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/; // lib/names.js at v1.0.1, inlined

class StoreProblem extends Error {
  constructor(message, code = 'CREDENTIALS_NOT_PRIVATE') {
    super(message);
    this.code = code;
  }
}
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const exactly = (o, keys) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());

// text -> {version: 2, modules: Map(module -> Map(variable -> entry))} or
// {version: 1, values: Map(variable -> {value, module})}; throws StoreProblem
function parse(text, file) {
  const bad = (why) => new StoreProblem(`${file} is not a credentials file (${why}); remove it and add the credentials again`, 'CREDENTIALS_INVALID');
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw bad('not JSON'); }
  if (isObject(doc) && doc.v === 1) return {version: 1, values: parseV1(doc, bad)};
  if (!isObject(doc) || !exactly(doc, ['v', 'modules']) || doc.v !== 2 || !isObject(doc.modules)) throw bad('not {v: 2, modules}');
  const modules = new Map();
  let count = 0;
  for (const module of Object.keys(doc.modules)) {
    if (!PACKAGE.test(module)) throw bad('an entry that is not a package name');
    const vars = doc.modules[module];
    if (!isObject(vars)) throw bad(`the entry for ${module} is not an object`);
    const out = new Map();
    for (const variable of Object.keys(vars)) {
      count += 1;
      if (count > MAX_ENTRIES) throw bad(`more than ${MAX_ENTRIES} entries`);
      if (!VARIABLE.test(variable)) throw bad(`an entry of ${module} that is not a variable name`);
      const e = vars[variable];
      // the module and the name only: never the value
      const at = `${module} ${variable}`;
      if (!isObject(e) || !isOrigin(e.origin) || !SOURCES.includes(e.source)) throw bad(`the entry for ${at} is not {origin, source}`);
      if (e.source === 'gh' && !exactly(e, ['origin', 'source'])) throw bad(`the entry for ${at} is not {origin, source: "gh"}`);
      if (e.source === 'stored' && (!exactly(e, ['origin', 'source', 'value']) || typeof e.value !== 'string' || !VALUE.test(e.value))) throw bad(`the entry for ${at} is not {origin, source: "stored", value}`);
      out.set(variable, e.source === 'gh' ? {origin: e.origin, source: 'gh'} : {origin: e.origin, source: 'stored', value: e.value});
    }
    if (out.size > 0) modules.set(module, out);
  }
  return {version: 2, modules};
}
function parseV1(doc, bad) {
  if (!exactly(doc, ['v', 'values']) || !isObject(doc.values)) throw bad('not {v: 1, values}');
  const names = Object.keys(doc.values);
  if (names.length > MAX_ENTRIES) throw bad(`more than ${MAX_ENTRIES} entries`);
  const out = new Map();
  for (const name of names) {
    const e = doc.values[name];
    if (!VARIABLE.test(name)) throw bad('an entry that is not a variable name');
    if (!isObject(e) || !exactly(e, ['value', 'module']) || typeof e.value !== 'string' || !V1_VALUE.test(e.value) || typeof e.module !== 'string' || !PACKAGE.test(e.module)) {
      // the name only: never the value
      throw bad(`the entry for ${name} is not {value, module}`);
    }
    out.set(name, {value: e.value, module: e.module});
  }
  return out;
}

module.exports = {parse};
