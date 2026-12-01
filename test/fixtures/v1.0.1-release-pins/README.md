# ch-local 1.0.1's release-pins validator

Every released ch-local checks a release's `release-pins.json` before it installs anything, and refuses the
whole release over any rule it breaks. A later ch-local may loosen its own validator; a 1.0.1 home never will.
So `test/release-pins.test.js` runs the shipped file through 1.0.1's validator as well as the current one.

- `lib/release-pins.js`, `lib/names.js`, `lib/release-tags.js`, `lib/semver-order.js`, `lib/clean-text.js`:
  verbatim from the tag `v1.0.1` (`git show v1.0.1:lib/<file>`).
- `lib/credential-store.js` and `lib/describe-module.js`: only what `parseReleasePins` reads from them
  (`VARIABLE` and `isOrigin`; `ROLE`), each line verbatim from `v1.0.1`. The rest of those files is never reached
  from `parseReleasePins`.

Check against the tag: `for f in release-pins names release-tags semver-order clean-text; do git show v1.0.1:lib/$f.js | diff - test/fixtures/v1.0.1-release-pins/lib/$f.js; done`
prints nothing. Without the tag (CI's checkout), the test pins each file's sha256: the five whole files' are what
`git show v1.0.1:lib/<f>.js | sha256sum` prints, the two trimmed ones' are pinned as they are (their lines are
`git show v1.0.1:lib/credential-store.js | sed -n '56p;70,75p'` and `git show v1.0.1:lib/describe-module.js | sed -n 21p`).
Never edit these files: they are what 1.0.1 runs.

Each later release adds its own parser beside this one (`test/fixtures/v<version>-release-pins`), checked the same
way, for as long as that release can still upgrade: a release must pass every parser that can still take it.
