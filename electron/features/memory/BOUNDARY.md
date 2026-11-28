# Boundary: Project memory

Stores project tasks, runs, changes, checks, bugs, conversations and owner-confirmed rules in one local SQLite database.
Evidence stays in append-only rows and the current task, run and bug rows summarize it.
Rule confirmation requires `{ kind: 'owner', evidence: 'ipc:memory:rule-confirm:<nonce>' }`.

## Owns
- `electron/features/memory/**`

## Interface
- `resolveDbPath` (`electron/features/memory/db.cjs`) — resolve local and desktop SSH paths. Keep pre-Git memory private and in place until a Git database exists. Return the Git journal directory separately.
- `openMemoryDb` (`electron/features/memory/db.cjs`) — synchronous handle exposing prepare, exec and close. Check available and reason before using SQL. Dispatch uses waitForLock false.
- `runInTx` (`electron/features/memory/db.cjs`) — immediate SQLite transaction for synchronous callbacks.
- `spoolWrite` (`electron/features/memory/db.cjs`) — durable queued write. drainSpool replays it idempotently and opening a writable database drains the queue.
- `createMemoryWriter` (`electron/features/memory/write.cjs`) — accept trusted role, owner and CI evidence and keep recovery receipts. `provesOwnerTaskAction` checks the stored author, source, task and handback time.
- `createMemoryReader` (`electron/features/memory/query.cjs`) — search, page, read task and file history, obtain rules and build bounded context.
- `codeFingerprint` (`electron/features/memory/query.cjs`) — SHA-256 of sorted paths, kinds and content digests from tracked and Git-visible untracked checkout files.
- `importLegacyProject` (`electron/features/memory/import-legacy.cjs`) — read old team, conversation and Git sources and import deterministic rows.
- `exportBackupJsonl` (`electron/features/memory/backup.cjs`) — export a consistent snapshot. rebuildFromBackup restores it and replays newer durable writes.
- `createBackupScheduler` (`electron/features/memory/backup.cjs`) — schedule desktop backup exports and cap exit waiting.
- `registerMemoryIpc` (`electron/features/memory/ipc.cjs`) — desktop integration and main-window identity checks.
- `syncNewCommits` (`electron/features/memory/git-ci-sync.cjs`) — desktop Git and CI synchronization.

## May import
- `electron/boundaries.cjs` — repository file scope syntax.

## Invariants
- Concurrent WAL writes preserve evidence — durable appends across processes — test: `tests/memory-db.test.cjs` › "four processes initialize and write"
- Buffered writes replay by receipt — retries preserve one copy — test: `tests/memory-db.test.cjs` › "unavailable runtimes queue writes"
- Role completion leaves task verification to evidence — owner confirms acceptance — test: `tests/memory-db.test.cjs` › "role completion keeps realization unverified"
- Confirmed owner rules keep their history — only owner actions write — test: `tests/memory-db.test.cjs` › "rules refuse non-owner writes"
- Fingerprints key check reuse and surface current failures across tasks — test: `tests/memory-db.test.cjs` › "code state detects tracked"
- Protection failures retain the observed run and move the current task to changes requested during handback, including replay — test: `tests/memory-dispatch.test.cjs` › "an unreadable database replays the handback, regression and task status together"
- Legacy links need evidence and stable keys — replay preserves sources — test: `tests/memory-import-legacy.test.cjs` › "legacy sources join only proven IDs and sessions"
- Recovery retains damaged files and newer writes — a bad newest backup can fall back — test: `tests/memory-backup.test.cjs` › "corrupt databases rebuild"

## Not ours
- Capturing the code fingerprint at role admission and handback — Dispatch.
- Showing failures and choosing which checks to run — Dispatch and role tools.
- Authenticating native user actions and displaying recovery warnings — App shell.
- Carrying SSH events to the desktop — SSH worker.
