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
  for (const k of ['definitions', 'properties']) for (const [n, v] of Object.entries(node[k] || {})) out.push(...unknownKeywords(v, `${at}/${k}/${n}`));
  for (const k of ['additionalProperties', 'items', 'not']) if (node[k] !== undefined) out.push(...unknownKeywords(node[k], `${at}/${k}`));
  for (const k of ['allOf', 'anyOf']) (node[k] || []).forEach((v, i) => out.push(...unknownKeywords(v, `${at}/${k}/${i}`)));
  return out;
}

test('every keyword anywhere in the vendored schema is one this check reads', () => {
  assert.deepStrictEqual(unknownKeywords(schema()), []);
  // (and the walk is real: one unknown keyword anywhere is named)
  assert.deepStrictEqual(unknownKeywords({definitions: {A: {not: {const: 'x', uniqueItems: true}}}}), ['#/definitions/A/not: "uniqueItems"']);
});

test('the vendored schema is the one fetched once, and the registry\'s current version', () => {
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
