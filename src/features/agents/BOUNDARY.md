# Boundary: Sub-agent view

What the owner sees of the called models outside the Agent tab's own list: a background task's read-only view beside a terminal's conversation,
the narrow window's header chip with the called models' list, the 「后台 N 个运行中」 badge, and a waiting worker's own terminal, which the member window mounts.
A called model's row opens its member's window (Agent sidebar); there is no split of a sub-agent's conversation and no message box for it here.
The Agent tab uses the selected terminal’s frozen role order and each call’s own recorded role name and membership.

## Owns
- `src/features/agents/SubagentChip.tsx` and `subagent-chip.css`
- `src/features/agents/BackgroundBadge.tsx` (the 「后台 N 个运行中」 badge)
- `src/features/agents/BackgroundPane.tsx` (a background task's read-only view)
- `src/features/agents/WorkerTerminal.tsx` (a waiting worker's own terminal, in its member window)

## Interface
- `BackgroundPane` (`src/features/agents/BackgroundPane.tsx`) — a background task's read-only view; the terminal grid renders one per open view
- `SubagentChip` (`src/features/agents/SubagentChip.tsx`) — the header chip and popover that list the called models where a narrow window hides the activity pane (and the left bar is collapsed); the project header renders it
- `BackgroundBadge` (`src/features/agents/BackgroundBadge.tsx`) — 「后台 N 个运行中」 for a project's terminals; the project header (the small card's too) renders it
- `WorkerTerminal` (`src/features/agents/WorkerTerminal.tsx`) — a dispatched worker's own terminal while it waits for the owner; the member window mounts it for that time alone

## May import
- `src/shared/**`
- `src/features/agents/AgentCalls.tsx`
- `src/features/agents/subagent-splits.ts`
- `src/features/terminal/terminal-theme.ts` (the worker xterm's colours)
- `src/features/terminal/terminal-font.ts` (its font)
- `src/features/terminal/terminal-fit.ts` (its fit to the window)

## Invariants
- Keys leave this module only from `WorkerTerminal`, mounted by the member window of a dispatched worker while its call says `awaiting: 'owner'`, and go only to that worker's own terminal (`workerTerminalKeys` with its epoch), never to the planner's terminal; typing, selecting and copying there never expand a project. The clipboard is written only by `WorkerTerminal`, for an explicit copy of a selection (Ctrl+C with one, Ctrl+Shift+C, ⌘C); it is never read (paste is xterm's own paste event) — test: `tests/subagent-pane.test.cjs` › "the worker terminal reads the scrollback then the stream in order, sends keys and sizes only for its own live epoch, and cleans up"; test: `tests/subagent-pane.test.cjs` › "the worker terminal copies only a selection, never reads the clipboard, and says so when there is no terminal"
- Everything else here (SubagentChip, BackgroundBadge, BackgroundPane) writes no terminal input, no clipboard and no bridge call: a background view opens only on the owner's click on its row, and a called model's row only asks for its member's window, also on a click — test: `tests/boundary-activity-pane.test.cjs` › "a background view opens only on the owner’s click on its row, a called model’s row asks for its member’s window on a click, and neither writes anything"
- Every called model's row in the Agent tab's model list and the chip is one button that asks for its member's window (`openCall`, with the team the row was drawn with and the opener for focus to return to); the Agent sidebar answers only for its own project's terminals and names the member and run as the directory does; no split opens — test: `tests/subagent-pane.test.cjs` › "every called model’s row is one button that opens its member’s window; the icons and states are unchanged"; test: `tests/subagent-pane.test.cjs` › "the Agent sidebar answers a row’s request for its own project’s terminals only, with the member and the run"
- A background task view takes a cell of the expanded grid after the terminals (one per terminal: another replaces it, the same row closes it), never a small card's; it shows the command, its time and the end of its output, read-only, and a task gone from the record says so — test: `tests/subagent-pane.test.cjs` › "a background task view takes a cell of the expanded grid after the terminals, is no terminal split, and never appears on a small card"; test: `tests/agent-tab-rows.test.cjs` › "background tasks are listed with their terminal and age, and 后台 N 个运行中 shows outside the reading view"
- The Agent tab lists every terminal of the project, not the terminal in use: calls grouped by team role when routing is available, each row marked 终端 N when the project has several; a `starting` call reads 启动中 · 未确认 and, once main says `notice: 'unconfirmed'`, offers 停止 (`stopAgent`, disabled while sent, a refusal said in words) and 再等等, only for a call still `starting`; finished calls and commands fold into 「最近完成 N 个」 (the last 10, none older than 30 minutes), and the quiet empty sentence shows only when nothing at all is listed — test: `tests/agent-tab-rows.test.cjs` › "Claude workers from every project terminal remain visible across terminal selection"; test: `tests/agent-calls-hidden.test.cjs` › "a hidden call is listed only while its view is open; a model with no call left has no head; the +N counts what is listed; no call at all shows the empty line"
- The chip keeps the model-grouped list (`CallsCard`), exists only for a project with a called model or a background task, opens or closes only on the owner's click and never expands a project; choosing a row closes it and gives focus back to the chip — test: `tests/subagent-pane.test.cjs` › "the narrow window's header chip: counts the called models, shows the running ones, lists the Agent tab's own rows, and exists for any called model or background task"; test: `tests/subagent-pane.test.cjs` › "the chip opens on a click and closes on Escape (focus back on it, the key goes no further), on a press outside, on Tab out of it and on choosing a row"
- There is no planner relay sender or mounted renderer listener; interventions use worker controls and return receipts — test: `tests/native-session-ui.test.cjs` › "interventions have no planner relay sender or mounted renderer listener"

## Not ours
- Composing the left sidebar's Agent tab and the member window — Agent sidebar.
- Which background views are open, the call rows and what a row asks for — Activity pane (`subagent-splits.ts`, `AgentCalls.tsx`)
- Where a view sits in the grid — Terminal view (`ProjectTerminals.tsx`)
- Interventions, direct worker controls and the worker terminal in the main process — Activity pane (`electron/features/agents`)
