# The acceptance run

`scripts/acceptance.js` checks pack 1 end to end, as a user gets it. It runs
in CI (`.github/workflows/acceptance.yml`) and can be run by hand.

1. It builds countinghouse and every pack package from their mains, the
   same way `scripts/dogfood.js` does.
2. It installs them into a clean, temporary home.
3. It starts the home with the sandbox enforced (`--moduleSandbox off` is
   refused first).
4. It calls `ci_failure_triage` over MCP.

GitHub is a local stand-in serving recorded results (`test/fixtures/mcp-results`).
The runtime sends GitHub's origin there through `--remoteOriginMap`, which
countinghouse honours only under `COUNTINGHOUSE_ACCEPTANCE=1` and logs at
start as acceptance-only. The stand-in accepts only a token generated for the
run. No token of yours is read, and nothing calls GitHub's API.

The checks:
- the receipt counts the calls to github, lists github under `standIn`,
  and its sentence marks the stand-in;
- the usage report counts those calls in its `standIn` section, none as
  real server calls, and their usage records are marked `mapped`;
- the token is in no file under the home;
- the server exits when its client closes stdin;
- install to first result takes under 5 minutes;
- a piped `yes` to uninstall is refused, the home kept; at a terminal,
  uninstall leaves nothing.

The report is JSON, with every check, the timings and, on a failure, the
runtime's log.

## By hand

From a ch-local checkout, with Node 24:

```bash
CH_ACCEPTANCE_SRC=<dir of clones> node --test test/acceptance.test.js
```

`CH_ACCEPTANCE_SRC` names a directory of clones (`<dir>/<repo>`), used at
their last fetched `origin/main`. A repository missing there is cloned from
GitHub. Two optional variables take comma-separated `repo=value` pairs:
- `CH_ACCEPTANCE_CLONES=repo=path` points at a clone elsewhere;
- `CH_ACCEPTANCE_REFS=repo=ref` builds another branch.

`CH_ACCEPTANCE_REPORT=<file>` keeps the report. Without `CH_ACCEPTANCE_SRC`
the whole run is skipped, and the unit cases still run. You can also run the
script itself:

```bash
node scripts/acceptance.js --src <dir of clones> [--clone repo=path]... [--ref repo=ref]... [--report <file>]
```

## The pinned set

`scripts/acceptance-pinned.js` checks both packs in one home, every module at
the release's pin, by hand before a release. It checks three homes the same
way:
- **fresh**: ch-local installed with pack 1, its GitHub token stored, then
  pack 2 added. Adding pack 2 asks for credentials for Sentry and Linear only,
  never again for GitHub, and each module both packs hold is placed once in
  the module store, at its one version;
- **alone**: pack 2 only, in a clean home of its own. GitHub is optional for
  pack 2, so the home first runs, given a repository, with no GitHub token:
  the answer says no commit was checked, and GitHub is not reached. Then
  `credentials add` stores one and says that a session on a runtime of its own
  takes it at its client's next start, so the server starts again, and the
  same run reads the repository's commits through the GitHub stand-in;
- **upgraded**: an earlier release (`--from-version`, default 1.0.1) installed
  from npm with `npx`, as a user installs it, automatic upgrades turned on at a
  terminal, then upgraded by that release's own automatic upgrade (the code
  in the home, its path checked), then pack 2 added.

On each home it:
1. stores a generated token for each server (GitHub, Sentry, Linear) not
   stored above, piped on standard input, and answers pack 2's two settings at
   a terminal;
2. checks the home's `modules.json`: each module of its packs is active at
   its pin, each pack records it at its pin, and the modules both packs hold
   (the shared steps) are at one version;
3. starts the server as a client does, with the three servers' origins sent to
   local stand-ins (`CH_LOCAL_REMOTE_MAP`, `COUNTINGHOUSE_ACCEPTANCE=1`), under
   strace on Linux;
4. calls `ci_failure_triage` (not in the alone home) and `sentry_to_linear`,
   then the usage report;
5. after the server exits, checks that no connection left the machine, that
   each token is only in the credential store, and that the usage records are
   marked `mapped`; uninstall is refused through a pipe and leaves nothing at
   a terminal.

The stand-ins need `CH_LOCAL_DEV=1` at start, and that also holds start's own
automatic check. The upgraded home starts with automatic upgrades on, and the
run checks that this check was held for that reason. So no run shows a real
start's automatic check against npm.

It runs in two ways.

### The script check

```bash
node scripts/acceptance-pinned.js --src <dir of clones> [--clone repo=path]... [--ref repo=ref]... [--from-version x.y.z] [--report <file>]
```

Every package is built from its `origin/main`, as `scripts/dogfood.js` builds
pack 1, and installed under `CH_LOCAL_DEV=1` with `--unreleased-pins`. This
proves the script, not a release. With development pins only the pack named
takes them, and a module two packs record at different versions is active at
the highest; a released home installs exactly its pins. Each line of the
output and the report that could be read as a result says "script check, not
the gate".

For the upgraded home, the build is published as the next minor on a local
registry, signed under a test root. The output names what was stood in: the
registry and the trust.

### The gate

```bash
node scripts/acceptance-pinned.js --rc <version> --src <dir of clones> [--clone repo=path]... [--from-version x.y.z] [--report <file>]
```

The gate checks the release candidate as npm serves it, under its `next` tag,
with its own `release-pins.json`; nothing is built. Every install and upgrade
runs without `CH_LOCAL_DEV`, as a user's does; only start runs under the
stand-ins' map. The output states this split.

- **fresh**: `npx @countinghouse/ch-local@<version> install --pack
  ci-failure-triage`, then `install --pack sentry-to-linear`.
- **upgraded**: the earlier release's automatic upgrade reads a local mirror
  of npm. The candidate is not npm's `latest` until it passes, and the mirror
  stands in for that dist-tag alone. Its packuments differ from npm's in
  exactly two fields:
  1. ch-local's `dist-tags.latest` is the candidate;
  2. each version's `dist.tarball` has the mirror's origin in place of
     `https://registry.npmjs.org/`, with the path unchanged, because ch-local
     takes a tarball only from the registry it asked.

  The attestations' URL is left as npm has it. Tarballs and attestations are
  npm's bytes, and each tarball is checked against its packument's integrity.
  The trust is the home's own. After the run, every packument the mirror
  served is compared with a fresh fetch from npm, and any other difference
  fails the gate, as does a tarball URL whose origin is not exactly npm's.

npm's tarballs carry no test fixtures, so the stand-ins' recorded answers come
from a clone of each scenario's repository, read at the tag its pin names.
Before the run reads a clone, it checks the package's provenance from npm
against the pin, and the clone's tag must be the commit that provenance names
and its `origin` the repository the pin names. A missing tag fails the gate;
fetch the tags first. The packages under test are still npm's.
