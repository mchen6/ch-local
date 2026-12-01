'use strict';
// A stubbed ACL as lib/win-acl.js's reader gives it, for the tests that stub fileAcl, prefetch or makePrivateDirs: with the
// reader the real one would pick for p, "directory" when p is a folder here and "file" otherwise (Directory.Exists), so a
// stub serving a folder and a file alike is judged as each is. Anything not an object is given back as it is.
const fs = require('node:fs');

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };
function readAs(p, acl) {
  if (acl == null || typeof acl !== 'object') return acl;
  return Object.assign({}, acl, {reader: isDir(p) ? 'directory' : 'file'});
}
const asDir = (acl) => Object.assign({}, acl, {reader: 'directory'});
const asFile = (acl) => Object.assign({}, acl, {reader: 'file'});

module.exports = {readAs, asDir, asFile};
