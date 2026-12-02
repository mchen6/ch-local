'use strict';
// Before every dialog (countinghouse part 3 P2, Task 4; plan
// docs/superpowers/plans/2026-11-14-part3-p2-elicitation.md in countinghouse):
// may the client be asked to confirm a loosening? The runtime asks start
// (control may-elicit); start answers from the client's own configuration.
//
// The scan follows Claude Code 2.1.323's known parsing (its front matter,
// its sources), and 2.1.333's for which plugin files can carry a hook (a
// skill file, below); drift in a later version is covered by the
// exact-version tested list and the automated re-test's surface diff, not by
// this file.
//
// MCP elicitation is not proof of a person: a client's own configuration can
// answer a dialog for the user. For Claude Code that is any Elicitation or
// ElicitationResult hook (whatever its matcher: start cannot know the name
// the user gave this server), a plugin a project brings, or an installed
// plugin's hook. So the answer is yes only when none is found in any source
// below, the session says it is an interactive CLI one, and its project
// directory is known. Anything that cannot be read is no.
//
// A list of sources is fail-open by nature: the next Claude Code version may
// read one more. So what start does not know is no too: a flag on the
// client's command line that is not on SAFE_FLAGS (known not to touch hooks
// or plugins), and a CLAUDE_CODE_* variable naming a plugin, settings, hook,
// managed or policy source that the scan does not handle. And the runtime's
// tested-client list (countinghouse lib/elicitation-clients.json) names
// exact tested version ranges, so a new version gets no form until it is
// re-tested (automatically: lib/client-conditions-fixtures.js holds that
// harness's fixtures, one per source).
//
// A relative --settings, --plugin-dir or --add-dir (the client's own
// directory is not known for certain) is unreadable: no dialog. A plugin
// developer running Claude Code with one uses the terminal command instead.
//
// The entrypoint gate is a hint for honest unattended hosts only: a session
// nested under a shell inherits 'cli'. That residual is documented (the
// plan's Q1: "this start only" is one runtime process).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');

const MAX_BYTES = 1024 * 1024;
const MAX_PLUGINS = 2000;
const MAX_TEXT_FILES = 2000;
// One scan's time: past it the answer is no, said apart ("client settings took too long to check"), where nothing else
// was unreadable. The folder and file bounds cap what is
// read, not how long it takes (a link to a large or slow tree), and a scan runs at start and on every ask,
// synchronously. It is checked between the reads that grow with what is installed (each plugin, each entry of a folder
// listed or swept, each markdown file read), all of them together; the few fixed settings files are not. It
// can't interrupt one read that blocks (a stalled network mount). Being time, it depends on the machine: a plugin near
// the folder bounds can answer no on a cold or loaded machine and may elicit on a warm one. Such a no is
// never latched, so the next ask scans again.
const SCAN_BUDGET_MS = 1500;
const monotonic = () => Number(process.hrtime.bigint() / 1000000n);
// (a scan's shared count: the files read so far, and its clock and deadline)
function spend(count, at) {
  if (count.clock() > count.deadline) throw new TooLate(at);
}
// Whether any of files mentions an event, each read in the scan's time
function anyMentions(files, count) {
  for (const f of files) { spend(count, f); if (mdMentions(f)) return true; }
  return false;
}
const EVENTS = ['Elicitation', 'ElicitationResult'];
const CLAUDE_CODE = 'claude-code';
// the hits, in the order they are said; each holds for the whole start
const HITS = Object.freeze(['client hook present', 'project plugin or marketplace', 'plugin hook present']);
const UNREADABLE = 'client settings unreadable';
// (the scan past its time, with nothing else unreadable: said apart, as a check that couldn't be made in time)
const TOO_LATE = 'client settings took too long to check';
// every reason a verdict of no can carry: a closed set, so a why that leaves
// this process (the conditions line) is never free text
const REASONS = Object.freeze([...HITS, UNREADABLE, TOO_LATE, 'no conditions known', 'not an interactive session', 'project directory unknown']);

const MANAGED = {
  darwin: '/Library/Application Support/ClaudeCode/managed-settings.json',
  linux: '/etc/claude-code/managed-settings.json',
  win32: 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
};
// Other managed sources (said by the reviews of Task 4; checked by the
// re-test): read as JSON when they are JSON; when they are not (a
// configuration profile, a policy key), present is unreadable, so no form.
const MANAGED_JSON_ALSO = {win32: ['C:\\ProgramData\\ClaudeCode\\managed-settings.json']};
const MANAGED_WSL = '/mnt/c/Program Files/ClaudeCode/managed-settings.json';
const MANAGED_PRESENT = {darwin: ['/Library/Managed Preferences/com.anthropic.claudecode.plist']};

// The client's flags known not to add a hook or a plugin. Any other flag
// (one a new version adds) is unreadable. A flag's value is never checked
// here: a token that does not start with '-' is a value or the prompt.
const SAFE_FLAGS = new Set([
  '--resume', '-r', '--continue', '-c', '--model', '--fallback-model', '--verbose', '--debug', '-d', '--mcp-debug',
  '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools',
  '--mcp-config', '--strict-mcp-config', '--append-system-prompt', '--system-prompt', '--session-id', '--fork-session',
  '--ide', '--setting-sources', '--version', '-v', '--help', '-h'
]);
// The flags the scan reads (on any ancestor's command line), and those that
// are unreadable whatever their value.
const SCANNED_FLAGS = {'--settings': 'settings', '--managed-settings': 'settings', '--plugin-dir': 'pluginDirs', '--plugin-dir-no-mcp': 'pluginDirs', '--add-dir': 'addDirs'};
const UNREADABLE_FLAGS = new Set(['--plugin-url']);

// Environment: the plugin sources the scan reads, those it cannot, and the
// rule for any other.
// Names compared in upper case (Windows' environment is case-insensitive).
const ENV_SCANNED = new Set(['CLAUDE_CODE_PLUGIN_CACHE_DIR', 'CLAUDE_CODE_PLUGIN_DIRS', 'CLAUDE_CODE_PLUGIN_SEED_DIR', 'CLAUDE_CONFIG_DIR']);
const ENV_UNREADABLE = new Set(['CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE', 'CLAUDE_CODE_USE_COWORK_PLUGINS']);
// What Claude Code (2.1.326-2.1.330, read in its binary) sets for a plugin's
// own process -- its stdio MCP server, a hook: CLAUDE_PLUGIN_ROOT, the
// plugin's directory, known only when it is one of the plugins the scan
// reads (below); CLAUDE_PLUGIN_DATA, the plugin's data directory
// (<plugins>/data/<id>, only ever handed to the plugin's processes, never
// loaded from). Each by its exact name; any other CLAUDE_PLUGIN_* is still
// unreadable -- CLAUDE_PLUGIN_OPTION_<KEY> among them: set only in a hook's
// environment, so it says this process descends from a hook. In the process environment only: a settings file's env block
// naming them stays unreadable.
const ENV_PLUGIN_OWN = new Set(['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']);
const envRisky = (name) => /^CLAUDE_/.test(String(name).toUpperCase())
  && /(PLUGIN|SETTINGS|HOOK|MANAGED|POLICY|SKILL|MARKETPLACE|MODS|CONFIG_DIR)/.test(String(name).toUpperCase());

class Unreadable extends Error {}
// (past the scan's time: unreadable, said apart)
class TooLate extends Unreadable {}
// (the client's command lines still being read when an answer is due: conditionsService)
const LINES_LATE = Symbol('lines not read in time');

// CLAUDE_PLUGIN_ROOT, a plugin the scan reads: absolute, named by its own
// real path (no link: a manifest's relative hook paths resolve from it), and
// that real path one of the scanned plugins' -> true, or false. Compared as
// the platform's file system compares names: on Windows and macOS without
// case (Claude Code may hand over `c:\…` where the real path says `C:\…`),
// separators made one by resolve; a link, or a Windows short name, differs
// by more than case and is still refused. And the same file (dev and inode,
// as bigints): on a case-sensitive volume (a macOS APFS one) two names that
// differ only by case are two directories
// A plugin root named as the scan can place it: absolute, and its own real path (no link on the way)
function rootShaped(given, platform = process.platform) {
  if (typeof given !== 'string' || !path.isAbsolute(given)) return false;
  const same = (a, b) => ((platform === 'win32' || platform === 'darwin') ? a.toLowerCase() === b.toLowerCase() : a === b);
  try { return same(path.resolve(fs.realpathSync.native(given)), path.resolve(given)); } catch (err) { return false; }
}
function pluginRootScanned(given, plugins, platform = process.platform) {
  if (typeof given !== 'string' || !path.isAbsolute(given)) return false;
  const same = (a, b) => ((platform === 'win32' || platform === 'darwin') ? a.toLowerCase() === b.toLowerCase() : a === b);
  let real;
  try { real = path.resolve(fs.realpathSync.native(given)); } catch (err) { return false; }
  if (!same(real, path.resolve(given))) return false;
  const id = (p) => { try { const st = fs.statSync(p, {bigint: true}); return `${st.dev}:${st.ino}`; } catch (err) { return null; } };
  const mine = id(real);
  if (mine == null) return false;
  for (const d of plugins) {
    let r;
    try { r = path.resolve(fs.realpathSync.native(d)); } catch (err) { continue; }
    // (two kernel real paths, compared as they are, and the same file)
    if (r === real && id(r) === mine) return true;
  }
  return false;
}

// A file's bytes as text: null when it does not exist, or Unreadable.
function readText(file) {
  let st;
  try { st = fs.statSync(file); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw new Unreadable(file);
  }
  if (!st.isFile() || st.size > MAX_BYTES) throw new Unreadable(file);
  try { return fs.readFileSync(file, 'utf8'); } catch (err) { throw new Unreadable(file); }
}

// A JSON file: its value, null when it does not exist, or Unreadable.
function readJson(file) {
  const text = readText(file);
  if (text == null) return null;
  try { return JSON.parse(text); } catch (err) { throw new Unreadable(file); }
}

// A folder's entries, read one at a time (a folder of millions is never read whole first), each in the scan's time
// (count; required), the folder's opening too. A folder not there: none, when absentOk; any other failure: Unreadable.
function* entriesOf(dir, count, absentOk) {
  if (count == null) throw new Error('entriesOf: no count');
  spend(count, dir);
  let d;
  try { d = fs.opendirSync(dir); } catch (err) {
    if (absentOk && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
    throw new Unreadable(dir);
  }
  try {
    for (;;) {
      let e;
      try { e = d.readSync(); } catch (err) { throw new Unreadable(dir); }
      if (e === null) return;
      spend(count, dir);
      yield e;
    }
  } finally {
    try { d.closeSync(); } catch (err) { /* closed already */ }
  }
}
// A folder's files and folders (links followed), one stat each; none when it isn't there
function listBoth(dir, count) {
  const files = [];
  const dirs = [];
  for (const e of entriesOf(dir, count, true)) {
    const p = path.join(dir, e.name);
    let st;
    try { st = fs.statSync(p); } catch (err) { throw new Unreadable(p); }
    if (st.isFile()) files.push(p); else if (st.isDirectory()) dirs.push(p);
  }
  return {files, dirs};
}
// A folder's subfolders, or with files: true its files (links followed): none when it isn't there, or Unreadable (an
// entry that can't be told counts)
function list(dir, {files = false, count} = {}) {
  const both = listBoth(dir, count);
  return files ? both.files : both.dirs;
}

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// A hooks configuration, as a settings file or hooks.json has it ({hooks:
// {Event: [...]}}) or inline ({Event: [...]}): any Elicitation or
// ElicitationResult entry that is not an empty list counts.
function hasElicitationHook(config) {
  for (const o of [config, isObject(config) ? config.hooks : null]) {
    if (!isObject(o)) continue;
    for (const e of EVENTS) {
      if (Object.prototype.hasOwnProperty.call(o, e) && !(Array.isArray(o[e]) && o[e].length === 0)) return true;
    }
  }
  return false;
}

// A settings object's env block naming a source (a project file can set
// one): unreadable.
function envBlockUnreadable(settings) {
  if (!isObject(settings) || settings.env == null) return false;
  if (!isObject(settings.env)) return true;
  return Object.keys(settings.env).some((k) => envRisky(k) || ENV_SCANNED.has(String(k).toUpperCase()) || ENV_UNREADABLE.has(String(k).toUpperCase()));
}

// Markdown a hook may be declared in (skills, agents and commands carry
// hooks in their front matter): any mention of the events counts, unparsed.
// What could spell one without the plain word is unreadable: a NUL or a
// UTF-16 byte-order mark in the file, a YAML escape in its front matter that
// not known to decode to no letter (spellingEscape), a tree past the depth
// limit.
const MD_DEPTH = 8;
// An allowlist, failing closed (the review's ruling): a backslash is read only
// before one of YAML's escapes that decodes to punctuation, white space or a
// control character (\0 \a \b \t, a tab, \n \v \f \r \e, a space, \" \/ \\
// \N \_ \L \P); every other -- \x \u \U (a code point: any letter), a
// backslash before a line break (in a double-quoted scalar, the lines joined:
// "Elic\<newline>itation"), one YAML does not know (whatever a client's parser
// makes of it), and one at the very end -- is unreadable. Pairs are taken left
// to right, so "\\d" (a backslash, then d) is read. Read on the raw text, so
// outside double quotes, where a backslash is itself, it can only refuse more
// (a Windows path in a plain scalar, C:\Users; front matter left open, read to
// the end of the file).
const YAML_TAG = /(^|[\s:?[{,-])![^\s]/m;
const HARMLESS_ESCAPES = new Set(['0', 'a', 'b', 't', '\t', 'n', 'v', 'f', 'r', 'e', ' ', '"', '/', '\\', 'N', '_', 'L', 'P']);
function spellingEscape(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\') continue;
    if (i + 1 >= text.length || !HARMLESS_ESCAPES.has(text[i + 1])) return true;
    i += 1;
  }
  return false;
}
function mdMentions(file) {
  let st;
  try { st = fs.statSync(file); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
    throw new Unreadable(file);
  }
  if (!st.isFile() || st.size > MAX_BYTES) throw new Unreadable(file);
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (err) { throw new Unreadable(file); }
  if (bytes.includes(0) || (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)))) throw new Unreadable(file);
  const text = bytes.toString('utf8');
  if (EVENTS.some((e) => text.includes(e))) return true;
  // front matter as broadly as any parser could take it (2.1.323's is
  // /^---\s*\n([\s\S]*?)---\s*\n?/): after a byte-order mark and leading
  // white space, a '---' opens it, whatever follows on its line, and it runs
  // to the next '---' anywhere, or to the end
  const lead = text.replace(/^\uFEFF/, '').replace(/^\s*/, '');
  if (lead.startsWith('---')) {
    const rest = lead.slice(3);
    const end = rest.indexOf('---');
    const front = end === -1 ? rest : rest.slice(0, end);
    // (a YAML tag where a node starts -- !!binary, !<tag:...> written out, or a named one -- can spell a key with no
    // backslash under a parser that decodes it: never read; a "!!" inside a word, "now!!", is no tag)
    if (spellingEscape(front) || YAML_TAG.test(front)) throw new Unreadable(file);
  }
  return false;
}
// Every *.md under dir, to MD_DEPTH (past it: unreadable, never skipped).
function mdFiles(dir, count, depth = 0) {
  if (depth > MD_DEPTH) throw new Unreadable(dir);
  spend(count, dir);
  const out = [];
  const both = listBoth(dir, count);
  for (const f of both.files) {
    if (!f.toLowerCase().endsWith('.md')) continue;
    count.n += 1;
    if (count.n > MAX_TEXT_FILES) throw new Unreadable(dir);
    out.push(f);
  }
  for (const sub of both.dirs) { if (path.basename(sub) !== '.git') out.push(...mdFiles(sub, count, depth + 1)); }
  return out;
}
// A .claude directory's skills, agents and commands.
function textMentions(dir, count) {
  for (const sub of ['skills', 'agents', 'commands']) {
    if (anyMentions(mdFiles(path.join(dir, sub), count), count)) return true;
  }
  return false;
}

// A plugin's markdown: a hook in front matter is taken only from a skill file -- SKILL.md, read by Claude Code at a
// skills path (the plugin's skills/, plugin.json's, a catalog's, or the plugin's own root when it names none) or one
// folder below, or a skill.md a commands path reaches (checked against Claude Code 2.1.333; a later client that reads
// more could load a hook this doesn't see). A plain command's hooks are refused by the client and a plugin agent's
// ignored. Which paths are skills or commands paths depends on catalogs read from one client version, so the whole
// plugin is swept instead, by names only: every file named skill.md in any case (and, on a volume that folds case, the
// exact name SKILL.md as the kernel matches it), wherever it is, read with mdMentions -- never less than the client
// reads. Folders are followed through links (each real folder once); SKIPPED_DIR is left out, as both of the client's
// loaders leave it out. A skill.md that is neither a file nor a folder (a FIFO, a dangling link) is passed over, as the
// client passes it; a folder that is named so is swept. Past SWEEP_DIRS folders or SWEEP_DEPTH levels, or a folder that
// can't be listed: unreadable.
const SWEEP_DIRS = 20000;
const SWEEP_DEPTH = 64;
const SKIPPED_DIR = '.mcpb-cache';
const SKILL_FILE = /^skill\.md$/i;
// plugin.json's paths of one kind, each inside the plugin (a segment ending in a dot or a space, which Windows strips, is
// refused); anything else is unreadable. Read only to refuse what the sweep can't cover: what is inside, it reaches.
function manifestPaths(manifest, key, dir) {
  if (!isObject(manifest) || manifest[key] == null) return [];
  const list = Array.isArray(manifest[key]) ? manifest[key] : [manifest[key]];
  return list.map((p) => {
    if (typeof p !== 'string' || p === '') throw new Unreadable(dir);
    if (p.split(/[\\/]/).some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg))) throw new Unreadable(p);
    const abs = path.resolve(dir, p);
    const rel = path.relative(dir, abs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Unreadable(abs);
    return abs;
  });
}
// Every skill file in the plugin's tree, as above
function sweepSkills(dir, count) {
  const out = [];
  const seen = new Set();
  let dirs = 0;
  // (not there: gone, not a folder on the way, or a link loop; any other failure to look -- EACCES, EIO -- is unreadable)
  const absent = (err) => err != null && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP');
  const kindOf = (p) => {
    try { const st = fs.statSync(p); return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'; } catch (err) {
      if (absent(err)) return 'none';
      throw new Unreadable(p);
    }
  };
  // (each skill file once, by its real path: a volume that folds case lists skill.md and also opens it as SKILL.md)
  const taken = new Set();
  const take = (f) => {
    let real;
    try { real = fs.realpathSync.native(f); } catch (err) { if (absent(err)) return; throw new Unreadable(f); }
    if (taken.has(real)) return;
    taken.add(real);
    count.n += 1;
    if (count.n > MAX_TEXT_FILES) throw new Unreadable(dir);
    out.push(f);
  };
  const visit = (d, depth) => {
    if (depth > SWEEP_DEPTH) throw new Unreadable(d);
    spend(count, d);
    let real;
    // (the sweep's own root not there: nothing to read, as a plugin folder named but missing has nothing)
    try { real = fs.realpathSync.native(d); } catch (err) { if (depth === 0 && absent(err)) return; throw new Unreadable(d); }
    if (seen.has(real)) return;
    seen.add(real);
    if (++dirs > SWEEP_DIRS) throw new Unreadable(dir);
    const files = new Set();
    for (const e of entriesOf(d, count, false)) {
      if (e.name === SKIPPED_DIR) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { visit(p, depth + 1); continue; }
      if (!e.isSymbolicLink() && !SKILL_FILE.test(e.name)) continue;
      const kind = kindOf(p);
      if (kind === 'dir') visit(p, depth + 1);
      else if (kind === 'file' && SKILL_FILE.test(e.name)) files.add(p);
    }
    // (the exact name, as the kernel matches it: a volume that folds case can open SKILL.md by a name not listed so)
    const exact = path.join(d, 'SKILL.md');
    if (![...files].some((f) => f === exact) && kindOf(exact) === 'file') files.add(exact);
    for (const f of files) take(f);
  };
  visit(dir, 0);
  return out;
}

// One plugin's directory: its hooks/hooks.json, plugin.json's inline hooks,
// every hook file plugin.json lists (one that is missing: unreadable), and
// every skill file in its tree (above).
// A hooks configuration that names hooks modules (`modules`: code a plugin's hooks load, which can take any event,
// Elicitation's included, by what it does, not by a word): what it takes can't be read here, so unreadable
function hooksModules(config) {
  return isObject(config) && config.modules != null && !(Array.isArray(config.modules) && config.modules.length === 0);
}
// A hooks field, as plugin.json or a catalog's entry for the plugin holds it: inline hooks, a file's path relative to the
// plugin, or a list of either -> whether any takes an Elicitation event (a file named but missing: unreadable). Each
// configuration that names a hooks module is noted (seen.modules), never thrown before every hook is read: a hook
// found is the answer, whatever else
function hooksFieldHas(hooks, dir, at, seen) {
  if (hooks == null) return false;
  for (const h of Array.isArray(hooks) ? hooks : [hooks]) {
    const file = typeof h === 'string' ? path.resolve(dir, h) : at;
    const config = typeof h === 'string' ? readJson(file) : h;
    if (config == null) throw new Unreadable(h);
    if (hasElicitationHook(config)) return true;
    if (hooksModules(config) && seen.modules == null) seen.modules = file;
  }
  return false;
}
// entries: the plugin's entries in its marketplace's catalog (each one's hooks the client may take as plugin.json's);
// sweep: false for a skills-dir plugin, whose markdown the .claude scan reads already (its manifest's paths still
// checked: one that leaves it, unreadable). A hooks module anywhere, with no hook found: unreadable
function pluginHasHook(dir, count, {entries = [], sweep = true} = {}) {
  spend(count, dir);
  const seen = {modules: null};
  const hooksFile = path.join(dir, 'hooks', 'hooks.json');
  if (hooksFieldHas(readJson(hooksFile), dir, hooksFile, seen)) return true;
  const manifestFile = path.join(dir, '.claude-plugin', 'plugin.json');
  const manifest = readJson(manifestFile);
  if (isObject(manifest) && hooksFieldHas(manifest.hooks, dir, manifestFile, seen)) return true;
  for (const entry of entries) if (isObject(entry) && hooksFieldHas(entry.hooks, dir, dir, seen)) return true;
  // (plugin.json's skills and commands paths: one that leaves the plugin is unreadable; the rest the sweep reaches)
  manifestPaths(manifest, 'skills', dir);
  manifestPaths(manifest, 'commands', dir);
  if (sweep && anyMentions(sweepSkills(dir, count), count)) return true;
  if (seen.modules != null) throw new Unreadable(seen.modules);
  return false;
}
// A name as the client spells it in its cache's folders: every character but a letter, a digit, - or _ made -
const cacheName = (n) => String(n).replace(/[^A-Za-z0-9_-]/g, '-');
// A marketplace's catalog at loc: a file (the catalog itself), or a folder holding .claude-plugin/marketplace.json ->
// {entries, bases, root} (bases: the folders its relative entries may be under -- for a catalog file inside
// .claude-plugin, both that folder and the one above it, as clients differ; root: the catalog's plugin root, where a
// bare entry name is), or null when there is none. Unreadable: a catalog there that isn't one, or a place that can't be
// looked at
function catalogAt(loc, count) {
  spend(count, loc);
  let st;
  try { st = fs.statSync(loc); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw new Unreadable(loc);
  }
  const file = st.isFile() ? loc : path.join(loc, '.claude-plugin', 'marketplace.json');
  const catalog = readJson(file);
  if (catalog == null) return null;
  if (!isObject(catalog) || (catalog.plugins != null && !Array.isArray(catalog.plugins))) throw new Unreadable(file);
  const holder = path.dirname(file);
  const bases = !st.isFile() ? [loc] : path.basename(holder) === '.claude-plugin' ? [path.dirname(holder), holder] : [holder];
  const meta = isObject(catalog.metadata) ? catalog.metadata : {};
  if (meta.pluginRoot != null && typeof meta.pluginRoot !== 'string') throw new Unreadable(file);
  return {entries: (catalog.plugins || []).filter(isObject), bases, root: typeof meta.pluginRoot === 'string' ? meta.pluginRoot : '.'};
}
// A record of marketplaces ({name: {source, installLocation?}}, as known_marketplaces.json or extraKnownMarketplaces
// holds them), each read at its installLocation, else a local source's own path, else <place>/marketplaces/<name>,
// into out: [{name, entries, base, local}] (local: a directory or file source, whose relative entries the client reads
// in place). A record that isn't one, or a location that isn't an absolute path: unreadable; a catalog not there: none
function marketplacesOf(record, place, count, out, at) {
  if (!isObject(record)) throw new Unreadable(at);
  for (const [name, m] of Object.entries(record)) {
    if (!isObject(m)) throw new Unreadable(at);
    const source = isObject(m.source) ? m.source : null;
    const local = source != null && (source.source === 'directory' || source.source === 'file');
    const given = m.installLocation != null ? m.installLocation : (local ? source.path : null);
    if (given != null && (typeof given !== 'string' || !path.isAbsolute(given))) throw new Unreadable(at);
    const loc = given != null ? given : path.join(place, 'marketplaces', name);
    const catalog = catalogAt(loc, count);
    if (catalog != null) out.push({name, entries: catalog.entries, bases: catalog.bases, root: catalog.root, local});
  }
  return out;
}

// A token naming the client: Claude Code's native binary (claude,
// claude.exe) or its npm package (a path with claude-code).
const isClientToken = (a) => {
  const base = path.basename(String(a).replace(/\\/g, '/')).toLowerCase();
  return /^claude(\.exe|\.cmd)?$/.test(base) || /claude-code/i.test(String(a));
};

// Flags from every ancestor's command line: the scanned ones, anything
// unreadable, and after the client's own token (wherever it sits) any flag
// not known safe. Never stopped at '--' (macOS splits a command line on
// whitespace, so a prompt's own '--' could hide a later flag). --add-dir
// takes every following token that is not a flag.
const VARIADIC = new Set(['--add-dir']);
function flagsOf(lines) {
  const out = {settings: [], pluginDirs: [], addDirs: [], unreadable: false};
  for (const argv of lines) {
    if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string')) { out.unreadable = true; continue; }
    const at = argv.findIndex(isClientToken);
    for (let i = 0; i < argv.length; i++) {
      const t = argv[i];
      if (!t.startsWith('-') || t === '-' || t === '--') continue;
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      if (Object.prototype.hasOwnProperty.call(SCANNED_FLAGS, name)) {
        const into = out[SCANNED_FLAGS[name]];
        if (eq !== -1) {
          into.push(t.slice(eq + 1));
        } else if (VARIADIC.has(name)) {
          let n = 0;
          while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) { into.push(argv[i + 1]); i += 1; n += 1; }
          if (n === 0) out.unreadable = true;
        } else if (i + 1 < argv.length) {
          into.push(argv[i + 1]);
          i += 1;
        } else {
          out.unreadable = true;
        }
      } else if (UNREADABLE_FLAGS.has(name)) {
        out.unreadable = true;
      } else if (at !== -1 && i > at && !SAFE_FLAGS.has(name)) {
        out.unreadable = true;   // a flag start does not know
      }
    }
  }
  return out;
}

// dir and every directory above it, up to the filesystem root, or up to
// stopAt (included) when dir is inside it: a test's own world, so the walk
// never reaches the developer's real home whatever the temp directory
const ancestorsOf = (dir, stopAt = null) => {
  const out = [];
  const stop = stopAt != null ? path.resolve(stopAt) : null;
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    out.push(d);
    if (d === stop || path.dirname(d) === d) return out;
  }
};

// Directories from depth 0 (root itself) to `depth` below it.
function dirsUnder(root, depth, count) {
  const out = [root];
  let level = [root];
  for (let d = 0; d < depth; d++) {
    const next = [];
    for (const dir of level) next.push(...list(dir, {count}));
    if (out.length + next.length > MAX_PLUGINS) throw new Unreadable(root);
    out.push(...next);
    level = next;
  }
  return out;
}

// parentCommandLines: the client's ancestry as clientLines gives it (start
// reads it once, asynchronously: readClientContext). managedPresent: a
// managed source start cannot read (a policy key). Any error is no.
function clientConditions(args = {}) {
  try {
    return scan(args);
  } catch (err) {
    // (anything that escapes the scan, its time included, is unreadable: only the scan's own order says too long)
    return {mayElicit: false, why: UNREADABLE};
  }
}

// stopAt: tests only, their own temp root: the walk up from the project
// stops there. clock: tests only, a function giving the milliseconds
// SCAN_BUDGET_MS is measured by (a monotonic clock). withAt: a hit's verdict also says where it was first seen (`at`: a file or
// directory, or null), for the conditions line's why; otherwise the verdict
// is {mayElicit, why} alone
function scan({client, home = os.homedir(), cwd, env = process.env, platform = process.platform, managedFile, managedPresent = false, parentCommandLines = () => null, withAt = false, stopAt = null, clock = monotonic} = {}) {
  if (client == null || client.name !== CLAUDE_CODE) return {mayElicit: false, why: 'no conditions known'};
  if (env.CLAUDE_CODE_ENTRYPOINT !== 'cli' || env.CLAUDECODE !== '1') return {mayElicit: false, why: 'not an interactive session'};
  const projectDir = env.CLAUDE_PROJECT_DIR;
  let projectOk = false;
  try { projectOk = typeof projectDir === 'string' && path.isAbsolute(projectDir) && fs.statSync(projectDir).isDirectory(); } catch (err) { projectOk = false; }
  if (!projectOk) return {mayElicit: false, why: 'project directory unknown'};

  const found = new Set();
  // where each hit was first seen (a file or a directory), for the why
  const firstAt = new Map();
  const hit = (why, at = null) => { found.add(why); if (!firstAt.has(why) && typeof at === 'string') firstAt.set(why, at); };
  // a cwd removed or unknown; a managed source start cannot read
  let unreadable = typeof cwd !== 'string' || !path.isAbsolute(cwd) || managedPresent === true;
  // (late: a source left unread only for the scan's time; anything else unreadable is said as unreadable)
  let late = false;
  const attempt = (fn) => {
    try { fn(); } catch (err) {
      if (err instanceof TooLate) late = true; else if (err instanceof Unreadable) unreadable = true; else throw err;
    }
  };
  const count = {n: 0, clock, deadline: clock() + SCAN_BUDGET_MS};
  const sameDir = (a, b) => ((platform === 'win32' || platform === 'darwin') ? a.toLowerCase() === b.toLowerCase() : a === b);

  // the environment: a source the scan does not know is unreadable
  for (const [k, v] of Object.entries(env)) {
    if (v == null || v === '') continue;
    const K = String(k).toUpperCase();
    // (the plugin's own, by its exact name: known; ROOT and DATA absolute)
    if (K === k && ENV_PLUGIN_OWN.has(K)) {
      if (!path.isAbsolute(v)) unreadable = true;
      continue;
    }
    if (ENV_UNREADABLE.has(K) || (envRisky(K) && !ENV_SCANNED.has(K))) unreadable = true;
    if (ENV_SCANNED.has(K) && K !== k) unreadable = true;   // read by its exact name below: another spelling is not
  }
  if (env.CLAUDE_CONFIG_DIR && !path.isAbsolute(env.CLAUDE_CONFIG_DIR)) unreadable = true;
  const configDir = path.resolve(env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : path.join(home, '.claude'));

  // the command lines (every ancestor's; the client's own against SAFE_FLAGS)
  let lines = null;
  try { lines = parentCommandLines(); } catch (err) { lines = null; }
  // (the lines not read yet, in the service's wait: the rest is scanned all the same, and the answer, where nothing
  // else is unreadable, is too long to check -- never one that hides an unreadable source behind the time)
  const linesLate = lines === LINES_LATE;
  const flags = Array.isArray(lines) ? flagsOf(lines) : {settings: [], pluginDirs: [], addDirs: [], unreadable: !linesLate};
  if (flags.unreadable) unreadable = true;
  if (linesLate) late = true;

  // settings: hooks, a project's plugins, an env block naming a source
  const declared = [];
  const check = (s, {project = false, file = null} = {}) => {
    if (hasElicitationHook(s)) hit('client hook present', file);
    if (project && isObject(s) && (s.enabledPlugins != null || s.extraKnownMarketplaces != null)) hit('project plugin or marketplace', file);
    // (a marketplace the user's, the operator's or a flag's settings declare: usable without the record, its catalog read)
    if (!project && isObject(s) && s.extraKnownMarketplaces != null) declared.push({record: s.extraKnownMarketplaces, file});
    if (envBlockUnreadable(s)) unreadable = true;
  };
  const settingsFiles = ['settings.json', 'settings.local.json', 'remote-settings.json'].map((n) => path.join(configDir, n));
  const managed = managedFile || MANAGED[platform] || MANAGED.linux;
  const managedFiles = [managed];
  if (managedFile == null) {
    managedFiles.push(...(MANAGED_JSON_ALSO[platform] || []));
    if (platform === 'linux' && env.WSL_DISTRO_NAME) managedFiles.push(MANAGED_WSL);
    for (const p of MANAGED_PRESENT[platform] || []) { if (fs.existsSync(p)) unreadable = true; }
  }
  for (const m of managedFiles) {
    settingsFiles.push(m);
    attempt(() => {
      const d = path.join(path.dirname(m), 'managed-settings.d');
      let names = [];
      try { names = fs.readdirSync(d).filter((n) => n.endsWith('.json')); } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw new Unreadable(d);
      }
      for (const n of names) settingsFiles.push(path.join(d, n));
    });
  }
  for (const file of settingsFiles) attempt(() => check(readJson(file), {file}));
  // server-managed settings: any mention of the events, anywhere in it
  attempt(() => {
    const text = readText(path.join(configDir, 'remote-settings.json'));
    if (text != null && EVENTS.some((e) => text.includes(e))) hit('client hook present', path.join(configDir, 'remote-settings.json'));
  });

  // projects: the project's, the cwd's and every --add-dir's .claude, with
  // their ancestors (the user's own .claude, met on the way, read above)
  const dirs = new Set([...ancestorsOf(projectDir, stopAt), ...(typeof cwd === 'string' && path.isAbsolute(cwd) ? ancestorsOf(cwd, stopAt) : [])]);
  for (const d of flags.addDirs) {
    if (!path.isAbsolute(d)) { unreadable = true; continue; }
    for (const a of ancestorsOf(d, stopAt)) dirs.add(a);
  }
  const claudeDirs = [configDir];
  for (const dir of dirs) {
    const claudeDir = path.join(dir, '.claude');
    if (sameDir(path.resolve(claudeDir), configDir)) continue;
    claudeDirs.push(claudeDir);
    for (const n of ['settings.json', 'settings.local.json']) attempt(() => check(readJson(path.join(claudeDir, n)), {project: true, file: path.join(claudeDir, n)}));
  }
  // skills, agents and commands, in the user's and every project's .claude
  for (const d of claudeDirs) attempt(() => { if (textMentions(d, count)) hit('client hook present', d); });

  // the flags' settings: a file (absolute) or inline JSON
  for (const v of flags.settings) {
    attempt(() => {
      let s;
      if (v.trim().startsWith('{')) {
        try { s = JSON.parse(v); } catch (err) { throw new Unreadable('--settings'); }
      } else {
        if (!path.isAbsolute(v)) throw new Unreadable(v);
        s = readJson(v);
        if (s == null) throw new Unreadable(v);   // a flag naming nothing readable
      }
      check(s, {file: v.trim().startsWith('{') ? null : v});
    });
  }

  // installed plugins' hooks: <root>/cache/<marketplace>/<plugin>/<version>/,
  // each with its catalog entry's (the root is CLAUDE_CODE_PLUGIN_CACHE_DIR,
  // or <config>/plugins), every --plugin-dir and CLAUDE_CODE_PLUGIN_DIRS
  // entry with its children, the synced plugins, CLAUDE_CODE_PLUGIN_SEED_DIR
  // to four levels, and the plugins a .claude/skills folder holds
  attempt(() => {
    const root = env.CLAUDE_CODE_PLUGIN_CACHE_DIR ? env.CLAUDE_CODE_PLUGIN_CACHE_DIR : path.join(configDir, 'plugins');
    if (!path.isAbsolute(root)) throw new Unreadable(root);
    const plugins = [];
    const split = (v) => v.split(path.delimiter === ';' ? /[;,]/ : /[:,]/).filter(Boolean);
    const seeds = env.CLAUDE_CODE_PLUGIN_SEED_DIR ? split(env.CLAUDE_CODE_PLUGIN_SEED_DIR) : [];
    // (what is wrong whatever the time -- a relative or missing plugin folder given -- is said before anything is
    // listed, so the scan's time running out never stands in for it)
    for (const seed of seeds) if (!path.isAbsolute(seed)) throw new Unreadable(seed);
    const given = [...flags.pluginDirs];
    if (env.CLAUDE_CODE_PLUGIN_DIRS) given.push(...split(env.CLAUDE_CODE_PLUGIN_DIRS));
    for (const d of given) {
      if (!path.isAbsolute(d)) throw new Unreadable(d);
      let isDir = false;
      try { isDir = fs.statSync(d).isDirectory(); } catch (err) { isDir = false; }
      if (!isDir) throw new Unreadable(d);
    }
    // (the plugin this process is: named by a path that isn't absolute, or through a link, is unreadable whatever
    // the time; whether it is one of the plugins read is said after they are listed)
    if (env.CLAUDE_PLUGIN_ROOT && !rootShaped(env.CLAUDE_PLUGIN_ROOT, platform)) unreadable = true;
    // (the plugins' own places, where the cache dir is set elsewhere too: the records and synced plugins read in both)
    const places = [...new Set([root, path.join(configDir, 'plugins')])];
    // The marketplaces whose catalogs the client may read: the records (known_marketplaces.json in each place and each
    // seed), a seed's own catalogs (<seed>/marketplaces/<name>.json or <name>/), and those the user's, the operator's
    // or a flag's settings declare. A catalog, a listing or a record that can't be read makes the answer unreadable in
    // its own step, never stopping the plugins found from being judged
    const markets = [];
    for (const place of [...places, ...seeds]) {
      attempt(() => {
        const file = path.join(place, 'known_marketplaces.json');
        spend(count, file);
        const record = readJson(file);
        if (record != null) marketplacesOf(record, place, count, markets, file);
      });
    }
    for (const seed of seeds) {
      attempt(() => {
        const dir = path.join(seed, 'marketplaces');
        for (const f of list(dir, {files: true, count})) {
          if (!f.endsWith('.json')) continue;
          const c = catalogAt(f, count);
          if (c != null) markets.push({name: path.basename(f, '.json'), entries: c.entries, bases: c.bases, root: c.root, local: false});
        }
        for (const d of list(dir, {count})) {
          const c = catalogAt(d, count);
          if (c != null) markets.push({name: path.basename(d), entries: c.entries, bases: c.bases, root: c.root, local: false});
        }
      });
    }
    for (const {record, file} of declared) attempt(() => { marketplacesOf(record, path.join(configDir, 'plugins'), count, markets, file); });
    // Each cached copy (<root>/cache and each seed's cache: <marketplace>/<plugin>/<version>, named as the client
    // names its folders) with every entry of its name in its marketplace's catalogs. One whose marketplace matched no
    // catalog read is unreadable unless a hook is found: its entries' hooks can't be known (failing closed)
    const entries = new Map();
    const orphans = new Set();
    for (const top of [root, ...seeds]) {
      attempt(() => {
        for (const m of list(path.join(top, 'cache'), {count})) {
          const mine = markets.filter((k) => cacheName(k.name) === path.basename(m));
          for (const p of list(m, {count})) {
            const named = [].concat(...mine.map((k) => k.entries.filter((e) => cacheName(e.name) === path.basename(p))));
            for (const v of list(p, {count})) {
              if (!plugins.includes(v)) plugins.push(v);
              if (named.length > 0) entries.set(v, named);
              if (mine.length === 0) orphans.add(v);
            }
          }
        }
      });
    }
    // Plugins read in place from a local marketplace (a directory or file source): each relative entry's folder -- a
    // bare name under the catalog's plugin root -- under each folder the catalog's entries may be under, judged with
    // every entry of its name; one that leaves it is unreadable
    const relative = (src) => src.startsWith('./') || src.startsWith('../') || src === '.';
    const bare = (src) => src !== '' && !relative(src) && !path.isAbsolute(src) && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(src) && !src.includes('/') && !src.includes('\\');
    for (const k of markets.filter((x) => x.local)) {
      attempt(() => {
        for (const e of k.entries) {
          if (typeof e.source !== 'string' || !(relative(e.source) || bare(e.source))) continue;
          const src = bare(e.source) ? path.join(k.root, e.source) : e.source;
          for (const base of k.bases) {
            const dir = path.resolve(base, src);
            const rel = path.relative(base, dir);
            if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Unreadable(dir);
            if (!plugins.includes(dir)) plugins.push(dir);
            const had = entries.get(dir) || [];
            entries.set(dir, had.concat(k.entries.filter((x) => x.name === e.name && !had.includes(x))));
          }
        }
      });
    }
    // (plugins the client adopts from a .claude/skills folder: in the user's, each folder but a hidden one; in a
    // project's, every folder; and the folder itself, which the client may take as a plugin too. Their hooks; their
    // markdown the scan above reads)
    const skillsDirs = [];
    for (const d of claudeDirs) {
      attempt(() => {
        const skills = path.join(d, 'skills');
        const user = sameDir(path.resolve(d), configDir);
        let isDir = false;
        try { isDir = fs.statSync(skills).isDirectory(); } catch (err) { if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw new Unreadable(skills); }
        if (isDir) skillsDirs.push(skills);
        for (const s of list(skills, {count})) if (!user || !path.basename(s).startsWith('.')) skillsDirs.push(s);
      });
    }
    for (const d of given) {
      // (looked at again as it is listed: a folder gone since its check is never read as one with nothing in it)
      let isDir = false;
      try { isDir = fs.statSync(d).isDirectory(); } catch (err) { isDir = false; }
      if (!isDir) throw new Unreadable(d);
      plugins.push(...dirsUnder(d, 1, count));   // a plugin, or a folder of them
    }
    // (plugins synced from the user's claude.ai account: <root>/synced/<account>/..., each account's folder read as a seed
    // folder is, four levels, its hidden files left out)
    for (const place of places) attempt(() => { for (const account of list(path.join(place, 'synced'), {count})) if (!path.basename(account).startsWith('.')) plugins.push(...dirsUnder(account, 4, count)); });
    for (const seed of seeds) plugins.push(...dirsUnder(seed, 4, count));
    if (plugins.length + skillsDirs.length > MAX_PLUGINS) throw new Unreadable(root);
    for (const d of [...new Set(plugins)]) {
      attempt(() => {
        if (pluginHasHook(d, count, {entries: entries.get(d) || []})) hit('plugin hook present', d);
        else if (orphans.has(d)) throw new Unreadable(d);
      });
    }
    for (const d of skillsDirs) attempt(() => { if (pluginHasHook(d, count, {sweep: false})) hit('plugin hook present', d); });
    // the plugin this process is (the plugin route's CLAUDE_PLUGIN_ROOT):
    // known only as one of the plugins just scanned, by its real path, and
    // named by it (no link): one anywhere else says the client loads plugins
    // from a place this scan does not read. Never thrown: the plugins above
    // are judged whatever it is
    if (env.CLAUDE_PLUGIN_ROOT && !pluginRootScanned(env.CLAUDE_PLUGIN_ROOT, plugins.concat(skillsDirs), platform)) unreadable = true;
  });

  // at: where it was first seen, when a file or directory (never inline
  // settings), for the conditions line's why
  for (const why of HITS) {
    if (found.has(why)) return withAt ? {mayElicit: false, why, at: firstAt.has(why) ? firstAt.get(why) : null} : {mayElicit: false, why};
  }
  if (unreadable) return {mayElicit: false, why: UNREADABLE};
  if (late) return {mayElicit: false, why: TOO_LATE};
  return {mayElicit: true, why: null};
}

// A hit holds for the whole start: once a hook (or a project's plugin) has
// been seen, no dialog until restart, though it is removed (a hook deleted
// just before a form does not help). Every check re-scans as well.
function conditionsLatch() {
  let latched = null;
  return (args) => {
    if (latched != null) return {mayElicit: false, why: latched};
    const r = clientConditions(args);
    if (HITS.includes(r.why)) latched = r.why;
    return r;
  };
}

// The client among start's ancestors: every line read (a wrapper above or
// below the client cannot hide a flag: each is scanned), when one of them is
// the client; null when none is, or a command line on the way is empty
// (unread, as on Windows for an elevated process).
function clientLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  if (lines.some((argv) => !Array.isArray(argv) || argv.length === 0 || argv.every((a) => a === ''))) return null;
  return lines.some((argv) => argv.some(isClientToken)) ? lines : null;
}

// Windows command lines, split as CommandLineToArgvW does (quotes, and
// backslashes before a quote); a misread names nothing readable, which is no.
function splitWindows(s) {
  const out = [];
  let cur = '';
  let quoted = false;
  let any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      let n = 0;
      while (s[i] === '\\') { n++; i++; }
      if (s[i] === '"') { cur += '\\'.repeat(Math.floor(n / 2)); if (n % 2 === 1) { cur += '"'; } else { quoted = !quoted; } any = true; } else { cur += '\\'.repeat(n); i--; any = true; }
    } else if (c === '"') { quoted = !quoted; any = true; } else if (!quoted && (c === ' ' || c === '\t')) {
      if (any) { out.push(cur); cur = ''; any = false; }
    } else { cur += c; any = true; }
  }
  if (any) out.push(cur);
  return out;
}

const run = (cmd, args, timeout) => new Promise((resolve, reject) => {
  execFile(cmd, args, {encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024}, (err, out, errOut) => {
    if (err) { err.stdout = out; err.stderr = errOut; reject(err); } else resolve(out);
  });
});

// The command lines of pid and up to `depth` of its ancestors, nearest
// first: [[argv...], ...], or null when one cannot be read.
async function readAncestry(pid, depth = 8, platform = process.platform) {
  return (await readClientContext(pid, depth, platform)).lines;
}

// The helpers by absolute path, never a name looked up on PATH (1.1): a program of the same name
// earlier on PATH is never run in their place. ps as macOS and the BSDs install it.
const PS = '/bin/ps';
// WSL's reg.exe, under the Windows drive WSL mounts (its automount root, /mnt/ unless /etc/wsl.conf names another; the
// system drive C:). One not there is a check that can't be made: a policy present (fail closed), as any failure to tell.
function wslRegExe() {
  let root = '/mnt/';
  try {
    const conf = fs.readFileSync('/etc/wsl.conf', 'utf8');
    const m = /^\[automount\][^[]*?^\s*root\s*=\s*"?([^"\s#]+)"?/ms.exec(conf);
    if (m != null && m[1].startsWith('/')) root = m[1].endsWith('/') ? m[1] : `${m[1]}/`;
  } catch (e) { /* none: the default */ }
  return `${root}c/Windows/System32/reg.exe`;
}
const WSL_REG_EXE = wslRegExe();

// Whether a Claude Code policy key exists, by reg.exe (WSL): present, or a
// failure to tell, is true.
async function wslPolicyPresent() {
  if (!fs.existsSync(WSL_REG_EXE)) return true;
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      await run(WSL_REG_EXE, ['query', `${hive}\\SOFTWARE\\Policies\\ClaudeCode`], 10000);
      return true;   // found
    } catch (err) {
      // reg.exe exits 1 and says so when the key is not there
      if (!(err && err.code === 1 && /unable to find/i.test(String(err.stderr || '') + String(err.stdout || '')))) return true;
    }
  }
  return false;
}

// The ancestry, and whether a managed source start cannot read is present
// (on Windows, and under WSL, a Claude Code policy key: HKLM or HKCU
// \SOFTWARE\Policies\ClaudeCode; whether Claude Code reads hooks from it is
// on the re-test's list). Never blocks the event loop (PowerShell takes
// seconds); start reads it once, and the client's command line does not
// change while it runs. -> {lines | null, policyPresent}
async function readClientContext(pid, depth = 8, platform = process.platform, env = process.env) {
  try {
    if (platform === 'win32') {
      const script = [
        "$ErrorActionPreference='Stop'",
        "$k='SOFTWARE\\Policies\\ClaudeCode'",
        "if(([Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($k) -ne $null) -or ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($k) -ne $null)){[Console]::Out.WriteLine('POLICY')}else{[Console]::Out.WriteLine('NOPOLICY')}",
        "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Management')",
        `$p=${Number(pid)}`,
        `for($i=0;$i -le ${Number(depth)} -and $p -gt 0;$i++){`,
        "$s=[System.Management.ManagementObjectSearcher]::new(\"SELECT ParentProcessId,CommandLine FROM Win32_Process WHERE ProcessId=$p\")",
        '$o=$null; foreach($x in $s.Get()){$o=$x}',
        'if($o -eq $null){break}',
        "$c=[string]$o['CommandLine']",
        // an empty command line (unread) is said as '-', never dropped
        "if($c -eq ''){[Console]::Out.WriteLine('-')}else{[Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c)))}",
        "$p=[int]$o['ParentProcessId']}"
      ].join(';');
      // by its absolute path in the Windows directory, never by name: the
      // search for a program looks in the current directory first
      const out = await run(require('./win-acl').powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], 30000);
      const raw = out.split(/\r?\n/).filter((l) => l !== '');
      const policy = raw.shift();
      if (policy !== 'POLICY' && policy !== 'NOPOLICY') return {lines: null, policyPresent: true};
      const lines = raw.map((b) => (b === '-' ? [] : splitWindows(Buffer.from(b, 'base64').toString('utf8'))));
      return {lines: lines.length > 0 ? lines : null, policyPresent: policy === 'POLICY'};
    }
    const lines = [];
    let p = Number(pid);
    for (let i = 0; i <= depth && p > 0; i++) {
      let argv;
      let ppid;
      if (platform === 'linux') {
        argv = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0');
        if (argv[argv.length - 1] === '') argv.pop();
        const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
        ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      } else {
        const out = (await run(PS, ['-o', 'ppid=,args=', '-p', String(p)], 5000)).trim();
        const m = /^(\d+)\s+(.*)$/s.exec(out);
        if (m == null) return {lines: null, policyPresent: false};
        ppid = Number(m[1]);
        argv = m[2].split(/\s+/);
      }
      lines.push(argv);
      if (!Number.isInteger(ppid) || ppid <= 1) break;
      p = ppid;
    }
    const policyPresent = platform === 'linux' && env.WSL_DISTRO_NAME ? await wslPolicyPresent() : false;
    return {lines: lines.length > 0 ? lines : null, policyPresent};
  } catch (err) {
    return {lines: null, policyPresent: true};
  }
}

// start's service: the client's ancestry read once, in the background; a
// first scan latching a hit for the whole start once it is in; check(client)
// answers within waitMs (under the runtime's 5 s): while the ancestry is
// still being read, from everything else, too long to check where nothing
// else is unreadable or found. ancestry: a promise of the client's lines
// (clientLines), or of {lines, policyPresent}.
function conditionsService(args, {ancestry, waitMs = 3000} = {}) {
  if (ancestry === undefined) {
    ancestry = readClientContext(process.ppid, 8, args.platform, args.env).then((c) => ({lines: clientLines(c.lines), policyPresent: c.policyPresent}));
  }
  const latch = conditionsLatch();
  let lines;   // undefined while being read
  let policyPresent = false;
  const ready = Promise.resolve(ancestry).then((l) => {
    if (l != null && !Array.isArray(l)) { lines = l.lines; policyPresent = l.policyPresent === true; } else { lines = l; }
  }, () => { lines = null; });
  ready.then(() => latch({...args, managedPresent: policyPresent, client: {name: CLAUDE_CODE, version: '0.0.0'}, parentCommandLines: () => lines}));
  return {
    ready,
    async check(client) {
      if (lines === undefined) {
        await Promise.race([ready, new Promise((r) => { const t = setTimeout(r, waitMs); if (typeof t.unref === 'function') t.unref(); })]);
      }
      // (the client's command lines not read in time: the rest scanned all the same -- a hit found latches, as
      // ever -- said as too long only where nothing else is unreadable)
      if (lines === undefined) return latch({...args, managedPresent: policyPresent, client, parentCommandLines: () => LINES_LATE});
      return latch({...args, managedPresent: policyPresent, client, parentCommandLines: () => lines});
    }
  };
}

module.exports = {clientConditions, conditionsLatch, conditionsService, readAncestry, readClientContext, clientLines, splitWindows,
  hasElicitationHook, flagsOf, pluginRootScanned, CLAUDE_CODE, HITS, UNREADABLE, TOO_LATE, REASONS, SAFE_FLAGS, SCANNED_FLAGS, PS, WSL_REG_EXE};
