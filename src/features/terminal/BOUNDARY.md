# Boundary: Terminal view

The renderer side of a project terminal: the xterm pane (keys, clipboard, links, fitting, renderer, theme), the splits
of a project card with the lead start (a split with no session is the conversation with its message box, and starts the orchestrator seat's CLI), the screen registry other views read the agent's screen from, and which
split is in use.

## Owns
- `src/features/terminal/**`

## Interface
- `ProjectTerminals` (`src/features/terminal/ProjectTerminals.tsx`) — the terminal splits of one project card, each with its pane, reading view or lead start (`LeadStart.tsx`: a split with no session is the room's earlier conversations and the message box; the owner's first message starts the orchestrator seat's CLI and waits in `src/shared/first-message.ts` for the conversation view that takes the split over)
- `useActiveTerminal` (`src/features/terminal/active-terminal.ts`) — the split a project's reader last picked, and `setActiveTerminal` to pick one
- `visibleTerminals` (`src/features/terminal/terminal-visibility.ts`) — the splits a small card or an expanded project shows, and `terminalInUse` (the picked split, else the first)
- `readScreen` (`src/features/terminal/terminal-screen.ts`) — live rows and approval stamp, with `subscribeScreen`, `useScreen`, `useScreenValue` (one value of the screen; the caller redraws only when it changes) and per-agent `Screen.inputFrames` retained across mounts; the file also exports `setQueueCount`, which tells a terminal's screen how many messages main holds queued; with `setScreenAgent`, Claude's screen facts go to main from there
- `canPasteScreen` (`src/features/terminal/terminal-screen.ts`) — guarded Claude pastes need drained, empty input. `beginScreenPaste`, `screenPaste` and `recordScreenPaste` track xterm receipts
- `findPathCandidates` (`src/features/terminal/terminal-links.ts`) — the paths and links in a line of text, shared with the reading view
- `terminalFontFamily` (`src/features/terminal/terminal-font.ts`) — the CSS font list for the chosen terminal fonts
- `setTerminalRenderer` (`src/features/terminal/terminal-renderer.ts`) — switches every terminal between the GPU and DOM renderers
- `terminalTheme` (`src/features/terminal/terminal-theme.ts`) — the xterm colours of the current theme
- `fitTerminal` (`src/features/terminal/terminal-fit.ts`) — sizes an xterm to its parent's room; the sub-agent view's worker terminal fits the same way
- `FolderTrust` (`src/features/terminal/folder-trust.ts`) — answers the CLI's question whether to trust the owner's project folder (or a folder inside it); the file also exports `folderTrustKey` and `autoTrusted`, which the reading view and the decision page use to show no card for it
- `mountReadingTerminal` (`src/features/terminal/terminal-popup.ts`) — shows a split's live xterm inside the reading view's terminal popup; `pruneReadingCli` drops closed ones

## May import
- `src/shared/**`
- `electron/features/cli-adapters/*.mjs` (CLI labels and supported launch channels)
- `src/features/agents/agent-screen*.ts`
- `src/features/cli-screens/index.ts`
- `src/features/agents/AgentBrandIcon.ts`
- `src/features/agents/BackgroundPane.tsx` (a background task's read-only view, in a cell of the grid)
- `src/features/agents/subagent-splits.ts`
- `src/features/reading/*` (through its Interface: the reading view, whether a split shows it, and the parts the lead start draws the owner's words with)
- `src/features/room/RoomHistory.tsx` (the room's earlier conversations above the lead start)
- `src/features/native-session/*` (a terminal slot shows a native session or its terminal fallback)
- `src/features/workspace/useProjectReorder.ts`

## Invariants

- Typing, selecting and copying inside a small card's terminal only select its split and never expand the project — AGENTS.md: expansion belongs to the project header, the waiting-status action and explicit expand buttons — test: `tests/boundary-terminal.test.cjs` › "typing, selecting or copying in a small card's terminal never expands the project"; a split with no session is the conversation with its message box, never a start screen or a plain-terminal entry (a plain terminal is the menu's 新建终端并分屏), and starts the orchestrator seat's own CLI only as the split in use of a visible expanded project or with the owner's first message (a press, focus, Tab or typing do not count), so opening the app starts no CLI; that message is sent by the conversation view that takes the split over, and a start that fails gives it back to the box with the reason in one sentence — test: `tests/terminal-visibility.test.cjs` › "a small card starts no CLI by itself; an expanded project starts only the split in use, the others at the owner’s touch"; test: `tests/lead-start.test.cjs` › "a pane not in use is the conversation: pressing, typing and Tab start nothing; the first message starts the orchestrator’s CLI and waits for the view that takes over"; test: `tests/lead-start.test.cjs` › "a start that fails gives the first message back to the box, with the reason in one sentence"; the screen facts a Claude terminal sends main are booleans, on change only, read from the screen alone — test: `tests/screen-facts.test.cjs` › "facts are sent on change only, for the current session". The only key the terminal sends for the owner is the answer to the CLI's folder question (Claude Code 2.1.296's "Accessing workspace:" with exactly "No, exit" and "Yes, I trust this folder"), and only for the owner's project folder or a folder inside it: on a parsed, settled frame of the same PTY session, at most one Down and one Enter per CLI run, through the answer channel (never a prompt or a round). Permissions, plans, questions, other menus, other folders and a changed prompt get no key; Codex and Antigravity run without a terminal and have no such screen — test: `tests/folder-trust.test.cjs` › "only the recorded folder question for the owner’s project folder gets a key: Down from No, exit, then Enter on the trusting option"; "every other choice stays the owner’s: permissions, plans, questions, menus and a changed prompt get no key"; "the terminal answers the folder question once per CLI run: one Down, then one Enter, only on settled frames of its own session"; "the terminal sends nothing for another folder, another choice, a CLI without the question or no running CLI"
- The pane takes only copy (with a selection), paste and select-all; Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+C without a selection reach the program — a zoom change once swallowed the keys the terminal must receive — test: `tests/boundary-terminal.test.cjs` › "the terminal key handler passes zoom keys and Ctrl+C without a selection to the program"
- No window-level handler takes the zoom keys from the terminals — the same keys, guarded where the window handles zoom — test: `tests/window-zoom.test.cjs` › "wheel and pinch zoom are reset to the effective setting, and zoom keys still reach the terminals"
- Output is subscribed before the attach snapshot and applied in sequence order, for the pane's own session only — a remount during a stream must neither lose nor repeat output — test: `tests/boundary-terminal.test.cjs` › "terminal output applies in sequence order: the attach snapshot, then newer packets of the same session only"
- OSC 52 admits one bounded write per recent local CLI gesture and shows a receipt. Reads are ignored — test: `tests/boundary-terminal.test.cjs` › "OSC 52 requires a recent gesture and shows a receipt"
- A screen's approval stamp binds only to the rows of the last write that carried it, on the same mounted terminal — a late parse callback must not authorise stale rows. Per-agent input-frame counts track parsed input with no dialog, even with pending output or no reading view, separately from approval instances. Claude's styled prompt hints leave an editable empty input in the parsed screen. Only receipt-tracked paste packets are refused when the parsed agent screen shows a dialog, including packets that type line breaks. Pending output does not discard a paste; untracked direct, home/review and raw dictation callers keep their existing delivery behavior — test: `tests/reading-popup-episodes.test.cjs` › "a tracked paste refuses a parsed prompt; pending output and untracked callers still paste"; "send-to-agent reaches an untracked receiver during pending output and reports actual success"; test: `tests/reading-ui.test.cjs` › "registry input ends a dismissed episode before an identical prompt"; test: `tests/approval-aba.test.cjs` › "xterm pending writes and late callbacks cannot bind a new epoch to stale rows or a remounted terminal" — test: `tests/cli-panel.test.cjs` › "Claude prompt hints leave a usable empty input"
- Hidden and zero-sized terminals are never resized, and showing one again fits the same xterm instance — a resize to nothing reflows the CLI's screen and loses its prompt — test: `tests/terminal-visibility.test.cjs` › "hidden and zero-sized terminals never resize; showing them again fits the same instance"
- A small card shows only its agent splits while the hidden shell panes stay mounted — unmounting a pane drops its xterm and screen — test: `tests/terminal-visibility.test.cjs` › "a single visible agent fills the card while hidden shell panes remain rendered, and expansion restores splits". A terminal the owner opened (`ownerShell`) shows its terminal even with a CLI running in it, and a conversation pane its reading view; there is no switch between them — test: `tests/terminal-visibility.test.cjs` › "a conversation pane always reads, the owner’s own terminal always shows its terminal, and there is no switch between them"

## Not ours
- What a typed line means (prompt, command, protocol reply) and the PTY itself — Terminal (electron/features/terminal)
- Presenting the conversation, choices and approvals over a terminal — Reading view
- Parsing an agent's screen into choices, footers and sign-in steps — Activity pane (src/features/agents)
- Expanding a project, the card header and its menu — workspace (src/features/workspace)
- Window zoom — app window (electron/app/window-zoom.cjs)
- The terminal font and renderer settings themselves — Settings
