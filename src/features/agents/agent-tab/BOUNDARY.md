# Boundary: Agent tab

Shows the selected terminal's Orchestrator, current step and prompt history in the Agent tab.

## Owns
- `src/features/agents/MainModel.tsx`

## Interface
- `MainModelGroup` (`src/features/agents/MainModel.tsx`) — mounts the selected terminal's lead model and the routing it runs under in the Agent panel.
- `MainModel` (`src/features/agents/MainModel.tsx`) — renders the selected terminal's model and prompts.
- `useMainTurn` (`src/features/agents/MainModel.tsx`) — derives the displayed turn from the selected terminal's lead state (`lead-state.ts`) and prompts.

## May import

- `electron/features/cli-adapters/registry.mjs` (the lead CLI's label)
- `src/features/agents/AgentCalls.tsx`
- `src/features/agents/Metric.tsx`
- `src/features/agents/action-text.ts`
- `src/features/agents/lead-state.ts` and `src/features/agents/routing-store.ts`
- `src/features/native-session/native-store.ts`
- `src/shared/elapsed-clock.ts` and `src/shared/message-notes.ts` (a prompt's words without the notes of its attachments)
- `src/shared/i18n.ts`
- `src/shared/lead-routing-notices.ts` (the active automatic switch failure for the selected terminal's conversation)
- `src/shared/model-name.ts` and `src/shared/types.ts`
- `src/shared/useNow.ts`
- `src/shared/wait-words.ts` (the word of what the lead waits for)

## Invariants
- The main model, rate and current step come from the selected terminal's own records, with the configured model used until the first reply — test: `tests/activity-route.test.cjs` › "the main model section: the model its latest reply records"
- In the single-model view (MainModel) the working prompt and three most recent queued prompts are visible before opening the fold; the conductor directory's Orchestrator card condenses them to one line — test: `tests/activity-route.test.cjs` › "activity shows the working prompt and three most recent queued prompts, with an accessible fold"

## Not ours
- Choosing the terminal and composing the sidebar — Agent sidebar.
- Project-wide worker rows — Activity pane.
