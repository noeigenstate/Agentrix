# Boundary: SSH runtime

The SSH terminal's runtime helpers. Claude does not run over SSH: an SSH project offers Codex and agy. Remote credentials stay on their own
host; only validated usage windows reach the activity pane.
An SSH pane opens as a terminal (Bash on the server, reading the login files a plain `ssh host` login reads). It goes on to the Agentrix
view, a native session in the same pane, once the server is seen to reach the outside network (`curl -I www.google.com`, the worker's
`network-probe`), or when the owner types `agentrix` there. A CLI typed in the terminal runs raw and untracked.

## Owns
- `electron/features/ssh/**`

## Interface
- `createRemoteCodexProcess` (`electron/features/ssh/codex-process.cjs`) — a process-shaped byte stream over the project's SSH channel; `opened` settles after remote startup
- `createRemoteAgyProcess` (`electron/features/ssh/codex-process.cjs`) — the same byte stream with the Antigravity startup and stop requests; close never kills a local PID
- `createSshRuntime` (`electron/features/ssh/runtime.cjs`) — prepares and removes the private Windows askpass helper
- `registerSshIpc` (`electron/features/ssh/ipc.cjs`) — registers SSH connection and authentication IPC with injected dependencies
- `refreshRemoteRouting` (`electron/features/ssh/routing.cjs`) — queues the latest save while connecting, sets a three-second request deadline once ready and publishes the acknowledged routing for the current binding
- `createSshView` (`electron/features/ssh/view.cjs`) — `enterSshView(id, session)` for a pane's new terminal (the look at the network, then the native start), `openSshView(session)` for the typed `agentrix`, and `sshViewOpening(id)` while a view opens; the view runs the CLI of the pane's saved conversation and resumes exactly that one, else the orchestrator seat's in a new conversation

## May import
- `electron/features/agents/claude-account-usage.cjs`

## Invariants
- A connecting channel never holds a routing save. Its newest queued settings apply when ready, and a ready channel has a three-second request deadline — test: `tests/remote-worker.test.cjs` › "routing saves queue only the latest connecting-host update and bound ready-host requests"
- Guide cleanup expires unused copies after 30 days and protects guides leased by active channels — test: `tests/remote_skill_leases_test.py` › "test_another_channels_live_lease_keeps_an_old_guide_during_pruning"
- Native SSH sessions start and resume using the project's remote byte channel. The owner uses remote account readings, and Antigravity also reads its approvals and model choices there — test: `tests/ssh-codex.test.cjs` › "SSH Codex starts, sends, resumes and reads accounts solely through its remote byte channel"; test: `tests/ssh-agy.test.cjs` › "SSH agy uses remote ACP for owner turns, approval, interruption, history and models"
- SSH Codex starts on the host's login-shell PATH, as found by that shell, and a failed start names its exit and the host's last stderr lines — an npm Codex finds node on that PATH only, and the general failure sentence alone cannot be fixed — test: `tests/ssh-connection.test.cjs` › "Linux SSH Codex app-server initializes, starts a thread and answers a turn through the real worker on the login PATH; a failed start states its cause"
- An SSH pane that is not the owner's own split opens as a terminal and becomes the Agentrix view only after the server answered the look at the outside network, asked anew for each terminal, with nothing typed by the owner meanwhile; the login stays up across the change, so the server asks for no second password — test: `tests/ssh-view.test.cjs` › "an SSH pane opens as a terminal and goes on to the Agentrix view once the server reaches the outside network: the same pane, one login"; test: `tests/ssh-view.test.cjs` › "what the owner typed before the answer came keeps the pane a terminal, and the line waits for an idle prompt"
- A pane that stays a terminal says why in one line of Agentrix's own (the command and its reason, or the seat's CLI and the CLIs that run over SSH), shown in the terminal view and never sent to the server — test: `tests/ssh-view.test.cjs` › "a server that does not reach the outside network, has no curl or cannot be asked leaves the pane a terminal with one line saying why"; test: `tests/ssh-view.test.cjs` › "an orchestrator seat on a CLI that cannot run over SSH leaves the terminal, names the CLIs that can and asks nothing of the network"; the line is written at an idle prompt, after the shell's banner and first prompt and never into a line being typed — a line decided as the worker came up stood above the banner, and one written at a prompt that held type-ahead landed in it — test: `tests/ssh-view.test.cjs` › "a line decided before the shell is up waits for the banner and the first prompt: banner, prompt, then Agentrix’s line"; test: `tests/ssh-view.test.cjs` › "what the owner typed ahead of the first prompt is a line still open at that prompt: the pane is not ready and Agentrix’s line waits for its end"
- `agentrix` typed in the pane's terminal opens the view without a look at the network, and the owner's own split answers with a line and stays a terminal — the split was opened as a terminal by the owner — test: `tests/ssh-view.test.cjs` › "agentrix typed in an SSH terminal opens the Agentrix view in the same pane without asking the network again"; test: `tests/ssh-view.test.cjs` › "agentrix typed in the owner’s own split is refused with a line: the split stays a terminal and nothing is asked of the network"
- A saved conversation waits in the pane's restore record, with its folder, while the pane is a terminal, and a view that fails to start leaves a terminal that says why — nothing of a conversation is lost to a failed look or start — test: `tests/ssh-view.test.cjs` › "a pane restored with a saved conversation asks the network first: a failed look leaves a terminal, and agentrix resumes the conversation in its folder"; test: `tests/ssh-view.test.cjs` › "a view that fails to start comes back to a terminal that says why, with nothing asked again and no reason left on the pane"; the view resumes only the conversation its pane saved and a pane without one starts a new one, never the one the CLI last had in that folder, and a restarted pane takes the same way — a new project opened onto a conversation the owner held elsewhere — test: `tests/ssh-view.test.cjs` › "a pane without a saved conversation opens a new one, never the one the CLI last had in that folder"; test: `tests/ssh-view.test.cjs` › "restarting a pane that shows the view opens its terminal and asks the network again, then resumes the pane’s own conversation; a failed look keeps it saved"

## Not ours
- Multiplexing, framing, request cancellation and holding the login across a pane's change of channel — electron/remote-connection.cjs
- The look at the outside network itself, the terminal's rc file and its `agentrix` word — integration/remote-worker.py
- Starting and resuming the native session — Native session router
- Reading remote credentials and querying Anthropic — integration/remote-worker.py
- Installing and leasing the routing guide, expanding its path in launch notes and forwarding SessionStart activity — integration/remote-worker.py
- Parsing a screen and presenting its choice or waiting card — Activity pane parsers and Reading view
- Session lifecycle, completion and dashboard quota recording — electron/main.cjs
