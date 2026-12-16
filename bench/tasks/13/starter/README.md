# chronomesh

A multi-tenant asynchronous DAG job orchestrator in plain Node (20+), with no dependencies. Every change is written to a
CRC-checked write-ahead log before it takes effect, so the system recovers from a crash; money is kept as integer micros
in a double-entry ledger; tokens are HMAC-SHA256 signed; the API speaks JSON over HTTP and streams events with SSE.

- `src/core/` errors, the injectable clock and timers, CRC-32, the async mutex and input validators
- `src/storage/` the WAL frame codec, snapshots and the WAL engine (commit, recovery, compaction)
- `src/events/` domain events persisted with each commit and live subscriptions
- `src/security/` signed tokens, roles and permissions, and per-tenant rate limits
- `src/billing/` accounts and the ledger (top-ups, holds, settlements, reversals)
- `src/dag/` workflow graphs, the run scheduler, node leases with fencing, and the worker pool
- `src/ops/` the system integrity check
- `src/http/` the router, SSE streams and the `/v1` HTTP server
- `src/app.js` wires everything for one data folder; `src/cli/main.js` and `bin/chronomesh.js` are the command line

The full interface contract is in `docs/contracts.md`.

```sh
npm test
CHRONOMESH_DATA_DIR=./data CHRONOMESH_KEYS=k1=change-me-0123456789 node bin/chronomesh.js tenant list
```
