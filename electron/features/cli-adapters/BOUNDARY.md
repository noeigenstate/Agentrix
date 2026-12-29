# Boundary: CLI adapters

Owns the CLI registry and capability manifests shared by main and the renderer.
Generic modules get CLI differences through the registry and `support()`.
Regenerate the Node 20.3 worker manifest projection with `node tests/cli-adapters.test.cjs --write-worker-manifests` when its source fields change.
The first matching model rule wins and the final rule matches every model.
`localModel(model)` strips one leading `models.prefix` using the same manifest match as `agentOfModel(model)`.
`modelKey(model, manifest)` prefixes a CLI model ID if it needs the prefix to preserve its provider.
`canonicalModelId(model)` reads an Agentrix model ID and returns its spelling for saved seats and catalog rows.
Manifest `fileEfforts` extends `efforts` for role files.
Manifest `models.ultrafastTier` names the catalog tier that enables the seat's ultrafast setting. Workers use the same declaration to validate the setting.
Manifest `catalogAge` gives cache ages in milliseconds for `startup`, `dialog` and `manual`. A null age skips that refresh.
Manifest `fallback` is null when the provider's model list comes entirely from its runtime.
Manifest `signedOut` is the sentence for a role that could not start because this CLI is signed out; without it the caller uses its general one.
Manifest `install.commands` gives display-only official commands when installation is done outside Agentrix.
Manifest `install.update.background` lists the windowless services an update may stop on Windows: the leading `args` each runs with in order, an optional whole-argument `flag`, the CLI's own `stop` arguments, and `orphaned` when only one whose launcher exited may be stopped. `install.update.script` is the npm package's bin file, so Node and npm's shell shim running it count as the CLI's own wrappers.
Installer version floors describe the native runtime. Each capability's `via` describes its primary path.
After the migration, adding a CLI requires only its manifest, adapter and screen files, with the entries wired into their registries.
Keep CLI names out of generic control flow, including regex tests, string tricks and lookup tables that evade the branch guard.
Regenerate branch count reductions with `node tests/cli-branch-guard.test.cjs --write` and review the affected module JSON in the same change.
The S2 worker facet will expose `resultServer({ command, args, env })` for the role's own stdio result server.
The facet translates its descriptor into provider launch options or the native runtime's server spec.
Git approval checks recognize explicit subcommands. The final snapshot can detect ref changes made by a script or alias.

## Owns
- `electron/features/cli-adapters/**`

## Interface
- `adapters` (`electron/features/cli-adapters/registry.cjs`) — install, runtime and model catalog facets. `settingsInstall` binds locator snapshots and refreshes, including `agy` and `refreshAgy` for Antigravity.
- `terminalAdapters` (`electron/features/cli-adapters/terminal.cjs`) — each CLI's delegation facets, note delivery and role server config (`claudeWire`). Agentrix types no CLI launch into a terminal. Antigravity supplies ACP `mcpServers`, `_meta` and `send` text.
- `adapters` (`electron/features/cli-adapters/registry.mjs`) — shared manifests and model matching. `agentIds()` returns provider IDs in registry order. `localModel(model)` returns the CLI's model ID.
- `support` (`electron/features/cli-adapters/capabilities.mjs`) — reports `via` or a reason key. Older versions are refused; newer ones are tried and flagged `unverified`. `canLead` checks local session capability. `updatePlan` and `newerVersion` decide how an installed CLI is updated from its manifest's `install.update`.
- `events` (`electron/features/cli-adapters/registry.cjs`) - optional settings builder and hook signal decoder. `transcript`, of the same file, resolves, validates and interprets local session records.
- `usage` (`electron/features/cli-adapters/usage.cjs`) — reads account limits, selects usage record handling and supplies dashboard identity and quota scope. `focusedLimits` projects a focused account read into the native usage payload.
- `bindNativeAdapters` (`electron/features/cli-adapters/registry.cjs`) — binds each host's runtime as `native.create(spec, emit)`. The registered facet loads the factory with `native.load()`.

- `workerOf` (`electron/features/cli-adapters/workers.cjs`) — the CJS worker registry for CLI argv, output and standing rules. Antigravity uses `agy-acp.run` and its routing verdict requires the observed model. Claude's `command` is always `broker` (the Agent SDK in main); its `labCommand` builds the `claude -p` argv only for the Virtual Lab, which runs the helper offline with no control channel. Every lead mode is `native`; there are no terminal answers.
- `workerRefusal` (`electron/features/cli-adapters/workers.cjs`) — shared command and file scope decisions for worker approvals. The Claude worker policy also exposes it with the role's access level bound. A command line that stops processes by program name or pattern (taskkill /IM or /FI, Stop-Process -Name, pkill, killall, wmic … delete, or a lookup by name feeding a stop, read as the commands it runs: `killsByName`, also exported here) is refused as `kill_by_name`; `KILL_BY_NAME_HINT` is the sentence an agent is refused with (`KILL_BY_NAME_REFUSAL` the whole sentence a hook gives, `refusalHint(reason)` what a denied-operation message adds), and each runtime refuses the same line in an owner's session, lead or not. A lookup's result reaches a stop only within one statement (a pipeline, a substitution, a loop over the lookup) or through a name that statement gave a value; a comment and a here-document no shell reads are text. `process-kill.cjs` run as a file is an agy PreToolUse hook (`hookDecision`).
- `isolatedRoot` (`electron/features/cli-adapters/worker-git.cjs`) — resolves the linked Git worktree root for dispatch scope restoration.
- `worker-manifests` (`electron/features/cli-adapters/manifests/worker.cjs`) — the carried install floors and ordered model matches projected from the shared manifests.
- `differentFamilies` (`electron/features/cli-adapters/manifests/families.cjs`) — whether two authors, each `{ agent, model }`, are of different model families, for generic code that may not work out which CLI a model belongs to. A family is the CLI whose manifest names the model once its prefix is stripped; a model only the final rule matches, or one nobody reported, counts as the agent that ran it. The file loads only the worker manifest projection, so the memory writer carries it into its worker thread and the dispatch helper.

## May import
- `electron/boundaries.cjs` (allowed file glob matching)
- `electron/features/agents/dispatch-events.cjs` (structured launch field table)
- `electron/features/claude-runtime/adapter.cjs` (Claude Code install, hooks and transcript)
- `electron/features/codex-runtime/adapter.cjs` (Codex install and transcript)
- `electron/features/claude-sdk/adapter.cjs`, `electron/features/codex-app-server/adapter.cjs` (native runtime and policy)
- `electron/features/agy-acp/adapter.cjs`, `electron/features/agy-acp/usage.cjs` (Antigravity runtime, installation, models and quota)
- `electron/features/agents/call-seat.cjs` (Claude lead seat fallback from the bootstrap sidecar)
- `electron/features/agents/claude-account-usage.cjs` (read-only account reader)
- `electron/features/agents/codex-account-usage.cjs` (read-only account reader)
- `electron/oversized-record.cjs` (worker stream image metadata)
- `electron/features/dashboard/records-routing.cjs` (shared routing verdict)
- `src/shared/agent-events.ts` (the provider ID type for the renderer declaration)

## Invariants
- A stop by program name or pattern ends that program's processes on the whole computer, the owner's too, so every role refuses it and every role card, of every CLI and size, says to stop only processes the role started, by process ID; a stop by a written process ID and a line that only mentions these words pass — test: `tests/process-kill-guard.test.cjs` › "a stop by program name or pattern is refused in every spelling; a stop by process ID and a mere mention pass"; test: `tests/process-kill-guard.test.cjs` › "every role card of every CLI, regular, small, passed to the owner or read-only, says to stop only its own processes by ID"
- The CLI adapter text readers stay within their module baseline — test: `tests/self-format-guard.test.cjs` › "product and test text readers match the per-module self-format baseline"
- Both entry points share the manifests. Each capability names its channel or an unsupported reason — test: `tests/cli-adapters.test.cjs` › "expose complete capability manifests"
- Screen verification uses inclusive numeric bounds per capability — test: `tests/cli-adapters.test.cjs` › "support refuses versions older than the verified range and flags newer ones"
- A CLI without a dedicated install facet uses its manifest for PATH detection and version checks — test: `tests/cli-adapters.test.cjs` › "a manifest supplies a PATH install facet when there is no dedicated locator"
- The carried CJS manifests use the shared install floors and model order — test: `tests/cli-adapters.test.cjs` › "carried workers use the shared manifest projection"
- Each generic file matches its branch count during migration — test: `tests/cli-branch-guard.test.cjs` › "generic code matches its per-file CLI branch baseline"
- Two authors are of different model families only when the family of each is known and the two differ; an author of no known family is never independent — test: `tests/memory-team-entries.test.cjs` › "two authors are of different model families only when the family of each is known and the two differ"

## Not ours
- Running CLI processes, protocol implementations and parsers — the runtime and screen modules
- Control visibility, disabled state and reason rendering — the caller's view
