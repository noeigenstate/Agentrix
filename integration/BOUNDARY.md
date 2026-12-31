# Boundary: Dispatch

The dispatch helper that every command-line Codex or Claude worker is started through — it builds the real command, confirms the worker started, and reports its routing, rate and end — and the main-process gate that accepts its events for the activity pane. Claude --fast reaches its CLI as a JSON settings argv element. Claude aliases accept their own family at the bundled CLAUDE_ALIAS_FLOOR (currently major 5, minor 5) or newer, ignoring date and context/speed suffixes; older versions remain mismatches. A release bump changes the one floor constant in routingVerdict; no caller option or environment variable sets it.

`process-job.exe` (`integration/process-job.cs`, built by `scripts/build-ssh-askpass.cjs`) is the Windows helper of `electron/app/process-job.cjs`: it puts main in a kill-on-close job, lists the job, and opens or starts
programs outside it. Jobs nest inside main's: a role's helper joins one of its own before it starts its CLI (`runHelper` in
`dispatch-control.cjs`), and each CLI main starts is put in one before it hears its first input (`electron/features/agents/own-processes.cjs`),
so what a role or a conversation started, detached programs included, ends with it however it ends, and nothing else does. The run's result and
receipt are saved before its helper exits. What a parked CLI started runs on until its conversation closes or changes its model. A lead's CLI is in such
a job and its roles must not end with it: their helpers start as children of main (`outsideLauncher`, main's pid from `main-process.json` beside
the bootstrap files). On macOS and Linux what stays in the CLI's process group ends 0.5 s after it, once the leader's number proves the group is still
its own; a program that left the group cannot be told from the owner's and is left alone — test: `tests/role-process-cleanup.test.cjs` ›
"a role a lead started goes on when the lead’s CLI ends, while the lead’s own programs end". The helper runs per command and exits (`under` waits for the launch it made); helpers and roles started from main end with main there, and reconnecting to a live role after a restart remains for macOS and Linux.

The helper pins the run's model, effort and fast settings.
Model, effort and fast setting shown as running come from worker records; an effort Claude does not report stays the requested one, unverified.
Removed roundtable commands fail before launch, and the legacy skip flag is ignored.
`start_role` and `start_roles` assign each enabled worker up to four runs at once, using the lowest free slot (the seat itself, then `#2`, `#3`, `#4`).
A writer in the same checkout needs an allow list disjoint from all active and starting writers of its conversation, whatever their seats and including files yet to be created; overlap with a writer of another conversation, or with a run the owner called directly (it declares `**`), only adds a `warning` to the start. Added test files do not count.
Names that differ only in letter case are one file on Windows and macOS. In Git, a pattern of a role in a subfolder counts from that folder and from the root of its own checkout.
A worktree, submodule or repository nested in the project is a checkout of its own: it shares only files an outer pattern such as `vendor/**` reaches, whichever role starts first.
A run records at its start where its receipt is filed and its folder's real path (`receipts`), so a folder removed while the role runs neither loses the role nor frees its files; a run saved without it is read through its folder.
Read-only runs share the same four slots and reserve no files. See `tests/writer-overlap.test.cjs`, `tests/seat-replicas.test.cjs` and `tests/dispatch-scope.test.cjs`.
Legacy events retain their role and meeting metadata for call history.
The local and SSH native launches keep a separate baseline next to the live sidecar as the fallback when the live seat map cannot be read.
The lead file carries model, effort, fast flag, seat-map JSON and an optional fifth line, `ultracode`.
Six-line legacy files still take the seat map from line six.
Every SSH lead of the Agentrix view (Codex, Claude Code, agy) receives that server from its own channel, whose open carries the pane's mode and seats (`claudeLead`), at its start, resume or reconnect. As on this computer, every lead lists the role tools and they refuse while the mode file says native, so a conversation opened in native mode calls roles once the owner switches it; a later save reaches the server as `claude-lead` on the pane's channel. Test: `tests/ssh-claude-role.test.cjs` › "an SSH lead opened in native mode lists its role tools; turning conductor mode on reaches the server, the lead is told and its start_role runs a role".
Readers also accept the legacy three-line and six-line forms. Hooks and the helper read accepted seats from the private sidecar at invocation.
The helper puts one standing-rules section before every brief and tells roles to skip absent skills. Normal briefs inline the
code standards when the base and extensions fit the 8 KiB source budget. Small or oversized briefs keep the path references.
Normal briefs inline the matched modules' BOUNDARY.md text while it totals 12 KiB or less. Above that, and in small briefs,
each keeps its heading and one line to read the file from the repository root, so a wide scope stays far below main's launch limit
— test: `tests/dispatch-brief-budget.test.cjs` › "a role allowed the whole repository gets a brief well inside the launch limit".
A Claude role main's broker refuses before its session reports the broker's reason, home paths and secrets removed,
in the failed-start line and end detail — test: `tests/dispatch.test.cjs` › "a Claude role refused before its session reports the redacted reason".
A brief's shared part (standing rules, handback, report rules, `--shared` and the role card) is its `prefix` (`briefSections`); a Claude role
gets it as `claude-sdk.run`'s `systemPrefix`, its system prompt's addition, and only its own part as the prompt; `--stagger-ms` (0 to 2000)
delays a Claude role's first request so a batch's first role writes that cache. Files the scope names without a wildcard are inlined at launch
(`# Allowed file snapshots`, at most 2 KiB each and 8 KiB in all) — test: `tests/brief-shared-prefix.test.cjs` › "files the scope names one by one are inlined as at launch, each up to 2 KiB and 8 KiB in all; globs and other files are not".
A seat's model, provider and depth are what its role runs with: a seat marked `unavailable` or called with another CLI is refused with the reason
— test: `tests/seat-dispatch-choice.test.cjs` › "a seat whose choice cannot run refuses its start with seat, model, depth and reason, whatever model the caller names".
A Codex role's accepted finish_role (`role.handed_back`) settles the run once its result file says `finish-role`: the end goes out through
the same finalize, the turn is interrupted, and Codex is closed before the helper returns — test: `tests/dispatch-codex-handback.test.cjs` › "a Codex role ends as soon as its finish_role is saved: the end comes first, then its turn is interrupted and Codex closed".
Claude roles can run commands and tests. They decide whether to run tests and which ones the task needs.
The CLI permission rules and SDK worker policy deny explicit Git commit, push and reset --hard operations. Every role of every CLI, here or on an SSH server, is refused a command that stops processes by program name or pattern (`kill_by_name`), and `node dispatch.cjs guard-command` is the hook that refuses one in every Codex thread on this computer, an owner's (lead or not) and a role's — test: `tests/process-kill-guard.test.cjs`.
Both CLI paths allow the read tools and Bash, plus PowerShell on Windows. Writable roles use acceptEdits and follow their assigned file scope.
Read-only roles leave project files untouched and use dontAsk with editing, planning, questions and MCP tools disabled.
All-access roles default their editable scope to the full repository (`**`) on the same enforcement path, still forbidding Git commit, push and reset --hard.
Read-only role briefs include Git inspection instructions.
The legacy plan argument selects this read-only behavior.
Read-only runs check the Git working tree after execution even with no allow globs. Changes are reported with unknown authorship and do not trigger restoration, quarantine or failure.
Custom IDs select enabled roles directly. A Developer specialty selects the enabled specialty first and falls back to Developer when enabled.
Launch defaults preserve the declared spelling — test: `tests/dispatch.test.cjs` › "custom and enabled specialty seats supply dispatch defaults while the original spelling is reported"
Claude's terminal Agent and Task hooks report provisional and final input by tool-use ID.
Unsupported Agent and Task seat choices produce a notice and leave the input untouched. The dispatch declaration and the Agent hook's first observation carry the seat expectation used by call history.
SSH applies seat sidecar updates in channel order. A failed update leaves the previous sidecar available.

Registration binds a local worker to its own checkout's board in the project's Git common directory or to its authenticated declaration outside Git.
Over SSH, a run binds once through the pane's current channel with a conductor lead. The pane's dispatch record must show the run unfinished with the same CLI and folder.
Main checks the base seat against the pane's enabled team and enforces its CLI, model and read-only access, including reviewers, on every slot.
The pane allows up to four simultaneous registrations per enabled worker, for a total of four times the number of enabled workers excluding the lead.
The server declares the folder inside the project and the writable files. Main checks the declared scope digest (`scopeDigest`).
See `tests/dispatch-registration.test.cjs` and `tests/ssh-claude-role.test.cjs`.

`wait_roles` returns when any selected role ends, its receipt is lost, or the timeout elapses.
Wait returns full details for roles whose lifecycle changed during the call, including the reason when they end. Other selected roles get one-line summaries.
The helper retains up to 20 worker refusals in receipts and the authenticated end event. A run that exits cleanly with a result and without self-reported approval blocks ends with reason `exit` while retaining its refusals; a run blocked from finishing (failed without a result, exit 0 without a result, or self-reported approval block) ends with reason `permission` and its refusal category.
The owner's shells report only their prompt (shell-ready, shell-prompt) and, from an SSH terminal, the typed `agentrix` (open-view, the request for the Agentrix view); no wrapper, hook or redirect stands in front of claude, codex or agy there.
SDK bookkeeping denials stay in the policy audit. Only denied work is included in the run’s refusal list.
An accepted stop has reason `killed` and never exit code 0, unless the turn had completed with no input unread and the stop itself did not fail. It carries any bounded tree-stop failure in the end line and authenticated event. Artifact settlement requires worker exit evidence.
The end line includes the count and first action. Role status, wait and result expose the structured list.
The signed end event also carries the role's finish_role checks as counts by result (`checks`), for the dashboard.
Handing back is the completion signal: a role that had finish_role, did not call it and would otherwise end with `exit`
ends with reason `no-result`, a failure. Its receipt and signed end carry the role's last words as one scrubbed line of
at most 300 characters (`detail`); the end line says only that it was not handed back, never the words. `role_result`
adds `outcome` to every non-lost end and, for `no-result`, `failed: true` and `lastWords`; the lead's end notice ends
with the same outcome — test: `tests/dispatch.test.cjs` › "a clean exit without finish_role ends as no-result with the role’s
scrubbed last words; a handback still ends as exit"; test: `tests/role-tools.test.cjs` › "role_result states a run that
ended without a handback as a failure with its last words, and a handback as handed back".
`role_result` trusts the signed lead manifest and the run's private folder and marker, never the role's memory binding:
a malformed binding cannot hide an answer on disk, and a run of another conversation is refused — test:
`tests/role-end-record.test.cjs`.
A Claude role keeps its early session-based start. The first provider model updates signed routing and the detached
receipt as it arrives. Status and the final line expose the resulting verdict.
All briefs ask roles to report blocked actions under Needs approval. Claude briefs direct roles to finish with plain text and avoid owner dialogs.
Roles defer choices affecting scope, reversibility or product behavior under Needs decision. On settlement, that answer heading adds a fixed end-line note and a boolean to detached role status and results.
`roles_status` shows full running roles and the ten newest endings first observed in the last ten minutes. Each ending is summarized on one line with its reason and refusal count.
`earlierEnded` counts endings past the ten-minute window. `omittedRecentEnded` counts recent endings beyond the cap. `role_result` gives full details.
A signed event that fails its checks still takes its place in its run's sequence, so it never holds back the events after it.
An optional field that fails its check is dropped and the event applied without it: the field is not trusted. An event whose
required field fails is consumed and skipped with an `invalid_event` record. An end keeps a stand-in (reason `error`, unreported
routing, null counts) for each required field that fails, so a run's end always reaches the lead. The signature check stays
strict: an unsigned or forged frame takes no place. Events of a run whose first event could not be admitted are consumed as
`unknown_run` — test: `tests/dispatch-inbox.test.cjs` › "a signed event that fails its checks never holds back the run: a bad
optional field is dropped, a bad event is skipped with a record, and the end always arrives".
A run the owner called from the room carries `calledBy: 'owner'`: the lead reads it with `role_result` but cannot stop or answer it. A result whose answer is empty returns the answer file's text with `answerSource: 'answer-file'` — test: `tests/lead-notified-runs.test.cjs`.
A writable `start_role` may create a local Git worktree and returns its branch and folder after confirmation.
It returns the abbreviated base commit. A same-project `cwd` uses its own HEAD by default and when `from` is explicitly `HEAD`.
Other explicit refs resolve in the project repository.
A failed checkout or launch rolls back the new worktree and branch.
Codex roles keep their declared seats and start without a Windows or SSH sandbox readiness probe.
A finishing Codex turn lets its pending quota and account reads report before the app-server closes. Both reads share a 2.5 s deadline.
The first confirmed dispatch of either provider shows a one-time notice in the lead conversation and saves the acknowledgment in the application profile.
Local MCP roles own marked temp folders for their briefs, answers and logs. The detached helper records process IDs and stamps confirmed settlement before publishing its final receipt.
The MCP sweeps asynchronously on startup and when it observes an end, at most once a minute. It expires settled folders after seven days,
removes marked orphans after 30 days, and can evict read results oldest first above 256 folders. POSIX ownership and mode are checked again before removal,
links are removed without following them, and failed removals back off without consuming the sweep cap. `role_result` explains when cleanup removed an answer.

Local dispatch records task admission, confirmed routing, handback and findings in project memory.
Input sources and control receipts persist in `run_facts`. The live board, detached receipts, inbox and scope quarantine use the team directory.
Role memory tools get the task identity from the private run directory. Dispatch reads the code fingerprint at admission and
`finish_role` reads it again at every handback, for the checks the role reported and for those the helper observed. Different fingerprints mark the handback state as inferred.
Briefs include recent failed checks from the current checkout across tasks. Related checks with no fingerprint are marked unknown.
Task cards include up to two recent role findings within the 4 KiB regular or 1.5 KiB small budget. An explicit ledger still receives findings.
A task card carries the team memory its role may read as `## Team memory`, after the task and the owner's rules, which never yield: up to 1500 bytes (560 small) of whole lines,
the owner's locked entries first, then verified entries, then drafts. Locked entries are listed whatever the share, by key and title when they do not fit in full;
beside a role card that leaves the card no room they alone are delivered, under `## Locked by the owner`, and `briefOf` keeps a context that starts with that heading at any size
— test: `tests/memory-team-governance.test.cjs` › "locked entries lead every brief that may see them and no budget drops one: beyond the share of the section each is still listed by key and title".
A contract line carries its version and a constraint line says how it is held (`check: <command>` or `gate: review or owner`). The project tasks, related records and role findings share what is left. The card ends by naming `propose_memory`.
`propose_memory` is the one role and lead tool that proposes team memory. `finish_role` carries the dead ends of the handback: `deadEnds` is required (an empty list states there was none),
a handback without it is refused with what to pass, and at handback project memory stores each as a draft under the run's author through the same gate
— test: `tests/memory-team-governance.test.cjs` › "finish_role without deadEnds is refused with what to pass, and its dead end fields have the sizes of the dead_end entry".
A role that an earlier release started keeps the tool server it was launched with, which takes a handback without `deadEnds`; a result without the field is read and stores nothing.
The helper watches the checks a role runs (`createCheckObserver`): a finished test, type-check, lint or build command, or a command a live constraint names, whose exit status is its own
(no pipe, `;` or `||` list, background job or substitution; an `&&` list passes only when every part did), is recorded at handback as an observation with the code state read when it finished, apart from what the role reports.
The helper never runs a command for a model
— test: `tests/memory-team-governance.test.cjs` › "the helper records as observed only a finished check whose exit status is its own, with the code state read then, and never runs one".
An observation rests only on the exit status the role's adapter states for the command (`content.exitCode`): exit 0 of a completed command is a pass, any other integer a failure,
and a command with no stated exit status (declined, denied, interrupted, timed out, sent to the background) leaves none, whatever its item status says. Codex states it for each
command it ran (judged as the line inside its shell, the item's one stated action; an item without exactly one is no observation) and Claude for each foreground Bash call; agy states none, so a command an agy role runs is never observed: a Claude or Codex role runs its check on the same code,
or the owner accepts the task, and the texts a role and the lead are given say so
— test: `tests/memory-team-governance.test.cjs` › "an observation rests on the exit status the adapter states: a declined Codex command, every agy command and a Claude command denied, timed out or sent to the background leave none".
Before `finish_role` saves a handback, the role's tool server asks project memory whether a contract the run was shown has another version now, or a contract covers a file the run
changed in its scope (`checkRoleHandback`). Such a handback is refused once with each contract, its old and new version and the new terms, and the next one passes while those versions stand
— test: `tests/memory-team-governance.test.cjs` › "a handback under an outdated contract is refused once with the new terms and accepted the next time".
A running role is not told earlier: the one channel that reaches a running role is the owner's intervention, which is recorded and shown as the owner's own words.
The dead ends of an SSH role travel in its result; its project memory is on the desktop, so nothing is stored, observed or gated on the other computer. Its input has no state, layer, author or verification; the role tools pass the bound run or the lead's seat as the author,
and project memory stores a draft or refuses with the reason. The tool's schema is written in the role tools and held equal to the write gate's shape by test,
so an SSH helper, which carries no project memory, lists the same tool and answers `ssh_memory_on_desktop`.
Local dispatch shares the desktop's recovery receipts. An occupied SQLite write lock sends dispatch writes to the durable queue immediately.
The local stop command records its control before appending to the inbox. If the queue and the database both reject the write, the helper reports the failure and delivers the control.
Handback and replay both save protection failures and their task state in one transaction.
The desktop and dispatch use the same memory path after Git initialization. SSH keeps the runtime team directories and sends authenticated input and receipt events to the desktop.
Regular SSH briefs can use up to 4 KiB of project background from the desktop handoff when there is no task card.
The runtime loads the database, write and query modules only for local memory operations.
The local dispatch memory module is installed with the desktop helper and omitted from the SSH runtime.

When a dynamic load changes, review its declared targets and reason in `scripts/affected-tests-map.json`, then run
`node scripts/affected-tests.mjs --repin <repo-relative file>` and `node --test tests/affected-tests.test.cjs`.
The pin tracks loads, loader calls and the declarations their arguments use. Unresolved dependencies use a normalized whole-file digest.

The S0 wire contract is shared by the later migrations. `readEnvelope(input, {channel, format, versions, legacy})` returns
`{value, version, legacy}`. Only an omitted version reads as v0, and journal readers retain that path for historical rows.
`readKeyValue(text, {format, versions})` and `writeKeyValue(fields, {format, versions})` use UTF-8 LF records up to 16 KiB.
`readRoleResult(input)` reads the file contract. Its source is `finish-role`, `final-text`, or the 1.6.4 transition's `legacy-heading`.
`readSessionMode(text)` returns the mode and `readLeadSeat(text)` returns `{model, effort, fast, ultracode, seatsMap}`.
The shell file readers take the new format; the migration owns fallback to the old file when the new file is absent.
The detached run file uses version 2. The future `--events jsonl` path and the in-process callback use `WIRE_FIELDS.dispatch`.
The default dispatch output stays human-readable.
The wire contract and its baseline are checked by `tests/wire-format.test.cjs` and `tests/self-format-guard.test.cjs`.

## Owns
- `integration/dispatch.cjs`
- `integration/dispatch-outbox.cjs`
- `integration/role-tools.cjs`
- `integration/role-artifacts.cjs`
- `integration/project-facts.cjs`
- `integration/agent-event.cjs`
- `electron/features/agents/dispatch-events.cjs`
- `electron/features/agents/dispatch-intake.cjs`
- `electron/features/agents/dispatch-inbox.cjs`
- `electron/features/agents/dispatch-control.cjs`
- `electron/features/agents/dispatch-registration.cjs`
- `electron/features/agents/dispatch-memory.cjs`
- `electron/features/agents/dispatch-scope.cjs`

## Interface
- `createDispatchControl` (`electron/features/agents/dispatch-control.cjs`) — the authenticated execution-control channel and its helper client, connectDispatchControl; registration refusals carry a closed code, and authenticated refusals also carry leadMode on the frame and client error. `accept(stream, registration, via)` also takes a connection an SSH worker carried over a pane's channel (`via`: that connection and the role's channel); a lead's control is never accepted that way.
- `resolveRegistration` (`electron/features/agents/dispatch-registration.cjs`) — binds the current session, worker directory, seat slot and lead mode or returns a coded refusal.
- `USAGE` (`integration/dispatch.cjs`) — the helper's command line (`node dispatch.cjs <codex|claude> … [--seat <id>[/<specialty>]] [--detach]`, `wait <run id> … [--timeout <s>] [--cwd <dir>]`, `intervene <run id> --cwd <dir> --control-id <uuid> --message-id <uuid> [--json-stdin]`, and `stop <run id> [--reason] [--no-resume]` for the planner to stop a worker whose owner intervention conflicts with its task); detached helpers retain receipts in the coordination team directory (Git or private per-user standalone directory when `AGENTRIX_STANDALONE_TEAM_ROOT` scopes `cwd`, falling back to a per-directory temporary store), SSH roles accept staged room image manifests (`AGENTRIX_ROOM_IMAGES_FILE`), and wait returns 75 while runs remain active, otherwise 0 with worker exit codes in the end lines; receipts are advisory and main's signed events are authoritative, receipt replacement retries sharing violations without interrupting event delivery, and a per-run socket nonce distinguishes helper identity from PID reuse; a normal owner intervention never stops a worker: it is resumed in the same session after its current run; sessions learn its path from the startup note (skills/agent-dispatch)
- `[dispatch]` (`integration/dispatch.cjs`) — the started / failed to start / ended lines, and a Codex worker's request lines (opened, unanswered, resolution); events carry kind, the requested model and verified routing, and a model reported after the start follows as dispatch-routing; outputTokens/activeMs are the meter's timed pair and totalOutputTokens is the invocation's cost count; resumed Codex never falls back to stdout totals
- `createRoleTools` (`integration/role-tools.cjs`) — creates the role tools, including search and reads over the project records. One tool, `propose_memory`, proposes team memory, which project memory stores as a draft, and a role reads team memory only as its bound run may. `finish_role` (`integration/role-artifacts.cjs`) requires `deadEnds`, and on this computer `risks` too. `long_wait` records a long command in the role's folder and waits for its end in bounded calls, never running or stopping it; `readRoleWaits` reads the records (`tests/role-long-wait.test.cjs`). `waive_check` sends a nonblank reason through `risk.waive` for the local lead's own pending runs only (`tests/risk-checks.test.cjs`). `edit_team` sends a change of the project's team through `team.edit` on the same channel (`tests/team-edit.test.cjs`). `start_role` lists its run and then reads the team once more before the launch: a seat no longer enabled by then is refused — test: `tests/team-edit.test.cjs` › "a start and a removal at the same moment never both win: the run list and the team decide". The module also exports `serve`, which replies once per MCP request and cancels pending waits when stdin closes. A local native lead's `start_role` calls of one turn, `toOwner` and `wakeAlone` aside, join that turn's batch in its signed run list; the turn's end lists the members, and the desktop wakes the lead once for the batch (`electron/features/native-session/role-batches.cjs`); each card of a turn starts with the same bytes, among them `projectFacts` (`integration/project-facts.cjs`: a local project's file list and test command, empty when unavailable, `tests/project-facts.test.cjs`) — test: `tests/start-role-turn-batch.test.cjs` › "two start_role calls of one turn, then five at once in the next, are one batch each and wake the lead once each".
- `runtimeFiles` (`integration/dispatch.cjs`) — built by `ssh-runtime.cjs`; packaging enumerates the full module map. SSH receives the shared modules, their whole-line comments blanked, through JSON serialization.
- `acceptDispatch` (`electron/features/agents/dispatch-events.cjs`) — receives signed dispatch events. The same file exports readEnvelope, readKeyValue, writeKeyValue and WIRE_FIELDS.
- `createDispatchIntake` (`electron/features/agents/dispatch-intake.cjs`) — main's intake and per-terminal inbox binding/disposal for a session's dispatch-* events over the app shell's deps; holds the per-project dispatchAccounts, read by dispatchReading and cleared by clearDispatchAccount; persists validated local `dispatch-steps` frames and owner-wait `ask` steps through `appendRunSteps` and pushes `run-steps:changed`; exposes SSH pane remote helpers (`stopRemoteRun`, `interveneRemoteRun`, `launchRemoteRun`, `readRemoteWriters`, `readRemoteReceipt`) over the pane's active channel; main's receipt read is `readRoleReceipt` (`electron/features/agents/dispatch-intake.cjs`): given the pane's bootstrap it also judges a run of an earlier app runtime and a run its helper has not begun (`reconcileDetachedRun`), which ends as a failed start once its helper is gone or `HELPER_START_WINDOW` (120 s) has passed
- `dispatchAccount` (`electron/features/agents/dispatch-events.cjs`) — a Codex worker's dispatch-account report (its own app-server's account kind, observation time, account name and merged quota, read afresh for each report, sent only between dispatch-start and dispatch-end; an accepted report makes main send `agents:usage-changed` for the project) rebuilt from known fields as the limits payload an account read gives; acceptDispatch takes it only for a running Codex call and hands it to main's per-project store. The pane's Codex section uses it only when the project has no running Codex session and its own account read named no account, or named the same one; a report past two account intervals reads as stale. The name is made in the helper with main's account key, which the control registration gives only to local runs: without it (no control channel, an SSH run) the report names no account; account identifiers never leave the helper — test: `tests/dispatch-codex-usage.test.cjs` › "a dispatched Codex worker reports its app-server account and quota, and the pane shows them without a native session"
- `shellEvent` (`integration/agent-event.cjs`) — a Bash terminal's own reports, as bash-integration.bash sends them: shell-ready and shell-prompt, with whether codex is on PATH, CODEX_HOME and the folder
- `readRoleResult` (`electron/features/agents/dispatch-events.cjs`) — reads a versioned result object from JSON text or a parsed value. Also exports readSessionMode and readLeadSeat for shell text.
- `suggestScope` (`electron/features/agents/dispatch-scope.cjs`) — suggests editable globs and direct tests. Exports `globsOverlap`, `findScopeConflicts` and `checkoutConflicts` (writers of the same files, whatever their folders) for checks before dispatch.

## May import
- `electron/features/agents/token-rate.cjs`
- `electron/features/agents/agent-settings.cjs`
- `electron/features/agents/codex-account-usage.cjs` and `electron/features/agents/start-failure.cjs` (Codex account reads; redacted startup diagnostics)
- `electron/oversized-record.cjs`
- `electron/session-files.cjs`
- `electron/transcript-tail.cjs`
- `electron/boundaries.cjs`
- `electron/features/team/*.cjs` (Team's board, context, explicit ledger and inbox interfaces)
- `electron/features/dashboard/records-routing.cjs`
- `electron/features/agents/call-seat.cjs`, `electron/features/agents/owner-mention.mjs` and `electron/app/owner-decisions.cjs` (seat maps and descriptions, owner-decision detection and pane waiting state)
- `electron/features/cli-adapters/workers.cjs`, `electron/features/cli-adapters/worker-git.cjs` and `electron/features/cli-adapters/ssh-runtime.cjs` (worker approvals, linked worktree detection and the carried module map)
- `electron/features/memory/*.cjs`, `electron/features/run-steps/run-steps.mjs`, `electron/features/run-steps/redact.cjs` and `electron/shared/privacy-scrub.cjs` (project memory storage, step folding and validation of redacted step metadata)

## Invariants
- A worker is known only from the helper's declarations, never shell commands, prompt filenames or stdout; events require the session's key at admission and project, well-formed fields and at most 16 KB, are persisted to the run's outbox, MAC'd and sequenced before main is woken, and are acknowledged and applied once; a declaration creates a starting row with an unconfirmed notice after 15 s without a start; a missing acknowledgment replays on a wake or the 60 s sweep without restarting the model request, and a terminal restart retains admitted-run authority without accepting another run under its earlier key; refusals count each (run, seq, code) once and log once per (run, code) without owner banners — dispatch-input records carry provider/session/input identifiers and channel origins, never message text; resumed owner inputs retain admitted owner control IDs, while initial/resumed helper briefs remain planner input. Main validates source facts and keeps them in the project record; guessed routing is misleading and any local process can reach the pipe — test: `tests/dispatch-e2e.test.cjs` › "main preserves the admitted row and inbox across host restart and reports a forged late event by code"; test: `tests/dispatch-e2e.test.cjs` › "main binds delivery before launch and publishes the fifteen-second starting notice without a worker start"; test: `tests/dispatch-inbox.test.cjs` › "an unadmittable frame is counted once across wakes and sweeps and logged once per run and code"; test: `tests/dispatch-inbox.test.cjs` › "any order, duplication or loss of wake-ups applies each event once in seq order; a forged MAC or an unknown key is refused with its code"; test: `tests/dispatch-outbox.test.cjs` › "a failed wake retains signed events on disk and only an authenticated acknowledgment removes them"; test: `tests/dispatch-events.test.cjs` › "Bash commands, prompt filenames and helper stdout text never create or update a call"; test: `tests/dispatch-events.test.cjs` › "bad keys, projects, unknown ids, malformed fields and oversized payloads are rejected"
- Workers can start while another worker has overlapping scope. What is declared is what runs: the helper builds the CLI's argv itself from its options, validates the optional seat and its specialty, carries it on both declaration and start events, and rejects unknown, repeated, missing or conflicting ones, and rejects absolute or parent-traversing --allow globs before admission — a loose option lets a worker run other settings than reported — test: `tests/dispatch.test.cjs` › "helper constructs exact Codex/Claude argv and rejects incomplete or ambiguous options"; test: `tests/dispatch-e2e.test.cjs` › "unsafe allow globs fail at argument parsing before admission or launch"; test: `tests/dispatch-team.test.cjs` › "a scoped build starts while a worker with overlapping scope is still running"; test: `tests/dispatch-team.test.cjs` › "removed roundtable options fail once before dispatch or detach"
- "started" is printed and sent only from the worker's own records (its session, and Codex's turn context) within 30 s (60 s for a detached helper) — while it runs, or from everything it left once it exits — never from its exit alone; otherwise exactly one failed-start line and an unconfirmed start/end pair — the start line is the lead's proof the task ran, and a fast worker did run. Detached receipts keep the first confirmed launch and confirmation times and the settlement time. Role tools use these times and retain observation-based timing for legacy receipts. An answer becomes readable once the engine reports settlement — test: `tests/dispatch.test.cjs` › "a worker that exits right after its records is confirmed from them; without them it still failed to start"; test: `tests/dispatch-detach.test.cjs` › "detached helper uses an independent process group, file stdio and the original start receipt"; test: `tests/dispatch.test.cjs` › "detached Codex and Claude write engine timing and expose it to wait without changing the end line"; test: `tests/role-tools.test.cjs` › "role timing follows the engine across delayed queries, running roles, stops and legacy receipts". A batch member that start_role returned at launch gets exactly one end, wherever its helper died and whenever the app restarted, and never two: a run's fate is decided once (`DetachedRuns.decide`, a create-once `.fate` file that appears whole), by its helper right before it tells the app of the run (`begun`) or by a settler ending it unbegun (`settled`); a settled fate holds for every settler, so one that died before writing the end is finished by the next look, and a launcher tells the app only when its own end landed; a helper that lost, or cannot read its fate, sends nothing, and until it begins its receipt writes never replace a settler's end. Only a receipt its launcher marked `fenced` (its helper keeps the fate) ends at the start window while its helper lives: an earlier version's live helper runs on to its own end. The launcher that decided reports the unconfirmed start/end pair on every way the helper failed (exit, the 60 s admission limit, a kill that did not stop it, a failed receipt write); main ends a member still unbegun from its receipt (`dispatch-intake.cjs` readRoleReceipt, read by the batch's watch in `role-batches.cjs`, which a receipt unreadable at one look does not stop and which watches a batch anew for its members still running when its ends were let go early) once its helper is gone or 120 s after it was listed, inside the batch's five-minute `HOLD_MS`; an acknowledged unconfirmed pair is replayed after a restart; a stale receipt copy is judged again as it is; the end keeps the failed start's reason for `role_result`, and a start_role refused before its run was listed leaves the turn's shared text as it was, also to the calls made at once with it (a call without shared text waits for an earlier call's to be listed or refused) — test: `tests/start-role-settle.test.cjs` › "a launcher that returned at launch reports a start its helper never began however it died: after writing its pid, past admission or when its kill does not stop it"; test: `tests/start-role-settle.test.cjs` › "an app restarted while a member was listed but not begun ends it from its receipt, with or without another end, and wakes the lead once"; test: `tests/start-role-settle.test.cjs` › "a helper whose run was already ended by a settler sends the app nothing and leaves the receipt to it"; test: `tests/start-role-settle.test.cjs` › "a settler that decided a run settled and died before writing its end is finished by the next look, once; a begun fate is never settled as unbegun"; test: `tests/start-role-settle.test.cjs` › "a live helper of an earlier version, which keeps no fate, is not ended past the start window; a stuck current one still is"; test: `tests/start-role-settle.test.cjs` › "a batch watch keeps watching a member whose receipt could not be read, and one let go early for another's decision"
- Routing fields come from worker records, and an effort Claude does not report is shown as requested; a reported mismatch names the declaration, and missing fields, the depth included, are marked unverified — routing mistakes must be visible — test: `tests/dispatch.test.cjs` › "a Claude depth nothing reported shows as asked for and unverified; a reported one is what ran"; test: `tests/dispatch.test.cjs` › "reported mismatches and missing settings never borrow the declaration"; Codex app-server's own thread, settings and reroute reports count as its records — test: `tests/dispatch.test.cjs` › "a model app-server reports after the start reaches the called-models row and replaces the placeholder"
- Helpers and hooks never wait for Agentrix's events, and a helper waits for main's control registration at most 2 s, and a refused registration is told by its code; a Claude role runs only through main's Agent SDK broker: without the control channel it fails with one sentence naming the cause and launches nothing, and an SSH project refuses it with one sentence; the helper itself never starts Claude Code; while Codex keeps running without execution control; startup instructions stay on the command line, and SessionStart reports the conversation path; a detached Codex worker's blocking request is immediately refused through its protocol response, and a foreground worker keeps its ten-minute timeout — reconnecting the app cannot lose instructions or duplicate delivery, and an unattended run cannot stall; the first event the pipe cannot deliver prints one line, `[dispatch] events not delivered to Agentrix (<errno or timeout>)`, once per process — test: `tests/dispatch.test.cjs` › "a pipe that cannot be reached is said once on the worker’s output and the worker still runs"; test: `tests/dispatch.test.cjs` › "without bootstrap or with a stalled pipe the worker still runs and finishes promptly"; test: `tests/dispatch-control.test.cjs` › "a registration main verifies within 2 s succeeds: neither the helper wait nor the channel idle limit cuts it short"; test: `tests/dispatch.test.cjs` › "a blocking worker request is declined after the timeout and the worker finishes"; test: `tests/dispatch.test.cjs` › "a detached Codex role declines blocking requests immediately and records declined items"; test: `tests/dispatch-control.test.cjs` › "registration rejection reports the failed binding without exposing credentials"; test: `tests/dispatch-startup.test.cjs` › "a Codex worker under a native lead still starts after a project-mismatch control refusal"
- Everything the helper loads from electron/ is carried in runtimeFiles and requires only Node built-ins and other carried files — plain Node cannot read app.asar and an SSH host has only the copies — test: `tests/boundary-dispatch.test.cjs` › "the helper's runtime modules require only Node built-ins and each other"
- Tests start workers only through an injected fake CLI (launch, resolveExecutable, or a fake-only PATH with no AGENTRIX_CODEX_EXECUTABLE and the profile's install folders the test's own, which the helper's Codex search also reads), never the CLI installed on the machine (a test that injects only `launch` also names its `locate`, as the Codex search follows install folders whatever PATH says; the helper's own search runs no `--version`) — results must not depend on the machine — test: `tests/boundary-dispatch.test.cjs` › "dispatch tests start workers only through an injected fake CLI"; test: `tests/dispatch.test.cjs` › "a worker start runs no `codex --version`: the helper locates Codex with a probe that runs nothing"
- SKILL.md follows the same allowed file patterns and restoration rules as other project files. Out-of-scope changes are quarantined before restoration in an exclusive linked worktree and reported in shared checkouts — test: `tests/dispatch-scope.test.cjs` › "overlapping workers keep in-scope skill edits and preserve peer changes"; test: `tests/dispatch-scope.test.cjs` › "N1: exclusive scope violations are quarantined only in a linked worktree (main=false)"

## Not ours
- Showing dispatched rows, their grouping, wording and how long they stay — Activity pane (agent-calls.cjs, ActivityPane.tsx)
- The rate calculation and reading settings from records — Activity pane (token-rate.cjs, agent-settings.cjs)
- The event pipe server and its bootstrap file — electron/events.cjs and electron/features/terminal-events/bootstrap-file.cjs
- Telling a session where the helper is — the startup note (electron/features/agents/handoff.cjs)
- Copying the runtime into packaged builds and onto SSH hosts — scripts/after-pack.cjs, electron/remote-connection.cjs, integration/remote-worker.py
- Which model takes a task and what its brief says — the lead, using the routing guide
- The BOUNDARY.md format and its checker — scripts/module-boundaries.cjs
