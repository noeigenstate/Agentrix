# Boundary: Application host

Assembles terminal sessions, IPC, window state and presentation from application shell dependencies.
Room history keeps the prior conversation segments of a pane and joins bounded saved snapshots with project memory.
Sender-checked room IPC also exposes pane members, addressed messages and authenticated role replies.

## Owns
- `electron/app/terminal-lifecycle.cjs`
- `electron/app/carry-on.cjs`
- `electron/app/close-roles.cjs`
- `electron/app/process-lifecycle.cjs`
- `electron/app/process-job.cjs`
- `electron/app/application-ipc.cjs`
- `electron/app/public-state.cjs`
- `electron/app/session-presentation.cjs`
- `electron/app/project-handoff.cjs`
- `electron/app/lead-switch-handoff.cjs`
- `electron/app/run-facts.cjs`
- `electron/app/memory-input-recovery.cjs`
- `electron/app/project-previews.cjs`
- `electron/app/window-host.cjs`
- `electron/app/window-startup.cjs`
- `electron/app/owner-decisions.cjs`
- `electron/app/typed-drafts.cjs`
- `electron/features/agents/usage-host.cjs`

## Interface
- `createTerminalLifecycle` (`electron/app/terminal-lifecycle.cjs`) — shell selection, PTY startup, session input and output, disposal, `restartPane` by pane type and CLI adapter capability, `restoreTerminals` after CLI discovery, and then `createCarryOn` (`electron/app/carry-on.cjs`): after an update with automatic updates on, the conversation that worked last goes on, told once. An SSH pane always starts, restores and restarts as its terminal, a restart keeping its conversation in the restore record; one that is not the owner's own split is then handed to the host's `enterSshView` (SSH runtime). Also exports `createCloseGuards` for terminal close and application quit confirmation; its `endingNotes` name what else ends with the app (windowed programs, a CLI install) for the quit and the update restart questions. Its `closeRoles` (`createCloseRoles` in `electron/app/close-roles.cjs`, with the host's `loadDispatch`) is for the roles a closed pane's conversation dispatched: `running(ids)` counts them for the question within a second, one it could not look up in time included, `take(id)` stops them as `disposeTerminal` closes the pane (`stays` for a new conversation in a pane that goes on: those of earlier sessions stay counted), `keep(id)` remembers the runs of a session that goes without a close, for a pane whose lead then fails to start, `release(id)` closes a server connection still carrying their stops when the pane is opened again. The pane never waits for them. A role that has not stopped after 20 s, its stop sent or not, has its helper ended once that is proved to be its own; one that does not stop is logged as `role_stop_failed`.

- `registerQuit` (`electron/app/process-lifecycle.cjs`) — drain workers and release application resources before quit. `startEventServer` and `startHookServer` route worker ingress first. `workerParent` resolves the current lead. It also exports `createProcessJob` (`electron/app/process-job.cjs`): on Windows, `attach` puts main in a job that ends every process it started once main is gone; `openOutside` (web address or full path) and `startOutside` (the update installer) start what must outlive the app; `list` gives the processes that would end. On macOS and Linux, or after a failed attach, everything opens and quits as before.

- `registerApplicationIpc` (`electron/app/application-ipc.cjs`) — application IPC registration and renderer sender checks; with `createTypedDrafts` (`electron/app/typed-drafts.cjs`) it keeps the words typed in each terminal's message box and not sent for the next start of the app (`drafts:keep`, `drafts:typed`), and tells the page of a terminal the owner closed (`drafts:closed`). Words sent, emptied or closed are off the disk before main hears anything else of the page, so before the message goes out — test: `tests/native-drafts-restart.test.cjs` › "an app killed at any moment has no sent words back, and loses only what it was writing then". It returns `blocker` and `laterBlocker`: what a restart nobody was asked about would cut off or lose, unsent words not on the disk included — test: `tests/auto-install.test.cjs` › "each thing at work, open or unsaved holds a restart alone"
- `createPublicState` (`electron/app/public-state.cjs`) — project and terminal lookups, ordering and the public workspace snapshot
- `createSessionPresentation` (`electron/app/session-presentation.cjs`) — reading history, conversation batches and routing launch notes; a running conductor whose roles change (its mode unchanged) hears its new team with the owner's next message, once, local and SSH (test: `tests/mode-switch.test.cjs` › "local agy conductor hears roles enabled after its mode with the next owner message, once, without a turn of its own")
- `createProjectPreviews` (`electron/app/project-previews.cjs`) — generated image and project previews
- `createWindowHost` (`electron/app/window-host.cjs`) — dark native theme, menus, indicators and completion notifications
- `openMainWindow` (`electron/app/window-startup.cjs`) — main and dashboard window setup; `openAs` (the `windowPlace` of `window-events.cjs`) brings the window back hidden, minimized or behind the others without the focus — test: `tests/auto-install.test.cjs` › "after an automatic install the window comes back as it stood and never takes the focus"; `launchFolder` gives the folder an `agentrix [folder]` launch opens; `registerLaunchRequests` keeps second launches until the window requests its startup project, then opens later folders immediately

- `createProjectHandoff` (`electron/app/project-handoff.cjs`) — project memory scope, launch-note files and the legacy round archive, with an injected database writer and reader
- `createRunFacts` (`electron/app/run-facts.cjs`) — combine recent authenticated facts with the bounded project record lookup and read known role sessions.

- `createCodexServices` (`electron/features/agents/usage-host.cjs`) — Codex usage meters and account watchers; `createClaudeAccountService`, `createCliChecks` and `createModelProbes` from the same file give the Claude account, CLI checks and model probes
- `ownerDecisionsOf` (`electron/app/owner-decisions.cjs`) — per-pane awaiting-decision state and waiting-owner notification helper

## May import
- `electron/features/routing/store.cjs` (remote guide payload)
- `electron/features/cli-adapters/capabilities.mjs` (owner session eligibility)
- `electron/features/cli-adapters/registry.mjs` and `electron/features/cli-adapters/registry.cjs` (the quota model's provider and the terminal's hook capability, and the CLIs' install commands for the process job)
- `electron/project-svg.cjs` (project image ink normalization)
- `electron/app/mac-menu.cjs` (native menu template)
- `electron/i18n.cjs` and `electron/shared/app-name.cjs` (main-process translation and the app's shown name)
- `electron/features/agents/handoff.cjs` and `electron/atomic-write.cjs` (startup notes and bounded, atomically published handoff files)
- `electron/features/agents/project-memory.cjs` (legacy round archive)
- `electron/features/agents/skill-privacy.cjs`, `electron/features/agents/lead-runs.cjs`, `electron/features/agents/interventions.cjs` and `electron/features/agents/owner-mention.mjs` (project skill scrubbing, pane role list, the stop of a closed pane's roles and owner-decision mention detection)
- `electron/features/memory/db.cjs` and `electron/features/terminal-events/memory-input.cjs` (read and reconcile input receipts after restart)
- `electron/features/terminal-events/turn-activity.cjs` (`paneWorking`, `paneWaiting`: the project tag and the completion alert ask the same of a pane)
- `electron/conversation.cjs` (remote transcript records for the legacy archive)

## Invariants
- Closing a pane or removing its project ends the roles its conversations dispatched, with all they started, and no other conversation's — test: `tests/close-roles.test.cjs` › "closing a conversation ends its role and the program it started, another conversation’s role lives on, and removing the project ends that one". A role ended this way always gets its receipt, and an end it wrote itself stays — test: `tests/close-roles.test.cjs` › "outside Git, a role closed as it hands back always ends with a receipt, and what it finished stays finished". A process that is not proved to be the role's helper is never ended — test: `tests/close-roles.test.cjs` › "a hung helper is ended once its number, start time and run id prove it; without that proof it is left and logged". A restart, a switch, a crashed lead and quitting do not stop them here — test: `tests/close-roles.test.cjs` › "only an explicit close stops roles: a restart, a switch of model or CLI, a crashed lead and quitting stop none". Terminal cleanup does not throw when its runtime folder was removed from outside — test: `tests/main-terminal-cleanup.test.cjs` › "a runtime folder removed from outside does not make terminal cleanup throw in main". On Windows no process started by the app, Codex roles included, outlives its main process, however it ends; only what was opened or started outside does — test: `tests/process-job-windows.test.cjs` › "the job alone ends a program whose main process is not Node". Main joins the job right after the instance lock, before anything starts a process; a failed attach is logged and the app starts and quits as before — test: `tests/process-job.test.cjs` › "a failed attach is logged, never thrown, and everything opens as before". Quitting asks when a terminal, a role, a windowed program or a CLI install would end, and names it; with none it quits at once, and a process list that fails or takes over 3 s never holds the quit — test: `tests/quit-prevent-unload.test.cjs` › "quitting names the windowed programs, roles and CLI install it ends, and asks nothing when there are none"
- Startup restore waits for both CLI discovery attempts within its existing bound — test: `tests/main-startup-first-looks.test.cjs` › "a restored terminal waits for the Codex first look as well as the Claude Code one". Only the lock holder seeds the development profile and starts room recovery — test: `tests/main-startup-first-looks.test.cjs` › "only the instance holding the profile lock seeds development settings and starts room recovery". The page loads before any project's Git branch is read: starting Git holds main, which serves the page. The branches follow half a second after the load, one project at a time — test: `tests/smooth-start.test.cjs` › "the page loads before any project’s Git branch is read, and the branches follow one at a time"
- A lead switch's handoff first takes the owner round finished in the old conversation, even during warmup. The file includes only proved owner messages of this pane and session and roles bound to this pane — test: `tests/cross-cli-main-wiring.test.cjs` › "the handoff pairs only this pane and session and includes the owner turn finished during warmup"; test: `tests/cross-cli-main-wiring.test.cjs` › "an owner quoting the handoff request keeps the owner identity in a native session"
- Recent run facts are scoped to the project and supplement durable facts for the matching run, session or message. Replayed provenance changes only the displayed sender — test: `tests/subagent-feed.test.cjs` › "resume replays identifier provenance from the project record and late input facts never change completion or review"
- Restarting a pane follows its pane type and CLI adapter capabilities: agent conversations wait for the old process or native runtime to close before reopening the same conversation (the one its restore record holds, as at a quit; one with no message yet reopens as a new conversation), plain terminals reopen as shells, and failed restarts leave no session behind while reporting a one-sentence startup error — test: `tests/pane-restart.test.cjs` › "restarting native Claude, Codex and Antigravity panes waits for old close to finish and reopens the exact same conversation"; test: `tests/pane-restart.test.cjs` › "failed native restart leaves no session in main or router and exposes a single-sentence error on the pane"
- `agentrix [folder]` opens the folder (the terminal's own by default) as a project, added if new: the first existing directory argument, never a flag, a file or the unpackaged app path — test: `tests/launch-folder.test.cjs` › "the folder a launch asks for is its first existing directory argument, resolved against the launch directory". Folders asked for before the window is ready are all added and the window shows the last one added; a failed save reports an error and brings the window forward — test: `tests/launch-folder.test.cjs` › "launches before workspace and window readiness add every folder and show the last one once"; test: `tests/launch-folder.test.cjs` › "a second launch that cannot save its folder reports the failure and shows the existing window"
- An SSH pane with a saved conversation restores and restarts as its terminal and never straight into a native session: the conversation reopens through the SSH runtime's look at the server's network or the typed `agentrix` — test: `tests/ssh-view.test.cjs` › "a pane restored with a saved conversation asks the network first: a failed look leaves a terminal, and agentrix resumes the conversation in its folder"; test: `tests/ssh-view.test.cjs` › "restarting a pane that shows the view opens its terminal and asks the network again, then resumes the pane’s own conversation; a failed look keeps it saved"
- 重新连接 SSH asks what one pane's restart asks while a conversation of the project is answering, and nothing of a quiet project — the reconnect ends the answer with the connection — test: `tests/project-restart.test.cjs` › "重新连接 SSH asks what one pane’s restart asks while a conversation is answering; cancelling reconnects nothing, and a quiet project is not asked"

## Not ours
- Shell event admission and CLI state updates — Terminal events
- An SSH pane's way from its terminal to the Agentrix view — SSH runtime (electron/features/ssh/view.cjs)
- Native provider composition and runtime routing — Native session router
