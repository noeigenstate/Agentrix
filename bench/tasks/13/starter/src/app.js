// Every chronomesh service for one data folder. Draft: nothing works yet.
import { systemClock, systemTimers } from './core/clock.js';

export async function createChronoMeshApp({ dataDir, masterKeys, activeKid, clock = systemClock, timers = systemTimers, defaults = {} }) {
  throw new Error('not implemented');
}
