# Boundary: Conversation feed

The shared parts every conversation in the Agentrix 应用界面 is drawn with: the timeline of a conversation, the owner's messages and the
replies, the result row of the latest round, quotes and the message menu, file cards, the memory lines, and the message box's helpers
(history, the "/" list, "@" members and files, pictures). The native session view and the room assemble them; this module starts no
session, reads no terminal and types into none.

## Owns
- `src/features/reading/**`

## Interface
- `lastRound` (`src/features/reading/result-round.ts`) — the latest round of a conversation; the file also exports CHECKS, changeLabel and `unconfirmed` (a step its source could not confirm is drawn as a grey question and is no pass in the result's checks)
- `ConversationFeed` (`src/features/reading/ConversationFeed.tsx`) — grouped read-only messages, and tool steps only in a split (with the reader's decorations it is the main conversation: no step, but a "!" card the owner ran and the files steps wrote), independent of composer and terminal state; the native session view and the sub-agent split render with it; the file also exports `ConversationDecorations`, the slots the interactive reader fills, and `RoleStepLabel`, a role call in hand as the working line says it, and `useLeadSpeaker` with `latestModel`, the lead's role and model mark for a line a view draws after the feed; `inserts` (`FeedInsert`) are the room's items placed between the turns by time; user-side messages use main-owned sender metadata, with an unknown planner shown neutrally and system notices labeled Agentrix in a split; the main conversation draws neither Agentrix's notices nor a message main sent the agent on its own (`internal`: a wake-up or self-check); such a message begins a round of its own once the round before it has ended (`opensRound` in `result-round.ts`, the one rule the feed's turns, the result and its quote share), so its answer is a message of its own that quotes nobody, and one sent while the agent still worked joins that round; the latest round's quote (`asks`) heads its turn, and what the agent said before its last words in a turn is drawn as progress.
- `TimelineStep` (`src/features/reading/feed-parts.ts`) — the parts around a feed a conversation view draws: timeline steps, pending messages, the working line, the result row, picture chips (and `pastedPicture`, the picture a paste carries), the scroll that follows the newest step and the message box's helpers: `useComposerHistory` (↑↓ through what was sent), `useCommandPalette` with `commandList` and `composerAria` (the "/" list), `useMentions`, `MentionPalette` and `MentionTargets` ("@" team members and files) with `sendToRoom`, `roomSent` and `withRoomSent` (a message to members, its pictures included, and its bubble), `DeliveryNotes` (main's receipt per member, on a sent bubble and on a recorded message alike), `UserMessage` and `RoomTo` (the owner's words, and whom a message to members went to), and `ReplyQuote` (the quote a reply answers), and `InsertEnter` with `useInsertEnter` (the motion a feed insert arrives with, `live-arrival.ts`: a room item draws it on its own box and gives its steps none)
- `QuoteChip` (`src/features/reading/ReadingQuote.tsx`) — the one quote chip above the composer; a message's right-click menu 引用 / 复制 is `MessageCard` (`MessageMenu.tsx`, rules in `message-menu.ts`); `message-quote.ts` exports quoteExcerpt, withQuote and splitQuote (a quote's first line names whose words it carries, "**前端**："); ConversationFeed offers the menu only when its parent supplies quote decorations (the sub-agent split supplies none), and exports `Message`, the card that gives any speaker's words in the feed (the room's roles included) that one 引用 action
- `FileCards` (`src/features/reading/FileCards.tsx`) — the preview cards of the files a reply names (`compact`: a picture as a small thumbnail and any other file as one line of its short name, for a role's report in the room); image cards deduplicate the main-resolved path within this group only, including an optional already-shown generated image; the file also exports previewable
- `replyFiles` (`src/features/reading/reply-files.ts`) — the local pictures, pages and videos a reply names
- `MemoryLines` (`src/features/reading/MemoryLine.tsx`) — the memory a group of steps kept or took back, one tool pill each (已记住 / 已更新记忆 / 取回记忆, rules in `src/shared/memory-steps.ts`); a file in a CLI's own memory folder is told by its folder, gets this line and never a card (`previewable`); the file also exports `useMemoryFile`
- `wholePieces` (`src/features/reading/markdown-escape.ts`) — what of one line may not be cut (code, a link, a formula, a tag, an address, a colour-mark pair), by the rules a reply is laid out with; a report's opening is cut by it

## May import
- `src/shared/**`
- `electron/features/cli-adapters/registry.mjs` (CLI labels)
- `electron/picture-values.json` (the picture limits main enforces)
- `src/features/home/delivery.ts` (withoutDelivery: a reply without the 【交付】 block that closes it)
- `electron/conversation-blocks.mjs` (the conversation grouping rule the main process and the renderer share)
- `src/features/agents/action-text.ts` and `src/features/agents/AgentBrandIcon.ts` (a step's words and a speaker's mark)
- `src/features/files/*.ts` (file-popup, the popup over the view; tree-reveal, a reply's link shown in the open project's file tree)
- `src/features/native-session/NativeToast.tsx` (the light note after a reply link's path is copied)
- `src/features/terminal/terminal-links.ts` (the paths and links in a line of text)

## Invariants

- A quote is one bounded `> ` block (at most 6 lines and 400 characters, a quote inside the quoted message stripped first) that names whose words it carries; quotes never nest — test: `tests/reading-quote.test.cjs` › "one blank line stays between blocks and counts toward the 6 lines; its edges, repeats and trailing spaces go"; test: `tests/reading-quote.test.cjs` › "quoting a message that carries a quote takes its words only, so quotes never nest"
- The message menu has 引用 and 复制 only, acts on a selection inside the message or else the whole message, and a link, picture, code block or control keeps its own right click — test: `tests/reading-ui.test.cjs` › "the menu has 引用 and 复制 only; with words selected inside the message they act on those words, otherwise on the whole message"; test: `tests/reading-ui.test.cjs` › "right-clicking a message opens the menu at the pointer; a link, picture, code block or control keeps its own right click"
- The latest round is found from the entries alone: only the owner's last message starts it, and a message main sent the agent on its own starts none — test: `tests/reading-ui.test.cjs` › "only your last message starts the round: an answer to a question and a queued message do not"; test: `tests/reading-ui.test.cjs` › "a message main sent the agent on its own (internal) starts no round: the result still answers the owner’s"
- A reply's closing 【交付】 block is hidden only when `parseDelivery` reads it as complete and nothing follows its three parts; the stored text, the homework card and the queue still see the whole reply, and 复制 / 引用 take the shown text — a partial block or one mid-reply stays visible — test: `tests/reading-delivery.test.cjs` › "the reading view hides a complete trailing 交付 block, and the homework card still reads it"; "a partial or mid-reply 交付 block stays visible"
- The feed has no question, form or approval card of its own: a native session's requests are drawn by the native session view — test: `tests/native-question-ui.test.cjs` › "question and form cards and managed Claude UI are removed"
- A closed ```mermaid block is drawn as a diagram only from text `prepareDiagram` passed: an allowed kind, no config or directive, at most 65 edges of a flowchart and a bounded drawing; anything else, and a drawing that fails, stays readable as its source, one drawing at a time — a reply’s diagram must neither freeze the window nor restyle the app — test: `tests/reading-diagram.test.cjs` › "diagram text carries no config: %%{init}%% directives and front matter are taken out, and any left refuses it"; test: `tests/reading-diagram.test.cjs` › "a diagram too heavy for the window is refused before Mermaid reads it; everyday ones are not"; test: `tests/reading-diagram.test.cjs` › "a drawing larger than a reply shows is refused, and its own styles reach neither the app nor past its paint"
- A bubble’s receipts are merged member by member by the rule the send records follow (`mergeWords`, `src/shared/room-types.ts`): main’s last word on a member stays when an older one comes late, and a delivery main calls unknown reads 送达状态未知 with no 重新发送 — a resend of what may have arrived repeats the owner’s words — test: `tests/native-session-ui.test.cjs` › "a bubble and its send record keep main’s last word on each member when an older one comes late, a push leaves a member out or the room is cleared"

## Not ours
- Starting, resuming and sending to a session, its requests and switches — Native session view (src/features/native-session)
- The room's history and live items — Room (src/features/room)
- The owner's own terminal and the grid — Terminal view (src/features/terminal)
- Reading transcripts into conversation records — Activity pane (electron/features/agents)
- Round completion and its notification — Completion
- File previews — files (src/features/files)
