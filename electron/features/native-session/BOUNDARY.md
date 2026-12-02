# Boundary: Native session router

Owns provider-neutral session routing, validated renderer IPC, settings and worker SDK registration.
The local MCP command identifies the lead provider. The private bootstrap sidecar carries the Claude lead seat.
The authenticated read-only binding selects Claude worker permissions for both the SDK and hidden terminal.

An accepted local conductor seat on another CLI waits for the current turn, approvals and queued input to finish. The host's
`prepareHandoff(session, target)` asks the old lead for a system handoff and saves `{ handoffFile, switchSummary }` for a fresh
conversation in the same pane. A timeout produces an incomplete handoff with a reason. The target must warm up before the
old session closes. A startup failure keeps the old session. A disconnect before the first owner submission can restore the
previous provider session. Drafts and unsent messages are returned to the owner for review, and the target receives no
automatic owner message. SSH keeps its current conversation and uses the saved CLI for a new session.
Only conversations running on their launch's configured lead CLI are eligible when the saved conductor seat moves.
An application restart resumes a pending switch only when the saved source conversation and current target still match.
See `tests/cross-cli-main-wiring.test.cjs` for manual launch and pending-switch restart coverage.
The room snapshot keeps bounded recent messages and loaded images from the old conversation when a switch commits.
See `tests/room-snapshot.test.cjs` for retention limits and application shutdown coverage.
The next owner prompt carries the pane's pending room note to the provider. The owner input record retains its original text.

## Owns
- `electron/features/native-session/**`

## Interface
- `createNativeHost` (`electron/features/native-session/host.cjs`) — assemble provider runtimes and router callbacks, register the worker broker and handle the unavailable runtime fallback
- `createNativeSessions` (`electron/features/native-session/index.cjs`) — compose trusted runtimes, register native IPC and expose `reconcileLead(projectId, terminals)` for the affected panes on a routing save
- `choosePath` (`electron/features/native-session/routing.cjs`) — the path choice in the shape the dispatcher's worker reads, a wrapper of claude-runtime's `decide()` until R4; Codex always selects app-server, and legacy codexView preferences are ignored on read. Router start accepts host-mapped shell launch settings through resolveSpec; renderer start IPC still accepts only agent/resume.
- `readJson` (`electron/features/native-session/storage.cjs`) — local metadata reads and atomic writeJson persistence
- `createEventStream` (`electron/features/native-session/events.cjs`) — versioned event publication and replay snapshots
- `registerClaudeWorker` (`electron/features/native-session/worker.cjs`) — registerClaudeWorker and registerAgyWorker bind authenticated roles with scoped tool approvals
- `validEvent` (`electron/features/native-session/validate.cjs`) — bounded public event validation
- `subscriptionLimits` (`electron/features/native-session/usage.cjs`) — the subscription limits main already holds as a limits payload, with nextPath for what a new session takes
- `createProjectAccounts` (`electron/features/native-session/project-accounts.cjs`) — focused pane account reads, cached by the existing account service; no session or background project launch
- `createHostInputs` (`electron/features/native-session/host-inputs.cjs`) — what the router reads from the app shell over its deps: each agent's connection and subscription limits, the usage inputs, the connection test's spec, and a native session's environment and its spec (`nativeSpec`, the router's resolveSpec)
- `history` (`electron/features/native-session/router.cjs`) — coalesced read-only folder history; forgetting a terminal or closing the router aborts its pending lookup, including an SSH connection still being established. The synchronous host-only `tokenRate` reads the bound runtime meter without adding IPC.
- `native:commands` (`electron/features/native-session/ipc.cjs`) — sender-guarded `Result<AgentCommand[]>` bound to terminalId and runtimeSessionId; the router checks the host binding before and after asynchronous provider reads. `native:run-options` accepts a read or a Codex permissions patch. Model, effort and fast patches return `routing-owned`.

## May import

- `electron/features/routing/store.cjs` (remote guide payload)
- `electron/features/routing/seat-rules.mjs` (validate option-safe Claude worker model and effort values)
- `electron/features/agents/agent-usage.cjs` and `electron/features/agents/claude-account-usage.cjs` (account observation reducers and the shared local Claude read schedule)
- `electron/features/agents/agent-command.cjs` (routing command names and their refusal)
- `electron/features/claude-runtime/**` (its Interface: every path is decide()'s, from the resolver's facts)
- `electron/shared/reason.cjs` (the Reason a legacy API state is read as, until R4)
- `electron/shared/native-events.cjs` (provider-neutral session events and replay)
- `electron/codex-permissions.cjs` (`CODEX_PERMISSIONS`, the three Codex permissions choices Settings hold)
- `electron/features/cli-adapters/registry.cjs` (registered CLIs for usage observations)
- `electron/features/cli-adapters/registry.mjs` (provider and token input semantics)
- `electron/features/cli-adapters/workers.cjs`, `electron/features/agents/lead-runs.cjs`, `electron/features/agents/owner-mention.mjs` and `electron/app/owner-decisions.cjs` (shared worker approval rules, inherited role identity and owner-decision tracking)
- `electron/features/cli-adapters/capabilities.mjs` (owner session eligibility and SSH native availability)

## Invariants
- Session identity is generated by the host and old instances cannot answer requests — test: `tests/native-router-runtime.test.cjs` › "native router owns session identity and rejects old runtime answers"
- Owner stop consumes the Codex crash marker before the interrupt RPC; late provider ends cannot restore it, while process loss remains eligible for one verified continuation. Read-only /status and /usage (and Claude's /context and /cost) preserve owner-stop and input control flags, and refuse mid-switch or without the API path instead of leaving an unsent bubble — test: `tests/restore-owner-stop.test.cjs` › "R5 restoreTerminal continues crashes once, but never an owner stop, including late provider events"; test: `tests/native-codex-status.test.cjs` › "read-only /status does not clear an owner stop when a late interrupted turn arrives".
- API-only keeps its billing path. Codex starts on app-server. A start or resume that fails without a terminal fallback leaves no session on the pane: the router drops its record and hands the host one sentence through `settleStart`, never a bare code, and tries once — test: `tests/native-router-runtime.test.cjs` › "api-only does not fall back when native Claude is missing" — test: `tests/native-router-runtime.test.cjs` › "Codex always selects app-server even with a legacy terminal preference" — test: `tests/native-router-runtime.test.cjs` › "a start that fails leaves no session on the pane and hands main one sentence, never the code"; test: `tests/pane-restart.test.cjs` › "a pane whose resume times out at startup comes back without a session, with one sentence and no code, and is tried once"
- A provider limit's terminal switch is told in the words of its code, whole sentences only. A final rate limit moves only the session that received it; credits and an account limit are the key's and move every owner session — test: `tests/native-api-quota.test.cjs` › "the terminal switch names the limit that moved the session: credits, a rate limit and an account limit each in their own words"; test: `tests/native-api-quota.test.cjs` › "a final rate limit stops and moves only the session that received it; another owner session in the project keeps the API"; test: `tests/native-api-quota.test.cjs` › "credits belong to the key: another owner session moves to the terminal too, and another project meets them as well". The router's `reconcile()` returns its settle point: it resolves once the pass has run and every change it started has settled, so a caller awaits it and never counts event-loop turns; `settled()` is the same point without asking for a pass — test: `tests/native-api-quota.test.cjs` › "only a newly opened owner session can spend the bounded API trial; another new session uses terminal". A switch never replays a possibly executed message. An owner quota refusal may send only one proved unexecuted input after terminal readiness; drafts or uncertainty return it to the composer, and the automatic send prevents a subsequent pre-input rollback. A live OS/shell cold start has no elapsed-time cutoff; the source stays visible until the same provider is ready, while owner cancellation disposes the staged PTY — test: `tests/native-router-runtime.test.cjs` › "fallback at a message boundary never replays the submitted text"; test: `tests/native-api-quota.test.cjs` › "quota fallback Credit balance is too low: same id, safe input sent once after readiness, no intermediate completion"; test: `tests/native-switch-main.test.cjs` › "a live terminal cold start can pass fifteen seconds and still resume the exact provider"; "an owner cancellation during terminal startup reaps the staged host and preserves the source"
- A local cross-CLI switch waits for owner work to settle, prepares the handoff, and commits only after the target is ready. A failed start preserves the source and publishes a bounded cause. A subsequent change begins with no inherited failure. Startup and recovery never send owner messages on their behalf. SSH never enters this switch — test: `tests/cross-cli-lead-switch.test.cjs` › "replying, permissions and queued input each hold the cross-CLI handoff" — test: `tests/cross-cli-lead-switch.test.cjs` › "a stalled native handshake reaps only the staged runtime" — test: `tests/cross-cli-main-wiring.test.cjs` › "an SSH routing save publishes the new-seat notice for a future session"
- IPC accepts bound structured data and rejects renderer execution options. The host selects the lead seat at startup, resume and /new. Native model, effort and fast commands are refused before provider work or owner input tracking; run options take a Codex permissions choice only from `CODEX_PERMISSIONS`, the router keeps a session's choice in its spec for its next conversation and never writes the Settings default — test: `tests/native-router-runtime.test.cjs` › "native IPC denies extra options and accepts only bound structured answers"; test: `tests/codex-permissions.test.cjs` › "the router keeps /permissions for this card’s session and its next conversation, never for the Settings default" test: `tests/codex-slash.test.cjs` › "Codex /new takes the current seat and rejects option updates on a retired binding"; test: `tests/native-parity-backend.test.cjs` › "native controls refuse routing patches with the shared code and forward permissions only"
- Replay snapshots replace deltas without new execution or notification. Antigravity applies saved routing choices to the bound session and keeps them across resume — test: `tests/native-router-runtime.test.cjs` › "event snapshots replace deltas and replay without advancing sequence"; test: `tests/agy-owner.test.cjs` › "agy owner models change on the same session and restore from the workspace setting"
- Usage computes new-session routing independently of running paths. Focused project reads return held observations and publish each provider's refresh independently, even before a session starts. An expired window displays an unknown percentage until fresh quota arrives. Explicit logout and account changes replace old observations within their own project — test: `tests/native-project-usage.test.cjs` › "opening a project delivers cached usage then publishes each provider independently without a model turn"; `tests/usage-observation.test.cjs`.

## Not ours
- Provider processes and provider protocol parsing
- Terminal rendering and terminal proxy sessions
- Renderer components and durable team inbox
