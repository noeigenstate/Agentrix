# Boundary: Run steps

Folds a role's provider-neutral item.upsert events into ordered steps and works out its progress: the phases it actually went through, the current one and a few counts. Pure code shared by main, the dispatch helper and the window; the window builds the sentences.

## Owns
- `electron/features/run-steps/**`

## Interface
- `foldEvent` (`electron/features/run-steps/run-steps.mjs`) — one step event into the fold, returning a new fold; also exports emptyFold, foldSteps, stepEvent (AgentEvent to step event), testCounts and PHASES.
- `progressOf` (`electron/features/run-steps/run-steps.mjs`) — phases in first-seen order with their states, steps and visits, the current phase, the stretches, up to three counts and the latest step.
- `cutAtEnd` (`electron/features/run-steps/run-steps.mjs`) — a step still running when its run ended, as interrupted at that end; `mergedStatus` is the one state of several merged steps. Memory uses both.
- `stepsFromEntries` (`electron/features/run-steps/run-steps.mjs`) — an in-conversation sub-agent's reading-view entries as the same steps.
- `stepRedactor` (`electron/features/run-steps/redact.cjs`) — the redact option for main and the helper, on the project scrubber.

## May import
- `electron/features/agents/skill-privacy.cjs` (scrubText for homes, user names and keys)
- `src/shared/agent-events.ts` and `src/shared/memory-steps.ts` (event and lead memory types in the type declarations)

## Invariants
- Consecutive small acts of one kind and area join one counted step; every command is its own step with its status — the window must show each check passing or failing — test: `tests/run-steps.test.cjs` › "consecutive reads in one module join one step with their count, and commands stand alone with their status"
- Phases come only from the steps that happened, in first-seen order; returning to a phase moves current back without a new entry — roles differ in what they do — test: `tests/run-steps.test.cjs` › "phases are the ones the run went through in first-seen order, and a return points current back without a new entry"; test: `tests/run-steps.test.cjs` › "coding, testing, read-only and design roles get different phase lists from their steps alone"
- The step list is bounded with a dropped count; a replayed or late update changes nothing — the helper folds a live stream of unbounded length — test: `tests/run-steps.test.cjs` › "the step list keeps its limit and counts what it dropped; replays and late updates change nothing"
- Folding one event at a time equals folding all at once, through a JSON round trip — main and the helper fold incrementally — test: `tests/run-steps.test.cjs` › "folding one event at a time equals folding all at once, through a JSON round trip"
- Steps depend on the event kind and content alone; the three CLIs' own translators fold to the same steps — no per-CLI branches — test: `tests/run-steps.test.cjs` › "Claude, Codex and Antigravity samples from their own translators fold to the same steps"
- Home folders, user names and keys never reach a step — steps are stored and shown — test: `tests/run-steps.test.cjs` › "home folders, user names and keys never reach a step"
- Completed project memory calls keep only the redacted key, one-line summary and update flag (only the key for recall) — test: `tests/run-steps.test.cjs` › "memory tool steps carry only bounded, redacted metadata from completed calls"
- A step cut off reads as `interrupted`, never as failed, finished or passed. A check cut off earlier counts as not passed; one the run's end cut off carries `check.atEnd` and has no result. A running check is not counted, and one with no result only beside a failure, so "all passed" never covers it. A step's own end that arrives after the run's replaces it — test: `tests/cut-off-step.test.cjs` › "a step cut off is interrupted, one its run's end cut off too, and its own end wins whenever it arrives"; test: `tests/run-steps-running-check.test.cjs` › "a running check is not counted, and one with no result is never among the passed"

## Not ours
- Sending steps from the helper and writing the ask steps — Dispatch (`integration/dispatch.cjs`, `electron/features/agents/dispatch-intake.cjs`)
- Storing and reading steps by run — Memory (`electron/features/memory/**`)
- The member window's words and drawing — Activity pane (`src/features/agents/**`)
