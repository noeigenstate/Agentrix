# Boundary: Agent projection

Projects what a session Agentrix starts may take from the host, so the same project and input start every session alike and no project's knowledge reaches another: the environment every agent CLI process runs with, and the Codex thread settings that keep the owner's global Codex setup out while the owner's own CODEX_HOME keeps its login in place (never copied or linked).

## Owns
- `electron/features/agent-projection/**`

## Interface
- `agentEnvironment` (`electron/features/agent-projection/env.cjs`) — an env without the host variables that sign an agent CLI in or decide who is billed; Agentrix's `own` values (a project's CODEX_HOME, agy's update switch) replace every spelling of their names.
- `codexThreadConfig` (`electron/features/agent-projection/codex.cjs`) — the config of every Codex thread start and resume, with `readHostSetup` (the host MCP servers and owner skills, as the app-server reads them for a cwd), `hostSkill` (the owner-skill rule the command catalog shares) and `hostRules` (the global rules file no setting turns off).

## May import

## Invariants
- The scrub removes every vendor's host API keys and tokens, the Codex account endpoints and state-home override and the Google account files in any letter case, and keeps everything else (Claude's route, PATH, proxies, certificate variables, CODEX_HOME and CLAUDE_CONFIG_DIR) — a host variable must not sign a session in or decide who is billed — test: `tests/agent-projection.test.cjs` › "the scrub removes host keys, tokens and account overrides in any spelling and keeps routes, PATH, proxies and certificates"
- Agentrix's own values replace the host's in every spelling, and the saved Claude API key is added after the scrub, so project Codex homes and the saved key keep working — test: `tests/agent-projection.test.cjs` › "a project's Codex home replaces the host's in every spelling, and the saved Claude key is set after the scrub"
- A Codex thread config turns off hooks, memories (both switches), plugins, apps and notify, and always sets developer instructions, empty without a context — the owner's global Codex setup must not reach a session — test: `tests/agent-projection.test.cjs` › "a Codex thread config turns off hooks, memories, plugins, apps and notify and always sets developer instructions"
- Host MCP servers are turned off by name (an override merges, so an empty table clears nothing) and owner skills by file; servers a project layer configures, repository and system skills, and Agentrix's own server stay — test: `tests/agent-projection.test.cjs` › "host MCP servers and owner skills are turned off by name and file while project servers and Agentrix's own server stay"

## Not ours
- Where each process starts and which CODEX_HOME a project uses — Codex app-server runtime and native-session host inputs
- The saved Claude API key and its routing — Claude SDK runtime (`apiEnvironment` adds the key after the scrub)
- agy's per-project profile — Antigravity ACP runtime
- The owner's own terminal panes, which keep the owner's environment — Terminal
