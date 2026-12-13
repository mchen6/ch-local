'use strict';
// ch-local rollback (plan Task 12; business review, 2026-11-12). An
// install over an existing one keeps the replaced release's programs in
// <home>/previous (app/ and its modules.json), one level. rollback swaps them
// with the current ones in one step, so a second rollback returns to the newer
// release.
// - Programs only: caches, usage records, settings, the identity secret, the
//   client entries and auth.json are not touched.
// - A pack the restored release lacks stays recorded under `held`, with the
//   release it was installed under; start does not load it, status names it,
//   and remove-pack removes it.
// - Rolling back a release marked as a security fix names it, says what it
//   fixed and asks; without a terminal it refuses, unless the user turned
//   confirmAtTerminal off (lib/confirm-rule.js). There is no --yes. Not so
//   going back up to the higher release an earlier rollback left.
// - A kept release from before rollback existed is refused: its launcher
//   could never bring you back. So is one from before the module store
//   (previous/packs.json, #413 section 10).
// - One pack that got worse is remove-pack on the current release, not this.
//
// The swap is three renames and two record writes, so it is journaled: before
// anything moves, <home>/rollback.journal holds both records and the newer app
// gets a marker file holding the journal's time. While the journal exists
// every command refuses (lib/record.js; install too), and the next rollback
// finishes the swap from what is on disk, trusting only this rollback's
// marker; a state no step leaves is refused, the journal kept. A rename that
// fails part-way is undone at once, and nothing is ever removed recursively,
// so the newer release cannot be lost.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {layout} = require('./home');
const {collectStore} = require('./gc');
// through the module, so a test can stop a rollback part-way at a write
const moduleRecord = require('./module-record');
const {readModulesRecord} = moduleRecord;
const own = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);
const {writeAtomic} = require('./atomic');
const {withLock} = require('./lock');
const {chLocal} = require('./command-line');
// (taken at load, never after the swap: once the older release is in
// <home>/app, a require('./x') from this file resolves into that release's
// lib, which may lack what this one calls -- its `forgetAvailable`, say;
// C-upgrade-path's test caught it)
const {alignShim, OPEN_SESSIONS, shimMoved} = require('./shim-install');
const {updateStamp} = require('./upgrade-stamp');
const {forgetAvailable} = require('./upgrade');
const {newer} = require('./npm-upgrade');
const {askUpgrade} = require('./daemon-requests');
const {preloadForSwap} = require('./swap-preload');

const MARKER = '.ch-local-rollback-newer';
const versionOf = (r) => (r != null && r.release != null && r.release.version != null ? r.release.version : 'an unnamed release');

// Moves done in order; each undone in reverse when a later one fails.
function swap(where, aside) {
  const moves = [[where.app, path.join(aside, 'app')], [where.previousApp, where.app], [path.join(aside, 'app'), where.previousApp]];
  const done = [];
  for (const [a, b] of moves) {
    try {
      fs.renameSync(a, b);
      done.push([a, b]);
    } catch (err) {
      for (const [x, y] of done.reverse()) {
        try { fs.renameSync(y, x); } catch (e) { return {error: err, stuck: true}; }
      }
      return {error: err, stuck: false};
    }
  }
  return {};
}

// Writes both records and clears the journal: the last step of a swap, and
// of finishing an interrupted one.
function settle(where, journal, aside) {
  moduleRecord.writeRecordAsIs(where.previousModulesRecord, journal.kept);
  moduleRecord.writeRecordAsIs(where.modulesRecord, journal.restored);
  // the native shim follows the restored release (lib/shim-install.js), by
  // what is on disk: run again when an interrupted rollback is finished, it
  // finds the restored shim in place and moves nothing
  alignShim(where.home, {restored: journal.restored.shim || null});
  // the version rolled back from is declined: the automatic upgrade never
  // installs it again; only a newer one, or ch-local upgrade, does
  // (docs/development/auto-upgrade.md, "Rollback")
  const left = journal.kept != null && journal.kept.runtime != null && journal.kept.runtime.versions != null ? journal.kept.runtime.versions['@countinghouse/ch-local'] : null;
  if (typeof left === 'string') {
    updateStamp(where.home, (s) => { if (!s.declined.includes(left)) s.declined.push(left); });
  }
  for (const dir of [where.app, where.previousApp]) fs.rmSync(path.join(dir, MARKER), {force: true});
  fs.rmSync(where.journal, {force: true});
  try { if (aside != null) fs.rmdirSync(aside); } catch (err) { /* not there, or not empty: left */ }
}

// Whether dir holds this rollback's marker: its content is the journal's
// time, so a marker an earlier rollback left behind does not count.
function marked(dir, journal) {
  try { return fs.readFileSync(path.join(dir, MARKER), 'utf8') === journal.at; } catch (err) { return false; }
}

// An interrupted rollback, finished from what is on disk:
// -> 'finished' | 'undone' | null (the apps are not where any step leaves
// them: nothing is changed and the journal stays).
function finish(where, journal) {
  // (an interrupted rollback finished: the same swap, so the same preload,
  // lib/swap-preload.js)
  preloadForSwap();
  const aside = path.join(where.home, journal.aside);
  const X = fs.existsSync(path.join(aside, 'app'));
  const A = fs.existsSync(where.app);
  const P = fs.existsSync(where.previousApp);
  if (X && !A && P) { fs.renameSync(where.previousApp, where.app); fs.renameSync(path.join(aside, 'app'), where.previousApp); }
  else if (X && A && !P) fs.renameSync(path.join(aside, 'app'), where.previousApp);
  else if (!X && A && P && marked(where.app, journal)) {
    // Nothing had moved: the newer app is still in place.
    fs.rmSync(path.join(where.app, MARKER), {force: true});
    fs.rmSync(where.journal, {force: true});
    try { fs.rmdirSync(aside); } catch (err) { /* left */ }
    return 'undone';
  } else if (!(!X && A && P && marked(where.previousApp, journal))) {
    // Not every move done either (the newer app, marked, is kept): unknown.
    return null;
  }
  settle(where, journal, aside);
  return 'finished';
}

async function rollback(_options, io) {
  const say = (s) => io.stdout.write(s + '\n');
  const fail = (s, code = 1) => { io.stderr.write(`ch-local: ${s}\n`); return code; };
  const where = layout(io.env, io.homedir);
  if (!fs.existsSync(where.home)) return fail('nothing is installed; there is nothing to roll back');

  const code = await withLock(where, io, async () => {
    // Read inside the lock, so no install or add-pack lands in between.
    if (fs.existsSync(where.journal)) {
      let journal;
      try { journal = JSON.parse(fs.readFileSync(where.journal, 'utf8')); } catch (err) { return fail(`${where.journal} is not readable; restore by hand`); }
      // (a journal names the folder it set aside as previous.<8 hex>, never
      // another path: the reviewer's Fable high on #126, F5)
      if (journal == null || typeof journal.aside !== 'string' || !/^previous\.[0-9a-f]{8}$/.test(journal.aside)) return fail(`${where.journal} names no folder a rollback sets aside; restore by hand`);
      const how = finish(where, journal);
      if (how == null) {
        return fail(`cannot tell how far the interrupted rollback got (${where.app}: ${fs.existsSync(where.app) ? 'present' : 'missing'}, ${where.previousApp}: ${fs.existsSync(where.previousApp) ? 'present' : 'missing'}); nothing changed, and ${where.journal} is kept for restoring by hand`);
      }
      if (how === 'finished') collectStore(where, {alive: io.alive, hostname: io.hostname});
      say(how === 'finished' ? `finished the interrupted rollback to ${versionOf(journal.restored)}` : 'the interrupted rollback had moved nothing; nothing changed');
      return 0;
    }
    const plain = {...where, journal: null};
    let current;
    try { current = readModulesRecord(plain); } catch (err) { return fail(err.message); }
    if (current == null) return fail('nothing is installed; there is nothing to roll back');
    if (!fs.existsSync(where.app)) return fail(`the current release's programs are missing (${where.app}); install again: nothing was rolled back`);
    // a kept release from before the module store: its record is packs.json,
    // which this release does not read (section 10)
    if (fs.existsSync(where.previousApp) && !fs.existsSync(where.previousModulesRecord) && fs.existsSync(where.previousRecord)) {
      return fail('the kept release predates the module store, so it could not return you here; install it again instead');
    }
    if (!fs.existsSync(where.previousApp) || !fs.existsSync(where.previousModulesRecord)) return fail('no previous release is kept: rollback returns to the release an install replaced');
    let older;
    try { older = readModulesRecord({modulesRecord: where.previousModulesRecord}); } catch (err) { return fail(`the kept release's record: ${err.message}`); }
    if (older == null) return fail('no previous release is kept: rollback returns to the release an install replaced');
    if (older.release == null) return fail('the kept release predates rollback, so it could not return you here; install it again instead');

    const from = versionOf(current);
    const to = versionOf(older);
    // (going back up to the higher release an earlier rollback left asks nothing: the home ran it before. Only where that
    // is sure: the rollback that kept it recorded that it went back to this very release -- one installed since is
    // another, and may carry a fix the higher one lacks --, two plain x.y.z versions, and neither an unreleased home's,
    // whose number need not be a release's)
    const up = older.rolledBackTo === from && current.unreleased !== true && older.unreleased !== true && newer(to, from);
    const security = !up && current.release != null ? current.release.security : null;
    // (past a security fix: confirmed where lib/confirm-rule.js says -- at a
    // terminal, unless the user's confirmAtTerminal is off; a rollback that
    // crosses no security fix asks nothing)
    if (security != null) {
      const by = require('./confirm-rule').confirmBy('rollback-past-fix', {settings: require('./confirm-rule').settingsAt(where, io)});
      if (io.interactive !== true && by === 'terminal') {
        const refused = fail(`ch-local ${from} is a security fix (${security.fixes}); rolling back past it is confirmed at a terminal: run ${require('./command-line').chLocal(where, 'rollback')} in one; nothing changed`, 2);
        require('./confirm-rule').sayNotCounted(where, (line) => io.stderr.write(`ch-local: ${line}\n`), io);
        return refused;
      }
      if (io.interactive === true) {
        const answer = String(await io.ask(require('./locale').forIo(io).say('stderr')('ask.rollbackSecurity', {from, fixes: security.fixes, to}))).trim().toLowerCase();
        if (answer !== 'yes') { say('nothing changed: only "yes" confirms'); return 1; }
      }
    }

    // Packs the restored release does not have: recorded, not loaded. One
    // that release withdrew (kept with it, below) stays held as withdrawn,
    // never as a pack "installed under" this one.
    // (the release returned to keeps its own held packs, as it held them)
    const held = {...(older.held || {})};
    for (const [name, p] of Object.entries(current.held || {})) if (!own(older.packs, name) && !own(held, name)) held[name] = p;
    for (const [name, p] of Object.entries(current.packs)) {
      if (!own(older.packs, name) && !own(held, name)) held[name] = {from: p.from, modules: p.modules};
    }
    // (rolledBackTo is the kept record's alone: never in the one that becomes modules.json)
    const {rolledBackTo, ...returned} = older;
    const restored = {...returned, held};
    // Packs the older release has that the current one no longer does (removed
    // on it): they come back with that release's record, so say so.
    const returning = Object.keys(older.packs).filter((name) => !own(current.packs, name));
    const aside = `previous.${crypto.randomBytes(4).toString('hex')}`;
    // the release left keeps its held packs, withdrawn, relisted or waiting,
    // so a roll forward holds them as it did (and gc keeps their trees)
    const journal = {kept: {...current, rolledBackTo: to}, restored, aside, at: new Date().toISOString()};

    fs.writeFileSync(path.join(where.app, MARKER), journal.at);
    writeAtomic(where.journal, JSON.stringify(journal, null, 2) + '\n');
    const asideDir = path.join(where.home, aside);
    fs.mkdirSync(asideDir);
    // (everything the code after the swap may require, loaded from this
    // release first: lib/swap-preload.js)
    preloadForSwap();
    const moved = swap(where, asideDir);
    if (moved.error != null) {
      if (moved.stuck) return fail(`rollback was interrupted (${moved.error.code || moved.error.message}); run \`${chLocal(where, 'rollback')}\` to finish it`);
      fs.rmSync(path.join(where.app, MARKER), {force: true});
      fs.rmSync(where.journal, {force: true});
      try { fs.rmdirSync(asideDir); } catch (err) { /* left */ }
      return fail(`could not swap the releases (${moved.error.code || moved.error.message}); is a client running it? nothing changed`);
    }
    settle(where, journal, asideDir);
    // both releases' module versions stay (the other is the rollback target
    // now)
    collectStore(where, {alive: io.alive, hostname: io.hostname});

    say(`rolled back from ch-local ${from} to ${to}: the runtime, packs and parts`);
    // (what upgrade --check found was for the release rolled back from)
    forgetAvailable(where);
    if (security != null) say(`undid the security fix in ch-local ${from} (${security.fixes})`);
    for (const [name, h] of Object.entries(held)) say(`the pack "${name}" needs ch-local ${h.from != null && h.from.release != null ? h.from.release : 'a later release'}; it stays recorded and is not loaded`);
    for (const name of returning) say(`the pack "${name}" comes back with ch-local ${to}; \`${chLocal(where, `remove-pack ${name}`)}\` removes it again`);
    say('caches, usage records, settings and the identity secret are unchanged');
    const again = `\`${chLocal(where, 'rollback')}\` again returns to the`;
    say(up ? `${again} older release` : `${again} newer release; if one pack got worse, \`${chLocal(where, 'remove-pack <name>')}\` on the newer release is the way`);
    // (the shim moved with the release: business's words, 11-30, as upgrade's last line)
    if (shimMoved(journal.kept.shim, journal.restored.shim)) say(OPEN_SESSIONS);
    return 0;
  });
  // a running daemon restarts its runtime, or itself, onto the release now
  // in place (#236 section 6, "Upgrade"). After packs.lock is released,
  // never under it (the review of #35: the daemon holds start.lock and waits
  // on packs.lock). A rollback that changed nothing asks for nothing.
  const notAsked = code === 0 ? await askUpgrade(where, io) : null;
  if (notAsked != null) say(notAsked);
  return code;
}

module.exports = {rollback};
