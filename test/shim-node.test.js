'use strict';
require('./tmp-dirs');
const {readAs} = require('./win-acl-reader');
// C4, the shim's Node side (countinghouse's shared-runtime design, #236,
// sections 5, 6 and 10): shim.json as install writes it, each client's entry
// naming the native shim with --home (or the per-session mode where there is
// no binary), and `ch-local conditions --for <pid>`, whose one line the shim
// carries as its `client` frame. Against the shim's own vectors
// (shim/tests/vectors/contract-2.json).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {fakeIo} = require('./fake-io');
const shimConfig = require('../lib/shim-config');
const {snippet} = require('../lib/snippets');
const conditions = require('../lib/conditions-command');

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'shim', 'tests', 'vectors', 'contract-2.json'), 'utf8'));
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ch-c4-'));

// Each platform's case runs on every OS: the platform is given, and so are
// its paths (no host temporary directory, whose form is the host's)
test('shim.json: absolute node and chLocal, and only the allowlisted environment, as strings (POSIX)', () => {
  const home = '/home/dev/.countinghouse';
  const env = {PATH: '/usr/bin:/bin', HOME: '/home/dev', LANG: 'en_US.UTF-8', TMPDIR: '/tmp', NODE_OPTIONS: '--require /tmp/x.js',
    COUNTINGHOUSE_GITHUB_TOKEN: 'not-for-the-daemon', SHELL: '/bin/zsh'};
  const body = shimConfig.shimJsonFor({node: '/usr/local/bin/node', home, env, platform: 'linux'});
  assert.deepStrictEqual(body, {node: '/usr/local/bin/node', chLocal: '/home/dev/.countinghouse/bin/ch-local.js',
    env: {PATH: '/usr/bin:/bin', HOME: '/home/dev', LANG: 'en_US.UTF-8', TMPDIR: '/tmp'}});
  assert.strictEqual(shimConfig.shimJsonProblem(body, 'linux'), null);
});

test('shim.json: absolute node and chLocal, and only the allowlisted environment, as strings (Windows)', () => {
  const home = 'C:\\Users\\dev\\.countinghouse';
  const env = {PATH: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\dev', NODE_OPTIONS: '--require C:\\x.js', COUNTINGHOUSE_GITHUB_TOKEN: 'not-for-the-daemon'};
  const body = shimConfig.shimJsonFor({node: 'C:\\Program Files\\nodejs\\node.exe', home, env, platform: 'win32'});
  assert.deepStrictEqual(body, {node: 'C:\\Program Files\\nodejs\\node.exe', chLocal: 'C:\\Users\\dev\\.countinghouse\\bin\\ch-local.js',
    env: {PATH: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\dev'}});
  assert.strictEqual(shimConfig.shimJsonProblem(body, 'win32'), null);
  assert.match(shimConfig.shimJsonProblem(body, 'linux'), /node is not an absolute path/, 'and judged by its own platform\'s rule');
});

test('shim.json on Windows takes USERPROFILE and the Windows variables, never HOME or TMPDIR', () => {
  const env = {Path: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\dev', HOME: 'C:\\x', TMPDIR: 'C:\\t', SystemRoot: 'C:\\Windows',
    TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp', TMP: 'C:\\Users\\dev\\AppData\\Local\\Temp', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local'};
  const body = shimConfig.shimJsonFor({node: 'C:\\node\\node.exe', home: 'C:\\Users\\dev\\.countinghouse', env, platform: 'win32'});
  assert.deepStrictEqual(Object.keys(body.env).sort(), ['APPDATA', 'LOCALAPPDATA', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']);
  assert.strictEqual(body.env.PATH, 'C:\\Windows\\system32', 'Windows\'s Path, whatever its case, as PATH');
});

test('the shim\'s vectors: every accepted form passes, every refused one fails', () => {
  for (const ok of VECTORS.shimJson.acceptedPosix) assert.strictEqual(shimConfig.shimJsonProblem(ok, 'linux'), null, JSON.stringify(ok));
  for (const ok of VECTORS.shimJson.acceptedWindows) assert.strictEqual(shimConfig.shimJsonProblem(ok, 'win32'), null, JSON.stringify(ok));
  for (const bad of VECTORS.shimJson.refused) assert.notStrictEqual(shimConfig.shimJsonProblem(bad.value, 'linux'), null, bad.why);
});

test('shim.json is written 0600, never through a symlink, and rewritten in place', {skip: process.platform === 'win32'}, () => {
  const home = tmpHome();
  try {
    const target = path.join(home, 'elsewhere.json');
    fs.writeFileSync(target, 'theirs');
    fs.symlinkSync(target, path.join(home, 'shim.json'));
    shimConfig.writeShimJson(home, {node: '/usr/local/bin/node', home, env: {PATH: '/usr/bin', HOME: '/home/dev'}, platform: 'linux'});
    const st = fs.lstatSync(path.join(home, 'shim.json'));
    assert.ok(st.isFile() && !st.isSymbolicLink(), 'the link is replaced by a file of ours');
    assert.strictEqual(st.mode & 0o777, 0o600);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'theirs', 'the link\'s target is untouched');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'shim.json'), 'utf8')).node, '/usr/local/bin/node');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('a client\'s entry never names the shim: it runs the home\'s launcher\'s session, which chooses at each start (#120)', () => {
  // (an entry naming <home>/shim/ch-shim broke once install set the shim
  // aside: the reviewer's high on #120, 1; the choice is lib/session.js's)
  const home = '/home/dev/.countinghouse';
  const launcher = `${home}/bin/ch-local.js`;
  const cursor = JSON.parse(snippet('cursor', {node: '/n', launcher, home}).text).mcpServers.countinghouse;
  assert.deepStrictEqual(cursor, {type: 'stdio', command: '/n', args: [launcher, 'session', '--home', home]});
  const vscode = JSON.parse(snippet('vscode', {node: '/n', launcher, home}).text).mcpServers.countinghouse;
  assert.deepStrictEqual(vscode, {type: 'stdio', command: '/n', args: [launcher, 'session', '--home', home]});
  assert.match(snippet('codex', {node: '/n', launcher, home}).text, /command = "\/n"\nargs = \["\/home\/dev\/\.countinghouse\/bin\/ch-local\.js", "session", "--home", "\/home\/dev\/\.countinghouse"\]/);
  assert.match(snippet('claude-code', {node: '/n', launcher, home}).text, /-- \/n \/home\/dev\/\.countinghouse\/bin\/ch-local\.js session --home \/home\/dev\/\.countinghouse\n$/);
  // (a shim passed in changes nothing: the snippet takes none)
  const withShim = JSON.parse(snippet('cursor', {node: '/n', launcher, home, shim: `${home}/shim/ch-shim`}).text).mcpServers.countinghouse;
  assert.deepStrictEqual(withShim, cursor);
});

test('the shim install puts in <home>/shim wins over any other lookup; a link there is not trusted', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const {shimFor} = require('../lib/shim-binary');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-shimfor-'));
  try {
    const elsewhere = () => ({status: 'found', path: '/x/ch-shim'});
    assert.deepStrictEqual(shimFor({home, locate: elsewhere}), {shim: '/x/ch-shim', note: null}, 'no <home>/shim yet: the lookup');
    const bin = path.join(home, 'shim', process.platform === 'win32' ? 'ch-shim.exe' : 'ch-shim');
    fs.mkdirSync(path.dirname(bin), {mode: 0o700});
    fs.writeFileSync(bin, 'binary', {mode: 0o755});
    if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
    assert.deepStrictEqual(shimFor({home, locate: elsewhere}), {shim: bin, note: null}, '<home>/shim/ch-shim first');
    if (process.platform !== 'win32') {
      // each passed over for the lookup, and said
      const passedOver = (why, re) => {
        const r = shimFor({home, locate: elsewhere});
        assert.strictEqual(r.shim, '/x/ch-shim', why);
        assert.match(r.note, re, why);
      };
      fs.chmodSync(bin, 0o644);
      passedOver('a file that is not executable', /installed shim is not used: .*ch-shim: it is not executable by its owner/);
      fs.chmodSync(bin, 0o775);
      passedOver('a file group can write', /ch-shim: it is writable by group or others \(mode 0775\)/);
      fs.chmodSync(bin, 0o757);
      passedOver('a file others can write', /ch-shim: it is writable by group or others \(mode 0757\)/);
      fs.chmodSync(bin, 0o4755);
      passedOver('a setuid file', /ch-shim: it is setuid or setgid \(mode 4755\)/);
      fs.chmodSync(bin, 0o2755);
      passedOver('a setgid file', /ch-shim: it is setuid or setgid \(mode 2755\)/);
      fs.chmodSync(bin, 0o755);
      for (const mode of [0o750, 0o705, 0o770, 0o755, 0o2700, 0o1700, 0o500]) {
        fs.chmodSync(path.dirname(bin), mode);
        const shown = mode.toString(8).padStart(4, '0');
        passedOver(`a directory of mode ${shown}`, new RegExp(`shim: its mode is ${shown}, not 0700`));
      }
      fs.chmodSync(path.dirname(bin), 0o700);
      const other = shimFor({home, locate: elsewhere, geteuid: () => process.geteuid() + 1});
      assert.strictEqual(other.shim, '/x/ch-shim');
      assert.match(other.note, /shim: it is owned by uid \d+, not this user/, 'the directory (then the file) must be this user\'s, by effective uid');
      fs.chmodSync(home, 0o770);
      passedOver('a home its group can write', /: it is group- or world-writable \(mode 0770\)/);
      fs.chmodSync(home, 0o700);
      assert.deepStrictEqual(shimFor({home, locate: elsewhere}), {shim: bin, note: null}, 'back to 700 and 755: used');
      const usedOverMissing = shimFor({home, locate: () => ({status: 'missing', package: 'p'})});
      fs.chmodSync(bin, 0o777);
      const both = shimFor({home, locate: () => ({status: 'missing', package: 'p'})});
      assert.strictEqual(both.shim, null);
      assert.match(both.note, /installed shim is not used: [\s\S]*\(p\) is not installed/, 'the reason, then the fallback\'s line');
      assert.deepStrictEqual(usedOverMissing, {shim: bin, note: null}, 'a sound install is used whatever the lookup says');
      fs.rmSync(bin);
      fs.symlinkSync('/x/ch-shim', bin);
      passedOver('a link in <home>/shim', /ch-shim: it is not a regular file \(or is a link\)/);
      fs.rmSync(bin);
      fs.writeFileSync(bin, 'binary', {mode: 0o755});
      const real = path.join(home, 'shim-real');
      fs.renameSync(path.dirname(bin), real);
      fs.symlinkSync(real, path.join(home, 'shim'));
      passedOver('<home>/shim a link', /shim: it is a symbolic link/);
      fs.rmSync(path.join(home, 'shim'));
      fs.writeFileSync(path.join(home, 'shim'), 'not a directory');
      passedOver('<home>/shim a file (lstat of ch-shim: ENOTDIR), said, not taken for "none there"', /ch-shim could not be read \(ENOTDIR\)/);
    }
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('on Windows the installed shim is used only when its directory and file pass privateProblem (owner and DACL)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const {shimFor} = require('../lib/shim-binary');
  const {privateProblem} = require('../lib/win-acl');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-shimfor-win-'));
  try {
    const bin = path.join(home, 'shim', 'ch-shim.exe');
    fs.mkdirSync(path.dirname(bin), {mode: 0o700});
    fs.writeFileSync(bin, 'binary');
    const me = 'S-1-5-21-1-2-3-1001';
    const mine = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-18', type: 'Allow', rights: 2032127}]};
    const open = {owner: me, user: me, otherAces: false, rules: [{sid: me, type: 'Allow', rights: 2032127}, {sid: 'S-1-5-32-545', type: 'Allow', rights: 1179817}]};
    // the home itself is checked too (lib/home.js homeOwnershipProblem, by
    // its real path): its own ACL, private unless a case says otherwise
    const realHome = fs.realpathSync.native(home);
    const run = (acls) => shimFor({home, platform: 'win32', locate: () => ({status: 'found', path: 'C:\\x\\ch-shim.exe'}), acl: {privateProblem, fileAcl: (p) => {
      const a = p === realHome ? (acls.home !== undefined ? acls.home : mine) : acls[p === bin ? 'file' : 'dir'];
      if (a instanceof Error) throw a;
      return readAs(p, a);
    }}});
    assert.deepStrictEqual(run({dir: mine, file: mine}), {shim: bin, note: null}, 'both private: used');
    let r = run({dir: open, file: mine});
    assert.strictEqual(r.shim, 'C:\\x\\ch-shim.exe');
    assert.match(r.note, /installed shim is not used: [^\n]*[\\/]shim is accessible by S-1-5-32-545/, 'a directory Users can read and execute (Windows refuses any rule beyond HARMLESS, as private-file does)');
    r = run({dir: mine, file: open});
    assert.match(r.note, /ch-shim\.exe is accessible by S-1-5-32-545/, 'a file Users can read and execute');
    r = run({dir: mine, file: Object.assign({}, mine, {owner: 'S-1-5-21-9-9-9-1002'})});
    assert.match(r.note, /ch-shim\.exe is owned by S-1-5-21-9-9-9-1002/, 'a file another user owns');
    r = run({dir: new Error('powershell failed'), file: mine});
    assert.match(r.note, /shim could not be checked \(powershell failed\)/, 'an unreadable DACL fails closed');
    assert.strictEqual(r.shim, 'C:\\x\\ch-shim.exe');
    // the home's own ACL: one that can't be read, or that Users can reach, refuses the install
    r = run({home: new Error('powershell failed'), dir: mine, file: mine});
    assert.match(r.note, /installed shim is not used: .*its access list could not be read \(powershell failed\)/, 'an unreadable home ACL fails closed');
    assert.strictEqual(r.shim, 'C:\\x\\ch-shim.exe');
    r = run({home: open, dir: mine, file: mine});
    assert.match(r.note, /installed shim is not used: .*is accessible by S-1-5-32-545/, 'a home Users can reach');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('the shim\'s binary: found, missing (say reinstall), or unsupported (the per-session mode)', () => {
  const {shimFor} = require('../lib/shim-binary');
  assert.deepStrictEqual(shimFor({locate: () => ({status: 'found', path: '/x/ch-shim'})}), {shim: '/x/ch-shim', note: null});
  const missing = shimFor({locate: () => ({status: 'missing', package: '@countinghouse/ch-shim-linux-x64'})});
  assert.strictEqual(missing.shim, null);
  assert.match(missing.note, /@countinghouse\/ch-shim-linux-x64\) is not installed.*reinstall/s);
  const none = shimFor({locate: () => ({status: 'unsupported'})});
  assert.strictEqual(none.shim, null);
  assert.match(none.note, /runs one runtime per session/);
});

// conditions --for <pid> ---------------------------------------------------

// the release withPacks wrote the home's packs from (their pins'
// credentials), which a conditions run reads through its io
let packsRelease = null;
function conditionsIo({env = {}, cwd, gh = {status: 1, stdout: ''}, ancestry} = {}) {
  const io = fakeIo({env, exec: (cmd) => (cmd === 'gh' ? gh : {status: 0, stdout: ''})});
  if (packsRelease != null) io.release = packsRelease;
  io.cwd = cwd;
  io.clientAncestry = ancestry !== undefined ? ancestry : Promise.resolve({lines: null, policyPresent: false});
  return io;
}
const SECRET = Buffer.alloc(32, 0x5a);
function homeWithSecret() {
  packsRelease = null;
  const home = tmpHome();
  const run = path.join(home, 'run', 'daemon');
  fs.mkdirSync(run, {recursive: true, mode: 0o700});
  fs.chmodSync(path.join(home, 'run'), 0o700);
  fs.writeFileSync(path.join(run, 'secret'), `${SECRET.toString('hex')}\n`, {mode: 0o600});
  return home;
}

test('conditions: one JSON line; no interactive Claude Code session is "no"; the repo from cwd\'s origin', async() => {
  const home = homeWithSecret();
  const repo = tmpHome();
  try {
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n');
    const io = conditionsIo({env: {}, cwd: repo});
    assert.strictEqual(await conditions.conditions({pid: 4242, home}, io), 0);
    const lines = io.out.split('\n').filter((l) => l !== '');
    assert.strictEqual(lines.length, 1, io.out);
    assert.deepStrictEqual(JSON.parse(lines[0]), {status: 'ok', conditions: 'no', repo: 'acme/widgets', token: null, why: {reason: 'not an interactive session'}});
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
    fs.rmSync(repo, {recursive: true, force: true});
  }
});

// the scan's why, for the runtime's latch: a closed reason, and where it was
// seen under the home ("~/..."), never a path outside it
test('conditions: a "no" carries its why: the reason, and where under the home it was seen', async() => {
  const home = homeWithSecret();
  const user = tmpHome();
  try {
    fs.mkdirSync(path.join(user, '.claude'));
    fs.writeFileSync(path.join(user, '.claude', 'settings.json'), JSON.stringify({hooks: {Elicitation: [{hooks: [{type: 'command', command: 'true'}]}]}}));
    const project = path.join(user, 'project');
    fs.mkdirSync(project);
    const io = conditionsIo({env: {CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDECODE: '1', CLAUDE_PROJECT_DIR: project}, cwd: project});
    io.homedir = () => user;
    io.conditionsStopAt = user;
    assert.strictEqual(await conditions.conditions({pid: 1, home}, io), 0, io.err);
    const line = JSON.parse(io.out);
    assert.strictEqual(line.conditions, 'no');
    assert.deepStrictEqual(line.why, {reason: 'client hook present', at: '~/.claude/settings.json'});
    assert.ok(!io.out.includes(user), 'the home\'s own path is never sent');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
    fs.rmSync(user, {recursive: true, force: true});
  }
});

test('conditions: whyOf: a reason outside the closed set is none; a path outside the home is never sent; a path is cut and cleaned', () => {
  const u = path.join(path.sep, 'home', 'someone');
  assert.strictEqual(conditions.whyOf({mayElicit: false, why: 'made-up reason', at: path.join(u, 'x')}, u), null);
  assert.deepStrictEqual(conditions.whyOf({mayElicit: false, why: 'plugin hook present', at: path.join(path.sep, 'opt', 'other-user', 'plugins', 'p')}, u), {reason: 'plugin hook present'});
  assert.deepStrictEqual(conditions.whyOf({mayElicit: false, why: 'plugin hook present', at: path.join(u, '..', 'other', 'p')}, u), {reason: 'plugin hook present'});
  assert.deepStrictEqual(conditions.whyOf({mayElicit: false, why: 'client hook present', at: u}, u), {reason: 'client hook present'}, 'the home itself names nothing');
  const odd = conditions.whyOf({mayElicit: false, why: 'client hook present', at: path.join(u, `pl\u202eugin\u{e0041}${'x'.repeat(300)}`)}, u);
  assert.ok(/^~\/pl ugin /.test(odd.at), odd.at);
  assert.strictEqual(Array.from(odd.at).length, 200);
  assert.deepStrictEqual(conditions.whyOf({mayElicit: false, why: 'client settings unreadable', at: null}, u), {reason: 'client settings unreadable'});
});

// the shared rule for the why (countinghouse's conditionsWhy vectors, copied)
const WHY_V = require('./vectors/conditions-why.json').conditionsWhy;
const whyOk = (w) => {
  const hidden = new RegExp(`[${WHY_V.hiddenClass}]`, 'u');
  return w != null && typeof w === 'object' && !Array.isArray(w) && WHY_V.reasons.includes(w.reason) && Object.keys(w).every((k) => k === 'reason' || k === 'at')
    // its segments split on "/": none empty, none "..", and no backslash
    // anywhere (a separator on Windows, where the runtime reads this)
    && (w.at === undefined || (typeof w.at === 'string' && w.at.startsWith('~/') && Array.from(w.at).length <= 200 && !hidden.test(w.at) &&
      !w.at.includes('\\') && w.at.slice(2).split('/').every((seg) => seg !== '' && seg !== '..')));
};

test('conditions: the why holds to the shared vectors: the vectors\' own cases, the closed reasons, and every why whyOf makes', () => {
  for (const {why, value} of WHY_V.accepted) assert.strictEqual(whyOk(value), true, why);
  for (const {why, value} of WHY_V.refused) assert.strictEqual(whyOk(value), false, why);
  assert.deepStrictEqual([...require('../lib/client-conditions').REASONS].sort(), [...WHY_V.reasons].sort());
  assert.strictEqual(require('../lib/clean-text').HIDDEN_CLASS, WHY_V.hiddenClass, 'one definition of a hidden character');
  const u = path.join(path.sep, 'home', 'someone');
  for (const at of [path.join(u, '.claude', 'settings.json'), path.join(u, `x\u202e${'y'.repeat(400)}`), path.join(path.sep, 'opt', 'x'), null]) {
    for (const why of WHY_V.reasons) {
      const w = conditions.whyOf({mayElicit: false, why, at}, u);
      assert.ok(whyOk(w), JSON.stringify(w));
    }
  }
});

// on every OS, Windows included: a place several levels under the home is
// sent with "/" between its segments, never the platform's separator, and
// with no empty segment (countinghouse's tightened conditionsWhy rule)
test('conditions: whyOf sends a nested place as ~/a/b/c on every OS: "/" between segments, no backslash, no empty segment', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-why-nest-')));
  try {
    const deep = path.join(home, '.claude', 'plugins', 'cache', 'm', 'settings.json');
    fs.mkdirSync(path.dirname(deep), {recursive: true});
    fs.writeFileSync(deep, '{}');
    const hook = 'client hook present';
    const w = conditions.whyOf({why: hook, at: deep}, home);
    assert.deepStrictEqual(w, {reason: hook, at: '~/.claude/plugins/cache/m/settings.json'});
    assert.ok(whyOk(w));
    // the home itself is no place under it
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: home}, home), {reason: hook});
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('conditions: whyOf sends no place whose name holds a backslash (a separator on Windows)', {skip: process.platform === 'win32'}, () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-why-bs-')));
  try {
    const odd = path.join(home, '..\\..\\Users\\example', 'settings.json');
    fs.mkdirSync(path.dirname(odd), {recursive: true});
    fs.writeFileSync(odd, '{}');
    const hook = 'client hook present';
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: odd}, home), {reason: hook});
    // and an ordinary place under the same home still has its at
    const plain = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(plain), {recursive: true});
    fs.writeFileSync(plain, '{}');
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: plain}, home), {reason: hook, at: '~/.claude/settings.json'});
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('conditions: whyOf by real path: a home through a link keeps its places; a shallow home is no boundary; ..dotfiles is under the home', () => {
  const root = tmpHome();
  try {
    const realHome = path.join(root, 'var', 'home', 'u');
    fs.mkdirSync(path.join(realHome, 'proj', '.claude'), {recursive: true});
    // the scan reports only what it found: the file is there
    fs.writeFileSync(path.join(realHome, 'proj', '.claude', 'settings.json'), '{}');
    fs.mkdirSync(path.join(realHome, '..dotfiles', '.claude'), {recursive: true});
    fs.mkdirSync(path.join(root, 'home'));
    fs.symlinkSync(realHome, path.join(root, 'home', 'u'), process.platform === 'win32' ? 'junction' : 'dir');
    const hook = 'client hook present';
    // HOME through the link, the hit by its real path (as cwd gives it)
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: path.join(realHome, 'proj', '.claude', 'settings.json')}, path.join(root, 'home', 'u')), {reason: hook, at: '~/proj/.claude/settings.json'});
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: path.join(realHome, '..dotfiles', '.claude')}, realHome), {reason: hook, at: '~/..dotfiles/.claude'});
    // a place not (or no longer) there still resolves by its deepest part that is
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: path.join(root, 'home', 'u', 'gone', 'settings.json')}, realHome), {reason: hook, at: '~/gone/settings.json'});
    // HOME=/ or one level down: nothing under it is sent
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: path.join(realHome, 'proj')}, path.parse(root).root), {reason: hook});
    assert.deepStrictEqual(conditions.whyOf({why: hook, at: path.join(path.parse(root).root, 'home', 'alice', '.claude')}, path.join(path.parse(root).root, 'home')), {reason: hook});
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

// #413 section 6.9 (L5a): a credential is a module's own, in the store; a
// client's environment never gives one, so the line chooses none
test('conditions: token is null and no credentials, whatever the environment holds; gh is never asked; no value is printed', async() => {
  const home = tmpHome();
  try {
    require('./store-helpers').writeHome(home, {other: {'@countinghouse/ch-pack-other': '1.0.0'}}, {runtime: {countinghouse: '8.0.0'}});
    const env = {COUNTINGHOUSE_GITHUB_TOKEN: 'example-narrow-token', GITHUB_TOKEN: 'example-shell-token', OTHER_TOKEN: 'example-other'};
    const io = conditionsIo({env, gh: {status: 0, stdout: 'example-gh-login-value\n'}});
    // (no runtime secret in this home: nothing is hashed, so none is read)
    assert.strictEqual(await conditions.conditions({pid: 1, home}, io), 0, io.err);
    const line = JSON.parse(io.out);
    assert.strictEqual(line.token, null);
    assert.ok(!('credentials' in line));
    assert.deepStrictEqual(io.execs.filter((e) => e.cmd === 'gh'), []);
    for (const v of Object.values(env)) assert.ok(!io.out.includes(v) && !io.err.includes(v), 'no value is printed');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('conditions: a bad --for is a failure: no line, a non-zero exit', async() => {
  const home = tmpHome();
  try {
    const bad = conditionsIo({});
    assert.notStrictEqual(await conditions.conditions({pid: 'x', home}, bad), 0);
    assert.strictEqual(bad.out, '');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('the CLI: ch-local conditions --for <pid> --home <abs>, both required', async() => {
  const {main} = require('../bin/ch-local');
  const home = homeWithSecret();
  try {
    const io = conditionsIo({env: {}});
    assert.strictEqual(await main(['conditions', '--for', '77', '--home', home], io), 0, io.err);
    assert.strictEqual(JSON.parse(io.out).status, 'ok');
    const relative = conditionsIo({env: {}});
    assert.strictEqual(await main(['conditions', '--for', '77', '--home', 'relative/home'], relative), 2);
    const missing = conditionsIo({env: {}});
    assert.strictEqual(await main(['conditions', '--for', '77'], missing), 2, '--home is required');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// ch-local #31's review -------------------------------------------------------

test('shim.json is checked per platform, and a .cmd or .bat node is refused', () => {
  const posix = {node: '/usr/bin/node', chLocal: '/h/bin/ch-local.js', env: {PATH: '/usr/bin', HOME: '/home/u'}};
  assert.strictEqual(shimConfig.shimJsonProblem(posix, 'linux'), null);
  assert.match(String(shimConfig.shimJsonProblem({...posix, env: {APPDATA: 'x'}}, 'linux')), /APPDATA/);
  assert.match(String(shimConfig.shimJsonProblem({...posix, node: 'C:\\node\\node.exe'}, 'linux')), /node is not an absolute/);
  const win = {node: 'C:\\node\\node.exe', chLocal: 'C:\\h\\bin\\ch-local.js', env: {PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u'}};
  assert.strictEqual(shimConfig.shimJsonProblem(win, 'win32'), null);
  assert.match(String(shimConfig.shimJsonProblem({...win, env: {HOME: 'C:\\x'}}, 'win32')), /HOME/);
  assert.match(String(shimConfig.shimJsonProblem({...win, node: '/usr/bin/node'}, 'win32')), /node is not an absolute/);
  for (const node of ['C:\\node\\node.CMD', 'C:\\node\\node.bat']) assert.match(String(shimConfig.shimJsonProblem({...win, node}, 'win32')), /\.cmd or \.bat/);
  assert.match(String(shimConfig.shimJsonProblem({...posix, node: '/opt/node.bat'}, 'linux')), /\.cmd or \.bat/);
});

test('shim.json is 0600 whatever the umask', {skip: process.platform === 'win32'}, () => {
  const home = tmpHome();
  const old = process.umask(0o277);
  try {
    shimConfig.writeShimJson(home, {node: '/usr/local/bin/node', env: {PATH: '/usr/bin', HOME: '/home/dev'}, platform: 'linux'});
    assert.strictEqual(fs.statSync(path.join(home, 'shim.json')).mode & 0o777, 0o600);
  } finally {
    process.umask(old);
    fs.rmSync(home, {recursive: true, force: true});
  }
});

// the Reviewer's high review of L5a, 1, and the Fable pass, F1: a runtime of
// its own starts from an allowlist, compared case-insensitively on Windows,
// so neither a mixed-case token name nor a planted lower-case slot name
// passes
test('runtimeEnv: the allowlist only; on win32 by case-insensitive name, never a mixed-case token or a planted slot', () => {
  const env = {Path: 'C:\\bin', USERPROFILE: 'C:\\Users\\dev', SystemRoot: 'C:\\Windows', LC_ALL: 'C', TZ: 'UTC', NODE_EXTRA_CA_CERTS: 'C:\\ca.pem',
    Github_Token: 'client-1', countinghouse_credential_1: 'planted', OPENAI_API_KEY: 'client-2', NODE_OPTIONS: '--require x'};
  const out = shimConfig.runtimeEnv(env, 'win32');
  // (moved on purpose, 1.1: NODE_EXTRA_CA_CERTS is no longer carried -- start adds the setting
  // extraCaCerts's file itself, never a client's; test/extra-ca.test.js)
  assert.deepStrictEqual(Object.keys(out).sort(), ['LC_ALL', 'PATH', 'SystemRoot', 'TZ', 'USERPROFILE']);
  assert.ok(!Object.values(out).some((v) => v === 'client-1' || v === 'client-2' || v === 'planted'));
  // no test switch: a client never turns on the runtime's test-only delays
  const posix = shimConfig.runtimeEnv({PATH: '/bin', HOME: '/h', github_token: 'x', COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '1', COUNTINGHOUSE_TEST_RESTART_HOLD_MS: '9', CH_TEST_LATE_LOADS: '1', AWS_SECRET_ACCESS_KEY: 'y', HTTPS_PROXY: 'http://proxy.example:3128'}, 'linux');
  assert.deepStrictEqual(Object.keys(posix).sort(), ['HOME', 'PATH']);
  // a Windows runtime can run a .cmd: PATHEXT and ComSpec by any case
  const win = shimConfig.runtimeEnv({Path: 'C:\\bin', pathext: '.COM;.EXE;.CMD', COMSPEC: 'C:\\Windows\\cmd.exe'}, 'win32');
  assert.deepStrictEqual(Object.keys(win).sort(), ['ComSpec', 'PATH', 'PATHEXT']);
});

// the Reviewer's round 3, 8: on win32 the whole allowlist by any case; and
// no proxy variable, by any case (countinghouse makes no call through a
// proxy, so one would only be readable by a module that declares it)
test('runtimeEnv: the locale and extras by any case on win32; never a proxy variable, by any case, on either platform', () => {
  const win = shimConfig.runtimeEnv({Path: 'C:\\bin', lc_all: 'C', node_extra_ca_certs: 'C:\\ca.pem', https_proxy: 'http://proxy.example:3128', No_Proxy: 'localhost', HTTP_PROXY: 'x'}, 'win32');
  // (no node_extra_ca_certs, by any case: moved on purpose, as above)
  assert.deepStrictEqual(Object.keys(win).sort(), ['PATH', 'lc_all']);
  const posix = shimConfig.runtimeEnv({PATH: '/bin', HTTPS_PROXY: 'http://proxy.example:3128', no_proxy: 'localhost', ALL_PROXY: 'x', NODE_USE_ENV_PROXY: '1'}, 'linux');
  assert.deepStrictEqual(Object.keys(posix), ['PATH']);
});

// The PATH ch-local gives the shared runtime (shim.json's, the daemon's and
// every runtime's environment) leaves out what a project or another user
// could put a `gh` in: node_modules/.bin, node-gyp-bin, relative and empty
// entries, any folder others can write in, sticky or not, and a folder not
// there yet under one
test('the runtime\'s PATH leaves out a project\'s tools, relative and empty entries, and folders others can write in or could make', {skip: process.platform === 'win32' && 'POSIX modes'}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-path-')));
  const project = path.join(root, 'project', 'node_modules', '.bin');
  fs.mkdirSync(project, {recursive: true});
  const gyp = path.join(root, 'npm', 'node-gyp-bin');
  fs.mkdirSync(gyp, {recursive: true});
  const open = path.join(root, 'open');
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  const sticky = path.join(root, 'sticky');
  fs.mkdirSync(sticky);
  fs.chmodSync(sticky, 0o1777);
  const good = path.join(root, 'bin');
  fs.mkdirSync(good, {mode: 0o755});
  fs.chmodSync(good, 0o755);
  try {
    // (a folder not there yet: judged by the nearest one above it that is --
    // under a folder others can write in, sticky or not, it is left out,
    // since another user could make it; under any other, kept)
    const later = (d) => path.join(d, 'later', 'bin');
    const PATH = [project, gyp, 'relative/bin', '', open, later(open), sticky, later(sticky), good, later(good), '/usr/bin'].join(':');
    const env = shimConfig.allowedEnv({PATH, HOME: '/home/dev'}, process.platform);
    assert.strictEqual(env.PATH, [good, later(good), '/usr/bin'].join(':'));
    const body = shimConfig.shimJsonFor({node: process.execPath, home: '/home/dev/.countinghouse', env: {PATH}, platform: process.platform});
    assert.strictEqual(body.env.PATH, env.PATH, 'shim.json the same');
    assert.strictEqual(shimConfig.runtimeEnv({PATH}, process.platform).PATH, env.PATH, 'a per-session runtime the same');
  } finally {
    fs.chmodSync(open, 0o700);
    fs.rmSync(root, {recursive: true, force: true});
  }
});

// Group write is others' write unless the folder's group is this user's own
// private group: named as the user, with no members, and no other user's
// primary group; group data that can't be read leaves the folder out
test('the runtime\'s PATH keeps a folder only this user\'s private group can write in, and leaves out one a shared group can', {skip: process.platform === 'win32' && 'POSIX modes'}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-path-group-')));
  const dir = path.join(root, 'bin');
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o775);
  const uid = process.getuid();
  const gid = process.getgid();
  const later = path.join(dir, 'later', 'bin');
  const me = `dev:x:${uid}:${gid}:dev:/home/dev:/bin/sh`;
  const io = (passwd, group) => ({uid, gid, readPasswd: () => passwd.join('\n') + '\n', readGroup: () => group.join('\n') + '\n'});
  const keeps = (i) => shimConfig.safePath([dir, later, '/usr/bin'].join(':'), process.platform, i);
  try {
    assert.strictEqual(keeps(io([me], [`dev:x:${gid}:`])), [dir, later, '/usr/bin'].join(':'), 'a private group: kept, and a folder not there under it');
    assert.strictEqual(keeps(io([me], [`dev:x:${gid}:other`])), '/usr/bin', 'a group with a listed member: left out');
    assert.strictEqual(keeps(io([me, `other:x:${uid + 1}:${gid}:other:/home/other:/bin/sh`], [`dev:x:${gid}:`])), '/usr/bin', 'another user\'s primary group too: left out');
    assert.strictEqual(keeps(io([me], [`staff:x:${gid}:`])), '/usr/bin', 'a group not named as the user: left out');
    assert.strictEqual(keeps({uid, gid, readPasswd: () => me + '\n', readGroup: () => { throw Object.assign(new Error('denied'), {code: 'EACCES'}); }}), '/usr/bin', 'group data that can\'t be read: left out');
    assert.strictEqual(keeps(io([me], [])), '/usr/bin', 'a group not in the file (NSS or LDAP only): left out');
    assert.strictEqual(keeps(io(['+::::::'], [`dev:x:${gid}:`])), '/usr/bin', 'a passwd that doesn\'t parse: left out');
    fs.chmodSync(dir, 0o777);
    assert.strictEqual(keeps(io([me], [`dev:x:${gid}:`])), '/usr/bin', 'others\' write: left out, whatever the group');
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(root, {recursive: true, force: true});
  }
});

// Every folder above an entry, to /: one others can write in without the
// sticky bit lets them rename the entry away and put their own in its place;
// a sticky one keeps it
test('the runtime\'s PATH leaves out a folder under one others can rename it out of, and keeps one under a sticky folder', {skip: process.platform === 'win32' && 'POSIX modes'}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-path-above-')));
  const open = path.join(root, 'open');
  const sticky = path.join(root, 'sticky');
  for (const d of [open, sticky]) fs.mkdirSync(path.join(d, 'me', 'bin'), {recursive: true});
  fs.chmodSync(open, 0o777);
  fs.chmodSync(sticky, 0o1777);
  for (const d of [open, sticky]) { fs.chmodSync(path.join(d, 'me'), 0o755); fs.chmodSync(path.join(d, 'me', 'bin'), 0o755); }
  const under = (d) => path.join(d, 'me', 'bin');
  const later = (d) => path.join(d, 'me', 'later', 'bin');
  try {
    assert.strictEqual(shimConfig.safePath([under(open), later(open), under(sticky), later(sticky), '/usr/bin'].join(':'), process.platform),
      [under(sticky), later(sticky), '/usr/bin'].join(':'));
  } finally {
    fs.chmodSync(open, 0o700);
    fs.rmSync(root, {recursive: true, force: true});
  }
});

// Windows names are of any case: a project's tools by any case are left out
test('the runtime\'s PATH on Windows leaves out a project\'s tools whatever their case', () => {
  assert.strictEqual(shimConfig.safePath('C:\\proj\\Node_Modules\\.BIN;C:\\npm\\NODE-GYP-BIN;C:\\tools\\bin', 'win32'), 'C:\\tools\\bin');
});

// (a rooted path with no drive, or a drive with no root, is relative on
// Windows: to the drive, or that drive's folder, the runtime runs in)
test('the runtime\'s PATH on Windows leaves out an entry without both a drive and a root, and keeps a full or network path', () => {
  for (const entry of ['/x', '\\x', 'C:x', 'x\\y', '.']) {
    assert.strictEqual(shimConfig.safePath(`${entry};C:\\tools\\bin`, 'win32'), 'C:\\tools\\bin', entry);
  }
  for (const entry of ['C:\\x', 'c:/x', '\\\\srv\\share\\bin']) {
    assert.strictEqual(shimConfig.safePath(`${entry};C:\\tools\\bin`, 'win32'), `${entry};C:\\tools\\bin`, entry);
  }
});

// On macOS a folder admin (gid 80) can write in is kept: its members can
// already act as root, and Homebrew's folders are theirs
test('the runtime\'s PATH on macOS keeps a folder only admin can write in, as Homebrew makes it', {skip: process.platform !== 'darwin' ? 'macOS only' : (!process.getgroups().includes(80) && 'this user is not in admin')}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-path-admin-')));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.chownSync(bin, process.getuid(), 80);
  fs.chmodSync(bin, 0o775);
  try {
    assert.strictEqual(fs.statSync(bin).gid, 80, 'the folder is admin\'s');
    assert.strictEqual(shimConfig.safePath([bin, path.join(bin, 'later'), '/usr/bin'].join(':'), 'darwin'), [bin, path.join(bin, 'later'), '/usr/bin'].join(':'));
    fs.chmodSync(bin, 0o777);
    assert.strictEqual(shimConfig.safePath([bin, '/usr/bin'].join(':'), 'darwin'), '/usr/bin', 'others\' write: left out');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
