'use strict';
require('./tmp-dirs');
// scripts/upgrade-smoke.js types `restart` right after the upgrade, as a user does. Only a 1.0.x's two answers for a shared
// runtime that is handing over by itself are waited out, for 60 s in all; whatever else it answers is judged as it is.
const test = require('node:test');
const assert = require('node:assert');
const {typedRestart} = require('../scripts/upgrade-smoke');

const CANT_TELL = {status: 1, stdout: '', stderr: 'ch-local restart: whether the shared runtime runs can\'t be told (D:\\a\\_temp\\ch-home\\run\\daemon\\daemon.json can\'t be read); nothing changed\r\n'};
const NONE_RUNS = {status: 1, stdout: 'no shared runtime runs here: restart your client, whose own runtime takes the change at its start\n', stderr: ''};
const DONE = {status: 0, stdout: 'the shared runtime restarted; its sessions are asked to resume\n', stderr: ''};
// answers: what each try gives, the last one from then on; each try takes a second
async function typing(to, answers) {
  let at = 0;
  let tries = 0;
  const log = [];
  const r = await typedRestart({to, run: () => { at += 1000; return answers[Math.min(tries++, answers.length - 1)]; }, log: (...a) => log.push(a.join(' ')), now: () => at, pause: async (ms) => { at += ms; }});
  return {r, tries, at, log: log.join('\n')};
}

test('to a 1.0.x: the two known answers are waited out, each said with its words, and how long it took', async () => {
  const got = await typing('1.0.3', [CANT_TELL, NONE_RUNS, DONE]);
  assert.deepStrictEqual([got.r, got.tries], [DONE, 3]);
  assert.ok(got.log.includes('daemon.json can\'t be read); nothing changed"') && got.log.includes('"no shared runtime runs here: ') && /worked after 7\.0 s/.test(got.log), got.log);
  const once = await typing('1.0.3', [DONE]);
  assert.deepStrictEqual([once.r, once.tries, once.log], [DONE, 1, '']);
});

test('to a 1.0.x: a known answer past 60 s is the answer', async () => {
  const got = await typing('1.0.3', [NONE_RUNS]);
  assert.strictEqual(got.r, NONE_RUNS);
  assert.ok(got.tries > 2 && got.at <= 60000, `${got.tries} tries, ${got.at} ms`);
});

test('to a 1.0.x: any other answer is judged at once, a known one among other lines too', async () => {
  for (const other of [{status: 1, stdout: '', stderr: 'ch-local restart: nothing is installed: /h does not exist\n'}, {status: 1, stdout: '', stderr: ''}, {...NONE_RUNS, status: 2}, {...NONE_RUNS, status: null}, {...NONE_RUNS, stderr: 'a fault\n'}]) {
    const got = await typing('1.0.3', [other, DONE]);
    assert.deepStrictEqual([got.r, got.tries], [other, 1], JSON.stringify(other));
  }
});

test('to 1.1.0 and later: nothing is waited out', async () => {
  for (const to of ['1.1.0', '1.0.3-rc.1', '1.1.0-rc.1', '1.10.0', '11.0.3', '2.0.0', '9.0.0']) {
    for (const known of [CANT_TELL, NONE_RUNS]) {
      const got = await typing(to, [known, DONE]);
      assert.deepStrictEqual([got.r, got.tries], [known, 1], to);
    }
  }
});
