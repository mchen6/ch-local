'use strict';
// The installed runtime's reader, as the app holds it: the shapes of
// countinghouse lib/module-settings.js parseDeclaration and checkValue
// (a stub, as test/start-in-place.test.js stubs the ceiling's reader).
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
  checkValue: (d, v) => {
    const no = {ok: false, code: 'SETTING_OUT_OF_BOUNDS', reason: d.name + ' is ' + allowed(d)};
    if (d.type === 'enum') return d.values.includes(v) ? {ok: true, value: v} : no;
    if (d.type === 'boolean') return typeof v === 'boolean' ? {ok: true, value: v} : no;
    if (typeof v !== 'string' || v.length > d.maxLength) return no;
    if (d.format === 'repo' && !/^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/.test(v)) return no;
    return {ok: true, value: v};
  }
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
