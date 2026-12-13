'use strict';
// Credentials per module (#413 sections 6.1, 6.4, 6.7 and 10; L5a): what each
// installed module declares, what the store binds to it, whether that is
// usable, and the slots a start gives its runtime.
//
// - A module's credential is (module, variable); its destination is the
//   origin of the module's one declared remote (countinghouse.remotes: one
//   remote per module in release 1). `credential` is a variable's name, or
//   {env, header?, scheme?}; fallbackEnv is never read here (section 6.1).
// - A binding (lib/credential-store.js) is usable when it is for the
//   declared variable and the declared origin, and, for the source gh, gh
//   gave a token at this start (section 6.7).
// - A start gives every installed module with a usable binding a slot,
//   COUNTINGHOUSE_CREDENTIAL_<n>, whether or not it loads now, so one turned
//   on later loads in place with its key (section 6.4). It first removes
//   every inherited COUNTINGHOUSE_CREDENTIAL_* from the runtime's
//   environment (by any case), so a planted value is never read as a key.
//   The environment it is given is an allowlist already (start), so no
//   client credential reaches the runtime. A slot's
//   identity, (module, variable, origin, source, sha256 of the value), is
//   kept in the start's memory only, never written. (On disk, endpoints.json
//   and endpoints.seen name a key only by its HMAC under the home's own
//   secret, endpoints.key: lib/credential-store.js.)
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./credential-store');
const {versionDir, looksPlaced} = require('./store-paths');
const {chLocal, restartEither, restartOne, terminalText} = require('./command-line');

const SLOT_PREFIX = 'COUNTINGHOUSE_CREDENTIAL_';
const SLOT = /^COUNTINGHOUSE_CREDENTIAL_[1-9][0-9]{0,3}$/;
// the one origin a gh login is offered for (section 6.8)
const GH_ORIGIN = store.GH_ORIGIN;
// the names version 1 stored a GitHub token under (section 10)
const V1_GITHUB = ['COUNTINGHOUSE_GITHUB_TOKEN', 'GITHUB_TOKEN'];
const short = (name) => String(name).replace(/^@[^/]+\//, '');
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

// A module's declared credential, from its active version's manifest in the
// store: {variable, origin, remote} | null (it declares none) | {problem}.
// The user's own modules (B-own-add; the own-modules design §2.8):
// own.json's, by name; none when it can't be read (a start loads none then).
function ownModules(where) {
  try {
    const r = require('./own-record').readOwnRecord(where);
    return r != null ? r.modules : Object.create(null);
  } catch (err) { return Object.create(null); }
}
const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k) && o[k] != null;
// An installed module -> {id, label} (a pack module's version; an own
// module's code: "own:<tree>", shown "(own, <hash12>)"), or null. A pack
// module's name is the pack module's (an own module of it never loads).
function installedAt(where, record, module) {
  if (record != null && hasOwn(record.modules, module)) return {id: record.modules[module].version, label: record.modules[module].version};
  const o = ownModules(where);
  return hasOwn(o, module) ? {id: `own:${o[module].tree}`, label: `(own, ${o[module].tree.slice(0, 12)})`} : null;
}
// (own: own.json's modules, when the caller has read them: never read again here)
function declared(where, record, module, own = null) {
  const e = record.modules != null ? record.modules[module] : null;
  let file;
  let mine = null;
  if (e != null) {
    file = path.join(versionDir(where, module, e.version), 'package.json');
  } else {
    // an own module's, from its copy (what loads)
    const o = own != null ? own : ownModules(where);
    if (!hasOwn(o, module)) return null;
    mine = o[module];
    file = path.join(require('./own-tree').copyDir(where, module, mine.tree), 'package.json');
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {problem: mine != null ? copyMissing(where, mine) : filesMissing(where)};
  }
  // (the one reader, describe-module's credentialOf: the Reviewer's high
  // review of #98, 2)
  const c = require('./describe-module').credentialOf(isObject(manifest.countinghouse) ? manifest.countinghouse.remotes : []);
  // (by its code, never its words: the medium on #98's high round, 7)
  if (c.problem != null) return {problem: c.code === 'multiple' ? c.problem : 'its remote declaration cannot be read'};
  return c.credential;
}

// (the one wording of each, said at install's end and by credentials list)
const copyMissing = (where, own) => `its copy is missing: run \`${chLocal(where, `add-module ${require('./command-line').folderArg(own.from)}`)}\` again`;
const filesMissing = (where) => `its files are missing; run \`${chLocal(where, 'install')}\` again`;

// An installed module a start does not load because its files aren't in
// place (a pack module's version folder or its marker; an own module's copy,
// gone or not as it was added): why, in declared()'s and a start's words;
// else null
function notPlaced(where, record, m) {
  if (record != null && hasOwn(record.modules, m)) return looksPlaced(where, m, record.modules[m].version) ? null : filesMissing(where);
  const own = ownModules(where);
  if (!hasOwn(own, m)) return null;
  const {copyState, copyChanged} = require('./own-tree');
  const state = copyState(where, m, own[m].tree);
  return state === 'intact' ? null : state === 'gone' ? copyMissing(where, own[m]) : copyChanged(where, own[m].from);
}

// Every installed module's declared credential: Map(module -> declared()),
// only those that declare one (or whose declaration has a problem).
// own: own.json's modules, when the caller has read them
function declarations(where, record, own = ownModules(where)) {
  const out = new Map();
  for (const m of Object.keys(record.modules || {})) {
    if (!looksPlaced(where, m, record.modules[m].version)) continue;
    const d = declared(where, record, m, own);
    if (d != null) out.set(m, d);
  }
  // the own modules', each by its copy; one of a pack module's name is that
  // module's, never declared in its place
  for (const m of Object.keys(own)) {
    if (hasOwn(record.modules, m) || !fs.existsSync(require('./own-tree').copyDir(where, m, own[m].tree))) continue;
    const d = declared(where, record, m, own);
    if (d != null) out.set(m, d);
  }
  return out;
}

// The store's bindings as Map(module -> Map(variable -> entry)). A version 1
// file reads as section 10 says: each entry a binding for its recorded
// module, to https://api.githubcopilot.com (the only origin ch-local ever sent
// it to), under whichever of its two GitHub names the installed module
// declares (else the name it was stored under), source stored; with its record, the store's read of it by the name it
// is stored under (step 3). names: a Map the name each is stored under is put in, module -> declared -> stored.
function migrateV1(read, decls, names = null) {
  const out = new Map();
  for (const [variable, e] of read.values) {
    const d = decls.get(e.module);
    const name = d != null && d.variable != null && V1_GITHUB.includes(d.variable) && V1_GITHUB.includes(variable) ? d.variable : variable;
    if (!out.has(e.module)) out.set(e.module, new Map());
    out.get(e.module).set(name, {origin: GH_ORIGIN, source: 'stored', value: e.value, ...recordOf(e)});
    if (names != null) {
      if (!names.has(e.module)) names.set(e.module, new Map());
      names.get(e.module).set(name, variable);
    }
  }
  return out;
}
// an entry's record as the store read it: its endpoint, or why it has none it can use
const RECORD_FIELDS = ['endpoint', 'endpointBad', 'endpointBadWhole', 'endpointChmod', 'endpointLost'];
const recordOf = (e) => Object.fromEntries(RECORD_FIELDS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));
// The name a binding's key is stored under, which its record is kept by: the declared one, or for a key read from an
// earlier name (a version 1 store's, or one carried in a version 2 store), that earlier name
function storedName(read, module, variable) {
  const c = (read.carried || []).find((x) => x.module === module && x.to === variable);
  if (c != null) return c.from;
  const n = read.stored != null ? read.stored.get(module) : null;
  return n != null && n.has(variable) ? n.get(variable) : variable;
}
// A version 2 store's GitHub key under its earlier name (the Reviewer's high
// reviews of #98, 3, and its round 2, 3): ch-access-github 0.2.0 declares
// GITHUB_TOKEN where 0.1.0 declared COUNTINGHOUSE_GITHUB_TOKEN. Only that
// rename, for GitHub's origin, as migrateV1 reads a version 1 file: a module
// that declares GITHUB_TOKEN for GH_ORIGIN and holds a binding only under
// COUNTINGHOUSE_GITHUB_TOKEN for GH_ORIGIN reads it under GITHUB_TOKEN.
// Any other rename stays "declares another credential" (L5a: the key is
// added again). Every reader sees it so, and nothing is rewritten: the
// stored name changes only when the user runs `credentials add`, so nothing
// races a remove, which deletes a module's binding whatever its name (the
// Reviewer's cut on #98's round 3).
// -> [{module, from, to, entry}], modules changed in place.
const V1_OLD = 'COUNTINGHOUSE_GITHUB_TOKEN';
const V1_NEW = 'GITHUB_TOKEN';
function carryV2(modules, decls) {
  const carried = [];
  for (const [m, d] of decls) {
    if (d == null || d.problem != null || d.variable !== V1_NEW || d.origin !== GH_ORIGIN) continue;
    const vars = modules.get(m);
    if (vars == null || vars.has(V1_NEW) || !vars.has(V1_OLD) || vars.get(V1_OLD).origin !== GH_ORIGIN) continue;
    const entry = vars.get(V1_OLD);
    vars.set(V1_NEW, entry);
    vars.delete(V1_OLD);
    carried.push({module: m, from: V1_OLD, to: V1_NEW, entry});
  }
  return carried;
}
// -> {bindings, carried} or {problem}: the store read, its checks applied.
// decls: declarations(where, record) when the caller has them (read once:
// the medium on #98's high round, 3)
function bindings(where, record, {platform, decls = null} = {}) {
  let read;
  try { read = store.readStore(where.home, {platform}); } catch (err) { return {problem: err.message, transient: err.transient === true}; }
  const d = decls != null ? decls : declarations(where, record);
  if (read.version === 2) {
    const modules = new Map([...read.modules].map(([m, v]) => [m, new Map(v)]));
    return {bindings: modules, carried: carryV2(modules, d)};
  }
  const stored = new Map();
  return {bindings: migrateV1(read, d, stored), v1: true, carried: [], stored};
}
// What a start says of a key read from its earlier name, once per start:
// read -> [line] (the store as bindings() read it; never written); where:
// the home's layout, for the command's launcher form (lib/command-line.js)
function carriedLines(read, where) {
  if (read == null || !Array.isArray(read.carried)) return [];
  // (credentials add asks for the key again: it moves nothing; the medium
  // on #98's cut, 2)
  return read.carried.map(({module, to}) => `${short(module)}'s key is read from its earlier name; \`${chLocal(where, `credentials add ${short(module)}`)}\` stores it again under ${to}`);
}

// What a declaration changed against the key stored for the module (the
// Reviewer's high review of L5a, 5): the origin, the variable's name, or
// both. Any of them needs the key added again (the binding is all three).
// -> {reason, which}, never a value.
function declarationChange(decl, storedVariable, storedOrigin) {
  const origin = storedOrigin !== decl.origin;
  const variable = storedVariable !== decl.variable;
  if (origin && variable) {
    return {reason: `it now sends ${decl.variable} to ${decl.origin}; the stored key is ${storedVariable}, for ${storedOrigin}`,
      which: 'declares another credential and address'};
  }
  if (origin) {
    return {reason: `it sends its credential somewhere new (${decl.origin}; the stored one is for ${storedOrigin})`,
      which: 'sends its credential somewhere new'};
  }
  return {reason: `it now names its credential ${decl.variable} (the stored key is ${storedVariable}, for the same address, ${decl.origin})`,
    which: 'names its credential differently'};
}

// One module's state (section 6.7): {state: 'ok', binding} | 'none' |
// 'elsewhere' {binding} | 'gh-gave-none' {why} | 'store-problem' {problem}
// | 'unreadable' {problem}; each with the sentence a start says.
// gh: {token} or {why}, asked only when a binding's source is gh. where: the
// home's layout, for the command's launcher form (lib/command-line.js).
// gh's reason as a notice can carry it: its known ones short, any other cut
// (lib/github-token.js)
function shortGhWhy(why) {
  if (/not logged in/.test(why)) return 'gh is not logged in';
  if (/did not answer within/.test(why)) return 'gh did not answer';
  if (/was not found/.test(why)) return 'gh was not found';
  if (/which ch-local leaves out of the PATH/.test(why)) return 'gh is in a folder others can write to';
  return require('./command-line').terminalText(why, 40);
}

// what is said of a part whose declaration is refused, after its name: ch-local's own words only, never the
// declaration's (an automatic upgrade carries them into its result by kind: lib/auto-apply.js)
const REFUSED_WHICH = {'no-tools': 'names no tools on its remote: it is not loaded', refused: 'has a remote declaration this countinghouse refuses: it is not loaded'};

// A declaration no key is given for (step 3): a remote that names no tools, or one the runtime's rules refuse -- the
// runtime refuses to load it too; never a bare slot, which would be every tool -> {state: 'unreadable', reason, kind,
// which} | null (kind: REFUSED_WHICH's key). Asked before any key is: `credentials add` refuses it, and nothing offers to add one for it.
function declarationRefused(decl) {
  if (decl.endpoint == null || !Array.isArray(decl.endpoint.tools)) {
    // (the remote's name as the runtime's rule takes it, else cleaned: module text never forges the line -- as
    // credentials add shows it)
    const named = decl.remote == null ? '' : /^[a-z][a-z0-9-]{0,31}$/.test(String(decl.remote)) ? ` "${decl.remote}"` : ` ${JSON.stringify(terminalText(String(decl.remote), 32))}`;
    return {state: 'unreadable', reason: `its remote${named} names no tools: it is not loaded until a version that lists them in "tools" is installed (if it's your own module, list them in its package.json and add it again)`,
      kind: 'no-tools', which: REFUSED_WHICH['no-tools']};
  }
  const declProblem = store.endpointProblem(decl.endpoint, decl.origin);
  if (declProblem != null) return {state: 'unreadable', reason: `its remote's declaration ${declProblem}: it is not loaded`, kind: 'refused', which: REFUSED_WHICH.refused};
  return null;
}

function stateOf(module, decl, read, gh, where, shared = null) {
  const m = short(module);
  const add = () => chLocal(where, `credentials add ${m}`);
  if (decl.problem != null) return {state: 'unreadable', reason: decl.problem};
  const refused = declarationRefused(decl);
  if (refused != null) return refused;
  if (read.problem != null) return {state: 'store-problem', reason: `the stored credentials are not used (${read.problem})`};
  const vars = read.bindings.get(module);
  const binding = vars != null ? vars.get(decl.variable) : null;
  const other = vars != null ? [...vars].find(([v, b]) => v !== decl.variable || b.origin !== decl.origin) : null;
  if (binding == null || binding.origin !== decl.origin) {
    if (other != null) {
      const what = declarationChange(decl, other[0], other[1].origin);
      return {state: 'elsewhere', binding: {variable: other[0], ...other[1]},
        reason: `${what.reason}. It gets no key, and is not loaded, until you run \`${add()}\` again`,
        which: `${what.which}: run \`${add()}\` again`};
    }
    return {state: 'none', reason: `it needs a credential (${decl.variable}, sent to ${decl.origin}): run \`${add()}\``,
      which: `needs a credential: run \`${add()}\``};
  }
  if (binding.source === 'gh' && decl.origin !== GH_ORIGIN) {
    // (the store refuses such an entry; a hand-written one never gets gh's
    // token: the Fable pass on L5a, F5)
    return {state: 'store-problem', reason: `its stored credential uses your gh login, which is given only to ${GH_ORIGIN}: run \`${add()}\` again`,
      which: `has a stored credential that cannot be used: run \`${add()}\` again`};
  }
  if (binding.source === 'gh' && (gh == null || gh.token == null)) {
    // (inside start, where a notice is cut at 200 characters: the command
    // first, gh's reason short; status, which no cut reaches, keeps the
    // whole -- the reviewer's high on #147, M3)
    const why = gh != null && gh.why != null ? gh.why : 'gh was not asked';
    return {state: 'gh-gave-none', reason: shared != null
      ? `gh gave no token: run \`${add()}\` (${shortGhWhy(why)})`
      : `your gh login gave no token (${why}): run \`gh auth login\` and ${restartOne(where, shared)}; or \`${add()}\``,
    which: shared != null ? `has no gh token: run \`${add()}\`` : `has no token from your gh login: run \`gh auth login\`, or \`${add()}\``};
  }
  // (a key whose recorded endpoint can't be used -- endpoints.json unreadable or malformed, or its entry: no key, and
  // never narrowed afresh from what is declared now, which could be wider: fail closed, the Reviewer's ruling on 2b)
  if (binding.endpointLost === true) return keptBack(where, module, {lost: true});
  if (binding.endpointBad != null) {
    // (whatever is wrong with the record, adding the key again rewrites it: the other keys stay refused until each is)
    // (a file others can only read: making it private also does -- business's words)
    const orChmod = binding.endpointChmod != null ? `, or make the file this user's alone (chmod 600 "${binding.endpointChmod}")` : '';
    return {state: 'endpoint-problem', reason: `it gets no key, and is not loaded: ${binding.endpointBad}; add it again: run \`${add()}\`${orChmod}`,
      which: `has a credential whose recorded endpoint can't be used: run \`${add()}\` again`};
  }
  // (a key bound to an endpoint and tools: a version that declares another endpoint, or tools outside them, gets no
  // key, as the runtime refuses it -- said in the runtime's words, business's; 2b)
  const bound = binding.endpoint;
  const now = decl.endpoint;
  if (bound != null && now != null) {
    const again = `. It gets no key, and is not loaded, until you run \`${add()}\` again`;
    const changes = endpointChanges(bound, now);
    if (changes.length > 0) {
      return {state: 'endpoint-changed', reason: `it asks to send its credential ${decl.variable} to ${decl.origin} differently from what you allowed (${changes.slice(0, 3).join('; ')}${changes.length > 3 ? `; and ${changes.length - 3} more` : ''})${again}`,
        which: `sends its credential differently from what you allowed: run \`${add()}\` again`};
    }
    // (both lists: the store refuses a record without one, and a declaration without one is refused above)
    {
      const outside = now.tools.filter((t) => !bound.tools.includes(t));
      if (outside.length > 0) {
        const which = `for tools you haven't allowed (${terminalText(outside.join(', '), 300)})`;
        return {state: 'tools-changed', reason: `it asks to use its credential ${decl.variable} ${which}${again}`,
          which: `uses its credential for tools you haven't allowed: run \`${add()}\` again`};
      }
    }
  }
  return {state: 'ok', binding: {variable: decl.variable, ...binding}};
}

// What differs between the endpoint a key was given for and the one declared now, by the runtime's rules (the whole
// URL; header names without case) -> [text]: the path (a query is never shown: it can carry a secret), each header
// gone, added or changed (its name only)
// Is the endpoint declared now within the one a key was given for: the same URL and headers (names without case), and
// tools within its list? (No list on either side is never within: fail closed.)
function endpointWithin(bound, now) {
  if (bound == null || now == null || bound.url !== now.url || headersKey(bound.headers) !== headersKey(now.headers)) return false;
  return Array.isArray(bound.tools) && Array.isArray(now.tools) && now.tools.every((t) => bound.tools.includes(t));
}

function endpointChanges(bound, now) {
  if (bound.url === now.url && headersKey(bound.headers) === headersKey(now.headers)) return [];
  const out = [];
  let was = null;
  let is = null;
  try { was = new URL(bound.url); is = new URL(now.url); } catch (e) { return ['its URL changed']; }
  if (is.pathname !== was.pathname) out.push(`the path is now ${terminalText(is.pathname, 200)}`);
  else if (is.search !== was.search) out.push('its query changed');
  const lower = (h) => new Map(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), [k, v]]));
  const before = lower(bound.headers);
  const after = lower(now.headers);
  // (a header's name is module text: cleaned and bounded before it reaches a notice or status -- M3)
  const said = (name) => terminalText(String(name), 64);
  for (const [k, [name]] of before) if (!after.has(k)) out.push(`the header ${said(name)} is no longer sent`);
  for (const [k, [name, v]] of after) {
    if (!before.has(k)) out.push(`the header ${said(name)} is now sent`);
    else if (before.get(k)[1] !== v) out.push(`the header ${said(name)} has another value`);
  }
  if (out.length === 0) out.push('its URL changed');
  return out;
}
const headersKey = (h) => JSON.stringify(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), v]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
// a binding as it was (never its value): origin, source and, for a stored
// one, the value's digest
// (and the endpoint it is used for: a key added again for other tools is a change a running start sees -- the medium
// on 2b)
const fingerprint = (b, ep = b.endpoint) => `${b.origin} ${b.source} ${b.source === 'stored' ? digest(b.value) : ''} ${ep != null ? digest(JSON.stringify([ep.url, Object.entries(ep.headers).map(([k, v]) => [k.toLowerCase(), v]).sort(), [...ep.tools].sort()])) : ''}${b.endpointBad != null ? ' unusable' : ''}`;

// What a start gives its runtime (section 6.4).
// env: the environment the runtime will get (its COUNTINGHOUSE_CREDENTIAL_*
// removed here); ghToken(): -> Promise of {token} | {why}, asked once and
// only when some binding's source is gh; acceptanceMap: under
// CH_LOCAL_REMOTE_MAP only an acceptance token (chacc_...) gets a slot.
// -> {env, file: the version 2 --remoteCredentials object, identities:
//    Map(module -> {variable, origin, source, digest, slot}), states:
//    Map(module -> stateOf()), gh}
async function forStart(where, record, {env, ghToken, platform, acceptanceMap = false, decls: given = null, read: readGiven = null, shared = null}) {
  const decls = given != null ? given : declarations(where, record);
  // env is already an allowlist (start: shim-config runtimeEnv/allowedEnv),
  // so no client credential is in it; a slot name, by any case, is removed
  // all the same (a planted key). Declared names are not stripped: one
  // naming PATH would strip the runtime's own (the medium on the high
  // round, 10).
  const runEnv = {};
  for (const [k, v] of Object.entries(env || {})) if (!k.toUpperCase().startsWith(SLOT_PREFIX)) runEnv[k] = v;
  const read = readGiven != null ? readGiven : bindings(where, record, {platform, decls});
  const needsGh = read.bindings != null && [...decls].some(([m, d]) => {
    const vars = read.bindings.get(m);
    const b = vars != null && d.variable != null ? vars.get(d.variable) : null;
    return b != null && b.source === 'gh' && b.origin === d.origin && d.origin === GH_ORIGIN;
  });
  const gh = needsGh ? await ghToken() : null;
  const states = new Map();
  const identities = new Map();
  // every binding present at this start, with or without a slot (a gh one
  // gh gave nothing for, one the acceptance map kept out): applyStates says
  // "restart" only of one added since (the Fable pass on L5a, F3)
  const seen = new Map();
  const file = {version: 2, modules: {}};
  // (old bindings narrowed to the endpoint their module declares now, for start to record: 2b)
  const narrowed = [];
  let n = 0;
  for (const [m, d] of [...decls].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let s = stateOf(m, d, read, gh, where, shared);
    const present = read.bindings != null && read.bindings.get(m) != null ? read.bindings.get(m).get(d.variable) : null;
    if (present != null) seen.set(m, fingerprint(present));
    if (s.state === 'ok') {
      const value = s.binding.source === 'gh' ? gh.token : s.binding.value;
      if (acceptanceMap && !/^chacc_/.test(value)) {
        s = {state: 'none', reason: `under an acceptance run's origin map only an acceptance token is given: run \`${chLocal(where, `credentials add ${short(m)}`)}\` with one`};
      } else {
        n += 1;
        const slot = `${SLOT_PREFIX}${n}`;
        runEnv[slot] = value;
        // (step 3: always the endpoint and tools -- the record's, or, for a key with none, the ones declared now, which
        // stateOf has found the runtime takes -- and that recorded once, for every key, by the name it is stored under: a
        // version 1 store's and a key read from an earlier name included, beside a keys file a start never rewrites. A
        // later version declaring more then meets tools-changed, as any key does -- the Reviewer's record-once ruling)
        const ep = s.binding.endpoint != null ? s.binding.endpoint : d.endpoint;
        if (s.binding.endpoint == null) narrowed.push({module: m, variable: d.variable, stored: storedName(read, m, d.variable), origin: d.origin, endpoint: ep});
        // (the binding as the file gives it, which a load in place repeats: the runtime refuses a later one wider)
        const given = {slot, url: ep.url, headers: ep.headers, tools: ep.tools};
        identities.set(m, {variable: d.variable, origin: d.origin, source: s.binding.source, digest: digest(value), slot, given});
        if (present != null) seen.set(m, fingerprint(present, ep));
        file.modules[m] = {[d.origin]: {[d.variable]: given}};
      }
    }
    states.set(m, s);
  }
  return {env: runEnv, file, identities, states, seen, gh, decls, narrowed};
}

// Whether a module's slot still matches the store as it is now (section 6.4:
// all five parts; for gh, the four the store holds): -> {ok: true} |
// {ok: false, why: 'none' | 'changed'}. Read again at each load or reload.
// read, decl: the store and the declaration already read (applyStates
// reads each once for every module)
function slotMatches(where, record, module, identity, {platform, read = null, decl} = {}) {
  if (identity == null) return {ok: false, why: 'none'};
  const d = decl !== undefined ? decl : declared(where, record, module);
  if (d == null || d.problem != null || d.variable !== identity.variable || d.origin !== identity.origin) return {ok: false, why: 'changed'};
  // (a version installed in place whose remote names no tools, or one the runtime refuses, or declares more than the
  // start gave: no longer the start's -- the medium on step 3)
  const given = identity.given != null && typeof identity.given === 'object' ? identity.given : null;
  if (declarationRefused(d) != null || given == null || !endpointWithin(given, d.endpoint)) return {ok: false, why: 'changed'};
  if (read == null) read = bindings(where, record, {platform});
  if (read.problem != null) return {ok: false, why: 'changed'};
  const vars = read.bindings.get(module);
  const b = vars != null ? vars.get(identity.variable) : null;
  if (b == null) return {ok: false, why: 'removed'};
  if (b.origin !== identity.origin || b.source !== identity.source) return {ok: false, why: 'changed'};
  if (b.source === 'stored' && digest(b.value) !== identity.digest) return {ok: false, why: 'changed'};
  // (the endpoint the key is recorded for, against the one the start gave: added again for other tools is a change; a
  // record that can't be used is too; none recorded is the start's own narrowing not yet written -- the medium on 2b)
  if (b.endpointBad != null) return {ok: false, why: 'changed'};
  if (b.endpoint != null && fingerprint(b) !== fingerprint(b, given)) return {ok: false, why: 'changed'};
  return {ok: true};
}

// Each declared module's state while a start runs (section 6.4): no new
// slot is given, so a module is usable only through the slot it was started
// with, matching the store now. -> Map(module -> state) as stateOf's, with:
// 'removed' / 'changed' (its slot no longer matches: unloaded until it
// matches again or the client restarts) and 'new' (usable in the store, but
// this runtime has no slot for it: "restart your client to load it").
// restart: true on those a restart makes usable: the store, as it is now, has
// what the declaration asks for (for gh, its entry: whether gh gives a token
// is known only when a start asks it).
// A store that could not be read decides nothing (the Reviewer's high
// review of L5a, 3): the Map comes back empty with `unreadable` set (the
// reason), and the caller keeps its last good states and reads again.
// startStates, seen: forStart's states and its bindings present at start;
// a binding without a slot that is the one present at start keeps start's
// own reason (how to provide its value), never "restart your client"
function applyStates(where, record, identities, {platform, startStates = null, seen = null, shared = null, own = undefined} = {}) {
  const out = new Map();
  const decls = declarations(where, record, own);
  // the declarations read for this pass, for the caller (one parse of each
  // package.json per pass: the Reviewer's round 3, 10)
  out.decls = decls;
  const read = bindings(where, record, {platform, decls});
  // (only a read that failed, not a file found wrong: that is a read, and
  // decides, store-problem for every module that declares one)
  if (read.problem != null && read.transient === true) { out.unreadable = read.problem; return out; }
  for (const [m, d] of decls) {
    const id = identities.get(m);
    if (id != null) {
      const match = slotMatches(where, record, m, id, {platform, read, decl: d});
      const gone = match.why === 'removed';
      out.set(m, match.ok ? {state: 'ok', binding: {variable: id.variable, origin: id.origin, source: id.source}}
        // the text as it behaves (8): the same key added again matches its
        // slot, and the module loads in place again; a new key needs a
        // restart, whose start gives it a slot (which `credentials add` asks
        // of a shared runtime); with no key a restart holds it back
        : gone ? {state: 'removed',
          reason: shared === false ? 'its credential was removed; it is unloaded here until you add the key it started with again, or add another and restart this client'
            : shared === true ? `its credential was removed; it is unloaded until you add one: run \`${chLocal(where, `credentials add ${short(m)}`)}\``
              : `its credential was removed; it is unloaded here until you add the key it started with again, or add another and ${restartOne(where, shared)}`,
          // (what most users see: a part gets no notice of its own, its callers' do)
          which: shared === true ? `has had its credential removed: run \`${chLocal(where, `credentials add ${short(m)}`)}\``
            : `has had its credential removed: add the key it started with again, or another and ${restartOne(where, shared)}`}
          : {state: 'changed', restart: ['ok', 'gh-gave-none'].includes(stateOf(m, d, read, {why: 'a running start asks gh only when it starts'}, where, shared).state),
            reason: shared === false ? 'its credential changed; it is unloaded here until this client restarts and takes the new one (or the earlier key is added back)'
              // (shared: the notice's 200 characters, a launcher path in it: M3)
              : shared === true ? `its credential changed; unloaded until \`${chLocal(where, 'restart')}\` is run, or the earlier key is back`
                : `its credential changed; it is unloaded here until the runtime restarts and takes the new one (${restartOne(where, shared)}), or the earlier key is added back`,
            which: `has had its credential changed: ${restartOne(where, shared)}`});
      continue;
    }
    const s = stateOf(m, d, read, {why: 'a running start asks gh only when it starts'}, where, shared);
    // a binding no restart would make usable (a gh entry for another origin,
    // a declaration that cannot be read, none or elsewhere) says its own
    // reason, never "restart" (the Reviewer's round 3, 2); a gh one gh was
    // not asked for here is usable after a restart, below
    if (s.state !== 'ok' && s.state !== 'gh-gave-none') { out.set(m, s); continue; }
    // usable in the store (gh's included), but this runtime was started
    // without it
    const vars = read.bindings != null ? read.bindings.get(m) : null;
    const b = vars != null && d.variable != null ? vars.get(d.variable) : null;
    if (b != null && b.origin === d.origin && seen != null && seen.get(m) === fingerprint(b) && startStates != null && startStates.get(m) != null && startStates.get(m).state !== 'ok') {
      out.set(m, startStates.get(m));
      continue;
    }
    if (b != null && b.origin === d.origin) {
      out.set(m, {state: 'new', restart: true, reason: `it has a credential the running runtime was not started with; ${restartOne(where, shared)} to load it`,
        which: shared === true ? `has a new credential: ${restartOne(where, shared)}` : `has a credential the running runtime was not started with: ${restartOne(where, shared)}`});
      continue;
    }
    out.set(m, s);
  }
  return out;
}

// availability()'s credential seam from a start's (or an apply's) states:
// null for a module that declares none or whose binding is usable, else
// {reason, which} (lib/availability.js rule 5)
function credentialSeam(states) {
  return (m, packs, unit) => {
    const s = states.get(m);
    if (s == null) return null;
    if (s.state === 'ok') { unit.credential = s.binding.variable; return null; }
    // (its state too: which states an optional call may go without is availability's rule, lib/availability.js waivable)
    return {state: s.state, reason: s.reason, which: s.which != null ? s.which : `is not available (${s.reason})`};
  };
}

// An old binding narrowed at this start (forStart's `narrowed`), recorded: under the store's lock, the endpoint added to
// that binding if it is still the one read (same origin, still none), and a history line, which status shows. Never
// asked (a tightening). -> true when recorded (or recorded as the same already), else {failed: the error's short form,
// or null}: the start then keeps the key back (fail closed: a key given unrecorded would be narrowed afresh next start,
// to whatever is declared then -- the Fable high on step 3)
async function recordNarrowed(where, io, {module, variable, stored = variable, origin, endpoint}) {
  let made = false;
  let already = false;
  try {
    await store.withStoreLock(where.home, io, 'ch-local start', async(held) => {
      const read = store.readStore(where.home);
      // (the key as stored: a version 2 file's by module, a version 1 file's by its name and module)
      const vars = read.version === 2 ? read.modules.get(module) : null;
      const v1 = read.version === 1 ? read.values.get(stored) : null;
      const b = vars != null ? vars.get(stored) : (v1 != null && v1.module === module ? v1 : null);
      // (recorded meanwhile, by another start, for the same endpoint: as good as made)
      if (b != null && b.origin === origin && b.endpoint != null && JSON.stringify(b.endpoint) === JSON.stringify(endpoint)) { already = true; return 0; }
      if (b == null || b.origin !== origin || b.endpoint != null || b.endpointBad != null) return 0;
      // (the module as installed now declares what the start narrowed to: an install meanwhile is narrowed by the
      // next start, never recorded with the version before -- the medium on 2b)
      const now = declared(where, require('./module-record').readModulesRecord(where), module);
      if (now == null || now.endpoint == null || now.origin !== origin || now.variable !== variable || JSON.stringify(now.endpoint) !== JSON.stringify(endpoint)) return 0;
      made = store.bindEndpoint(where.home, module, stored, origin, endpoint, {held, entry: b});
      return 0;
    });
  } catch (err) {
    return {failed: shortCause(err)};
  }
  if (already) return true;
  if (!made) return {failed: null};
  require('./history').appendHistory(where, {change: 'key narrowed', module, variable, origin, tools: endpoint.tools});
  return true;
}
// An error's short form, for the line that says why a key was kept back (business's words): what the user can act on
// before adding the key again, or null
function shortCause(err) {
  const code = err != null && typeof err.code === 'string' && /^E[A-Z]+$/.test(err.code) ? err.code
    : (/\((E[A-Z]+)\)/.exec(String(err != null ? err.message : '')) || [])[1];
  if (code === 'ENOSPC') return 'no space left';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'permission denied';
  if ((err != null && err.code === 'CREDENTIALS_LOCK') || code === 'EBUSY') return 'the store was busy';
  return null;
}

// A key kept back at this start (the Fable high on step 3, business's words): its record could not be written
// ({failed}), or the records were lost ({lost}) -> stateOf's shape
function keptBack(where, module, {failed = null, lost = false} = {}) {
  const cmd = chLocal(where, `credentials add ${short(module)}`);
  const cause = lost ? 'the record of what the key may be used for is gone'
    : `what the key may be used for could not be recorded${failed != null ? ` (${failed})` : ''}`;
  const brief = lost ? '(its record is gone)' : `(what it may be used for could not be recorded${failed != null ? `: ${failed}` : ''})`;
  return {state: 'kept-back', reason: `its key was kept back because ${cause}. Add the key again: \`${cmd}\``,
    // (said after the module's name, and after "which" for a caller of it: a verb first)
    which: `is not loaded, its key kept back ${brief}; add it again: \`${cmd}\``};
}
// The start's credentials without one module's key (kept back): no slot, no line in the file, no identity
function withhold(creds, module, state) {
  const id = creds.identities.get(module);
  if (id != null && creds.env != null) delete creds.env[id.slot];
  creds.identities.delete(module);
  if (creds.file != null && creds.file.modules != null) delete creds.file.modules[module];
  if (creds.seen != null) creds.seen.delete(module);
  creds.states.set(module, state);
}

module.exports = {keptBack, withhold, declarationRefused, REFUSED_WHICH, endpointWithin, recordNarrowed, ownModules, installedAt, declarationChange, applyStates, credentialSeam, declared, declarations, notPlaced, bindings, carriedLines, migrateV1, stateOf, forStart, slotMatches, digest, GH_ORIGIN, SLOT, SLOT_PREFIX, V1_GITHUB};
