# Installing a pack in your client

`ch-local` on these pages is `node ~/.countinghouse/bin/ch-local.js` (or `npx @countinghouse/ch-local`) unless you installed it globally. On Windows, `node "%LOCALAPPDATA%\countinghouse\bin\ch-local.js"` in cmd, or `node "$env:LOCALAPPDATA\countinghouse\bin\ch-local.js"` in PowerShell.

## Before you start

1. **Node 24** (22.16 or later works; our tests run on Node 24 on Linux,
   macOS and Windows). Check with `node -v`: it should print `v24.x`. If
   Node is missing, older than 22.16, or you want 24:
   - Linux: your distribution's packages if `node -v` then prints `v24.x`
     (on Debian and Ubuntu that's two, `nodejs` and `npm`); otherwise
     https://nodejs.org/en/download: choose v24 and Linux, and it shows the
     commands to run.
   - macOS: the macOS installer (.pkg) from
     https://nodejs.org/dist/latest-v24.x/. Or with Homebrew:
     `brew install node@24`, then add the PATH line that `brew info node@24`
     prints to your shell's startup file (~/.zshrc for zsh, the default;
     ~/.bash_profile for bash), and open a new terminal.
   - Windows: the Windows installer (`.msi`, x64; our end-to-end Windows
     checks run on x64, and x64 Node also runs on arm64 Windows 11) from
     https://nodejs.org/dist/latest-v24.x/.

   After an installer, open a new terminal before `node -v`. Node 26 is
   tested on Linux only, and a newer major isn't tested; ch-local itself
   checks only for 22.16 or later.
2. **Install the pack**, in your own terminal:

       npx @countinghouse/ch-local@latest install --pack ci-failure-triage

3. **The credential.** At its end, install asks for each module's key that
   is still missing, with nothing shown as you type or paste it (when it
   isn't run from a terminal, it prints the line to run instead). If it
   offers your `gh` login's token (`Use your gh login's token for
   ch-access-github?`), the question also says what that token can do. If
   it's a fine-grained token you made with just those rights, answering y
   is fine. If it can write to your repositories (the usual `gh` login),
   answer N and paste a read-only token instead (fine-grained, with
   Actions read and Contents read; see
   [Credentials](claude-code.md#credentials)). Make it under your
   account's Settings → Developer settings → Personal access tokens →
   Fine-grained tokens, for only the repositories you want triaged, with
   Actions and Contents read-only. If an organization owns them, choose it
   as the resource owner; it may have to approve the token first. A
   fine-grained token belongs to one resource owner, your account or one
   organization, and ch-access-github holds one token, so the private
   repositories pack 1 triages must all belong to that owner. An
   organization can also forbid fine-grained tokens; then ask its owners.
   Any time later, in your own terminal:
   `ch-local credentials add ch-access-github`.
4. **Then your client's page**, below.

## Clients

One page per client:

- [Claude Code](claude-code.md)
- [Cursor (now Grok Build)](cursor.md)
- [VS Code (Copilot) or Copilot CLI](vscode.md)
- [Codex](codex.md)
- [Claude Desktop](claude-desktop.md)

No client has been run on macOS yet; on macOS, install and uninstall are checked automatically (the acceptance run).

Every client runs the same launcher: the Node you have, with
`~/.countinghouse/bin/ch-local.js session --home ~/.countinghouse`
(`$COUNTINGHOUSE_HOME` instead of `~/.countinghouse` when it is set). The
launcher is installed once, by Before you start's step 2: every tarball is
checked against the version and integrity the release pins, then installed
into `~/.countinghouse/app` by `npm ci`. `ch-local add
<cursor|vscode|codex>` writes a client's entry for you, and `ch-local
uninstall` takes back exactly what install and add wrote.

`ch-local snippet <client>` prints the exact entry for this machine. The
entry names the absolute path of the Node that ran `ch-local`, because a
client started from the dock or the Start menu often has no `PATH` set up by
nvm. An nvm or system Node upgrade changes that path: run `ch-local snippet
<client>` again and replace the entry (or `ch-local add <client>` for Cursor, VS Code and
Codex). Run `ch-local install` once too, so the shared runtime starts with the new Node.

A module that needs a credential gets it from ch-local's store, never from
the environment your client starts from, and no config entry sets or
forwards one: `ch-local install` asks for it at its end, and
`ch-local credentials add <module>` adds it any time. Each client's page
says more under "Credentials".

Changes to the store are made one at a time: `credentials add`,
`credentials remove` and `uninstall` each take its lock for the moment
they write (a key is typed before that). One that finds another
ch-local changing it says so and waits for it, for up to two minutes, then
says which command holds it and changes nothing; run it again when that
one is done.
