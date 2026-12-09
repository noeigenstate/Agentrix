# Boundary: Project memory

Stores project tasks, runs, changes, checks, bugs, conversations and owner-confirmed rules in one local SQLite database.
Evidence stays in append-only rows and the current task, run and bug rows summarize it.
Rule confirmation requires `{ kind: 'owner', evidence: 'ipc:memory:rule-confirm:<nonce>' }`.
The first writable open that needs `run_facts` adds the append-only table and its indexes to the v5 schema in place.
It keeps input origins, control receipts, interventions, stops, withdrawals and `role-result-read` observations (metadata only, never answer text) outside the user timeline and search.
A provider-session query includes every dispatch using the same worker conversation, including later dispatches that resume it.
A future schema is unavailable to readers. Writers can use the durable queue in that case.
Both text backup generations store the extra table in the checksummed `runFacts` header field.
A backup an older release wrote may also carry the retired keyed memories there (`memoryKeyRevisions`, `memoryKeyEdits`): restore checks their shape and reads past them.
A run's steps live in `run_steps`, `run_step_heads` and `run_steps_since`, added in place the same way. They are a rewritable view, not evidence:
updated by step ID, merged past 300 steps, written without the durable queue and left out of the text backups.
Their optional redacted memory metadata lives in a nullable column added on the first writable open. Older rows and read-only databases without that column remain readable.
Nothing derived is stored. A stale wait, a settled task, a placeholder bug and a superseded failed check are predicates over the evidence rows
(`predicates.cjs`), computed when a board, a role brief or a handoff is read. No model is called from this module and nothing here writes shared knowledge.
Earlier releases kept a knowledge layer in the same database: digests, annotations, extractions and keyed memories with their search tables, triggers and view.
The first writable open of such a database drops those objects in one transaction and names no evidence table and not `rules`.
A read-only open leaves the file as it is and reads none of them. A write to the keyed memories still waiting in the durable queue is acknowledged on replay and stores nothing.
The idle check runs on the memory thread once a project has had no write for a minute and no request is in flight. An open run row counts as a running role only while
its helper's entry on the team board (`board/<run id>.json`) names a living process. Opening a project and each idle check end rows whose helper is gone through the
writer with `end_reason` `no_living_worker`; while the durable queue still holds writes those rows stay open. Without a board (SSH, no Git team folder) every open row counts.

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
- `openMemoryDb` (`electron/features/memory/db.cjs`) — synchronous handle exposing prepare, exec and close; `resolveDbPath` resolves local and desktop SSH paths, keeps pre-Git memory private until a Git database exists, and returns the Git team directory. Check available and reason before using SQL. Desktop and dispatch writers use waitForLock false. `runInTx` runs an immediate transaction. `spoolWrite` and `drainSpool` keep and replay durable queued writes idempotently.
- `createMemoryWriter` (`electron/features/memory/write.cjs`) — accept trusted role, owner and CI evidence and keep recovery receipts. `run_fact` writes idempotent observations. `appendRunSteps(runId, steps, removed)` stores folded steps and returns `{ revision, current }`, or null when the database cannot take them. `provesOwnerTaskAction` checks the stored author, source, task and handback time.
- `createMemoryReader` (`electron/features/memory/query.cjs`) — read project context, handoff, `search` and `getEntry` over the evidence records, `fileHistory`, `taskBoard`, `listWorkerSessions`, `listRunFacts`, `runView`, `formatRecentRoleFindings` and `codeFingerprint`. `excludedBoardTasks` names the stale waits and settled tasks a board leaves out.
- `readLeadHandoff` (`electron/features/memory/owner-inputs.cjs`) — read whole proven owner messages and confirm that the preceding reply reached storage. `readLeadProjectContext` builds the lead-switch sections from the records alone: owner rules, tasks, open issues and failed checks, each with its total before caps.
- `importLegacyProject` (`electron/features/memory/import-legacy.cjs`) — import old team, conversation and Git sources into deterministic rows. Check each team's legacy file against stored evidence for cleanup.
- `listLegacyFiles` (`electron/features/memory/legacy-files.cjs`) — find historical team projections, check their file identities and read their formats for migration.
- `cleanupLegacyFiles` (`electron/features/memory/legacy-cleanup.cjs`) — remove verified historical projections after refreshing both backups and checking active roles and file identity.
- `exportBackupJsonl` (`electron/features/memory/backup.cjs`) — export a consistent v5 snapshot; `rebuildFromBackup` restores it and replays newer durable writes; `createBackupScheduler` schedules desktop backup exports and caps exit waiting.
- `registerMemoryIpc` (`electron/features/memory/ipc.cjs`) — desktop integration, main-window identity checks, `createMainMemory` and the idle check on the memory thread (`createIdleScheduler`: it yields to incoming requests and is cancelled at once on flush). `memory:run-view` reads one run; SSH runs answer remote.
- `roomRecord` (`electron/features/memory/room-records.cjs`) — storage shapes and readers for room entries, delivery proofs and handbacks.

## May import
- `electron/boundaries.cjs` — repository file scope syntax.
- `electron/file-retry.cjs` — bounded retry of a durable queued write when Windows briefly holds the spool file.
- `electron/features/run-steps/run-steps.mjs` — step vocabulary and the progress of a run, loaded by one loader in the writer when steps are written or read; beside the dispatch helper it is the carried `.cjs` copy.
- `electron/features/team/run-liveness.cjs` — the one read-only query of whether a registered role run still has a living process; the idle check asks it and orphan rows are closed from it.
- `electron/session-files.cjs` — locate an authenticated user's standalone dispatch receipt directory when there is no Git team folder.

## Invariants
- Concurrent WAL writes preserve evidence — durable appends across processes — test: `tests/memory-db.test.cjs` › "four processes initialize and write"
- The desktop retries locked opens and drains durable writes, including a committed file still waiting to move into recovery. A receipt preserves one copy and queuing is silent — test: `tests/memory-db.test.cjs` › "unavailable runtimes queue writes" — test: `tests/memory-ipc.test.cjs` › "a busy project silently queues the terminal reply and retries after the lock clears without another request"
- Role completion leaves task verification to evidence and confirmed owner rules keep their history; only owner actions accept tasks or write rules — test: `tests/memory-db.test.cjs` › "role completion keeps realization unverified" — test: `tests/memory-db.test.cjs` › "rules refuse non-owner writes"
- Fingerprints key check reuse and surface current failures across tasks — test: `tests/memory-db.test.cjs` › "code state detects tracked"
- Protection failures retain the observed run and move the current task to changes requested during handback, including replay — test: `tests/memory-dispatch.test.cjs` › "an unreadable database replays the handback, regression and task status together"
- Legacy links need evidence and stable keys. Cleanup checks coverage, both backups, the live board and file stamps, and preserves runtime directories. A cleared project with an unchanged archive reuses its imports and backups — test: `tests/memory-import-legacy.test.cjs` › "legacy sources join only proven IDs and sessions" — test: `tests/memory-legacy-cleanup.test.cjs` › "legacy deletion waits for an empty board, backs up every projection, and keeps malformed or nonregular files" — test: `tests/memory-ipc.test.cjs` › "reopening a project whose legacy files were removed keeps both backups and the import stamp"
- Recovery retains damaged files and newer writes. Source processes refuse their own checkout's Git record path before opening the database, creating backup directories, locking or replaying writes — test: `tests/memory-backup.test.cjs` › "corrupt databases rebuild" — test: `tests/memory-self-guard.test.cjs` › "direct backup export and rebuild refuse source memory before creating any destination"
- A writable open removes the knowledge layer of earlier releases in one transaction and leaves every evidence table and `rules` row for row; a read-only open changes nothing and still reads the evidence. Boards, briefs and handoffs leave out stale and settled records by predicates computed at read time, and nothing derived is stored — test: `tests/memory-db.test.cjs` › "a writable open drops the retired knowledge layer in place on v5 and leaves every evidence row; a read-only open leaves the file alone" — test: `tests/memory-predicates.test.cjs` › "the handoff board, open issues and failed checks are filtered from evidence at read time and nothing derived is stored"


## Not ours
- Capturing the code fingerprint at role admission and handback — Dispatch.
- Showing failures and choosing which checks to run — Dispatch and role tools.
- Authenticating native user actions and displaying recovery warnings — App shell.
- Carrying SSH events to the desktop — SSH worker.
