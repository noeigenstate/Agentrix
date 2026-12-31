# Boundary: The manager's work

The first tab, 任务, of a project whose lead is two positions: the Engineering Manager on top, then the tasks the Researcher handed to it, under way, waiting and finished, each with its counted parts and its last report.
Its data is main's `Project.work` (`electron/app/manager-work.cjs`, types in `src/shared/types.ts`); nothing here keeps, guesses or changes a state of its own. That a part is stuck or waits for the owner's confirmation is main's word on its run's row (`agentUsage.calls`). The small card's one line on the manager (`src/features/terminal/ProjectTerminals.tsx`) reads the same list.

## Owns
- `src/features/manager-work/**`

## Interface
- `ManagerWorkPanel` (`src/features/manager-work/ManagerWork.tsx`) — the tab's content, given the project, the language and the guarded way to close a file that covers the conversation; AgentSidebar loads it on first use
- `openTasks` (`src/features/manager-work/work-list.ts`) — the tasks still open, with `partsBack` and `titleOf`, for the tab's count and the small card's line

## May import
- `src/shared/**`
- `src/features/terminal/active-terminal.ts` and `src/features/terminal/position-shown.ts` (showing the manager's conversation)
- `src/features/native-session/native-bridge.ts`, `src/features/native-session/native-store.ts` and `src/features/native-session/native-words.ts` (the manager's Stop)
- `src/features/agents/AgentBrandIcon.ts` and `src/features/agents/MainModel.tsx` (its mark, its round and the switch it is on its way to)
- `src/features/agents/member-window.ts`, `src/features/agents/StuckDialog.tsx`, `src/features/agents/subagent-splits.ts`, `src/features/agents/team-directory.ts` and `src/features/agents/team-directory.css` (a part's window or its stuck dialog, the runs' rows and the splits a click closes, the lead's presence and the member card's look)

## Invariants
- The tasks stand by state, the finished ones folded beside open ones and unfolded alone, the newest first — what is under way comes before what is over — test: `tests/manager-work-view.test.cjs` › "with nothing else there the finished ones are unfolded, the newest first; with no task at all a line says how one comes"
- Progress is counted, and only a part handed back counts; a part opens its member's window on that run — a guess would promise what nobody knows — test: `tests/manager-work-view.test.cjs` › "the tasks stand by where they are, count only what was handed back, and a part opens its member on that run"
- A part that is stuck or waits for the owner's confirmation says so with a mark of its own and no running clock, a stuck one marks its task and opens the stuck dialog on its own run, and a member's step draws no other task anew — test: `tests/manager-work-view.test.cjs` › "a stuck part and one that waits for the owner say so, and a stuck one marks its task and opens the stuck dialog on its run"
- The manager's Stop is there as long as it or a member of it works or waits to start, and under a stopped manager a task under way reads 已停止 — a Stop that ends nothing misleads — test: `tests/manager-work-view.test.cjs` › "Stop stands while a member works or waits to start, and once they are stopped the card, the task and the members read 已停止"
- A stopped task says when it was stopped, by its members' ends and the manager's own turn, and no age where main gave no time — its `since` is the start of the work — test: `tests/workbench-narrow.test.cjs` › "a stopped task says when it was stopped, and no age where the page is not told"
- An error is said in main's sentence, never as a bare code — test: `tests/manager-work-view.test.cjs` › "a manager that failed says main’s sentence, and never a bare code"

## Not ours
- Which tasks there are, their states and their parts — main (`electron/app/manager-work.cjs`)
- The manager's conversation and the way back from it — Terminal view and Native session view
- The team, its models and who is in it — the right column (`src/features/agents`)
