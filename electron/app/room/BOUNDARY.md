# Boundary: Room backend

Tracks a pane's conversation segments, role roster, addressed messages and bounded reading snapshots.
The application shell supplies the signed worker events, project memory and sender-checked IPC.

## Owns
- `electron/app/room-*.cjs`

## Interface
- `createRoomHistory` (`electron/app/room-history.cjs`) — prior conversation segments, bounded snapshots and paged history
- `createRoomHost` (`electron/app/room-host.cjs`) — roster, message delivery, live entries and the lead's next-input note

## May import
- `electron/features/memory/room-records.cjs` (room entries, delivery proofs and detached handback records)
- `electron/features/agents/lead-runs.cjs` (signed role bindings)
- `electron/features/cli-adapters/registry.cjs` and `electron/features/cli-adapters/registry.mjs` (provider and billing selection)
- `electron/features/routing/seat-rules.mjs` and `electron/features/cli-adapters/workers.cjs` (role launch and roster choices)
- `electron/features/native-session/validate.cjs` (image input validation)

## Invariants
- A role reply links to proved owner delivery in its pane and supplies the lead's next input note — test: `tests/room-role-tools.test.cjs` › "a running role answers the owner through the inbox and signed outbox, with a quote and a note for the next lead turn"
- Room history preserves role and delivery identity during storage and replay — test: `tests/room-entries.test.cjs` › "isolated Git project records recover owner messages, delivery proof and the newest dispatch projection"

## Not ours
- Provider processes, project memory schema, sender validation and window rendering.
