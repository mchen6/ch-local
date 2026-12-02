'use strict';
// The listing in the official MCP Registry: server.json, and package.json's mcpName, which is how the registry checks
// that the npm package is ours. Checked offline against the registry's own schema, vendored once:
//   test/fixtures/mcp-server-schema-2025-12-11.json
//   from https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json (the version the registry's
//   publisher guide uses), sha256 3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0
// No dependency is added for it: a validator of exactly the keywords that schema uses, which refuses any other, so a
// newer schema can't pass unread. Nothing here, nor anything at runtime, fetches.
require('./tmp-dirs');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const SCHEMA_FILE = path.join(__dirname, 'fixtures', 'mcp-server-schema-2025-12-11.json');
const SCHEMA_SHA256 = '3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0';
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const pkg = () => read(path.join(ROOT, 'package.json'));
const server = () => read(path.join(ROOT, 'server.json'));
const schema = () => read(SCHEMA_FILE);

// The keywords the vendored schema uses: those that judge a value, and those that only describe it
const JUDGING = new Set(['$ref', 'allOf', 'anyOf', 'not', 'const', 'enum', 'type', 'required', 'properties', 'additionalProperties', 'items', 'pattern', 'minLength', 'maxLength', 'format']);
const DESCRIBING = new Set(['$comment', '$id', '$schema', 'title', 'description', 'default', 'example', 'examples', 'definitions']);

// -> [problem] for value against node (root: for $ref)
function validate(value, node, root, at = '$') {
  if (node === true || node === undefined) return [];
  if (node === false) return [`${at}: not allowed`];
  const out = [];
  for (const k of Object.keys(node)) if (!JUDGING.has(k) && !DESCRIBING.has(k)) out.push(`${at}: the schema uses "${k}", which this check doesn't know`);
  if (node.format !== undefined && node.format !== 'uri') out.push(`${at}: the schema uses format "${node.format}", which this check doesn't know`);
  if (node.$ref !== undefined) {
    const m = /^#\/definitions\/(.+)$/.exec(node.$ref);
    if (m == null || !Object.prototype.hasOwnProperty.call(root.definitions, m[1])) return out.concat(`${at}: a $ref this check can't follow (${node.$ref})`);
    out.push(...validate(value, root.definitions[m[1]], root, at));
  }
  for (const s of node.allOf || []) out.push(...validate(value, s, root, at));
  if (node.anyOf !== undefined && !node.anyOf.some((s) => validate(value, s, root, at).length === 0)) out.push(`${at}: matches none of anyOf`);
  if (node.not !== undefined && validate(value, node.not, root, at).length === 0) out.push(`${at}: matches what "not" refuses`);
  if (node.const !== undefined && value !== node.const) out.push(`${at}: is not ${JSON.stringify(node.const)}`);
  if (node.enum !== undefined && !node.enum.includes(value)) out.push(`${at}: is not one of ${JSON.stringify(node.enum)}`);
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
  if (node.type !== undefined) {
    const ok = {object: isObject, array: Array.isArray(value), string: typeof value === 'string', boolean: typeof value === 'boolean',
      number: typeof value === 'number', integer: Number.isInteger(value), null: value === null}[node.type];
    if (ok !== true) return out.concat(`${at}: is not ${node.type}`);
  }
  if (typeof value === 'string') {
    if (node.minLength !== undefined && [...value].length < node.minLength) out.push(`${at}: shorter than ${node.minLength}`);
    if (node.maxLength !== undefined && [...value].length > node.maxLength) out.push(`${at}: longer than ${node.maxLength}`);
    if (node.pattern !== undefined && !new RegExp(node.pattern, 'u').test(value)) out.push(`${at}: doesn't match ${node.pattern}`);
    if (node.format === 'uri' && !/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value)) out.push(`${at}: is not a URI`);
  }
  if (isObject) {
    for (const r of node.required || []) if (!Object.prototype.hasOwnProperty.call(value, r)) out.push(`${at}: ${r} is missing`);
    for (const [k, v] of Object.entries(value)) {
      if (node.properties !== undefined && Object.prototype.hasOwnProperty.call(node.properties, k)) out.push(...validate(v, node.properties[k], root, `${at}.${k}`));
      else if (node.additionalProperties !== undefined) out.push(...validate(v, node.additionalProperties, root, `${at}.${k}`));
    }
  }
  if (Array.isArray(value) && node.items !== undefined) value.forEach((v, i) => out.push(...validate(v, node.items, root, `${at}[${i}]`)));
  return out;
}

// Every subschema of the vendored schema, wherever it sits -- under definitions, properties, additionalProperties,
// items, allOf, anyOf or not -- uses only keywords this check knows: so a newer schema with another keyword fails here,
// even where server.json never reaches (an unknown keyword under "not" or a passing anyOf branch would otherwise go
// unread) -> [problem]
function unknownKeywords(node, at = '#') {
  if (node === true || node === false || node == null || typeof node !== 'object') return [];
  const out = [];
  for (const k of Object.keys(node)) if (!JUDGING.has(k) && !DESCRIBING.has(k)) out.push(`${at}: "${k}"`);
  if (node.format !== undefined && node.format !== 'uri') out.push(`${at}: format "${node.format}"`);
  for (const k of ['definitions', 'properties']) for (const [n, v] of Object.entries(node[k] || {})) out.push(...unknownKeywords(v, `${at}/${k}/${n}`));
  for (const k of ['additionalProperties', 'items', 'not']) if (node[k] !== undefined) out.push(...unknownKeywords(node[k], `${at}/${k}`));
  for (const k of ['allOf', 'anyOf']) (node[k] || []).forEach((v, i) => out.push(...unknownKeywords(v, `${at}/${k}/${i}`)));
  return out;
}

test('every keyword anywhere in the vendored schema is one this check reads', () => {
  assert.deepStrictEqual(unknownKeywords(schema()), []);
  // (and the walk is real: one unknown keyword anywhere is named)
  assert.deepStrictEqual(unknownKeywords({definitions: {A: {not: {const: 'x', uniqueItems: true}}}}), ['#/definitions/A/not: "uniqueItems"']);
  // (a format other than uri is one it doesn't judge, so it is named too)
  assert.deepStrictEqual(unknownKeywords({properties: {at: {type: 'string', format: 'date-time'}}}), ['#/properties/at: format "date-time"']);
});

test('the vendored schema is the one fetched once, pinned by its sha256 and $id', () => {
  const bytes = fs.readFileSync(SCHEMA_FILE);
  assert.strictEqual(crypto.createHash('sha256').update(bytes).digest('hex'), SCHEMA_SHA256);
  assert.strictEqual(schema().$id, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
});

test('server.json holds to the registry\'s schema, by every keyword it uses', () => {
  const s = schema();
  assert.deepStrictEqual(validate(server(), s, s), []);
  assert.strictEqual(server().$schema, s.$id, 'the schema it names is the one it is checked against');
});

test('the check is real: a server.json without its description, with "latest" for a version, or a long description, is refused', () => {
  const s = schema();
  const {description, ...noDescription} = server();
  assert.ok(description.length > 0);
  assert.match(validate(noDescription, s, s).join('\n'), /description is missing/);
  const latest = server();
  latest.packages[0].version = 'latest';
  assert.match(validate(latest, s, s).join('\n'), /refuses/);
  const long = server();
  long.description = 'x'.repeat(101);
  assert.match(validate(long, s, s).join('\n'), /longer than 100/);
});

// The registry's own checks at publish, which run after the schema's and
// refuse the publish, each named by the code the registry answers with:
// modelcontextprotocol/registry at 0a04a16817d437563b0106b6ec978149ec70ee0e,
// internal/validators/validators.go (ValidateServerJSON's semantic half,
// collectAvailableVariables, validatePackageTransport) and utils.go
// (IsValidRepositoryURL, IsValidTemplatedURL). Where this is stricter, it
// says so. -> [code]
function registryRefusals(s) {
  const out = [];
  const parts = String(s.name || '').split('/');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') out.push('invalid-server-name');
  if (typeof s.title === 'string' && s.title !== '' && s.title.trim() === '') out.push('title-whitespace-only');
  if (s.repository !== undefined) {
    // (stricter: GitLab's form isn't accepted here; neither repository uses it)
    if (s.repository.source !== 'github' || !/^https?:\/\/(www\.)?github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(String(s.repository.url))) out.push('invalid-repository-url');
  }
  if (s.websiteUrl !== undefined && s.websiteUrl !== '') {
    let u = null;
    try { u = new URL(s.websiteUrl); } catch { out.push('website-url-must-be-absolute'); }
    if (u !== null && u.protocol !== 'https:') out.push('website-url-invalid-scheme');
    if (/["'<> \t\n\r]/.test(s.websiteUrl)) out.push('website-url-invalid-characters');
  }
  // (stricter: an exact version, which the registry's range check implies for npm)
  const version = (v) => (v === 'latest' ? ['reserved-version-string'] : /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(v)) ? [] : ['version-looks-like-range']);
  out.push(...version(s.version));
  for (const p of s.packages || []) {
    out.push(...version(p.version));
    if (/ /.test(String(p.identifier))) out.push('package-name-has-spaces');
    const args = [...(p.runtimeArguments || []), ...(p.packageArguments || [])];
    for (const a of args) {
      if (a.type === 'named') {
        if (typeof a.name !== 'string' || a.name === '') out.push('named-argument-name-required');
        else {
          if (/[<> $]/.test(a.name)) out.push('invalid-named-argument-name');
          if (typeof a.value === 'string' && a.value !== '' && a.value.startsWith(a.name)) out.push('argument-value-starts-with-name');
          if (typeof a.default === 'string' && a.default !== '' && a.default.startsWith(a.name)) out.push('argument-default-starts-with-name');
        }
      } else if (a.type === 'positional') {
        if (a.value === undefined && !a.valueHint) out.push('positional-argument-value-or-hint-required');
      } else out.push('invalid-argument-type');
    }
    const t = p.transport || {};
    if (t.type === 'stdio') {
      if (t.url) out.push('stdio-transport-url-not-empty');
    } else if (t.type === 'streamable-http' || t.type === 'sse') {
      if (!t.url) out.push('streamable-transport-url-required');
      else {
        // a {var} resolves to an environment variable's name, an argument's
        // name exactly as written ("--port"), or an argument's valueHint --
        // never an argument's own "variables" map
        const names = new Set([...(p.environmentVariables || []).map((e) => e.name), ...args.flatMap((a) => [a.name, a.valueHint])].filter((n) => typeof n === 'string' && n !== ''));
        const vars = [...t.url.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        // (and the URL, its templates filled as the registry fills them, is http(s) with a host)
        const filled = t.url.replaceAll('{host}', 'example.com').replaceAll('{port}', '8080').replace(/:(\{[^}]+\})(\/|$)/g, ':8080$2').replace(/\{[^}]+\}/g, 'placeholder');
        let u = null;
        try { u = new URL(filled); } catch { /* refused below */ }
        if (!vars.every((v) => names.has(v)) || u === null || !['http:', 'https:'].includes(u.protocol) || u.hostname === '') out.push('invalid-templated-url');
      }
    } else out.push('unsupported-transport-type');
  }
  return out;
}

// each refusal, from server.json changed in one place -> [[what, code]]
const REFUSED = [
  ['two slashes in the name', (s) => { s.name += '/x'; }, 'invalid-server-name'],
  ['a title of spaces', (s) => { s.title = '  '; }, 'title-whitespace-only'],
  ['a repository URL at a branch', (s) => { s.repository.url = 'https://github.com/mchen6/x/tree/main'; }, 'invalid-repository-url'],
  ['an http website', (s) => { s.websiteUrl = 'http://example.invalid/'; }, 'website-url-invalid-scheme'],
  ['a website with a space', (s) => { s.websiteUrl = 'https://example.invalid/a b'; }, 'website-url-invalid-characters'],
  ['a relative website', (s) => { s.websiteUrl = 'example.invalid'; }, 'website-url-must-be-absolute'],
  ['"latest"', (s) => { s.version = 'latest'; }, 'reserved-version-string'],
  ['a range', (s) => { s.packages[0].version = '^1.0.0'; }, 'version-looks-like-range'],
  ['a package name with a space', (s) => { s.packages[0].identifier = 'a b'; }, 'package-name-has-spaces'],
  ['a stdio URL', (s) => { s.packages[0].transport = {type: 'stdio', url: 'http://127.0.0.1:1/mcp'}; }, 'stdio-transport-url-not-empty'],
  ['an http transport with no URL', (s) => { s.packages[0].transport = {type: 'streamable-http'}; }, 'streamable-transport-url-required'],
  ['a URL variable nothing names', (s) => { s.packages[0].transport = {type: 'streamable-http', url: 'http://{nowhere}/mcp'}; }, 'invalid-templated-url'],
  ['a URL variable only an argument\'s own variables map names', (s) => {
    s.packages[0].transport = {type: 'streamable-http', url: 'http://127.0.0.1:{p}/mcp'};
    s.packages[0].runtimeArguments = [{type: 'named', name: '--port', variables: {p: {default: '1'}}}];
  }, 'invalid-templated-url'],
  ['a flag name with its value', (s) => { (s.packages[0].runtimeArguments ||= []).push({type: 'named', name: '--debug 1'}); }, 'invalid-named-argument-name'],
  ['a default that repeats the flag', (s) => { (s.packages[0].runtimeArguments ||= []).push({type: 'named', name: '--debug', default: '--debug=1'}); }, 'argument-default-starts-with-name'],
  ['a positional with neither value nor valueHint', (s) => { (s.packages[0].packageArguments ||= []).push({type: 'positional'}); }, 'positional-argument-value-or-hint-required'],
];

test('server.json passes the registry\'s own checks at publish, which run after the schema\'s', () => {
  assert.deepStrictEqual(registryRefusals(server()), []);
});

test('those checks are real: server.json changed in one place is refused for that alone', () => {
  for (const [what, change, code] of REFUSED) {
    const s = server();
    change(s);
    assert.deepStrictEqual(registryRefusals(s), [code], what);
  }
});

test('package.json\'s mcpName is server.json\'s name, and both versions are package.json\'s', () => {
  const p = pkg();
  const srv = server();
  assert.strictEqual(p.mcpName, srv.name);
  assert.match(srv.name, /^io\.github\.mchen6\//, 'under the GitHub account that publishes it');
  assert.strictEqual(srv.version, p.version);
  assert.strictEqual(srv.packages.length, 1);
  assert.strictEqual(srv.packages[0].identifier, p.name);
  assert.strictEqual(srv.packages[0].version, p.version);
  // (an exact version: the registry refuses a range, which its schema only describes)
  assert.match(srv.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  assert.ok(p.files.includes('server.json'), 'shipped in the package');
});

test('the listing starts what a client\'s entry starts: npx @countinghouse/ch-local session, over stdio', () => {
  const [p] = server().packages;
  assert.strictEqual(p.registryType, 'npm');
  assert.strictEqual(p.runtimeHint, 'npx');
  assert.deepStrictEqual(p.transport, {type: 'stdio'});
  assert.deepStrictEqual(p.packageArguments.map((a) => [a.type, a.value]), [['positional', 'session']]);
  assert.strictEqual(require('../package.json').bin['ch-local'], 'bin/ch-local.js');
});
