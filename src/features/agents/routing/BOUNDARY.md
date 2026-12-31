# Boundary: Model-routing dialog

Shows the selected project's accepted team settings and its running Orchestrator. Saves edits to the selected scope.
The dialog uses `src/features/agents/seats-dialog.css` for its layout and controls.
The team chart marks a role Agentrix no longer ships as 已下线, with the role that took its work over and one click to stop it.
For a project the dialog has a third tab, 团队记忆: it mounts the team memory panel, which reads and changes its own data, and shows the count the panel reports.

## Owns
- `src/features/agents/SeatsDialog.tsx` (the dialog's state, its bars and which part shows)
- `src/features/agents/SeatsList.tsx` (the left list: the owner and the lead, the members' table and the role library)
- `src/features/agents/SeatsDetails.tsx` (the right column: the chosen member's model and settings, and the 模型盘)
- `src/features/agents/routing-seats.ts`
- `src/features/agents/routing-store.ts`
- `src/features/agents/SeatsHost.tsx`
- `src/features/agents/RoutingKeyCard.tsx`
- `src/features/agents/RoleEditor.tsx`
- `src/features/agents/SeatsBatch.tsx`
- `src/features/agents/seats-batch.ts`
- `src/features/agents/SeatsBatchModels.tsx`
- `src/features/agents/seats-batch-models.ts`
- `src/features/agents/role-definition.ts` (the editor's description check, the three access tiers' words and the shared rules it shows)
- `src/features/agents/RoutingReview.tsx`
- `src/features/agents/role-rules.d.ts`
- `src/features/agents/routing/role-definition-rules.d.ts` (types for the shared role-definition rules the editor imports)
- `src/shared/routing-role-icons.ts` (each role's mark, also drawn on the Agent tab's role groups)

## Interface
- `SeatsHost` (`src/features/agents/SeatsHost.tsx`) — handles scoped routing requests and opens the dialog. App mounts it through ActivityPane's re-export.
- `RoutingKeyCard` (`src/features/agents/RoutingKeyCard.tsx`) — a read-only summary in ActivityPane of each role's model and setting; the dialog opens from the Team and models entry at the bottom left, not from this card.
- `roleGroups` (`src/features/agents/routing-seats.ts`) — `callSeatRole`, `modelRow`, `roleGroups`, `routeVerdict` and `shortLabel` support the Agent tab's role groups and labels.
- `followSeats` (`src/features/agents/routing-store.ts`) — the shared routing read and listener of a project's and a terminal's views.
- `roleIconOf` (`src/shared/routing-role-icons.ts`) — a role's mark by its id, the person for a custom role; the Agent tab draws it before each role group's name.

## May import

- `electron/features/cli-adapters/registry.mjs` and `electron/features/cli-adapters/capabilities.mjs` (registered providers, model ownership and capabilities)
- `src/shared/agent-events.ts`, `src/shared/agent-label.ts`, `src/shared/i18n.ts`, `src/shared/types.ts` and `src/shared/Select.tsx` (provider IDs and short names, words, types and the shared dropdown)
- `src/features/native-session/native-bridge.ts` (remote model catalog)
- `electron/features/routing/seat-rules.mjs` (shared seat validation and model rules)
- `electron/features/routing/role-rules.mjs` (shared role validation, locks and ID generation)
- `electron/features/routing/role-definition.mjs` (the description limit, the access tiers and main's definition check)
- `src/features/agents/AgentBrandIcon.ts` (provider marks) and `src/features/agents/subagent-splits.ts` (the `CallRow` type)
- `src/shared/*routing*.ts` (routing commands and automatic lead-switch notices)
- `src/shared/fast-mode.ts` (a seat's off / fast / ultrafast setting, its words and how it fits another model; a thinking level's word)
- `src/features/workspace/useProjectReorder.ts` (the shared drag-to-reorder hook)
- `src/features/team-memory/TeamMemoryTab.tsx` (the 团队记忆 tab's panel, mounted for a project)

## Invariants
- The chart uses the team order and exposes every seat's controls; the members stand in a table, one line each: role, model with its depth, duty and ⋯; the role and the model keep their columns and the duty is cut first, each whole in its tooltip — test: `tests/seats-ui.test.cjs` › "org chart uses fixture order and gives each seat its own model, effort and fast controls"; test: `tests/team-table.test.cjs` › "each member is one row of role, model with depth, duty and ⋯ under the column heads, and the lead’s entry is none"; test: `tests/team-table.test.cjs` › "the role and the model keep their columns, the duty takes what is left and goes first"
- The edit menu uses the model's own effort levels and fast availability, and says what a picked model did not take; 设置模型… sets several roles by the same rules, and names and leaves as it is a role that cannot take them, until the owner presses that group’s own button to turn its speed down or take the closest depth; a skipped role keeps all it runs with: what it would have taken from a changed role is written on itself — test: `tests/team-models-dialog.test.cjs` › "a model change says which depth, speed or Ultracode the new model did not take"; test: `tests/seats-ui.test.cjs` › "the 更换 menu lists the row’s own efforts, switches fast only where the row has it"; test: `tests/seats-batch-models.test.cjs` › "only a depth: each role is judged by its own model, and one that cannot take it is named and left as it is"; test: `tests/seats-batch-models.test.cjs` › "a skipped role is told the one change that would fit it, and takes it only when asked"; test: `tests/seats-batch-models.test.cjs` › "a skipped role that follows a changed one keeps what it runs with, written on itself, and one step takes that back too"
- A project save uses the digest at the start of its draft; a save from outside is taken over under unsaved edits, which stay, and only a role both changed is asked about, with what the other save did to it (off, removed, its access, its settings); a role left as the other save has it is out of 撤回这批, and an own new role the merge renames stays the one shown, picked and asked about — test: `tests/seats-batch.test.cjs` › "the question says what the other save did to each role: off, removed, its access, or its settings"; test: `tests/seats-batch.test.cjs` › "once the version from elsewhere is taken, taking the batch back leaves that role alone, and the notice no longer names it"; test: `tests/seats-batch.test.cjs` › "the question before a removal and the library’s ticks follow an own new role that a merge renames"; test: `tests/seats-ui.test.cjs` › "another save under unsaved edits is taken over with the edits kept, and only a role both changed is asked about"; test: `tests/seats-ui.test.cjs` › "a file-watch refresh does not replace a draft’s compare-and-swap digest"
- The read-only box follows accepted roles and the running lead — test: `tests/seats-ui.test.cjs` › "the conversation box uses accepted settings across drafts"
- Confirmation shows full project text and main’s allowed actions — test: `tests/routing-review-ui.test.cjs` › "routing review shows every change, flag and custom text as plain text"
- Rows after the lead reorder by drag and by the role menu; the order is saved. Copies follow their number, in main and in the window alike; 撤回这批 takes back only what the batch changed and keeps what was set since; where it would lose changes on added roles it names them and asks; the library refuses more roles than the team’s seat file holds, by main’s own measure (`electron/features/routing/team-roles.cjs` maxSeatSnapshotBytes) — test: `tests/seats-ui.test.cjs` › "team cards reorder by drag and by the role menu, and the order is saved"; test: `tests/seats-batch-models.test.cjs` › "copies past nine follow their number in main and in the window, and only an order of the owner’s own is saved"; test: `tests/seats-batch.test.cjs` › "taking a batch back keeps a later rename, and a later value of the very setting it changed"; test: `tests/seats-batch.test.cjs` › "taking added roles back asks first when it loses later changes, and names them"; test: `tests/seats-batch-models.test.cjs` › "the room the library tells is the most main saves, on this computer and over SSH"
- The key follows accepted roles and shows the lead the conversation runs now — test: `tests/seats-ui.test.cjs` › "the routing key refreshes accepted roles and shows the lead the conversation runs now"
- The role editor shows only a name, one required description, the three access tiers and the folded shared rules, then run settings; save is pressable only with a name and a description (and a change, for a saved role) and says why not; main validates again on save — test: `tests/role-definition-ui.test.cjs` › "a new role shows the copy choice, name, one description, the three access tiers, the rules line and run settings, nothing else"; test: `tests/role-definition-ui.test.cjs` › "save is pressable only with a name and a description, and the line beside it says what is missing"

## Not ours
- Validating seat choices and role rules — Model routing backend.
- Saving seat choices and applying them at launch — Model routing backend and the launch runtimes.
- Rendering the Agent tab and tracking its calls — Activity pane.
