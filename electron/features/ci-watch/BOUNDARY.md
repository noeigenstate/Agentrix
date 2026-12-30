# Boundary: CI watch

Monitors remote GitHub Actions CI runs in the background for a local conductor pane using an injected CI sync reader and wakes the lead once on terminal state.

## Owns
- `electron/features/ci-watch/**`

## Interface
- `createCiWatch` (`electron/features/ci-watch/index.cjs`) — manages deduplicated per-terminal background CI watches (`watch`, `cancel`, `cancelTerminal`, `cancelProject`, `list`, `dispose`) with stepped backoff polling and single-shot wakeup delivery via injected `syncCi` and `wakeLead`. Its notice is marked `lasts`: the native session host keeps it over an app restart from the moment it accepts it, until the conversation it belongs to has read it.

## May import
- `electron/features/agents/lead-runs.cjs` (formats the single-line `[Agentrix] CI watch ...` completion notice via `ciWatchEndText`)

## Invariants
- Watches deduplicate by terminal and commit, cap concurrency at three per pane, and return already-finished commits without scheduling timers or waking the lead — prevents duplicate pollers and redundant wakeups — test: `tests/ci-watch.test.cjs` › "deduplicates by terminal and commit, caps at three per pane, and skips timers for already-finished commits"
- Polling runs serially with stepped backoff (15s, 30s, 60s) and unref'd timers, and reaches each terminal state with strictly one lead wakeup — prevents overlapping gh calls, event-loop pinning, and repeated wakeups — test: `tests/ci-watch.test.cjs` › "polls serially with stepped backoff and wakes the lead strictly once on completion, no_runs_found, error, and timeout"
- Cancellation, pane close, project close, and dispose clear timers and never wake the lead even when a poll is in flight — avoids stale wakeups after stop or teardown — test: `tests/ci-watch.test.cjs` › "cancel, terminal close, project close, and dispose clear timers and never wake the lead"

## Not ours
- Executing `git` or `gh` commands and writing CI checks to project memory — Memory (`electron/features/memory/git-ci-sync.cjs`)
- Authenticating lead control RPCs — Dispatch (`electron/features/agents/dispatch-control.cjs`, `electron/features/agents/dispatch-registration.cjs`)
- Delivering wakeup messages to native or terminal sessions — Native session host and Terminal events
- Exposing `watch_ci` and `cancel_ci_watch` MCP tools — Dispatch (`integration/role-tools.cjs`)
