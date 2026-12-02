# Boundary: Lead role inheritance

Keeps the signed, desktop-only list of roles a pane's new CLI can take over during a lead switch.

## Owns
- `electron/features/agents/lead-runs.cjs`

## Interface
- `leadRunRegistry` (`electron/features/agents/lead-runs.cjs`) — load and update the pane's role list. Also exports `leadRunFile` for cleanup, `leadRunSnapshot` for handoff, `isLeadRun` for control event admission, `adoptLeadRuns` to sign runs a resumed conversation was told about into its current manifest, and `readLeadRoles`, `readLeadRolesSync` and `roleEndText` for role delivery.

## May import
- `electron/session-files.cjs` (physical path and directory ownership)
- `electron/features/agents/dispatch-events.cjs` (manifest envelope and role seat validation)
- `electron/features/cli-adapters/workers.cjs` (registered worker provider)
- `electron/features/team/inbox.cjs` (run identity)

## Invariants
- Entries need a signed manifest and matching private run artifacts. A fresh conversation starts with its own scope — test: `tests/role-tools-handoff.test.cjs` › "a signed entry still needs a UUID, its own marker, and an answer path inside the isolated folder" — test: `tests/cross-cli-main-wiring.test.cjs` › "starting a new conversation in the same pane does not inherit the previous roles"
- Concurrent writes merge under the manifest lock and an ended run cannot become active again. Running and unread roles remain available for handoff — test: `tests/role-tools-handoff.test.cjs` › "overlapping processes retain both launches and a delayed running observation cannot revive an ended role" — test: `tests/role-tools-handoff.test.cjs` › "startup removes read results over 30 minutes old and retains unread and running roles"
- A resumed conversation's lead can read every run it is told about: one recorded under its previous manifest is signed into the current one first — test: `tests/lead-notified-runs.test.cjs` › "a run told to a resumed conversation under its previous manifest is taken into the new one before the lead is told"
- Switching preserves the manifest. Disposing the pane revokes the bootstrap before removing the manifest — test: `tests/cross-cli-main-wiring.test.cjs` › "switching keeps the pane manifest and actual pane disposal revokes it"

## Not ours
- Executing controls and recording results — Dispatch and Team.
