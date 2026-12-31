# Boundary: Activity view

Shows the expanded project's usage and quota in the Activity pane. The routing dialog supplies the routing section and host.
In a project with two positions the routing dialog's team column stands where the routing section does (`TeamColumn`), and below 1200px the pane lies over the conversation.
Each agent shows its channel and quota windows as soon as a project opens. An allowance split by model (`usage.quotaGroup`) shows the groups of the models the project runs.
## Owns
- `src/features/agents/ActivityPane.tsx`
- `src/features/agents/ApiUsage.tsx`
- `src/features/agents/Metric.tsx`

## Interface
- `ActivityPane` (`src/features/agents/ActivityPane.tsx`) — usage and routing for ProjectPanel's terminal and project. Re-exports `SeatsHost` for App.
- `exactCount` (`src/features/agents/Metric.tsx`) — formats exact counts for the activity view and the Agent tab.

## May import

- `electron/features/cli-adapters/*.mjs`
- `src/features/agents/AgentBrandIcon.ts`
- `src/features/agents/lead-state.ts` (whether the lead works or waits, from main's state)
- `src/features/agents/RoutingKeyCard.tsx`
- `src/features/agents/TeamColumn.tsx` (loaded with the first project that has two positions) and `src/features/agents/team-column.ts` (whether the shown project has a team column, and whether it lies over the conversation)
- `src/features/agents/SeatsHost.tsx`
- `src/features/agents/routing-seats.ts` (the seat each enabled role runs, for the models in use)
- `src/features/agents/routing-store.ts` (shared routing read and listener for the card)
- `src/features/native-session/native-billing-link.ts`
- `src/features/native-session/native-bridge.ts` and `src/features/native-session/native-store.ts`
- `src/features/native-session/native-words.ts`
- `src/shared/**`

## Invariants
- The pane never acts on its own and types nothing into a CLI — test: `tests/boundary-activity-pane.test.cjs` › "the pane never acts on its own: no completion or editor controls"
- The API usage card only reads usage — test: `tests/boundary-activity-pane.test.cjs` › "the API usage card only reads the main process"
- A quota update refreshes only that project's card — test: `tests/native-session-ui.test.cjs` › "a quota change reported for one project makes only that project’s usage card read again"
- No agent, in any run mode, shows this round's or this conversation's token counts — test: `tests/activity-route.test.cjs` › "no CLI shows round or conversation token rows, and the bars and other rows stay"
- The routing section only shows the team; its settings open from Team and models at the bottom left — test: `tests/activity-route.test.cjs` › "the routing card is a read-only section with no arrow and nothing to click"
- Every member in the routing section can be reached: the list scrolls where it does not fit, or the whole pane where fewer than four rows would show, never both — test: `tests/fps-panels.test.cjs` › "with no room for four rows under the usage the whole pane scrolls, never the list inside it as well"
- A working member's hammer is turned by the compositor in steps of 40 ms, on an HTML box round its icon, ten strikes to a cycle; no timer moves it, and the page wakes for it only as a cycle ends — test: `tests/member-working-rest.test.cjs` › "no timer moves the working hammer: the compositor does, in steps of 40 ms"
- The panel's words stand 24px from both edges, with a scroll bar or without — test: `tests/activity-pane-gutter.test.cjs` › "both sides of the panel have the same gap, and a scroll bar stands inside it"

## Not ours
- Reading agent records and account data — Activity pane.
- Showing the lead model and its prompts — Agent tab.
- Handling routing edits and showing accepted seat settings — Model-routing dialog.
- Deciding when to show the pane or expand the project — Workspace.
