# depotflow

A warehouse inventory and fulfilment system in plain Node (20+), with no dependencies. Data lives as JSON files in one
folder; every date and time is UTC.

- `src/core/` validators, the error classes and the inventory model (statuses and allowed transitions)
- `src/store/` the JSON file store
- `src/services/` catalog, inbound, allocation, orders, transfers, returns and stocktakes
- `src/workflows/` fulfilment (allocate, pick and pack, ship) and analytics (expiry sweep, replenishment, tracing)
- `src/ops/` integrity check, export, import and migration of version 1 exports
- `src/app.js` wires everything for one data folder; `src/cli/main.js` and `bin/depotflow.js` are the command line

```sh
npm test
DEPOTFLOW_DATA_DIR=./data node bin/depotflow.js sku list
```
