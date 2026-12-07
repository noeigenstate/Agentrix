# Boundary: Sub-agent view

What the owner sees of the called models outside the Agent tab's own list: the narrow window's header chip with the called models' list.
A called model's row opens its member's window (Agent sidebar); there is no split of a sub-agent's conversation and no message box for it here.
The Agent tab uses the selected terminal’s frozen role order and each call’s own recorded role name and membership.

## Owns
- `src/features/agents/SubagentChip.tsx` and `subagent-chip.css`

## Interface
- `SubagentChip` (`src/features/agents/SubagentChip.tsx`) — the header chip and popover that list the called models where a narrow window hides the activity pane (and the left bar is collapsed); the project header renders it

## May import
- `src/shared/**`
- `src/features/agents/AgentCalls.tsx`
- `src/features/agents/subagent-splits.ts`

## Invariants
- Nothing here (SubagentChip) writes terminal input, no clipboard and no bridge call: a called model's row only asks for its member's window, on a click, and nothing in the window opens a view beside a terminal — test: `tests/boundary-activity-pane.test.cjs` › "a called model’s row asks for its member’s window only on a click, nothing opens a view beside a terminal, and nothing here writes anything"
- Every called model's row in the Agent tab's model list and the chip is one button that asks for its member's window (`openCall`, with the team the row was drawn with and the opener for focus to return to); the Agent sidebar answers only for its own project's terminals and names the member and run as the directory does; no split opens — test: `tests/subagent-pane.test.cjs` › "every called model’s row is one button that opens its member’s window; the icons and states are unchanged"; test: `tests/subagent-pane.test.cjs` › "the Agent sidebar answers a row’s request for its own project’s terminals only, with the member and the run"
- The Agent tab lists every terminal of the project, not the terminal in use: calls grouped by team role when routing is available, each row marked 终端 N when the project has several; a `starting` call reads 启动中 · 未确认 and, once main says `notice: 'unconfirmed'`, offers 停止 (`stopAgent`, disabled while sent, a refusal said in words) and 再等等, only for a call still `starting`; finished calls fold into 「最近完成 N 个」 (the last 10, none older than 30 minutes), and the quiet empty sentence shows only when nothing at all is listed — test: `tests/agent-tab-rows.test.cjs` › "Claude workers from every project terminal remain visible across terminal selection"; test: `tests/agent-calls-hidden.test.cjs` › "a hidden call is listed only while its view is open; a model with no call left has no head; the +N counts what is listed; no call at all shows the empty line"
- The chip keeps the model-grouped list (`CallsCard`), exists only for a project with a called model, opens or closes only on the owner's click and never expands a project; choosing a row closes it and gives focus back to the chip — test: `tests/subagent-pane.test.cjs` › "the narrow window's header chip: counts the called models, shows the running ones, lists the Agent tab's own rows, and exists for any called model"; test: `tests/subagent-pane.test.cjs` › "the chip opens on a click and closes on Escape (focus back on it, the key goes no further), on a press outside, on Tab out of it and on choosing a row"
- There is no planner relay sender or mounted renderer listener; interventions use worker controls and return receipts — test: `tests/native-session-ui.test.cjs` › "interventions have no planner relay sender or mounted renderer listener"

## Not ours
- Composing the left sidebar's Agent tab and the member window — Agent sidebar.
- Which views are open beside a terminal, the call rows and what a row asks for — Activity pane (`subagent-splits.ts`, `AgentCalls.tsx`)
- Interventions and direct worker controls in the main process — Activity pane (`electron/features/agents`)
