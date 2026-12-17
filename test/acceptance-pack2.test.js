'use strict';
require('./tmp-dirs');
// scripts/acceptance-pack2.js: the Linear stand-in searches as Linear does. A query in quotation marks finds only the
// issues whose description holds exactly that text (how ch-access-linear sends a Sentry link); any other query is
// matched against the title and description as before. Linear's own answers come from a stub of the scenario's
// testing/linear-answers.js.
const test = require('node:test');
const assert = require('node:assert');
const {linearWorld, pack2World, link} = require('../scripts/acceptance-pack2');

const TEAM = {id: 'team-uuid', key: 'ENG', name: 'Engineering'};
const text = (x) => ({content: [{type: 'text', text: JSON.stringify(x)}]});
const LA = {
  getTeamAnswer: () => text(TEAM),
  saveIssueAnswer: (i) => text(i),
  listIssuesAnswer: (items) => text({issues: items, hasNextPage: false}),
};
const found = (world, args) => JSON.parse(world.answer('list_issues', {team: TEAM.id, ...args}).content[0].text).issues.map((i) => i.id);

test('a Sentry link in quotation marks finds the issue whose description holds it, and only that one', () => {
  const {linear, seed} = pack2World(LA);
  linear.answer('save_issue', {team: TEAM.id, title: 'Another', description: 'no link here'});
  // (the link only in a title is not found: Linear's exact search reads the description)
  linear.answer('save_issue', {team: TEAM.id, title: `Seen at ${link(2)}`, description: 'no link here either'});
  assert.deepStrictEqual(found(linear, {query: `"${link(2)}"`}), [seed.id]);
  assert.deepStrictEqual(found(linear, {query: `"${link(1)}"`}), []);
});

test('the issue a write made is found by its link in quotation marks, as Linear keeps it', () => {
  const linear = linearWorld(LA);
  const made = JSON.parse(linear.answer('save_issue', {team: TEAM.id, title: 'Sentry ACME-API-1', description: `Sentry issue: ${link(1)}`}).content[0].text);
  assert.deepStrictEqual(found(linear, {query: `"${link(1)}"`}), [made.id]);
});

test('a query without quotation marks is matched against the title and the description, as before', () => {
  const {linear, seed} = pack2World(LA);
  assert.deepStrictEqual(found(linear, {query: 'Database timeout'}), [seed.id]);
  assert.deepStrictEqual(found(linear, {query: 'nothing like it'}), []);
});
