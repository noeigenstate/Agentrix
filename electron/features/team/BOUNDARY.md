# Boundary: Team

Coordinates live workers through the board and inbox under Git's common directory.
Historical JSONL readers serve migration and compatibility. Project memory owns durable records and verified cleanup.
Inbox records add v1 in 1.6.4. The intervention type starts in 1.6.5 to keep old inbox readers working.

## Owns
- `electron/features/team/team.cjs`
- `electron/features/team/inbox.cjs`
- `electron/features/team/team-locate.cjs`
- `electron/features/team/run-liveness.cjs`

## Interface
- `projectTeam` (`electron/features/team/team.cjs`) — opens repository coordination state. `register` publishes a live entry, once in each process that takes the run on, `narrow` makes that entry read-only and changes nothing else on it — test: `tests/narrowed-member.test.cjs` › "narrowing changes its own fields alone, also of a run a stop is closing, and brings no ended run back"; `context` supplies live peers and repository status, and `finish` appends findings to an explicitly supplied ledger. The module also hosts authenticated room tools for a single run.
- `editTeamTool` (`electron/features/team/edit-team.cjs`) — the definition and the checks of the lead's `edit_team` tool, carried beside the local helper only, so a lead on a server has no such tool; it refuses native mode and passes main's refusal on in words — test: `tests/team-edit.test.cjs` › "edit_team reaches main over the lead’s own channel, and the role it enabled starts in the same turn".
- `positionTools` (`electron/features/team/letter-tools.cjs`) — the tool list and calls of a pane that is the Researcher or the Engineering Manager, carried beside the local helper only: letters go to main over the lead's own channel, a Researcher starts read-only members, a manager starts no role that answers the owner, and each start is saved in the signed run list with the number of its task (`ownerTask`), which main decides; the Researcher also has `discuss` (`electron/features/team/discuss-tool.cjs`, beside the local helper only: main plans who answers on which model, the role tools start one read-only run for each), and both positions have `schedule` (Schedules), each for its own jobs; a refusal of main is passed on in words — test: `tests/positions-letters.test.cjs` › "the Researcher’s tools write letters and start only members that read".
- `standaloneTeam` (`electron/features/team/team.cjs`) — opens a private per-user coordination directory scoped to an absolute root outside Git.
- `coordinationTeam` (`electron/features/team/team.cjs`) — prefers Git's `projectTeam`. Outside Git a pane of this computer uses only the private folder its bootstrap names (`teamFolder`, for folders inside `teamRoot`), and only from the data folder that bootstrap lies in; a bootstrap without that field (a server's) leaves it to `standaloneTeam` when `AGENTRIX_STANDALONE_TEAM_ROOT` scopes `cwd`. Returns `{ team, git }`, with `closed` when the private folder cannot be used from here, as from a sandboxed shell: the run then starts without an inbox, its receipt in the temporary folder, and says so — test: `tests/no-git-member.test.cjs` › "a shell that may not write the private folder starts the member all the same and says so".
- `runTeam` (`electron/features/team/team.cjs`) — main's way to the inbox of a local run, in Git or in the private folder main itself names, never one a run or its environment names; without a team `refused` says why — test: `tests/no-git-member.test.cjs` › "a line forged in the temporary folder reaches no member, whatever its environment names".
- `runReceipts` (`electron/features/team/team.cjs`) — main's way, without asking Git, to the private folder with a run's receipt, by the run's id: `createTeamFolders` tells it through `tellReceiptFolders`; `paneReceipts` gives the one a pane's bootstrap names. A run that folder does not hold (begun before receipts were kept there, or from a sandboxed shell) is read in the temporary folder, never one it holds — test: `tests/no-git-member.test.cjs` › "the receipt of a member outside Git lies where no member may write, and the helper and main read it there"; test: `tests/no-git-member.test.cjs` › "a member begun before the update is found, waited for beside a new one, and its receipt still written".
- `roleChanges` (`electron/features/team/team.cjs`) — Git inspection instructions for read-only roles with commands, or bounded status and tracked diff excerpts for roles with command restrictions.
- `RunInbox` (`electron/features/team/inbox.cjs`) — handles incremental reads and atomic final closure. `queueControl` and `recordControl` await the recording callback before delivery and use it again for withdrawals after a refused admission.
- `readRows` (`electron/features/team/inbox.cjs`) — reads historical entries and counts skipped rows.
- `runLiveness` (`electron/features/team/run-liveness.cjs`) — read a run's board registration and probe its process without changing either. Missing registrations and exited processes return false. Unreadable evidence returns null.
- `locateTeam` (`electron/features/team/team-locate.cjs`) — main's team lookup for a working directory without blocking: Git runs off the event loop, Git's common directory is remembered 30 s by the directory's real path and a failed lookup or a Git that takes over 10 s (null) is never kept, and whether the team folder exists is checked on every lookup; `createTeamLocator({ execFile, now })` lets a test delay or fail Git — covered by `tests/team-locate.test.cjs`; the helper keeps the synchronous `projectTeam`

## May import

- `electron/boundaries.cjs` (the allowed-path glob matcher)
- `electron/features/agents/dispatch-events.cjs` (ledger, board, journal and inbox formats)
- `electron/session-files.cjs` (standalone team directory and private directory ownership checks)

## Invariants
- Historical envelope reads and the 1.6.4 inbox shape are pinned — test: `tests/wire-format.test.cjs` › "wire fixtures preserve fields and reject unsupported versions with their channel"
- Team text readers stay within the module baseline — test: `tests/self-format-guard.test.cjs` › "product and test text readers match the per-module self-format baseline"
- All worktrees share Git's common-directory state. Outside Git, workers start without repository context — test: `tests/dispatch-team.test.cjs` › "worktrees share team state and outside git the helper behaves as before" — test: `tests/boundary-dispatch.test.cjs` › "main, the control channel and the sub-agent view make no synchronous Git team lookup"
- Each run registers its helper PID with an atomic rename, releases the entry on exit, and board reads remove dead helpers — test: `tests/dispatch-team.test.cjs` › "a scoped build starts while a worker with overlapping scope is still running"; test: `tests/dispatch-team.test.cjs` › "board entries leave on failed spawn and interruption"
- Inbox updates and explicit ledger writes retain the exclusive lock with its 15 s deadline and stale-lock recovery — test: `tests/dispatch-team.test.cjs` › "dead board entries and stale locks are removed while a live lock is respected"
- A control waits for the recording attempt. A failed write leaves the control deliverable. A refused admission records the withdrawal and leaves the inbox usable — test: `tests/team-wire.test.cjs` › "delivery waits for recording, then a rejected write still admits the control" — test: `tests/team-wire.test.cjs` › "failed planner admission records a withdrawal and leaves the inbox available"
- Local dispatch leaves the live board and inbox without creating historical journal or memory files. An explicit ledger receives findings once — test: `tests/dispatch-team.test.cjs` › "local dispatch leaves the team board and inbox without creating legacy records" — test: `tests/dispatch-team.test.cjs` › "dispatch appends findings once to an explicit ledger"
- Board publication retries transient sharing failures with bounded jitter — test: `tests/dispatch-team.test.cjs` › "twenty concurrent board registrations retry repeated Windows sharing failures without leaving temporary files"

## Not ours
- Launching workers, checking their working-tree changes and authenticating their events — Dispatch
- Planning tasks and reviewing the completed work — the lead
- Displaying dispatched workers inside the app — Activity pane
