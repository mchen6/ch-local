# Codex CLI

`ch-local` on this page is `node ~/.countinghouse/bin/ch-local.js` (or `npx @countinghouse/ch-local`) unless you installed it globally. On Windows, `node "%LOCALAPPDATA%\countinghouse\bin\ch-local.js"` in cmd, or `node "$env:LOCALAPPDATA\countinghouse\bin\ch-local.js"` in PowerShell.

## Add

First do [Before you start](README.md#before-you-start): Node, the install, the credential.

`ch-local snippet codex` prints the entry for this machine. Append it to
`~/.codex/config.toml` (Codex's default config file and its `[mcp_servers.<name>]`
table, checked by hand against Codex's MCP docs, November 2026; `ch-local add
codex` writes it there, or under `$CODEX_HOME` when that is set):

    [mcp_servers.countinghouse]
    command = "/usr/local/bin/node"
    args = ["/home/you/.countinghouse/bin/ch-local.js", "session", "--home", "/home/you/.countinghouse"]
    startup_timeout_sec = 90
    tool_timeout_sec = 130

The two waits give a first start on a busy machine time to load its packs
(Codex waits 10 seconds by default) and let a call run as long as
countinghouse's longest request timeout. An entry added by an earlier
ch-local has neither: run `ch-local add codex` again to add them. To an
entry you pasted yourself, add the two lines by hand.

On a busy machine, countinghouse's first start can take longer than Codex's
first answer. If that answer comes without the countinghouse tools, quit Codex
and run `codex` again: the next session finds them.

The entry forwards no variable of Codex's environment
([docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)): a module's
credential comes from ch-local's store. The config-file entry is preferred
over `codex mcp add --url`, which probes the server for OAuth and may start a
browser login.

The `ch-packs` plugin's skills (guided setup, building your own module, and
the CI triage guide) come with Claude Code only ([Claude
Code](claude-code.md)); in Codex, countinghouse's tools and its overview work
without them.

## Credentials

A credential belongs to a module: the key, for that module's variable, to
the one address the module declares. `ch-local install` and `add-pack` ask
for each module that needs one at their end, or name it with no terminal;
any time later, at a terminal:

```
ch-local credentials add ch-access-github
```

It shows the variable and the address the key will be sent to before it asks
anything, then reads the key with nothing shown as you type or paste it. For
GitHub's MCP server (exactly `https://api.githubcopilot.com`) it first offers
your `gh` login, if `gh` has one (default No): a yes stores no key, and each
start asks `gh auth token` and holds it in memory. A token from
`gh auth login` carries gh's scopes, which can write to your repositories; a
fine-grained, read-only token (Actions read, Contents read) is narrower.

If a start says ch-access-github "has no gh token", or "gh gave no token",
while `gh auth status --hostname github.com` works in your terminal, the
start's `gh` usually runs in a different environment from your terminal's. A
client not started from that terminal has its own, and the shared runtime keeps
only a few variables saved
at install (`PATH` (without node_modules/.bin, node-gyp-bin or, on Linux and
macOS, a folder other users or a shared group can write to or could create)
among them, never `GH_CONFIG_DIR` or `XDG_CONFIG_HOME`). A folder another user
owns stays on the PATH: putting it there is trusting them. A folder your group
can write to is left out too, unless /etc/group and /etc/passwd show the group
is yours alone, or, on macOS, the group is admin, as Homebrew's folders are; if
`gh` is in one (a `~/.local/bin` at mode 775, for example)
and the folder is yours, run `chmod go-w` on it, then `ch-local install` once so
the shared runtime saves the new PATH; otherwise install `gh` in a folder only
you can write to. A token in a variable such as `GH_TOKEN` is never passed on,
so only a login stored by `gh auth login` counts. The sure fix is to store a
key: run `ch-local credentials add ch-access-github` again and answer No to the
`gh` offer.
If `ch-local status` also says "your gh login gave no token (…)", the reason
in brackets applies to your terminal too.

The key is kept in `credentials/` in the ch-local home, readable by your user
only. Another program running as your user can read that file, as it can read
`gh`'s own token; ch-local doesn't use the system keychain yet.
`ch-local credentials list` shows each module's variable, address and source,
never a key; `ch-local credentials remove <module>` removes it. The shared
runtime takes an added or removed key once its calls in flight finish; a
session on a runtime of its own normally unloads a removed or changed one
within seconds (to be sure, restart its client), and takes a new one at its
client's next start.

No client config entry sets or forwards a credential, and a token in the
environment your client starts from is not used. A key is used only for the
address it was added for: a module version that sends it somewhere else is
not loaded until you add it again. Never paste a token into the conversation.

For headless or CI use, pipe the key in and name the address:
`ch-local credentials add ch-access-github --to https://api.githubcopilot.com`
reads one line from standard input.

## Node

The entry names the absolute path of your Node. An nvm or system Node upgrade
changes that path: run `ch-local add codex` again (or `ch-local snippet codex`,
and replace the entry). Run `ch-local install` once too, so the shared runtime starts with the new Node.

## Remove

    codex mcp remove countinghouse

or delete the `[mcp_servers.countinghouse]` table from
`~/.codex/config.toml`.
