'use strict';
// The shared runtime's stop on Windows (lib/start.js): a SIGTERM there ends
// a process outright, so start closes the runtime's control channel instead,
// and the runtime takes that as its drain, then exits (countinghouse's
// route-manager: "ch-local daemon has gone: draining, then exiting"; its
// session-runtime 01 tests both the drain after listening and the exit
// before it). Here, through bin's real spawn, on every platform: a detached
// child with the control channel, a stand-in that drains on the disconnect,
// sees the disconnect, drains and exits by itself, never killed.
require('./tmp-dirs');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WIN = process.platform === 'win32';

// a process tree stopped, whatever state it is in: never left behind
function killTree(pid) {
  if (!Number.isInteger(pid)) return;
  try {
    if (WIN) require('node:child_process').spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], {stdio: 'ignore', windowsHide: true});
    else process.kill(-pid, 'SIGKILL');
  } catch (e) { /* gone */ }
}

const until = async(what, ok, ms = 10000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`${what}: not within ${ms / 1000} s`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('through bin\'s real spawn, a detached runtime stand-in: closing its control channel makes it drain and exit by itself, never killed', async() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-local-test-stop-'));
  const ready = path.join(dir, 'ready');
  const drained = path.join(dir, 'drained');
  // (the stand-in: alive until its channel closes; then "drains" -- a file
  // written, as the runtime's drain answers its calls -- and exits 0)
  const standIn = `
    const fs = require('fs');
    const keep = setInterval(() => {}, 1000);
    process.on('disconnect', () => {
      setTimeout(() => { fs.writeFileSync(${JSON.stringify(drained)}, 'drained'); clearInterval(keep); process.exit(0); }, 100);
    });
    fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
  `;
  const io = require('../bin/ch-local').realIo();
  let child = null;
  try {
    child = io.spawn(process.execPath, ['-e', standIn], {env: process.env, control: true, detached: true});
    assert.strictEqual(typeof child.disconnect, 'function', 'a control channel can be closed');
    await until('the stand-in ready', () => fs.existsSync(ready));
    child.disconnect();
    // (a control message start still sends while the runtime drains -- a file
    // watcher's apply, a notice: answered false, never an 'error' read as a
    // failed start, which would end the wait with 1 before the runtime has)
    assert.strictEqual(child.send({type: 'notice'}), false);
    let timer = null;
    const code = await Promise.race([child.exited, new Promise((r) => { timer = setTimeout(() => r('still running'), 10000); })]);
    clearTimeout(timer);
    assert.strictEqual(code, 0, 'ended by itself, exit 0: no signal, no kill');
    assert.strictEqual(fs.readFileSync(drained, 'utf8'), 'drained', 'its drain ran');
  } finally {
    if (child != null) killTree(child.pid);
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('the control channel closed twice, or after the runtime ended: nothing thrown', async() => {
  const io = require('../bin/ch-local').realIo();
  const child = io.spawn(process.execPath, ['-e', 'process.on("disconnect", () => process.exit(0)); setInterval(() => {}, 1000)'], {env: process.env, control: true, detached: true});
  try {
    child.disconnect();
    child.disconnect();
    let timer = null;
    const code = await Promise.race([child.exited, new Promise((r) => { timer = setTimeout(() => r('still running'), 10000); })]);
    clearTimeout(timer);
    assert.strictEqual(code, 0);
    child.disconnect();
  } finally {
    killTree(child.pid);
  }
});
