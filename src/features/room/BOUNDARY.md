# Boundary: Room history

The conversations a pane held before its current one, drawn above it in the same scroll: after the orchestrator moves to another CLI (or a new conversation begins), the earlier agents' words and pictures stay readable, with one quiet switch line between segments.
The data is main's `room.history` (`electron/app/room-history.cjs`, types in `src/shared/room-types.ts`); this module only asks for its pages and draws them read-only with the reading view's own feed.
It also draws what the room says now (main's `room:entries`): the lead's dispatch as one line, a role at work as one light line (its phase from main's `run-steps:changed` and its clock), its question, a run that ended as the role's own message with one quiet line of facts, its answer to the owner, and the roles' talk folded to one line, placed between the conversation's turns by time.
The role's name on its own message, its line at work and its 去确认 open the member window on that run by the window event `agentrix:member-window` (`{ projectId, seat, runId, trigger }`); this module never imports the window.
What the history draws, the live items leave to it (`room-shown.ts`), so one thing said is drawn once.

## Owns
- `src/features/room/**`

## Interface
- `RoomHistory` (`src/features/room/RoomHistory.tsx`) — the earlier segments of one pane above its current conversation, given the pane's project, terminal, session and scroll; the reading view and the native session view mount it at the top of their scroll; the file also exports `RoomGroups`, the drawing of given history groups
- `RoomLiveSource` (`src/features/room/RoomLive.tsx`) — draws nothing itself: hands a pane's live room items to its view as the feed's `inserts` (`onInserts`), with the owner's messages to members this window sent as its own bubbles (whom they went to, receipts, pictures) in place of the room's copy; both conversation views mount it once beside their feed

## May import
- `src/shared/**`
- `electron/features/cli-adapters/registry.mjs` (CLI labels for a switch line whose model main did not verify)
- `src/features/reading/ConversationFeed.tsx` (the feed and its decorations; `Message`, which makes a role's question, handback and talk quotable in its name)
- `src/features/reading/feed-parts.ts` (TimelineStep, AgentMark, UserImages, UserMessage, RoomTo and ReplyQuote: the parts a room item is drawn with; roomSent, watchRoomSent and withRoomSent: the owner's bubbles sent from this window)

## Invariants
- Only words and pictures are drawn: a record of tool steps alone is left out, and no tool step, result card or action appears — the owner wants a pure conversation — test: `tests/room-view.test.cjs` › "a record becomes a conversation entry with its words and pictures only; a record of tool steps alone is left out"; test: `tests/room-view.test.cjs` › "the history speaks as the live conversation does: the lead by role and model mark, a role by its name, the owner as 你 and an unproven input never as 你"
- Speakers read as in the live conversation, an input main did not prove was the owner's is never 你, and a model main did not verify is never named — a guessed speaker misleads — test: `tests/room-view.test.cjs` › "a segment reads as feeds by speaker: the owner joins the feed, an input of unknown origin stands alone, a role speaks in its own feed, and the switch line ends it"; test: `tests/room-view.test.cjs` › "the switch line names the lead, the models main verified or only the CLI, and the time"
- A page is asked only when the top of the conversation comes near, one at a time, never while the conversation below has earlier pages of its own; older pages go first and a segment cut between pages is one — the new session must take input at once — test: `tests/room-view.test.cjs` › "the room asks for a page only when the view lets it: not while the conversation below has earlier pages, nor while one is on its way"; test: `tests/room-view.test.cjs` › "pages load only when asked, older pages go first, and the last page ends the asking"; test: `tests/room-view.test.cjs` › "an older page goes before what is shown, and a segment cut between pages is one group with the newer page’s switch line"
- An unreadable record or a failed request is retried quietly a bounded number of times, a stale cursor starts again from the newest page, and nothing is shown as an error — the history is extra reading, never an alarm — test: `tests/room-view.test.cjs` › "an unreadable record and a failed request are retried quietly; a stale cursor starts again; nothing is an error"; test: `tests/room-view.test.cjs` › "a record that stays unreadable shows what came once the retries are spent, and stop cancels a pending retry"
- The room writes to no terminal, expands no project, raises no notice and keeps nothing in the browser; a small card shows only its newest live item in progress (AGENTS.md) — test: `tests/room-view.test.cjs` › "the room writes to no terminal, expands nothing, raises no notice and keeps nothing in the browser"; test: `tests/room-entries-view.test.cjs` › "a small card shows only the newest item in progress, and nothing of the room expands a project or raises a notice"
- Both views mount the history once, at the top of their scroll before their own conversation, and the live source once, its items as the feed's inserts — one room per pane — test: `tests/native-session-ui.test.cjs` › "the native view draws the room once at the top of its scroll, before its own conversation"; test: `tests/reading-ui.test.cjs` › "the reading view draws the room once at the top of its scroll, before its own conversation"
- One run is one live item (its dispatch, question and handback update it in place), each role holds at most one item in progress, no tool step enters, and an entry the history draws is not drawn again live — the owner reads each thing said once — test: `tests/room-entries-view.test.cjs` › "one run is one item: its dispatch, question and handback update it in place, at the time of its newest part"; test: `tests/room-entries-view.test.cjs` › "an entry the history above the switch line draws is left to it: the live items never draw it a second time"
- Only a role's line at work holds a clock (while running) and listens for its own run's steps, so a second's tick or a new step redraws that line and no other round of the conversation — the conversation stays smooth — test: `tests/room-entries-view.test.cjs` › "a role’s line at work alone redraws on its clock and on its own run’s steps: no other round of the conversation draws again"

## Not ours
- Recording segments, switches and the records of a room, and paging them, and the room's live entries — main (`electron/app/room-history.cjs`, `electron/app/room-segments.cjs`, `electron/app/room-entries.cjs`)
- The @ list and sending a message to members — Reading view (`src/features/reading/room-mentions.ts`)
- The feed, its message cards and Markdown — Reading view
- The switch itself and its note over the card — Native session view
- The member window that opens on a run, its steps and its answers to a waiting role — Agent tab (`src/features/agents/`)
