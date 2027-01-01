# Boundary: The manager's work

The first tab, 任务, of a project whose lead is two positions: the tasks the Researcher handed to the Engineering Manager, what needs the owner first, then under way, next, the results the owner has not looked at and the earlier ones, each with its counted parts, its last report or its opened result; and the manager itself at the foot of every tab.
Its data is main's `Project.work` (`electron/app/manager-work.cjs`, types in `src/shared/types.ts`); nothing here guesses or changes a state; only which results were looked at is kept here, in the window's storage (`seen-results.ts`). That a part is stuck or waits for the owner's confirmation is main's word on its run's row (`agentUsage.calls`). The small card's one line on the manager (`src/features/terminal/ProjectTerminals.tsx`) reads the same list.

## Owns
- `src/features/manager-work/**`

## Interface
- `ManagerWorkPanel` (`src/features/manager-work/ManagerWork.tsx`) — the tab's content, given the project, the language and the guarded way to close a file that covers the conversation; AgentSidebar loads it on first use
- `ManagerFoot` (`src/features/manager-work/ManagerWork.tsx`) — the manager's mark, state, clock and Stop, and what it has to say, for the foot of the sidebar under each of its tabs
- `useNeeds` (`src/features/manager-work/needs.ts`) — how many of a project's tasks need the owner, for the tab's number
- `openTasks` (`src/features/manager-work/work-list.ts`) — the tasks still open, with `partsBack` and `titleOf`, for the small card's line; the rules of the column are pure functions there (`rowsOf`, `markOf`, `groupsOf`, `placesOf`)

## May import
- `src/shared/**`
- `src/features/terminal/active-terminal.ts` and `src/features/terminal/position-shown.ts` (showing the manager's conversation)
- `src/features/native-session/native-bridge.ts`, `src/features/native-session/native-store.ts` and `src/features/native-session/native-words.ts` (the manager's Stop)
- `src/features/agents/AgentBrandIcon.ts` and `src/features/agents/MainModel.tsx` (its mark, its round and the switch it is on its way to)
- `src/features/agents/member-window.ts`, `src/features/agents/StuckDialog.tsx`, `src/features/agents/subagent-splits.ts`, `src/features/agents/team-directory.ts` and `src/features/agents/team-directory.css` (a part's window or its stuck dialog, the runs' rows and the splits a click closes, the lead's presence and the stuck dialog's look)
- `src/features/files/column-ways.ts` and `src/features/files/file-icons.tsx` (a result's changed file and the Git tab, and a file's icon)

## Invariants
- A task is 正在处理 only while a member works on it or the manager itself works and is on it; main's saved `working` proves neither, so with nobody on it it is 已暂停 and no clock runs — test: `tests/manager-work-truth.test.cjs` › "only a manager that works itself or a member at work makes a task 正在处理; an idle, stopped, failed or reopened one leaves it paused". Only a question the owner has to answer (`asks`), a stuck part and one that waits for a confirmation need the owner; what the two leads settle is 正在商量 — test: `tests/manager-work-truth.test.cjs` › "what needs the owner stands first and is all that is counted"
- A click on a task leads to its question, else its letter, in the Researcher's conversation, its other button alone unfolds it, and a letter's line leads back to a task the project has: the sidebar shows this tab, and the column takes the task asked for (`onTaskAsked`, `src/shared/message-jump.ts`), unfolds the next and the earlier ones for it and lights it — test: `tests/manager-work-view.test.cjs` › "a click on a task leads to its question and its letter in the Researcher’s conversation, its arrow alone unfolds it; one with neither is plain text"; test: `tests/manager-work-truth.test.cjs` › "a letter’s line leads back to its task while a column lists it, and is the plain line otherwise"; test: `tests/manager-work-look.test.cjs` › "a letter’s way back finds its task among the next ones left out, the folded earlier ones and an opened result"
- An ended task is new until its result was opened or the owner wrote to the Researcher after it; one result is open at a time, in its own place, and the same click or Escape closes it — the owner sees what they have not seen, over a restart too — test: `tests/seen-results.test.cjs` › "what had ended when a project is first seen counts as looked at; what ends after is new until looked at, over a restart too"; test: `tests/manager-work-look.test.cjs` › "an ended task opens its result and leads to its letter; one is open at a time, and the same click or Escape closes it"; test: `tests/manager-work-view.test.cjs` › "the finished ones looked at stay folded, and with no task at all a line says how one comes"
- Progress is counted, and only a part handed back counts; a part opens its member's window on that run — a guess would promise what nobody knows — test: `tests/manager-work-view.test.cjs` › "the tasks stand by where they are, count only what was handed back, and a part opens its member on that run"
- A part that is stuck or waits for the owner's confirmation says so with a mark of its own and no running clock, a stuck one marks its task and opens the stuck dialog on its own run, and a member's step draws no other task anew — test: `tests/manager-work-view.test.cjs` › "a stuck part and one that waits for the owner say so, and a stuck one marks its task and opens the stuck dialog on its run"
- The manager's Stop is there as long as it or a member of it works or waits to start, and under a stopped manager a task under way reads 已暂停 — a Stop that ends nothing misleads — test: `tests/manager-work-view.test.cjs` › "Stop stands while a member works or waits to start, and once they are stopped the card and the members read 已停止, the task 已暂停"
- A paused task says when it was stopped, by its members' ends and the manager's own turn, and no age where main gave no time — its `since` is the start of the work — test: `tests/workbench-narrow.test.cjs` › "a stopped task says when it was stopped, and no age where the page is not told"
- An error is said in main's sentence, never as a bare code — test: `tests/manager-work-view.test.cjs` › "a manager that failed says main’s sentence, and never a bare code"

## Not ours
- Which tasks there are, their states and their parts — main (`electron/app/manager-work.cjs`)
- The manager's conversation and the way back from it — Terminal view and Native session view
- The team, its models and who is in it — the right column (`src/features/agents`)
