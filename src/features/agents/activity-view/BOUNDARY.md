# Boundary: Activity view

The right column of the expanded project, with one lead as with two positions: who of the team works on what, in which phase and for how long, who waits for the owner and with what, who is stuck,
who stands by, who is offline, and always at its foot how full each account is. Below 1200px it lies over the conversation.
Its settings open behind a button, left of the column over the conversation; the routing dialog's module supplies them, and this one the usage in them.
There each account on a plan is a row of a table, 5 hours and the week its columns; what they do not hold, its run mode, API spend and notices are short rows under it. An allowance split by model (`usage.quotaGroup`) shows the groups of the models the project runs.
## Owns
- `src/features/agents/ActivityPane.tsx`
- `src/features/agents/ApiUsage.tsx` (the project's usage as main reads it, and what of it each agent shows)
- `src/features/agents/SettingsUsage.tsx` (the usage in the column's settings; `src/features/agents/team-column.css` lays it out)
- `src/features/agents/Metric.tsx` (how a count and a reset time are written)
- `src/features/agents/TeamColumn.tsx` (the head, the list, the foot and the button of the settings; `src/features/agents/team-work.css` lays it out)
- `src/features/agents/TeamWork.tsx` (the list)
- `src/features/agents/team-work.ts` (who stands in which part of it, and with which words)
- `src/features/agents/UsageFoot.tsx`

## Interface
- `ActivityPane` (`src/features/agents/ActivityPane.tsx`) — the right column for ProjectPanel's terminal and project. Re-exports `SeatsHost` for App.
- `SettingsUsage` (`src/features/agents/SettingsUsage.tsx`) — the usage in the column's settings, drawn from the column's own reading.
- `exactCount` (`src/features/agents/Metric.tsx`) — formats exact counts for the activity view and the Agent tab.

## May import

- `electron/features/cli-adapters/*.mjs`
- `src/features/agents/AgentBrandIcon.ts`
- `src/features/agents/TeamSettings.tsx` (loaded as the settings first open), `src/features/agents/team-column.ts` (whether the column lies over the conversation, and where its errors go) and `src/features/agents/seats-draft.ts` (how many changes are not saved)
- `src/features/agents/team-directory.ts`, `src/features/agents/StuckDialog.tsx`, `src/features/agents/member-window.ts`, `src/features/agents/subagent-splits.ts`, `src/features/terminal/active-terminal.ts` and `src/features/terminal/terminal-visibility.ts` (what each member does now, its window, the shared clock, and a lead's conversation)
- `src/features/manager-work/work-list.ts` (`plainWords`: a question without its Markdown marks)
- `src/features/agents/SeatsHost.tsx`
- `src/features/agents/routing-seats.ts` (the seat each enabled role runs, for the models in use)
- `src/features/agents/routing-store.ts` (shared routing read and listener for the card)
- `src/features/native-session/native-billing-link.ts`
- `src/features/native-session/native-bridge.ts` and `src/features/native-session/native-store.ts`
- `src/features/native-session/native-words.ts`
- `src/shared/**`

## Invariants
- The pane never acts on its own and types nothing into a CLI — test: `tests/boundary-activity-pane.test.cjs` › "the pane never acts on its own: no completion or editor controls"
- The usage is only read — test: `tests/boundary-activity-pane.test.cjs` › "the usage only reads the main process"
- A quota update refreshes only that project's usage — test: `tests/native-session-ui.test.cjs` › "a quota change reported for one project makes only that project’s usage card read again"
- No agent, in any run mode, shows this round's or this conversation's token counts — test: `tests/activity-route.test.cjs` › "no CLI shows round or conversation token rows, and the limits and other rows stay"
- Whoever works stands with what it works on and a clock, whoever needs the owner apart with the shared word, the rest in one line, those offline apart from those standing by; a click leads to a lead's conversation, a member's window or the stuck dialog. Every lead conversation that waits for the owner stands in the list with what it asks, never the owner's own terminal; a lead is told by its own work and its running members, and what presses a member is on that member's row — test: `tests/team-work.test.cjs` › "who waits for the owner, is stuck or waits for room stands apart with the shared word and no clock; an offline one is headed as offline and says why"; test: `tests/team-column.test.cjs` › "a click leads to a lead’s conversation, a member’s window, or for a stuck one the dialog that ends its task or waits"; test: `tests/team-real-state.test.cjs` › "every lead conversation that waits for the owner stands there with what it asks, never the owner’s own terminal"; test: `tests/team-real-state.test.cjs` › "a lead is told by its own work: a stopped or held manager is not at work, and what presses a member is not the manager’s"
- What main says again draws nothing again — test: `tests/team-work.test.cjs` › "what main says again is the same list, so nothing of it is drawn again"
- A working member's hammer strikes twice in steps of 40 ms and then rests 1.5 s, on an HTML box round its icon, by the one timer that moves the spinner (`PACED`, `src/shared/seen.ts`): between two steps and in the rest nothing runs for it (a spinner, which never rests, keeps the timer going), and unseen or with motion off it is still — test: `tests/member-working-rest.test.cjs` › "the working hammer moves with the other paced marks, a whole step of 40 ms at a time"; test: `tests/marks-rest.test.cjs` › "the hammer and the dot move together for two strikes, rest at home without one wake, and move again"
- The panel's words stand 24px from both edges, with a scroll bar or without — test: `tests/activity-pane-gutter.test.cjs` › "both sides of the panel have the same gap, and a scroll bar stands inside it"

## Not ours
- Reading agent records and account data — Activity pane.
- Showing the lead model and its prompts — Agent tab.
- The team in the column's settings, its edits and what is not saved — Model-routing dialog.
- Deciding when to show the pane or expand the project — Workspace.
