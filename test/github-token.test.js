'use strict';
require('./tmp-dirs');
// lib/github-token.js: the gh token a start gives its runtime. The reviewer's
// Fable high on #126, F1: on Windows the search for a program looks in the
// current folder first, so gh is never run from the home (a gh.exe planted
// there would run as the user); and a home another user could change gets no
// token at all.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {ghToken} = require('../lib/github-token');
const {tmp} = require('./fake-io');

const TOKEN = ['gh', 'o', '_', 'x'.repeat(30)].join('');
const fakeExec = (seen) => async (cmd, args, opts) => { seen.push({cmd, args, cwd: opts && opts.cwd}); return {status: 0, stdout: `${TOKEN}\n`}; };

test('Windows: gh runs from the Windows system folder, never the home', async () => {
  const home = tmp('ch-ghtoken-');
  const seen = [];
  const r = await ghToken({env: {SystemRoot: 'C:\\Windows'}, platform: 'win32', ghPath: () => 'gh', exec: fakeExec(seen)}, home);
  assert.strictEqual(r.token, TOKEN);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].cwd, 'C:\\Windows\\System32');
});

test('a home another user could change gets no gh token, and gh is not run', {skip: process.platform === 'win32' && 'POSIX modes'}, async () => {
  const home = tmp('ch-ghtoken-');
  fs.chmodSync(home, 0o777);
  try {
    const seen = [];
    const r = await ghToken({env: {}, platform: process.platform, exec: fakeExec(seen)}, home);
    assert.strictEqual(r.token, undefined);
    assert.match(String(r.why), /so another user could change what runs from it/);
    assert.strictEqual(seen.length, 0, 'gh not run');
  } finally {
    fs.chmodSync(home, 0o700);
  }
});

// the medium on #126's round 2: a Windows folder that can't be found is a
// reason, never a throw (start, status and credentials add await this)
test('Windows: a system folder that can\'t be named is said, never thrown', async () => {
  const saved = process.env.SystemRoot;
  process.env.SystemRoot = '\\\\server\\share';
  try {
    const r = await ghToken({env: {}, platform: 'win32', exec: async () => assert.fail('gh not run')}, tmp('ch-ghtoken-'));
    assert.strictEqual(r.token, undefined);
    // (on Windows the home's own check comes first, and its ACL read can't
    // start either: refused there, said; elsewhere the home passes and the
    // system folder is the step that refuses. Either way: a reason, gh never
    // run, nothing thrown)
    assert.match(String(r.why), process.platform === 'win32' ? /could not be found|access list could not be read/ : /could not be found/);
  } finally {
    if (saved === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved;
  }
});

// The per-session runtime's gh lookup is by the client's PATH, with a
// project's node_modules/.bin first in it (npx puts it there): a gh planted
// there, or in a folder another user can write in, is never the one run, nor
// is either folder on the PATH gh runs with
test('gh is looked up and run on a PATH without a project\'s node_modules/.bin or a folder others can write in', {skip: process.platform === 'win32' && 'POSIX'}, async () => {
  const home = tmp('ch-ghtoken-');
  const root = fs.realpathSync(tmp('ch-ghpath-'));
  const project = path.join(root, 'project', 'node_modules', '.bin');
  const open = path.join(root, 'open');
  const good = path.join(root, 'bin');
  for (const d of [project, open, good]) fs.mkdirSync(d, {recursive: true});
  fs.chmodSync(open, 0o777);
  fs.chmodSync(good, 0o755);
  for (const d of [project, open, good]) fs.writeFileSync(path.join(d, 'gh'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  const seen = [];
  const exec = async (cmd, args, opts) => { seen.push({cmd, PATH: opts.env.PATH}); return {status: 0, stdout: `${TOKEN}\n`}; };
  try {
    const r = await ghToken({env: {PATH: [project, open, good].join(':')}, platform: process.platform, exec}, home);
    assert.ok(r.token === TOKEN, 'the token');
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].cmd, path.join(good, 'gh'));
    assert.strictEqual(seen[0].PATH, good);
  } finally {
    fs.chmodSync(open, 0o700);
  }
});

// A gh found only in a folder left out for who can write to it: the reason
// names that folder and the fix, and gh is not run from it
test('gh only in a folder a shared group can write to: the reason names the folder and the fix, and gh is not run', {skip: process.platform === 'win32' && 'POSIX'}, async () => {
  const home = tmp('ch-ghtoken-');
  const root = fs.realpathSync(tmp('ch-ghshared-'));
  const shared = path.join(root, 'bin');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o777);
  fs.writeFileSync(path.join(shared, 'gh'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  const project = path.join(root, 'project', 'node_modules', '.bin');
  fs.mkdirSync(project, {recursive: true});
  fs.writeFileSync(path.join(project, 'gh'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  const seen = [];
  const exec = async (cmd) => { seen.push(cmd); return {status: 0, stdout: `${TOKEN}\n`}; };
  try {
    const where = require('../lib/home').layout({COUNTINGHOUSE_HOME: home});
    const r = await ghToken({env: {PATH: shared}, platform: process.platform, exec}, home, where);
    assert.strictEqual(r.token, undefined);
    assert.strictEqual(r.why, `gh is in ${shared}, which ch-local leaves out of the PATH: other users or a shared group can write to it (if the folder is yours, run \`chmod go-w ${shared}\`, then ${require('../lib/command-line').hintCommand(where, 'install', process.platform)} once; otherwise install gh in a folder only you can write to)`);
    // (a 775 folder whose group has another member: left out the same way)
    fs.chmodSync(shared, 0o775);
    const uid = process.getuid();
    const gid = process.getgid();
    const groups = {uid, gid, readPasswd: () => `dev:x:${uid}:${gid}:dev:/home/dev:/bin/sh\n`, readGroup: () => `dev:x:${gid}:other\n`};
    const g = await ghToken({env: {PATH: shared}, platform: process.platform, exec, groups}, home, where);
    assert.strictEqual(g.why, r.why, 'a shared group: the same reason');
    // (the first left-out folder holding gh is named, past a project's tools
    // first on the PATH, as npx puts them)
    const both = await ghToken({env: {PATH: [project, shared].join(':')}, platform: process.platform, exec, groups}, home, where);
    assert.strictEqual(both.why, r.why, 'named past node_modules/.bin');
    // (a folder name with a space: quoted in the command)
    const spaced = path.join(root, 'my tools');
    fs.mkdirSync(spaced);
    fs.chmodSync(spaced, 0o777);
    fs.writeFileSync(path.join(spaced, 'gh'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
    const q = await ghToken({env: {PATH: spaced}, platform: process.platform, exec}, home);
    assert.ok(q.why.includes(`run \`chmod go-w '${spaced}'\``), q.why);
    fs.chmodSync(spaced, 0o700);
    // (a project's tools keep the general reason: no chmod fixes them)
    const t = await ghToken({env: {PATH: project}, platform: process.platform, exec}, home);
    assert.ok(typeof t.why === 'string' && t.why.startsWith('gh, the GitHub CLI, was not found'), String(t.why));
    assert.strictEqual(seen.length, 0, 'gh was not run from a left-out folder');
  } finally {
    fs.chmodSync(shared, 0o700);
  }
});
