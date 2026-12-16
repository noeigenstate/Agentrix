import fs from 'node:fs';
import path from 'node:path';
import { crc32Hex } from '../core/crc32.js';
import { CorruptionError } from '../core/errors.js';
import { isPlainObject } from '../core/validators.js';

export const SNAPSHOT_FILE = 'snapshot.json';
export const WAL_FILE = 'wal.log';
const tempPrefix = SNAPSHOT_FILE + '.tmp-';
let sequence = 0;

export function readSnapshot(dataDir) {
  let bytes;
  try {
    bytes = fs.readFileSync(path.join(dataDir, SNAPSHOT_FILE));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  let snapshot;
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    snapshot = JSON.parse(utf8.decode(bytes));
  } catch {
    throw new CorruptionError('Invalid snapshot JSON', { code: 'SNAPSHOT_CORRUPT' });
  }
  if (!isPlainObject(snapshot) || snapshot.schemaVersion !== 1
    || !Number.isSafeInteger(snapshot.lastLsn) || snapshot.lastLsn < 0 || !isPlainObject(snapshot.state)
    || typeof snapshot.checksum !== 'string' || !/^[0-9a-f]{8}$/.test(snapshot.checksum)) {
    throw new CorruptionError('Invalid snapshot fields', { code: 'SNAPSHOT_CORRUPT' });
  }
  const { lastLsn, checksum, state } = snapshot;
  if (checksum !== crc32Hex(JSON.stringify(state))) {
    throw new CorruptionError('Snapshot checksum mismatch', { code: 'SNAPSHOT_CHECKSUM_MISMATCH' });
  }
  return { lastLsn, state };
}

function replaceSnapshot(temp, target) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (error) {
      if (attempt >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

export function writeSnapshot(dataDir, { lastLsn, state }, { fsync = true } = {}) {
  const checksum = crc32Hex(JSON.stringify(state));
  const json = JSON.stringify({ schemaVersion: 1, lastLsn, checksum, state });
  const temp = path.join(dataDir, tempPrefix + process.pid + '-' + ++sequence);
  const fd = fs.openSync(temp, 'wx');
  try {
    try {
      fs.writeFileSync(fd, json);
      if (fsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    replaceSnapshot(temp, path.join(dataDir, SNAPSHOT_FILE));
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function removeStaleTemps(dataDir) {
  let entries;
  try {
    entries = fs.readdirSync(dataDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(tempPrefix)) continue;
    fs.unlinkSync(path.join(dataDir, entry.name));
    removed++;
  }
  return removed;
}
