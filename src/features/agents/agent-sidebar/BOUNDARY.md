# Boundary: Agent sidebar

Composes the Agent tab. In conductor mode it is the team's member directory: the Orchestrator and every enabled member on top, and 团队与模型 at the bottom.
Where the lead is two positions the tab is 任务, the manager and its tasks (`src/features/manager-work`), counted by those that need the owner; the member window stays this module's.
A run held until the computer has room for it (`waitingFor`) says so in words where its start was said, in a neutral grey with no clock and with 停止: it is neither at work nor the owner's to settle.
A single model keeps the detailed Orchestrator block and its sub-agents by model. The composer's @ is asked for through the `agentrix:room-mention` window event `{ projectId, action: 'toggle' | 'add' | 'clear', seat? }`; the reading view listens.
A member's window (what it is doing now, step by step) is asked for through the `agentrix:member-window` window event `{ projectId, seat, runId?, last?, lead?, trigger? }` (`last`: the member's last task, by its call; `lead`: `researcher` for a run the Researcher sent, whose pane then says whether its lead runs), sent by the directory and the conversation; AgentSidebar listens and mounts it beside the tab, so it opens while the bar is folded or shows the files.
A called model's row in the model list or the narrow window's chip asks by its call (`openCall` in `subagent-splits.ts`); AgentSidebar answers for its own project's terminals with the member (`memberSeat`) and the run.

## Owns
- `src/features/agents/AgentSidebar.tsx`
- `src/features/agents/TeamDirectory.tsx`
- `src/features/agents/StuckDialog.tsx` (the dialog a stuck member's card opens)
- `src/features/agents/team-directory.ts`
- `src/features/agents/team-mode.ts`
- `src/features/agents/MemberWindow.tsx` and `member-window.css`
- `src/features/agents/member-window.ts`
- `src/features/agents/useRunView.ts`

## Interface
- `AgentSidebar` (`src/features/agents/AgentSidebar.tsx`) — gives App the rendered Agent tab and its running worker count to pass to the files module; App gives it whether a file preview covers the room and the guarded way to close it. The file also exports `OverviewMemberWindow`, the member window App shows over the overview, where no sidebar is mounted.
- `TeamDirectory` (`src/features/agents/TeamDirectory.tsx`) — the conductor-mode directory, which AgentSidebar loads on first use.
- `directoryMembers` (`src/features/agents/team-directory.ts`) — the members, their state and their order; the file also exports `roomMention`, the @ event.
- `openMemberWindow` (`src/features/agents/member-window.ts`) — asks for a member's window (`{ projectId, seat, runId?, last?, trigger? }`); the file also exports the phase words (`PHASE_WORDS`) the conversation's live line uses.
- `useStuckDialog` (`src/features/agents/StuckDialog.tsx`) — the stuck dialog of a list of members, for the directory, and for the right column and the manager's tasks of two positions; it stays with the run it was opened for.

## May import
- `src/features/agents/AgentCalls.tsx`
- `src/features/agents/MainModel.tsx`
- `src/features/agents/subagent-splits.ts`
- `src/features/agents/routing-seats.ts` (a call's role and a seat's model family) and `src/features/agents/routing-store.ts` (shared project and terminal routing subscription)
- `src/features/agents/AgentBrandIcon.ts`
- `src/features/agents/action-text.ts`
- `src/features/room/RoomTalk.tsx` (the roles' talk of the run a member window shows, and its messages)
- `src/features/reading/feed-parts.ts` (Markdown: a finished run's report is laid out as a reply is)
- `src/features/terminal/active-terminal.ts` (which conversation shows), `src/features/manager-work/ManagerWork.tsx`, `src/features/manager-work/needs.ts` and `src/features/manager-work/work-list.ts` (the tab of a lead that is two positions)
- `electron/shared/positions.mjs` (the two positions and their panes)
- `src/features/terminal/terminal-visibility.ts`
- `src/shared/**`

## Invariants
- The Orchestrator follows terminal selection and the called models span all project terminals — test: `tests/activity-route.test.cjs` › "the Agent tab leads with the selected terminal’s Orchestrator above calls from every terminal"
- App supplies the rendered node and counts to the files module. Switching to Agent clears file-tree focus and pauses hidden tree loads — test: `tests/boundary-activity-pane.test.cjs` › "the files module imports nothing from the agents module: the Agent tab gets its list as a node and a count from the app"
- The directory has no group-chat row: the Orchestrator leads every enabled member, idle ones included; members sort waiting for the owner, then working or failed, then unread, then idle in routing order, with calls outside the team last as 临时 — test: `tests/agent-tab.test.cjs` › "the directory leads with the Orchestrator and sorts every member by what needs the owner"
- A failure from before this start of the app (`earlier`) is no member's state and lists no temporary member, and one the member has left behind with a newer finished run marks it no more — test: `tests/team-reopen-state.test.cjs` › "after a reopen members whose failures ended before it rest, and one off the team is not listed; each end is still told once"; test: `tests/team-reopen-state.test.cjs` › "a finished run begun after a failure speaks for the member; one that ran beside it does not"
- A card shows four things and no token/s, effort or mode on its face; those are in its tooltip. A card, the member window's head and the composer's @ list show one status mark at the avatar, by one rule (`src/shared/member-state.ts`): waiting for the owner (amber), stuck or failed (red), working (blue), offline (grey clock, avatar faded, 离线 · why), online (green); an unread reply has no dot of its own, its time and line read stronger; an ended run is never counted as work, and a stopped one reads 已停止 · title — test: `tests/agent-tab.test.cjs` › "a card shows avatar, name, one indicator and one line, with speed and settings only in its tooltip"; test: `tests/member-state.test.cjs` › "one mark per member, the most pressing first: waiting for you, stuck or failed, working, offline, online"; test: `tests/agent-tab.test.cjs` › "an offline member fades and wears a clock where its dot was, says why on its line, and a stuck one reads red above it" An unread mark is this window's own: it never writes project.unread or calls the main process — test: `tests/agent-tab.test.cjs` › "parallel work counts on its card, and unread marks stay in the window"
- A click on a member card or its menu's 看它在做什么 opens that member's window and opens no split, a failed member's on the failed task with its reason, a resting one's on the last task it ended (`memberRequest`), which gives way to a newly started one, while a failed one or one with a step left open stays (`staysShown`); the hover @ asks the composer for an @ without sending, and the Orchestrator's card closes the preview and splits and clears the @. A stuck member's card opens the stuck dialog instead: 结束这次任务 stops the run (`stopAgent`), 结束并让它接着做 waits for main to prove the run stopped before resuming the same conversation (`room.stopAndResume`), 再等等 asks main to judge it again (`waitStuckRole`, closing after main clears the mark); a refusal is said in words and focus returns to the card — test: `tests/agent-tab.test.cjs` › "a member card opens its window, the hover @ asks for an @, and the Orchestrator’s card clears it"; test: `tests/member-window.test.cjs` › "a stuck member has one red dot and its reason on the card and in the window head, and its card opens the stuck dialog with three actions"; test: `tests/member-last-report.test.cjs` › "a card that says 已交回 opens that task with its report and says it is over; read once, the card and its menu open it again"
- A single model keeps the detailed Orchestrator and its calls by model, and 团队与模型 opens the routing dialog — test: `tests/agent-tab.test.cjs` › "a single model keeps the detailed view, and 团队与模型 opens the routing dialog". The left panel's words, round marks and right ends stand 24px from both edges in the title and all three tabs, with a scroll bar or without — test: `tests/left-panel-gap.test.cjs` › "the Agent tab stands on the same line, with a team and without, and its foot’s line crosses as before"
- The member window lists only the tasks in progress (the newest first and chosen, a list only when there are several), stands a finished run opened by id, or a failed member's last task, alone with its report on top, reads a run only while it shows it and again only on a newer revision of that run, holds no timer while nothing it shows runs, and returns focus to its opener on Esc or close; the roles' talk the shown run took part in, asking or answering, is drawn among its steps by time as chat messages opening with "@对方", and lights no unread mark; from 1200px of window width the steps stand at the left and the report, or the latest words while there is none, at the right, each scrolling by itself, and below that under each other; a run that ended never shows a stage in progress, even before its record is read again — test: `tests/member-window.test.cjs` › "in a wide window the steps stand at the left and the latest words or the report at the right, each scrolling by itself; a narrow one is as before"; test: `tests/member-window.test.cjs` › "a run that ended shows no stage in progress, no end point ahead and no step still running, whatever its record says yet"; test: `tests/member-window.test.cjs` › "the window lists only work in progress, the newest first, and a finished run opened from the conversation alone"; test: `tests/member-window.test.cjs` › "the asker’s and the answerer’s windows both draw their talk among the steps as chat messages, two roles of one seat apart, and no unread mark lights"

## Not ours
- Rendering the lead model and prompts — Agent tab.
- Opening and rendering worker splits — Activity pane and Sub-agent view.
- The composer's @ list and sending to members — Reading view.
- A run's steps, progress and their storage — Run steps (`electron/features/run-steps`) and the memory module.
- The roles' talk, its entries and how one message is drawn — Room history (`src/features/room/RoomTalk.tsx`).
