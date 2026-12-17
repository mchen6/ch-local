'use strict';
// Pack 2's servers for scripts/acceptance-pinned.js: Sentry's and Linear's
// MCP answers, served by the acceptance stand-in (scripts/acceptance.js
// startStandIn). Every value is fictional (the acme-example organization, the
// ENG team). Sentry's answers keep the shapes Sentry's MCP server gave when
// they were recorded; a field the parts never read is null. Linear keeps its
// issues and comments in memory, built with the scenario's own answer builders
// (its testing/linear-answers.js, passed in).

const ORG = 'acme-example';
const PROJECT = 'acme-api';
const DAY = 86400000;
const result = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}], structuredContent: body});
const refusal = (status) => ({isError: true, content: [{type: 'text', text: JSON.stringify({status})}]});
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const link = (n) => `https://${ORG}.sentry.io/issues/ACME-API-${n}`;

// issues: [{n, title, culprit}] -> {answer(tool, args), items}
function sentryWorld({issues = [], now = Date.now()} = {}) {
  const items = issues.map((i) => ({
    assignedTo: null, assigneeEmail: null, culprit: i.culprit, firstSeen: iso(now - 3 * DAY), issueCategory: 'error',
    lastSeen: iso(now - 3600000), occurrences: 12, projectSlug: PROJECT, reporter: null, seerActionability: 'medium',
    shortId: `ACME-API-${i.n}`, status: 'unresolved', substatus: 'new', title: i.title, url: link(i.n), usersImpacted: 3
  }));
  const answer = (tool, args) => {
    switch (tool) {
      case 'find_organizations':
        return result({hasMore: false, nextCursor: null, organizations: [{regionUrl: 'https://us.sentry.io', slug: ORG, webUrl: `https://${ORG}.sentry.io`}]});
      case 'search_issues':
        return result({executedSearch: {period: args.period, projectSlugOrId: null, query: args.query, sort: args.sort}, explanation: null,
          issues: items, notes: [], presentationHint: 'stand-in', query: args.query,
          suggestedActions: [{arguments: {organizationSlug: ORG, resourceId: 'stand-in', resourceType: 'issue'}, reason: 'stand-in', toolName: 'get_issue_details', type: 'tool'}],
          url: `https://${ORG}.sentry.io/issues/?query=stand-in`});
      case 'get_issue_details': {
        const k = items.findIndex((x) => x.shortId === args.issueId);
        if (k < 0) return refusal(404);
        const {assigneeEmail, reporter, projectSlug, ...rest} = items[k];
        return result({
          aiConversations: null, codeLocation: null, externalIssues: null, relatedIssues: null, replays: null, seer: null, sideQuests: null,
          suggestedActions: null, suspectCommit: null,
          issue: {...rest, issueType: 'error', location: null, platform: 'node', project: PROJECT, queryPattern: null},
          event: {contexts: {}, crashedThread: null, csp: null, evidence: null, extra: null, id: String(k).padStart(32, '0'),
            message: null, metricAlert: null, occurredAt: new Date(now - 3600000).toISOString(), performance: null, platform: 'node', request: null, stacktrace: null,
            tags: [{key: 'environment', value: 'production'}, {key: 'handled', value: 'no'}, {key: 'level', value: 'error'}],
            threadCount: 0, threads: null, type: 'error', user: {},
            exceptions: [{mechanism: null, module: null, type: 'Error', value: 'request failed',
              stacktrace: {framesOmitted: null, frames: [
                {absPath: '/app/src/server.js', filename: '/app/src/server.js', function: 'handle', inApp: true, lineNo: 42, module: 'server'},
                {filename: 'app:///lib/db.js', function: 'query', inApp: true, lineNo: 7, module: 'db'}]}}]}
        });
      }
      default:
        return null;
    }
  };
  return {answer, items};
}

// LA: the scenario's testing/linear-answers.js. seed: issues there before the
// run. -> {answer(tool, args), issues, comments, team}
function linearWorld(LA, {seed = []} = {}) {
  const team = JSON.parse(LA.getTeamAnswer().content[0].text);
  const uuidOf = (n) => `f1b2c3d4-0000-4000-8000-${String(n).padStart(12, '0')}`;
  let n = 100;
  const issues = [];
  const comments = [];
  const add = (over) => {
    n++;
    const at = new Date().toISOString();
    const item = JSON.parse(LA.saveIssueAnswer({id: `${team.key}-${n}`, uuid: uuidOf(n), teamId: team.id, createdAt: at, updatedAt: at,
      url: `https://linear.app/${ORG}/issue/${team.key}-${n}/acceptance`, gitBranchName: `eng-${n}-acceptance`, ...over}).content[0].text);
    issues.push(item);
    return item;
  };
  for (const s of seed) add(s);
  const byId = (id) => issues.find((i) => i.uuid === id || i.id === id);
  const listItem = (i) => { const {attachments, documents, ...rest} = i; return rest; };
  const answer = (tool, args) => {
    switch (tool) {
      case 'get_team':
        return args.query === team.key || args.query === team.id || args.query === team.name ? LA.getTeamAnswer() : refusal(404);
      case 'list_issues': {
        let found = issues.filter((i) => args.team === team.id || args.team === team.key);
        if (args.includeArchived !== true) found = found.filter((i) => i.archivedAt == null);
        // (a query in quotation marks finds only the issues whose description holds exactly that text, as Linear's
        // search does: ch-access-linear sends a Sentry link so; any other is matched against the title and description)
        if (typeof args.query === 'string') {
          const exact = /^".+"$/.test(args.query) ? args.query.slice(1, -1) : null;
          found = found.filter((i) => (exact != null ? typeof i.description === 'string' && i.description.includes(exact) : `${i.title}\n${i.description}`.includes(args.query)));
        }
        if (typeof args.createdAt === 'string') found = found.filter((i) => i.createdAt >= args.createdAt);
        return LA.listIssuesAnswer(found.map(listItem));
      }
      case 'get_issue': {
        const i = byId(args.id);
        return i == null ? refusal(404) : LA.getIssueAnswer(i);
      }
      case 'list_comments':
        return LA.listCommentsAnswer(comments.filter((c) => c.issueId === args.issueId).map(({issueId, ...c}) => c));
      case 'save_issue':
        if (args.team !== team.id && args.team !== team.key) return refusal(404);
        // (Linear keeps a link as [link](<link>))
        return LA.saveIssueAnswer(add({title: args.title,
          description: String(args.description).replace(/https:\/\/[a-z0-9_-]+\.sentry\.io\/issues\/[A-Z0-9_-]+/g, (l) => `[${l}](<${l}>)`)}));
      case 'save_comment': {
        const i = byId(args.issueId);
        if (i == null) return refusal(404);
        n++;
        const at = new Date().toISOString();
        const c = JSON.parse(LA.saveCommentAnswer({id: uuidOf(n), body: args.body, createdAt: at, updatedAt: at}).content[0].text);
        comments.push({...c, issueId: i.uuid});
        return {content: [{type: 'text', text: JSON.stringify(c)}]};
      }
      default:
        return null;
    }
  };
  return {answer, issues, comments, team};
}

// The run both homes make: two Sentry issues, the second already in Linear (an
// open issue linking to it). In a home whose Linear store is new, the first is
// created and the second's comment is held (the store is younger than a day).
function pack2World(LA, now = Date.now()) {
  const sentry = sentryWorld({now, issues: [{n: 1, title: 'Upstream call failed', culprit: 'server.handle'}, {n: 2, title: 'Database timeout in query', culprit: 'db.query'}]});
  const linear = linearWorld(LA, {seed: [{title: 'Database timeout in query', description: `Sentry issue: [${link(2)}](<${link(2)}>)`,
    createdAt: new Date(now - 3 * DAY).toISOString()}]});
  return {sentry, linear, seed: linear.issues[0]};
}

module.exports = {sentryWorld, linearWorld, pack2World, ORG, PROJECT, link};
