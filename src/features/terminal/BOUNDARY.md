# Boundary: Terminal view

The renderer side of a project terminal: the xterm pane of the owner's own shell (keys, clipboard, links, fitting, renderer, theme), the
splits of a project card with the lead start (a split with no session is the conversation with its message box, and starts the orchestrator
seat's CLI natively; in an SSH project its own start asks main for the pane's terminal, where main opens the conversation), and which split is in use.

## Owns
- `src/features/terminal/**`

## Interface
- `ProjectTerminals` (`src/features/terminal/ProjectTerminals.tsx`) — the terminal splits of one project card, each with the owner's terminal, the native session view or the lead start (`LeadStart.tsx`: a split with no session is the room's earlier conversations and the message box; the owner's first message starts the orchestrator seat's CLI and waits in `src/shared/first-message.ts` for the conversation view that takes the split over)
- `useActiveTerminal` (`src/features/terminal/active-terminal.ts`) — the split a project's reader last picked, and `setActiveTerminal` to pick one
- `visibleTerminals` (`src/features/terminal/terminal-visibility.ts`) — the splits a small card or an expanded project shows, and `terminalInUse` (the picked split, else the first)
- `findPathCandidates` (`src/features/terminal/terminal-links.ts`) — the paths and links in a line of text, shared with the conversation view
- `terminalFontFamily` (`src/features/terminal/terminal-font.ts`) — the CSS font list for the chosen terminal fonts
- `setTerminalRenderer` (`src/features/terminal/terminal-renderer.ts`) — switches every terminal between the GPU and DOM renderers
- `terminalTheme` (`src/features/terminal/terminal-theme.ts`) — the xterm colours of the current theme
- `fitTerminal` (`src/features/terminal/terminal-fit.ts`) — sizes an xterm to its parent's room

## May import
- `src/shared/**`
- `electron/features/cli-adapters/*.mjs` (CLI labels and supported launch channels)
- `src/features/agents/AgentBrandIcon.ts`
- `src/features/reading/feed-parts.ts` (the parts the lead start draws the owner's words with)
- `src/features/room/RoomHistory.tsx` (the room's earlier conversations above the lead start)
- `src/features/native-session/*` (a terminal slot shows a native session)
- `src/features/workspace/useProjectReorder.ts`

## Invariants

- Typing, selecting and copying inside a small card's terminal only select its split and never expand the project — AGENTS.md: expansion belongs to the project header, the waiting-status action and explicit expand buttons — test: `tests/boundary-terminal.test.cjs` › "typing, selecting or copying in a small card's terminal never expands the project"; a split with no session is the conversation with its message box, never a start screen or a plain-terminal entry (a plain terminal is the menu's 新建终端并分屏), and starts the orchestrator seat's own CLI only as the split in use of a visible expanded project or with the owner's first message (a press, focus, Tab or typing do not count), so opening the app starts no CLI; in an SSH project the split's own start asks main for the pane's terminal, where main looks at the server's network and opens the conversation, and the first message starts the conversation at once — test: `tests/lead-start.test.cjs` › "a remote pane’s own start asks main for the pane’s terminal and starts no conversation itself; the first message starts one at once"; that message is sent by the conversation view that takes the split over, and a start that fails gives it back to the box with the reason in one sentence — test: `tests/terminal-visibility.test.cjs` › "a small card starts no CLI by itself; an expanded project starts only the split in use, the others at the owner’s touch"; test: `tests/lead-start.test.cjs` › "a pane not in use is the conversation: pressing, typing and Tab start nothing; the first message starts the orchestrator’s CLI and waits for the view that takes over"; test: `tests/lead-start.test.cjs` › "a start that fails gives the first message back to the box, with the reason in one sentence"
- The terminal pane is the owner's own shell: whatever runs in it (a `claude`, `codex` or `agy` typed there included) is the real program, untracked, and the window reads nothing off its screen and types nothing into it on the owner's behalf; the pane takes only copy (with a selection), paste and select-all; Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+C without a selection reach the program — a zoom change once swallowed the keys the terminal must receive — test: `tests/boundary-terminal.test.cjs` › "the terminal key handler passes zoom keys and Ctrl+C without a selection to the program"
- No window-level handler takes the zoom keys from the terminals — the same keys, guarded where the window handles zoom — test: `tests/window-zoom.test.cjs` › "wheel and pinch zoom are reset to the effective setting, and zoom keys still reach the terminals"
- Output is subscribed before the attach snapshot and applied in sequence order, for the pane's own session only — a remount during a stream must neither lose nor repeat output — test: `tests/boundary-terminal.test.cjs` › "terminal output applies in sequence order: the attach snapshot, then newer packets of the same session only". A program’s questions to the terminal (cursor position, device attributes, focus) are answered by one view only and never from history: main grants the snapshot’s answers once per session at the first attach, a later view answers only packets that come after it took over, and a key typed meanwhile waits only for the questions sent before it — a second answer lands on the command line as typed text — test: `tests/terminal-replay.test.cjs` › "only the view parsing the whole packet answers when a second view sees its clipped tail"; test: `tests/terminal-replay.test.cjs` › "a slow view taking over cannot answer live output already handled by its predecessor"; test: `tests/terminal-ipc.test.cjs` › "only the first attach can answer its snapshot and only until that view finishes parsing"
- Hidden and zero-sized terminals are never resized, and showing one again fits the same xterm instance — a resize to nothing reflows the program's screen and loses its prompt — test: `tests/terminal-visibility.test.cjs` › "hidden and zero-sized terminals never resize; showing them again fits the same instance"
- A small card shows only its agent splits while the hidden shell panes stay mounted — unmounting a pane drops its xterm — test: `tests/terminal-visibility.test.cjs` › "a single visible agent fills the card while hidden shell panes remain rendered, and expansion restores splits"
- A small card has one message box, whichever pane it starts in: the split its own start adds is handed to the same box, whose words wait under that split for the conversation, and in an SSH project a seat whose CLI does not run there is refused before anything is made (the box says so with the way to Team & models, keeps the words, adds no split, sends nothing) — the added split became the card's box, mounted anew, and dropped the words and the notice — test: `tests/terminal-visibility.test.cjs` › "a small card keeps one message box when its own start adds a split: the same box is handed the new split"; test: `tests/lead-start.test.cjs` › "a small card’s box stays one box when its own start adds a split: the words wait there for the conversation, and a start that fails brings them back with the reason"; test: `tests/lead-start.test.cjs` › "a seat whose CLI cannot run in an SSH project is refused before anything is made: the box says why, keeps the words, adds no split and sends nothing"
- Escape closes the terminal's context menu and does not reach the program: the page takes the key on its way down, before xterm, which holds the focus — the menu stayed open and the shell got the Escape — test: `tests/boundary-terminal.test.cjs` › "Escape closes the terminal’s context menu and does not reach the program"

## Not ours
- What a typed line means and the PTY itself — Terminal (electron/features/terminal)
- Presenting a conversation, its choices and approvals — Native session view (src/features/native-session) and the conversation feed (src/features/reading)
- Expanding a project, the card header and its menu — workspace (src/features/workspace)
- Window zoom — app window (electron/app/window-zoom.cjs)
- The terminal font and renderer settings themselves — Settings
