'use strict';
const {notAllowed, ceilingFor, forbiddenBy, startUnderCeiling} = require('./ceiling');
// Many packs in one home (plan Task 12b; spec §2, "Packs after the first
// release"; reviewer, 2026-11-12):
//   ch-local add-pack <name> --from <dir> [--unreleased-pins <file>]
//   ch-local remove-pack <name>
//   ch-local status
// No client file is touched: a client's entry runs `start`, which loads every
// installed pack.
const fs = require('node:fs');
const path = require('node:path');
const {ALLOWLIST} = require('./allowlist');
const {layout} = require('./home');
const {own} = require('./record');
const {readModulesRecord, writeModulesRecord, livePacks, activeVersions, compareVersions} = require('./module-record');
const {placeModule, wholeAt} = require('./module-store');
const {versionDir} = require('./store-paths');
const {availability, short} = require('./availability');
const {readSettings, valueOf} = require('./settings');
const {outsideEdits} = require('./outside-edits');
const {ghToken} = require('./github-token');
const {withLock} = require('./lock');
const {effectiveAllow, UNRELEASED_LINE} = require('./pins');
const {collectStore, onThisMachine} = require('./gc');
const {loadTarballs, gaveUpWithNothing, clearGaveUp} = require('./install');
const table = require('./pack-table');
const plan = require('./install-plan');
const {installedPacks, nothingToStart, withdrawnNames, withdrawnStatusLine, releaseOf, recordRelease, staleLine, installLine, entryOf} = require('./packs');
const {chLocal, chLocalSelf, homeNote, terminalText, folderArg, hintCommand} = require('./command-line');
const {readOwnRecord} = require('./own-record');
const {copyDir} = require('./own-tree');
const {enforceAvailable} = require('./sandbox-support');

// The home's record (modules.json), or null after printing why it cannot be
// read (an earlier ch-local's packs.json: install migrates it).
function recordOf(where, io) {
  try {
    return {record: readModulesRecord(where)};
  } catch (err) {
    io.stderr.write(`ch-local: ${err.message}\n`);
    return null;
  }
}

// Whether a pack meets section 9.4's table: a live installed pack comes from
// other pins than this one (a development home's from its pins file). In a
// released home of one release the pins decide, and nothing is asked.
function tableApplies(record, allow, eff, pack) {
  return table.fromOtherPins(record, plan.fromRelease(allow, eff), {except: [pack]});
}

// what add-pack's released refusals tell the user to do (where: the home's
// layout, for the command's launcher form: lib/command-line.js)
// (add-pack runs only with --from, so its refusals keep the folder: the
// medium on A11, 1-3; both commands are the CLI's own forms)
// (the newer release installed by THIS ch-local, never the home's older
// launcher; the add-pack after it by the home's, which that install made
// the newer one -- the closing pass, nit)
// (this ch-local's own path names no home, so on Windows the home is said
// after it, as installLine does -- the medium on the closing pass, 1)
// (a released ch-local installs from npm, where install --pack adds a pack: no
// directory to name, lib/pins.js npmOnlyRelease)
const reinstallHint = (record, pack, where, platform = process.platform, npmOnly = false) => npmOnly
  ? `install the newer release with \`${chLocalSelf(where, `install --pack ${Object.keys(record.packs)[0] || pack}`, platform)}\`${homeNote(where, platform)}, then add the pack with \`${chLocal(where, `install --pack ${pack}`, platform)}\``
  : `install the newer release with \`${chLocalSelf(where, `install --pack ${Object.keys(record.packs)[0] || pack} --from <its directory>`, platform)}\`${homeNote(where, platform)}, then add the pack with \`${chLocal(where, `add-pack ${pack} --from <its directory>`, platform)}\``;

// What add-pack refuses whatever the table says: run before any question
// and again under the lock. -> null | ALREADY | the refusal's text.
const ALREADY = Symbol('already installed');
function addRefusal(record, pack, spec, allow, where, platform = process.platform, npmOnly = false) {
  if (record == null && npmOnly) return `nothing is installed yet; run ${hintCommand(where, `install --pack ${pack}`, platform)} first`;
  if (record == null) return `nothing is installed yet; run ${hintCommand(where, `install --pack ${pack} --from <dir>`, platform)} first`;
  if (own(record.packs, pack)) return ALREADY;
  if (!spec.modules.every((name) => allow.pins[name] != null)) return `no release of the pack "${pack}" is pinned in this ch-local yet`;
  // A pack is built against its release's runtime: the pins in use must name the installed one.
  const reinstall = reinstallHint(record, pack, where, platform, npmOnly);
  for (const name of allow.runtime.packages) {
    const installedVersion = record.runtime.versions[name];
    if (allow.pins[name] != null && installedVersion != null && allow.pins[name].version !== installedVersion) {
      return `this release pins ${name} ${allow.pins[name].version}, but the installed runtime is ${installedVersion}; ${reinstall}`;
    }
  }
  for (const name of spec.modules) {
    if (record.runtime.versions[name] != null) return `${name} is part of the runtime, not a pack's; run \`${chLocal(where, 'install')}\` again`;
  }
  return null;
}

// report: {added}, set when the pack was added (the CLI's "next" line)
async function addPack({pack, from, unreleasedPins, report = null}, io, release = ALLOWLIST) {
  const say = (s) => io.stdout.write(s + '\n');
  const fail = (s, code = 1) => { io.stderr.write(`ch-local: ${s}\n`); return code; };
  const spec = own(release.packs, pack) ? release.packs[pack] : null;
  if (spec == null) return fail(`the pack "${pack}" is not in this ch-local release's allowlist; one of: ${Object.keys(release.packs).join(', ')}`, 2);
  // the operator's allowlist of packs (start enforces it as well)
  const unlisted = notAllowed(layout(io.env, io.homedir), pack, io, spec.modules);
  if (unlisted != null) return fail(unlisted, 2);
  // (from npm, install --pack adds a pack: A11)
  if (from == null) {
    const here = layout(io.env, io.homedir);
    return fail(`add-pack adds a pack from tarballs on disk (--from <directory of tarballs>); to add one from npm, run ${hintCommand(here, `install --pack ${pack}`, io.platform)}`, 2);
  }
  const eff = effectiveAllow(release, unreleasedPins, io.env);
  if (eff.problem != null) return fail(eff.problem, 2);
  const allow = eff.allow;
  const where = layout(io.env, io.homedir);
  // Between packs from different pins (#413 section 9.4; L1b-2): the
  // table's questions, every one asked before anything is written and
  // before the lock is taken (no one holds it while someone types); any No
  // ends the operation. The answers are checked again under the lock: a home
  // that changed meanwhile is refused, never taken as answered.
  let asked = null;
  const pre = recordOf(where, io);
  if (pre == null) return 1;
  // what the lock would refuse is refused first: no one answers a question
  // for an add that cannot happen, and no answer is written for it (the
  // high review of #94, 6). Already installed: the lock says so.
  const refusedPre = addRefusal(pre.record, pack, spec, allow, where, io.platform, require('./pins').npmOnlyRelease(allow, eff.unreleased));
  if (refusedPre != null && refusedPre !== ALREADY) return fail(refusedPre);
  // the tarballs read now, each once, are the locked path's too
  let preBytes = {};
  if (refusedPre == null && tableApplies(pre.record, allow, eff, pack)) {
    const before = table.decideBeforeLock(where, pre.record, pack, spec, allow.pins, (names) => loadTarballs(from, names, allow.pins));
    if (before.problems != null) {
      for (const p of before.problems) fail(p);
      return fail('nothing was added');
    }
    preBytes = before.bytes;
    const got = await table.askAll(where, before.decided, pack, io, (s) => fail(s));
    if (got.code != null) return got.code;
    asked = got.signature;
  }
  // (whether the pack was added: one already installed answers 0 too; said
  // to the caller through report, for the CLI's "next" line)
  const done = report != null ? report : {added: false};
  const gaveUp = gaveUpWithNothing(where, io);
  const code = await withLock(where, io, () => addPackLocked({pack, from, spec, eff, allow, where, asked, preBytes, done}, io, {say, fail}));
  if (code === 0) await clearGaveUp(where, io, gaveUp);
  // each of its modules that needs a credential and has none stored (#413
  // section 6.2): after the lock, never holding it while someone types
  if (code === 0) await require('./credentials-command').askMissing(io, spec.modules, {release: allow});
  // then each of their required settings with no value (after the keys)
  if (code === 0) await require('./module-values').askRequired(io, spec.modules);
  return code;
}

// Released, the pins decide (#413 section 9.4): each of the pack's modules
// at this release's pin, placed in the store or, when an installed pack
// records it there already, skipped ("it shares ..."). Between packs from
// different pins, section 9.4's table (lib/pack-table.js), its questions
// answered before the lock.
async function addPackLocked({pack, from, spec, eff, allow, where, asked = null, preBytes = {}, done = null}, io, {say, fail}) {
  const got = recordOf(where, io);
  if (got == null) return 1;
  const {record} = got;
  const npmOnly = require('./pins').npmOnlyRelease(allow, eff.unreleased);
  const refused = addRefusal(record, pack, spec, allow, where, io.platform, npmOnly);
  if (refused === ALREADY) { say(`the pack "${pack}" is already installed`); return 0; }
  if (refused != null) return fail(refused);
  const reinstall = reinstallHint(record, pack, where, io.platform, npmOnly);
  // Between packs from different pins: section 9.4's table, as decided and
  // answered before the lock (a change since is refused). Released, the
  // pins decide: a module a live pack has must be at the pin (a runtime
  // holds one version of a module: countinghouse's PART_VERSION_CONFLICT;
  // a withdrawn pack never loads, so its versions are no conflict: #83's
  // high review, 3).
  let rows = null;
  if (tableApplies(record, allow, eff, pack)) {
    const again = table.recheck(where, record, pack, spec, allow.pins, asked);
    if (again.problem != null) return fail(again.problem);
    rows = again.rows;
  } else {
    const live = activeVersions(livePacks(record.packs, record.withdrawn), []);
    rows = [];
    for (const name of spec.modules) {
      const pinned = allow.pins[name].version;
      const active = own(live, name) ? live[name] : null;
      if (active != null && active !== pinned) return fail(`${name} is installed at ${active}, but this release pins ${pinned} for "${pack}"; ${reinstall}`);
      // (the pack is not installed: the active version is the other packs')
      rows.push({module: name, a: active, p: pinned, case: active == null ? 'new' : 'same', place: active == null, recordAs: pinned, callers: [], question: null, othersAt: active});
    }
  }
  // only what the store lacks at its pin is read
  // a marker that cannot be read fails the add cleanly, never out of the lock
  let toPlace;
  try {
    toPlace = rows.filter((r) => r.place || r.case === 'same').map((r) => r.module).filter((m) => !wholeAt(where, m, allow.pins[m]));
  } catch (err) {
    return fail(`${err.message}; nothing was added`);
  }
  // (a tarball read before the lock is not read or hashed again)
  const loaded = loadTarballs(from, toPlace.filter((m) => preBytes[m] == null), allow.pins);
  if (loaded.problems.length > 0) {
    for (const p of loaded.problems) fail(p);
    return fail('nothing was added');
  }
  const bytes = {...preBytes, ...loaded.bytes};
  // each module as the pins describe it (#413 section 9.3; L5b), before
  // anything is placed
  // (at the version the table records each at: one kept installed at
  // another version is not the pinned bytes, so not compared)
  const recordAs = Object.fromEntries(rows.map((r) => [r.module, r.recordAs]));
  // (calls resolve to what a start would load once the pack is added, by
  // start's own rule: the Reviewer's high review of #98's round 2, 1 and 5)
  const versionOf = (m) => (Object.prototype.hasOwnProperty.call(recordAs, m) ? recordAs[m] : allow.pins[m].version);
  // (its withdrawn list as the write derives it from the release, never
  // the record's present one; development pins as install takes them: the
  // medium on round 2, 2 and 9)
  const added = {...record, unreleased: eff.unreleased === true || (record != null && record.unreleased === true),
    packs: {...((record && record.packs) || {}), [pack]: {modules: Object.fromEntries(spec.modules.map((m) => [m, versionOf(m)]))}}};
  const afterAdd = {...added, withdrawn: require('./module-record').withdrawnOf(added, allow)};
  const afterContext = require('./description-check').activeContext(afterAdd, allow);
  const notDescribed = require('./description-check').descriptionRefusal(where, spec.modules, allow, bytes, versionOf,
    afterContext, {live: new Set(Object.keys(afterContext))});
  if (notDescribed != null) return fail(`${notDescribed}; nothing was added`);
  try {
    const inUse = plan.inUseFor(where, io);
    for (const m of toPlace) placeModule(where, m, bytes[m], allow.pins[m], {inUse});
  } catch (err) {
    return fail(`${err.message}; nothing was added`);
  }
  const modules = Object.fromEntries(rows.map((r) => [r.module, r.recordAs]));
  const shared = table.sharedOf(rows);
  const held = {...(record.held || {})};
  delete held[pack];
  writeModulesRecord(where, {...record, packs: {...record.packs, [pack]: {from: plan.fromRelease(allow, eff), modules}}, held, unreleased: record.unreleased || eff.unreleased},
    {roleOf: plan.roleFor(where), release: allow});
  collectStore(where, {alive: io.alive, hostname: io.hostname});
  if (done != null) done.added = true;
  say(`added the pack "${pack}"${shared.length > 0 ? `; ${table.sharesText(shared)}` : ''}`);
  // what the table changed, and how to go back (section 9.4)
  for (const line of table.changedLines(rows, pack, where)) say(line);
  if (record.unreleased || eff.unreleased) io.stderr.write(`ch-local: ${UNRELEASED_LINE}\n`);
  return 0;
}

async function removePack({pack}, io) {
  const where = layout(io.env, io.homedir);
  return withLock(where, io, () => removePackLocked({pack, where}, io));
}

// The pack leaves the record, and each of its module versions no other pack
// records goes with collection, once no running start uses it and the
// rollback's kept record does not name it (#413 sections 9.5, 9.10).
async function removePackLocked({pack, where}, io) {
  const say = (s) => io.stdout.write(s + '\n');
  const got = recordOf(where, io);
  if (got == null) return 1;
  const {record} = got;
  const release = releaseOf(io);
  if (record != null && !own(record.packs, pack) && own(record.held, pack)) {
    // held after a rollback: nothing of it is in this release's record
    const held = {...record.held};
    delete held[pack];
    writeModulesRecord(where, {...record, held}, {roleOf: plan.roleFor(where), release});
    collectStore(where, {alive: io.alive, hostname: io.hostname});
    say(`removed the held pack "${pack}"; nothing of it was installed under this release`);
    return 0;
  }
  if (record == null || !own(record.packs, pack)) { io.stderr.write(`ch-local: the pack "${pack}" is not installed\n`); return 1; }
  const withdrawn = withdrawnNames(record, [{name: pack}], release).has(pack);
  const others = Object.fromEntries(Object.entries(record.packs).filter(([name]) => name !== pack));
  const stillRecorded = new Set(Object.values(others).flatMap((p) => Object.keys(p.modules)));
  const own_ = Object.entries(record.packs[pack].modules).filter(([m]) => !stillRecorded.has(m));
  // the active versions before and after (rule 2: the highest any pack
  // records), for the way back (section 9.5); a removed module's stored
  // credential, read before the record changes
  const before = activeVersions(livePacks(record.packs, record.withdrawn), []);
  const after = activeVersions(livePacks(others, record.withdrawn), []);
  let storedFor = new Set();
  try {
    const read = require('./module-credentials').bindings(where, record, {platform: io.platform || process.platform});
    if (read.bindings != null) storedFor = new Set(own_.map(([m]) => m).filter((m) => read.bindings.get(m) != null && read.bindings.get(m).size > 0));
  } catch (err) { /* the store is read again by credentials; nothing said here */ }
  writeModulesRecord(where, {...record, packs: others}, {roleOf: plan.roleFor(where), release});
  // a withdrawn pack leaves the rollback's kept record too, so a rollback
  // never brings back what the user removed (the deep review of #77); that
  // record keeps its own derived fields, less this pack's
  if (withdrawn) {
    try {
      const {readModulesRecord: readKept, writeRecordAsIs, derive} = require('./module-record');
      const kept = readKept({modulesRecord: where.previousModulesRecord});
      if (kept != null && own(kept.packs, pack)) {
        const rest = Object.fromEntries(Object.entries(kept.packs).filter(([n]) => n !== pack));
        const recorded = new Set(Object.values(rest).flatMap((p) => Object.keys(p.modules)));
        const withdrawn = kept.withdrawn.filter((m) => recorded.has(m));
        const modules = derive(rest, (m, v) => { const e = entryOf(kept, m); return e != null && e.version === v ? e.role : plan.roleFor(where)(m, v); }, withdrawn);
        writeRecordAsIs(where.previousModulesRecord, {...kept, packs: rest, modules, withdrawn});
      }
    } catch (err) { /* no kept record, or one rollback refuses anyway */ }
  }
  const {kept} = collectStore(where, {alive: io.alive, hostname: io.hostname});
  // why its own versions stay, if they do
  const dirs = new Set(own_.map(([m, v]) => require('./store-paths').versionDir(where, m, v)));
  const why = ((kept || []).find((k) => dirs.has(k.dir)) || {}).why;
  say(`removed the ${withdrawn ? 'withdrawn ' : ''}pack "${pack}"${why === 'rollback' ? `; its files stay while \`${chLocal(where, 'rollback')}\` can return to the release that had it`
    : why === 'running' ? '; its files go once no running client uses them'
      : why != null && why !== 'current' ? `; its files were not removed (${why}): \`${chLocal(where, 'install')}\` or the next clean-up removes them` : ''}`);
  // Between packs from different pins, the way back (section 9.5): a module
  // this pack raised goes back to the highest the remaining packs record;
  // one a remaining pack was installed with at the same version stays, and
  // which pack is said. In a released home the pins decide, and a shared
  // module is simply unchanged: nothing is said.
  const mixed = table.fromOtherPins(record, null);
  const liveOthers = livePacks(others, record.withdrawn);
  if (mixed) {
    for (const [m, v] of Object.entries(record.packs[pack].modules)) {
      if (!stillRecorded.has(m) || before[m] == null || after[m] == null) continue;
      if (compareVersions(after[m], before[m]) < 0) {
        say(`put back ${short(m)} ${before[m]} -> ${after[m]} (it was updated when ${pack} was installed)`);
      } else if (v === before[m]) {
        // a live pack (a withdrawn one never loads)
        const q = Object.entries(liveOthers).find(([, e]) => e.modules[m] === before[m]);
        if (q != null) say(`${short(m)} stays at ${before[m]}: the pack ${q[0]} was installed with it`);
      }
    }
  }
  const stops = require('./home-applied').removedLine(where, io);
  if (stops != null) say(stops);
  // a module that left the record keeps its stored credential (section 9.5)
  for (const m of storedFor) say(`the credential stored for ${short(m)} is kept: \`${chLocal(where, `credentials remove ${short(m)}`)}\` removes it`);
  return 0;
}

// A scenario's tools: its listed actions (those with a description), by name.
function toolsOf(dir) {
  let api;
  try { api = JSON.parse(fs.readFileSync(path.join(dir, 'api.json'), 'utf8')); } catch (err) { return []; }
  const services = api != null && api.device != null && api.device.serviceList != null && typeof api.device.serviceList === 'object' ? Object.values(api.device.serviceList) : [];
  return services.flatMap((s) => (s != null && Array.isArray(s.actionList) ? s.actionList : []))
    .filter((a) => a != null && typeof a.name === 'string' && typeof a.description === 'string' && a.description.trim() !== '')
    .map((a) => a.name);
}

// `status` by module (#413 section 9.9; L1b-1): the modules first, each with
// what it is (on, with its tools; a part; or why it would not load, in the
// sentence a start says: lib/availability.js), its credential, and a running
// client's word on it (a module it stopped for good); then the packs as what
// they are, by their module count; then the held packs, as before.
// The settings as a start takes them, without writing anything: a file
// that cannot be used stops a start (and so is a problem here); an outside
// loosening the ceiling forbids is not applied; the values the ceiling
// bounds are bounded. -> {settings} | {problem}
function statusSettings(where, ceiling) {
  const settings = readSettings(where);
  if (settings.error != null) return {problem: `${settings.error}: no client starts until it is fixed (\`${chLocal(where, 'settings reset')}\` replaces every setting with its default, asking first if that loosens one)`};
  const refused = forbiddenBy(ceiling);
  for (const e of outsideEdits(where, settings)) {
    // (as start's reportOutsideEdits: only a loosening is refused)
    if (!e.loosened || refused(e.setting, e.new) == null) continue;
    if (valueOf({values: {}}, e.setting) === e.old) delete settings.values[e.setting]; else settings.values[e.setting] = e.old;
  }
  const bounded = startUnderCeiling(settings, ceiling, {where});
  if (bounded.problem != null) return {problem: bounded.problem.replace(/: not starting;/, ': no client starts;')};
  return {settings: Object.assign({}, settings, {values: bounded.values})};
}
const OLDER = '\0older';

// A recorded UTC stamp as the user's local time with its offset, in ISO form
// (2026-11-21T02:00:00-08:00: business on #136); history.jsonl stays UTC.
// timeZone: an IANA name (the command's TZ), else this machine's. A stamp
// that isn't a time, or a zone Intl doesn't know: the stamp, cleaned.
function localIso(at, timeZone) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return terminalText(at, 40);
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset'}).formatToParts(d).map((x) => [x.type, x.value]));
  } catch (err) {
    return terminalText(at, 40);
  }
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : String(parts.timeZoneName).replace('GMT', '');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

// (status's and restart's: the last refusal's time -> the line)
const stillTryingLine = (at, io) => `a client session started before the last upgrade is still trying to connect (last at ${localIso(at, io.env != null ? io.env.TZ : undefined)}): restart that client, or reconnect its countinghouse server (in Claude Code, /mcp)`;

// the shared runtime as status says it: serving, restarting, gave up (with
// failed.json's reason, as restart words it), can't be told, or not running.
// -> {line, runtimeVersion: the release a running one recorded, else null}
async function sharedState(where, io) {
  const runDir = path.join(where.run, 'daemon');
  const opts = {platform: io.platform, probePipe: io.probePipe || null, ...(typeof io.alive === 'function' ? {alive: io.alive} : {})};
  let s;
  // (a check that could not be made is said as that, naming its code --
  // never blamed on daemon.json: the medium on the closing pass, 6)
  try { s = await require('./daemon').daemonServing(where.home, opts); } catch (e) { return {line: `can't be told (the check could not be made: ${e.code || 'failed'})`, runtimeVersion: null}; }
  const runtimeVersion = typeof s.runtimeVersion === 'string' ? s.runtimeVersion : null;
  if (s.serving && s.by === 'socket') return {line: `serving (pid ${s.pid})`, runtimeVersion};
  if (s.serving && s.by === 'pid') return {line: `restarting (pid ${s.pid}; its socket does not answer yet)`, runtimeVersion};
  if (s.serving) return {line: `can't be told (${path.join(runDir, 'daemon.json')} can't be read)`, runtimeVersion: null};
  // (a start past its plain bound, still making progress: business's words -- Matt, 12-01)
  const starting = require('./daemon').readStarting(runDir, typeof io.alive === 'function' ? {alive: io.alive} : {});
  if (starting != null) return {line: `starting (since ${localIso(starting.at, io.env != null ? io.env.TZ : undefined)}; slower than usual)`, runtimeVersion: null};
  // (nothing installed: no session can start one there, whatever it gave up for)
  let none = false;
  try { none = nothingToStart(where, undefined, io); } catch (e) { /* not known: said as below */ }
  if (none) return {line: 'not running; no pack is installed', runtimeVersion: null};
  const failed = require('./restart-command').readFailed(runDir);
  // (and the way back: restart starts one at once; a new session does once the record is 2 minutes old -- Matt, 12-01;
  // business's words)
  if (failed != null) return {line: `gave up (${failed}); the sessions run their own runtimes for now: \`${chLocal(where, 'restart')}\` starts it again, or a new session does after 2 minutes`, runtimeVersion: null};
  return {line: 'not running; the next session starts it', runtimeVersion: null};
}

async function status(_, io) {
  const say = (s) => io.stdout.write(s + '\n');
  const where = layout(io.env, io.homedir);
  const got = recordOf(where, io);
  if (got == null) return 1;
  const {record} = got;
  if (record == null) { say(`nothing is installed; run ${hintCommand(where, 'install --pack <name>', io.platform)}`); return 1; }
  if (record.unreleased) io.stderr.write(`ch-local: ${UNRELEASED_LINE}\n`);
  const versions = (record.runtime && record.runtime.versions) || {};
  const installedSelf = versions['@countinghouse/ch-local'];
  say(`ch-local ${installedSelf || '(unknown)'}, countinghouse ${versions.countinghouse || '(unknown)'}`);
  // (which shim the shared runtime runs, as the record names it: F2)
  // (as the record names it: a session still checks the file before it
  // runs it, and says when it doesn't -- the medium on the round, 4)
  say(record.shim != null ? `the shared runtime's shim, as recorded: ${record.shim.version}` : 'the shared runtime\'s shim: none recorded (each session runs its own runtime)');
  // (where the shared runtime logs: the daemon's file, which the shim's
  // discarded output never reaches -- C-daemon-log; a session on its own
  // runtime logs to its client's MCP log)
  if (record.shim != null) {
    const log = path.join(where.run, 'daemon', 'runtime.log');
    say(`the shared runtime's log: ${log}${fs.existsSync(log) ? '' : ' (none yet: it is made when the shared runtime first starts)'}`);
    // (and how it is, from daemon.json and failed.json, so the shim's "run
    // status to see why" is true -- the closing pass, L5)
    const shared = await sharedState(where, io);
    say(`the shared runtime: ${shared.line}`);
    // (one running an older countinghouse than the one installed: business's words, 11-30; never guessed from a version
    // that isn't one)
    if (require('./semver-order').compareVersions(shared.runtimeVersion, versions.countinghouse) === -1) {
      say(`countinghouse's runtime is an older release than this session: restart the shared runtime (\`${chLocal(where, 'restart')}\`), then reconnect`);
    }
  }
  // (a client session opened before the last upgrade, whose old shim the shared runtime refuses and counts: said while the
  // last refusal is under 10 minutes old, with when, never a number -- they are attempts, not sessions; business's words,
  // 11-30. Said whether a shim is recorded now or not: one set aside since may still be running)
  const refusedAt = require('./protocol-refusals').recentRefusal(path.join(where.run, 'daemon'));
  if (refusedAt != null) say(stillTryingLine(refusedAt, io));
  // (a store file the runtime can't read as its own: one line each, naming
  // it and what to do; lib/store-files.js)
  // (where the weakening changes are confirmed: lib/confirm-rule.js)
  say(require('./confirm-rule').statusLine(where, io));
  for (const line of require('./store-files').storeLines(where.store, versions.countinghouse)) say(line);
  // (extra certificate authorities: the setting extraCaCerts as a start takes it -- lib/extra-ca.js, business's words)
  for (const line of require('./extra-ca').statusLines(where, {settingsCommand: chLocal(where, 'settings set extraCaCerts none'), fileCommand: chLocal(where, 'settings set extraCaCerts <file>'), platform: io.platform || process.platform, env: io.env})) say(line);
  // (a client's environment that carried TLS variables, as recorded once per home: the shared route says it only on a
  // stderr most clients hide)
  const ignored = require('./extra-ca').ignoredStatusLine(where, {fileCommand: chLocal(where, 'settings set extraCaCerts <file>'), systemCommand: chLocal(where, 'settings set extraCaCerts system'),
    localTime: (at) => localIso(at, io.env != null ? io.env.TZ : undefined)});
  if (ignored != null) say(ignored);
  // the live starts (as collection reads them): a module one stopped for
  // good (module-stopped, section 7.3), and one still on another ch-local.
  // One that can't be read is left out: status still says the rest
  const stoppedIn = new Map();
  // (a module stopped in a running client comes back when that client's
  // runtime restarts: the client's, or with the shared runtime \`restart\` --
  // the reviewer's high on #147, L2)
  const stopRestart = `restart that client, or with the shared runtime run \`${chLocal(where, 'restart')}\``;
  const refusedIn = new Map();   // own modules the running starts' runtimes refused: each one's refusals (F9)
  const failedIn = new Map();   // a pack's modules a running start's runtime could not load, and why
  const {whyFailed, loadFailed} = require('./start-failure');
  const otherSelf = new Set();
  const liveNow = [];
  const liveHere = [];   // this machine's
  // an own module a running start has not loaded, as add-module's line says
  // it (lib/own-applied.js): refused by its runtime, its sandbox, or taken up
  // only when it restarts
  const notLoaded = (m, e) => require('./own-applied').notLoadedOf(liveNow, liveHere, m, e);
  const open = await require('./home-applied').openRuns(where, io);
  try {
    for (const r of open.runs) {
      liveNow.push(r);
      if (onThisMachine(r, io.hostname)) liveHere.push(r);
      for (const [m, code] of Object.entries(r.stopped || {})) if (!stoppedIn.has(m)) stoppedIn.set(m, code);
      for (const [m, x] of Object.entries(r.notLoaded || {})) if (x != null && typeof x === 'object' && !failedIn.has(m)) failedIn.set(m, x);
      for (const [m, x] of Object.entries(r.refused || {})) if (x != null && typeof x.code === 'string') refusedIn.set(m, [...(refusedIn.get(m) || []), x]);
      // a run with no chLocal was started by a ch-local before L1b-1 (an
      // older one); null: one not run from the home (a checkout), unknown
      if (r.chLocal === undefined) otherSelf.add(OLDER);
      else if (typeof r.chLocal === 'string' && installedSelf != null && r.chLocal !== installedSelf) otherSelf.add(r.chLocal);
    }
  } catch (err) { /* unknown: nothing said about running clients */ }
  // (a shared runtime restarts with `ch-local restart`, never a client's: A5)
  const restartIt = `restart it, or with the shared runtime run \`${chLocal(where, 'restart')}\``;
  for (const v of otherSelf) say(v === OLDER ? `a running client is still on an older ch-local; ${restartIt}` : `a running client is still on ch-local ${v}; ${restartIt}`);
  // a session that hasn't applied the home's last change
  for (const line of require('./home-applied').statusLines(where, {runs: liveHere, unread: open.unread, localTime: (at) => localIso(at, io.env != null ? io.env.TZ : undefined)})) say(line);
  // the last automatic upgrade notice, as it was told (applied with the way
  // back, paused, failed): a session that opened after it was told never
  // heard it (a notice reaches only the sessions open then -- the reviewer
  // on #136). A notice, not the last check: a quiet outcome (up to date,
  // declined) records nothing (the closing pass, L1)
  const last = require('./history').lastHistory(where, (e) => e.by === 'auto-upgrade' && e.change === 'upgrade check' && typeof e.notice === 'string' && typeof e.at === 'string');
  // (ch-local's own notice, its words unchanged: quotes and backticks as written, only what can move the cursor cleaned)
  if (last != null) say(`the last automatic upgrade notice (${localIso(last.at, io.env != null ? io.env.TZ : undefined)}): ${require('./command-line').displayText(last.notice, 300)}`);
  // each installed module's credential, from the store (#413 section 6.7)
  const read = require('./module-credentials').bindings(where, record, {platform: io.platform || process.platform});
  if (read.problem != null) say(`the stored credentials are not used (${read.problem})`);
  // a key a start narrowed to the tools its module declares, with when, while it is still bound so (business's
  // words; 2b): a narrowing is never asked, so this is where it is seen
  for (const [m, vars] of (read.bindings || new Map())) {
    for (const [variable, b] of vars) {
      const t = b.endpoint != null && Array.isArray(b.endpoint.tools) ? b.endpoint.tools : null;
      if (t == null || t.length === 0) continue;
      // (the key's last change: a narrowing, not an add since -- an add is consent, said by its own command)
      const e = require('./history').lastHistory(where, (x) => x.module === m && x.variable === variable && typeof x.at === 'string'
        && (x.change === 'key narrowed' || x.change === 'added' || x.change === 'replaced'));
      if (e == null || e.change !== 'key narrowed' || e.origin !== b.origin || !Array.isArray(e.tools) || e.tools.length !== t.length || !e.tools.every((x, i) => x === t[i])) continue;
      const names = t.length > 1 ? `${t.slice(0, -1).join(', ')} and ${t[t.length - 1]}` : t[0];
      say(`${short(m)}'s key (${variable} for ${b.origin}) is now used only for the tools it declares: ${terminalText(names, 300)} (narrowed ${localIso(e.at, io.env != null ? io.env.TZ : undefined)})`);
    }
  }
  // what a start decides, by the same rules (section 5.2): the settings as
  // a start takes them (statusSettings), the ceiling now, and each
  // credential's state, the gh login asked only when a binding uses it, as
  // a start asks it
  const view = await startView(where, record, io, read);
  if (view.problem != null) {
    // a start would not run: nothing would load, and nothing is guessed
    say(view.problem);
    for (const m of Object.keys(record.modules || {})) say(`  ${short(m)} ${record.modules[m].version}: not loaded (no client starts until that is fixed)`);
    return 0;
  }
  const {states, whose, ownRecord, av} = view;
  // whose record this is, said as a start says it (lib/packs.js)
  if (whose.state === 'stale') say(staleLine(whose.installed, whose.how, where));
  if (whose.state === 'other') say(installLine(whose.ours, where, record, whose.fromHome));
  // the user's own modules (B-own-add), as a start reads them: one that
  // can't be read is said, and the packs listed still
  if (view.ownError != null) say(`your own modules could not be listed: ${view.ownError.message}`);
  const dirOf = new Map(av.units.map((u) => [u.name, u.dir]));
  // "on; <rest>" for a module that loads, or, when a required setting of its closure (its own first, then its parts')
  // has no value in effect, what it needs, named here at the user's own terminal with the command that sets it: the
  // runtime refuses its calls until then, and its overview names no setting to a client. What couldn't be checked is
  // said, never "on" (fail closed)
  const onOr = (m, rest) => {
    const unit = av.units.find((u) => u.name === m);
    const unset = require('./module-values').requiredUnset(where, io, [m, ...(unit != null ? Object.keys(unit.modules).filter((p) => p !== m) : [])]);
    const said = [];
    if (Array.isArray(unset) && unset.length > 0) said.push(`not ready: needs ${andList(unset.map((u) => `${u.named}.${u.name}`))} (run ${andList(unset.map((u) => `\`${u.command}\``))} in your own terminal)`);
    if (Array.isArray(unset) && unset.fixedNone.length > 0) said.push(`not ready: the operator's ceiling leaves ${andList(unset.fixedNone.map((u) => `${u.named}.${u.name}`))} with no value`);
    for (const r of (Array.isArray(unset) ? unset.refused : [])) said.push(`not ready: the runtime refuses ${r.named}'s settings (${r.why})`);
    const notChecked = !Array.isArray(unset) ? [unset.problem] : [...new Set(unset.unchecked.map((u) => u.why))];
    if (notChecked.length > 0) said.push(`settings not checked: ${notChecked.join('; ')}`);
    return said.length > 0 ? `${said.join('; ')}; ${rest}` : `on; ${rest}`;
  };
  // a module's credential as it is stored, whatever the module's state (a
  // module turned off still has its binding)
  const credentialOf = (m) => {
    const st = states.get(m);
    const b = st != null && st.binding != null ? st.binding : null;
    if (b == null || st.state === 'elsewhere') return null;
    return `credential ${b.variable} -> ${b.origin} (${b.source === 'gh' ? 'gh login' : 'stored'})`;
  };
  // a start's reason, said of the module named on its line: "it is turned
  // off ..." reads "turned off ...", "it calls ..." reads "calls ..."
  const why = (reason) => String(reason).replace(/^it (is )?/, '');
  const rows = Object.keys(record.modules || {}).map((m) => {
    const v = record.modules[m].version;
    const s = av.states.get(m) || {ok: true};
    const parts = [];
    let adds = [];
    if (!av.tops.has(m)) {
      // (a part loaded without its credential because the gh login gave none: gh's own reason, on its row)
      const w = av.withoutCredential != null ? av.withoutCredential.get(m) : null;
      parts.push(!s.ok ? `part; not available: ${why(s.reason)}` : w != null && w.state === 'gh-gave-none' ? `part; ${w.reason}` : 'part');
    } else if (!s.ok) {
      parts.push(`not loaded: ${why(s.reason)}`);
    } else if (failedIn.has(m)) {
      parts.push(`not loaded in a running client: ${whyFailed(m, failedIn.get(m))}; to try it again, ${stopRestart}`);
    } else if (stoppedIn.has(m)) {
      parts.push(onOr(m, `stopped in a running client (${stoppedIn.get(m)}): ${stopRestart}`));
    } else {
      const tools = toolsOf(dirOf.get(m) || versionDir(where, m, v));
      const toolText = tools.length > 0 ? tools.join(', ') : `(none found: run \`${chLocal(where, 'install')}\` again)`;
      parts.push(onOr(m, `tools: ${toolText}`));
      // (an optional part of its closure loaded without its credential: what the pack loses, and the command -- the
      // words business set for optional calls)
      parts.push(...optionalLines(av, m));
      adds = optionalAdds(av, m, (p) => require('./command-line').addCredentialNotice(where, record, short(p), io.platform || process.platform, Infinity));
    }
    const c = credentialOf(m);
    if (c != null) parts.push(c);
    // (and under the row, the command that adds each such part's credential: only under a row that names the part)
    return [`${short(m)} ${v}`, parts.join('; '), adds];
  });
  // each own module (§5 line 11): by its code's short hash; on with its
  // tools, or why a start would not load it
  const ownRows = Object.entries(ownRecord != null ? ownRecord.modules : {}).map(([m, e]) => {
    const label = `${short(m)} (own, unpinned, ${e.tree.slice(0, 12)})`;
    const held = av.shadowed.get(m) || av.unavailable.get(m);
    // (never "serving the code you confirmed": a worker that starts again
    // reads the copy as it is now)
    if (held != null && require('./own-applied').servedBy(liveHere, m, e)) return [label, `still on in the running runtime; ${held.reason}`];
    if (held != null) return [label, `not loaded: ${why(held.reason)}`];
    // (of the code it refused only: one added again since is not said so)
    const there = notLoaded(m, e);
    const refusedNow = (refusedIn.get(m) || []).find((x) => x.tree == null || x.tree === e.tree) || (there != null && there.code != null ? there : null);
    if (refusedNow != null) return [label, `not loaded: ${loadFailed(refusedNow) ? whyFailed(m, refusedNow) : `this release's runtime refuses it (${refusedNow.code})`}; fix it and add it again with \`${chLocal(where, `add-module ${folderArg(e.from, io.platform)}`)}\`, or remove it with \`${chLocal(where, `remove-module ${m}`)}\``];
    if (stoppedIn.has(m)) return [label, onOr(m, `stopped in a running client (${stoppedIn.get(m)}): ${stopRestart}`)];
    if (there != null && there.sandbox === true) return [label, `not loaded: ${require('./availability').SANDBOX_LINE}`];
    if (there != null && there.restart === true) {
      const when = there.shared ? `taken up when the runtime restarts: \`${chLocal(where, 'restart', io.platform)}\`` : 'taken up when your client restarts';
      return [label, there.earlier === true ? `the earlier code is still on; this one is ${when}` : onOr(m, when)];
    }
    const tools = toolsOf(copyDir(where, m, e.tree));
    return [label, onOr(m, `tools: ${tools.length > 0 ? tools.join(', ') : '(none described)'}`)];
  });
  const packs = installedPacks(where, record, io);
  const gone = withdrawnNames(record, packs, releaseOf(io));
  const width = Math.max(0, ...rows.map(([l]) => l.length), ...ownRows.map(([l]) => l.length), ...packs.map((p) => p.name.length)) + 3;
  if (rows.length > 0) {
    say('modules:');
    for (const [l, r, adds = []] of rows) {
      say(`  ${l.padEnd(width)}${r}`);
      for (const a of adds) say(`  ${''.padEnd(width)}${a}`);
    }
  }
  if (packs.length === 0 && Object.keys(record.held || {}).length === 0) say(`no pack is installed; add one with \`${chLocal(where, 'install --pack <name>')}\``);
  if (packs.length > 0) {
    say('packs:');
    for (const p of packs) {
      if (gone.has(p.name)) { say(`  ${withdrawnStatusLine(p.name, where)}`); continue; }
      const n = Object.keys((record.packs[p.name] && record.packs[p.name].modules) || {}).length;
      say(`  ${p.name.padEnd(width)}${n} module${n === 1 ? '' : 's'}`);
    }
  }
  if (ownRows.length > 0) {
    say('own modules:');
    for (const [l, r] of ownRows) say(`  ${l.padEnd(width)}${r}`);
  }
  const running = releaseOf(io);
  for (const [name, h] of Object.entries(record.held || {})) {
    // listed by this release: add-pack brings it back (the medium review of
    // L1a-2, 3); otherwise it needs the release it was installed under
    if (running != null && running.packs != null && own(running.packs, name)) { say(require('./packs').relistedStatusLine(name, where)); continue; }
    const under = h.from != null && typeof h.from.release === 'string' ? h.from.release : 'another release';
    say(`${name}: installed under ch-local ${under}; this release does not have it, so it is not loaded`);
  }
  for (const line of require('./module-values').deadSwitches(where)) say(line);
  return 0;
}

// What a start would load, by its own rules (section 5.2): the settings as a
// start takes them (statusSettings), the ceiling now, and each credential's
// state, the gh login asked only when a binding uses it, as a start asks it;
// read: the stored bindings (module-credentials bindings). -> {problem} when
// a start would not run, else {av, states, whose, ownRecord, ownError}
async function startView(where, record, io, read, {release = null} = {}) {
  const ceiling = ceilingFor(where, {platform: io.platform || process.platform, env: io.env});
  const taken = statusSettings(where, ceiling);
  if (taken.problem != null) return {problem: taken.problem};
  const mc = require('./module-credentials');
  const decls = mc.declarations(where, record);
  const usesGh = read.bindings != null && [...decls].some(([m, d]) => {
    const vars = read.bindings.get(m);
    const b = vars != null && d.variable != null ? vars.get(d.variable) : null;
    // (as forStart asks it: only a gh binding gh could serve)
    return b != null && b.source === 'gh' && b.origin === d.origin && d.origin === mc.GH_ORIGIN;
  });
  const gh = usesGh ? await ghToken(io, where.home, where) : null;
  const states = new Map([...decls].map(([m, d]) => [m, mc.stateOf(m, d, read, gh, where)]));
  // (the record too: a module's enabled.* is read beside pack.<name>, off
  // winning, as start reads it: L3)
  const seams = Object.assign(require('./module-seams').moduleSeams({settings: taken.settings, ceiling, record, where}), {credential: mc.credentialSeam(states)});
  const whose = recordRelease(record, io, where);
  // (the user's own modules as a start reads them; the sandbox as the
  // settings set it: a client passing its own is not known here)
  let ownRecord = null;
  let ownError = null;
  try { ownRecord = readOwnRecord(where); } catch (err) { ownError = err; }
  const ownSandboxOk = enforceAvailable(where, io.platform || process.platform) && valueOf(taken.settings, 'moduleSandbox') !== 'audit';
  // (a release given -- the one an install just placed from -- is judged by its own pins, whatever ch-local runs)
  const av = availability(where, record, {release: release != null ? release : releaseOf(io), pins: release != null || whose.state !== 'stale', seams, own: {record: ownRecord, sandboxOk: ownSandboxOk}});
  return {av, states, whose, ownRecord, ownError};
}

// A top-level module's optional parts that load without their credential
// (lib/availability.js withoutCredential), each as business worded it:
// "<what the pack loses>, since its optional part <part> has no credential."
// (the command on a line of its own, optionalAdds)
// a, b and c
const andList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0]);
function optionalLines(av, m) {
  return optionalWaived(av, m).map(({p, loses, gh}) => optionalLine(loses, p, gh));
}
// the same parts' "To add the credential: `<command>`" lines, each where a command acts on this home (add: the part's, or null); none
// for a gh login that gave no token, whose own reason is on the part's row
function optionalAdds(av, m, add) {
  return optionalWaived(av, m).filter(({gh}) => !gh).map(({p}) => add(p)).filter((l) => l != null);
}
function optionalWaived(av, m) {
  const unit = av.units.find((u) => u.name === m);
  if (unit == null || av.withoutCredential == null) return [];
  return Object.keys(unit.modules).filter((p) => av.withoutCredential.has(p)).map((p) => {
    const loses = require('./availability').losesIn(av, unit, p);
    return loses == null ? null : {p, loses, gh: av.withoutCredential.get(p).state === 'gh-gave-none'};
  }).filter((x) => x != null);
}
// (gh: the part's gh login gave no token, whose own reason is on the part's row, which the line names)
const optionalLine = (loses, part, gh = false) => (gh
  ? `${loses}, since its optional part ${part.replace(/^@[^/]+\//, '')} got no token from your gh login (see ${part.replace(/^@[^/]+\//, '')})`
  : `${loses}, since its optional part ${part.replace(/^@[^/]+\//, '')} has no credential.`);

module.exports = {statusSettings, optionalLines, optionalLine, startView, addPack, removePack, status, toolsOf, localIso, stillTryingLine};
