import { readStateFile, replaceStateFile, writeFileBytes } from './file.js';
import { decodeState, emptyState, encodeState } from './snapshot.js';

// Callers serialise commits (hub.enqueueCommit) and adopt the new state only after commit resolves.
export function createStore({ dir, writeBytes = writeFileBytes }) {
  let saved = null;

  async function commit(nextState) {
    const bytes = encodeState(nextState);
    if (saved !== null && bytes.equals(saved)) return;
    await replaceStateFile(dir, bytes, writeBytes);
    saved = bytes;
  }

  async function load(endpoints, now) {
    const bytes = await readStateFile(dir);
    if (bytes === null) {
      const state = emptyState();
      saved = encodeState(state);
      return state;
    }
    const { state, upgraded } = decodeState(bytes, endpoints, now);
    if (upgraded) await commit(state);
    else saved = encodeState(state);
    return state;
  }

  return { load, commit };
}
