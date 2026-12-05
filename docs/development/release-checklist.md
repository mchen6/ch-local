# The release acceptance checklist

What the maintainer checks for every release, before its tags and on the day.
Each line says what is checked, how, and where the evidence is. Nothing is
tagged or published until every line before "Release day" is checked off, and
`latest` doesn't move until every line of "Release day" is. A line that can't
be checked holds the release.

The checks are grouped. Within a group, the order doesn't matter, except in
"Release day", which is in the order its lines appear. A line's number is its
name, kept when lines are added, not its place. Some lines were written for
release 1 and say so; each release checks them again for what it changes.

## The code

1. **The acceptance run is green on Linux and macOS.**
   - How: run `.github/workflows/acceptance.yml` on the release commit of
     `main` (it runs on every push to `main`).
   - Evidence: that run's two jobs, and their `acceptance-report-<os>`
     artifacts. Every check is `ok: true` with `skipped 0`, `fail 0`, and
     install-to-first-result under 5 minutes.
   - Windows: the job reports without gating until countinghouse #272 (the
     enforced sandbox on an 8.3 short path) closes. After that, it gates
     like the others.
2. **The latency gate's verdict is a pass.**
   - How: the latency split, a warm call through the native shim against
     the per-session mode, measured by the gate harness on a quiet machine.
   - Evidence: the gate report that closes the register row, with its
     numbers and its verdict.
3. **No client is on the tested-client list.**
   - How: `lib/elicitation-clients.json` in the countinghouse release holds
     `"tested": []` for every client, and by hand, a loosening asked for in
     conversation is answered with the terminal command and no dialog.
   - Evidence: the file at the release commit, and the record of that by-hand
     check.
4. **The shared runtime serves two or more Claude Code sessions at once.**
   - How: install, then open two sessions in different repositories. In
     each, list the tools and call `ci_failure_triage`.
   - Check:
     - one daemon: one `pid` in `<home>/run/daemon/daemon.json`;
     - each session gets its own answer and its own receipt;
     - a tightening made in one session doesn't reach the other;
     - closing one session leaves the other working.
   - Evidence: the hand-test notes, with `daemon.json`, each session's
     output, and `history.jsonl`.
5. **Per-session modules behave as section 4a of countinghouse's
   shared-runtime design says.**
   - How: countinghouse's R1 tests, on its CI. Two sessions get separate
     store keys and `/data`, a hop runs in the calling session's worker, and
     the 16-worker cap hands a slot over with its notice.
   - Evidence: the R1 pull request's green CI.
6. **Audit mode warns, and refuses a pack's writes outside its own area.**
   - How: `ch-local start --stdio --moduleSandbox audit`, and a start with
     `moduleSandbox: audit` stored, and a start on Windows.
   - Check: each says "under audit, countinghouse logs what a pack reads and
     refuses its file writes outside its own area; it does not stop a module
     that starts a process, a thread or native code: enforce refuses those"
     exactly once, as one notice (within the runtime's 200-character cut). countinghouse's audit
     writes test passes.
   - Evidence: `test/start.test.js` (ch-local), countinghouse's
     `test/sandbox/60-audit-writes.js`, and one hand start's stderr.
7. **Uninstall leaves nothing.**
   - How: the acceptance run's last check, plus one hand uninstall on each
     system. Close the clients first: while the shared runtime still serves,
     uninstall removes nothing and says so, and the runtime stops 10 minutes
     after the last client closes. Answer yes, then check the home is gone.
   - Check: `<home>` no longer exists. The client entries ch-local wrote
     are removed, and no others are touched.
   - Evidence: the acceptance report's "uninstall leaves nothing" check,
     and the hand-test notes.

## Upgrades

8. **Automatic upgrades are on, once told.**
   - How: a clean install with no terminal (stdin not a TTY), then
     `ch-local settings`.
   - Check: install says "automatic upgrades are on: ..." and how to
     turn them off, asks nothing, and `autoUpgrade` is on. A stored off is
     kept, and nothing is said.
   - Evidence: `test/auto-default.test.js`, and the hand install's output.
9. **An automatic upgrade waits 72 hours.**
   - How: the tests that pin the wait. Optionally, a hand run against a
     version published inside the window.
   - Check: the wait counts from the later of the version's verified
     publish time and when the install first saw it. 71 hours doesn't
     install; 73 does. `ch-local upgrade` doesn't wait.
   - Evidence: `test/auto-apply.test.js`.
10. **Rollback undoes an upgrade.**
    - How: by hand, after an upgrade: `ch-local rollback`, then
      `ch-local rollback` again.
    - Check: the runtime, the packs and the native shim return to the
      release before, with data, settings and the identity secret unchanged.
      A second rollback returns to the newer one.
    - Evidence: `test/rollback.test.js`, and the hand-test notes.

## Release gating

11. **The publish environment is set up** on each repository that
    publishes: ch-local, countinghouse, and each pack's repository.
    - How: each repository's Settings → Environments.
    - Check: a protected environment that only the release workflow uses,
      requiring the maintainer's approval.
    - Evidence: `gh api repos/<owner>/<repo>/environments` for each, and
      each publish workflow (`publish.yml`, and ch-local's `shim.yml`)
      naming it: `environment: npm-release` on its publish job.
12. **The tag rulesets are in place.**
    - How: each repository's Settings → Rules.
    - Check: `v*` and `shim-v*` tags only on commits reachable from `main`,
      created only by the maintainer, and never moved or deleted. The
      upgrade's provenance check relies on this: it binds a version to a
      tag, and only the ruleset binds the tag to `main`.
    - Evidence: `gh api repos/<owner>/<repo>/rulesets` for each.
13. **Trusted publishers are configured on npm for every package a release
    pins.**
    - Which packages: `@countinghouse/ch-local`, `countinghouse`, each pack
      and part, and the shim's seven: the meta package
      `@countinghouse/ch-shim` and its six
      `@countinghouse/ch-shim-<os>-<arch>` packages (shim.yml publishes all
      seven).
    - Check: each is tied to its repository and its workflow (`publish.yml`,
      or `shim.yml` for the shim's seven) and environment `npm-release`,
      with "require two-factor authentication and disallow tokens" on.
    - Evidence: each package's settings on npmjs.com.
    - Also: a published shim names no local home path (byte check); shim.yml remap in 1.1.
14. **None of the release's tags or versions exists yet.**
    - How: `git ls-remote --tags` on each repository, and `npm view <name>
      versions` for each package.
    - Check: no tag of this release's versions (`v<version>`,
      `shim-v<version>`), and none of its versions on npm: npm never takes a
      version number twice. A package npm has never seen holds only the
      one-time placeholder (a throwaway pre-release under a dist-tag other
      than latest, which a release never pins), with npm's own stub beside
      it or not: version `0.0.0-stage`, marked `"stub": true`, which npm
      adds to a new package on its first staged publish.
    - Evidence: the two commands' output, saved with the checklist.

20. **The Claude Code plugin's marketplace entry is pinned to this
    release's tag.**
    - Why: `claude plugin marketplace update` reads `.claude-plugin/
      marketplace.json` from this repository's default branch, and a
      relative-path source (`./clients/claude-code`) gives whatever that
      branch holds, not the release's checked files.
    - How: every release moves the `ch-packs` entry's `ref` to its own tag,
      in the release commit: `{"source": "git-subdir", "url":
      "https://github.com/mchen6/ch-local.git", "path":
      "clients/claude-code", "ref": "v<version>"}` (Claude Code's
      marketplace reference, "Plugin sources": `git-subdir` with `url`,
      `path` and `ref`, a branch or tag). The tag is made on that commit
      and protected by the ruleset (item 12); no `sha`, since a commit
      can't name itself. `test/plugin.test.js` pins the ref to
      `v<package.json's version>`, so a release commit that moves the
      version and not the ref fails.
    - When: the tag goes on the release commit as soon as that commit is on
      `main` (the ruleset takes a tag only on a commit `main` reaches).
      Until it exists, `claude plugin install` and `claude plugin
      marketplace update` fail to fetch the plugin. If the release stops
      after its commit landed, a commit puts the ref back to the last
      release's tag at once, with package.json's and the plugin's versions
      (`test/plugin.test.js` pins the three together).
    - Check: after the tag exists, add the marketplace in a scratch Claude
      config directory (`CLAUDE_CONFIG_DIR`), install the plugin, and
      confirm the installed files are the tag's: `installed_plugins.json`
      records the tag's commit as `gitCommitSha`. If they are not, put the
      relative path (`./clients/claude-code`) back and say on
      docs/install/claude-code.md that the plugin follows the default
      branch. The first pinned entry (`v1.0.1`) was checked so on Claude
      Code 2.1.332 and 2.1.336: the tag's files, `gitCommitSha` the tag's
      commit.
    - Evidence: the release commit, and the scratch install's
      `installed_plugins.json` entry.

21. **The release pins no part below its floor.**
    - Why: a home's parts are only as new as its release's pins. A floor
      (`floors` in lib/release-pins.json) names the version that carries a
      fix every release must hold, and with it every fix before it. Today's
      floors, each with the fixes it carries:
      - countinghouse 8.0.0: its local store refuses a corrupt file it never
        saw whole, instead of replacing it with what it holds (#559);
        `ch-local status`'s store lines describe that runtime;
      - ch-step-redact 0.2.5: secrets and key blocks masked before a result
        reaches the model, with secret names inside escaped JSON (#11) and a
        password after an address and a colon (#12); its README true of the
        release (#17);
      - ch-step-log-clean 0.2.5: the same masking, with an omitted bare key
        body keeping redact's state and step names whole (#7); its README
        true of the release (#13);
      - ch-access-github 0.3.2: the GitHub remote asks for read-only tools
        (0.2.1), a refusal names its cause and a large log comes back as its
        tail (0.2.2); GitHub's attempt number and the workflow's id are given,
        and a run without a branch or a name no longer loses the list
        (#8, #10); a refusal for a rate limit says so in its details (#12);
        a step with no conclusion or name no longer loses the list, and a
        failed job without a name refuses the answer (#13);
      - ch-step-report 0.4.6: the summary quotes no step name and an
        e-mail address costs its field (#7), an @ before a password or after
        a redacted address is an address's (#8), and the final pass's (#9);
        a limit reached is said as one, the summary may be 520 characters,
        and an owner hint of no logins and one reason passes (#14);
      - ch-step-error-patterns 0.3.1: a FAIL's indented message is kept, and
        node's comparison past a long message is one of its values (#10);
      - ch-step-failure-signature 0.2.2, ch-step-dedupe 0.1.3,
        ch-step-owner-hint 0.1.3: their READMEs true of the release (#8, #7,
        #7);
      - ch-pack-ci-failure-triage 0.7.6: step names go through redact before
        any part, the result or the cache (#18); runs are compared by their
        workflow's id where GitHub gives one (#28), a success that was re-run
        only when the attempt before it is known (#29), and an older run's
        log that a part refuses does not lose the call (#30); the window's
        runs are listed a few at a time, a rate limit stops every GitHub
        call, a refusal of the runtime's own fails the call named, and the
        owner hint says when it was refused (#35); its README states the
        known limits of the new-or-recurring verdict (#36) and that a token
        outside ASCII in a failed assertion's values or its own line is shown
        as <withheld> (#38); its intro says one call does the GitHub reading
        the model would otherwise do, within the default limits (#39). 0.7.6
        is built against its parts as its own repository pins them; the later
        versions of redact, log-clean, dedupe and owner-hint change their
        READMEs only.
    - How: the machine check holds it. lib/release-pins.js refuses a pin
      below its floor (a pre-release, or anything not a version, counts as
      below), `node scripts/describe-release.js <tarballs>` refuses a
      release tarball below its floor, and an unreleased install
      (`--unreleased-pins`) refuses a development pin below one.
      A floor binds the release whose file names it. A later release may
      lower or retire a floor, since its file is the maintainer's own
      provenance-signed document. Do that only on purpose, saying why in
      that release's notes. This line is the reminder
      to run that step on the release's own tarballs and to read its output.
    - Check: the step exits 0 on the release's tarballs, and `npm test`'s
      release-pins test passes on the tag's commit.
    - Evidence: the step's output, saved with the checklist.

22. **The release's change notes are written into its pins.**
    - Why: `upgrade` and `upgrade --check` show `release.notes` before they
      ask, cleaned, as the release's own words.
    - How: write the notes file (plain text, one change per line, at most 8
      lines of at most 200 characters; blank lines are left out) and pass it
      to the step: `node scripts/describe-release.js <tarballs> --notes
      <file>`, or `--notes none` for a release with none (it writes `null`).
      Pass one of them for every release: without `--notes` the step keeps
      what the file already holds, which is the last release's notes (it
      says so on stderr).
    - Check: `release.notes` in lib/release-pins.json is the file's lines,
      and the release-pins test passes.
    - Evidence: the notes file, saved with the checklist.

23. **The guide links point at the release's tag.**
    - Why: `countinghouse_overview` and the setup skill send the user to
      countinghouse's module guide; on `blob/master` it can describe what
      this release doesn't have. The module skill sends the model to the
      same guide at a commit, which can fall behind it the same way.
    - How: at gating, change each link from `blob/master` to
      `blob/<the release tag>`: countinghouse `lib/overview.js` (`GUIDE`)
      and the setup skill's section 7
      (`clients/claude-code/skills/countinghouse-setup/SKILL.md`: the
      module-development.md and composite-tools.md links). The tests pin
      them, so change them in the same commit: countinghouse
      `test/mcp-contract/42-overview.js` (`GUIDE`) and ch-local
      `test/plugin.test.js` (the setup skill's checked sentences).
    - How, the module skill
      (`clients/claude-code/skills/countinghouse-module/SKILL.md`): it is a
      copy of countinghouse's own `.claude/skills/countinghouse-module/SKILL.md`,
      its doc references at the commit it was copied from (its first comment
      names it; `MODULE_SKILL` in `test/plugin.test.js` records that commit and
      the copy's sha256). In countinghouse, run
      `git diff <recorded commit> <the release tag> -- .claude/skills/countinghouse-module/SKILL.md <every docs/... file the copy links>`.
      Empty: the copy stands. Otherwise re-copy it at the tag's commit (the
      same header, its `docs/...` references as `blob/<that commit>/docs/...`
      links) and move `MODULE_SKILL`'s source and sha256 in the same commit;
      the test fails on a copy edited by hand.
    - Check: no `blob/master` link is left in either file; the module skill's
      diff is empty, or its re-copy is made; and both tests pass.
    - Evidence: the two commits, and the module skill's diff output (or its
      re-copy commit).

24. **The pinned countinghouse knows every held-back reason this ch-local
    writes.**
    - Why: start writes the held-back file the overview reads, and a
      runtime refuses that file whole when a reason in it is one it
      doesn't know. The overview then shows no held-back module's reason,
      though nothing about what loads changes. Every reason in ch-local's
      `lib/held-back.js` REASONS must be in the pinned countinghouse's:
      `gone` (an own module's copy not there at all) needs countinghouse
      c313b561 (#534) or later.
    - How: the machine check holds it. `node scripts/describe-release.js
      <tarballs> --check` reads the runtime's tarball in that directory,
      the pinned version, else its only `countinghouse-<version>.tgz`.
      From it the step reads `lib/held-back.js`'s one-line REASONS. It fails
      naming each reason the runtime lacks, and it also fails when there is
      no such tarball, the tarball holds another version than the pin's, or
      the line can't be read so. It checks reasons only. Every root and
      field ch-local writes came in the runtime with the reason it rides on
      (roots and `via` with `calls`, #490; `code` with `refused`, #525;
      `via` with `collision`). A new root or field needs this check widened
      with it.
    - Check: the step exits 0 on the release's tarballs with the runtime's
      beside them.
    - Evidence: the step's output, saved with the checklist.

36. **The MCP Registry listing describes this release.**
    - Why: server.json's description says what the listing answers for, by
      pack (it names CI failure triage today), and it is what people
      browsing or searching the registry read. A release that adds or
      renames a pack changes it.
    - How: the description, the title and the website link are business's
      current text. The description stays within the registry's 100
      characters. server.json's two versions move with package.json's.
    - Check: `test/mcp-registry.test.js` passes (the registry's schema, its
      own checks at publish as of the registry commit the test names, the
      name against `mcpName`, the versions), and the description is
      business's text for this release's packs. The test can't see a newer
      schema or newer checks: `mcp-publisher validate` at line 35 is the
      registry's own word.
    - Evidence: business's text, and the test's run.

## Reviews, Windows and the notes

16. **The pre-release trust-boundary review is done, and its findings are
    closed.**
    - How: the review of every trust boundary release 1 has: the shim and
      the session socket, the daemon, the sandbox, the settings dialog,
      upgrades from npm and the shim install. It includes the back-sweep
      over the 28 pull requests already merged.
    - Check: every finding is fixed, or ruled a residual and recorded in
      the specs.
    - Evidence: the review's report, with each finding's pull request or
      ruling.
17. **Windows is green, and hand-tested.**
    - How: once countinghouse #272 lands, the acceptance run's and the stdio
      job's Windows legs, then the maintainer's hand test of the Windows
      items.
    - Check:
      - both legs pass, and now gate;
      - the hand test covers the daemon on its named pipe, two sessions,
        rollback with the shim (`ch-shim.exe`), and uninstall.
    - Evidence: those CI runs, and the hand-test notes.
18. **The release notes' residuals match the specs'.**
    - How: compare the notes' residuals section with the residuals recorded
      in the specs and the design notes.
    - Check: the same residuals, each stated as precisely as the spec
      states it. They include at least:
      - audit mode lets a pack read outside its area, logged;
      - on Windows, another user can hold the pipe's pre-auth slots
        (availability only);
      - the same-user local residual, a client's configuration choosing
        the environment;
      - the Sigstore verifier is the last of its major version.
    - Evidence: the release notes, and the specs' residual sections.
    - Also: set `release.security` in lib/release-pins.json from the
      security fixes since the previous published release, in one line
      (rollback shows it before going back), or null for the first release,
      which has no published release before it to roll back to.

## Release day

In order. Every package is published to npm's `next` dist-tag first, the
bytes npm holds are checked, and only then does `latest` move. A failure
found on `next` costs those version numbers: the fix is a new patch version,
with the pins and floors moved to match.

25. **Each repository's docs are merged before its tag, and the tag is
    made on a green commit.**
    - How: the repository's docs changes (READMEs, links to the release's
      tag, item 23) merge first. Then its default branch's CI runs on the
      merge commit.
    - Check: the tag is made only once that CI is green on exactly that
      full commit sha, on a written go that names the repository, the tag and
      the sha. The tag goes on that sha, read from `origin`, never on a sha
      expected in advance.
    - A tag made before its docs merged has published the older README. It
      stands, and the docs ship as a docs-only patch version, whose code
      must be byte-for-byte the version before it (item 31 checks it), its
      version lines aside: package.json's, the plugin's and the marketplace
      entry's ref, each named in item 30's list.
    - Evidence: the go, and the CI run on the tagged sha.
26. **Each publish waits for approval, and shows on npm before the next
    tag.**
    - How: tags in dependency order: every part, each pack, countinghouse,
      ch-local's `shim-v<version>`, ch-local's release commit (item 28), then
      ch-local's `v<version>`. Each tag's publish job waits in `npm-release`
      (item 11) for the maintainer's approval.
    - Check: `npm view <package>@<version> version` prints the version and
      `npm view <package> dist-tags` shows `next` at it, before the next
      tag. npm can take 2 to 5 minutes to show a publish: ask again every
      15 seconds, for up to 5 minutes, before calling it missing.
    - Evidence: the approved runs and the two commands' output.
27. **The shim's seven packages are published from one green run.**
    - How: `shim.yml` on the `shim-v<version>` tag builds and tests all six
      targets, then asks for the publish approval.
    - Check: all six legs passed, and npm shows all seven packages at the
      version. A leg that fails skips the publish. Read its log first: a
      known timing-dependent test is re-run as that one failed job, on the
      same tag; any other failure stops the release. The tag is never moved
      or made again.
    - Evidence: the run, with any re-run job.
28. **The release commit pins exactly what npm holds, and the whole suite
    passes on it.**
    - How: once every package it pins is on `next`, the release commit fills
      lib/release-pins.json: each pin's integrity is checked three ways (the
      bytes' own sha512, `npm pack --json`, and `npm view <package>@<version>
      dist.integrity`), then the runtime lockfile, the module descriptions
      (items 21, 22, 24), and `release.security` (item 18). It removes any
      before-a-release text. The plugin's own version
      (`clients/claude-code/.claude-plugin/plugin.json`) moves with
      package.json's in the same commit: Claude Code updates an installed
      plugin only when that string changes (Claude Code's plugin docs,
      "Release a new version":
      https://code.claude.com/docs/en/plugins/host-marketplace), so a
      version that stood still would leave every install on its old copy.
      `test/plugin.test.js` pins it to package.json's.
    - Check:
      - the runtime lockfile's dependencies are the ones the release
        candidate ran, and any that moved is a stop until it is ruled on;
      - `describe-release --check` and the floors check pass;
      - ch-local's whole `npm test` passes, not only the files that read the
        pins most (a test that read the shipped pins and assumed them empty
        failed only there);
      - the commit merges through a PR whose CI passes on every leg.
    - Evidence: the step's output, and the PR's CI.
29. **A new or changed workflow has run before release day.**
    - How: run it on a scratch branch, and after it merges, read the push
      runs on the default branch.
    - Check: a run with jobs, finished green. A workflow file GitHub
      rejects never shows as a PR check: it fails only as a run with no jobs
      on the push.
    - Evidence: the scratch-branch run and the first push run.
30. **The release's expected differences are written down before the
    day.**
    - How: the gates in item 31 compare npm's tarballs with the release
      candidate's and refuse any difference not named in advance. Name each
      one for this release (docs, links to the tag, the pins, a ruled
      dependency move, a docs-only patch), in the gate's own list.
    - Check: the gates pass with only those differences. A difference found
      on the day is a stop, never a late addition to the list.
    - Evidence: the list, with the reason for each line.
31. **The gates pass on the bytes npm holds under `next`.**
    - How, read-only:
      - every package under `next` fetched, its integrity checked three ways;
      - the release folder rebuilt from the release's tags, and compared:
        the same tags give the same files (the shim binaries excepted, built
        by CI on npm);
      - `describe-release --check` on the pinned tarballs;
      - each pack and part against the release candidate (the same code),
        countinghouse and ch-local only by item 30's differences;
      - no published shim names a local home path (item 13);
      - a fresh install from npm in an empty home, then `status`.
    - Check: every gate passes.
    - Evidence: the gates' output, saved with the checklist.
32. **A fresh install works on Linux, macOS and Windows.**
    - How: `.github/workflows/latest-smoke.yml`, started by hand with the
      version (`next` before `latest` moves, `latest` after). On each system
      it installs `npx @countinghouse/ch-local@<version>` with the pack into
      an empty home, gives the credential, and makes one real
      `ci_failure_triage` call.
    - Check: each system's call returns an answer and a receipt.
    - Evidence: the run.
35. **The MCP Registry listing is published, once npm has the version and
    before `latest` moves.**
    - Why before `latest`: a listing the registry refuses holds the release
      while it can still stop. The listing names the exact version, which
      npm serves under `next` as well, so it works even if `latest` is then
      held. A publish to the registry is outward and hard to undo, so this
      line comes after the gates on what npm holds (31, 32).
    - How: the maintainer, with their own GitHub login (the registry checks
      an `io.github.mchen6/` name against it), in the package npm holds
      under `next`, unpacked in a temporary folder (`npm pack
      @countinghouse/ch-local@<version>`, then its `package/`), so what is
      listed is what npm has: `mcp-publisher validate`, `mcp-publisher login
      github`, then `mcp-publisher publish`. The registry checks that npm
      holds `@countinghouse/ch-local` at server.json's version, and that its
      `mcpName` is server.json's `name`. Development never runs it.
    - The first listing is 1.1's: the 1.0 versions on npm carry no
      `mcpName`, so the registry can't list them.
    - Check: `validate` passes, and `publish` reports the listing published
      at the version.
    - Evidence: the three commands' output.
33. **`latest` moves last, to exactly the gated versions.**
    - How: the maintainer, with their own npm login and two-factor
      authentication (trusted publishing can't move a dist-tag): `npm
      dist-tag add <package>@<version> latest` for every package.
    - Check: each package has its version on npm with provenance, `next`
      names it, and afterwards `latest` does too.
    - Evidence: `npm view <package> dist-tags` for every package.
34. **Each placeholder is deprecated once `latest` names the release.**
    - Why: a package npm had never seen before the release holds its
      one-time placeholder (item 14) beside the release, and an install of
      that version gets an empty package.
    - How: the maintainer, with their own npm login: `npm deprecate
      <package>@0.0.1-placeholder.0 "Placeholder for the first release;
      install the latest version."` for each such package. Exactly that
      version: never a range, never a release version, and never npm's own
      `0.0.0-stage` stub, which isn't ours.
    - Check: `latest` names the release version first (item 33), and
      afterwards `npm view <package>@0.0.1-placeholder.0 deprecated` prints
      the message for each.
    - Evidence: that command's output for every such package.

## After the tag

19. **The released packages verify as an upgrade would.**
    - How: a clean `ch-local install` from npm, with no `--from`.
    - Check: every package is fetched by its pin, and its provenance
      verifies under the shipped Sigstore root. That includes the native
      shim for the system it runs on.
    - Evidence: the install's output on each system.
