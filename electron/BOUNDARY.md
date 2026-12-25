# Boundary: Completion

Decides from an agent's own records when a round is working, complete or interrupted, counting background workers and
their receipts, and keeps the in-memory list of prompts sent and not yet finished. Covers the files listed in Owns.

## Owns
- `electron/completion-work.cjs`
- `electron/completion-history.cjs`
- `electron/prompt-queue.cjs`
- `electron/delivery-summary.mjs`
- `electron/features/completion/status.cjs`

## Interface
- `CompletionWork` (`electron/completion-work.cjs`) — outstanding background work per terminal; the round state main publishes
- `finished` (`electron/features/completion/status.cjs`) - recognizes finished background task statuses.
- `CompletionHistory` (`electron/completion-history.cjs`) — replays the transcript prefix before the display window to the completion counter
- `PromptQueue` (`electron/prompt-queue.cjs`) — prompts sent and not yet finished, and the round's task title and summary
- `promptText` (`electron/prompt-queue.cjs`) — a record's human prompt, or null for machine and bookkeeping messages
- `promptSummary` (`electron/prompt-queue.cjs`) — the short task sentence for cards and spoken names
- `messageText` (`electron/prompt-queue.cjs`) — the text blocks of a message content
- `promptKey` (`electron/prompt-queue.cjs`) — the comparable form of a prompt
- `promptCommand` (`electron/prompt-queue.cjs`) — the slash command a prompt runs
- `ownMessage` (`electron/prompt-queue.cjs`) — messages the CLI writes as the user
- `deliveryTitle` (`electron/delivery-summary.mjs`) — what a reply's closing summary says the round was about; the file is the one reader of such a summary, for the window too

## May import
- `electron/features/cli-adapters/registry.cjs`
- `electron/agent-commands.cjs` (shared classification of local commands that run no model turn)
- `electron/session-restore.cjs`
- `electron/session-files.cjs`
- `electron/transcript-window.cjs`
- `electron/oversized-record.cjs`

## Invariants
- Outstanding background work keeps the project working after the main round ends, while mainTurn still reports the main round as it ended — the card shows both, and only the project gate folds them. An owner receipt that runs a model turn holds an older Stop until its own end, including custom slash commands, headings and markup; catalogued local commands and machine receipts do not create review. Unknown slash commands, including plugin local commands, count as model turns in this beta — test: `tests/completion-work.test.cjs` › "pending work keeps the project working after main interruption without changing the main round"; test: `tests/completion-work.test.cjs` › "queued owner model input holds an older Stop regardless of its prefix"; test: `tests/completion-work.test.cjs` › "local commands and machine receipts never create owner review"
- Persistent services (dev servers, watchers, follow-mode tails) never count as pending work — they never end, so the project would never complete — test: `tests/completion-work.test.cjs` › "Claude services never become pending work"
- In Codex only child agents hold completion; shells and yielded cells do not — they cannot wake an ended parent — test: `tests/completion-work.test.cjs` › "Codex shell sessions and yielded cells do not hold completion"
- Missing receipts fail closed: lost work ends as interrupted 12 hours after launch, and uncertain history is interrupted, never complete — a false complete is worse than a late one — test: `tests/completion-work.test.cjs` › "missing receipts and discarded history fail closed while partial history holds completion"
- Injected and machine messages are never prompts, so they cannot start a round, replace the task or rearm an acknowledged completion — AGENTS.md: idle and background callbacks must not rearm completion — test: `tests/cross-cli-lead-switch.test.cjs` › "a background role notice neither rearms completion nor counts as the first owner message"
- Completion only observes: it opens transcripts read-only, writes no file, starts no process, and keeps prompts in memory — it runs on every poll of the user's real sessions — test: `tests/boundary-completion.test.cjs` › "completion only observes"

## Not ours
- Arming, acknowledging and showing project completion and its notification — project state (`electron/state.cjs`, unowned) and `electron/main.cjs`
- Following an agent's tool steps for the activity pane — `electron/agent-actions.cjs` (unowned)
- Tailing Claude transcripts for the reading view — `electron/transcript-tail.cjs` (unowned)
- Finding rollout files and session metadata — `electron/session-files.cjs` (unowned)
- Showing rounds, prompts and workers — Activity pane
- Dispatched workers' events — Dispatch
