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
(`predicates.cjs`), computed when a board, a role brief or a handoff is read. No model is called from this module.
Earlier releases kept a knowledge layer in the same database: digests, annotations, extractions and keyed memories with their search tables, triggers and view.
The first writable open of such a database drops those objects in one transaction and names no evidence table and not `rules`.
A read-only open leaves the file as it is and reads none of them. A write to the keyed memories still waiting in the durable queue is acknowledged on replay and stores nothing.
Team memory is the one shared knowledge stored here: `team_entries` (a decision, contract, constraint, pitfall or dead end with the strict fields of `entry-shape.cjs`),
`team_entry_anchors` and `team_entry_events`, added to the v5 schema in place on the first writable open like `run_facts`.
`proposeEntry` (`team-entries.cjs`) is the only insert. It stores a draft, stamps the author it reads from the bound run (seat, CLI, reported model) or the lead's seat, removes secrets,
and marks an anchor proven only when the program found the passing check, the commit, the file or the run.
A role's draft is in the task layer of its own task; the lead's names a task or is project level.
A draft becomes verified in the team layer only inside the writer: when `transitionTask` records the task verified by a check or CI and the draft holds a proven anchor,
when it records a `review_pass` by a run whose model family differs from the author's, or on `confirmEntry` with `{ kind: 'owner', evidence: 'ipc:memory:entry-confirm:<nonce>' }`.
A promoted version supersedes the verified entry of the same key. The tables refuse every other change: content columns, anchors and events are append-only,
and a state or layer changes only when the entry's latest event describes that change.
`team-projection.cjs` decides what a reader sees from its recorded run: the lead every entry; an author the verified contracts, constraints, pitfalls and dead ends on the files it may change
or its brief names, and the drafts of its task and of the tasks under the same parent; a reviewer those four kinds on the files the tasks under review changed, and their drafts;
a read-only member the verified decisions, contracts and constraints, and the pitfalls and dead ends on paths its brief names. `search`, `getEntry` and `teamBrief` share that rule,
and a read that names no reader returns no entry. Both text backup generations carry the three tables in the checksummed header fields `teamEntries`, `teamEntryAnchors` and `teamEntryEvents`.
The idle check never reads or writes them.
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
- `createMemoryWriter` (`electron/features/memory/write.cjs`) — accept trusted role, owner and CI evidence and keep recovery receipts. `run_fact` writes idempotent observations. `appendRunSteps(runId, steps, removed)` stores folded steps and returns `{ revision, current }`, or null when the database cannot take them. `provesOwnerTaskAction` checks the stored author, source, task and handback time. `proposeEntry` stores a team memory draft and `confirmEntry` promotes one on the owner's IPC proof; both refuse a bad input before it is queued.
- `createMemoryReader` (`electron/features/memory/query.cjs`) — read project context, handoff, `search` and `getEntry` over the evidence records, `fileHistory`, `taskBoard`, `listWorkerSessions`, `listRunFacts`, `runView`, `formatRecentRoleFindings` and `codeFingerprint`. `excludedBoardTasks` names the stale waits and settled tasks a board leaves out. `teamEntries(viewer)` and `teamBrief(viewer)` return the team memory that reader may see, and `search` and `getEntry` take the same viewer for the kind `entry`.
- `readLeadHandoff` (`electron/features/memory/owner-inputs.cjs`) — read whole proven owner messages and confirm that the preceding reply reached storage. `readLeadProjectContext` builds the lead-switch sections from the records alone: owner rules, team memory as the lead reads it, tasks, open issues and failed checks, each with its total before caps.
- `importLegacyProject` (`electron/features/memory/import-legacy.cjs`) — import old team, conversation and Git sources into deterministic rows. Check each team's legacy file against stored evidence for cleanup.
- `listLegacyFiles` (`electron/features/memory/legacy-files.cjs`) — find historical team projections, check their file identities and read their formats for migration.
- `cleanupLegacyFiles` (`electron/features/memory/legacy-cleanup.cjs`) — remove verified historical projections after refreshing both backups and checking active roles and file identity.
- `exportBackupJsonl` (`electron/features/memory/backup.cjs`) — export a consistent v5 snapshot; `rebuildFromBackup` restores it and replays newer durable writes; `createBackupScheduler` schedules desktop backup exports and caps exit waiting.
- `registerMemoryIpc` (`electron/features/memory/ipc.cjs`) — desktop integration, main-window identity checks, `createMainMemory` and the idle check on the memory thread (`createIdleScheduler`: it yields to incoming requests and is cancelled at once on flush). `memory:run-view` reads one run; SSH runs answer remote. `memory:entries` lists team memory for the owner and `memory:entry-confirm` promotes a draft with a proof made in the main process.
- `roomRecord` (`electron/features/memory/room-records.cjs`) — storage shapes and readers for room entries, delivery proofs and handbacks.
- `proposalFields` (`electron/features/memory/entry-shape.cjs`) — the shape the write gate checks as JSON Schema properties. The `propose_memory` tool of the role tools writes the same schema and a test holds the two equal.

## May import
- `electron/boundaries.cjs` — repository file scope syntax.
- `electron/file-retry.cjs` — bounded retry of a durable queued write when Windows briefly holds the spool file.
- `electron/features/run-steps/run-steps.mjs` — step vocabulary and the progress of a run, loaded by one loader in the writer when steps are written or read; beside the dispatch helper it is the carried `.cjs` copy.
- `electron/features/cli-adapters/manifests/worker.cjs` — which CLI's models a model name belongs to, read as data to tell whether a review came from another model family than a draft's author.
- `electron/shared/privacy-scrub.cjs` — removes secrets from the text of a team memory proposal before it is stored.
- `electron/features/team/run-liveness.cjs` — the one read-only query of whether a registered role run still has a living process; the idle check asks it and orphan rows are closed from it.
- `electron/session-files.cjs` — locate an authenticated user's standalone dispatch receipt directory when there is no Git team folder.

## Invariants
- Concurrent WAL writes preserve evidence — durable appends across processes — test: `tests/memory-db.test.cjs` › "four processes initialize and write". The desktop retries locked opens and drains durable writes, including a committed file still waiting to move into recovery. A receipt preserves one copy and queuing is silent — test: `tests/memory-db.test.cjs` › "unavailable runtimes queue writes" — test: `tests/memory-ipc.test.cjs` › "a busy project silently queues the terminal reply and retries after the lock clears without another request"
- Role completion leaves task verification to evidence and confirmed owner rules keep their history; only owner actions accept tasks or write rules — test: `tests/memory-db.test.cjs` › "role completion keeps realization unverified" — test: `tests/memory-db.test.cjs` › "rules refuse non-owner writes"
- Fingerprints key check reuse and surface current failures across tasks — test: `tests/memory-db.test.cjs` › "code state detects tracked". Protection failures retain the observed run and move the current task to changes requested during handback, including replay — test: `tests/memory-dispatch.test.cjs` › "an unreadable database replays the handback, regression and task status together"
- Legacy links need evidence and stable keys. Cleanup checks coverage, both backups, the live board and file stamps, and preserves runtime directories. A cleared project with an unchanged archive reuses its imports and backups — test: `tests/memory-import-legacy.test.cjs` › "legacy sources join only proven IDs and sessions" — test: `tests/memory-legacy-cleanup.test.cjs` › "legacy deletion waits for an empty board, backs up every projection, and keeps malformed or nonregular files" — test: `tests/memory-ipc.test.cjs` › "reopening a project whose legacy files were removed keeps both backups and the import stamp"
- Recovery retains damaged files and newer writes. Source processes refuse their own checkout's Git record path before opening the database, creating backup directories, locking or replaying writes — test: `tests/memory-backup.test.cjs` › "corrupt databases rebuild" — test: `tests/memory-self-guard.test.cjs` › "direct backup export and rebuild refuse source memory before creating any destination"
- A writable open removes the knowledge layer of earlier releases in one transaction and leaves every evidence table and `rules` row for row; a read-only open changes nothing and still reads the evidence. Boards, briefs and handoffs leave out stale and settled records by predicates computed at read time, and nothing derived is stored — test: `tests/memory-db.test.cjs` › "a writable open drops the retired knowledge layer in place on v5 and leaves every evidence row; a read-only open leaves the file alone" — test: `tests/memory-predicates.test.cjs` › "the handoff board, open issues and failed checks are filtered from evidence at read time and nothing derived is stored"
- Team memory is written only as a draft and promoted only on evidence. `propose_memory` is the one insert, the author is the one the program read from the run, and a proposal that names state, layer, author, an unknown key, no path or another entry is refused. A passing check promotes a draft with a proven anchor, a review one that another model family wrote, and the owner's IPC proof any draft; a promoted version supersedes the verified one of its key. Entry content, anchors and events are append-only, evidence tables stay row for row, backups carry the tables and a queued proposal replays once — test: `tests/memory-team-entries.test.cjs` › "a role proposal is a task-layer draft stamped with the author of its run, and one naming state, layer, author, an unknown key, no path or another entry is refused" — test: `tests/memory-team-entries.test.cjs` › "only propose_memory inserts a team memory entry, and no other role or lead tool, proposal author or SQL statement changes its state or layer" — test: `tests/memory-team-entries.test.cjs` › "a passing check promotes only a draft with a proven anchor, a review only one another model family wrote, and a failed or cancelled task leaves its drafts" — test: `tests/memory-team-entries.test.cjs` › "the owner confirms a draft only with the IPC proof, and a promoted version supersedes the verified one of the same key" — test: `tests/memory-team-entries.test.cjs` › "team memory events and anchors are append-only, entry content is immutable, and proposing, refusing, confirming and superseding leave every evidence table row for row" — test: `tests/memory-team-entries.test.cjs` › "both backup generations round-trip team memory, a backup an older release wrote without it restores, and a queued proposal replays once" — test: `tests/memory-ipc.test.cjs` › "the owner lists team memory and confirms a draft over IPC with a proof made in the main process, and an SSH project answers unavailable"
- A reader sees only its projection of team memory, by one rule for the brief, `memory_search` and `memory_get`: a draft of an unrelated task reaches no role, every draft line is marked UNVERIFIED 待核实, and the section ends with the sentence on how to treat it and stays inside the brief budget — test: `tests/memory-team-entries.test.cjs` › "the lead, an author, a reviewer and a member each read exactly their projection in the brief, memory_search and memory_get, and a draft of an unrelated task reaches no role" — test: `tests/memory-team-entries.test.cjs` › "every draft line of a brief is marked UNVERIFIED 待核实, the section ends with the soft-constraint sentence and stays inside the brief budget"


## Not ours
- Capturing the code fingerprint at role admission and handback — Dispatch.
- Showing failures and choosing which checks to run — Dispatch and role tools.
- Authenticating native user actions and displaying recovery warnings — App shell.
- Carrying SSH events to the desktop — SSH worker.
