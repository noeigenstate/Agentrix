import { RelayError } from '../core/errors.js';
import { readStateFile, writeFileBytes, writeStateFile } from './file.js';
import { decodeState, encodeState } from './snapshot.js';

export function createStore({ dir, writeBytes = writeFileBytes }) {
  let last = Promise.resolve();

  async function write(state) {
    const pending = writeStateFile(dir, encodeState(state), writeBytes);
    last = pending.catch(() => {});
    try {
      await pending;
    } catch {
      throw new RelayError('STORAGE');
    }
  }

  async function load(endpoints, now) {
    const bytes = await readStateFile(dir);
    if (bytes === null) return { jobs: [], nonces: [] };
    const { state, upgraded } = decodeState(bytes, endpoints, now);
    if (upgraded) await write(state);
    return state;
  }

  return { load, write, idle: () => last };
}
