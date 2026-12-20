# Boundary: Terminal

The main-process side of a project terminal: its IPC (start, attach, write, paste, resize, close), the protocol replies
xterm sends through the input, the shell environment and start-up files, link resolution, and the native side of a lead's
new conversation. A terminal is the owner's own shell: Agentrix starts nothing in it and tracks no CLI typed there.
The one word Agentrix takes from a terminal is `agentrix` in an SSH terminal, which asks the desktop for the Agentrix view
(the shell's `open-view` report; `electron/features/ssh/view.cjs` answers it).

## Owns
- `electron/features/terminal/**`
- `electron/terminal-*.cjs`
- `electron/zsh-terminal.cjs`

## Interface
- `registerTerminalIpc` (`electron/features/terminal/ipc.cjs`) — terminal IPC
- `registerNativeIpc` (`electron/features/terminal/native-ipc.cjs`) — the native approval, question-answer and managed-prompt IPC handlers
- `createTerminalEnvironment` (`electron/terminal-env.cjs`) — the environment a PTY starts with
- `InputGate` (`electron/terminal-input.cjs`) — keys held while PowerShell asks for the cursor; the file also exports PromptMarkers (cmd's prompt markers), acceptShellEvent (the filter of the shell's reports: shell-ready, shell-prompt and the SSH terminal's open-view) and isTerminalResponse (xterm's protocol replies)
- `createSwitchHost` (`electron/features/terminal/switch-host.cjs`) — `retainAgentState` and `activateNative`: the state a native lead's new conversation keeps from the old one
- `resolveTerminalLink` (`electron/terminal-links.cjs`) — what a clicked terminal link opens; the file also exports resolveRevealPath
- `shellEnvironment` (`electron/zsh-terminal.cjs`) — the zsh and Bash environment, arguments, locale and shell choice of a local terminal
- `prepareZshStartup` (`electron/zsh-terminal.cjs`) — the ZDOTDIR stubs and login-shell PATH used at app start-up

## May import
- `electron/project-files.cjs`
- `electron/shared/agentrix-shims.cjs` (withoutShims: a terminal starts as the owner's)

## Invariants
- The shell integration puts no wrapper, shim or alias in front of claude, codex or agy, and no AGENTRIX_BOOTSTRAP reaches a program started in the shell — owner decision 2026-12-07: CLIs typed in a terminal run raw and untracked — test: `tests/owner-shell.test.cjs` › "the shell integrations put nothing in front of claude, codex or agy and clear the bootstrap before the prompt"
- Attaching a raw terminal view to a native host returns an empty PTY snapshot without invoking PTY methods — test: `tests/ipc-features.test.cjs` › "terminal attach returns an empty PTY snapshot for native hosts without invoking PTY methods"
- A PTY never inherits AGENTRIX_DATA_DIR, AGENTRIX_DEV_URL, ELECTRON_RUN_AS_NODE or a colour-disabling variable, in any letter case — test: `tests/terminal-env.test.cjs` › "Windows environment casing cannot leave duplicate color-disabling variables"
- A resize first sends the output printed at the old size, then tells every view the new size among the output, and a size the terminal already has is told again without touching the PTY; the views that stay when one leaves are told the size once more so that each asks for its own — a shell draws its prompt anew at every resize — test: `tests/terminal-history-sizes.test.cjs` › "a resize sends the output printed at the old size, resizes the terminal, tells every view and answers true"; test: `tests/terminal-history-sizes.test.cjs` › "the views that stay when one leaves are told the size once more, behind the output so far, to ask again; the PTY hears nothing"
- A text (paste or dictation) is announced with a number, written once by the clock of its own turn and over two seconds after it was announced; it succeeds only when the shell took it A paste that fails answers its caller with the reason, and a failure no view acknowledged is told to the next view attached to that terminal, until one acknowledges it or the terminal ends with no view: told twice is accepted, never untold. — test: `tests/terminal-ipc.test.cjs` › "each text is written by the clock of its own turn, and a number used again ends what is out of time"; test: `tests/terminal-ipc.test.cjs` › "main takes the first write of a paste and drops its repeats; a shell that ended first fails the request"
- A terminal link opens only HTTP(S) addresses and files inside the project; executable protocols and paths that escape the project are refused — test: `tests/terminal-links.test.cjs` › "link resolution opens HTTP URLs and project files while rejecting executable protocols and escapes"
- What the owner types reaches the shell as typed and marks the terminal as used (`ownerTyped`), which keeps an SSH pane from changing into the Agentrix view under the owner's hands; the typed `agentrix` is the request for that view — test: `tests/ssh-view.test.cjs` › "what the owner typed before the answer came keeps the pane a terminal, and the line waits for an idle prompt"; test: `tests/ssh-view.test.cjs` › "agentrix typed in an SSH terminal opens the Agentrix view in the same pane without asking the network again"; a line begun at a prompt or ahead of the shell's first one is open (`lineOpen`) until a line end, Ctrl+C or Ctrl+U, and keys typed while a command runs are the command's — test: `tests/terminal-ipc.test.cjs` › "a prompt report leaves a line the owner began at a prompt or ahead of the first one open; a key typed to a running command does not"

## Not ours
- Spawning the PTY, the session records and restore plans — electron/app/terminal-lifecycle.cjs
- An SSH pane's way from its terminal to the Agentrix view — SSH runtime (electron/features/ssh/view.cjs)
- Round completion, prompt queues and the completion notification — Completion
- Window zoom and its keyboard handling — app window (electron/app/window-zoom.cjs)
- The terminal's rendering, keys and clipboard in the window — Terminal view (src/features/terminal)
