# Boundary: Agent projection

Projects what a session Agentrix starts may take from the host, so the same project and input start every session alike and no project's knowledge reaches another: the environment every agent CLI process runs with, and the Codex thread settings that keep the owner's global Codex setup out while the owner's own CODEX_HOME keeps its login in place (never copied or linked). It also says when a session runs without its CLI's own sub-agents.

## Owns
- `electron/features/agent-projection/**`

## Interface
- `agentEnvironment` (`electron/features/agent-projection/env.cjs`) — an env without the host variables that sign an agent CLI in or decide who is billed; Agentrix's `own` values (a project's CODEX_HOME, agy's update switch) replace every spelling of their names.
- `roleEnvironment` (`electron/features/agent-projection/env.cjs`) — a role's environment: `agentEnvironment`'s scrub and also the lead's and its pane's own Agentrix variables (control and capability, session key, bootstrap, role-tools switch, seats, handoff file, room message, an SSH pane's terminal hooks) and Claude Code's entrypoint mark; `ROLE_HIDDEN` is the rule as expressions, which the SSH worker applies to a Claude role's process on the server
- `codexThreadConfig` (`electron/features/agent-projection/codex.cjs`) — the config of every Codex thread start and resume, with `readHostSetup` (the host MCP servers, the owner skills and a configured output limit, as the app-server reads them for a cwd), `hostSkill` (the owner-skill rule the command catalog shares) and `hostRules` (the global rules file no setting turns off).
- `ownAgentsOff` (`electron/features/agent-projection/own-agents.cjs`) — whether a session runs without its CLI's own sub-agents (a role always, a lead while its mode sidecar says conductor), with `sessionMode` and `OWN_AGENTS_OFF`, the words a refused call is answered with.

## May import
- `electron/features/agents/dispatch-events.cjs` (readSessionMode: the format of a lead's mode sidecar)

## Invariants
- The scrub removes every vendor's host API keys and tokens, the Codex account endpoints and state-home override and the Google account files in any letter case, and keeps everything else (Claude's route, PATH, proxies, certificate variables, CODEX_HOME and CLAUDE_CONFIG_DIR) — a host variable must not sign a session in or decide who is billed — test: `tests/agent-projection.test.cjs` › "the scrub removes host keys, tokens and account overrides in any spelling and keeps routes, PATH, proxies and certificates"
- Agentrix's own values replace the host's in every spelling, and the saved Claude API key is added after the scrub, so project Codex homes and the saved key keep working — test: `tests/agent-projection.test.cjs` › "a project's Codex home replaces the host's in every spelling, and the saved Claude key is set after the scrub"
- A Codex thread config turns off hooks, memories (both switches), plugins, apps and notify, and always sets developer instructions, empty without a context — the owner's global Codex setup must not reach a session — test: `tests/agent-projection.test.cjs` › "a Codex thread config turns off hooks, memories, plugins, apps and notify and always sets developer instructions"
- A Codex thread keeps 5000 tokens of one command's output in the model's context (`tool_output_token_limit`), a lead's and a role's, local and SSH, on start and resume; a limit the owner's or the project's Codex configuration sets wins, and one Codex does not answer for counts as none — each kept output is sent again with every later request, and the screen shows what Codex reports, not this cut — test: `tests/agent-projection.test.cjs` › "a Codex thread keeps 5000 tokens of a command's output, or as many as its configuration sets"
- Host MCP servers are turned off by name (an override merges, so an empty table clears nothing) and owner skills by file; servers a project layer configures, repository and system skills, and Agentrix's own server stay — test: `tests/agent-projection.test.cjs` › "host MCP servers and owner skills are turned off by name and file while project servers and Agentrix's own server stay"
- A role and a lead in conductor mode run without their CLI's own sub-agents, and a lead in native mode keeps them; the lead's mode is read from its sidecar at the moment of asking — in conductor mode every helper is a role with a seat, a file scope and a report — test: `tests/agent-projection.test.cjs` › "a role and a conductor-mode lead run without their CLI's own sub-agents, and a native-mode lead keeps them"

- A role's process holds none of its lead's Agentrix variables, wherever it runs, by one rule — a role holding the lead's bootstrap or session key could start roles of its own as the lead, and one holding the handoff file could overwrite the lead's — test: `tests/ssh-claude-role.test.cjs` › "an SSH Claude role’s process holds none of the lead’s variables, and its own dispatch is refused as a local role’s is"; test: `tests/remote_worker_test.py` › "test_claude_runs_only_once_checked_in_the_project_folder_with_the_sdk_arguments_and_its_own_switches"

## Not ours
- Where each process starts and which CODEX_HOME a project uses — Codex app-server runtime and native-session host inputs
- The saved Claude API key and its routing — Claude SDK runtime (`apiEnvironment` adds the key after the scrub)
- agy's per-project profile — Antigravity ACP runtime
- The owner's own terminal panes, which keep the owner's environment — Terminal
