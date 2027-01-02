# Boundary: Schedules

Keeps the scheduled jobs of each lead conversation over a restart and an update of the app, and tells each of them when it is due.

## Owns
- `electron/features/schedules/**`

## Interface
- `createSchedules` (`electron/features/schedules/index.cjs`) — main's service: `request` answers the lead's tool for the bound conversation alone, `start` begins to look once the panes are restored, `hearStops` and `hearInput` wrap the native sessions and the input memory to know the owner's stops and next words, `hearTask` hears from the native host that work of the owner's goes to the manager of a split lead, `removeProject` and `dispose` end it. The jobs lie in one file per project in the folder it is given.
- `scheduleTool` (`electron/features/schedules/tool.cjs`) — the definition and the checks of the lead's `schedule` tool; it loads no other file, since it is carried beside the local helper.

## May import
- `electron/atomic-write.cjs` (writes a file whole or not at all)
- `electron/file-retry.cjs` (waits out a file another program holds)
- `electron/shared/positions.mjs` (the two positions of a split lead)

## Invariants
- All that is due for one conversation goes out in one notice, and only while it is idle — a running turn is not disturbed — test: `tests/schedules.test.cjs` › "several jobs due while the app is open come in one notice as soon as the conversation is idle"; test: `tests/schedules-wired.test.cjs` › "a notice the conversation refuses is not sent into a later turn"
- A job missed while the app was closed is told once, with when it was due and a warning to check what cannot be done twice, also where its last time came after the start — a release is not made again — test: `tests/schedules.test.cjs` › "one missed once or many times while the app was closed is told once, with when it was due"; test: `tests/schedules.test.cjs` › "one whose first missed time fell while the app was closed warns, though its last came after the start"
- That a notice goes out is on the disk before it does, and one whose delivery is open is told once more, as uncertain and under its first key; a job of a single time still open then is told a last time, at the next start or after the owner's next words — nothing is told twice as new, lost in silence or told in a loop — test: `tests/schedules.test.cjs` › "an app that ends between the record and the notice says it again as uncertain, a last time at the next start, and never again"; test: `tests/schedules.test.cjs` › "a job of a single time told twice unread comes a last time after the owner’s next words, once they are answered; a repeated one waits for its next time"; one that waits or came back is void once a job of it is removed or the owner stops, and what is still wanted is told anew; test: `tests/schedules.test.cjs` › "a notice that waits is void once one of its jobs is removed or the owner stops, and what is still wanted is told anew"; a job is settled only by a conversation that was told it, and where a split parts the jobs of an open notice, those that left the conversation it went to are told again under a key of their own; test: `tests/schedules.test.cjs` › "two jobs of one notice that a split parts are each over only once their own conversation has read them"; test: `tests/schedules.test.cjs` › "a notice read whole before the split settles all of its jobs, and one read after it none of the job that had left"
- A conversation the owner stopped hears nothing until the owner's next words, over a restart too, and its jobs wait over a join and a split until the owner's next words or task to whoever has them then; a waiting message sent now is no stop — a Stop holds — test: `tests/schedules.test.cjs` › "a conversation the owner stopped hears nothing until the owner writes, over a restart too"; test: `tests/schedules.test.cjs` › "a Stop holds the jobs over a join and a split, until the owner’s next words or task to whoever has them then"
- Times are local times worked out at each look, never kept as moments — a change of the clocks neither shifts nor repeats a job — test: `tests/schedules.test.cjs` › "a daily job keeps its local time and comes once a day over both changes of the clocks"; a clock set back and forward again repeats no time that was told, and one that was ahead silences no job for good; test: `tests/schedules.test.cjs` › "a clock set back by days and forward again repeats nothing that was told, and the jobs go on meanwhile"; test: `tests/schedules.test.cjs` › "a clock that ran far ahead and is set right does not silence a job"
- One unref'd timer serves all projects, and there is none without jobs — no quit, update or sleep waits for a job — test: `tests/schedules.test.cjs` › "a removed project takes its jobs and the one timer with it"
- A file that cannot be understood is kept beside the new one and the conversation is told — no job vanishes in silence — test: `tests/schedules.test.cjs` › "a damaged file is kept beside the new one, and the conversation is told"
- A lead reaches the jobs of its own conversation alone, as one lead or as either position, over its bound control connection — test: `tests/schedules-wired.test.cjs` › "one lead and each of two positions add, list and remove jobs of their own, and a due one reaches the conversation it belongs to"

## Not ours
- Delivering a notice, and knowing which ones were read — Native session host
- Authenticating a lead's request — Dispatch (`electron/features/agents/dispatch-control.cjs`, `electron/features/agents/dispatch-registration.cjs`)
- Listing the tool to a lead — Dispatch (`integration/role-tools.cjs`) and Team (`electron/features/team/letter-tools.cjs`)
