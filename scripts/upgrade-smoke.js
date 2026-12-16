'use strict';
// upgrade-smoke.js --home <home> --to <x.y.z> [--repo <owner/name> --run <id>] [--answer given|terminal] [--tree <ch-local checkout>]
// A home that npm's own older ch-local made, upgraded by that release's own `ch-local upgrade` to what npm's `latest` names,
// with a client open on it: what upgrade says before it asks, what the open client is told, the commands it is given run as
// they are printed, and a client started after. Then the way back: the new release's own `rollback`, a client on the older
// release, and `upgrade` once more. With --repo and --run the clients before and after the upgrade also make one
// ci_failure_triage call each, with the credential the home holds.
// --answer given: a question is answered inside the command's own process, the same on every system; terminal: typed at a
// pseudo-terminal (Linux, macOS). The home stays at --to; what was started here is stopped, after a signal too.
// What an open client is told when the shim changes is known here for an older release with shim 1.0.0 only.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const lines = (s) => String(s).split(/\r?\n/).filter((l) => l.trim() !== '');
// `restart`, typed right after the upgrade as a user types it, in every case at once. For a few seconds the shared runtime
// may just be handing over by itself, and a 1.0.x's `restart` then answers with one of two sentences and exit 1 (1.1.0's
// waits for it). Those two, whole and alone, and only from a 1.0.x, are typed again, for 60 s in all at most; each time is
// said. Any other answer is the answer, as is each of them from 1.1.0 on. -> the last answer {status, stdout, stderr}
const HANDING_OVER = [/^ch-local restart: whether the shared runtime runs can't be told \(.+ can't be read\); nothing changed$/,
  /^no shared runtime runs here: restart your client, whose own runtime takes the change at its start$/];
const HANDOVER_MS = 60000;
async function typedRestart({to, run, log, now = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms))}) {
  const since = now();
  const took = () => `${((now() - since) / 1000).toFixed(1)} s`;
  for (let tries = 1; ; tries++) {
    const r = run();
    const said = lines(`${r.stdout}\n${r.stderr}`);
    if (!(/^1\.0\.\d+$/.test(to) && r.status === 1 && said.length === 1 && HANDING_OVER.some((x) => x.test(said[0])))) {
      if (tries > 1 && r.status === 0) log(`   ${to}'s restart worked after ${took()}, at try ${tries}`);
      return r;
    }
    const again = now() - since + 3000 < HANDOVER_MS;
    log(`   ${to}'s restart, while the shared runtime hands over by itself, answered after ${took()}: "${said[0]}"${again ? '; typed again' : ': too long'}`);
    if (!again) return r;
    await pause(2000);
  }
}

// smoke(opt) -> the names of the checks that failed. opt: the flags above without their dashes, and what a run against a
// registry of its own gives in place of npm's (the release's last steps can't be seen on npm before the release):
// env; latest(), what the older release is told is the newest; change(command, question) -> {status, stdout, stderr};
// tool, a tool its packs list; npmMs; limitMs; see(what, value), through which every text a check judges passes
async function smoke(opt) {
  const ROOT = opt.tree || path.resolve(__dirname, '..');
  const c = require(path.join(ROOT, 'test', 'upgrade-chain-helpers.js'));
  const home = opt.home;
  const SELF = path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local');
  const DAEMON = path.join(home, 'run', 'daemon');
  const launcher = fs.realpathSync.native(path.join(home, 'bin', 'ch-local.js'));
  const env = {...(opt.env || process.env), COUNTINGHOUSE_HOME: home};
  const see = opt.see || ((what, value) => value);
  const TOOL = opt.tool || 'ci_failure_triage';
  const OLD_CLIENT = /^a client session started before the last upgrade is still trying to connect \(last at [^)]+\): restart that client, or reconnect its countinghouse server/;
  // (less than the 15 minutes the workflow's step has, so that a run that hangs still says where, and stops what it started)
  const LIMIT_MS = opt.limitMs || 12 * 60 * 1000;
  const NPM_MS = opt.npmMs || 2 * 60 * 1000; // how long npm may go on naming the version before --to

  const t0 = Date.now();
  const failed = [];
  const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(7), ...a);
  const text = (file, max) => { try { return fs.readFileSync(file, 'utf8').slice(-max); } catch (e) { return `(not read: ${e.code})`; } };
  // (the home is gone with a runner: what its shared runtime recorded is printed at the first failure, and at the end)
  const evidence = () => { for (const [f, n] of [['protocol-refusals.json', 4096], ['daemon.json', 4096], ['runtime.log', 4000]]) console.log(`---- ${f}\n${text(path.join(DAEMON, f), n)}`); console.log('----'); };
  let over = false; // the time is up, or a signal came: whatever still runs of the checks ends at its next step
  const still = () => { if (over) throw new Error('ended before its last check'); };
  const check = (what, ok, seen = '') => {
    still();
    log(ok ? 'OK  ' : 'FAIL', what, ok ? '' : `| ${String(typeof seen === 'string' ? seen : JSON.stringify(seen)).slice(0, 3000)}`);
    if (!ok && failed.push(what) === 1) evidence();
    return ok;
  };
  const json = (...p) => { try { return JSON.parse(fs.readFileSync(path.join(...p), 'utf8')); } catch (e) { return null; } };
  const version = (name) => (json(home, 'app', 'node_modules', name, 'package.json') || {}).version;
  const release = () => json(SELF, 'lib', 'release-pins.json');
  const shimBytes = () => fs.readFileSync(path.join(home, 'shim', process.platform === 'win32' ? 'ch-shim.exe' : 'ch-shim'));
  // (the version of this system's shim that a release pins)
  const shimVersion = (r) => (r.pins[r.shim.packages[`${process.platform}-${process.arch}`]] || {}).version;
  const show = (r) => { for (const l of lines(`${r.stdout}\n${r.stderr}`)) log('    |', l.slice(0, 600)); return r; };
  const until = async (f, ms, every = 500) => { for (const end = Date.now() + ms; Date.now() < end;) { still(); const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, every)); } return null; };
  // a script run by the home's own ch-local as it is now, `b` being its bin -> what it printed as JSON
  function homeSays(script) {
    const r = spawnSync(process.execPath, ['-e', `const b = require(${JSON.stringify(path.join(SELF, 'bin', 'ch-local.js'))}); const io = b.realIo(); const lib = (n) => require(${JSON.stringify(path.join(SELF, 'lib'))} + '/' + n);
      (async () => { ${script} })().then((v) => console.log(JSON.stringify(v)), (e) => { console.error(e.message); process.exitCode = 1; });`], {env, encoding: 'utf8', timeout: 120000});
    try { return JSON.parse(r.stdout); } catch (e) { return {problem: `${r.stdout}${r.stderr}`.slice(0, 500)}; }
  }

  const sessions = [];
  // (a client that has ended answers nothing: said at once)
  const ask = async (s, method, params, ms = 120000) => s.ended || Promise.race([s.mcp.request(method, params, ms).catch((e) => ({none: e.message})), s.gone]);
  // what a call gives the client: the runtime version that answered, or the words it got
  async function overview(s, ms = 60000) {
    const got = await ask(s, 'tools/call', {name: 'countinghouse_overview', arguments: {}}, ms);
    let by = null;
    try { by = JSON.parse(got.result.content[0].text).version; } catch (e) { by = null; }
    return by != null ? {by} : {said: String((got.error || {}).message || got.none || JSON.stringify(got.result)).slice(0, 900)};
  }
  async function triage(s, who) {
    const once = async () => {
      const r = (await ask(s, 'tools/call', {name: 'ci_failure_triage', arguments: {repo: opt.repo, run_id: opt.run, window: 100}}, 300000)).result || {};
      const receipt = (r._meta || {})['countinghouse/receipt'] || {};
      return {r, ok: r.isError !== true && typeof (r.structuredContent || {}).summary === 'string' && r.structuredContent.summary !== '' &&
        receipt.calls > 0 && JSON.stringify(receipt.servers) === '["github"]' && !((receipt.standIn || []).length > 0)};
    };
    let got = await once();
    if (!got.ok) { // (GitHub's server may fail once: asked again, and said)
      log(`   ${who}: the triage call is made again; the first gave`, JSON.stringify(got.r).slice(0, 600));
      await new Promise((r) => setTimeout(r, 20000));
      got = await once();
    }
    if (check(`${who}: a triage call answers, with calls to GitHub's server`, got.ok, JSON.stringify(got.r).slice(0, 2000))) log('   its summary:', got.r.structuredContent.summary.slice(0, 300));
  }
  async function open(who, runtime, {calls = true} = {}) {
    still();
    const s = await c.sharedSession(home, env);
    sessions.push(s);
    s.client.stdin.on('error', () => {}); // (a write after its end: `gone` says it)
    s.gone = new Promise((r) => { const end = (how) => r(s.ended = {none: `the client has ended (${how})`}); s.client.once('exit', (code, signal) => end(code != null ? `exit ${code}` : signal)); s.client.once('error', (e) => end(e.message)); });
    const init = await ask(s, 'initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'claude-code', version: '2.1.323'}});
    check(`${who}: initialize`, init.result != null, JSON.stringify(init) + s.stderr());
    s.mcp.notify('notifications/initialized', {});
    const listed = await until(async () => { if (s.ended) return s.ended; const l = await ask(s, 'tools/list', {}); return ((l.result || {}).tools || []).some((t) => t.name === TOOL); }, 180000);
    check(`${who}: ${TOOL} is listed`, listed === true, s.stderr());
    const seen = await overview(s);
    check(`${who}: answered by countinghouse ${runtime}`, seen.by === runtime, JSON.stringify(seen) + s.stderr());
    const own = await s.notShared();
    check(`${who}: on the shared runtime`, own == null, `${own}\n${s.stderr()}`);
    if (calls && opt.repo != null) await triage(s, who);
    return s;
  }
  // a command as it was printed, through the system's own shell (cmd.exe on Windows, sh elsewhere) -> its lines. Without
  // COUNTINGHOUSE_HOME, as in a person's new terminal: the launcher knows its home. Kept where this user has a home in the
  // default place: a launcher that got it wrong would act on that one
  const bare = {...env};
  delete bare.COUNTINGHOUSE_HOME;
  const usual = require(path.join(ROOT, 'lib', 'home.js')).layout(bare, require('node:os').homedir).home;
  const asTyped = fs.existsSync(usual) ? env : bare;
  const type = (line) => { still(); return show(spawnSync(line, {shell: true, env: asTyped, encoding: 'utf8', timeout: 300000})); };
  function typed(line) {
    const b = Date.now();
    const r = type(line);
    check(`\`${line}\` ends with exit 0 (${((Date.now() - b) / 1000).toFixed(1)} s)`, r.status === 0, `exit ${r.status} ${r.error || ''}`);
    return lines(r.stdout);
  }
  // the command names this home's own launcher, whatever way its path is written
  const ours = (line, command) => { const m = new RegExp(`^node "([^"]+)" ${command}$`).exec(line || ''); try { return m != null && fs.realpathSync.native(m[1]) === launcher; } catch (e) { return false; } };
  // upgrade or rollback, by the code the home has now, its one question answered yes
  async function change(command, question) {
    still();
    if (opt.change != null) return show(await opt.change(command, question));
    if (opt.answer === 'terminal') {
      return show(spawnSync('python3', ['-I', path.join(ROOT, 'test', 'pty-answer.py'), 'yes', question, process.execPath, launcher, command], {env, encoding: 'utf8', timeout: 300000}));
    }
    const given = `const b = require(${JSON.stringify(path.join(SELF, 'bin', 'ch-local.js'))}); const io = b.realIo();
      Object.defineProperty(io, 'interactive', {get: () => true});
      io.ask = async (q) => { console.log('ASKED: ' + q); return q.includes(${JSON.stringify(question)}) ? 'yes' : ''; };
      b.main([${JSON.stringify(command)}], io).then((k) => { process.exitCode = k; }, (e) => { console.error(e); process.exitCode = 1; });`;
    return show(spawnSync(process.execPath, ['-e', given], {env, encoding: 'utf8', timeout: 300000}));
  }
  // every module, the runtime and the shim are the release's own
  function at(v, r) {
    if (!check(`the home is at ${v}`, version('@countinghouse/ch-local') === v, String(version('@countinghouse/ch-local')))) return false;
    const modules = (json(home, 'modules.json') || {}).modules || {};
    const off = Object.entries(modules).filter(([n, m]) => r.pins[n] != null && m.version !== r.pins[n].version).map(([n, m]) => `${n} ${m.version}`);
    return check(`every module, and the runtime, is at ${v}'s pin`, Object.keys(modules).length > 0 && off.length === 0 && version('countinghouse') === r.pins.countinghouse.version, [off, version('countinghouse')]);
  }
  // the shared runtime that runs is the home's release, by its own record
  async function taken(v, r) {
    const now = () => json(DAEMON, 'daemon.json') || {};
    const b = Date.now();
    const ok = await until(() => now().daemonVersion === v && now().runtimeVersion === r.pins.countinghouse.version, 180000);
    return check(`the shared runtime goes to ${v} by itself (${((Date.now() - b) / 1000).toFixed(1)} s)`, ok === true, now());
  }
  // a try of the open client refused after now is waited for, then the command is run and must name that client. Twice at
  // most: on Windows the command's read of the refusals can run past its time, and then says nothing of them
  let restartLine = null;
  // a command's output must hold `words`; run once more without them, for the same reason, when it ended with exit 0 (run:
  // its lines, or null)
  async function says(run, what, words) {
    let said = [];
    for (let i = 0; i < 2 && said != null && !said.some((l) => l.includes(words)); i++) said = see(`${what}-words`, await run());
    if (said == null) return;
    check(`${what} says "${words}"`, said.some((l) => l.includes(words)), said);
  }
  async function namesOldClient(line, what, find) {
    let said = [];
    for (let i = 0; i < 2; i++) {
      const asked = Date.now();
      if (!check('the open client is seen trying again', await until(() => Date.parse((json(DAEMON, 'protocol-refusals.json') || {}).last) > asked, 180000) === true)) return;
      said = see(line === restartLine ? 'restart' : 'status', typed(line));
      if (OLD_CLIENT.test(find(said) || '')) { check(what, true); return; }
      if (i === 0) log(`   not named by \`${line}\`: once more, after its next try`);
    }
    check(what, false, said);
  }

  const from = version('@countinghouse/ch-local');
  const oldRelease = release();
  const oldRuntime = version('countinghouse');
  log(`the home: ch-local ${from}, countinghouse ${oldRuntime}; to ${opt.to}`);
  if (from === opt.to) throw new Error(`the home is at ${opt.to} already`);
  const shimBefore = shimBytes();
  const untrap = require(path.join(ROOT, 'scripts', 'acceptance.js')).trapSignals(async () => { over = true; log('ended by a signal'); evidence(); await c.stopSessions(home, sessions); });
  const checks = async () => {
    // (the older release asks npm itself: what it would be told, by its own code)
    let latest = null;
    const shown = await until(async () => { latest = see('latest', opt.latest != null ? await opt.latest() : homeSays('return (await lib(\'npm-fetch\').packument(\'@countinghouse/ch-local\', io))[\'dist-tags\'].latest;')); return latest === opt.to; }, NPM_MS, opt.latest != null ? 500 : 5000);
    if (!check(`npm shows ${opt.to} as latest to ${from}`, shown === true, `npm doesn't show it yet, so nothing was upgraded: ${JSON.stringify(latest)}`)) return;
    // the command the older release gives an open client when the home has changed, in its own words
    const notice = see('notice', homeSays(`return lib('packs').staleLine(${JSON.stringify(opt.to)}, 'upgraded', lib('home').layout(io.env, io.homedir), true);`));
    const restart = (/`([^`]+)`/.exec(typeof notice === 'string' ? notice : '') || [])[1];
    if (!check(`the notice in ${from}'s code gives this home's \`restart\``, ours(restart, 'restart'), notice)) return;

    restartLine = restart;
    const old = await open(`the ${from} client`, oldRuntime);
    const question = `Upgrade to ${opt.to}?`;
    const up = await change('upgrade', question);
    up.stdout = see('upgrade', up.stdout);
    check(`\`ch-local upgrade\`, by ${from}'s own code`, up.status === 0 && up.stdout.includes(`upgraded ch-local ${from} -> ${opt.to}`), `exit ${up.status} ${up.error || ''}`);
    const next = release();
    if (!at(opt.to, next)) return;
    // (the older release prints a note's first 200 characters)
    const note = Array.from((next.release.notes || [])[0] || '').slice(0, 200).join('');
    const seenAt = up.stdout.indexOf(`  - ${note}`);
    check('the release\'s first note is shown before the question', note !== '' && seenAt >= 0 && seenAt < up.stdout.indexOf(question), note);
    const newShim = shimVersion(next) !== shimVersion(oldRelease);
    check(`the shim ${newShim ? `goes from ${shimVersion(oldRelease)} to ${shimVersion(next)}` : `stays ${shimVersion(next)}`}`, shimVersion(next) != null && !shimBytes().equals(shimBefore) === newShim);

    const got = await overview(old);
    log('the open client, right after the upgrade:', got.by != null ? `answered by countinghouse ${got.by}` : got.said);
    await says(async () => {
      const r = await typedRestart({to: opt.to, run: () => type(restart), log});
      return check(`\`${restart}\` ends with exit 0`, r.status === 0, `exit ${r.status} ${r.error || ''}`) ? lines(r.stdout) : null;
    }, 'restart', 'the shared runtime restarted');
    if (newShim) {
      if (!check('the older shim is 1.0.0, whose words to an open client are known here', shimVersion(oldRelease) === '1.0.0', String(shimVersion(oldRelease)))) return;
      // (the open client's older shim is refused until that client restarts: it is told how to see why, and both
      // commands say so once it has been seen refused)
      await namesOldClient(restart, 'restart\'s last line names the old client', (said) => said[said.length - 1]);
      const told = see('told', await overview(old));
      const status = (/run `([^`]+)` in your own terminal to see why/.exec(told.said || '') || [])[1];
      if (check('the open client is told that it couldn\'t reach the shared runtime, with this home\'s `status`', /could not reach its shared runtime/.test(told.said || '') && ours(status, 'status'), told)) {
        await namesOldClient(status, 'that `status` names the old client', (said) => said.find((l) => OLD_CLIENT.test(l)));
      }
    } else {
      const now = await until(async () => { const v = await overview(old); return v.by === next.pins.countinghouse.version ? v : null; }, 120000);
      check('the open client goes on, on the new runtime', now != null, JSON.stringify(await overview(old)) + old.stderr());
    }
    const newer = await open('a client started after the upgrade', next.pins.countinghouse.version);
    await says(() => {
      const st = show(spawnSync(process.execPath, [launcher, 'status'], {env, encoding: 'utf8', timeout: 120000}));
      check('status ends with exit 0', st.status === 0, `exit ${st.status}`);
      return lines(st.stdout);
    }, 'status', 'the shared runtime: serving');

    // (the client opened after the upgrade is closed first, as a person is told to: a session runs the shim it started with
    // until it restarts. The older client stays open throughout)
    await newer.end();
    // (and not ended again at the end, minutes later, when its pid may be another's)
    sessions.splice(sessions.indexOf(newer), 1);
    newer.remove();
    log('the way back');
    const back = await change('rollback', `Roll back to ${from} anyway?`);
    check(`\`ch-local rollback\`, by ${opt.to}'s own code`, back.status === 0 && back.stdout.includes(`rolled back from ch-local ${opt.to} to ${from}`), `exit ${back.status} ${back.error || ''}`);
    if (!at(from, oldRelease)) return;
    check(`the shim is ${from}'s again, byte for byte`, shimBytes().equals(shimBefore));
    await taken(from, oldRelease);
    const resumed = await until(async () => { const v = see('resumed', await overview(old)); return v.by === oldRuntime ? v : null; }, 180000);
    check(`the open client works again, on countinghouse ${oldRuntime}`, resumed != null, old.stderr());
    await open('a client started after the rollback', oldRuntime, {calls: false});
    const again = await change('upgrade', question);
    check(`\`ch-local upgrade\` once more, by ${from}'s own code`, again.status === 0 && again.stdout.includes(`upgraded ch-local ${from} -> ${opt.to}`), `exit ${again.status} ${again.error || ''}`);
    if (!at(opt.to, next)) return;
    await taken(opt.to, next);
    await open('a client started after the second upgrade', next.pins.countinghouse.version, {calls: false});
  };
  let timer = null;
  try {
    const late = await Promise.race([checks().then(() => false), new Promise((r) => { timer = setTimeout(() => r(true), LIMIT_MS); })]);
    if (late) { check(`all of it within ${LIMIT_MS / 60000} minutes`, false, 'the last line above is where it was'); over = true; }
  } finally {
    over = true;
    clearTimeout(timer);
    if (failed.length > 0) evidence();
    await c.stopSessions(home, sessions);
    untrap();
  }
  return failed;
}

module.exports = {smoke, typedRestart};
if (require.main === module) {
  const opt = {};
  for (let i = 2; i < process.argv.length; i += 2) opt[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  smoke(opt).catch((e) => { console.log('FAIL', e.stack || e); return ['an error']; }).then((failed) => {
    console.log(failed.length === 0 ? 'RESULT: all checks passed' : `RESULT: ${failed.length} FAILED`);
    process.exit(failed.length === 0 ? 0 : 1);
  });
}
