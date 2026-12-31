# Boundary: Terminal events

How a pane reports to main: the owner shell's prompt reports (shell-ready, shell-prompt), an SSH terminal's request for the
Agentrix view (open-view, the typed `agentrix`, handed to the host's `openSshView`) and a native session's
structured events, turned into the pane's lights, the round memory and the completion alert; the durable journal of role
and system notices a pane's lead was told; and the bootstrap file the dispatch helper reads to reach main. A terminal is
the owner's own shell: every CLI typed there (claude, codex, agy) runs as in any other terminal, untracked.

## Owns
- `electron/features/terminal-events/**`

## Interface
- `createShellEvents` (`electron/features/terminal-events/shell-events.cjs`) — authenticate and route shell and dispatch events (`onEvent`), apply a native session's structured events to its pane (`structuredEvent`), and remember native rounds and inputs
- `createTurnActivity` (`electron/features/terminal-events/turn-activity.cjs`) — `applyActivity` and `replayCompletion`: a native session's turn snapshot becomes its light and, once no other lead of the project works or waits for the owner, the completion alert; `paneWorking` and `paneWaiting` say which do (one never used, interrupted or failed does not); `ownerRound`, `settleRounds` and `paneClosed` keep a finished round for the end of that wait. With two positions the Researcher's answer is told at once and the manager's turns never — test: `tests/positions-state.test.cjs` › "notice: the Researcher’s answer is told at once, also while the manager works"; test: `tests/positions-state.test.cjs` › "notice: no turn of the manager gives one or takes the Researcher’s, however it began or ends"
- `createRoleNotices` (`electron/features/terminal-events/role-notices.cjs`) — `hasRoleNotice`, `markRoleNotice` and `roleNoticeSender`: which role ends and system notices a pane's lead was told, one journal per pane, so each is told once across restarts
- `writeBootstrap` (`electron/features/terminal-events/bootstrap-file.cjs`) — the private session bootstrap; the file also exports readBootstrap, removeBootstrap, updateBootstrapBackground, updateBootstrapLead, updateBootstrapMode, updateDispatchSeats and updateDispatchLaunchSeats for its seat, lead, mode and background sidecars
- `createTeamFolders` (`electron/features/terminal-events/bootstrap-file.cjs`) — the one private folder of a local project for its members' board, inboxes and receipts outside Git, `role-inbox/<name>` in the app's data folder: `open` makes it and answers the bootstrap's `teamFolder` and `teamRoot` (`teamFolder` null where the data folder lies in the temporary folder or in the project), `folderOf` finds it for main, `leave` and `remove` delete it with its project, `startSweep` finishes at a later start what was cut short. The private folder of a removed project goes, with the owner's words and pictures in it, once its members have ended, and nothing goes while the project is in the workspace or the workspace cannot be read — test: `tests/project-remove.test.cjs` › "the inboxes of a removed project go once its members have ended, and those of other projects stay"; test: `tests/project-remove.test.cjs` › "a removal cut short is finished at a later start, never for a project in the workspace or a member at work"
- `mergeInputReceipt` (`electron/features/terminal-events/memory-input.cjs`) — keep the confirmed speaker and link the matching input receipt to its record; the file also exports the other input helpers

## May import
- `electron/shared/positions.mjs` (which pane holds which position)
- `electron/features/cli-adapters/registry.cjs`
- `electron/features/routing/seat-rules.mjs` (validate the lead seat)
- `electron/atomic-write.cjs`
- `electron/session-files.cjs` (private directory ownership check and the folder's name)
- `electron/features/team/run-liveness.cjs` and `electron/features/team/team.cjs` (whether a member of an earlier run of the app still works in a folder to delete; `tellReceiptFolders`: which folder holds a run's receipt)
- `electron/features/agents/agent-calls.cjs` (AgentCalls.forTerminal without a factory observes an existing run board)
- `electron/features/agents/call-seat.cjs` (shared worker seat byte limit)
- `electron/features/agents/dispatch-events.cjs` (session bootstrap and shell event formats)
- `electron/features/agents/lead-runs.cjs` (shared end notice text)
- `electron/prompt-queue.cjs` (the mark a message of pictures alone waits in line under)
- `electron/delivery-summary.mjs` (what a reply's closing summary says the round was about)

## Invariants
- A message the owner sent waits in line from its sending, whether it holds words or pictures alone, so the receipt that it was taken up always finds it and a finished round leaves nothing waiting — test: `tests/native-router-main.test.cjs` › "a message of pictures alone leaves the line once it is taken up, whether the CLI echoes it before or after that"
- A shell event is taken only with the pane's session key and only if newer than the last one taken; a native session takes no shell report — test: `tests/terminal-input.test.cjs` › "a native host takes no shell report, whatever its sequence"
- A round completes only on a native turn's completion with nothing queued and no unexpired dispatch run, at most once per round; idle and background callbacks never arm or rearm the alert — AGENTS.md: completion notifications are never rearmed by idle or background callbacks — test: `tests/completion-dispatch-hold.test.cjs` › "without dispatch runs completion is unchanged, and acknowledged holds never rearm". A turn the owner starts acknowledges the unread completion in the same save that arms the next one; a restore's own continuation arms without acknowledging — test: `tests/state.test.cjs` › "an owner turn acknowledges even when already armed, without repeating the save". A round of the owner's that finished while another pane held the alert back is told once when that hold ends any way at all: the other pane completes, is stopped, fails or is closed. A stopped round and a background turn are never told — test: `tests/held-round.test.cjs` › "a round held back by another pane alerts once when that pane is stopped, fails, dies or is closed"
- A failed optional seat write keeps the bootstrap usable — test: `tests/seat-auto.test.cjs` › "a failed dispatch seat snapshot write leaves the required bootstrap usable"
- main.cjs defines none of this module's functions and writes no bootstrap file itself; it only wires the module — test: `tests/main-carve-out.test.cjs` › "main.cjs only wires the terminal activity, bootstrap, switch host, host inputs and dispatch intake modules"
- An SSH terminal's open-view is handed on as the request for the Agentrix view and changes no shell state, and a prompt of an SSH pane that holds a conversation leaves the conversation's folder in the restore record — the terminal moves about while the conversation waits — test: `tests/ssh-view.test.cjs` › "agentrix typed in an SSH terminal opens the Agentrix view in the same pane without asking the network again"; test: `tests/ssh-view.test.cjs` › "a pane restored with a saved conversation asks the network first: a failed look leaves a terminal, and agentrix resumes the conversation in its folder"
- A prompt report leaves the shell not idle while a line the owner began at a prompt or ahead of the first one is still open (`lineOpen`, set where input is written) — what is typed ahead waits in the shell's line when its prompt comes, and a notice written then landed in it — test: `tests/terminal-ipc.test.cjs` › "a prompt report leaves a line the owner began at a prompt or ahead of the first one open; a key typed to a running command does not"
- A prompt, so the end of a command, reads the project's branch again for its card: one reading at a time per project, one more for whatever ended meanwhile, none over SSH — test: `tests/card-branch.test.cjs` › "commands that end during a reading share one more after it, also when a status or a terminal start replaces that reading"

## Not ours
- Spawning the PTY, the session records and restore plans — electron/app/terminal-lifecycle.cjs
- Opening the Agentrix view an SSH terminal asks for — SSH runtime (electron/features/ssh/view.cjs)
- Round completion bookkeeping and the completion notification — Completion
- The event pipe server and the shell integration scripts — electron/events.cjs and integration/
