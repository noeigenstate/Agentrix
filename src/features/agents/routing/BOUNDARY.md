# Boundary: Model-routing dialog

Shows the selected project's accepted team settings and its running Orchestrator. Saves edits to the selected scope.
The dialog uses `src/features/agents/seats-dialog.css` for its layout and controls.
The team chart marks a role Agentrix no longer ships as 已下线, with the role that took its work over and one click to stop it.
For a project the dialog has a third tab, 团队记忆: it mounts the team memory panel, which reads and changes its own data, and shows the count the panel reports.

## Owns
- `src/features/agents/SeatsDialog.tsx`
- `src/features/agents/routing-seats.ts`
- `src/features/agents/routing-store.ts`
- `src/features/agents/SeatsHost.tsx`
- `src/features/agents/RoutingKeyCard.tsx`
- `src/features/agents/RoleEditor.tsx`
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
- The chart uses the team order and exposes every seat's controls — test: `tests/seats-ui.test.cjs` › "org chart uses fixture order and gives each seat its own model, effort and fast controls"
- The edit menu uses the model's own effort levels and fast availability, and says what a picked model did not take — test: `tests/team-models-dialog.test.cjs` › "a model change says which depth, speed or Ultracode the new model did not take"; test: `tests/seats-ui.test.cjs` › "the 更换 menu lists the row’s own efforts, switches fast only where the row has it"
- A project save uses the digest at the start of its draft — test: `tests/seats-ui.test.cjs` › "a file-watch refresh does not replace a draft’s compare-and-swap digest"
- The read-only box follows accepted roles and the running lead — test: `tests/seats-ui.test.cjs` › "the conversation box uses accepted settings across drafts"
- Confirmation shows full project text and main’s allowed actions — test: `tests/routing-review-ui.test.cjs` › "routing review shows every change, flag and custom text as plain text"
- Cards after the lead reorder by drag and by the role menu; the order is saved — test: `tests/seats-ui.test.cjs` › "team cards reorder by drag and by the role menu, and the order is saved"
- The key follows accepted roles and shows the lead the conversation runs now — test: `tests/seats-ui.test.cjs` › "the routing key refreshes accepted roles and shows the lead the conversation runs now"
- The role editor shows only a name, one required description, the three access tiers and the folded shared rules, then run settings; save is pressable only with a name and a description (and a change, for a saved role) and says why not; main validates again on save — test: `tests/role-definition-ui.test.cjs` › "a new role shows the copy choice, name, one description, the three access tiers, the rules line and run settings, nothing else"; test: `tests/role-definition-ui.test.cjs` › "save is pressable only with a name and a description, and the line beside it says what is missing"

## Not ours
- Validating seat choices and role rules — Model routing backend.
- Saving seat choices and applying them at launch — Model routing backend and the launch runtimes.
- Rendering the Agent tab and tracking its calls — Activity pane.
