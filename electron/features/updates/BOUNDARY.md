# Boundary: Updates

The owner's update controls in main: the IPC handlers of Agentrix's own update channel, download and install (over `electron/updates.cjs`), and the check and one-click update of each installed CLI (Claude Code, Codex, agy) against its published release.

## Owns
- `electron/features/updates/**`

## Interface
- `registerUpdatesIpc` (`electron/features/updates/ipc.cjs`) — the updates:* handlers: state, check, channel with the beta agreement, project pages and install after the editor confirmation and, when roles work or assistants answer in any project (`runningWork`, counted by the application host), the owner's 稍后/现在更新 choice, else the terminal confirmation
- `createCliUpdates` (`electron/features/updates/cli-updates.cjs`) — `({ agents, onChange, translate, env, busy, roles, programs, … }) → { state, check, start, update }`: each npm-published CLI's latest release, checked once per run after startup or on the owner's 检查更新, and the update a CLI's install allows
- `registerCliUpdatesIpc` (`electron/features/updates/cli-updates.cjs`) — the cli-updates:state, cli-updates:check and cli-updates:update handlers

## May import
- `electron/updates.cjs` (the app's update manager and channel rules)
- `electron/features/cli-adapters/registry.cjs` (the CLIs and their install facts)
- `electron/features/cli-adapters/capabilities.mjs` (release versions and the update plan)

## Invariants
- An isolated profile (AGENTRIX_DATA_DIR set) never reaches the network for a CLI check or runs a CLI update, whatever agent opt-in a smoke sets, as the app's own update check stays off there — a smoke or probe that outlives the startup delay must not ask npm — test: `tests/cli-update.test.cjs` › "isolated profiles never reach the network, even with the agent opt-in the smokes set"
- A CLI check sends only the package name (no cookies or credentials), is asked once per run and again only on the owner's 检查更新, and a failed or slow answer stays on its row and never raises — the owner's machine and accounts stay private and the window never waits on npm — test: `tests/cli-update.test.cjs` › "the background check waits after startup, asks npm only for the package name, and is not repeated in the same run"; test: `tests/cli-update.test.cjs` › "a failed or slow check is silent and the row keeps when it last failed"
- A CLI is updated only while no local session or start_role role runs it, one update at a time, and only by the fixed command its install allows: agy, an unknown install and an invalid name are never run, and nothing is elevated — Windows cannot replace a running program, and no window input reaches a shell — test: `tests/cli-update.test.cjs` › "a running role of that CLI blocks its update; a role of another CLI or one that ended does not"; test: `tests/cli-update.test.cjs` › "agy, an unknown install and an invalid name are never run"; test: `tests/cli-update.test.cjs` › "an npm update reports progress, refreshes the installed version, and a failure says why with the command to run"
- Installing an update while any project has a role at work or an assistant answering first tells the owner how many and in which projects, with 稍后 as the default; 稍后 installs nothing and keeps the update ready — a restart never ends work the owner was not told about — test: `tests/updates-ipc.test.cjs` › "with roles at work, install first asks; Later keeps the update installable, Update now installs"; test: `tests/updates-ipc.test.cjs` › "with native assistants answering, install asks and names their projects; a CLI typed in a shell is not counted"; test: `tests/updates-ipc.test.cjs` › "with nothing running and no open terminal, install asks nothing; idle terminals keep the terminal question"
- The beta channel is accepted only with the current agreement, before anything is saved or checked — the owner agrees to the beta terms they read — test: `tests/updates-ipc.test.cjs` › "IPC refuses beta without the current agreement before persistence, reconfiguration or checks"

## Not ours
- Downloading, verifying and installing Agentrix itself, and the channel rules — `electron/updates.cjs`
- Detecting installed CLIs, their versions and install methods — the agents manager (`electron/agents.cjs`) and the CLI locators
- Which sessions and roles run a CLI, and which roles work or assistants answer — main's terminals, the run board (`electron/features/agents/agent-calls.cjs`) and the application host (`electron/app/application-ipc.cjs`)
- The settings page and usage pane that show the rows — `src/features/agents`
