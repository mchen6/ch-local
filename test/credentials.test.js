'use strict';
require('./tmp-dirs');
const {readAs, asDir, asFile} = require('./win-acl-reader');
// Credentials bound to one module (#413 sections 6.2, 6.3, 6.8 and 10; L5a:
// lib/credential-store.js, lib/credentials-command.js,
// lib/module-credentials.js): kept this user's alone and never repaired;
// entered at a terminal (where the gh login is offered for exactly
// https://api.githubcopilot.com) or on standard input with --to; never
// shown; read in place from version 1; removed with the program. Values are
// made here, never literals.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {fakeIo, tmp} = require('./fake-io');
const store = require('../lib/credential-store');
const {credentials} = require('../lib/credentials-command');
const {readHidden} = require('../lib/hidden-input');

const POSIX = {skip: process.platform === 'win32' && 'POSIX modes'};
const made = () => `t${crypto.randomBytes(12).toString('hex')}`;
const ACCESS = '@countinghouse/ch-access-github';
const VAR = 'COUNTINGHOUSE_GITHUB_TOKEN';
const ORIGIN = 'https://api.githubcopilot.com';
// (the tools the pack calls: every remote names the tools its key is given for -- step 3)
const TOOLS = ['actions_list', 'get_job_logs', 'list_commits'];
const remote = (url = `${ORIGIN}/mcp/`) => ({name: 'github', url, credential: VAR, tools: TOOLS});

// an installed home whose access module declares the GitHub credential;
// extra: {package: url} more modules that declare one
function home({extra = {}, url} = {}) {
  const h = tmp('ch-cred-');
  fs.chmodSync(h, 0o700);
  const pkgs = {'@countinghouse/ch-pack-ci-failure-triage': {role: 'scenario'}, [ACCESS]: {role: 'part', remotes: [remote(url)]}};
  for (const [m, u] of Object.entries(extra)) pkgs[m] = {role: 'part', remotes: [remote(u)]};
  const {storeModule, writeHome} = require('./store-helpers');
  for (const [name, countinghouse] of Object.entries(pkgs)) storeModule(h, name, '1.0.0', {countinghouse});
  writeHome(h, {'ci-failure-triage': Object.fromEntries(Object.keys(pkgs).map((n) => [n, '1.0.0']))});
  return h;
}
// terminal: a terminal both ways; typed: what the hidden reader returns (an
// Error: it throws); stdin: what standard input holds; answers: io.ask's;
// gh: what gh auth token answers (null: no login)
const io = (h, {terminal = true, typed = null, stdin = null, answers = [], gh = null} = {}) => {
  const f = fakeIo({env: {COUNTINGHOUSE_HOME: h}, homedir: '/nowhere', answers});
  Object.assign(f, {terminal, pid: 4242, hostname: 'box-1'});
  f.exec = async (cmd) => (cmd === 'gh' && gh != null ? {status: 0, stdout: `${gh}\n`, stderr: ''} : {status: 1, stdout: '', stderr: 'not logged in'});
  // (typed: one answer for every hidden prompt, or a list answered in turn)
  const hidden = Array.isArray(typed) ? [...typed] : null;
  if (typed !== null) f.readHidden = async (prompt) => { f.prompts = [...(f.prompts || []), prompt]; if (typed instanceof Error) throw typed; return hidden != null ? (hidden.length > 0 ? hidden.shift() : '') : typed; };
  if (stdin !== null) f.readStdin = async () => stdin;
  return f;
};
const everything = (h, f) => {
  const history = fs.existsSync(path.join(h, 'history.jsonl')) ? fs.readFileSync(path.join(h, 'history.jsonl'), 'utf8') : '';
  return `${f.out}\n${f.err}\n${history}\n${(f.prompts || []).join('\n')}`;
};
// (the binding without the endpoint an add records with it: the endpoint is pinned in its own test, 2b)
const bound = (h, m = ACCESS, {endpoint = false} = {}) => {
  const vars = store.readStore(h).modules.get(m);
  const b = vars != null ? vars.get(VAR) || null : null;
  if (b == null || endpoint) return b;
  const {endpoint: ep, ...rest} = b;
  return rest;
};
// an endpoint record's key: the value's HMAC under the home's own secret (endpoints.key), with that secret's
// generation; never the value, nor a bare hash of it
const keyOf = (value, h) => {
  const secret = Buffer.from(fs.readFileSync(store.paths(h).keyFile, 'utf8').trim(), 'hex');
  const gen = require('node:crypto').createHash('sha256').update(secret).digest('hex').slice(0, 16);
  return `${gen}:${require('node:crypto').createHmac('sha256', secret).update(value).digest('hex')}`;
};
const historyOf = (h) => (fs.existsSync(path.join(h, 'history.jsonl')) ? fs.readFileSync(path.join(h, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

test('add at a terminal: shown where it goes before asking; stored for that module, 0700 and 0600, the value shown nowhere; list shows no value; remove takes it away', POSIX, async () => {
  const h = home();
  const value = made();
  const f = io(h, {typed: value});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.match(f.err, /^ch-access-github 1\.0\.0 declares one credential:\n {2}COUNTINGHOUSE_GITHUB_TOKEN, sent to https:\/\/api\.githubcopilot\.com \(its remote "github"\), to call only actions_list, get_job_logs and list_commits\n/);
  assert.match(f.prompts[0], /^COUNTINGHOUSE_GITHUB_TOKEN for ch-access-github \(input hidden\): $/);
  assert.deepStrictEqual(bound(h), {origin: ORIGIN, source: 'stored', value});
  assert.deepStrictEqual(bound(h, ACCESS, {endpoint: true}).endpoint, {url: `${ORIGIN}/mcp/`, headers: {}, tools: TOOLS}, 'with the endpoint it was given for: the tools its remote names');
  assert.strictEqual(fs.statSync(path.join(h, 'credentials')).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(h, 'credentials', 'credentials.json')).mode & 0o777, 0o600);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h, 'credentials', 'credentials.json'), 'utf8')).v, 2);
  assert.match(f.err, /stored for ch-access-github: COUNTINGHOUSE_GITHUB_TOKEN, sent to https:\/\/api\.githubcopilot\.com; readable by this user only/);
  assert.ok(!everything(h, f).includes(value), 'the value nowhere');
  assert.deepStrictEqual((({module, variable, origin, source, how, change}) => ({module, variable, origin, source, how, change}))(historyOf(h)[0]),
    {module: ACCESS, variable: VAR, origin: ORIGIN, source: 'stored', how: 'terminal', change: 'added'});
  const l = io(h);
  assert.strictEqual(await credentials({action: 'list'}, l), 0);
  assert.match(l.out, /^ch-access-github {2}COUNTINGHOUSE_GITHUB_TOKEN {2}https:\/\/api\.githubcopilot\.com {2}stored {2}\(its installed version sends it here\)$/m);
  assert.ok(!l.out.includes(value));
  const r = io(h);
  assert.strictEqual(await credentials({action: 'remove', name: 'ch-access-github'}, r), 0, r.err);
  assert.strictEqual(bound(h), null);
  assert.ok(!fs.existsSync(path.join(h, 'credentials', 'credentials.json')), 'the file goes with its last entry');
  assert.strictEqual(historyOf(h).pop().change, 'removed');
});

// a key read from GitHub's earlier name (0.2.0 declares GITHUB_TOKEN) is
// removed whatever its name, and recorded under the name it was stored
// under (the medium on #98's cut, 6)
test('remove: a key stored under COUNTINGHOUSE_GITHUB_TOKEN, read as GITHUB_TOKEN, goes, and the history names the stored name', POSIX, async () => {
  const h = tmp('ch-cred-');
  fs.chmodSync(h, 0o700);
  const {storeModule, writeHome} = require('./store-helpers');
  storeModule(h, ACCESS, '0.2.0', {countinghouse: {role: 'part', remotes: [{name: 'github', url: `${ORIGIN}/mcp/`, credential: 'GITHUB_TOKEN', tools: TOOLS}]}});
  writeHome(h, {'ci-failure-triage': {[ACCESS]: '0.2.0'}});
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const r = io(h);
  assert.strictEqual(await credentials({action: 'remove', name: 'ch-access-github'}, r), 0, r.err);
  assert.strictEqual(bound(h), null);
  const last = historyOf(h).pop();
  assert.deepStrictEqual([last.change, last.variable], ['removed', VAR]);
});

// (its y/N is read hidden, as the key is: a key pasted there is never
// echoed -- the reviewer's targeted high, 11-21)
// (the question states the token's rights, read from its kind: any rights here; the test after the next pins each kind's words)
const GH_Q = /^Use your gh login's token for ch-access-github\? .+ \[y\/N\] \(input hidden\): $/;
// The token's rights, said from its kind, read in memory from its first characters only (nothing of it shown or kept): a gh
// login's own token (gho_) or a classic one (ghp_) carries the repo scope gh requires of every token; a fine-grained one's
// rights (github_pat_) can't be read; any other kind is never guessed. (Each built at run time: no token-shaped literal.)
const ghMade = (kind) => `${kind}${crypto.randomBytes(18).toString('hex')}`;
const RIGHTS = {
  write: "It can write to every repository you can; a read-only token is narrower (answer N to paste one).",
  fineGrained: 'It is a fine-grained token: its rights are the ones chosen when it was made.',
  unknown: 'Its rights could not be read.'
};
const RIGHTS_SHORT = {write: 'It can write to every repository you can.', fineGrained: RIGHTS.fineGrained, unknown: RIGHTS.unknown};
const KINDS = [['gh' + 'o_', 'write'], ['gh' + 'p_', 'write'], ['github' + '_pat_', 'fineGrained'], ['gh' + 'u_', 'unknown'], ['gh' + 's_', 'unknown'], ['t', 'unknown']];
test('the gh offer: only at a terminal, with a gh login, for exactly https://api.githubcopilot.com; yes stores no value, no asks for one', POSIX, async () => {
  const h = home();
  const yes = io(h, {typed: ['y'], gh: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, yes), 0, yes.err);
  assert.deepStrictEqual(yes.asked, [], 'never asked with echo');
  assert.strictEqual(yes.prompts.length, 1);
  assert.match(yes.prompts[0], GH_Q);
  assert.deepStrictEqual(bound(h), {origin: ORIGIN, source: 'gh'});
  assert.match(yes.err, /Your gh login's token will be used for ch-access-github, fetched from gh at each start and sent to https:\/\/api\.githubcopilot\.com\. /);
  const key = made();
  const no = io(h, {typed: ['', key], gh: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, no), 0, no.err);
  assert.strictEqual(bound(h).source, 'stored', 'the default is No: a value is asked');
  assert.strictEqual(bound(h).value, key);
  // no login: no question
  const none = io(home(), {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, none), 0, none.err);
  assert.ok(!none.prompts.some((p) => GH_Q.test(p)), 'no offer');
  // a look-alike, another port, or http: no offer
  for (const url of ['https://api.githubcopilot.com.example/mcp/', 'https://api.githubcopilot.com:8443/mcp/', 'https://api-githubcopilot.com/mcp/']) {
    const f = io(home({url}), {typed: made(), gh: made()});
    assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
    assert.ok(!f.prompts.some((p) => GH_Q.test(p)), url);
  }
});

test('the gh offer says the token\'s rights by its kind, and says back every yes with the runnable remove command; nothing of the token is shown', POSIX, async () => {
  for (const [kind, rights] of KINDS) {
    const h = home();
    const token = ghMade(kind);
    // a no: the question alone
    const no = io(h, {typed: ['', made()], gh: token});
    assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, no), 0, no.err);
    assert.strictEqual(no.prompts[0], `Use your gh login's token for ch-access-github? ${RIGHTS[rights]} [y/N] (input hidden): `, kind);
    assert.ok(!/fetched from gh/.test(no.err + no.out), 'a no says nothing back');
    // a hidden y: said back, with the rights and the command that undoes it, runnable as printed
    const yes = io(h, {typed: ['y'], gh: token});
    assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, yes), 0, yes.err);
    assert.deepStrictEqual(yes.asked, [], 'never asked with echo');
    assert.deepStrictEqual(bound(h), {origin: ORIGIN, source: 'gh'});
    const remove = require('../lib/command-line').chLocal(require('../lib/home').layout({COUNTINGHOUSE_HOME: h}, '/nowhere'), 'credentials remove ch-access-github');
    assert.ok(yes.err.includes(`Your gh login's token will be used for ch-access-github, fetched from gh at each start and sent to ${ORIGIN}.`), yes.err);
    assert.ok(yes.err.includes(` ${RIGHTS_SHORT[rights]} To stop: \`${remove}\``), yes.err);
    assert.ok(!/stored for ch-access-github: your gh login's token/.test(yes.err), 'the say-back replaces the stored line');
    // (nothing of the token, its kind's characters included, in any output, prompt or record)
    for (const f of [no, yes]) {
      const all = everything(h, f);
      assert.ok(!all.includes(token) && !all.includes(token.slice(0, Math.max(kind.length, 1) + 4)) && (kind.length < 2 || !all.includes(kind)), kind);
    }
  }
});

test('a key pasted at the gh offer\'s y/N is never shown: taken as no, said so, and the key is asked for hidden', POSIX, async () => {
  const h = home();
  const pasted = made();
  const key = made();
  const f = io(h, {typed: [pasted, key], gh: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.deepStrictEqual(f.asked, [], 'never asked with echo');
  assert.ok(!(f.out + f.err).includes(pasted), 'the pasted text is never shown');
  assert.match(f.err + f.out, /that was not y or n, so your gh login's token is not used/);
  assert.strictEqual(bound(h).value, key);
});

test('standard input: --to is required and must be the declared origin; never re-binds another destination; a rotated key is fine; one line of at most 4096 bytes', POSIX, async () => {
  const h = home();
  const value = made();
  const noTo = io(h, {terminal: false, stdin: `${value}\n`});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, noTo), 2);
  assert.match(noTo.err, /a key on standard input needs `--to <origin>`: the address it is for \(`(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials list` shows what ch-access-github declares\)\. Nothing was stored\./);
  const wrong = io(h, {terminal: false, stdin: `${value}\n`});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: 'https://api.example.com'}, wrong), 2);
  assert.match(wrong.err, /ch-access-github 1\.0\.0 sends its credential to https:\/\/api\.githubcopilot\.com, not the address given\. Nothing was stored\./);
  assert.strictEqual(bound(h), null);
  const ok = io(h, {terminal: false, stdin: `${value}\r\n`});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, ok), 0, ok.err);
  assert.deepStrictEqual(bound(h), {origin: ORIGIN, source: 'stored', value});
  assert.strictEqual(historyOf(h).pop().how, 'stdin');
  // a rotated key, same destination
  const rotated = made();
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, io(h, {terminal: false, stdin: rotated})), 0);
  assert.strictEqual(bound(h).value, rotated);
  // a binding for another origin is never replaced from standard input
  const other = home();
  store.bind(other, ACCESS, VAR, {origin: 'https://old.example', source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const rebind = io(other, {terminal: false, stdin: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, rebind), 2);
  assert.match(rebind.err, /the credential stored for ch-access-github does not match this version: it sends its credential somewhere new \(https:\/\/api\.githubcopilot\.com; the stored one is for https:\/\/old\.example\); run `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-access-github` at a terminal to allow that\. Nothing was changed\./);
  // two lines, or over 4096 bytes: refused
  for (const stdin of [`${made()}\n${made()}\n`, 'x'.repeat(4097)]) {
    const f = io(home(), {terminal: false, stdin});
    assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, f), 2);
    assert.match(f.err, /one line of at most 4096 bytes/);
  }
});

test('at a terminal, a binding for another origin is named before asking, then replaced', POSIX, async () => {
  const h = home();
  store.bind(h, ACCESS, VAR, {origin: 'https://old.example', source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const value = made();
  const f = io(h, {typed: value});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.match(f.err, /the stored credential for ch-access-github: it sends its credential somewhere new \(https:\/\/api\.githubcopilot\.com; the stored one is for https:\/\/old\.example\)/);
  assert.deepStrictEqual(bound(h), {origin: ORIGIN, source: 'stored', value});
  assert.strictEqual(historyOf(h).pop().change, 'replaced');
});

test('not an installed module that declares a credential: refused, the argument never shown back; a short name two share asks for the full one', async () => {
  const h = home();
  const value = made();
  const asName = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: value}, asName), 2);
  assert.match(asName.err, /that is not an installed module that declares a credential; `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials list` and `(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local status` show them\. Nothing was changed\./);
  assert.ok(!asName.err.includes(value) && !asName.out.includes(value), asName.err);
  const noCred = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-pack-ci-failure-triage'}, noCred), 2);
  assert.match(noCred.err, /not an installed module that declares a credential/);
  const two = home({extra: {'@other/ch-access-github': 'https://api.example.com/mcp/'}});
  const amb = io(two, {typed: made()});
  assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, amb), 0);
  assert.match(amb.err, /more than one installed module is named ch-access-github: @countinghouse\/ch-access-github, @other\/ch-access-github; give the full name/);
  assert.strictEqual(await credentials({action: 'add', name: '@other/ch-access-github'}, io(two, {typed: made()})), 0);
});

test('list shows what an installed module with no binding declares, so --to can be written', async () => {
  const h = home();
  const f = io(h);
  assert.strictEqual(await credentials({action: 'list'}, f), 0);
  assert.match(f.out, /^ch-access-github {2}COUNTINGHOUSE_GITHUB_TOKEN {2}https:\/\/api\.githubcopilot\.com {2}none stored {2}\(`(?:COUNTINGHOUSE_HOME="[^"]+" )?npx @countinghouse\/ch-local credentials add ch-access-github`\)$/m);
});

test('a version 1 store is read in place as a binding for its recorded module, to api.githubcopilot.com, under the name the module declares; the first write makes it version 2', POSIX, async () => {
  const h = home();
  const value = made();
  fs.mkdirSync(path.join(h, 'credentials'), {mode: 0o700});
  fs.writeFileSync(path.join(h, 'credentials', 'credentials.json'), JSON.stringify({v: 1, values: {GITHUB_TOKEN: {value, module: ACCESS}}}), {mode: 0o600});
  const mc = require('../lib/module-credentials');
  const {layout} = require('../lib/home');
  const where = layout({COUNTINGHOUSE_HOME: h});
  const record = require('../lib/module-record').readModulesRecord(where);
  const read = mc.bindings(where, record);
  assert.deepStrictEqual(read.bindings.get(ACCESS).get(VAR), {origin: ORIGIN, source: 'stored', value});
  const l = io(h);
  assert.strictEqual(await credentials({action: 'list'}, l), 0);
  assert.match(l.out, /^ch-access-github {2}COUNTINGHOUSE_GITHUB_TOKEN {2}https:\/\/api\.githubcopilot\.com {2}stored/m);
  // a rotated key from standard input: the file is version 2 now
  const rotated = made();
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, io(h, {terminal: false, stdin: rotated})), 0);
  const doc = JSON.parse(fs.readFileSync(path.join(h, 'credentials', 'credentials.json'), 'utf8'));
  assert.deepStrictEqual(doc, {v: 2, modules: {[ACCESS]: {[VAR]: {origin: ORIGIN, source: 'stored', value: rotated}}}});
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(store.paths(h).endpoints, 'utf8')).modules[ACCESS][VAR], {origin: ORIGIN, key: keyOf(rotated, h), url: `${ORIGIN}/mcp/`, headers: {}, tools: TOOLS}, 'the endpoint beside it, for that key');
});

test('a credentials directory or file that fails a check is refused, said with the fix, never repaired, and nothing is written through or beside it', POSIX, async () => {
  const h = home();
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, io(h, {typed: made()})), 0);
  const dir = path.join(h, 'credentials');
  const file = path.join(dir, 'credentials.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.chmodSync(dir, 0o755);
  const loose = io(h, {typed: made()});
  assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, loose), 0);
  assert.match(loose.err, /credentials is open to others \(mode 0755\); the keys in it may already have been read: replace them where you made them once it is private; make it this user's alone: chmod 700 ".*credentials"/);
  assert.match(loose.err, /Nothing was changed\./);
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o755, 'not repaired');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['credentials.json', 'endpoints.json', 'endpoints.key', 'endpoints.seen'], 'nothing written beside them (the first add\'s files)');
  assert.notStrictEqual(await credentials({action: 'remove', name: 'ch-access-github'}, io(h)), 0, 'remove refuses too');
  assert.throws(() => store.readStore(h), /open to others/);
  fs.chmodSync(dir, 0o700);
  fs.chmodSync(file, 0o644);
  const looseFile = io(h, {typed: made()});
  assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, looseFile), 0);
  assert.match(looseFile.err, /chmod 600/);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644, 'not repaired');
  fs.chmodSync(file, 0o600);
  // a link where the directory should be
  fs.renameSync(dir, `${dir}.real`);
  fs.symlinkSync(`${dir}.real`, dir);
  assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, io(h, {typed: made()})), 0);
  assert.throws(() => store.readStore(h), /is a link/);
  // a file that is not of the form: its content refused, never its value shown
  fs.rmSync(dir);
  fs.renameSync(`${dir}.real`, dir);
  fs.writeFileSync(file, JSON.stringify({v: 2, modules: {[ACCESS]: {[VAR]: {origin: ORIGIN, source: 'stored', value: 'has a space'}}}}), {mode: 0o600});
  assert.throws(() => store.readStore(h), (e) => /not a credentials file/.test(e.message) && !e.message.includes('has a space'));
});

// (group or others may write it: it may already have been changed -- moved aside, its keys replaced, never chmod)
test('a credentials folder group or others can write: moved aside, its keys replaced, never repaired', POSIX, async () => {
  const h = home();
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, io(h, {typed: made()})), 0);
  const dir = path.join(h, 'credentials');
  fs.chmodSync(dir, 0o775);
  assert.throws(() => store.readStore(h), (e) => {
    assert.ok(/credentials is open to others \(mode 0775\); it may already have been read or changed: move it aside, replace those keys where you made them, and add the new ones \(.+ credentials add <module>\), which makes a new folder; then delete the old folder \(it still holds the old keys\)$/.test(e.message), e.message);
    assert.ok(!/chmod/.test(e.message), e.message);
    return true;
  });
  fs.chmodSync(dir, 0o700);
});

// (the file, in a folder that passes: one group or others may write is removed, never chmod; one they may only read: its keys,
// then chmod or remove)
test('a credentials file group or others can write: removed, its keys replaced, never chmod; one they may only read: its keys said, then chmod', POSIX, async () => {
  const h = home();
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, io(h, {typed: made()})), 0);
  const file = path.join(h, 'credentials', 'credentials.json');
  fs.chmodSync(file, 0o666);
  assert.throws(() => store.readStore(h), (e) => {
    assert.ok(/credentials\.json: its mode is 0666: group or others have access; it may already have been read or changed: remove it, replace those keys where you made them, and add the new ones \(.+ credentials add <module>\)$/.test(e.message), e.message);
    assert.ok(!/chmod/.test(e.message), e.message);
    return true;
  });
  fs.chmodSync(file, 0o644);
  assert.throws(() => store.readStore(h), (e) => /its mode is 0644: group or others have access; the keys in it may already have been read: replace them where you made them once it is private; make it this user's alone \(chmod 600 ".*credentials\.json"\), or remove it and add the credential again$/.test(e.message));
  fs.chmodSync(file, 0o600);
});

// (a home the command can't be built for: the refusal is never masked; the npx form, no home named)
test('a credentials folder group or others can write, in a relative home: refused all the same, the npx form named', POSIX, () => {
  const h = tmp('ch-cred-rel-');
  const was = process.cwd();
  try {
    fs.mkdirSync(path.join(h, 'credentials'), {mode: 0o700});
    fs.chmodSync(path.join(h, 'credentials'), 0o775);
    process.chdir(h);
    const npx = require('../lib/command-line').chLocal(null, 'credentials add <module>');
    assert.throws(() => store.checkDir('credentials'), (e) => e instanceof store.StoreProblem && /move it aside/.test(e.message) && e.message.includes(`(${npx})`));
  } finally { process.chdir(was); }
});

// (made by another meanwhile -- EEXIST on the create: checked as found, never made private here)
test('Windows (win-acl stubbed): a credentials folder another made between the look and the make is checked as found, never made private', () => {
  const h = tmp('ch-cred-race-');
  const dir = path.join(h, 'credentials');
  const {privateProblem} = require('../lib/win-acl');
  const me = 'S-1-5-21-1-2-3-1001';
  const theirs = {owner: me, user: me, reader: 'directory', otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-21-1-2-3-1002', type: 'Allow', rights: 0x1301bf}]};
  let madePrivate = 0;
  const realMkdir = fs.mkdirSync;
  fs.mkdirSync = (p, o) => { if (p === dir) { realMkdir(p, o); const e = new Error('EEXIST'); e.code = 'EEXIST'; throw e; } return realMkdir(p, o); };
  try {
    assert.throws(() => store.checkDir(dir, {platform: 'win32', create: true, acl: {privateProblem, fileAcl: () => theirs, makePrivateDirs: (dirs) => { madePrivate += 1; return dirs.map(() => theirs); }}}),
      (e) => /may already have been read or changed: move it aside/.test(e.message));
    assert.strictEqual(madePrivate, 0, 'never made private');
  } finally { fs.mkdirSync = realMkdir; }
});

test('add and remove ask a running daemon to restart its runtime (it drains first), and say what a session on its own runtime sees', POSIX, async (t) => {
  const {readRequests} = require('../lib/daemon-requests');
  const h = home();
  fs.mkdirSync(path.join(h, 'run', 'daemon'), {recursive: true, mode: 0o700});
  fs.chmodSync(path.join(h, 'run'), 0o700);
  fs.chmodSync(path.join(h, 'run', 'daemon'), 0o700);
  // (no shared runtime serves: none named -- the reviewer's high on #147, M4)
  const none = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, none), 0, none.err);
  assert.doesNotMatch(none.out, /shared runtime/);
  assert.match(none.out, /An agent you already had open may need a restart to use this key \(how, for each agent: the README's Quick start\)\. If it replaced another key, the module stays unused in that agent until it takes this one\./);
  // (one serves: it restarts after its running calls finish, bounded)
  t.mock.method(require('../lib/daemon'), 'daemonServing', async () => ({serving: true, pid: 1, by: 'socket'}));
  const f = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.match(f.out, /The shared runtime restarts after its running calls finish \(up to 40 s\)\.\nAn agent you already had open may need a restart to use this key/);
  const r = io(h);
  await credentials({action: 'remove', name: 'ch-access-github'}, r);
  assert.match(r.out, /An agent you already had open stops using the module within seconds; restart it to be sure\. Adding back the key it started with brings the module back there; a different one may need that restart\./);
  assert.doesNotMatch(r.out, /until its client restarts/);
  assert.deepStrictEqual(readRequests(h, 0).requests.map((x) => x.op), ['restart', 'restart', 'restart'], 'each add and remove asks, a daemon there or not');
});

test('uninstall removes the stored credentials, with or without --keep-data, and says so', POSIX, async () => {
  const {uninstall} = require('../lib/uninstall');
  for (const keepData of [false, true]) {
    const h = home();
    store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
    const f = fakeIo({env: {COUNTINGHOUSE_HOME: h}, homedir: tmp('ch-cred-user-'), answers: ['yes']});
    Object.assign(f, {pid: 4242, hostname: 'box-1', alive: () => false});
    assert.strictEqual(await uninstall({keepData}, Object.assign(f, {interactive: true})), 0, f.err);
    assert.match(f.out, /credentials\/ {2}\(the stored credentials: removed, with or without --keep-data\)/);
    assert.ok(!fs.existsSync(path.join(h, 'credentials')), `keepData ${keepData}`);
  }
});

test('nothing that installs, upgrades or rolls back names the credentials directory: they never touch it', () => {
  const lib = path.join(__dirname, '..', 'lib');
  for (const f of ['install.js', 'rollback.js', 'auto-upgrade.js', 'upgrade-command.js', 'npm-release.js', 'shim-install.js', 'in-place.js']) {
    const file = path.join(lib, f);
    if (!fs.existsSync(file)) continue;
    assert.ok(!/['"`]credentials['"`/]/.test(fs.readFileSync(file, 'utf8')), `${f} names it`);
  }
});

test('a store that can\'t be written is said, nothing stored, never an unhandled error', POSIX, async () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;   // root writes anywhere
  const h = home();
  fs.chmodSync(h, 0o500);
  try {
    const f = io(h, {typed: made()});
    assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0);
    // (the store's lock, in the home, is the first thing made there: post-rel
    // cred-race)
    assert.match(f.err, /credentials\.lock could not be made \(EACCES\).*Nothing was changed\./s);
  } finally {
    fs.chmodSync(h, 0o700);
  }
  assert.strictEqual(bound(h), null);
});

// a file over its bound, or cut short, is refused and its content never
// reaches an error, a line the command or a start says, or the history
test('a credentials file over 512 KiB, or one cut short around a value, is refused without its content in any error or line', POSIX, async () => {
  for (const shape of ['over', 'cut']) {
    const h = home();
    const value = made();
    store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value}, {held: require('./store-helpers').FIXTURE_HELD});
    const file = path.join(h, 'credentials', 'credentials.json');
    const whole = fs.readFileSync(file, 'utf8');
    if (shape === 'over') fs.writeFileSync(file, whole.replace('"v": 2', `"v": 2, "pad": "${'x'.repeat(520 * 1024)}"`));
    else fs.writeFileSync(file, whole.slice(0, whole.indexOf(value) + Math.floor(value.length / 2)));
    assert.throws(() => store.readStore(h), (e) => !e.message.includes(value) && !e.message.includes(value.slice(0, 8)), shape);
    const f = io(h, {typed: made()});
    assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0);
    assert.ok(!everything(h, f).includes(value.slice(0, 8)), shape);
    // a start passes it over and says why, without the value
    const mc = require('../lib/module-credentials');
    const {layout} = require('../lib/home');
    const where = layout({COUNTINGHOUSE_HOME: h});
    const record = require('../lib/module-record').readModulesRecord(where);
    const s = await mc.forStart(where, record, {env: {}, ghToken: async () => ({why: 'none'})});
    const st = s.states.get(ACCESS);
    assert.strictEqual(st.state, 'store-problem');
    assert.ok(!st.reason.includes(value.slice(0, 8)), st.reason);
  }
});

// (the home's reading keyed on the path the store checks: the kernel's real path -- on Windows a short or differently
// cased spelling of the same folder, which the JS one keeps (a runner's RUNNER~1). Run twice: as it is, and with the
// kernel's answer another spelling of the same folder, as on such a runner)
test('Windows (win-acl stubbed): the home\'s own DACL is checked before a write, at the kernel\'s real path; one another user can reach, or that can\'t be read, refuses', () => {
  const realNative = fs.realpathSync.native;
  for (const spelled of [false, true]) {
    const h = tmp('ch-cred-winhome-');
    if (spelled) fs.realpathSync.native = (p, ...rest) => { const r = realNative(p, ...rest); return r === realNative(h) ? `${r}${path.sep}.` : r; };
    try {
      const me = 'S-1-5-21-1-2-3-1001';
      const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
      const open = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817}]};
      const {privateProblem} = require('../lib/win-acl');
      const realHome = fs.realpathSync.native(h);
      const seam = (homeAcl) => ({privateProblem, fileAcl: (p) => { if (p === realHome) { if (homeAcl instanceof Error) throw homeAcl; return readAs(p, homeAcl); } return readAs(p, mine); },
        makePrivateDirs: (dirs) => dirs.map(() => asDir(mine)), createPrivate: (file, data) => fs.writeFileSync(file, data, {flag: 'wx'})});
      const entry = {origin: ORIGIN, source: 'stored', value: made()};
      assert.throws(() => store.bind(h, ACCESS, VAR, entry, {held: require('./store-helpers').FIXTURE_HELD, platform: 'win32', acl: seam(open)}), /is accessible by S-1-5-32-545/, `spelled: ${spelled}`);
      assert.throws(() => store.bind(h, ACCESS, VAR, entry, {held: require('./store-helpers').FIXTURE_HELD, platform: 'win32', acl: seam(new Error('powershell failed'))}), /access list could not be read \(powershell failed\)/);
      assert.ok(!fs.existsSync(path.join(h, 'credentials')), 'nothing made under a home that failed');
    } finally { fs.realpathSync.native = realNative; }
  }
});

// (cold-start part 3: the folder's ACL and the file's in one PowerShell run,
// each judged as before)
test('Windows (win-acl stubbed): reading the store asks the folder\'s and the file\'s ACLs in one prefetch, never a single read; each judged as before', () => {
  const h = tmp('ch-cred-winread-');
  const me = 'S-1-5-21-1-2-3-1001';
  const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
  const open = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817}]};
  const {privateProblem} = require('../lib/win-acl');
  // (written as this system writes it; only the read is Windows', stubbed)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const dir = path.join(h, 'credentials');
  const file = path.join(dir, 'credentials.json');
  const reading = (fileAcl) => {
    const seen = {prefetched: [], single: 0};
    return {seen, acl: {privateProblem, fileAcl: (p) => { seen.single++; return readAs(p, mine); },
      prefetch: (paths) => { seen.prefetched.push(paths.map((p) => path.resolve(p))); return (p) => readAs(p, path.resolve(p) === path.resolve(file) ? fileAcl : mine); }}};
  };
  const good = reading(mine);
  const got = store.readStore(h, {platform: 'win32', acl: good.acl});
  // (with endpoints.json beside it, in the same batch: one run for the store's read -- 2b)
  assert.deepStrictEqual(good.seen.prefetched, [[path.resolve(dir), path.resolve(file), path.resolve(dir, 'endpoints.json'), path.resolve(dir, 'endpoints.seen'), path.resolve(dir, 'endpoints.key')]]);
  assert.strictEqual(good.seen.single, 0, 'no single read');
  assert.ok(got != null && got.modules != null && got.modules.size === 1, JSON.stringify(got && [...(got.modules || [])]));
  // (a file another user can reach: refused as before, from the prefetched ACL)
  const bad = reading(open);
  assert.throws(() => store.readStore(h, {platform: 'win32', acl: bad.acl}), (e) => {
    // (the path said once)
    assert.strictEqual(e.message, `${file} is accessible by S-1-5-32-545; remove it and add the credential again`);
    return true;
  });
  assert.strictEqual(bad.seen.single, 0);
});

test('Windows (win-acl stubbed): a store path the batch could not answer goes to the caller\'s own single read', () => {
  const h = tmp('ch-cred-winread-');
  const me = 'S-1-5-21-1-2-3-1001';
  const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
  const {privateProblem} = require('../lib/win-acl');
  // (with an endpoint, so all four store files are there: a plain key writes no record file)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}}, {held: require('./store-helpers').FIXTURE_HELD});
  const asked = [];
  const acl = {privateProblem, fileAcl: (p) => { asked.push(path.resolve(p)); return readAs(p, mine); },
    prefetch: (paths, opts) => require('../lib/win-acl').prefetch(paths, Object.assign({}, opts, {run: () => { throw new Error('the run failed'); }}))};
  const got = store.readStore(h, {platform: 'win32', acl});
  assert.ok(got.modules.size === 1);
  // (the folder checked for each of the store's two files: the keys', then the endpoints' -- 2b)
  assert.deepStrictEqual(asked, ['credentials.json', 'endpoints.json', 'endpoints.seen', 'endpoints.key'].flatMap((n) => [path.resolve(h, 'credentials'), path.resolve(h, 'credentials', n)]));
});

test('Windows (win-acl stubbed): a directory or file whose DACL fails is refused with icacls to fix it; a new directory is made private', () => {
  const h = tmp('ch-cred-win-');
  const me = 'S-1-5-21-1-2-3-1001';
  const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
  const open = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817}]};
  const {privateProblem} = require('../lib/win-acl');
  let made_ = 0;
  const acl = (dirAcl) => ({privateProblem, fileAcl: () => asDir(dirAcl), makePrivateDirs: (dirs) => { made_ += 1; return dirs.map(() => asDir(mine)); }});
  assert.strictEqual(store.checkDir(path.join(h, 'credentials'), {platform: 'win32', acl: acl(mine), create: true}), 'ok');
  // (a new folder that doesn't read back private: the check's line, its path said once)
  const h2 = tmp('ch-cred-win-');
  const madeOpen = path.join(h2, 'credentials');
  assert.throws(() => store.checkDir(madeOpen, {platform: 'win32', create: true, acl: {privateProblem, fileAcl: () => asDir(open), makePrivateDirs: (dirs) => dirs.map((d) => { fs.mkdirSync(d, {recursive: true}); return asDir(open); })}}), (e) => {
    assert.strictEqual(e.message, `${madeOpen} is accessible by S-1-5-32-545`);
    return true;
  });
  assert.strictEqual(made_, 1, 'a new directory is made private');
  assert.throws(() => store.checkDir(path.join(h, 'credentials'), {platform: 'win32', acl: acl(open)}), (e) => /accessible by S-1-5-32-545/.test(e.message) && /in Windows PowerShell \(powershell\.exe\):\n  icacls '.*credentials' \/inheritance:r/.test(e.message));
  // (its words exactly, then the shared lines, one to a line under them)
  const dir = path.join(h, 'credentials');
  const {fixHint} = require('../lib/win-acl');
  assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: acl(open)}), (e) => {
    assert.strictEqual(e.message, `${privateProblem(dir, asDir(open), {directory: true})}; the keys in it may already have been read: replace them where you made them once it is private; to make it this user's alone, in Windows PowerShell (powershell.exe):\n  ${fixHint(dir, asDir(open), {directory: true})}`);
    assert.ok(e.message.includes(`\n  icacls '${dir}' /inheritance:r /grant:r '*${me}:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F'\n  $i = Get-Item -LiteralPath '${dir}' -Force;`), e.message);
    return true;
  });
  assert.throws(() => store.checkDir(path.join(h, 'credentials'), {platform: 'win32', acl: {privateProblem, fileAcl: () => { throw new Error('powershell failed'); }}}), /access list could not be read \(powershell failed\)/);
  // (read as a file: what a swap looks like -- moved aside, never the lines, which would secure what may not be this user's)
  assert.throws(() => store.checkDir(dir, {platform: 'win32', acl: {privateProblem, fileAcl: () => asFile(open)}}), (e) => {
    assert.ok(e.message.startsWith(`${dir} was read as a file, not as the folder it should be; it may already have been read or changed: move it aside`), e.message);
    assert.ok(!/icacls/.test(e.message), e.message);
    return true;
  });
});

// A credentials file read by the folder reader (swapped since ch-local looked): the store's own advice for a file that
// isn't private, the next step that secures nothing that may not be this user's
test('Windows (win-acl stubbed): a credentials file read as a folder is refused with the store\'s own advice', () => {
  const h = tmp('ch-cred-winkind-');
  const me = 'S-1-5-21-1-2-3-1001';
  const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
  const {privateProblem} = require('../lib/win-acl');
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const file = path.join(h, 'credentials', 'credentials.json');
  const acl = {privateProblem, fileAcl: (p) => readAs(p, mine),
    prefetch: () => (p) => (path.resolve(p) === path.resolve(file) ? asDir(mine) : readAs(p, mine))};
  assert.throws(() => store.readStore(h, {platform: 'win32', acl}), (e) => {
    assert.strictEqual(e.message, `${file} was read as a folder, not as the file it should be; remove it and add the credential again`);
    return true;
  });
});


test('the hidden reader: nothing echoed, raw mode restored, a pasted line\'s CRLF ends it, backspace, Ctrl-C aborts', async () => {
  const {EventEmitter} = require('node:events');
  const tty = () => {
    const s = new EventEmitter();
    s.isRaw = false;
    s.modes = [];
    s.setRawMode = (on) => { s.modes.push(on); s.isRaw = on; };
    s.setEncoding = () => {};
    s.resume = () => {};
    s.pause = () => {};
    return s;
  };
  const err = {text: '', write(t) { this.text += t; }};
  const value = made();
  let stdin = tty();
  let p = readHidden('token: ', {stdin, stderr: err});
  stdin.emit('data', `${value}x\u007f\r\n`);
  assert.strictEqual(await p, value);
  assert.deepStrictEqual(stdin.modes, [true, false]);
  assert.strictEqual(err.text, 'token: \n', 'only the prompt and a newline: nothing echoed');
  stdin = tty();
  p = readHidden('token: ', {stdin, stderr: err});
  stdin.emit('data', 'abc\u0003');
  await assert.rejects(p, (e) => e.code === 'ABORTED');
  assert.deepStrictEqual(stdin.modes, [true, false]);
});

// the shared order (countinghouse's githubTokenPrecedence vectors, copied):
// start's choice, the daemon's and the conditions check's, for every case

test('the hidden reader: input that ends mid-prompt aborts and restores the terminal; raw mode is on before the prompt is shown', async () => {
  const {EventEmitter} = require('node:events');
  const order = [];
  const stdin = new EventEmitter();
  stdin.isRaw = false;
  stdin.setRawMode = (on) => { order.push(`raw:${on}`); stdin.isRaw = on; };
  stdin.setEncoding = () => {};
  stdin.resume = () => {};
  stdin.pause = () => {};
  const p = readHidden('token: ', {stdin, stderr: {write: (t) => { if (t === 'token: ') order.push('prompt'); }}});
  stdin.emit('data', 'partial');
  stdin.emit('end');
  await assert.rejects(p, (e) => e.code === 'ABORTED');
  assert.deepStrictEqual(order, ['raw:true', 'prompt', 'raw:false']);
});


// the /code-review medium on L5a, 2: a key a removed module left is listed
// and removable, also with nothing installed
test('remove: a key whose module is no longer installed is still removed, by its full or short name', async () => {
  const h = home();
  store.bind(h, '@countinghouse/ch-gone', VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const first = io(h);
  assert.strictEqual(await credentials({action: 'remove', name: 'ch-gone'}, first), 0);
  assert.strictEqual(store.readStore(h).modules.get('@countinghouse/ch-gone'), undefined);
  // (no session has it to unload, and no key added would load it)
  assert.match(first.out, /the stored credential for ch-gone is removed/);
  assert.doesNotMatch(first.out, /An agent you already had open/);
  // nothing installed at all
  fs.rmSync(path.join(h, 'modules.json'));
  store.bind(h, '@countinghouse/ch-gone', VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const f = io(h);
  assert.strictEqual(await credentials({action: 'list'}, f), 0, f.err);
  assert.match(f.out, /^ch-gone {2}COUNTINGHOUSE_GITHUB_TOKEN {2}https:\/\/api\.githubcopilot\.com {2}stored {2}\(not installed/m);
  assert.strictEqual(await credentials({action: 'remove', name: '@countinghouse/ch-gone'}, io(h)), 0);
  assert.strictEqual(store.readStore(h).modules.get('@countinghouse/ch-gone'), undefined);
  // an argument that names nothing stored is still never shown back
  const odd = io(h);
  const typedByMistake = made();
  assert.strictEqual(await credentials({action: 'remove', name: typedByMistake}, odd), 2);
  assert.ok(!(odd.out + odd.err).includes(typedByMistake));
});

// the /code-review medium on L5a, 4: --to is checked at a terminal too
test('add at a terminal with --to another origin is refused before anything is asked', async () => {
  const h = home();
  const f = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: 'https://api.example.com'}, f), 2);
  assert.match(f.err, /sends its credential to https:\/\/api\.githubcopilot\.com, not the address given/);
  assert.strictEqual(f.prompts, undefined, 'nothing asked');
  assert.strictEqual(bound(h), null);
});

// the /code-review medium on L5a, 3: a terminal on standard input whose
// output is redirected would echo the key
test('add with a terminal on standard input but not both ways is refused: the key would echo', async () => {
  const h = home();
  const f = io(h, {terminal: false, stdin: `${made()}\n`});
  f.stdinIsTTY = true;
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, f), 2);
  assert.match(f.err, /typed only at a terminal both ways/);
  assert.strictEqual(bound(h), null);
});

// the Reviewer's high review of L5a, 2: the runtime's own grammar for a
// variable (countinghouse lib/remote/declaration.js VARIABLE), copied
test('the store takes every variable name the runtime takes: its grammar, copied and pinned', () => {
  assert.strictEqual(store.VARIABLE.source, '^[A-Za-z_][A-Za-z0-9_]*$');
  for (const v of ['lower_case', '_LEADING', `A${'B'.repeat(100)}`]) assert.ok(store.VARIABLE.test(v), v);
  const h = home();
  store.bind(h, ACCESS, 'lower_case', {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  assert.ok(store.readStore(h).modules.get(ACCESS).has('lower_case'));
});

// the Reviewer's high review of L5a, 4: an empty or silent standard input
test('standard input that held nothing, or stayed open and silent, is refused, nothing stored', async () => {
  const h = home();
  const empty = io(h, {terminal: false, stdin: ''});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, empty), 2);
  assert.match(empty.err, /standard input held no key/);
  const silent = io(h, {terminal: false});
  silent.readStdin = async () => { throw Object.assign(new Error('standard input sent nothing for 60 s'), {code: 'TIMEOUT'}); };
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, silent), 1);
  assert.match(silent.err, /standard input sent nothing for 60 s: pipe the key in, one line, and close the input/);
  assert.strictEqual(bound(h), null);
});

// the Reviewer's high review of L5a, 5: a renamed variable to the same
// origin is said as that, not as somewhere new
test('a stored key for another variable name at the same origin is named as a rename', async () => {
  const h = home();
  store.bind(h, ACCESS, 'OLD_NAME', {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const f = io(h, {terminal: false, stdin: `${made()}\n`});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, f), 2);
  assert.match(f.err, /it now names its credential COUNTINGHOUSE_GITHUB_TOKEN \(the stored key is OLD_NAME, for the same address, https:\/\/api\.githubcopilot\.com\)/);
  assert.ok(!/somewhere new/.test(f.err));
});

// the Reviewer's high review of L5a, 7: install's end restarts once
test('install\'s end asks for each module, then says the restart once for all of them', async () => {
  const {askMissing} = require('../lib/credentials-command');
  const h = home({extra: {'@countinghouse/ch-access-two': `${ORIGIN}/mcp/`}});
  const f = io(h, {typed: made(), answers: ['n', 'n']});
  await askMissing(f, [ACCESS, '@countinghouse/ch-access-two']);
  assert.ok(bound(h) != null && bound(h, '@countinghouse/ch-access-two') != null);
  assert.strictEqual(f.out.split('may need a restart to use this key').length - 1, 1, f.out);
});

// the Fable pass on L5a, F5: a gh login is only ever for GitHub's origin
test('the store refuses an entry that pairs the gh login with another origin at add', () => {
  const h = home();
  assert.throws(() => store.bind(h, ACCESS, VAR, {origin: 'https://api.example.com', source: 'gh'}, {held: require('./store-helpers').FIXTURE_HELD}), /a gh login is only ever used for https:\/\/api\.githubcopilot\.com/);
});

// the Fable pass on L5a, F2: where a key goes is said on standard error
test('add says the variable and destination on standard error, never only on standard output', async () => {
  const h = home();
  const f = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.match(f.err, /ch-access-github 1\.0\.0 declares one credential:\n {2}COUNTINGHOUSE_GITHUB_TOKEN, sent to https:\/\/api\.githubcopilot\.com/);
  assert.match(f.err, /stored for ch-access-github: COUNTINGHOUSE_GITHUB_TOKEN, sent to https:\/\/api\.githubcopilot\.com/);
  assert.ok(!/sent to/.test(f.out), f.out);
});

// the medium on the high round, 6 and 7: a variable named __proto__ is
// stored as any other; a hand-written gh entry for another origin takes
// only its own module down, and the CLI can still remove it
test('a variable named __proto__ is stored as an own key, and read back', () => {
  const h = home();
  store.bind(h, ACCESS, '__proto__', {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  assert.ok(store.readStore(h).modules.get(ACCESS).has('__proto__'));
});

test('a hand-written gh entry for another origin is read, refused at use for that module, and removable', async () => {
  const h = home({extra: {'@countinghouse/ch-access-two': `${ORIGIN}/mcp/`}});
  fs.mkdirSync(path.join(h, 'credentials'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(h, 'credentials', 'credentials.json'), JSON.stringify({v: 2, modules: {
    [ACCESS]: {[VAR]: {origin: 'https://api.example.com', source: 'gh'}},
    '@countinghouse/ch-access-two': {[VAR]: {origin: ORIGIN, source: 'stored', value: made()}}}}), {mode: 0o600});
  const read = store.readStore(h);
  assert.strictEqual(read.modules.get(ACCESS).get(VAR).source, 'gh');
  const mc = require('../lib/module-credentials');
  const s = mc.stateOf(ACCESS, {variable: VAR, origin: 'https://api.example.com', endpoint: {url: 'https://api.example.com/mcp/', headers: {}, tools: TOOLS}}, {bindings: read.modules}, {token: 'x'});
  assert.strictEqual(s.state, 'store-problem');
  assert.match(s.reason, /uses your gh login, which is given only to https:\/\/api\.githubcopilot\.com/);
  assert.strictEqual(await credentials({action: 'remove', name: 'ch-access-github'}, io(h)), 0);
  assert.ok(store.readStore(h).modules.get('@countinghouse/ch-access-two') != null, 'the other module\'s key is untouched');
});

// the Reviewer's round 3, 1: a racing add's rename swaps the file between
// the check and the read: read once more; a second race is transient, never
// a file found wrong
test('a read raced by an add is read again; raced twice it is transient, not a store problem that unloads', () => {
  const h = home();
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held: require('./store-helpers').FIXTURE_HELD});
  const ownFile = require('../lib/own-file');
  const real = ownFile.readOwnFile;
  const raced = () => Object.assign(new Error('it changed while it was checked'), {code: 'NOT_PRIVATE', raced: true});
  try {
    let races = 1;
    ownFile.readOwnFile = (...a) => { if (races > 0) { races -= 1; throw raced(); } return real(...a); };
    assert.ok(store.readStore(h).modules.get(ACCESS) != null, 'one race: read again');
    ownFile.readOwnFile = () => { throw raced(); };
    assert.throws(() => store.readStore(h), (e) => e.transient === true && /was being replaced while it was read/.test(e.message));
    const mc = require('../lib/module-credentials');
    const {layout} = require('../lib/home');
    const where = layout({COUNTINGHOUSE_HOME: h}, () => '/nowhere');
    const record = require('../lib/module-record').readModulesRecord(where);
    const states = mc.applyStates(where, record, new Map([[ACCESS, {variable: VAR, origin: ORIGIN, source: 'stored', digest: 'x', slot: 'COUNTINGHOUSE_CREDENTIAL_1'}]]));
    assert.ok(states.unreadable != null && states.size === 0, 'decides nothing');
  } finally {
    ownFile.readOwnFile = real;
  }
});

// the Reviewer's round 3, 2 and 6: a hand-written gh entry for another
// origin is never "restart your client", and status never calls it usable
test('a gh entry for another origin with no slot says its own reason, and status says it is not loaded', async () => {
  const h = home({url: 'https://api.example.com/mcp/'});
  fs.mkdirSync(path.join(h, 'credentials'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(h, 'credentials', 'credentials.json'), JSON.stringify({v: 2, modules: {[ACCESS]: {[VAR]: {origin: 'https://api.example.com', source: 'gh'}}}}), {mode: 0o600});
  const mc = require('../lib/module-credentials');
  const {layout} = require('../lib/home');
  const where = layout({COUNTINGHOUSE_HOME: h}, () => '/nowhere');
  const record = require('../lib/module-record').readModulesRecord(where);
  const s = mc.applyStates(where, record, new Map()).get(ACCESS);
  assert.strictEqual(s.state, 'store-problem');
  assert.ok(!/restart/.test(s.reason), s.reason);
  // status (by module, L1b-1) says the part's own reason, and asks no gh login for it
  const f = io(h);
  assert.strictEqual(await require('../lib/packs-command').status({}, f), 0, f.err);
  assert.match(f.out, /^  ch-access-github \S+ +part; not available: its stored credential uses your gh login, which is given only to https:\/\/api\.githubcopilot\.com/m);
  assert.ok(!f.execs.some((e) => e.cmd === 'gh'), 'gh is not asked for a binding it could not serve');
});

// the Reviewer's round 3, 7: input past the limit is refused at once
test('standard input over the limit is refused as too long, nothing stored', async () => {
  const h = home();
  const f = io(h, {terminal: false});
  f.readStdin = async () => { throw Object.assign(new Error('standard input held more than 4098 bytes'), {code: 'TOO_LONG'}); };
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, f), 2);
  assert.match(f.err, /one line of at most 4096 bytes/);
  assert.strictEqual(bound(h), null);
});

// the medium on B-shim-allow: a read error at the y/N (a paste too long,
// say) ends there -- the next hidden read would take the paste's buffered
// tail as the key
test('a y/N the terminal could not read (too long) stores nothing and asks no key', POSIX, async () => {
  const h = home();
  const f = io(h, {typed: made(), gh: made()});
  f.readHidden = async (prompt) => { f.prompts = [...(f.prompts || []), prompt]; throw Object.assign(new Error('more than 4096 characters'), {code: 'TOO_LONG'}); };
  assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0);
  assert.strictEqual(f.prompts.length, 1, 'no key prompt after it');
  assert.match(f.err, /the answer could not be read \(TOO_LONG\); nothing was stored/);
  assert.strictEqual(bound(h), null);
});

// A binding records the endpoint its key was given for: the remote's URL, its declared headers and its tools, as the
// runtime compares them (2b); the store keeps it and refuses one it couldn't hand the runtime
test('the store keeps a binding\'s endpoint in endpoints.json beside the keys, by the runtime\'s rules; credentials.json stays as 1.0.x reads it', POSIX, () => {
  const h = tmp('ch-cred-endpoint-');
  const held = require('./store-helpers').FIXTURE_HELD;
  const endpoint = {url: `${ORIGIN}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, tools: ['actions_list', 'list_commits']};
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'gh', endpoint}, {held});
  assert.deepStrictEqual(store.readStore(h).modules.get(ACCESS).get(VAR), {origin: ORIGIN, source: 'gh', endpoint});
  const value = made();
  // (step 3: never "every tool" -- a binding's tools are always a list; tools: null is refused below)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value, endpoint: {...endpoint, tools: ['list_commits']}}, {held});
  assert.deepStrictEqual(store.readStore(h).modules.get(ACCESS).get(VAR), {origin: ORIGIN, source: 'stored', value, endpoint: {...endpoint, tools: ['list_commits']}});
  // (the keys' file exactly as 1.0.1 reads it, by 1.0.1's own parser: a rollback keeps every key; the endpoint is beside it)
  const {file, endpoints} = store.paths(h);
  const frozen = path.join(__dirname, 'fixtures', 'v1.0.1-credential-parse', 'parse.js');
  assert.strictEqual(require('node:crypto').createHash('sha256').update(fs.readFileSync(frozen)).digest('hex'), '0c81dfcdf28bfe561ad0b86f89c985cd468f575d2e886696dfeeedfaa39cfeb6', 'the frozen parser is 1.0.1\'s');
  assert.deepStrictEqual(require(frozen).parse(fs.readFileSync(file, 'utf8'), file).modules.get(ACCESS).get(VAR), {origin: ORIGIN, source: 'stored', value});
  assert.strictEqual(fs.statSync(endpoints).mode & 0o777, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(endpoints, 'utf8')), {v: 1, modules: {[ACCESS]: {[VAR]: {origin: ORIGIN, key: keyOf(value, h), ...endpoint, tools: ['list_commits']}}}}, 'for that key, by its HMAC: never the value');
  assert.ok(!fs.readFileSync(store.paths(h).seen, 'utf8').includes(require('node:crypto').createHash('sha256').update(value).digest('hex')), 'no bare hash of the key anywhere');
  assert.ok(!fs.readFileSync(endpoints, 'utf8').includes(value), 'the value nowhere in it');
  // (what the runtime takes, no more and no less: no cap it lacks; names once without case; no control characters)
  const many = Object.fromEntries(Array.from({length: 32}, (_, i) => [`X-H${i}`, 'v'.repeat(1024)]));
  assert.doesNotThrow(() => store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'gh', endpoint: {...endpoint, headers: many}}, {held}));
  for (const bad of [{...endpoint, url: 'https://other.invalid/mcp/'}, {...endpoint, url: 'not a url'}, {...endpoint, headers: {A: 1}}, {...endpoint, headers: {'bad name': 'v'}},
    {...endpoint, headers: {'X-A': '1', 'x-a': '2'}}, {...endpoint, headers: {A: 'line\u0001'}},
    {...endpoint, tools: []}, {...endpoint, tools: ['a', 'a']}, {...endpoint, tools: ['has space']}, {url: endpoint.url, headers: {}}, {...endpoint, more: 1},
    {...endpoint, tools: null}]) {
    assert.throws(() => store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'gh', endpoint: bad}, {held}), (e) => e.code === 'CREDENTIALS_INVALID', JSON.stringify(bad).slice(0, 120));
  }
  // (remove takes the endpoint too)
  store.unbind(h, ACCESS, {held});
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(endpoints, 'utf8')).modules, {});
});

test('the records: a key that had one never loses it to a missing file (moved, replaced, a lost secret); one that never had one is narrowed; an add rebuilds them', POSIX, () => {
  const h = tmp('ch-cred-records-');
  const held = require('./store-helpers').FIXTURE_HELD;
  const endpoint = {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['actions_list']};
  const OTHER = '@t/other';
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  store.bind(h, OTHER, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  const {endpoints, seen, keyFile} = store.paths(h);
  const of = (m) => store.readStore(h).modules.get(m).get(VAR);
  // (endpoints.json moved aside: every key that had a record is refused, never narrowed afresh -- the Reviewer's ruling)
  fs.renameSync(endpoints, `${endpoints}.aside`);
  for (const m of [ACCESS, OTHER]) assert.match(String(of(m).endpointBad), /its recorded endpoint is gone/, m);
  // (an add rebuilds the record for that key; the other stays refused until it is added too)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  assert.ok(of(ACCESS).endpoint != null && of(ACCESS).endpointBad == null);
  assert.match(String(of(OTHER).endpointBad), /its recorded endpoint is gone/);
  // (endpoints.key gone while records remain: every key refused -- a lost secret is never "never recorded"; an add
  // makes a new one, under which only that key is recorded)
  fs.rmSync(keyFile);
  for (const m of [ACCESS, OTHER]) assert.match(String(of(m).endpointBad), /endpoints\.key is gone/, m);
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  assert.ok(of(ACCESS).endpoint != null);
  assert.match(String(of(OTHER).endpointBad), /its recorded endpoint is gone/, 'its record named the lost secret');
  // (endpoints.seen or endpoints.json broken: every key refused; an add rebuilds them, the other still refused)
  for (const [file, text] of [[seen, '{'], [endpoints, '{'], [endpoints, JSON.stringify({v: 2, modules: {}})]]) {
    fs.writeFileSync(file, text);
    for (const m of [ACCESS, OTHER]) assert.match(String(of(m).endpointBad), /can't be used/, `${path.basename(file)} ${text}`);
    store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
    assert.ok(of(ACCESS).endpoint != null, `${path.basename(file)} rebuilt`);
    assert.ok(of(OTHER).endpointBad != null, `${path.basename(file)}: the other never narrowed afresh`);
  }
  // (an entry that isn't a record: that key refused)
  const doc = JSON.parse(fs.readFileSync(endpoints, 'utf8'));
  doc.modules[ACCESS][VAR].tools = 'x';
  fs.writeFileSync(endpoints, JSON.stringify(doc));
  assert.match(String(of(ACCESS).endpointBad), /its recorded endpoint has tools/);
  // (a key that never had one -- from before 2b, or added by an earlier ch-local: none, so narrowed once at a start)
  const h2 = tmp('ch-cred-records-old-');
  store.bind(h2, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held});
  const b2 = store.readStore(h2).modules.get(ACCESS).get(VAR);
  assert.ok(b2.endpoint == null && b2.endpointBad == null, 'never recorded: narrowed at a start');
  // (another key since, under this secret, added by an earlier ch-local (credentials.json alone): narrowed once)
  const v3 = made();
  const keys = JSON.parse(fs.readFileSync(store.paths(h).file, 'utf8'));
  keys.modules[ACCESS][VAR].value = v3;
  fs.writeFileSync(store.paths(h).file, JSON.stringify(keys));
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  const raw = JSON.parse(fs.readFileSync(store.paths(h).file, 'utf8'));
  raw.modules[ACCESS][VAR].value = v3;
  fs.writeFileSync(store.paths(h).file, JSON.stringify(raw));
  const ends = JSON.parse(fs.readFileSync(endpoints, 'utf8'));
  delete ends.modules[ACCESS];
  fs.writeFileSync(endpoints, JSON.stringify(ends));
  // (B1, the Reviewer's re-check: a line for another key and no record is refused, whatever put it there -- the cost, a
  // 1.0 round trip's key needs one more add, accepted)
  assert.match(String(of(ACCESS).endpointBad), /its recorded endpoint is gone/, 'another key under this secret: refused until added again');
});

// 2b: the key is given for the endpoint the module declares: the consent names its tools, and the binding records the
// endpoint (URL, declared headers, tools) the runtime holds a later version to (business's words for the line)
test('add: the consent names the tools the module declares, and the binding records its endpoint', POSIX, async () => {
  const h = home();
  const tools = ['actions_list', 'get_job_logs', 'list_commits'];
  require('./store-helpers').storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [{name: 'github', url: `${ORIGIN}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, credential: VAR, tools}]}});
  const value = made();
  const f = io(h, {typed: value});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.match(f.err, /^ch-access-github 1\.0\.0 declares one credential:\n {2}COUNTINGHOUSE_GITHUB_TOKEN, sent to https:\/\/api\.githubcopilot\.com \(its remote "github"\), to call only actions_list, get_job_logs and list_commits\n/);
  assert.deepStrictEqual(bound(h, ACCESS, {endpoint: true}), {origin: ORIGIN, source: 'stored', value, endpoint: {url: `${ORIGIN}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, tools}});
});

// the medium on 2b's round: a change that stops between the two files never leaves a key bound wider than consented --
// a key under another key's record gets nothing, and a key is never left with none (narrowed afresh)
test('a change that stops between the keys\' file and the endpoints\': never a key under another\'s record, never a key left with none', POSIX, () => {
  const h = tmp('ch-cred-between-');
  const held = require('./store-helpers').FIXTURE_HELD;
  const wide = {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a', 'b', 'c']};
  const v1 = made();
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: v1, endpoint: wide}, {held});
  // (a lock check that fails at the Nth call: each file before it written whole, the rest never -- at every point the
  // key on disk has its own record, or none it can use: never another key's)
  const stopsAt = (n) => { let calls = 0; return store.testOnlyHeld(() => { calls += 1; if (calls === n) throw new Error('stopped'); }); };
  for (const n of [1, 2, 3, 4, 5]) {
    const v2 = made();
    assert.throws(() => store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: v2, endpoint: {...wide, tools: ['a']}}, {held: stopsAt(n)}), String(n));
    const b = store.readStore(h).modules.get(ACCESS).get(VAR);
    const want = b.value === v2 ? ['a'] : ['a', 'b', 'c'];
    assert.ok(b.endpointBad != null || (b.endpoint != null && JSON.stringify(b.endpoint.tools) === JSON.stringify(want)), `stopped at ${n}: ${JSON.stringify({tools: b.endpoint && b.endpoint.tools, bad: b.endpointBad, isNew: b.value === v2})}`);
    store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: v1, endpoint: wide}, {held});
  }
  // (a remove that stops between them: the key gone, or still with its record -- never with none)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: wide}, {held});
  assert.throws(() => store.unbind(h, ACCESS, {held: stopsAt(3)}));
  const left = store.readStore(h).modules.get(ACCESS);
  assert.ok(left == null || left.get(VAR).endpoint != null, 'a key left keeps its record');
  // (a record that isn't an object, or has no origin, is a problem for that key, never "none")
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: wide}, {held});
  for (const raw of [null, 'x', {...wide}]) {
    fs.writeFileSync(store.paths(h).endpoints, JSON.stringify({v: 1, modules: {[ACCESS]: {[VAR]: raw}}}));
    assert.strictEqual(typeof store.readStore(h).modules.get(ACCESS).get(VAR).endpointBad, 'string', JSON.stringify(raw));
  }
});

// business on 2b: an endpoints.json others can change may already have been widened -- no chmod offered then, only
// moving it aside; one others can merely read may be made private; the claim says what a start does next, whole
test('a record file others can change is never offered as made private; one others can read may be; adding the key again rewrites it', POSIX, () => {
  const h = tmp('ch-cred-endpoints-mode-');
  const held = require('./store-helpers').FIXTURE_HELD;
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}}, {held});
  for (const file of [store.paths(h).endpoints, store.paths(h).seen, store.paths(h).keyFile]) {
    fs.chmodSync(file, 0o664);
    const w = store.readStore(h).modules.get(ACCESS).get(VAR).endpointBad;
    assert.ok(w.includes(`${file}: its mode is 0664: group or others can change it; it may already have been changed`) && !/chmod/.test(w), w);
    fs.chmodSync(file, 0o644);
    const r = store.readStore(h).modules.get(ACCESS).get(VAR).endpointBad;
    assert.ok(r.endsWith('group or others have access') && !/chmod/.test(r), r);
    // (status and start: add it again, or make it private -- business's words)
    const b = store.readStore(h).modules.get(ACCESS).get(VAR);
    const said = require('../lib/module-credentials').stateOf(ACCESS, {variable: VAR, origin: ORIGIN, remote: 'github', endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}},
      {problem: null, bindings: new Map([[ACCESS, new Map([[VAR, b]])]])}, null, {home: h, launcher: null}).reason;
    assert.ok(said.endsWith(`group or others have access; add it again: run \`${said.match(/run `([^`]+)`/)[1]}\`, or make the file this user's alone (chmod 600 "${file}")`), said);
    fs.chmodSync(file, 0o600);
  }
  // (what status and start say: the problem, then the one way back)
  fs.writeFileSync(store.paths(h).endpoints, '{');
  const b = store.readStore(h).modules.get(ACCESS).get(VAR);
  const st = require('../lib/module-credentials').stateOf(ACCESS, {variable: VAR, origin: ORIGIN, remote: 'github', endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}},
    {problem: null, bindings: new Map([[ACCESS, new Map([[VAR, b]])]])}, null, {home: h, launcher: null});
  assert.match(st.reason, /^it gets no key, and is not loaded: .*endpoints\.json can't be used \(not JSON\); add it again: run `[^`]*credentials add ch-access-github`$/);
});

// the Fable high on 2b, H1: endpoints.json is never written larger than the store reads back -- a write that would be
// is refused before the rename, so every record already there stays readable; and an endpoint keeps the runtime's
// bounds (URL 2048, 32 headers, a name of 128, a value of 1024)
test('endpoints.json is never written larger than it is read; an endpoint keeps the runtime\'s bounds', POSIX, () => {
  const h = tmp('ch-cred-endpoints-size-');
  const held = require('./store-helpers').FIXTURE_HELD;
  const big = {url: `${ORIGIN}/mcp/`, headers: Object.fromEntries(Array.from({length: 32}, (_, i) => [`X-H${i}`, 'v'.repeat(1024)])), tools: ['a']};
  let refused = null;
  for (let i = 0; i < 20 && refused == null; i++) {
    try { store.bind(h, `@t/m${i}`, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: big}, {held}); } catch (e) { refused = e; }
  }
  assert.ok(refused != null && /larger than/.test(refused.message) && /nothing was stored/.test(refused.message), String(refused && refused.message));
  assert.ok(fs.statSync(store.paths(h).endpoints).size <= store.MAX_BYTES);
  for (const [m, vars] of store.readStore(h).modules) assert.ok(vars.get(VAR).endpoint != null, `${m} keeps its record`);
  for (const bad of [{...big, url: `${ORIGIN}/${'p'.repeat(2048)}`}, {...big, headers: {...big.headers, 'X-More': 'v'}},
    {...big, headers: {['X'.repeat(129)]: 'v'}}, {...big, headers: {A: 'v'.repeat(1025)}}]) {
    assert.throws(() => store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'gh', endpoint: bad}, {held}), (e) => e.code === 'CREDENTIALS_INVALID', JSON.stringify(bad).slice(0, 80));
  }
});

// the Fable high on 2b: M1 (the remote's name never forges the consent line), L2 (an endpoint the key can't be bound to
// is refused before the key is asked for; valid tool names shown verbatim), M2 (standard input never gives a key a
// wider endpoint than recorded), L1 (a rebind to another origin that stops midway leaves no key, never the old one
// without its record)
test('add: the consent line is the module\'s own words only where they are names; refused before asking where it can\'t bind; stdin never widens; a rebind never strands the old key', POSIX, async () => {
  const h = home();
  const put = (remote) => require('./store-helpers').storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [{url: `${ORIGIN}/mcp/`, credential: VAR, ...remote}]}});
  put({name: 'github"), to call only search\u001b[8m', tools: ['get?x', 'actions_list']});
  const f = io(h, {typed: made()});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, f), 0, f.err);
  assert.ok(!f.err.includes('\u001b'), 'no escape reaches the terminal');
  assert.match(f.err, /, to call only get\?x and actions_list\n/, 'valid names verbatim, all of them');
  assert.doesNotMatch(f.err, /\(its remote "github"\), to call only search/);
  // (tools the key can't be bound to: refused before a key is asked for)
  put({name: 'github', tools: []});
  const g = io(h, {typed: made()});
  assert.notStrictEqual(await credentials({action: 'add', name: 'ch-access-github'}, g), 0);
  assert.strictEqual((g.prompts || []).length, 0, 'never asked');
  assert.match(g.err, /tools/);
  // (standard input: the recorded ['actions_list'], and a version that asks for more -- refused, at a terminal only)
  put({name: 'github', tools: ['actions_list']});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github'}, io(h, {typed: made()})), 0);
  put({name: 'github', tools: ['actions_list', 'create_issue']});
  const p = io(h, {terminal: false, stdin: `${made()}\n`});
  assert.strictEqual(await credentials({action: 'add', name: 'ch-access-github', to: ORIGIN}, p), 2, p.err);
  assert.match(p.err, /asks for more; run `[^`]+credentials add ch-access-github` at a terminal to allow that\. Nothing was changed\./);
  // (L1: a rebind to another origin that stops after its first write: the old key gone, never left without its record)
  const held = require('./store-helpers').FIXTURE_HELD;
  const h2 = tmp('ch-cred-rebind-');
  store.bind(h2, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}}, {held});
  let calls = 0;
  const stops = store.testOnlyHeld(() => { calls += 1; if (calls === 3) throw new Error('stopped'); });
  assert.throws(() => store.bind(h2, ACCESS, VAR, {origin: 'https://other.invalid', source: 'stored', value: made(), endpoint: {url: 'https://other.invalid/mcp/', headers: {}, tools: ['a']}}, {held: stops}));
  const left = store.readStore(h2).modules.get(ACCESS);
  assert.ok(left == null || left.get(VAR).endpoint != null || left.get(VAR).endpointBad != null, `never a key with no record: ${JSON.stringify(left && [...left])}`);
});

// the Reviewer's re-check of 2b: B1, a key with a line in endpoints.seen and no record it can use is refused always --
// whosever the line (a change that stopped after writing it, or a key an earlier ch-local added since); B2,
// endpoints.seen gone while endpoints.json remains is broken; and a change too large for any of its files writes none
test('a line in endpoints.seen without a record is always refused; endpoints.seen gone alone is broken; a change too large writes nothing', POSIX, () => {
  const h = tmp('ch-cred-recheck-');
  const held = require('./store-helpers').FIXTURE_HELD;
  const endpoint = {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']};
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  const {endpoints, seen} = store.paths(h);
  // (B1: the line names another key under this secret, and the record is gone)
  const s = JSON.parse(fs.readFileSync(seen, 'utf8'));
  s.modules[ACCESS][VAR] = `${s.modules[ACCESS][VAR].split(':')[0]}:${'1'.repeat(64)}`;
  fs.writeFileSync(seen, JSON.stringify(s));
  fs.writeFileSync(endpoints, JSON.stringify({v: 1, modules: {}}));
  assert.match(String(store.readStore(h).modules.get(ACCESS).get(VAR).endpointBad), /its recorded endpoint is gone/);
  // (B2: endpoints.seen gone, endpoints.json still there)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  fs.rmSync(seen);
  assert.match(String(store.readStore(h).modules.get(ACCESS).get(VAR).endpointBad), /endpoints\.seen is gone while endpoints\.json remains/);
  // (a change too large: every file as it was)
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint}, {held});
  const before = ['file', 'endpoints', 'seen'].map((k) => fs.readFileSync(store.paths(h)[k], 'utf8'));
  const big = {url: `${ORIGIN}/mcp/`, headers: Object.fromEntries(Array.from({length: 32}, (_, i) => [`X-H${i}`, 'v'.repeat(1024)])), tools: ['a']};
  let refused = 0;
  for (let i = 0; i < 20; i++) {
    const snap = ['file', 'endpoints', 'seen'].map((k) => fs.readFileSync(store.paths(h)[k], 'utf8'));
    try { store.bind(h, `@t/m${i}`, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: big}, {held}); } catch (e) {
      refused += 1;
      assert.deepStrictEqual(['file', 'endpoints', 'seen'].map((k) => fs.readFileSync(store.paths(h)[k], 'utf8') === snap[['file', 'endpoints', 'seen'].indexOf(k)]), [true, true, true], 'nothing written');
      break;
    }
  }
  assert.strictEqual(refused, 1);
  assert.ok(before.length === 3);
});

// #273 on Windows (the Reviewer, 12-01): each private file a change writes was its own PowerShell runs -- the home's
// ACL, the folder's, the create, the read-back -- so a bind that also records an endpoint cost four times a plain one,
// and the start-in-place leg ran past its watchdog. A change's files are made in one batch (createPrivates) and read
// back from one prefetch, and a file whose content didn't change is not written: a bind with its endpoint, and a
// start's narrowing, cost the runs a plain bind did
test('Windows (win-acl stubbed): a change\'s files are made in one run and read back from one; nothing unchanged is written', () => {
  const me = 'S-1-5-21-1-2-3-1001';
  const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
  const {privateProblem} = require('../lib/win-acl');
  const counted = () => {
    const runs = {n: 0, made: []};
    const acl = {privateProblem,
      fileAcl: (p) => { runs.n++; return fs.statSync(p).isDirectory() ? asDir(mine) : readAs(p, mine); },
      prefetch: (paths) => { runs.n++; return (p) => (fs.statSync(p).isDirectory() ? asDir(mine) : readAs(p, mine)); },
      makePrivateDirs: (dirs) => { runs.n++; for (const d of dirs) fs.mkdirSync(d, {recursive: true, mode: 0o700}); return dirs.map(() => asDir(mine)); },
      createPrivate: (file, data) => { runs.n++; runs.made.push(path.basename(file)); fs.writeFileSync(file, data, {flag: 'wx', mode: 0o600}); },
      createPrivates: (list) => { runs.n++; for (const {file, data} of list) { runs.made.push(path.basename(file)); fs.writeFileSync(file, data, {flag: 'wx', mode: 0o600}); } }};
    return {runs, opts: {held: require('./store-helpers').FIXTURE_HELD, platform: 'win32', acl}};
  };
  const h = tmp('ch-cred-wincount-');
  // (a plain bind, no endpoint: the store's one file, as before 2b)
  const plain = counted();
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, plain.opts);
  assert.ok(plain.runs.made.every((f) => /credentials\.json/.test(f)), `no record file for a key with no endpoint: ${plain.runs.made}`);
  // (with an endpoint: four files, in the runs a plain bind takes)
  const h2 = tmp('ch-cred-wincount-');
  const full = counted();
  store.bind(h2, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}}, full.opts);
  assert.ok(full.runs.made.some((f) => /endpoints\.json/.test(f)), 'the record made');
  // (each a PowerShell run on Windows: the store's read, the home's ACL, the folder made private and checked, the batch's
  // one create, the one read-back prefetch -- 10 for a plain bind, and 10 with the endpoint's three files beside it)
  assert.deepStrictEqual([plain.runs.n, full.runs.n], [10, 10], `a plain bind, and one with its endpoint`);
  // (a start's narrowing of an old key: no more than a plain bind; the same key bound again with nothing changed writes
  // no record file)
  const h3 = tmp('ch-cred-wincount-');
  const v = made();
  store.bind(h3, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: v}, {held: require('./store-helpers').FIXTURE_HELD});
  const narrow = counted();
  assert.strictEqual(store.bindEndpoint(h3, ACCESS, VAR, ORIGIN, {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}, {...narrow.opts, entry: {origin: ORIGIN, source: 'stored', value: v}}), true);
  assert.strictEqual(narrow.runs.n, 8, 'a narrowing: its records only, in one batch');
  // (a start whose key is narrowed already writes nothing: forStart lists it no more -- module-credentials.test.js,
  // 'once' -- and the store refuses a second narrowing of it before any write)
  const twice = counted();
  assert.strictEqual(store.bindEndpoint(h3, ACCESS, VAR, ORIGIN, {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}, {...twice.opts, entry: {origin: ORIGIN, source: 'stored', value: v}}), false);
  assert.deepStrictEqual(twice.runs.made, [], 'no file made');
  const again = counted();
  store.bind(h2, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, again.opts);
  const again2 = counted();
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, again2.opts);
  assert.deepStrictEqual(again2.runs.made.filter((f) => /endpoints/.test(f)), [], 'a plain bind over a plain one writes no record file');
});

test('Windows (win-acl stubbed): a batch whose create fails stores nothing, and a rename that fails leaves no file of the batch behind', () => {
  const me = 'S-1-5-21-1-2-3-1001';
  const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
  const {privateProblem} = require('../lib/win-acl');
  const base = {privateProblem, fileAcl: (p) => (fs.statSync(p).isDirectory() ? asDir(mine) : readAs(p, mine)),
    prefetch: () => (p) => (fs.statSync(p).isDirectory() ? asDir(mine) : readAs(p, mine)),
    makePrivateDirs: (dirs) => { for (const d of dirs) fs.mkdirSync(d, {recursive: true, mode: 0o700}); return dirs.map(() => asDir(mine)); }};
  const entry = () => ({origin: ORIGIN, source: 'stored', value: made(), endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}});
  const held = require('./store-helpers').FIXTURE_HELD;
  // (the create fails: refused, nothing there)
  const h = tmp('ch-cred-winbatch-');
  assert.throws(() => store.bind(h, ACCESS, VAR, entry(), {held, platform: 'win32', acl: {...base, createPrivates: () => { throw new Error('file 2 of the batch was not made (IOException)'); }}}),
    (e) => e.code === 'CREDENTIALS_WRITE' && e.message === `${path.join(fs.realpathSync.native(h), 'credentials', 'endpoints.json')} could not be written (IOException); nothing was stored`);
  assert.deepStrictEqual(fs.readdirSync(path.join(h, 'credentials')), []);
  // (a run killed at its bound after it made two files: they are removed here, and no file is named)
  const h1 = tmp('ch-cred-winbatch-');
  assert.throws(() => store.bind(h1, ACCESS, VAR, entry(), {held, platform: 'win32', acl: {...base, createPrivates: (list) => {
    for (const {file, data} of list.slice(0, 2)) fs.writeFileSync(file, data, {flag: 'wx', mode: 0o600});
    const e = new Error('spawnSync powershell.exe ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e;
  }}}), (e) => e.code === 'CREDENTIALS_WRITE' && e.message === 'the stored credentials could not be written (ETIMEDOUT); nothing was stored');
  assert.deepStrictEqual(fs.readdirSync(path.join(h1, 'credentials')), [], 'no temporary file left');
  // (the third rename fails: the first two are placed, the rest's temporary files removed -- the key, the commit point,
  // never placed)
  const h2 = tmp('ch-cred-winbatch-');
  const realRename = fs.renameSync;
  let n = 0;
  fs.renameSync = (a, b) => { if (++n === 3) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } return realRename(a, b); };
  try {
    assert.throws(() => store.bind(h2, ACCESS, VAR, entry(), {held, platform: 'win32', acl: {...base, createPrivates: (list) => { for (const {file, data} of list) fs.writeFileSync(file, data, {flag: 'wx', mode: 0o600}); }}}),
      (e) => e.code === 'CREDENTIALS_WRITE' && /endpoints\.json could not be written \(EBUSY\)/.test(e.message));
  } finally { fs.renameSync = realRename; }
  assert.deepStrictEqual(fs.readdirSync(path.join(h2, 'credentials')).sort(), ['endpoints.key', 'endpoints.seen']);
});

// (the medium on the batch) a plain key added again over a secret gone or unusable, with another key's record still
// there, puts the store right: the secret is made afresh. Only a home with no record file at all keeps no secret
test('a plain key added again replaces an unusable secret while records remain; a home with no record makes none', () => {
  const held = require('./store-helpers').FIXTURE_HELD;
  const OTHER = '@countinghouse/ch-access-other';
  const h = tmp('ch-cred-plainfix-');
  store.bind(h, OTHER, VAR, {origin: ORIGIN, source: 'stored', value: made(), endpoint: {url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']}}, {held});
  store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held});
  const keyFile = path.join(h, 'credentials', 'endpoints.key');
  for (const spoil of [() => fs.writeFileSync(keyFile, 'not hex\n', {mode: 0o600}), () => fs.rmSync(keyFile)]) {
    spoil();
    store.bind(h, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held});
    assert.ok(/^[0-9a-f]{64}\n$/.test(fs.readFileSync(keyFile, 'utf8')), 'a usable secret again');
    const got = store.readStore(h);
    const mine = got.modules.get(ACCESS);
    assert.ok(mine != null && mine.get(VAR) != null && mine.get(VAR).endpointBad == null, 'the plain key is usable again');
  }
  const bare = tmp('ch-cred-plainfix-');
  store.bind(bare, ACCESS, VAR, {origin: ORIGIN, source: 'stored', value: made()}, {held});
  assert.deepStrictEqual(fs.readdirSync(path.join(bare, 'credentials')), ['credentials.json']);
});

// (the medium on step 3) a module whose remote names no tools gets no key, and `credentials add` refuses it: nothing
// offers to add one for it -- install's end and `credentials list` say why instead
test('a module whose remote names no tools: install\'s end and list say why, never the add that refuses it', async () => {
  const {askMissing} = require('../lib/credentials-command');
  const noTools = (h) => {
    const r = remote();
    delete r.tools;
    require('./store-helpers').storeModule(h, ACCESS, '1.0.0', {countinghouse: {role: 'part', remotes: [r]}});
  };
  // (not at a terminal: the line says why)
  const h = home();
  noTools(h);
  const f = io(h, {terminal: false});
  await askMissing(f, [ACCESS]);
  assert.match(f.out + f.err, /ch-access-github names no tools on its remote: it is not loaded/);
  assert.doesNotMatch(f.out + f.err, /credentials add/);
  // (at a terminal: no key asked for, and no "until it has one")
  const h2 = home();
  noTools(h2);
  let asked = 0;
  const t = io(h2, {typed: made()});
  t.readHidden = async () => { asked += 1; return made(); };
  await askMissing(t, [ACCESS]);
  assert.strictEqual(asked, 0, 'no key asked for');
  assert.doesNotMatch(t.out + t.err, /until it has one|credentials add/);
  // (list: the reason where the add command was)
  const l = io(h);
  assert.strictEqual(await credentials({action: 'list'}, l), 0);
  assert.match(l.out, /^ch-access-github {2}COUNTINGHOUSE_GITHUB_TOKEN {2}https:\/\/api\.githubcopilot\.com {2}none stored {2}\(names no tools on its remote: it is not loaded\)$/m);
});

// a key stored before the module's remote came to be refused keeps none of it loading (a start refuses the declaration
// before it looks for a key): install's end says so, as it does with no key
test('a module with a key stored whose remote now names no tools, or is refused: install\'s end says it is not loaded', async () => {
  const {askMissing} = require('../lib/credentials-command');
  const {storeModule, FIXTURE_HELD} = require('./store-helpers');
  const OTHER = '@countinghouse/ch-access-other';
  const AT = 'https://other.example.invalid';
  for (const [tools, said] of [[undefined, 'names no tools on its remote: it is not loaded'], [['not a tool name'], 'has a remote declaration this countinghouse refuses: it is not loaded']]) {
    const h = home({extra: {[OTHER]: `${AT}/mcp/`}});
    store.bind(h, OTHER, VAR, {origin: AT, source: 'stored', value: made()}, {held: FIXTURE_HELD});
    // (the same version's remote, now without its tools or with one the runtime refuses)
    const r = {...remote(`${AT}/mcp/`), tools};
    if (tools === undefined) delete r.tools;
    storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [r]}});
    const f = io(h, {terminal: false});
    await askMissing(f, [OTHER]);
    assert.strictEqual((f.out + f.err).split(`ch-access-other ${said}`).length - 1, 1, f.out + f.err);
    assert.doesNotMatch(f.out + f.err, /credentials add|not a tool name/);
    // (list: the reason where "its installed version sends it here" was)
    const l = io(h);
    assert.strictEqual(await credentials({action: 'list'}, l), 0);
    assert.ok(l.out.split('\n').includes(`ch-access-other  ${VAR}  ${AT}  stored  (${said})`), l.out);
  }
});

// the stored credentials unread: no key is asked for, but a part a start refuses whatever the key is still said
test('the stored credentials unread: install\'s end still says a part whose declaration is refused, or cannot be read, is not loaded', POSIX, async () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;   // root reads anything
  const {askMissing} = require('../lib/credentials-command');
  const {storeModule, FIXTURE_HELD} = require('./store-helpers');
  const NO_TOOLS = '@countinghouse/ch-access-other';
  const TWO = '@countinghouse/ch-access-third';
  const h = home({extra: {[NO_TOOLS]: 'https://other.example.invalid/mcp/', [TWO]: 'https://third.example.invalid/mcp/'}});
  const {tools, ...noTools} = remote('https://other.example.invalid/mcp/');
  storeModule(h, NO_TOOLS, '1.0.0', {countinghouse: {role: 'part', remotes: [noTools]}});
  storeModule(h, TWO, '1.0.0', {countinghouse: {role: 'part', remotes: [remote('https://third.example.invalid/a/'), {...remote('https://third.example.invalid/b/'), credential: 'OTHER_TOKEN'}]}});
  store.bind(h, NO_TOOLS, VAR, {origin: 'https://other.example.invalid', source: 'stored', value: made()}, {held: FIXTURE_HELD});
  const file = path.join(h, 'credentials', 'credentials.json');
  fs.chmodSync(file, 0o000);
  try {
    const f = io(h, {terminal: false});
    await askMissing(f, [ACCESS, NO_TOOLS, TWO]);
    const said = f.out + f.err;
    assert.strictEqual(said.split('the stored credentials are not used (').length - 1, 1, said);
    assert.strictEqual(said.split('ch-access-other names no tools on its remote: it is not loaded').length - 1, 1, said);
    assert.strictEqual(said.split('ch-access-third is not loaded: it declares more than one credential').length - 1, 1, said);
    assert.doesNotMatch(said, /credentials add|ch-access-github /);
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

// a part with a key stored whose files aren't in place (its version folder gone, or the marker that says it was
// placed; an own module's copy): list says it is not loaded and how to place it, as install's end does
test('a module with a key stored whose files or copy are missing: list says it is not loaded, and how to place it again', async () => {
  const {FIXTURE_HELD} = require('./store-helpers');
  const {markerFile, versionDir} = require('../lib/store-paths');
  const {layout} = require('../lib/home');
  const OTHER = '@countinghouse/ch-access-other';
  const AT = 'https://other.example.invalid';
  for (const spoil of [(w) => fs.rmSync(versionDir(w, OTHER, '1.0.0'), {recursive: true}), (w) => fs.rmSync(markerFile(w, OTHER, '1.0.0'))]) {
    const h = home({extra: {[OTHER]: `${AT}/mcp/`}});
    store.bind(h, OTHER, VAR, {origin: AT, source: 'stored', value: made()}, {held: FIXTURE_HELD});
    spoil(layout({COUNTINGHOUSE_HOME: h}));
    const l = io(h);
    assert.strictEqual(await credentials({action: 'list'}, l), 0);
    const row = l.out.split('\n').filter((x) => x.startsWith('ch-access-other '));
    assert.strictEqual(row.length, 1, l.out);
    assert.match(row[0], new RegExp(`^ch-access-other  ${VAR}  https://other\\.example\\.invalid  stored  \\(not loaded: its files are missing; run \`[^\`]+ install\` again\\)$`), row[0]);
  }
  // an own module whose copy is gone: as install's end says it
  const h = home();
  const where = layout({COUNTINGHOUSE_HOME: h});
  const from = path.join(h, '..', 'my-keyed-src');
  require('../lib/own-record').writeOwnRecord(where, {v: 1, modules: {'my-keyed': {tree: 'a'.repeat(64), version: '1.0.0', friendlyName: 'my-keyed', addedAt: new Date(0).toISOString(), from, calls: []}}});
  store.bind(h, 'my-keyed', 'MY_TOKEN', {origin: AT, source: 'stored', value: made()}, {held: FIXTURE_HELD});
  const l = io(h);
  assert.strictEqual(await credentials({action: 'list'}, l), 0);
  const row = l.out.split('\n').filter((x) => x.startsWith('my-keyed '));
  assert.strictEqual(row.length, 1, l.out);
  assert.match(row[0], /^my-keyed  MY_TOKEN  https:\/\/other\.example\.invalid  stored  \(not loaded: its copy is missing: run `[^`]+ add-module [^`]+` again\)$/, row[0]);
});

// an own module whose copy changed since it was added, with a key stored: list says it is not loaded, in a start's
// words, never that its version sends the key
test('an own module whose copy changed, with a key stored: list says it is not loaded, and to add it again', async () => {
  const {FIXTURE_HELD} = require('./store-helpers');
  const {layout} = require('../lib/home');
  const ownTree = require('../lib/own-tree');
  const AT = 'https://mine.example.invalid';
  const h = home();
  const where = layout({COUNTINGHOUSE_HOME: h});
  const src = fs.realpathSync.native(tmp('ch-cred-src-'));
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({name: 'my-keyed', version: '1.0.0', countinghouse: {role: 'scenario', remotes: [{name: 'mine', url: `${AT}/mcp/`, credential: 'MY_TOKEN', tools: ['run']}]}}));
  fs.writeFileSync(path.join(src, 'api.json'), JSON.stringify({device: {friendlyName: 'my-keyed', serviceList: {}}}));
  const c = ownTree.checkFolder(src, where.home);
  assert.ok(!c.problems, `the source folder is accepted: ${JSON.stringify(c.problems)}`);
  const tree = ownTree.treeHash(c.real, c.entries);
  ownTree.placeCopy(where, 'my-keyed', c.real, c.entries, tree);
  require('../lib/own-record').writeOwnRecord(where, {v: 1, modules: {'my-keyed': {tree, version: '1.0.0', friendlyName: 'my-keyed', addedAt: new Date(0).toISOString(), from: c.real, calls: []}}});
  const listed = async() => {
    const l = io(h);
    assert.strictEqual(await credentials({action: 'list'}, l), 0);
    return l.out;
  };
  // (with no key stored: the add command while the copy is as added)
  assert.match(await listed(), /^my-keyed  MY_TOKEN  https:\/\/mine\.example\.invalid  none stored  \(`[^`]+ credentials add my-keyed`\)$/m);
  store.bind(h, 'my-keyed', 'MY_TOKEN', {origin: AT, source: 'stored', value: made()}, {held: FIXTURE_HELD});
  const rowOf = async() => {
    const l = io(h);
    assert.strictEqual(await credentials({action: 'list'}, l), 0);
    const row = l.out.split('\n').filter((x) => x.startsWith('my-keyed '));
    assert.strictEqual(row.length, 1, l.out);
    return row[0];
  };
  assert.match(await rowOf(), /^my-keyed  MY_TOKEN  https:\/\/mine\.example\.invalid  stored  \(its installed version sends it here\)$/);
  // (read-only as placed: a change takes a chmod first)
  const file = path.join(ownTree.copyDir(where, 'my-keyed', tree), 'api.json');
  fs.chmodSync(file, 0o644);
  fs.appendFileSync(file, ' ');
  const row = await rowOf();
  assert.ok(row.startsWith('my-keyed  MY_TOKEN  https://mine.example.invalid  stored  (not loaded: its files changed since you added it: run `'), row);
  assert.ok(row.endsWith(` add-module ${require('../lib/command-line').folderArg(c.real)}\` again)`), row);
  // with no key stored: not loaded, never the add command
  store.unbind(h, 'my-keyed', {held: FIXTURE_HELD});
  const out = await listed();
  const line = out.split('\n').filter((x) => x.startsWith('my-keyed '));
  assert.strictEqual(line.length, 1, out);
  assert.ok(line[0].startsWith('my-keyed is not loaded: its files changed since you added it: run `') && line[0].endsWith(` add-module ${require('../lib/command-line').folderArg(c.real)}\` again`), line[0]);
});

// a declaration ch-local cannot read: not loaded, said at install's end and by list in ch-local's own words (every
// such problem is one of its own texts), with a key stored or none
test('a module whose declaration cannot be read: install\'s end and list say it is not loaded, and why', async () => {
  const {askMissing} = require('../lib/credentials-command');
  const {storeModule, FIXTURE_HELD} = require('./store-helpers');
  const OTHER = '@countinghouse/ch-access-other';
  const AT = 'https://other.example.invalid';
  const spoil = {
    'it declares more than one credential': (h) => storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [remote(`${AT}/a/`), {...remote(`${AT}/b/`), credential: 'OTHER_TOKEN'}]}}),
    'its remote declaration cannot be read': (h) => storeModule(h, OTHER, '1.0.0', {countinghouse: {role: 'part', remotes: [{...remote(`${AT}/mcp/`), credential: 'not a variable'}]}}),
    'its files are missing; run `': (h) => fs.rmSync(path.join(h, 'module-store', '@countinghouse', 'ch-access-other', '1.0.0'), {recursive: true}),
  };
  for (const [why, make] of Object.entries(spoil)) {
    for (const keyed of [false, true]) {
      const h = home({extra: {[OTHER]: `${AT}/mcp/`}});
      if (keyed) store.bind(h, OTHER, VAR, {origin: AT, source: 'stored', value: made()}, {held: FIXTURE_HELD});
      make(h);
      const f = io(h, {terminal: false});
      await askMissing(f, [OTHER]);
      const lines = (f.out + f.err).split('\n').filter((x) => x.startsWith('ch-access-other '));
      assert.strictEqual(lines.length, 1, f.out + f.err);
      assert.ok(lines[0].startsWith(`ch-access-other is not loaded: ${why}`), lines[0]);
      // (list reads only modules whose files are in place: one whose files are missing isn't among them)
      if (why.startsWith('its files are missing')) continue;
      const l = io(h);
      assert.strictEqual(await credentials({action: 'list'}, l), 0);
      const row = l.out.split('\n').filter((x) => x.startsWith('ch-access-other '));
      assert.strictEqual(row.length, 1, l.out);
      assert.ok(keyed ? row[0].startsWith(`ch-access-other  ${VAR}  ${AT}  stored  (not loaded: ${why}`) : row[0].startsWith(`ch-access-other is not loaded: ${why}`), row[0]);
      assert.doesNotMatch(l.out, /undefined/);
    }
  }
});
