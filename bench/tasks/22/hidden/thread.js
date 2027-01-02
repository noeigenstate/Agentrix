// One point in one thread; the service is imported here, by the point that needs it.
import { parentPort, workerData } from 'node:worker_threads';
import { points } from './points.js';
import { storyteller } from './kit.js';

const { title, seed, stories } = workerData;
const { file, factory, run } = points.find((point) => point.title === title);
try {
  const create = (await import(file))[factory];
  run({ create, stories: storyteller(title, seed, stories) });
  parentPort.postMessage({ problem: null });
} catch (error) {
  parentPort.postMessage({ problem: String(error?.stack ?? error) });
}
