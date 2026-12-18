'use strict';
// A module's settings at a terminal (#413 sections 4.2 and 4.3; L3):
//
//   ch-local settings modules [<m>]
//   ch-local settings set <m>.<setting> [<value>]   (no value: prompted)
//   ch-local settings reset <m>[.<setting>]
//
// <m> is a package name or the short name one installed module has -- a
// pack's, or one of the user's own (B-own-settings, the maintainer's decision: own
// modules' settings are adjustable in release 1; the declaration read from
// the module's copy, by own.json's tree, and only from a copy that still
// hashes to it);
// `module.` may be left out. The stored name is always
// module.<package>.<setting> (the last dot splits it: a setting name has
// none). The declaration is read from the module's active version in the
// module store, and a value is checked with the INSTALLED runtime's own
// reader (its lib/module-settings.js: parseDeclaration and checkValue), as
// lib/ceiling.js reads the ceiling with the runtime's, so the grammar has one
// source. A running start or daemon sees the file change and has its
// runtime read the values again (`reread`, section 7.3).
const fs = require('node:fs');
const path = require('node:path');
const {versionDir} = require('./store-paths');
const {readModulesRecord} = require('./module-record');
const settingsLib = require('./settings');
const {chLocal, folderArg, terminalText, hintCommand} = require('./command-line');
const {copyDir, readIntact} = require('./own-tree');

const short = (m) => String(m).replace(/^@[^/]+\//, '');
const refuse = (code, message) => Object.assign(new Error(message), {code});

// The installed runtime's reader, required again only when its file
// changes. -> its exports, or null (none installed, or one older than
// module settings).
let cached = null;
function runtimeReader(where) {
  const file = path.join(where.app, 'node_modules', 'countinghouse', 'lib', 'module-settings.js');
  let stamp;
  try { const st = fs.statSync(file); stamp = `${st.ino}:${st.size}:${st.mtimeMs}`; } catch (err) { return null; }
  if (cached != null && cached.file === file && cached.stamp === stamp) return cached.reader;
  // (the home's code only from a home only this user can change: the
  // reviewer's high on #126, H1; noReader says why)
  if (require('./home').openHomeLine(where.home) != null) return null;
  let reader = null;
  try {
    delete require.cache[require.resolve(file)];
    reader = require(file);
  } catch (err) { reader = null; }
  if (reader == null || typeof reader.parseDeclaration !== 'function' || typeof reader.checkValue !== 'function') reader = null;
  cached = {file, stamp, reader};
  return reader;
}
// (where: the home's layout, for the commands' launcher form:
// lib/command-line.js)
const noReader = (where, {platform = process.platform, changes = true, release = null, env = process.env} = {}) => {
  // (a home another user could change: that, never "upgrade": H1)
  const open = require('./home').openHomeLine(where.home);
  if (open != null) return changes ? require('./home').withOutcome(open, 'nothing was changed') : open;
  // (nothing installed yet: install's own advice, never "again" -- a bare install refuses a home with no record)
  // (the packs this ch-local pins and the ceiling allows, as install --pack checks them: never one it would refuse)
  if (!fs.existsSync(where.modulesRecord)) {
    const {packArg} = require('./command-line');
    const allow = release != null ? release : require('./packs').releaseOf(null);
    // (and the operator's ceiling allows, as install --pack checks it: never one it would refuse)
    const allowed = (n) => { try { return require('./ceiling').notAllowed(where, n, {env, platform}, allow.packs[n].modules) == null; } catch (e) { return false; } };
    const packs = require('./packs').pinnedPacks(allow).filter(allowed).map(packArg);
    const first = packs.length > 0 ? packs[0] : '<name>';
    const more = packs.length > 1 ? ` (or ${packs.slice(1).map((p) => `\`--pack ${p}\``).join(', ')})` : '';
    return `nothing is installed here yet: run \`${chLocal(where, `install --pack ${first}`, platform)}\`${more}${changes ? '; nothing was changed' : ''}`;
  }
  return `the installed countinghouse can't check a module's settings${changes ? ', so nothing was changed' : ''}; ${repairAgain(where, platform)}`;
};
// (every countinghouse a ch-local release pins has the reader, from 8.0.0, so one without it is damaged, and an upgrade
// to the same pins would not bring it. Installing again repairs it: a bare install reinstalls the home's own release
// (lib/install.js reinstallTarget), whose runtime is always built anew from its pinned tarballs by npm ci and swapped
// in, never skipped for a copy already there)
const repairAgain = (where, platform = process.platform) => `install ch-local again to repair it (\`${chLocal(where, 'install', platform)}\`)`;

// Every module whose settings a terminal adjusts: Map(name -> {own, dir,
// tree?, from?}) -- the record's, from its active version in the store,
// then the user's own, from its copy (a pack module of its name keeps it).
// An own.json that can't be read adds none of them.
// (ownProblem on the map: why own.json could not be read, said where a
// name is not found -- never taken for "no own module": the medium on
// B-own-settings, 5)
function modulesOf(where, record) {
  const out = new Map();
  for (const [m, e] of Object.entries((record && record.modules) || {})) out.set(m, {own: false, dir: versionDir(where, m, e.version)});
  let own = null;
  try { own = require('./own-record').readOwnRecord(where); } catch (err) { own = null; out.ownProblem = err.message; }
  if (own != null) for (const [m, e] of Object.entries(own.modules)) if (!out.has(m)) out.set(m, {own: true, dir: copyDir(where, m, e.tree), tree: e.tree, from: e.from});
  return out;
}
const ownProblemText = (mods) => (mods.ownProblem != null ? ` (your own modules could not be read (${mods.ownProblem}))` : '');
// the stored names of one module's settings: module.<module>.<setting>, the
// setting names (one rule for reset, add-module and remove-module)
const storedNamesOf = (kept, module) => {
  const prefix = `module.${module}.`;
  return Object.keys(kept || {}).filter((n) => n.startsWith(prefix) && !n.slice(prefix.length).includes('.'));
};

// An installed module by its package name or the short name one installed
// module has. -> package name; throws SETTING_UNKNOWN.
// (an exact installed full name wins over another module's same short name;
// exact: the module.<full name> form, which never takes a short name -- the
// reviewer on #116)
// more: names that count beside the installed ones, for enabled.<name> only (enabledModule)
function moduleNamed(record, given, where, mods = modulesOf(where, record), {exact = false, more = null} = {}) {
  const names = [...new Set([...mods.keys(), ...(more || [])])];
  if (names.includes(given)) return given;
  const byShort = exact ? [] : names.filter((n) => short(n) === given);
  const ambiguous = (list) => refuse('SETTING_AMBIGUOUS', `more than one ${more != null ? '' : 'installed '}module is named ${given}: ${list.join(', ')}; give the full name${more != null ? '; nothing was changed' : ''}`);
  if (byShort.length > 1) throw ambiguous(byShort);
  if (byShort.length === 1) return byShort[0];
  throw refuse('SETTING_UNKNOWN', `no installed module is named ${given}${ownProblemText(mods)}; \`${chLocal(where, 'settings modules')}\` lists them`);
}

// The main module of each pack that isn't installed but can be turned off: the packs of the running release's pins and
// the ones this home holds back (a rollback's). -> Map(pack name -> package name)
function otherPacks(record, release) {
  const {packModuleName} = require('./packs');
  const out = new Map();
  const scenario = (m) => release != null && release.modules != null && Object.prototype.hasOwnProperty.call(release.modules, m) && release.modules[m].role === 'scenario';
  const add = (pack, modules) => {
    const named = packModuleName(pack);
    const main = modules.includes(named) ? named : modules.find(scenario);
    if (main != null) out.set(pack, main);
  };
  for (const [pack, p] of Object.entries((release && release.packs) || {})) add(pack, p.modules);
  for (const [pack, p] of Object.entries((record && record.held) || {})) if (!out.has(pack)) add(pack, Object.keys(p.modules));
  return out;
}

// The module that enabled.<given> means, set to on or off: an installed one, one's own included, or the main module of a
// pack otherPacks lists, by its full or its short name. release: the running release's pins (lib/packs.js releaseOf).
// -> {module: its full name, unchecked?: why it could not be checked}. Throws SETTING_AMBIGUOUS or SETTING_UNKNOWN.
// Where what is installed can't be read, off by a full name is still taken (a tightening is never refused), and nothing else
// that name could not be checked for.
function enabledModule(where, given, on, release) {
  const {packScenario, holds} = require('./packs');
  let record = null;
  let problem = null;
  let unread = false;
  try { record = readModulesRecord(where); } catch (err) { problem = err.reason || err.message; unread = true; }
  const mods = modulesOf(where, record);
  if (problem == null && mods.ownProblem != null) problem = mods.ownProblem;
  const packs = otherPacks(record, release);
  let module = null;
  try { module = moduleNamed(record, given, where, mods, {more: packs.values()}); } catch (err) {
    if (err.code !== 'SETTING_UNKNOWN') throw err;
  }
  const command = (m) => chLocal(where, `settings set enabled.${m} ${on ? 'on' : 'off'}`);
  // (a part: refused as one by the caller, whatever else can't be read)
  if (module != null && require('./module-roles').isPart(record, module)) return {module};
  // (an installed module by its full name: there whatever else can't be read; on needs modules.json all the same, which
  // says whether a leftover pack.* holds the module off)
  if (problem != null && ((on && unread) || !(module === given && mods.has(given)))) {
    const why = `what is installed can't be read (${problem})`;
    // (the command named only where it would be taken)
    if (module != null && module !== given && (!on || (!unread && mods.has(module)))) throw refuse('SETTING_UNKNOWN', `${why}: run \`${command(module)}\`; nothing was changed`);
    if (on) throw refuse('SETTING_UNKNOWN', `${why}, so ${given} can't be turned on; nothing was changed`);
    return {module: given, unchecked: why};
  }
  if (module != null) return {module};
  const main = record != null && holds(record.packs, given) ? packScenario(record, given) : packs.get(given);
  if (main != null) throw refuse('SETTING_UNKNOWN', `${given} is a pack, not a module: run \`${command(main)}\`; nothing was changed`);
  throw refuse('SETTING_UNKNOWN', `no module that can be turned on or off is named ${given}; \`${chLocal(where, 'status')}\` shows the installed ones; nothing was changed`);
}

// The enabled.<name> entries in the file that name no installed module: kept, never applied, said by `settings get` and
// `status`. None where what is installed can't be read. -> [line]
function deadSwitches(where) {
  const {values, order} = settingsLib.readSettings(where);
  let record = null;
  try { record = readModulesRecord(where); } catch (err) { return []; }
  const mods = modulesOf(where, record);
  if (mods.ownProblem != null) return [];
  const {isPart} = require('./module-roles');
  const switched = [...mods.keys()].filter((m) => !isPart(record, m));
  return order.filter((name) => Object.prototype.hasOwnProperty.call(values, name)).flatMap((name) => {
    const given = settingsLib.enabledName(name);
    if (given == null || mods.has(given)) return [];
    const full = switched.filter((m) => short(m) === given);
    if (full.length !== 1) return [`${name} has no effect while no installed module has this name`];
    const off = values[name] === false && settingsLib.isOn({values}, record, full[0]) ? `. To turn it off, run \`${chLocal(where, `settings set enabled.${full[0]} off`)}\`` : '';
    return [`${name} has no effect: the module's full name is ${full[0]}${off}`];
  });
}

// "<m>.<setting>", "module.<package>.<setting>" or "<package>.<setting>":
// -> {module, setting, stored}. The last dot splits it.
function resolve(record, name, where, mods = modulesOf(where, record)) {
  const bare = String(name).replace(/^module\./, '');
  const dot = bare.lastIndexOf('.');
  if (dot <= 0 || dot === bare.length - 1) throw refuse('SETTING_UNKNOWN', `${name} is not <module>.<setting>; \`${chLocal(where, 'settings modules')}\` lists them`);
  const module = moduleNamed(record, bare.slice(0, dot), where, mods, {exact: /^module\./.test(String(name))});
  const setting = bare.slice(dot + 1);
  return {module, setting, stored: `module.${module}.${setting}`};
}

// The module's declared settings, from its active version's package.json in
// the store: -> {settings: map name -> declaration, net} (settings null
// when it declares none).
function declarationOf(where, record, module, reader, mods = modulesOf(where, record)) {
  const at = mods.get(module);
  // (gone meanwhile: a remove-module beside this command -- the medium, 6)
  if (at == null) throw refuse('SETTING_UNKNOWN', `no installed module is named ${short(module)}${ownProblemText(mods)}; nothing was changed`);
  let pkg;
  if (at.own) {
    // an own module's declaration: the package.json bytes hashed with its
    // whole copy, only while it still hashes to the user's yes (the
    // medium on B-own-settings, 3)
    const bytes = readIntact(where, module, at.tree, 'package.json');
    try { pkg = bytes != null ? JSON.parse(bytes.toString('utf8')) : null; } catch (err) { pkg = null; }
    if (pkg == null) throw refuse('SETTING_UNKNOWN', `${short(module)}'s files changed since you added it: run \`${chLocal(where, `add-module ${folderArg(at.from)}`)}\` again; nothing was changed`);
  } else {
    try { pkg = JSON.parse(fs.readFileSync(path.join(at.dir, 'package.json'), 'utf8')); } catch (err) {
      throw refuse('SETTING_UNKNOWN', `${short(module)}'s files are missing from the module store; run \`${chLocal(where, 'install')}\` again; nothing was changed`);
    }
  }
  const parsed = reader.parseDeclaration(pkg);
  if (parsed.problems != null && parsed.problems.length > 0) {
    throw refuse('SETTING_UNKNOWN', `${short(module)}'s settings declaration cannot be read (${parsed.problems[0].message}); nothing was changed`);
  }
  const perms = pkg.countinghouse != null && pkg.countinghouse.permissions != null ? pkg.countinghouse.permissions : {};
  return {settings: parsed.settings, net: Array.isArray(perms.net) ? perms.net : null};
}

// A raw terminal value in the declared type's form.
function typed(decl, raw) {
  if (decl.type === 'boolean') return raw === 'true' || raw === 'on' ? true : raw === 'false' || raw === 'off' ? false : raw;
  if (decl.type === 'integer' || decl.type === 'number') return /^-?\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : raw;
  return raw;
}
// what a declaration allows, said (never a value)
function allowedOf(decl) {
  if (decl.type === 'enum') return decl.values.join(' or ');
  if (decl.type === 'boolean') return 'true or false';
  if (decl.type === 'integer' || decl.type === 'number') return `${decl.type === 'integer' ? 'a whole number' : 'a number'}${decl.min != null ? ` from ${decl.min}` : ''}${decl.max != null ? ` to ${decl.max}` : ''}`;
  if (decl.format === 'repo') return 'owner/name';
  return decl.format != null ? `a ${decl.format}` : `text of at most ${decl.maxLength} characters`;
}
const shownValue = (v) => (v === true ? 'on' : v === false ? 'off' : v === undefined ? '(not set)' : String(v));

// The operator's rule for one setting (section 8 moduleSettings): {fixed} |
// {confirm} | {conversation: false} | null, read with the installed
// runtime's own moduleSettingRule (lib/ceiling.js). A ceiling that cannot
// be trusted fails closed, as ch-local's own settings do: its rules are not
// known, so no module setting is changed under it (the Reviewer's high
// review of #90, 2). Throws SETTING_CEILING_UNTRUSTED.
// (the ceiling read once: -> (module, setting) -> rule)
function rulesFor(where, io) {
  const ceiling = require('./ceiling');
  const c = ceiling.ceilingFor(where, {platform: io.platform || process.platform, env: io.env});
  if (c.state === 'untrusted') throw refuse('SETTING_CEILING_UNTRUSTED', `${ceiling.untrustedWhy(c)}, so no module setting is changed; nothing was changed`);
  return (module, setting) => ceiling.moduleSettingRule(where, c, module, setting);
}
const ceilingRule = (where, io, module, setting) => rulesFor(where, io)(module, setting);

// What a set would do, before the lock (to ask first): -> {stored, module,
// setting, decl, old, next, confirm}; throws SETTING_*.
function planModuleSetting(where, io, name, raw) {
  const reader = runtimeReader(where);
  if (reader == null) throw refuse('SETTING_NO_READER', noReader(where, {platform: io.platform || process.platform, release: io.release, env: io.env}));
  const record = readModulesRecord(where);
  if (record == null) throw refuse('SETTING_UNKNOWN', `nothing is installed; run ${hintCommand(where, 'install --pack <name>')} first; nothing was changed`);
  const mods = modulesOf(where, record);
  const r = resolve(record, name, where, mods);
  const {settings, net} = declarationOf(where, record, r.module, reader, mods);
  const decl = settings != null ? settings[r.setting] : null;
  if (decl == null) {
    const names = settings != null ? Object.keys(settings) : [];
    throw refuse('SETTING_UNKNOWN', `${short(r.module)} declares no setting ${r.setting}${names.length > 0 ? `; it declares ${names.join(', ')}` : ''}; nothing was changed`);
  }
  const rule = ceilingRule(where, io, r.module, r.setting);
  if (rule != null && Object.prototype.hasOwnProperty.call(rule, 'fixed')) {
    throw refuse('SETTING_FORBIDDEN_BY_CEILING', `${r.setting} for ${short(r.module)} is fixed by this machine's operator ceiling; nothing was changed`);
  }
  const checked = reader.checkValue(decl, typed(decl, raw), {net});
  if (checked.ok !== true) throw refuse(checked.code || 'SETTING_OUT_OF_BOUNDS', `${checked.reason}; nothing was changed`);
  const read = settingsLib.readSettings(where);
  if (read.error != null) throw refuse('SETTINGS_UNREADABLE', `${read.error}; fix or remove it first; nothing was changed`);
  const has = Object.prototype.hasOwnProperty.call(read.kept, r.stored);
  return {...r, decl, old: has ? read.kept[r.stored] : decl.default, stored0: has ? read.kept[r.stored] : undefined,
    next: checked.value, confirm: decl.confirm === true || (rule != null && rule.confirm === true)};
}

// ch-local settings set <m>.<setting> [<value>] -> exit code
async function setModuleSetting(where, io, name, raw) {
  const fail = (code, message) => { io.stderr.write(`ch-local: ${message}\n`); return code; };
  const say = (s) => io.stdout.write(`${s}\n`);
  try {
    if (raw === undefined) {
      // no value: asked at a terminal (what is allowed shown first)
      const reader = runtimeReader(where);
      if (reader == null) return fail(2, noReader(where, {platform: io.platform || process.platform, release: io.release, env: io.env}));
      const record = readModulesRecord(where);
      const mods = modulesOf(where, record);
      const r = resolve(record, name, where, mods);
      const {settings} = declarationOf(where, record, r.module, reader, mods);
      const decl = settings != null ? settings[r.setting] : null;
      if (decl == null) return fail(2, `${short(r.module)} declares no setting ${r.setting}; nothing was changed`);
      // the ceiling before anything is asked: a fixed or untrusted one
      // refuses at once (the medium on the high round, 7)
      const rule = ceilingRule(where, io, r.module, r.setting);
      if (rule != null && Object.prototype.hasOwnProperty.call(rule, 'fixed')) return fail(2, `${r.setting} for ${short(r.module)} is fixed by this machine's operator ceiling; nothing was changed`);
      if (io.interactive !== true || typeof io.ask !== 'function') return fail(2, `${r.setting} for ${short(r.module)} needs a value: give the value, or run it at a terminal to be asked; nothing was changed`);
      raw = String(await io.ask(require('./locale').forIo(io, {where}).say('stderr')('ask.moduleValue', {setting: r.setting, module: short(r.module), allowed: allowedOf(decl)}))).trim();
    }
    const plan = planModuleSetting(where, io, name, raw);
    if (plan.confirm) {
      if (io.interactive !== true || typeof io.ask !== 'function') return fail(2, `${plan.setting} for ${short(plan.module)} is confirmed at a terminal: run \`${chLocal(where, `settings set ${name} ${require('./command-line').valueArg(raw, io.platform || process.platform)}`, io.platform || process.platform)}\` in one; nothing was changed`);
      const answer = String(await io.ask(require('./locale').forIo(io, {where}).say('stderr')('ask.moduleChange', {setting: plan.setting, module: short(plan.module), from: JSON.stringify(plan.old) || {id: 'value.unset'}, to: JSON.stringify(plan.next)}))).trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') return fail(1, `${plan.setting} for ${short(plan.module)} was not changed`);
    }
    settingsLib.writeModuleValues(where, {[plan.stored]: plan.next}, {by: 'cli', expect: {[plan.stored]: plan.stored0}, inEffect: {[plan.stored]: plan.old}});
    say(`${short(plan.module)}.${plan.setting}: ${shownValue(plan.old)} -> ${shownValue(plan.next)}; a running client applies it now, and the next load otherwise`);
    return 0;
  } catch (err) {
    if (err.code === 'SETTINGS_BUSY' || err.code === 'SETTINGS_UNREADABLE' || err.code === 'SETTINGS_CHANGED') return fail(1, err.message);
    if (typeof err.code === 'string' && err.code.startsWith('SETTING')) return fail(2, err.message);
    throw err;
  }
}

// Each setting one of `modules` declares `required: true` that has no
// value in effect, in their order: {module, name, decl, named, command}
// (named: the module's name as a command takes it, its short name, or its
// full one when another installed module has the same short name; command:
// the `settings set` that sets it). In effect is the runtime's own rule,
// through the installed runtime's reader (effective, unsetRequired,
// fixedOf), with what a start gives the runtime: the stored module values,
// the operator's ceiling (its fixed values for the module, every one, as
// the runtime takes them) and the net a start grants (none under enforce,
// which a start runs with no module policy; the declared one under audit).
// So a valid default is a value; a stored empty text, or a value the module
// doesn't accept, is none. A required setting the ceiling fixes to no value
// is listed in `fixedNone`, never as one to set; values the runtime refuses
// whole (a fixed value the module doesn't accept or doesn't declare, a
// ceiling that can't be trusted) in `refused`, with why. What couldn't be
// checked is never taken for "none unset" (fail closed): `unchecked` holds
// each module whose settings couldn't be read, with why (one declaring
// settings when the installed countinghouse has no reader for them; a
// declaration or a ceiling that can't be read), and {problem} answers when
// the record or the settings file can't be read. A module that declares no
// settings needs no reader. `trusted` false: a ceiling that can't be
// trusted, under which no setting is changed (askRequired names, never
// asks).
function requiredUnset(where, io, modules) {
  const platform = io.platform || process.platform;
  const found = runtimeReader(where);
  // (a reader older than the effective values: none, here)
  const reader = found != null && ['effective', 'unsetRequired', 'fixedOf'].every((f) => typeof found[f] === 'function') ? found : null;
  let record;
  try { record = readModulesRecord(where); } catch (e) { return {problem: 'the install record can\'t be read'}; }
  if (record == null) return {problem: 'no install record'};
  const mods = modulesOf(where, record);
  const read = settingsLib.readSettings(where);
  if (read.error != null) return {problem: read.error};
  const kept = read.kept || {};
  // the ceiling as the runtime reads it, once: null when it can't be read
  const ceilingLib = require('./ceiling');
  let ceiling = null;
  let ceilingWhy = null;
  try { ceiling = ceilingLib.ceilingFor(where, {platform, env: io.env}); } catch (e) { ceiling = null; ceilingWhy = 'the operator\'s ceiling can\'t be read'; }
  const untrusted = ceiling != null && ceiling.state === 'untrusted';
  // the net a start grants: none under enforce, the declared one under audit -- the moduleSandbox a start runs with,
  // its settings as a start takes them (lib/packs-command.js statusSettings: an outside loosening the ceiling forbids
  // undone, what the ceiling bounds bounded), or audit where enforce can't run. A start that can't take them: none
  let taken = null;
  if (ceiling != null && !untrusted) {
    try { taken = require('./packs-command').statusSettings(where, ceiling); } catch (e) { taken = {problem: 'the settings a start would take can\'t be read'}; }
    if (taken.problem != null) return {problem: taken.problem};
  }
  const enforce = require('./sandbox-support').enforceAvailable(where, platform) && settingsLib.valueOf(taken != null ? taken.settings : read, 'moduleSandbox') !== 'audit';
  const named = (m) => ([...mods.keys()].filter((n) => short(n) === short(m)).length > 1 ? m : short(m));
  // (with no reader: whether a module declares any setting, from its manifest alone, as the runtime's parser reads it:
  // a missing settings, or an empty object, is none; anything else is a declaration it would check)
  const DECLARES = {};
  const noReaderWhy = () => {
    const open = require('./home').openHomeLine(where.home);
    return open != null ? open : `the installed countinghouse can't check a module's settings, so nothing is known about them; ${repairAgain(where, platform)}`;
  };
  const isPlain = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
  const presence = {parseDeclaration: (pkg) => {
    const ch = isPlain(pkg) && isPlain(pkg.countinghouse) ? pkg.countinghouse : null;
    const none = ch == null || !Object.prototype.hasOwnProperty.call(ch, 'settings') || ch.settings === undefined || (isPlain(ch.settings) && Object.keys(ch.settings).length === 0);
    return {settings: none ? null : DECLARES};
  }};
  const out = [];
  out.unchecked = [];
  out.fixedNone = [];
  out.refused = [];
  for (const m of [...new Set(modules)]) {
    if (!mods.has(m)) continue;
    let declared;
    try { declared = declarationOf(where, record, m, reader != null ? reader : presence, mods); } catch (e) {
      out.unchecked.push({module: m, why: String(e.message).replace(/; nothing was changed$/, '')});
      continue;
    }
    const decl = declared.settings;
    if (decl == null) continue;
    if (decl === DECLARES) { out.unchecked.push({module: m, why: noReaderWhy()}); continue; }
    if (ceilingWhy != null) { out.unchecked.push({module: m, why: ceilingWhy}); continue; }
    // (the runtime refuses a module that declares settings under a ceiling it can't trust: said; the settings still
    // listed without the ceiling, for askRequired to name)
    if (untrusted) out.refused.push({module: m, named: named(m), why: ceilingLib.untrustedWhy(ceiling)});
    const stored = Object.create(null);
    for (const name of Object.keys(decl)) if (kept[`module.${m}.${name}`] !== undefined) stored[name] = kept[`module.${m}.${name}`];
    let fixed = null;
    let e = null;
    try {
      fixed = untrusted ? null : reader.fixedOf(ceiling, m);
      const net = enforce ? [] : (Array.isArray(declared.net) ? declared.net.map((x) => ({host: x != null ? x.host : undefined, ports: x != null ? x.ports : undefined})) : []);
      e = reader.effective(decl, stored, {net, fixed, module: m});
    } catch (err) { e = null; }
    if (e == null) { out.unchecked.push({module: m, why: `${named(m)}'s settings can't be checked`}); continue; }
    if (e.values == null) { out.refused.push({module: m, named: named(m), why: terminalText(String(e.refused), 200)}); continue; }
    let unset;
    try { unset = reader.unsetRequired(decl, e.values); } catch (err) { unset = null; }
    if (!Array.isArray(unset)) { out.unchecked.push({module: m, why: `${named(m)}'s settings can't be checked`}); continue; }
    for (const name of unset) {
      // (fixed by the operator: not the user's to set)
      if (fixed != null && Object.prototype.hasOwnProperty.call(fixed, name)) { out.fixedNone.push({module: m, name, named: named(m)}); continue; }
      out.push({module: m, name, decl: decl[name], named: named(m), command: chLocal(where, `settings set ${named(m)}.${name}`, platform)});
    }
  }
  out.trusted = !untrusted && ceilingWhy == null;
  return out;
}

// At setup, after the keys: each setting one of `modules` declares
// `required: true` with no value stored (requiredUnset), asked at a terminal
// through setModuleSetting (the runtime's reader checks it; a confirmed
// setting still asks), named off one with the command that sets it. Under a
// ceiling not trusted (no module setting can be changed) each is named.
// Never fails the setup: a set that throws is said as one not set.
async function askRequired(io, modules) {
  const say = (text) => io.stderr.write(`${text}\n`);
  const where = require('./home').layout(io.env, io.homedir);
  // (askRequired says nothing of what couldn't be checked, as before: status says it)
  const unset = requiredUnset(where, io, modules);
  if (!Array.isArray(unset)) return;
  const atTerminal = unset.trusted && io.interactive === true && typeof io.ask === 'function';
  for (const {module: m, name, decl: d, named, command} of unset) {
    if (!atTerminal) { say(`${named} needs ${name}: in your own terminal run \`${command}\``); continue; }
    if (d.description != null) say(`${named}'s ${name}: ${terminalText(d.description, 400)}`);
    let code = 1;
    try {
      const raw = String(await io.ask(require('./locale').forIo(io, {where}).say('stderr')('ask.moduleValue', {setting: name, module: named, allowed: allowedOf(d)}))).trim();
      if (raw !== '') code = await setModuleSetting(where, io, `${m}.${name}`, raw);
    } catch (e) { code = 1; }
    if (code !== 0) say(`${name} for ${named} is not set; set it later in your own terminal with \`${command}\``);
  }
}

// ch-local settings reset <m>[.<setting>] -> exit code: the stored values
// removed (each back to its default), recorded; other names kept.
function resetModuleSetting(where, io, target) {
  const fail = (code, message) => { io.stderr.write(`ch-local: ${message}\n`); return code; };
  try {
    const record = readModulesRecord(where);
    if (record == null) return fail(2, 'nothing is installed; nothing was changed');
    const read = settingsLib.readSettings(where);
    if (read.error != null) return fail(1, `${read.error}; fix or remove it first; nothing was changed`);
    const mods = modulesOf(where, record);
    // module.<full name>: that exact name, never a short one
    const explicit = /^module\./.test(String(target));
    const bareTarget = String(target).replace(/^module\./, '');
    let module = null;
    let setting = null;
    if (mods.has(bareTarget)) {
      // an installed module by its exact full name
      module = bareTarget;
    } else if (storedNamesOf(read.kept, bareTarget).length > 0) {
      // a module no longer installed -- an own module removed, its settings
      // kept and said so -- by its full name (the medium on B-own-settings,
      // 1); never when an installed module's short name is the same name:
      // ambiguous, so the advice never resets another's (the reviewer on #116)
      const shorts = explicit ? [] : [...mods.keys()].filter((n) => short(n) === bareTarget);
      if (shorts.length > 0) return fail(2, `${bareTarget} names more than one module: ${bareTarget} (no longer installed; its settings stored) and ${shorts.join(', ')}; give module.<full name>; nothing was changed`);
      module = bareTarget;
    } else if (!explicit) {
      try { module = moduleNamed(record, bareTarget, where, mods); } catch (err) {
        // two installed modules share that short name: said as it is (the
        // Reviewer's high review of #90, 7), never taken for <m>.<setting>
        if (err.code === 'SETTING_AMBIGUOUS') return fail(2, `${err.message}; nothing was changed`);
      }
    }
    if (module == null) {
      const r = resolve(record, target, where, mods);
      module = r.module;
      setting = r.setting;
    }
    const prefix = `module.${module}.`;
    const names = setting != null ? Object.keys(read.kept).filter((n) => n === `${prefix}${setting}`) : storedNamesOf(read.kept, module);
    // a setting the operator's ceiling fixes is never changed, by a reset
    // either (the medium on L3, 8)
    const rules = rulesFor(where, io);
    const fixed = names.map((n) => n.slice(prefix.length)).filter((s) => { const rule = rules(module, s); return rule != null && Object.prototype.hasOwnProperty.call(rule, 'fixed'); });
    if (fixed.length > 0) return fail(2, `${fixed.join(', ')} for ${short(module)} ${fixed.length === 1 ? 'is' : 'are'} fixed by this machine's operator ceiling; nothing was changed`);
    const done = settingsLib.writeModuleValues(where, Object.fromEntries(names.map((n) => [n, settingsLib.REMOVE])), {by: 'cli', change: 'reset'});
    io.stdout.write(done.changed.length === 0 ? 'nothing to reset\n'
      : `${done.changed.length} setting${done.changed.length === 1 ? '' : 's'} of ${short(module)} back to the default; a running client applies it now, and the next load otherwise\n`);
    return 0;
  } catch (err) {
    if (typeof err.code === 'string' && (err.code.startsWith('SETTING') || err.code.startsWith('SETTINGS'))) return fail(2, err.message);
    throw err;
  }
}

// The modules <m> calls, each once, by name: its declared calls
// (countinghouse.calls, each by its callee's device name) and theirs in
// turn, as the runtime walks them (lib/availability.js target: a pack
// module's calls find only pack modules; one whose files are missing by its
// short name, so its own line says why). A withdrawn module never loads; an
// own module is read only from a copy that still hashes to the user's yes,
// and one whose device name a pack module holds is never walked.
function calledBy(record, mods, m, where) {
  const {callsOf, friendlyOf} = require('./availability');
  const withdrawn = new Set(Array.isArray(record.withdrawn) ? record.withdrawn : []);
  const json = (n, rel) => {
    const e = mods.get(n);
    try {
      if (!e.own) return JSON.parse(fs.readFileSync(path.join(e.dir, rel), 'utf8'));
      const bytes = readIntact(where, n, e.tree, rel);
      return bytes != null ? JSON.parse(bytes.toString('utf8')) : null;
    } catch (err) { return null; }
  };
  const deviceOf = new Map();
  for (const [n, e] of mods) {
    const api = e.own ? json(n, 'api.json') : null;
    const f = e.own ? (api != null && api.device != null && typeof api.device.friendlyName === 'string' ? api.device.friendlyName : null) : friendlyOf(e.dir);
    deviceOf.set(n, f);
  }
  // (the packs' modules first, then the own ones: a pack module keeps its device name)
  const byDevice = new Map();
  for (const [n, f] of deviceOf) if (typeof f === 'string' && !byDevice.has(f)) byDevice.set(f, n);
  const byShort = new Map();
  for (const [n, e] of mods) if (!e.own && deviceOf.get(n) == null && !byShort.has(short(n))) byShort.set(short(n), n);
  const target = (c, from) => {
    const t = byDevice.get(c);
    if (t != null && (mods.get(from).own || !mods.get(t).own)) return t;
    return byShort.has(c) ? byShort.get(c) : null;
  };
  const seen = new Set([m]);
  const walk = (from) => {
    // (an own module shadowed by a pack module's device name never loads)
    if (mods.get(from).own && byDevice.get(deviceOf.get(from)) !== from) return;
    for (const c of callsOf(json(from, 'package.json'))) {
      const t = target(c, from);
      if (t == null || seen.has(t) || withdrawn.has(t)) continue;
      seen.add(t);
      walk(t);
    }
  };
  walk(m);
  seen.delete(m);
  return [...seen].sort();
}

// ch-local settings modules [<m>] -> exit code: every installed module's
// declared settings (loaded or not), one line each; with <m>, its
// descriptions too, and the settings of the modules it calls after its own,
// each under its own name, as the runtime's SETTING_REQUIRED for a part's
// setting names the module whose tool was called.
function listModuleSettings(where, io, given = null) {
  const say = (s) => io.stdout.write(`${s}\n`);
  const reader = runtimeReader(where);
  if (reader == null) { io.stderr.write(`ch-local: ${noReader(where, {platform: io.platform || process.platform, changes: false, release: io.release, env: io.env})}\n`); return 2; }
  const record = readModulesRecord(where);
  if (record == null) { say('nothing is installed'); return 0; }
  const mods = modulesOf(where, record);
  if (mods.ownProblem != null) io.stderr.write(`ch-local: your own modules could not be read (${mods.ownProblem}); they are not listed\n`);
  let only = null;
  try { only = given != null ? moduleNamed(record, given, where, mods) : null; } catch (err) { io.stderr.write(`ch-local: ${err.message}\n`); return 2; }
  const read = settingsLib.readSettings(where);
  // a file that is not valid is said, never listed as defaults (as
  // `settings get` does: the Reviewer's high review of #90, 6)
  if (read.error != null) { io.stderr.write(`ch-local: ${read.error}; ch-local start refuses to start until it is fixed\n`); return 1; }
  const kept = read.kept || {};
  const calls = only != null ? calledBy(record, mods, only, where) : [];
  const shown = only != null ? [only, ...calls] : [...mods.keys()].sort();
  // a module's name as a command takes it: its short name, or its full one
  // when another installed module has the same short name
  const shorts = new Map();
  for (const n of mods.keys()) shorts.set(short(n), (shorts.get(short(n)) || 0) + 1);
  const named = (m) => (shorts.get(short(m)) > 1 ? m : short(m));
  let any = false;
  let unread = false;
  for (const m of shown) {
    let decl;
    try { decl = declarationOf(where, record, m, reader, mods).settings; } catch (err) { unread = true; say(`${named(m)}: ${err.message.replace(/; nothing was changed$/, '')}`); continue; }
    if (decl == null) continue;
    for (const [name, d] of Object.entries(decl)) {
      any = true;
      const stored = kept[`module.${m}.${name}`];
      const value = stored !== undefined ? stored : d.default;
      // (a module's own words, as a terminal shows them: nothing that moves
      // the cursor -- the medium on B-own-settings, 2)
      const parts = [d.title != null ? terminalText(d.title, 120) : null, d.default !== undefined ? `default ${terminalText(shownValue(d.default), 120)}` : null, terminalText(allowedOf(d), 240), d.confirm === true ? 'asks before a change' : null].filter((x) => x != null);
      say(`${named(m)}.${terminalText(name, 120)} = ${terminalText(shownValue(value), 120)}  (${parts.join('; ')})`);
      if (only != null && d.description != null) say(`    ${terminalText(d.description, 400)}`);
    }
  }
  // (none said only when every declaration was read)
  if (!any && !unread) say(only == null ? 'no installed module declares a setting' : calls.length > 0 ? `${named(only)} and the modules it calls declare no settings` : `${named(only)} declares no settings`);
  return 0;
}

// Whether a name is a module's setting (not one of ch-local's own, an
// enabled.* or a pack.*): what the settings command routes here.
const isModuleName = (name) => settingsLib.entryOf(name) == null && /\./.test(String(name)) && !/^(enabled|pack)\./.test(String(name));

module.exports = {storedNamesOf, enabledModule, deadSwitches, setModuleSetting, askRequired, requiredUnset, resetModuleSetting, listModuleSettings, planModuleSetting, isModuleName, runtimeReader, resolve, resetForTests: () => { cached = null; }};
