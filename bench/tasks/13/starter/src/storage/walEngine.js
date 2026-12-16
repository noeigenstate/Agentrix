// The write-ahead-log engine: registered reducers, serialized commits, crash recovery and compaction. Draft: nothing works yet.
import { systemClock } from '../core/clock.js';

export function createInitialState() {
  throw new Error('not implemented');
}

export function noChange(value) {
  throw new Error('not implemented');
}

export function createWalEngine({ dataDir, clock = systemClock, fsync = true, initialState = createInitialState }) {
  throw new Error('not implemented');
}
