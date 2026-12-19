# Boundary: Room backend

Tracks a pane's conversation segments, role roster, addressed messages and bounded reading snapshots.
The application shell supplies the signed worker events, project memory and sender-checked IPC.

## Owns
- `electron/app/room-*.cjs`

## Interface
- `createRoomHistory` (`electron/app/room-history.cjs`) — prior conversation segments, bounded snapshots and paged history
- `createRoomHost` (`electron/app/room-host.cjs`) — roster, message delivery, live entries and the lead's next-input note; SSH projects use shell-injected remote launch, writer-check, receipt, image-upload and broker-stash callbacks without importing `remote-connection.cjs`

## May import
- `electron/features/memory/room-records.cjs` (room entries, delivery proofs and detached handback records)
- `electron/features/agents/skill-privacy.cjs` (credential redaction for notes delivered to the lead)
- `electron/features/agents/lead-runs.cjs` (signed role bindings)
- `electron/features/team/team-locate.cjs` (asynchronous lookup of the local role board and receipts)
- `electron/features/cli-adapters/registry.cjs` and `electron/features/cli-adapters/registry.mjs` (provider and billing selection)
- `electron/features/routing/seat-rules.mjs` and `electron/features/cli-adapters/workers.cjs` (role launch and roster choices)
- `electron/features/routing/offline-reasons.json` (the roster and the room's offline delivery reasons)
- `electron/features/native-session/validate.cjs` (image input validation)
- `electron/features/agents/owner-mention.mjs` (owner-decision mention detection and room entry tagging)

## Invariants
- A role reply links to proved owner delivery in its pane and supplies the lead's next input note — test: `tests/room-role-tools.test.cjs` › "a running role answers the owner through the inbox and signed outbox, with a quote and a note for the next lead turn"
- Room history preserves role and delivery identity during storage and replay — test: `tests/room-entries.test.cjs` › "isolated Git project records recover owner messages, delivery proof and the newest dispatch projection". Every live entry, read answer and packet names its conversation, the first segment of the pane's current chain, decided in one place (`electron/app/room-segments.cjs`): a new conversation the owner asks for begins a chain, an automatic reconnect, a lead switch and a restart stay in theirs, and a history the owner resumes is the chain that holds it — test: `tests/room-host.test.cjs` › "room packets follow the conversation across reconnect, /new and returning to a selected history"; test: `tests/room-host.test.cjs` › "automatic reconnect, a cross-CLI lead switch and reopening either history after restart keep one room chain"
- Replies only update the conversation. Notes for the lead redact credentials while preserving paths and hosts — test: `tests/room-entries.test.cjs` › "replies update the conversation without notifying, and lead notes hide credentials only"
- An owner message with no successful target has an undelivered revision. A retry has its own identity — test: `tests/room-entries.test.cjs` › "the project record marks an undelivered owner message and a retry has only one delivered revision". An owner message id is used once per project: a second send of it, in any pane, in any letter case and after a restart, is refused before anything is saved or delivered, and a record store that cannot be read refuses the send too, so the first message keeps its words — test: `tests/room-host.test.cjs` › "a closed record store cannot spool or deliver a duplicate owner message after restart". A message belongs to the conversation it was submitted in: a lead switch that keeps the conversation saves and delivers it with the new roster, and a new conversation or a closed pane refuses it — test: `tests/room-send.test.cjs` › "a lead switch during submission keeps the conversation and uses the new roster". A refused or failed delivery to an authorised run revokes that run's right to reply at once, for that message and that run only — test: `tests/room-send.test.cjs` › "an authorized refusal revokes only that run while another broadcast receipt is pending". A queued-mail file that is damaged or names other recipients than the saved message is never delivered: its bytes are kept aside and the saved recipients are settled as failed once — test: `tests/room-send.test.cjs` › "damaged files without a stored receipt are preserved and settled once for the original recipient". A full owner-run registry drops ended runs first and refuses a new start while every run is unfinished — test: `tests/room-host.test.cjs` › "unfinished owner runs outlast ended runs at the registry and SSH file limits"
- The owner addresses roles in conductor mode only: with it off the room lists no member, refuses a message to one and holds queued mail. Owner-addressed roles use their configured access. A scoped role answers read-only and an all-access role waits for current writers — test: `tests/room-send.test.cjs` › "direct roles follow their access tier and reserve the writer" — test: `tests/room-send.test.cjs` › "with conductor mode off the room lists no member and refuses a message to a role"
- A stop-and-resume waits for settled process-exit evidence for the addressed run and uses a known prior conversation — test: `tests/room-send.test.cjs` › "stop and resume waits for exact exit proof and resumes the same conversation once"
- An SSH room launch pre-books owner run identity before calling the server, rolls back on non-start, queues blocked writers, enforces SSH image limits (at most 4 PNG/JPEG/WebP images totaling 4 MiB raw, uploaded once per message for server CLIs or stashed locally for Claude) and falls back to `event.answer` for owner replies — test: `tests/room-ssh-send.test.cjs` › "SSH idle launch pre-books owner binding before dispatch-launch and rolls back on failure"
- Desktop-admitted SSH room runs persist their bindings locally across restarts so pending mail delivered before a new lead segment and replayed owner replies/handbacks still verify against desktop proofs without trusting server self-reports — test: `tests/room-ssh-restart.test.cjs` › "SSH pending offline mail delivered on restart shows reply after owner message and handback even after lead opens a new segment"

## Not ours
- Provider processes, project memory schema, sender validation and window rendering.
