# Boundary: Project memory

Stores project tasks, runs, changes, checks, bugs, conversations and owner-confirmed rules in one local SQLite database.
Evidence stays in append-only rows and the current task, run and bug rows summarize it.
Rule confirmation requires `{ kind: 'owner', evidence: 'ipc:memory:rule-confirm:<nonce>' }`.
The first writable open that needs `run_facts` adds the append-only table and its indexes to the v5 schema in place.
It keeps input origins, control receipts, interventions, stops and withdrawals outside the user timeline and search.
A provider-session query includes every dispatch using the same worker conversation, including later dispatches that resume it.
A future schema is unavailable to readers. Writers can use the durable queue in that case.
Both text backup generations store the extra table in the checksummed `runFacts` header field.
A run's steps live in `run_steps`, `run_step_heads` and `run_steps_since`, added in place the same way. They are a rewritable view, not evidence:
updated by step ID, merged past 300 steps, written without the durable queue and left out of the text backups.

`createMainMemory().recordControlFact(project, cwd, fact)` returns `true` after synchronously queuing a control, or a promise for the result of a bounded SQLite write.
The caller waits before delivery. If both attempts fail, the desktop reports the failure and returns `false`.
`createMainMemory().appendRunSteps(runId, steps, { project, cwd })` writes a batch on the memory thread, in arrival order, and resolves
`{ revision, current }`, or null for an SSH project, a closing host or a database that cannot take it. The main thread never opens the database for steps.
The room history reader pages prior conversation entries within a bound terminal and provider session.
The Git and CI synchronizer is used inside the memory host.
It joins admitted role results and matches snapshot entries to durable records only when the evidence identifies one row.

## Owns
- `electron/features/memory/**`

## Interface
- `resolveDbPath` (`electron/features/memory/db.cjs`) — resolve local and desktop SSH paths. Keep pre-Git memory private and in place until a Git database exists. Return the Git team directory for runtime state and legacy import.
- `openMemoryDb` (`electron/features/memory/db.cjs`) — synchronous handle exposing prepare, exec and close. Check available and reason before using SQL. Desktop and dispatch writers use waitForLock false. `runInTx` runs an immediate transaction for a synchronous callback. `spoolWrite` keeps a durable queued write and `drainSpool` replays it idempotently.
- `createMemoryWriter` (`electron/features/memory/write.cjs`) — accept trusted role, owner and CI evidence and keep recovery receipts. `run_fact` writes idempotent observations. `appendRunSteps(runId, steps, removed)` stores folded steps and returns `{ revision, current }`, or null when the database cannot take them. `provesOwnerTaskAction` checks the stored author, source, task and handback time.
- `createMemoryReader` (`electron/features/memory/query.cjs`) — read project context and format recent role findings within a byte budget. `listWorkerSessions` lists proven role sessions. `listRunFacts` reads by run, all runs of a provider session, or exact message IDs. `runView` assembles one run with its steps and progress for the member window. `codeFingerprint` hashes tracked and Git-visible untracked checkout files by path, kind and content.
- `readLeadHandoff` (`electron/features/memory/owner-inputs.cjs`) — read whole proven owner messages and confirm that the preceding reply reached storage.
- `importLegacyProject` (`electron/features/memory/import-legacy.cjs`) — import old team, conversation and Git sources into deterministic rows. Check each team's legacy file against stored evidence for cleanup.
- `listLegacyFiles` (`electron/features/memory/legacy-files.cjs`) — find historical team projections, check their file identities and read their formats for migration.
- `cleanupLegacyFiles` (`electron/features/memory/legacy-cleanup.cjs`) — remove verified historical projections after refreshing both backups and checking active roles and file identity.
- `exportBackupJsonl` (`electron/features/memory/backup.cjs`) — export a consistent v5 snapshot. `rebuildFromBackup` restores it and replays newer durable writes.
- `createBackupScheduler` (`electron/features/memory/backup.cjs`) — schedule desktop backup exports and cap exit waiting.
- `registerMemoryIpc` (`electron/features/memory/ipc.cjs`) — desktop integration and main-window identity checks. `memory:run-view` reads one run; SSH runs answer remote.
- `roomRecord` (`electron/features/memory/room-records.cjs`) — storage shapes and readers for room entries, delivery proofs and handbacks.

## May import
- `electron/boundaries.cjs` — repository file scope syntax.
- `electron/file-retry.cjs` — bounded retry of a durable queued write when Windows briefly holds the spool file.
- `electron/features/run-steps/run-steps.mjs` — step vocabulary and the progress of a run, loaded by one loader in the writer when steps are written or read; beside the dispatch helper it is the carried `.cjs` copy.

## Invariants
- Concurrent WAL writes preserve evidence — durable appends across processes — test: `tests/memory-db.test.cjs` › "four processes initialize and write"
- The desktop retries locked opens and drains durable writes, including a committed file still waiting to move into recovery. A receipt preserves one copy and queuing is silent — test: `tests/memory-db.test.cjs` › "unavailable runtimes queue writes" — test: `tests/memory-ipc.test.cjs` › "a busy project silently queues the terminal reply and retries after the lock clears without another request"
- Role completion leaves task verification to evidence — owner confirms acceptance — test: `tests/memory-db.test.cjs` › "role completion keeps realization unverified"
- Confirmed owner rules keep their history — only owner actions write — test: `tests/memory-db.test.cjs` › "rules refuse non-owner writes"
- Fingerprints key check reuse and surface current failures across tasks — test: `tests/memory-db.test.cjs` › "code state detects tracked"
- Protection failures retain the observed run and move the current task to changes requested during handback, including replay — test: `tests/memory-dispatch.test.cjs` › "an unreadable database replays the handback, regression and task status together"
- Legacy links need evidence and stable keys. Cleanup checks coverage, both backups, the live board and file stamps, and preserves runtime directories. A cleared project with an unchanged archive reuses its imports and backups — test: `tests/memory-import-legacy.test.cjs` › "legacy sources join only proven IDs and sessions" — test: `tests/memory-legacy-cleanup.test.cjs` › "legacy deletion waits for an empty board, backs up every projection, and keeps malformed or nonregular files" — test: `tests/memory-ipc.test.cjs` › "reopening a project whose legacy files were removed keeps both backups and the import stamp"
- Recovery retains damaged files and newer writes. Source processes refuse their own checkout's Git record path before opening the database, creating backup directories, locking or replaying writes — test: `tests/memory-backup.test.cjs` › "corrupt databases rebuild" — test: `tests/memory-self-guard.test.cjs` › "direct backup export and rebuild refuse source memory before creating any destination"

## Not ours
- Capturing the code fingerprint at role admission and handback — Dispatch.
- Showing failures and choosing which checks to run — Dispatch and role tools.
- Authenticating native user actions and displaying recovery warnings — App shell.
- Carrying SSH events to the desktop — SSH worker.
