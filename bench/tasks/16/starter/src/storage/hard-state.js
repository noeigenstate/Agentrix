import { ErrorCode, RaftKVError } from '../errors.js';
import { decodeJson, encodeJson } from '../util/encoding.js';

function validState(state) {
  return Number.isSafeInteger(state?.currentTerm) && state.currentTerm >= 0
    && (state.votedFor === null || typeof state.votedFor === 'string' || Number.isSafeInteger(state.votedFor));
}

export class HardStateStore {
  constructor(disk, relPath = 'hard-state.json') {
    this.disk = disk;
    this.relPath = relPath;
  }

  load() {
    const bytes = this.disk.readFile(this.relPath);
    if (!bytes) return { currentTerm: 0, votedFor: null };
    let state;
    try {
      state = decodeJson(bytes);
    } catch {
      throw new RaftKVError(ErrorCode.IO_ERROR, 'Unreadable hard state');
    }
    if (!validState(state)) throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid hard state');
    return state;
  }

  save(state, { sync = true } = {}) {
    if (!validState(state)) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid hard state');
    this.disk.writeFile(this.relPath, encodeJson(state), { sync });
  }
}
