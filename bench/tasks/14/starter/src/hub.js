import { resolveClock } from './core/clock.js';
import { readOptions } from './core/config.js';
import { cloneRows } from './core/copy.js';
import { countStates } from './delivery/queue.js';
import { runRound } from './delivery/schedule.js';
import { stopHub } from './delivery/stop.js';
import { acceptBatch } from './intake/accept.js';
import { createStore } from './store/commit.js';

class Hub {
  constructor({ options, clock, store, state, send }) {
    this.options = options;
    this.clock = clock;
    this.store = store;
    this.state = state;
    this.send = send;
    this.active = 0;
    this.closed = false;
  }

  accept(raw, headers) {
    return acceptBatch(this, raw, headers);
  }

  runDue(options) {
    return runRound(this, options);
  }

  close(graceMs = 1000) {
    return stopHub(this, graceMs);
  }

  async list() {
    return cloneRows(this.state.jobs);
  }

  async stats() {
    return countStates(this.state.jobs);
  }
}

export async function openHub(params) {
  const options = readOptions(params);
  const clock = resolveClock(params.clock);
  const store = createStore({ dir: params.dir, writeBytes: params.writeBytes });
  const state = await store.load(options.endpoints, clock.now());
  return new Hub({ options, clock, store, state, send: params.send });
}
