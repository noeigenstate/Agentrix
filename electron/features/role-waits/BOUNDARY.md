# Boundary: Role waits

Tracks local team commands, registered waits and review time in the main process. Readers, timers and message delivery are injected.

## Owns
- `electron/features/role-waits/**`

## Interface
- `createRoleWaits` (`electron/features/role-waits/index.cjs`) — observeSteps takes a pane's confirmed call and step updates. roleEnded, cancelTerminal, cancelProject and dispose release timers.

## May import

## Invariants
- A registered wait covers overlapping commands without holding other roles — test: `tests/role-waits.test.cjs` › "a 12-minute wait leaves another role free to finish"
- Only an overdue wait reports process and output observations — test: `tests/role-waits.test.cjs` › "a five-minute estimate is exceeded strictly after seven and a half minutes"
- Each unregistered command reminds the role and lead once — test: `tests/role-waits.test.cjs` › "unregistered commands remind the role at five minutes and the lead at ten"
- A fresh seat excludes the union of registered waits — test: `tests/role-waits.test.cjs` › "a fresh replica excludes overlapping waits once"
- A review or test role past ten working minutes is asked once to hand back, and its lead is told — test: `tests/role-waits.test.cjs` › "a fresh replica excludes overlapping waits once"
- Closing a pane, project or app cancels in-flight reads — test: `tests/role-waits.test.cjs` › "teardown wins over a pending read"
- Recovery respects newer steps and existing reminders — test: `tests/role-waits.test.cjs` › "replayed starts recover commands without repeating a reminder"

## Not ours
- Admitting dispatch frames and replaying starts — Dispatch
- Recording waits and waiting for a tool — Role tools
- Delivering inputs to running roles and the lead — Interventions and native sessions
