#!/usr/bin/env node
'use strict';
// The pinned set's acceptance (docs/development/acceptance.md, "The pinned
// set"): both packs installed in one home, each module at the release's pin,
// and each pack's scenario answering through the runtime, by hand before a
// release. It runs in two ways:
//
// - The script check: every package built from its main, as
//   scripts/dogfood.js builds pack 1, pack 2's repositories added; installed
//   under CH_LOCAL_DEV=1 with --unreleased-pins. It proves this script, not a
//   release: with development pins only the pack named takes them, and a
//   module two packs record at different versions is active at the highest
//   (lib/install-plan.js), so what it checks is not what a released home
//   does. Its output and report say so on every line that could be read as a
//   result.
//
// In one fresh home:
//   1. installs pack 1, then adds pack 2 (add-pack);
//   2. stores a generated token for each server (GitHub, Sentry, Linear),
//      piped on standard input, and sets pack 2's two settings at a
//      pseudo-terminal, answered y (test/pty-answer.py);
//   3. checks the home's record (modules.json): each module of both packs
//      active at its pin, each pack recording it at its pin, and a module both
//      packs hold (the shared steps) at one version;
//   4. starts the server as a client does, its servers' origins sent to
//      local stand-ins (CH_LOCAL_REMOTE_MAP, COUNTINGHOUSE_ACCEPTANCE=1), on
//      Linux under strace;
//   5. calls ci_failure_triage (pack 1, against its recorded GitHub answers)
//      and sentry_to_linear (pack 2: one issue created, the other's comment
//      held by the new store's first day), and the usage report;
//   6. after the server exits: no connection left the machine, each token is
//      in no file but the credential store, the usage records are mapped;
//      uninstall is refused through a pipe and leaves nothing at a terminal.
//
//   node scripts/acceptance-pinned.js --src <dir of clones> [--clone <repo>=<path>]...
//                                     [--ref <repo>=<ref>]... [--report <file>]
//
// The tokens go only to the stand-ins, which refuse any other value. The only
// network calls are the npm registry's (the runtime's dependencies) and, for
// repositories without a clone, git clone from GitHub.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const dogfood = require('./dogfood');
const acc = require('./acceptance');
const {pack2World, ORG} = require('./acceptance-pack2');

const PACK1 = 'ci-failure-triage';
const PACK2 = 'sentry-to-linear';
const SOURCES = [...dogfood.SOURCES, ...['ch-pack-sentry-to-linear', 'ch-access-sentry', 'ch-access-linear', 'ch-step-issue-report'].map((r) => [r, 'origin/main'])];
const SERVERS = {
  github: {origin: 'https://api.githubcopilot.com', module: 'ch-access-github'},
  sentry: {origin: 'https://mcp.sentry.dev', module: 'ch-access-sentry'},
  linear: {origin: 'https://mcp.linear.app', module: 'ch-access-linear'}
};
const RECORDED_REPO = 'mchen6/countinghouse';
const SCRIPT_CHECK = 'script check, not the gate: development pins, under which only the pack named takes them and a module two packs record at different versions is active at the highest; a released home installs exactly its pins';

// The home's record against the pins: each module of each pack (packs:
// {pack: [module]}) active at its pin and recorded at it by that pack, no
// module a pack's list does not hold, and each module two packs hold at one
// version. -> {problems: [text], shared: {module: version}}
function pinnedSet({record, pins, packs}) {
  const problems = [];
  const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const holders = new Map();
  for (const [pack, list] of Object.entries(packs)) {
    const rp = has(record.packs, pack) ? record.packs[pack] : null;
    if (rp == null) { problems.push(`${pack} is not in the home's record`); continue; }
    for (const m of list) {
      if (!has(pins, m)) { problems.push(`${m} has no pin`); continue; }
      const want = pins[m].version;
      if (!has(rp.modules, m)) { problems.push(`${pack} records no ${m}`); continue; }
      if (!holders.has(m)) holders.set(m, []);
      holders.get(m).push([pack, rp.modules[m]]);
      if (rp.modules[m] !== want) problems.push(`${pack} records ${m} at ${rp.modules[m]}, pinned at ${want}`);
    }
    for (const m of Object.keys(rp.modules || {})) if (!list.includes(m)) problems.push(`${pack} records ${m}, which its list does not hold`);
  }
  const active = new Set();
  for (const list of Object.values(packs)) for (const m of list) active.add(m);
  for (const m of active) {
    if (!has(pins, m) || !holders.has(m)) continue;
    const at = has(record.modules, m) ? record.modules[m].version : null;
    if (at !== pins[m].version) problems.push(`${m} is active at ${at}, pinned at ${pins[m].version}`);
  }
  const shared = {};
  for (const [m, by] of holders) {
    if (by.length < 2) continue;
    const versions = [...new Set(by.map(([, v]) => v))];
    if (versions.length === 1) shared[m] = versions[0];
    else problems.push(`${m} is shared at more than one version: ${by.map(([p, v]) => `${v} (${p})`).join(', ')}`);
  }
  return {problems: [...new Set(problems)], shared};
}

// The installed ch-local's own code, from the home: never this checkout's.
const installed = (home, file) => path.join(home, 'app', 'node_modules', '@countinghouse', 'ch-local', file);

async function main(argv, io = {stdout: process.stdout, stderr: process.stderr}) {
  const say = (s) => io.stdout.write(s + '\n');
  const tokens = Object.fromEntries(Object.keys(SERVERS).map((s) => [s, `chacc_${crypto.randomBytes(24).toString('hex')}`]));
  const all = Object.values(tokens);
  const redact = (v) => all.reduce((x, t) => x.split(t).join('[the run\'s token]'), String(v));
  const report = {mode: SCRIPT_CHECK, startedAt: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, node: process.version, sources: [], homes: {}, checks: [], timings: {}, ok: false};
  const check = (name, ok, detail) => {
    report.checks.push({name, ok: ok === true, ...(detail != null ? {detail: redact(detail).slice(0, 2000)} : {})});
    say(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail != null ? `: ${redact(detail).slice(0, 500)}` : ''}`);
    return ok;
  };
  const t0 = Date.now();
  const mark = (name) => { report.timings[name] = Date.now() - t0; };
  let reportFile = path.resolve('acceptance-pinned-report.json');
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--report') { if (argv[i + 1] == null) { io.stderr.write('acceptance-pinned: --report takes a file\n'); return 2; } reportFile = path.resolve(argv[++i]); } else rest.push(argv[i]);
  }
  let args;
  try { args = dogfood.parseArgs(rest, SOURCES); } catch (err) { io.stderr.write(err.message.replace(/scripts\/dogfood\.js/g, 'scripts/acceptance-pinned.js')); return 2; }
  if (args.home != null || args.releaseDir != null) { io.stderr.write('acceptance-pinned: it always uses clean homes of its own; --home and --release-dir are not taken\n'); return 2; }
  const planned = dogfood.planSources(args, SOURCES);
  if (planned.problem != null) { io.stderr.write(`acceptance-pinned: ${planned.problem}\n`); return 1; }
  const refProblem = dogfood.resolveRefs(planned.sources);
  if (refProblem != null) { io.stderr.write(`acceptance-pinned: ${refProblem}\n`); return 1; }
  say(`acceptance-pinned: ${SCRIPT_CHECK}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acc-pinned-'));
  const home = path.join(work, 'home');
  const node = process.execPath;
  const launcher = path.join(home, 'bin', 'ch-local.js');
  const standIns = {};
  let child = null;
  let stderr = '';
  const logs = [];
  report.work = work;
  let finished = null;
  const finish = (interrupted) => finished || (finished = (async () => {
    if (interrupted != null) check('the run was not interrupted', false, interrupted);
    if (child != null) await acc.stopTree(child);
    for (const s of Object.values(standIns)) await s.close();
    report.finishedAt = new Date().toISOString();
    report.ok = report.checks.length > 0 && report.checks.every((c) => c.ok);
    if (!report.ok && stderr !== '') report.runtimeLog = stderr.split('\n').slice(-400).join('\n');
    try {
      fs.writeFileSync(reportFile, acc.reportText(report, all, [stderr, ...logs]));
      say(`report: ${reportFile} (${report.ok ? 'passed' : 'FAILED'}; ${SCRIPT_CHECK})`);
    } finally {
      const left = acc.removeTree(work, home);
      if (left != null) io.stderr.write(`acceptance-pinned: ${left}\n`);
    }
  })());
  const untrap = acc.trapSignals(() => finish('interrupted by a signal'));
  // (launcherEnv leaves out pack 1's variables; pack 2's too: no credential of this shell's reaches a command)
  const env = (extra = {}) => {
    const e = acc.launcherEnv(home, extra);
    for (const name of require('../lib/packs').packVariables(require('../lib/allowlist').ALLOWLIST, PACK2)) if (!(name in extra)) delete e[name];
    return e;
  };
  const launch = (argv2, opts = {}) => {
    const r = spawnSync(node, [launcher, ...argv2], {env: env(), encoding: 'utf8', timeout: 120000, ...opts});
    logs.push(String(r.stdout) + String(r.stderr));
    return r;
  };

  const run = async () => {
    const built = await dogfood.buildRelease(planned.sources, work, say);
    if (built.problem != null) { check('build from tarballs', false, built.problem); return 1; }
    const allow = require('../lib/allowlist').ALLOWLIST;
    const packs = {[PACK1]: allow.packs[PACK1].modules, [PACK2]: allow.packs[PACK2].modules};
    const missing = [...new Set([...packs[PACK1], ...packs[PACK2]])].filter((m) => built.pins[m] == null);
    if (!check('build from tarballs: every module of both packs', missing.length === 0, `the build has no ${missing.join(', ')}`)) return 1;
    report.sources = planned.sources.map((s) => ({repo: s.repo, ref: s.ref, commit: s.commit}));
    report.versions = Object.fromEntries(Object.entries(built.pins).map(([n, p]) => [n, p.version]));
    mark('built');

    // 1. pack 1, then pack 2 added
    const installIo = {env: env(), node, version: process.version, platform: process.platform, homedir: os.homedir,
      alive: require('../lib/run-liveness').processAlive, hostname: os.hostname(),
      stdout: {write: () => {}}, stderr: io.stderr, exec: async (cmd, a, {cwd}) => dogfood.run(cmd, a, {cwd}),
      fetch: async () => { throw new Error('acceptance-pinned: install makes no network call of its own'); }};
    const code = await require('../lib/install').install({pack: PACK1, from: built.release, unreleasedPins: built.pinsFile}, installIo);
    if (!check(`install ${PACK1} into a clean home`, code === 0, `exit ${code}`)) return 1;
    const added = launch(['add-pack', PACK2, '--from', built.release, '--unreleased-pins', built.pinsFile]);
    if (!check(`add-pack ${PACK2}`, added.status === 0, `exit ${added.status}: ${String(added.stdout + added.stderr).slice(-1500)}`)) return 1;
    mark('installed');

    // 2. a token per server, piped; pack 2's settings at a terminal
    for (const [s, {origin, module}] of Object.entries(SERVERS)) {
      const r = launch(['credentials', 'add', module, '--to', origin], {input: `${tokens[s]}\n`, timeout: 30000});
      if (!check(`the run's ${s} token stored for ${module}, piped on standard input`, r.status === 0 && !String(r.stdout + r.stderr).includes(tokens[s]), `exit ${r.status}: ${String(r.stderr).slice(-500)}`)) return 1;
    }
    const LA = require(path.join(work, 'src', 'ch-pack-sentry-to-linear', 'testing', 'linear-answers.js'));
    const team = JSON.parse(LA.getTeamAnswer().content[0].text);
    for (const [name, value] of [['ch-access-sentry.sentryOrg', ORG], ['ch-access-linear.linearTeam', team.key]]) {
      const setting = name.split('.')[1];
      const r = spawnSync('python3', [path.join(__dirname, '..', 'test', 'pty-answer.py'), 'y', `Change ${setting} for`, node, launcher, 'settings', 'set', name, value],
        {env: env(), encoding: 'utf8', timeout: 120000});
      logs.push(String(r.stdout) + String(r.stderr));
      if (!check(`${name} set at a terminal, its question answered y`, r.status === 0, `exit ${r.status}: ${String(r.stdout + r.stderr).slice(-800)}`)) return 1;
    }

    // 3. the record against the pins
    const record = JSON.parse(fs.readFileSync(path.join(home, 'modules.json'), 'utf8'));
    const set = pinnedSet({record, pins: built.pins, packs});
    report.homes.fresh = {shared: set.shared};
    check('every module of both packs is active at its pin, and each pack records it there', set.problems.length === 0, set.problems.join('; '));
    check('the modules both packs hold are at one version', Object.keys(set.shared).length > 0 && set.problems.every((p) => !/shared at more than one/.test(p)), JSON.stringify(set.shared));

    // 4. the server, as a client starts it, every server's origin sent to its stand-in
    const fixtures = path.join(work, 'src', 'ch-pack-ci-failure-triage', 'test', 'fixtures', 'mcp-results');
    const world = pack2World(LA);
    // (each server's tools and credential scheme as its module declares them)
    const remoteOf = (m) => JSON.parse(fs.readFileSync(path.join(work, 'src', m, 'package.json'), 'utf8')).countinghouse.remotes[0];
    const toolsOf = (m) => remoteOf(m).tools.map((name) => ({name, inputSchema: {type: 'object'}}));
    const schemeOf = (m) => remoteOf(m).credential.scheme;
    standIns.github = await acc.startStandIn({fixtures, tokens: {pack: tokens.github}});
    standIns.sentry = await acc.startStandIn({tokens: {pack: tokens.sentry}, tools: toolsOf('ch-access-sentry'), answer: world.sentry.answer, scheme: schemeOf('ch-access-sentry')});
    standIns.linear = await acc.startStandIn({tokens: {pack: tokens.linear}, tools: toolsOf('ch-access-linear'), answer: world.linear.answer, scheme: schemeOf('ch-access-linear')});
    const map = Object.entries(SERVERS).map(([s, {origin}]) => `${origin}=http://127.0.0.1:${standIns[s].port}`).join(',');
    const repo = path.join(work, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), {recursive: true});
    fs.writeFileSync(path.join(repo, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${RECORDED_REPO}.git\n`);
    const traceFile = path.join(work, 'connects.trace');
    const traced = acc.traceCommand({platform: process.platform, node, args: [launcher, 'start', '--stdio'], file: traceFile, env: process.env, has: () => acc.canTrace(node)});
    if (traced.problem != null) { check('on Linux the server runs under strace', false, traced.problem); return 1; }
    if (traced.traced) check('on Linux the server runs under strace', true);
    if (traced.waived === true) { report.skipped = [...(report.skipped || []), acc.TRACE_SKIPPED]; say(`SKIP ${acc.TRACE_SKIPPED}`); }
    child = spawn(traced.command, traced.args, {cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      env: env({CH_LOCAL_REMOTE_MAP: map, COUNTINGHOUSE_ACCEPTANCE: '1'})});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.on('exit', (c) => resolve(c)));
    const mcp = acc.session(child);
    const init = await mcp.request('initialize', {protocolVersion: '2026-07-28', capabilities: {}, clientInfo: {name: 'ch-local-acceptance-pinned', version: '1'}});
    if (!check('the server answers initialize', init.result != null, stderr.slice(-2000))) return 1;
    mcp.notify('notifications/initialized', {});
    check('the sandbox is enforced', await acc.waitForText(() => stderr, /module sandbox: mode enforce/, 10000), stderr.slice(-1000));
    for (const {origin} of Object.values(SERVERS)) {
      const re = new RegExp(`remote origin mapped: ${origin.replace(/[.]/g, '\\.')} -> http://127\\.0\\.0\\.1:\\d+ \\(acceptance only\\)`);
      check(`${origin} goes to its stand-in, logged as acceptance only`, await acc.waitForText(() => stderr, re, 10000), stderr.slice(-1000));
    }
    let tools = [];
    for (const until = Date.now() + 60000; Date.now() < until;) {
      tools = ((await mcp.request('tools/list', {})).result.tools || []).map((x) => x.name).sort();
      if (tools.includes('ci_failure_triage') && tools.includes('sentry_to_linear')) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    mark('listed');
    check('tools/list holds both packs\' tools', tools.includes('ci_failure_triage') && tools.includes('sentry_to_linear'), JSON.stringify(tools));

    // 5. each pack's scenario
    const receiptOf = (called) => (called.result != null && called.result._meta != null ? called.result._meta['countinghouse/receipt'] : null);
    const triage = await mcp.request('tools/call', {name: 'ci_failure_triage', arguments: {repo: RECORDED_REPO}});
    mark('pack1');
    const tr = triage.result || {};
    check('ci_failure_triage answers with summary and coverage', tr.isError !== true && tr.structuredContent != null && typeof tr.structuredContent.summary === 'string' && tr.structuredContent.coverage != null,
      `${JSON.stringify(triage).slice(0, 1200)}\n--- runtime stderr ---\n${stderr.split('\n').filter((l) => /ready|composition|loaded|error|refused/i.test(l)).slice(-25).join('\n')}`);
    check('ci_failure_triage\'s receipt counts its calls to github, marked as the stand-in\'s', acc.standInReceipt(receiptOf(triage)), JSON.stringify(receiptOf(triage)));

    const s2l = await mcp.request('tools/call', {name: 'sentry_to_linear', arguments: {projects: ['acme-api']}});
    mark('pack2');
    const got = s2l.result != null ? s2l.result.structuredContent : null;
    const saves = standIns.linear.state.calls.filter((c) => c === 'save_issue' || c === 'save_comment');
    check('sentry_to_linear creates the new issue, and holds the matched issue\'s comment (the store\'s first day)',
      s2l.result != null && s2l.result.isError !== true && got != null &&
      JSON.stringify((got.written || []).map((w) => [w.shortId, w.kind])) === '[["ACME-API-1","create"]]' &&
      JSON.stringify((got.failed || []).map((f) => [f.shortId, f.kind, f.cap])) === '[["ACME-API-2","comment","storeYoung"]]' &&
      JSON.stringify(saves) === '["save_issue"]' && world.linear.issues.length === 2 && world.linear.comments.length === 0,
      `${JSON.stringify(s2l).slice(0, 1500)}\n--- linear calls --- ${JSON.stringify(standIns.linear.state.calls)}\n--- runtime stderr ---\n${stderr.split('\n').filter((l) => /error|refused|composition/i.test(l)).slice(-25).join('\n')}`);
    const r2 = receiptOf(s2l);
    check('sentry_to_linear\'s receipt counts its calls to sentry and linear, marked as the stand-ins\'',
      // (the receipt names the servers in the order they were first called)
      r2 != null && r2.calls > 0 && Array.isArray(r2.servers) && JSON.stringify([...r2.servers].sort()) === '["linear","sentry"]' &&
      Array.isArray(r2.standIn) && JSON.stringify([...r2.standIn].sort()) === '["linear","sentry"]', JSON.stringify(r2));
    check('every stand-in saw only its own token, and answered every call',
      Object.values(standIns).every((s) => s.state.refused === 0 && s.state.unexpected.length === 0),
      JSON.stringify(Object.fromEntries(Object.entries(standIns).map(([k, s]) => [k, {refused: s.state.refused, unexpected: s.state.unexpected}]))));

    const usage = await mcp.request('tools/call', {name: 'countinghouse_usage_report', arguments: {}});
    const u = usage.result && usage.result.structuredContent ? usage.result.structuredContent : null;
    check('the usage report counts every server call as the stand-ins\', and none as a real one',
      u != null && u.totals.serverCalls === 0 && u.standIn != null && JSON.stringify(Object.keys(u.standIn.servers).sort()) === '["github","linear","sentry"]' &&
      u.standIn.serverCalls === receiptOf(triage).calls + r2.calls, JSON.stringify(u != null ? {totals: u.totals, standIn: u.standIn} : usage).slice(0, 1500));

    // 6. after the server
    child.stdin.end();
    const code2 = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 30000))]);
    check('the server exits when the client closes stdin', code2 !== 'timeout', String(code2));
    if (traced.traced && code2 === 'timeout') check('no connection of the server left the machine (strace, every process)', false, 'the server did not exit, so its trace is not whole');
    else if (traced.traced) {
      const seen = acc.outboundOf(fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '');
      check('the trace saw the server reach every stand-in', Object.values(standIns).every((s) => seen.loopback.some((a) => a.endsWith(`:${s.port}`))), `${seen.loopback.length} loopback connections`);
      check('no connection of the server left the machine (strace, every process)', seen.away.length === 0, seen.away.join(', '));
    }
    for (const [s, t] of Object.entries(tokens)) {
      const leaks = acc.filesContaining(home, t);
      check(`the ${s} token is in no file under the home but the credential store`, leaks.length === 1 && leaks[0] === path.join('credentials', 'credentials.json'), leaks.join(', '));
    }
    const usageDir = path.join(home, 'store', 'usage');
    const usageFiles = fs.existsSync(usageDir) ? fs.readdirSync(usageDir, {recursive: true}).filter((f) => String(f).endsWith('.jsonl')) : [];
    const records = usageFiles.flatMap((f) => fs.readFileSync(path.join(usageDir, String(f)), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const serverRecords = records.filter((r) => r.server != null && r.bytesIn !== undefined);
    check('every server-call usage record is marked mapped, for all three servers',
      serverRecords.length > 0 && serverRecords.every((r) => r.mapped === true) && JSON.stringify([...new Set(serverRecords.map((r) => r.server))].sort()) === '["github","linear","sentry"]',
      `${serverRecords.length} records: ${JSON.stringify([...new Set(serverRecords.map((r) => r.server))])}`);

    const piped = launch(['uninstall'], {input: 'yes\n', timeout: 60000});
    check('a piped uninstall is refused, the home kept', piped.status === 2 && /uninstall is confirmed at a terminal/.test(piped.stderr) && fs.existsSync(home), `${piped.status} ${String(piped.stderr).slice(-500)}`);
    const atTerminal = `const b = require(${JSON.stringify(installed(home, 'bin/ch-local.js'))}); const io = b.realIo();
      Object.defineProperty(io, 'interactive', {get: () => true}); io.ask = async () => 'yes';
      b.main(['uninstall'], io).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 1; });`;
    const un = spawnSync(node, ['-e', atTerminal], {env: env(), encoding: 'utf8', timeout: 60000});
    check('uninstall at a terminal leaves nothing', un.status === 0 && !fs.existsSync(home), `${un.status} ${String(un.stderr).slice(-500)}`);
    return report.checks.every((c) => c.ok) ? 0 : 1;
  };
  let code = 1;
  try {
    code = await run();
  } catch (err) {
    check('the run completed', false, err.stack || err.message);
    code = 1;
  } finally {
    untrap();
    await finish();
  }
  return code === 0 && !report.ok ? 1 : code;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`acceptance-pinned: ${err.message}\n`); process.exitCode = 1; });
}

module.exports = {main, pinnedSet, SOURCES, SERVERS, SCRIPT_CHECK, PACK1, PACK2};
