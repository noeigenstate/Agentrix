# Boundary: Antigravity ACP runtime

Runs local Antigravity owner and role sessions through ACP, the Agent Client Protocol, and publishes Agentrix session events.

## Owns
- `electron/features/agy-acp/**`

## Interface
- `createAgyRuntime` (`electron/features/agy-acp/index.cjs`) — creates owner and role sessions, lists project history, reads the model catalog, and accepts an injected CLI launcher and process tree stop.
- `readActualModel` (`electron/features/agy-acp/index.cjs`) — reads the last model recorded for an ACP session in its profile.
- `createInstall` (`electron/features/agy-acp/adapter.cjs`) — detects the executable and its version.
- `native` (`electron/features/agy-acp/adapter.cjs`) — loads the runtime factory on demand.
- `nativePolicy` (`electron/features/agy-acp/adapter.cjs`) — declares the transport, session identity and startup messages.
- `modelProbe` (`electron/features/agy-acp/adapter.cjs`) — reads selectable models and thinking levels through the host's catalog refresh.
- `readAgyAccount` (`electron/features/agy-acp/usage.cjs`) — runs the CLI's structured `/usage` command and sanitizes the quota windows.
- `agyAccountLimits` (`electron/features/agy-acp/usage.cjs`) — converts the reading to the existing usage payload.
- `agyProfileDir` (`electron/features/agy-acp/profile.cjs`) — the one rule naming the generated agy profile of a project, or the neutral one.

## May import
- `electron/shared/stdio-rpc.cjs`
- `electron/shared/native-events.cjs`
- `electron/shared/agentrix-shims.cjs` (skip Agentrix's own launchers when resolving the installed executable)
- `electron/features/cli-adapters/workers.cjs` (role scope, and killsByName: an owner's session refuses a stop by program name); `electron/features/cli-adapters/process-kill.cjs` (the file the profile's run_command hook runs)
- `electron/features/cli-adapters/registry.mjs` (install version floor and model IDs)
- `electron/features/cli-adapters/capabilities.mjs` (shared version comparison)
- `electron/features/codex-app-server/index.cjs`
- `electron/features/agents/start-failure.cjs` (diagnosticLine: the program's own reason for a refusal, without secrets or names)
- `electron/command-phrase.cjs`
- `electron/session-files.cjs` (shared path identity for filtering history)
- `electron/features/agent-projection/*.cjs` (agentEnvironment: cliEnvironment runs agy without host login and billing variables; OWN_AGENTS_OFF and ownAgentsOff: what the profile's hook tells a session whose own sub-agents are off, and whether a session's are)

## Invariants
- Startup and live routing select the model before its thinking level and keep provider approval mode at default. A running turn finishes before the new lead settings apply, and the next queued turn waits for the change — test: `tests/agy-acp-runtime.test.cjs` › "starts and resumes with isolated ACP configuration"; test: `tests/agy-owner.test.cjs` › "agy applies the changed lead model and effort before a queued turn starts"
- Tool approval uses structured inputs and preserves the request ID. On interruption every outstanding approval receives a cancelled outcome while the peer is connected, so the peer can end the turn. Owner approvals use the configured full or ask behavior and interruption expires outstanding approval tickets — test: `tests/agy-acp-runtime.test.cjs` › "answers exact string IDs using structured tool intents"; test: `tests/agy-acp-runtime.test.cjs` › "interrupts a waiting turn and sends the next prompt on the same session"; test: `tests/agy-owner.test.cjs` › "agy full answers automatically and ask waits for the owner through allow, deny and interrupt". An owner's session, lead or not and whatever its full or ask choice, refuses a command that stops processes by program name at its permission request, as a role's scope does; a refusal known at once is answered at once, with no approval card and no waiting state — test: `tests/process-kill-guard.test.cjs` › "Antigravity: the permission request refuses a stop by name at once, in an owner session that allows everything and in a role". Before that, every local profile's PreToolUse hook for run_command (`profileHooks`, run by Agentrix's own Node) refuses it with the reason the model reads, to stop only its own processes by ID; a hook that fails leaves the permission refusal — test: `tests/process-kill-guard.test.cjs` › "Antigravity: the profile hook refuses a stop by name before agy asks, with the reason the model reads"
- Every local agy process runs with `--gemini-dir` set to a profile Agentrix generates, never the owner's `~/.gemini`: one per Agentrix project, shared by its lead and roles, and a neutral one for calls without a project. A resume opens only a conversation its profile holds; an older conversation starts over with the startup context, and a role is told — test: `tests/agy-profile-isolation.test.cjs` › "the lead and the roles of one project share its generated profile"; test: `tests/agy-profile-isolation.test.cjs` › "calls without a project use the neutral profile"; test: `tests/agy-profile-isolation.test.cjs` › "a resume opens the conversation in the profile that made it"; test: `tests/agy-profile-isolation.test.cjs` › "a conversation saved before profiles were per project starts over". Every profile carries a hook that refuses agy's own sub-agent tool to every session but a lead in native mode, using nothing but the shell, and a sub-agent that starts all the same ends its turn — test: `tests/agy-profile-isolation.test.cjs` › "the profile's hook refuses agy's own sub-agent tool for every session but a lead in native mode, read on each call"; test: `tests/agy-acp-runtime.test.cjs` › "a sub-agent of agy's own that starts while they are off ends the turn at once, and one that was refused or allowed does not"
- A lost process leaves a written turn unknown and clears pending requests — a replacement process cannot execute the same input twice. agy also ends with end_turn a turn its model never answered, so end_turn completes a turn only with the output usage the model reported, and stays unknown without it — test: `tests/agy-acp-runtime.test.cjs` › "process exit leaves sent input unknown and rejects unsent queued input"; test: `tests/agy-acp-runtime.test.cjs` › "an end_turn is a completed turn only when the model reported its output"
- Selectable models come from a prompt-free ACP probe that filters orchestration modes. Existing saved choices stay usable. Actual model evidence comes from the session transcript — test: `tests/agy-acp-runtime.test.cjs` › "probes model choices without a prompt and verifies models from transcripts"; test: `tests/agy-owner.test.cjs` › "an existing agy lead choice remains effective without appearing in the model dropdown"
- The local broker and the carried SSH helper both apply role scope. Over SSH a role runs in agy's own data folder on the server, as the server's lead does, so it runs on the server's sign-in (on a server without a system credential store the sign-in is kept there); nothing of Agentrix is written there, and its own sub-agents are stopped by the turn's check. A role tool called through agy's call_mcp_tool wrapper is judged as the tool it names. A start that fails says the server's sentence (`messages.cjs`) — test: `tests/agy-role-real-cli.test.cjs` › "real agy role uses the dispatch broker and enforces its file scope"; test: `tests/ssh-agy-role.test.cjs` › "the carried SSH helper runs agy without a broker on the server’s own agy sign-in and enforces role scope"; test: `tests/ssh-agy-role.test.cjs` › "an SSH agy role whose server is not signed in fails to start with the sentence that says so"; test: `tests/ssh-agy-role.test.cjs` › "an agy that calls the role tools through its call_mcp_tool wrapper hands an SSH role back"
- Owner history is filtered by working directory on every page. Replay uses `session/load`, emits replay items and does not repeat the persisted system prompt — test: `tests/agy-owner.test.cjs` › "agy owner history filters every page by cwd and replays messages without starting a turn"
- Account reads accept only zero-turn `/usage` replies and retain numeric windows under safe group names — test: `tests/agy-usage.test.cjs` › "agy reads its own four quota windows without emitting account data"

## Not ours
- Role dispatch and access policy — native-session and cli-adapters.
- Sender checks and persisted model choices — native session host.
- Naming the project a role's pane belongs to — main, through `registerAgyWorker`'s profile callback.
