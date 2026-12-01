'use strict';
require('./tmp-dirs');
// What a bare "node" resolves to on Windows when a Node parent spawns it (the 1.1 trust must-fix (a), the Reviewer's
// "confirm, don't assume"): the Claude Code plugin's .mcp.json names "node", and the client resolves it. libuv's search
// (search_path in src/win/process.c) looks in the current directory before PATH, and -- as these runners showed on
// 2026-11-30 -- NoDefaultCurrentDirectoryInExePath does NOT change that: libuv does its own search, never SearchPath's.
// This pins what the platform does, so the known limit says what is true.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {tmp} = require('./fake-io');

const WIN = process.platform === 'win32' || 'Windows only: how a Windows process resolves a bare program name';
// a stand-in node.exe that is plainly not Node: Windows' own hostname.exe, which prints the computer's name
const standIn = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'hostname.exe');
const run = (cwd, env) => spawnSync('node', ['--version'], {cwd, env, encoding: 'utf8', windowsHide: true});
// (the stand-in, given an argument, prints nothing on stdout: whatever ran was not the Node on PATH when stdout isn't its
// version)
const notNode = (r) => String(r.stdout).trim() !== process.version;

test('a bare "node" spawned with a node.exe in the working directory runs that file, not the Node on PATH', {skip: WIN === true ? false : WIN}, () => {
  const dir = tmp('ch-nodelookup-');
  fs.copyFileSync(standIn(), path.join(dir, 'node.exe'));
  const env = {...process.env, PATH: `${path.dirname(process.execPath)};${process.env.PATH}`};
  delete env.NoDefaultCurrentDirectoryInExePath;
  const r = run(dir, env);
  // (the stand-in prints the computer's name, never a Node version)
  assert.ok(r.error == null, String(r.error));
  assert.ok(notNode(r), `the Node on PATH ran: ${r.stdout}`);
});

test('NoDefaultCurrentDirectoryInExePath set changes nothing: the node.exe in the working directory still runs', {skip: WIN === true ? false : WIN}, () => {
  const dir = tmp('ch-nodelookup-');
  fs.copyFileSync(standIn(), path.join(dir, 'node.exe'));
  const env = {...process.env, PATH: `${path.dirname(process.execPath)};${process.env.PATH}`, NoDefaultCurrentDirectoryInExePath: '1'};
  const r = run(dir, env);
  assert.ok(r.error == null, String(r.error));
  assert.ok(notNode(r), `the Node on PATH ran: ${r.stdout}`);
});
