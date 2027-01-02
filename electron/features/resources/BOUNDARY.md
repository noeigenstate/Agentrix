# Boundary: System resources

Decides when Agentrix may start another child process, so a share of memory and CPU stays free for the owner's other programs.
Main creates the one budget and passes it on as `processBudget`; without it a module starts at once.
It also says when running background work leaves less than that share; it never stops, pauses or slows that work.
A lease covers one process from its start to its exit. Starts on an SSH server never ask.

## Owns
- `electron/features/resources/**`

## Interface
- `createProcessBudget` (`electron/features/resources/process-budget.cjs`) — acquire resolves with an idempotent release and tells `onReason` each change of what the start waits for (its place in the queue, its turn, memory, CPU); state, onChange, setFreeIdle and close. load answers the public state's `systemLoad` (a waiting model probe counts nowhere in `waiting`), and `onLoad` is called when its reason, its counts or a 5 % step of `freePercent` changes
- `registerRoleStarts` (`electron/features/resources/role-starts.cjs`) — a role helper asks for room over its control channel, and the project record is told when it asked, really began to wait, and got room or left; also releasesStart and lowerPriority

## May import
- `electron/features/memory/stage-marks.cjs` — `markStage`, which notes a wait in the project record without a wait or an error of its own.

## Invariants
- A start goes ahead only while a tenth of memory, of the Windows commit limit and of CPU stays free after it, and each start's estimate is held for 30 s so a batch does not pass at once — test: `tests/process-budget.test.cjs` › "a batch of eight passes only as far as its estimates fit"
- With too little memory idle conversations are freed first; then starts wait in order, each with its own times in the project record, and a cancelled wait is never marked as granted — test: `tests/stage-marks.test.cjs` › "a helper that leaves cancels its wait, and a start that takes another’s place keeps its own times"; test: `tests/process-budget.test.cjs` › "idle conversations are freed before anything waits"; test: `tests/process-budget.test.cjs` › "starts wait in order and a release lets the next one in"
- A conversation of the owner waits at most 8 s, and so does a model probe. Any start goes ahead after 60 s and says so when only the owner's conversations hold a lease, since nothing else could make room — test: `tests/process-budget.test.cjs` › "an owner start waits at most eight seconds"; test: `tests/process-budget.test.cjs` › "a lone start goes ahead after sixty seconds and says so"
- A failed reading starts as if there were no budget — test: `tests/process-budget.test.cjs` › "a failed reading starts at once"
- While background work runs, a reading about every 10 s frees idle conversations below the memory reserve and reports the load until 2 % above it is free again. A busy processor alone does neither — test: `tests/process-budget.test.cjs` › "a processor busy with running work frees no idle conversation and is no news until a start waits"; test: `tests/process-budget.test.cjs` › "background work that grows frees idle conversations and is reported"; test: `tests/process-budget.test.cjs` › "the report ends a little above the reserve"
- For 30 s after pressure or a start without room, background starts go one at a time, each until its estimate has settled; such a turn is no shortage: it frees nothing and is not in the load. With 30 % free again it ends at once — test: `tests/process-budget.test.cjs` › "after pressure background starts go one at a time"
- No timer runs while nothing waits and no background work runs, and close rejects every waiting start — test: `tests/process-budget.test.cjs` › "no timer runs at rest"; test: `tests/process-budget.test.cjs` › "close rejects what waits and every later start"
- Readings start no process and a short CPU spike does not read as a busy machine — test: `tests/system-readings.test.cjs` › "a short spike is averaged out and lasting load is not"

## Not ours
- Which conversations are idle and may be freed — native sessions
- Showing a waiting start and stopping it — the module that starts the process
