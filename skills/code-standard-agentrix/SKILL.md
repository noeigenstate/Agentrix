---
name: code-standard-agentrix
description: Extends the system code-standard skill for the Agentrix repository — use whenever writing, refactoring or reviewing code in this repo, after the system code-standard, and put both in every worker brief. Adds only this repo's checks; where it conflicts with the system skill, the system skill wins.
---

# Code standard — Agentrix additions

The base is the system `code-standard` skill (its source in this repo is `resources/skills/code-standard/SKILL.md`):
read and follow it first. This extension adds only what is particular to this repository.

## Additions

1. **Review every diff.** The lead reviews each worker's diff against the system code-standard before accepting it, and
   sends a diff that breaks it back with the specific lines. Both skills go into every worker brief.
2. **Stay in the module.** A change stays inside its module's `BOUNDARY.md` scope (`skills/module-boundary`); a change
   that needs another module is split or the boundary is changed first by the architect.
3. **Check each stage.** Run the repo's type check (`npx tsc --noEmit -p .`) and the tests touched by the change before
   handing a stage back; unit tests passing is the minimum, not the acceptance.
4. **Keep behaviour.** Refactors keep existing behaviour and external interfaces, and the tests that pin them still pass.
5. **No personal data.** Committed files hold no names, emails, user names, home paths, hosts or keys; write `<home>`,
   `<user>`, `<host>`, `<secret>`.
6. **Import the code under test.** New tests import the module. They never slice source text to run it in a `vm`.
7. **Share seat and other cross-process rules.** Keep each rule used by main and renderer in one shared `.mjs` module.
8. **Remove compatibility members.** Remove a deprecated or compatibility member within one release of the change that replaced it.
9. **Keep changes short.** Changed lines stay under 200 characters. New or changed functions stay under 80 lines.
10. **Fix at the root.** Every fix removes the mechanism that produces the failure, not the place it shows.
    - Name the cause first: the one design choice or line that makes the failure possible, stated in the report.
    - Not a fix: a new button or message beside the failure, a wider version allowlist, a retry, a longer timeout,
      a special case for the reported input, or hiding the error.
    - Search for every other place the same cause produces a failure and fix them in the same change.
    - Add a test that fails while the cause exists, not only on the reported symptom.
    - When the root lies outside the task's scope, stop and report it with what it needs. Do not hand back a patch.
    - Example: removing an attached picture typed keys into the CLI's input, allowed for one CLI version only, so
      it failed on every other version. The fix kept pictures in the app until Send; it did not add a version.
11. **Tests hold on every platform.** Windows skips the POSIX owner and mode checks, so a test that passes here can
    fail on macOS and Linux.
    - A folder that holds a pane bootstrap (`pane.json`) is owner-only: create it with `fs.mkdtempSync` or
      `fs.mkdirSync(dir, { mode: 0o700 })`, and write private files with `{ mode: 0o600 }`. `lead-runs` refuses a
      bootstrap in a folder others can enter and returns nothing, so the test fails far from the cause.
    - Take the platform, the home folder and line endings from an injected value or the fixture, never from the host.
    - Example: four new role-run tests passed on Windows and failed on all three POSIX jobs because their runtime
      folder was created with the default mode.
12. **Run tests outside the pane's team.** A terminal inside Agentrix carries `AGENTRIX_BOOTSTRAP`, `AGENTRIX_SEATS`,
    `AGENTRIX_SHIMS`, `AGENTRIX_SHIM_NODE` and `AGENTRIX_DISPATCH_DEPTH`. A test that passes `process.env` on to a role
    run then reports a fixture run to the owner's live app. Run tests with these unset
    (`env -u AGENTRIX_BOOTSTRAP -u AGENTRIX_SEATS -u AGENTRIX_SHIMS -u AGENTRIX_SHIM_NODE -u AGENTRIX_DISPATCH_DEPTH node --test …`),
    and a test that starts a role run passes an env without `AGENTRIX_*`.
13. **Mind the role helper's budget and pins.** `integration/dispatch.cjs`, `role-tools.cjs` and `role-artifacts.cjs`
    go to SSH servers together and must leave a quarter of `DISPATCH_HELPER_BYTES` free
    (`tests/boundary-dispatch.test.cjs`): keep new text in them short. A file whose dynamic loads are pinned by its
    whole text (`dynamicLoads` in `scripts/affected-tests-map.json`) needs `node scripts/affected-tests.mjs --repin <file>`
    after any edit that adds no load.
14. **Run the repo guards before handing back.** Eight guard files read the whole repository, so a change to any file
    can fail them, and a task's own tests never run them. Every builder runs them with item 12's env before handing a
    stage back (88 tests, about 22 seconds):
    `node --test --test-timeout=60000 tests/test-hygiene.test.cjs tests/main-carve-out.test.cjs
    tests/fake-cli-contract.test.cjs tests/memory-fixture-isolation.test.cjs tests/cli-branch-guard.test.cjs
    tests/module-boundaries.test.cjs tests/affected-tests.test.cjs tests/i18n-coverage.test.cjs`
    - A guard that fails is fixed in the code. Its allowlist or baseline is never widened.
    - Example: in 1.6.12-beta.21 no role ran them during the SSH work; the release run found 10 CLI name
      comparisons, 5 same-name wrappers in `main.cjs`, an unregistered fake CLI, 3 tests with fixtures inside the
      repository and 7 tests with fixed waits, and fixing them at the end took four more role runs.
