# Boundary: Model routing backend

Defines model seats, roles and project routing files. Tracks available models, probes provider catalogs and
validates and renders the shipped guide in `resources/routing/model-routing.md`. Stores project trust, freezes launch choices and prepares mode and seat notices.

When a local conductor seat moves to another CLI, publish names the affected projects. Main selects the conversations that
launched on their configured lead CLI and asks the native-session router to wait for idle, obtain the previous lead's handoff,
and warm up the target before closing the old session. A failed startup keeps the old session. A successful
switch returns drafts to the owner and sends no owner message. An SSH save updates the choice for the next new session.

## Owns
- `electron/features/routing/**`

## Interface
- `RoutingStore` (`electron/features/routing/store.cjs`) — confirms seats, captures launches and accepts `getUsedSeats(project)` history. Also exports remoteGuide and provider probes. A template or SSH save names the version it started from (`savedDigests`); one shared 30 s stat poll finds routing file changes whose watch event was lost.
- `registerRoutingIpc` (`electron/features/routing/ipc.cjs`) — routing reads, refreshes, saves and reviews.
- `launchNote` (`electron/features/routing/mode-notes.cjs`) — startup mode; a conductor's note holds its enabled workers (`roleTable`: seat, name, permissions, duty, no models) and core rules, and names the rendered guide only for details; a solo conductor gets neither. The rules open with the small, safe task the conductor does itself (one thing or up to three small parts) and split the rest by size, one role per module; text all roles of a turn share goes once in `start_role`'s `shared`. A part starts in the same batch as the parts it uses (a running dependency cannot be named in `depends_on`), and one role owns a shared registry file. Roles never confer: each brief names its interfaces and exact files, and the conductor settles a refusal's missing interface or scope and returns work beyond the brief. Only a local native lead (`ownerWords`) is told that Agentrix hands roles the owner's message (`ownerMessage`, sliced by `ownerSections`), to start two or more parts with one `start_roles` (heaviest first, 2-3 line briefs) and one with `start_role`, and that a wake's `[Agentrix] Auto-check (...): exit 0` with no open item is its one test command; an SSH or terminal lead writes the owner's words into each brief and starts every role in one reply. A remote table drops its duties before the SSH note outgrows 8000 characters. Also exports modeNote, routingChangeNote (the roles a running conductor now has, for `RoutingStore.teamChange`, with the rules when its first worker joins) and plain — test: `tests/routing-inline-note.test.cjs`.
- `resolveSeat` (`electron/features/routing/model-seats.cjs`) — model defaults, validation and effective seat choices.
- `readRouting` (`electron/features/routing/project-routing.cjs`) — reads and validates project routing files. The module also writes files and builds review and watch state.
- `resolveTeam` (`electron/features/routing/team-roles.cjs`) — validates, normalizes and resolves roles and their seats.
- `agentOfModel` (`electron/features/routing/seat-rules.mjs`) — shared model ownership, the one depth rule (`effortRuledOut`), seat validation, model rank and Ultracode eligibility.
- `checkTeamRules` (`electron/features/routing/role-rules.mjs`) — validates the lead, role limits, name uniqueness and custom roles.
- `renderRoutingGuide` (`electron/features/routing/guide-render.cjs`) — renders accepted roles and model settings into the guide. `guideMetadata` (`electron/features/routing/guide-format.cjs`) validates shipped guide metadata and reads guide sections outside code fences.
- `normalizeRoleDefinition` (`electron/features/routing/role-definition.mjs`) — validates a role definition: one `description` and one `access` tier. Also exports `ROLE_ACCESS`, `ROLE_DEFINITION_LIMITS` and the legacy read merge (`normalizeLegacyRoleDefinition`, `mergeLegacyRoleDefinition`).

## May import
- `electron/features/agents/call-seat.cjs` (the Agent tab's seat description and live seat map)
- `electron/features/agents/role-definition.cjs` (role task cards and permission descriptions)
- `electron/features/cli-adapters/registry.cjs` (provider policies for model catalog rows)
- `electron/features/cli-adapters/registry.mjs` and `electron/features/cli-adapters/capabilities.mjs` (model ownership and lead eligibility)
- `electron/atomic-write.cjs` (model catalog persistence)
- `electron/shared/front-matter.cjs` (guide metadata)
- `src/shared/agent-events.ts` (provider type in the seat declarations)

## Invariants
- Confirmed settings reach the running conversation. Local CLI switches wait for idle — test: `tests/routing-store.test.cjs` › "worker and lead seats go live in the running conversation". The seat file refuses a start only for a depth that a list that was read rules out for the model (`effortRuledOut`, the window's rule too; a later failed read does not take it back) or a written value that means nothing, which is never replaced by another model or depth: a CLI that is unchecked, missing, too old or signed out never refuses one — test: `tests/seat-publish.test.cjs` › "a depth is refused only by a list that was read, and a later failed read does not take that back". A save is never refused for a seat it leaves as it was — test: `tests/seat-choice.test.cjs` › "a save is refused only for a depth or speed it changes". A CLI state that really changed is published once and drops that CLI's old read error (`RoutingStore.agentsChanged`) — test: `tests/seat-publish.test.cjs` › "a CLI state that really changed is published once and drops that CLI’s old read error; anything else publishes nothing". A start of the seat's own CLI always gets the chosen model, depth and speed (`RoutingStore.leadOptions`) and says itself what is wrong. A lost SSH link, a failed list read or an old "not signed in" shows in the window and changes neither the lead nor the default seats; only a program known to be missing, too old or incomplete is no lead to move to, on a server by its error code, which holds until the server answers again — test: `tests/routing-store.test.cjs` › "an SSH project’s Claude seats follow its server’s check: a server without claude greys them with the server’s reason"
- Routing digests cover ignored content and canonicalize line endings and key order. Trust survives upgrade and external changes await the owner. A file that still names the retired memory model seat (`services`) reads as if the block were absent: no error, no ignored entry, no review, and it is never written back — test: `tests/project-routing.test.cjs` › "canonical digests include ignored content and ignore LF, CRLF, and key order"; test: `tests/routing-store.test.cjs` › "an unchanged beta routing file keeps its trust across migration and restart"; test: `tests/routing-store.test.cjs` › "a trusted routing file from a release with the memory model seat stays trusted, is not rewritten and loses the block on the next save"
- Model probes read the catalog without starting a turn and clean up on failure or deadline — test: `tests/model-catalog.test.cjs` › "one-shot Codex probe pages without creating a thread and closes its injected process"
- Conductor guides preserve the template, project and SSH model tables. SSH carries one rendered file free of local paths — test: `tests/routing-guide.test.cjs` › "routing renderer matches the model and launch cells for template, project and SSH"; test: `tests/routing-launch.test.cjs` › "native launch has only its mode sentence and a conductor reads one rendered guide with its adopted weights"
- Fresh projects default to the orchestrator only with conductor mode off, create no routing file automatically and strip legacy preset fields. A deleted trusted file is never recreated, and v1 configured teams expand in memory without rewriting disk files — test: `tests/role-lineup.test.cjs` › "fresh projects default to orchestrator only without creating a routing file and ignore legacy preset fields"; test: `tests/routing-store.test.cjs` › "a deleted routing file is not recreated"
- All 18 shipped roles have valid definitions in Chinese and English — test: `tests/role-lineup.test.cjs` › "the 18 factory roles have complete valid bilingual definitions"
- Retired roles survive explicit enablement or customization and retain their replacements — test: `tests/role-lineup.test.cjs` › "retired seats survive explicit enablement and model changes"
- Project run history enables unconfigured DevOps and Security roles while explicit settings take precedence — test: `tests/role-lineup.test.cjs` › "history keeps unconfigured DevOps and Security enabled"

## Not ours
- Startup note assembly and length — handoff.
- Preload methods and shared types — shared contract.
- Presenting and saving drafts from the routing dialog — Model-routing dialog
