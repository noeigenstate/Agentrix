# Boundary: Lab engine

Runs Virtual Lab experiments on macOS and Windows: takes tasks from its sources (the project's own past changes, and the oss and aa providers behind `sources/contract.cjs`), runs each source as one lane
and each approach in its own sandboxed workspace through the dispatch helper, grades it by the source's own tests and, when the provider asks, a blind review, and owns the lab window, its IPC and dedicated preload. Unknown measurements stay null.
Orchestrated briefs launch their workers directly. Phase times come from authenticated meter events for work inside the orchestrated run.
The lead and blind review are measured in overall usage. Phase time uses active time or elapsed time for ended workers with timing evidence.
The dispatch migration takes status from the helper's `--events jsonl` stream. See `tests/wire-format.test.cjs`
for the event envelope and `tests/self-format-guard.test.cjs` for the remaining text readers.
The private executor loads the helper and its declared runtime files unchanged. It injects the authenticated meter,
which selects the file credential store for any Codex a run starts; no run gets the owner's Codex login. Windows relay diagnostics validate versioned fields
before rendering the same bounded CI log lines.
Main injects `processBudget`: each run and each reference test holds one lease from start to end, and a waiting run shows it in `activeModel`.
The guardian and all it starts run below normal priority. See `tests/lab-resource-wait.test.cjs`.

## Owns
- `electron/features/lab/**`

## Interface
- `createLab` (`electron/features/lab/index.cjs`) — injected main-process composition: the lab window, its IPC and the experiment engine; open, sync and dispose
- `assertProvider` (`electron/features/lab/sources/contract.cjs`) — the task-source contract providers meet: its typedefs, LAB_SOURCES, LAB_ARMS, TASK_ID and taskKey

## May import
- `electron/shared/claude-background.cjs` (current launch policy for each Lab run)
- `electron/i18n.cjs`
- `electron/shared/ipc.cjs`
- `electron/features/dashboard/cost.cjs`
- `electron/features/dashboard/records-routing.cjs`
- `electron/features/dashboard/prices.json`
- `electron/features/lab-oss/index.cjs`
- `electron/features/lab-aa/index.cjs`
- `electron/features/agents/dispatch-events.cjs` (dispatch stdout event envelopes)
- `src/shared/lab-types.ts`

## Invariants
- Lab IPC requires the exact main frame and page, only the main window may open the lab, and the lab preload exposes exactly LabBridge — other pages cannot start or read experiments and the lab page gets no other main-process power — test: `tests/lab-engine-window.test.cjs` › "lab IPC requires the exact main frame and page and only the main window may open it"; test: `tests/lab-engine-window.test.cjs` › "lab preload exposes exactly LabBridge and removes event listeners without exposing IPC events". The window shows at its page's first paint, never before it (Windows would fill it with the system's own dark or light), its zoom is set as the page arrives, and the end of the load takes no focus — opening answers at once without a flash; a load that ends before that paint waits for a frame, at most a second, and a window just shown stays see-through until its first frame is on the screen — test: `tests/fps-windows.test.cjs` › "the lab whose load ends before its first paint is not shown until a frame of its page is there"; test: `tests/lab-engine-window.test.cjs` › "the lab is shown at its first paint, before its page has loaded, and the end of the load takes no focus"
- Experiments operate on isolated snapshots and measure worker phases through the lab meter — test: `tests/lab-engine.test.cjs` › "history samples only source changes with executable Node tests and profiles modules without exposing a diff" — test: `tests/lab-engine-sources.test.cjs` › "the history provider conforms and restores its real Node tests over an isolated Git snapshot" — test: `tests/lab-engine-sources.test.cjs` › "an orchestrated run times its phases from metered workers when the sandbox has no journal.jsonl"
- Main rebuilds every selected task, rejects unsupported or duplicate sources, forged ids and more than 600 runs, and fetches then rebuilds tasks and validates every source's references before any model starts; an AA key is stored encrypted, travels only in the AA request header and never enters an experiment or returned data, and downloads are hash-checked, size-bounded and redirect-restricted — the page cannot point a run at arbitrary code or files and no secret or unpinned file reaches a run — test: `tests/lab-engine-sources.test.cjs` › "all source references finish before models start and lanes overlap with stable per-lane order"; test: `tests/lab-engine-sources.test.cjs` › "throwing describe becomes unavailable and forged ids, duplicate sources and over 600 runs are rejected"; test: `tests/lab-engine-sources.test.cjs` › "AA keys use encrypted storage, never enter experiments, clear correctly and fail closed without encryption"; test: `tests/lab-engine-sources.test.cjs` › "downloads verify hashes atomically, restrict every redirect and enforce size limits"
- Each source owns its grader and score: a task passes only when all its tests pass in a strict majority of repeats, a test that cannot run is an error, never a pass, and scores of different sources are never merged — the lab must not invent success — test: `tests/lab-engine.test.cjs` › "pass rule needs all hidden tests in a strict majority and never counts a tie or zero tests"; test: `tests/lab-engine.test.cjs` › "grading treats failed assertions as failed tests and unavailable or incomplete tests as errors"
- Source budget slices sum to the experiment budget and never rebalance; insufficient funds stop that lane before its next run without rejecting the start, and unknown real cost stays null while the estimate is reserved — spending is bounded and never made up — test: `tests/lab-engine-sources.test.cjs` › "budget slices follow source estimates, sum to the budget and never rebalance"; test: `tests/lab-engine-sources.test.cjs` › "an insufficient single-source budget persists a stopped experiment without rejecting start"
- Model code runs only inside a sandbox session that is offline by default, and only a preparation call that asks for it opens the network; on Windows each admission rechecks the real host permissions, a refused or failed preparation starts no worker, and the one elevated step is a fixed operation with no task argument — a run cannot reach the network or protected files by accident — test: `tests/lab-session.test.cjs` › "execute defaults to offline for every call and never retains a preparation allowance"; test: `tests/lab-sandbox-win32.test.cjs` › "prepared hosts are verified on every admission without requesting elevation"; test: `tests/lab-sandbox-win32.test.cjs` › "UAC refusal and unsuccessful preparation fail closed without repeated prompts". The owner's Codex home stays closed to a run and its login is never linked or copied into one (Codex refuses a linked auth.json on refresh and locks refresh per home), so a Codex approach is refused before any worker starts — test: `tests/lab-engine-auth.test.cjs` › "the Lab never links or copies the owner's Codex login and a Codex approach starts no worker"
- Container commands reach a task's container only through the run's broker (one capability per run, bounded in size, time and concurrency, cancelled when the run closes) and models never get Docker access; stop and timeouts end every descendant worker (on Windows the whole Job) and every container of the run before the workspace is removed, and a broker that ignores cancellation blocks that cleanup — a model cannot touch another container, and no worker or container keeps running or writing after a stop — test: `tests/lab-session.test.cjs` › "a broker capability belongs to one run and is rejected by another run"; test: `tests/lab-session.test.cjs` › "a handler that refuses cancellation cannot cause live workspace cleanup"; test: `tests/lab-engine-sources.test.cjs` › "Docker uses pinned images without mounts, bounds exec, preserves task exits and removes only owned containers"; test: `tests/lab-engine-sources.test.cjs` › "background startup cleanup reaps a persisted run container without needing a live session"; test: `tests/lab-engine.test.cjs` › "the guardian closes its process group and detached descendants when the app IPC disconnects"; test: `tests/lab-sandbox-win32.test.cjs` › "Windows Job Objects reap detached descendants whose environment markers were erased"
- Experiments still running at startup are marked stopped, and store ids cannot leave userData — a crash cannot resume spending or escape the data folder — test: `tests/lab-engine.test.cjs` › "persisted running experiments are stopped on reload and store ids cannot escape userData"

## Not ours
- The lab page and the Windows/Linux menu entry — Lab window page (`src/features/lab`)
- The contract between page and engine — `src/shared/lab-types.ts` (changed only through the lead)
- Dispatch admission, provider execution and authenticated reporting — Dispatch (`integration/dispatch.cjs`); Lab owns its session-bound detach/wait/stop RPC and keeps the authenticated meter attached
- Run records, public prices and cost estimates — Dashboard records (`electron/features/dashboard`)
- The oss and aa task sources — Lab oss source (`electron/features/lab-oss`), Lab aa source (`electron/features/lab-aa`)
