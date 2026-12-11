---
name: sentry-to-linear
description: Use when the user wants their Sentry organization's unresolved errors filed in Linear. Calls the sentry_to_linear tool of the ch-packs plugin, which writes new issues and comments in Linear.
---

# Sentry to Linear

The `sentry_to_linear` tool writes to Linear: new issues, and comments on open ones. Before each call, tell the user which Sentry projects it will read and that it may write to their Linear team, and call it only after they say yes. Never call it again on your own to retry: each run may write to Linear, so each needs the user's yes.

Show the answer's summary first. Then go through its lists in the answer's own words: what was written, what an earlier run had written, what failed and why, what may have been made, and what was drafted and why. For each entry under "may have been made", tell the user to check Linear before adding it by hand. Give each draft whole, so the user can copy it.

If the `sentry_to_linear` tool is not available, it is often one of these:
- countinghouse is not installed, or the sentry-to-linear pack is not;
- the `ch-packs` plugin is not installed, or its `countinghouse` MCP server is not connected (reconnect it in `/mcp`, or restart Claude Code after an install);
- ch-access-sentry or ch-access-linear has no credential: a module without its credential does not load, so its tool is not listed;
- a module the tool needs is turned off;
- or another reason `countinghouse_overview` names.

If `countinghouse_overview` is available, follow the countinghouse-setup skill's section 5 with it: it names what is not ready and the command for it, and that skill says how to treat what it returns. Otherwise follow the countinghouse-setup skill from its section 1, which checks whether countinghouse is installed. Either way, run nothing and turn nothing on without the user's yes.

The tool reads Sentry through ch-access-sentry's credential and reads and writes Linear through ch-access-linear's. Each is a key the user adds in their own terminal; there is no `gh`-style login for either. Never ask the user to paste a key into the conversation. If one is missing, find `<home>` and check its characters as the countinghouse-setup skill's section 1 says (stop if the check fails), then ask the user to run, in their own terminal, `node "<home>/bin/ch-local.js" credentials add ch-access-sentry` or `node "<home>/bin/ch-local.js" credentials add ch-access-linear`. Never the bare `ch-local`. Never run that command yourself: it reads the key in the user's terminal.

The Sentry organization and the Linear team come from the settings sentryOrg and linearTeam. Only the user sets them, in their own terminal; if the answer says one is missing or refused, tell them the command `countinghouse_overview` or the answer names, and never set it yourself.
