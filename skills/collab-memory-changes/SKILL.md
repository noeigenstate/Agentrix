---
name: collab-memory-changes
description: Use when changing or reviewing the collaboration memory (electron/features/memory, the dispatch and role tools that write it, the main-process writers that feed it), or before a stable release that carries such a change. Covers what must always hold, how to check a change against a copy of real data, the registries a change usually breaks, and how to split the work between roles.
---

# Changing the collaboration memory

One SQLite database per project holds tasks, runs, changes, checks, bugs and the conversation: `<git common dir>/agentrix/memory.db`, or `<project>/.agentrix/memory.db` outside Git. Each CLI's own memory is not in it.

## What must always hold
Use these four as acceptance checks for every change. A finding that breaks one is a defect, whatever the tests say.
1. No repeated test: a check result is reusable only when it really ran on the current code (`reusable: true`). An inferred code state is shown for reference and never skips a run.
2. No undone fix: a fixed bug carries a protecting check; a hand-back that fails it is a regression of that run and sends the task back.
3. No lost record: start, hand-back and state changes survive a locked database, a killed process and a damaged file (queue, receipts, text backup, rebuild).
4. No wrong record: who said or changed something is stored only with proof. Unknown stays unknown. A hand-back is only handed back; verified needs program evidence; accepted needs the owner, later than the last hand-back.

## Historical team records

Agentrix has stopped writing `journal.jsonl`, `memory.jsonl` and their archives, `memory.md` and `memory.legacy.md`.
The database stays at v5. Writable opens add the append-only `run_facts` table for input origins, control receipts, interventions, stops and withdrawals.
Both text backup generations carry these facts in the checksummed `runFacts` header field. The 1.6.8 reader restores the ordinary v5 rows.
Writable opens add the owner extraction key column in place and install the keyed catalog. Its manual revisions and replacement or summary edits
are append-only and travel in the checksummed `memoryKeyRevisions` and `memoryKeyEdits` fields of both backups.
Desktop controls wait for a durable queue file or a SQLite commit before delivery. A failure of both writes is reported and the control can proceed.
Before deleting an old file, verify every record is stored or explicitly retired, confirm both text backups cover it,
check for active roles and recheck the file's identity and timestamps. Keep the file when any check fails.
Always preserve the runtime directories `board/`, `detached/`, `inbox/` and `scope-quarantine/`.

## Isolate tests from real project records

Source code refuses its own checkout's Git record directory with `memory_db_self_guard` before opening the database,
creating backup directories, locking or queuing writes. `AGENTRIX_ALLOW_SELF_MEMORY=1` is an explicit opt-in for a source
session. Leave it unset in tests. Initialize an independent Git repository for every temporary project that opens a
file-backed record database, including temporary projects inside the checkout. Use `initMemoryTestGit` to verify that
Git resolves the fixture's own common directory before opening the database.

## Real data finds what unit tests do not
1.6.8-beta.1 passed 5,900 tests on four platforms. Ten minutes of real use showed duplicated rounds, ids containing `undefined`, owner messages stored as system notices and 1,960 receipts never pruned. Two read-only reviews then found about fifty more defects.

Before a stable release with a memory change:
- Install the beta, use it in a real project, then audit a **copy** of that project's database folder. Copy `memory.db`, `-wal` and `-shm` together. Never open the original for writing, never lock or delete it, and keep its content out of committed files and fixtures.
- Count, do not sample: integrity and foreign keys, rows per table, timeline by kind and speaker, duplicates (same session, turn, kind, speaker and body), ids or fields holding `undefined`, receipts against the latest backup, WAL size.
- After a schema change, open the copy with the new code and report the same numbers before and after, and the migration time.
- Audit again after the installed app itself has upgraded and restarted: migrating a copy does not run the writers that start with the app. The beta.2 copy migrated clean, and the real upgrade then stored five inputs twice within three seconds (Claude Code logs a message sent mid-turn both as a `queued_command` attachment and as a `queue-operation`, about 50 ms apart, with different ids). Look for pairs with the same session and body recorded close together whatever their turn id, and compare `recorded_at` with the time of the upgrade.
- Electron's `node:sqlite` reads it: run a script with the project's Electron and `ELECTRON_RUN_AS_NODE=1` when the system Node is too old.

## Registries a change usually breaks
Roles working in parallel may not edit these; one role updates them at the end, reading each call site.
- `tests/fixtures/codex-launch-sites.json`: every new or changed child-process or statement call in `memory/*.cjs` and `electron/app/process-lifecycle.cjs`. Regenerate with `node scripts/generate-codex-launch-sites.cjs --write`, then review the diff line by line.
- `scripts/affected-tests-map.json`: whole-file signatures of `memory/db.cjs`, `integration/dispatch.cjs`, `integration/dispatch-outbox.cjs`, `native-session/host-inputs.cjs`, `terminal-events/shell-events.cjs`. Re-pin with `node scripts/affected-tests.mjs --repin <file>`.
- `tests/undeclared-names.test.cjs`, `self-format-guard`, `test-hygiene`, `cli-branch-guard`, `boundary-dispatch` (size of what the SSH worker carries): run them after the last change, not per role.

## Tests that only fail on CI
- Windows runners give `TEMP` as an 8.3 short path. Build expected paths with `fs.realpathSync.native`, and watch folders by their real path. Reproduce with `CI=true`, `AGENTRIX_TEST_TIMEOUT_SCALE=2` and `TEMP`/`TMP` set to the short form of a long-named folder (keep that folder name short enough for tools limited to 260 characters).
- A test that awaits a child process with no deadline holds the whole job until its time limit when the child stalls once (macOS, `tests/lab-engine.test.cjs`, 27 minutes, nothing in the log). Bound the wait, kill the child, and report its exit state, which pipes were still open and the output so far.
- Timing: use `tests/helpers/latency-budget.cjs`. Budgets are strict off CI and only a stall ceiling on CI. Run timing tests one file at a time: three roles testing at once pushed a 15 ms budget to 19 ms.

## Splitting the work
The files divide cleanly, and roles given these parts did not collide:
- `memory/write.cjs`, `db.cjs` (writes, states, schema) and `memory/query.cjs`, `import-legacy.cjs`, `backup.cjs`, `ipc.cjs` (reads, import, backup);
- `integration/**` (dispatch, role tools, role card);
- `electron/app`, `terminal-events`, `native-session` (what the main process records);
- `src/**` (reading view).

Agree the interface first when a change crosses parts: a new timeline kind, an error code the dispatch must refuse on, a tool parameter. Give each role its own existing test files to add to. In a shared folder a role's ending may say "OUT OF SCOPE … author unknown" for files other roles changed; that is not overreach. End with one role alone in the folder that updates the registries and runs every related test file serially in both environments.
