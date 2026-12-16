// snapshot.json with its checksum, written atomically next to wal.log. Draft: nothing works yet.

export const SNAPSHOT_FILE = 'snapshot.json';
export const WAL_FILE = 'wal.log';

export function readSnapshot(dataDir) {
  throw new Error('not implemented');
}

export function writeSnapshot(dataDir, { lastLsn, state }, { fsync = true } = {}) {
  throw new Error('not implemented');
}

export function removeStaleTemps(dataDir) {
  throw new Error('not implemented');
}
