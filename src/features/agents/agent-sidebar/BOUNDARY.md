# Boundary: Agent sidebar

Composes the Agent tab. In conductor mode it is the team's member directory: the project group chat pinned at the top, the Orchestrator and every enabled member in the middle, and the folded background tasks, 最近完成 and 团队与模型 at the bottom.
A single model keeps the detailed Orchestrator block and its sub-agents by model. The composer's @ is asked for through the `agentrix:room-mention` window event `{ projectId, action: 'toggle' | 'add' | 'clear', seat? }`; the reading view listens.

## Owns
- `src/features/agents/AgentSidebar.tsx`
- `src/features/agents/TeamDirectory.tsx`
- `src/features/agents/team-directory.ts`
- `src/features/agents/team-mode.ts`

## Interface
- `AgentSidebar` (`src/features/agents/AgentSidebar.tsx`) — gives App the rendered Agent tab and its worker and background counts to pass to the files module; App gives it whether a file preview covers the room and the guarded way to close it.
- `TeamDirectory` (`src/features/agents/TeamDirectory.tsx`) — the conductor-mode directory, which AgentSidebar loads on first use.
- `directoryMembers` (`src/features/agents/team-directory.ts`) — the members, their state and their order; the file also exports `roomMention`, the @ event.

## May import
- `src/features/agents/AgentCalls.tsx`
- `src/features/agents/MainModel.tsx`
- `src/features/agents/subagent-splits.ts`
- `src/features/agents/routing-seats.ts` (a call's role and a seat's model family)
- `src/features/agents/AgentBrandIcon.ts`
- `src/features/agents/action-text.ts`
- `src/features/terminal/active-terminal.ts`
- `src/features/terminal/terminal-visibility.ts`
- `src/shared/**`

## Invariants
- The Orchestrator follows terminal selection and the called models span all project terminals — test: `tests/activity-route.test.cjs` › "the Agent tab leads with the selected terminal’s Orchestrator above calls from every terminal"
- App supplies the rendered node and counts to the files module. Switching to Agent clears file-tree focus and pauses hidden tree loads — test: `tests/boundary-activity-pane.test.cjs` › "the files module imports nothing from the agents module: the Agent tab gets its list as a node and a count from the app"
- The group chat is pinned first and the Orchestrator leads every enabled member, idle ones included; members sort waiting for the owner, then working or failed, then unread, then idle in routing order, with calls outside the team last as 临时 — test: `tests/agent-tab.test.cjs` › "the directory pins the group chat, leads with the Orchestrator and sorts every member by what needs the owner"
- A card shows four things and no token/s, effort or mode on its face; those are in its tooltip — test: `tests/agent-tab.test.cjs` › "a card shows avatar, name, one indicator and one line, with speed and settings only in its tooltip"
- A click on a working or waiting member opens its split, a click on an idle member asks the composer for an @ without sending, and the group chat closes the preview and splits and clears the @ — test: `tests/agent-tab.test.cjs` › "working members open their split, idle members ask for an @, and the group chat clears it"
- An unread mark is this window's own: it never writes project.unread or calls the main process — test: `tests/agent-tab.test.cjs` › "parallel work unfolds under its card, and unread marks stay in the window"
- A single model keeps the detailed Orchestrator and its calls by model, and 团队与模型 opens the routing dialog — test: `tests/agent-tab.test.cjs` › "a single model keeps the detailed view, and 团队与模型 opens the routing dialog"

## Not ours
- Rendering the lead model and prompts — Agent tab.
- Opening and rendering worker splits — Activity pane and Sub-agent view.
- The composer's @ list and sending to members — Reading view.
