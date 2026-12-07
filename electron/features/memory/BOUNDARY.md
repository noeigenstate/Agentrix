# Boundary: Project memory

Stores project tasks, runs, changes, checks, bugs, conversations and owner-confirmed rules in one local SQLite database.
Evidence stays in append-only rows and the current task, run and bug rows summarize it.
Rule confirmation requires `{ kind: 'owner', evidence: 'ipc:memory:rule-confirm:<nonce>' }`.
The first writable open that needs `run_facts` adds the append-only table and its indexes to the v5 schema in place.
It keeps input origins, control receipts, interventions, stops, withdrawals and `role-result-read` observations (metadata only, never answer text) outside the user timeline and search.
A provider-session query includes every dispatch using the same worker conversation, including later dispatches that resume it.
A future schema is unavailable to readers. Writers can use the durable queue in that case.
Both text backup generations store the extra table in the checksummed `runFacts` header field.
The first writable open also adds the extracted-owner key column with ALTER and installs the project memory catalog.
Manual memory revisions and their replacement and summary edits are append-only, with both backup generations covering them.
The catalog combines active manual keys and proven owner decisions, requirements and corrections in at most 4,000 characters.
Consolidation may shorten a catalog summary or replace a key. The stored note text and quote stay unchanged.
A run's steps live in `run_steps`, `run_step_heads` and `run_steps_since`, added in place the same way. They are a rewritable view, not evidence:
updated by step ID, merged past 300 steps, written without the durable queue and left out of the text backups.
Their optional redacted memory metadata lives in a nullable column added on the first writable open. Older rows and read-only databases without that column remain readable.
Derived consolidation outputs live in `memory_digests`, `memory_digest_sources`, `memory_annotations`, `digest_search_index` and `consolidation_state`,
and derived extraction outputs live in `memory_extractions`, `memory_extraction_sources`, `extraction_search_index` and `consolidation_runs`,
added in place on v5 the same way: rewritable, excluded from the durable queue and text backups, never mutating evidence tables or `rules`, and wipeable for full rebuild.
The memory worker never spawns CLI processes; it pre-filters and scrubs batches, then sends `memory_llm_request` to the main thread (`runMemoryCall`) and persists validated results from `memory_llm_response`.
Memory-model calls have no per-day count: a batch the model answered is never sent again, a failed call backs off through the runner's cooldown,
and each project runs one memory-model call at a time.
Model consolidation ("dream") is the only consolidation that calls the memory model. It runs while idle once 24 hours have passed since the last
completed run and 5 lead conversations gained records since then (role runs do not count), scans for sessions at most every 10 minutes, and holds a
per-project lock in `consolidation_state` (`dream.*` keys, kept across a wipe) that a live holder keeps for at most an hour; a failed call only releases it.
Each run covers the period since the last completed run (the first run: the last 7 days) and fills a scrubbed input of about 200k characters
by priority: active owner extractions and open commitments, then project facts, then `topic_summary` and `issue_cluster` digests, then the
period's owner records and role runs with an answer or findings, taken one per day of the period in turn and sent newest first.
What does not fit is not carried over; the cursor moves to the period's end. Annotations are not sent.
Owner and role extraction take only owner messages and role reports from the last 7 days; the owner cursor continues within that window.
It applies only validated operations to extraction status, supersession and summaries and to digest status (never owner wording, evidence or
`rules`); a cited source must be a record it sent, and a commitment closes only on a later record than its own source. It logs each run's
operations in `consolidation_runs.detail_json`, a column it adds in place. A rebuild keeps that log and makes the logged decisions again.
Idle jobs (rule consolidation, extraction, dream) wait while a role really runs: an open run row counts only while its helper's entry on the
team board (`board/<run id>.json`) names a living process. Opening a project and each idle check end rows whose helper is gone through the
writer with `end_reason` `no_living_worker`, unless the durable queue still holds writes. Without a board (SSH, no Git team folder) every open row counts.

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
- `createMemoryReader` (`electron/features/memory/query.cjs`) — read project context, handoff, `catalog`, exact-key `recall`, `listRelevantExtractions`, `search` (including keyed memories), `getEntry` (including digests and extractions with sources), `fileHistory` (attaching relevant extractions), `listActiveDigests`, `readAnnotations`, `countPendingRuleCandidates`, `listWorkerSessions`, `listRunFacts`, `runView`, `formatRecentRoleFindings` and `codeFingerprint`.
- `readLeadHandoff` (`electron/features/memory/owner-inputs.cjs`) — read whole proven owner messages and confirm that the preceding reply reached storage. `readLeadProjectContext` builds lead-switch sections with extracted owner decisions and requirements, open commitments, consolidated clusters, key conclusions, candidate counts and period summaries.
- `importLegacyProject` (`electron/features/memory/import-legacy.cjs`) — import old team, conversation and Git sources into deterministic rows. Check each team's legacy file against stored evidence for cleanup.
- `listLegacyFiles` (`electron/features/memory/legacy-files.cjs`) — find historical team projections, check their file identities and read their formats for migration.
- `cleanupLegacyFiles` (`electron/features/memory/legacy-cleanup.cjs`) — remove verified historical projections after refreshing both backups and checking active roles and file identity.
- `exportBackupJsonl` (`electron/features/memory/backup.cjs`) — export a consistent v5 snapshot; `rebuildFromBackup` restores it and replays newer durable writes; `createBackupScheduler` schedules desktop backup exports and caps exit waiting.
- `registerMemoryIpc` (`electron/features/memory/ipc.cjs`) — desktop integration, main-window identity checks, `createMainMemory({ runMemoryCall })` LLM bridge (`memory_llm_request`/`memory_llm_response`), `extractCatchUp(projectId, { timeoutMs })`, and idle background consolidation and extraction on the memory thread (yielding and cancelling on incoming requests, skipping Git for SSH, cancelling immediately on flush). `memory:run-view` reads one run; SSH runs answer remote.
- `roomRecord` (`electron/features/memory/room-records.cjs`) — storage shapes and readers for room entries, delivery proofs and handbacks.
- `consolidateStep` (`electron/features/memory/consolidate.cjs`) — Tier-1 rule-based sliced consolidation engine (`wipeConsolidation`, `rebuildConsolidation`, `getConsolidationState`), extraction maintenance (topic dedupe, stale facts, fulfilled/expired commitments, owner-quote rule candidates), full wipe/rebuild with retraction preservation, and shared predicates (`isStaleWaitingTask`, `isPlaceholderBug`, `isSupersededFailedCheck`, `supersededCheckVerdict`). Model consolidation lives beside it: `checkDreamDue` and `runDream` in `dream.cjs`, its operations in `dream-ops.cjs`.
- `extractOwnerBatch` (`electron/features/memory/extract.cjs`) — owner and role extraction batches (`extractRoleBatch`, `retractExtraction`, `wipeExtractions`, `loadRetractedKeys`, `pendingExtractionStats`) with shared privacy scrubbing and `consolidation_runs` receipt auditing.

## May import
- `electron/boundaries.cjs` — repository file scope syntax.
- `electron/file-retry.cjs` — bounded retry of a durable queued write when Windows briefly holds the spool file.
- `electron/features/run-steps/run-steps.mjs` — step vocabulary and the progress of a run, loaded by one loader in the writer when steps are written or read; beside the dispatch helper it is the carried `.cjs` copy.
- `electron/features/team/run-liveness.cjs` — the one read-only query of whether a registered role run still has a living process; background jobs wait on it and orphan rows are closed from it.
- `electron/session-files.cjs` — locate an authenticated user's standalone dispatch receipt directory when there is no Git team folder.
- `electron/shared/privacy-scrub.cjs` — shared text redactor (`scrubText`) applied before model calls and storage in memory extraction.

## Invariants
- Concurrent WAL writes preserve evidence — durable appends across processes — test: `tests/memory-db.test.cjs` › "four processes initialize and write"
- The desktop retries locked opens and drains durable writes, including a committed file still waiting to move into recovery. A receipt preserves one copy and queuing is silent — test: `tests/memory-db.test.cjs` › "unavailable runtimes queue writes" — test: `tests/memory-ipc.test.cjs` › "a busy project silently queues the terminal reply and retries after the lock clears without another request"
- Role completion leaves task verification to evidence and confirmed owner rules keep their history; only owner actions accept tasks or write rules — test: `tests/memory-db.test.cjs` › "role completion keeps realization unverified" — test: `tests/memory-db.test.cjs` › "rules refuse non-owner writes"
- Fingerprints key check reuse and surface current failures across tasks — test: `tests/memory-db.test.cjs` › "code state detects tracked"
- Protection failures retain the observed run and move the current task to changes requested during handback, including replay — test: `tests/memory-dispatch.test.cjs` › "an unreadable database replays the handback, regression and task status together"
- Legacy links need evidence and stable keys. Cleanup checks coverage, both backups, the live board and file stamps, and preserves runtime directories. A cleared project with an unchanged archive reuses its imports and backups — test: `tests/memory-import-legacy.test.cjs` › "legacy sources join only proven IDs and sessions" — test: `tests/memory-legacy-cleanup.test.cjs` › "legacy deletion waits for an empty board, backs up every projection, and keeps malformed or nonregular files" — test: `tests/memory-ipc.test.cjs` › "reopening a project whose legacy files were removed keeps both backups and the import stamp"
- Recovery retains damaged files and newer writes. Source processes refuse their own checkout's Git record path before opening the database, creating backup directories, locking or replaying writes — test: `tests/memory-backup.test.cjs` › "corrupt databases rebuild" — test: `tests/memory-self-guard.test.cjs` › "direct backup export and rebuild refuse source memory before creating any destination"
- Consolidation never modifies evidence tables or formal `rules`, isolates failures in `consolidation_state`, links every digest to source rows, rebuilds deterministically after wipe, and preserves concurrent WAL writes; model consolidation also keeps owner wording and rejects unproven operations — test: `tests/memory-dream.test.cjs` › "operations with unknown ids, missing sources, evidence or rule targets, or owner wording changes are rejected" — test: `tests/memory-consolidate.test.cjs` › "evidence tables stay row-for-row unchanged across consolidation, wipe and rebuild" — test: `tests/memory-consolidate.test.cjs` › "concurrent writer and sliced consolidation preserve all evidence"


## Not ours
- Capturing the code fingerprint at role admission and handback — Dispatch.
- Showing failures and choosing which checks to run — Dispatch and role tools.
- Authenticating native user actions and displaying recovery warnings — App shell.
- Carrying SSH events to the desktop — SSH worker.
