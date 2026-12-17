'use strict';
// The installed runtime's reader, as the app holds it: the shapes of
// countinghouse lib/module-settings.js parseDeclaration and checkValue
// (a stub, as test/in-place-helpers.js stubs the ceiling's reader).
const READER = `
const allowed = (d) => d.type === 'enum' ? d.values.join(' or ') : d.type === 'boolean' ? 'true or false' : d.format === 'repo' ? 'owner/name' : 'text of at most ' + (d.maxLength || 256) + ' characters';
module.exports = {
  parseDeclaration: (pkg) => {
    const s = pkg && pkg.countinghouse && pkg.countinghouse.settings;
    if (s == null) return {settings: null, problems: [], warnings: []};
    const out = Object.create(null);
    for (const [n, d] of Object.entries(s)) out[n] = Object.freeze(Object.assign({name: n, maxLength: d.maxLength || 256}, d));
    return {settings: out, problems: [], warnings: []};
  },
  checkValue: (d, v, {net = null} = {}) => {
    const no = {ok: false, code: 'SETTING_OUT_OF_BOUNDS', reason: d.name + ' is ' + allowed(d)};
    if (d.type === 'enum') return d.values.includes(v) ? {ok: true, value: v} : no;
    if (d.type === 'boolean') return typeof v === 'boolean' ? {ok: true, value: v} : no;
    if (typeof v !== 'string' || v.length > d.maxLength) return no;
    if (d.format === 'repo' && !/^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/.test(v)) return no;
    // (a host the granted net holds, and only one: a simplified form of 8.0.x's hostname check, enough to tell a net
    // granted from none)
    if (d.format === 'hostname' && !(Array.isArray(net) && net.some((n) => n != null && n.host === v))) return no;
    return {ok: true, value: v};
  },
  // (countinghouse 8.0.x's fixedOf, as written there)
  fixedOf: (ceiling, name) => {
    const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
    const m = (ceiling != null && ceiling.state === 'trusted' && ceiling.ceiling != null) ? ceiling.ceiling.moduleSettings : null;
    const rules = (m != null && m.byModule != null && own(m.byModule, name)) ? m.byModule[name] : null;
    if (rules == null) return null;
    const out = Object.create(null);
    for (const s of Object.keys(rules)) if (rules[s] != null && typeof rules[s] === 'object' && own(rules[s], 'fixed')) out[s] = rules[s].fixed;
    return Object.keys(out).length > 0 ? out : null;
  },
  // (countinghouse 8.0.x's effective and unsetRequired, as written there, over this stub's checkValue)
  effective: (settings, stored, {net = null, fixed = null} = {}) => {
    const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
    const values = Object.create(null);
    if (settings == null) return {values, notApplied: [], warnings: [], refused: null};
    for (const name of Object.keys(settings)) {
      const d = settings[name];
      if (!own(d, 'default') || d.default === '') continue;
      const c = module.exports.checkValue(d, d.default, {net});
      if (c.ok) values[name] = c.value;
    }
    const notApplied = [];
    for (const name of Object.keys(stored || {})) {
      if (!own(settings, name)) { notApplied.push({setting: name}); continue; }
      const v = stored[name];
      if (v === '' && settings[name].type === 'string') { delete values[name]; continue; }
      const c = module.exports.checkValue(settings[name], v, {net});
      if (c.ok) values[name] = c.value; else notApplied.push({setting: name});
    }
    for (const name of Object.keys(fixed || {})) {
      if (!own(settings, name)) return {values: null, notApplied, warnings: [], refused: "the operator's ceiling fixes a setting this version does not declare"};
      if (fixed[name] === '' && settings[name].type === 'string') { delete values[name]; continue; }
      const c = module.exports.checkValue(settings[name], fixed[name], {net});
      if (!c.ok) return {values: null, notApplied, warnings: [], refused: "the operator's ceiling fixes a value this module does not accept"};
      values[name] = c.value;
    }
    return {values, notApplied, warnings: [], refused: null};
  },
  unsetRequired: (settings, values) => (settings == null ? [] : Object.keys(settings).filter((n) => settings[n].required === true && (values == null || !Object.prototype.hasOwnProperty.call(values, n))))
};
`;

// The reader (and, given, the operator's ceiling and its moduleSettingRule)
// placed in a runtime's lib folder, as an installed runtime holds them.
function writeRuntime(lib, {reader = true, ceiling = null} = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  fs.mkdirSync(lib, {recursive: true});
  if (reader) fs.writeFileSync(path.join(lib, 'module-settings.js'), READER);
  if (ceiling != null) {
    require('../lib/ceiling').resetForTests();
    // the runtime reader's shape (countinghouse lib/settings-ceiling.js:
    // moduleSettings {conversation, byModule: {pkg: {setting: rule}}}) and
    // its own moduleSettingRule, as written there
    fs.writeFileSync(path.join(lib, 'settings-ceiling.js'), `module.exports = {readCeiling: () => (${JSON.stringify(ceiling)}),
  moduleSettingRule: (c, pkg, setting) => {
    const m = (c != null && c.state === 'trusted' && c.ceiling != null) ? c.ceiling.moduleSettings : null;
    if (m == null) return null;
    const own = (m.byModule[pkg] != null) ? m.byModule[pkg][setting] : undefined;
    if (own != null && Object.prototype.hasOwnProperty.call(own, 'fixed')) return own;
    if (m.conversation === false) return {conversation: false};
    return own != null ? own : null;
  }};\n`);
  }
}

// ... in a home's app
const writeReader = (home, opts) => writeRuntime(require('node:path').join(home, 'app', 'node_modules', 'countinghouse', 'lib'), opts);

module.exports = {READER, writeReader, writeRuntime};
