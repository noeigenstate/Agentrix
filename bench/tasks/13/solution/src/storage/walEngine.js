import fs from 'node:fs';
import path from 'node:path';
import { systemClock } from '../core/clock.js';
import { ConflictError, CorruptionError, InvalidStateError, ValidationError } from '../core/errors.js';
import { createMutex } from '../core/mutex.js';
import { removeStaleTemps, readSnapshot, WAL_FILE, writeSnapshot } from './snapshotStore.js';
import { decodeFrame, encodeFrame, validateOp } from './walCodec.js';

export function createInitialState() {
  return {
    counters: { run: 0, lse: 0, dlq: 0, tx: 0, hld: 0, tok: 0 },
    events: { lastEventId: 0, items: [] },
    tenants: {},
    tokens: {},
    billing: {
      accounts: {
        'SYS:CLEARING': { debit: 0, credit: 0 },
        'SYS:REVENUE': { debit: 0, credit: 0 },
      },
      txs: [],
      holds: {},
      idempotency: {},
    },
    dag: { workflows: {}, runs: {}, leases: {}, dlq: {}, runIdempotency: {} },
  };
}

const unchanged = Symbol('noChange');

export function noChange(value) {
  return { [unchanged]: true, value };
}

function replayFrame(reducers, state, { lsn, at, op, data }, offset) {
  const reducer = reducers.get(op);
  const details = { offset, lsn, op };
  if (!reducer) throw new CorruptionError('Unknown WAL operation', { code: 'WAL_UNKNOWN_OP', details });
  try {
    const result = reducer(state, data, { lsn, at, op });
    if (!result?.[unchanged]) return;
  } catch {
    // A rejected operation and a no-op are both invalid in a committed frame.
  }
  throw new CorruptionError('WAL replay failed', { code: 'WAL_REPLAY_FAILED', details });
}

function replay(wal, snapshotLsn, state, reducers, repairTail) {
  let previousLsn = 0;
  let replayedFrames = 0;
  let skippedFrames = 0;
  let offset = 0;
  while (offset < wal.length) {
    const decoded = decodeFrame(wal, offset);
    if (decoded.status !== 'ok') {
      const { reason, bytes } = decoded;
      const torn = decoded.status === 'truncated' || (reason === 'BAD_CRC' && offset + bytes === wal.length);
      if (torn && repairTail) break;
      const code = torn ? 'WAL_TORN_TAIL' : 'WAL_CORRUPT';
      throw new CorruptionError('Invalid WAL frame', { code, details: { offset, reason } });
    }

    const { lsn } = decoded.frame;
    const expected = previousLsn ? previousLsn + 1 : snapshotLsn + 1;
    if (previousLsn ? lsn !== expected : lsn > expected) {
      throw new CorruptionError('WAL sequence gap', { code: 'WAL_LSN_GAP', details: { offset, expected, actual: lsn } });
    }
    if (lsn <= snapshotLsn) {
      skippedFrames++;
    } else {
      replayFrame(reducers, state, decoded.frame, offset);
      replayedFrames++;
    }
    previousLsn = lsn;
    offset += decoded.bytes;
  }
  const lastLsn = Math.max(snapshotLsn, previousLsn);
  return { lastLsn, snapshotLsn, replayedFrames, skippedFrames, truncatedBytes: wal.length - offset };
}

function recover(dataDir, initialState, reducers, repairTail) {
  fs.mkdirSync(dataDir, { recursive: true });
  removeStaleTemps(dataDir);
  // Windows append handles cannot truncate the log during rollback or compaction.
  const fd = fs.openSync(path.join(dataDir, WAL_FILE), fs.constants.O_CREAT | fs.constants.O_RDWR);
  try {
    const snapshot = readSnapshot(dataDir);
    const state = snapshot?.state ?? initialState();
    const wal = fs.readFileSync(fd);
    const report = replay(wal, snapshot?.lastLsn ?? 0, state, reducers, repairTail);
    if (report.skippedFrames && !report.replayedFrames) fs.ftruncateSync(fd, 0);
    else if (report.truncatedBytes) fs.ftruncateSync(fd, wal.length - report.truncatedBytes);
    return { fd, state, report };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function append(fd, frame, fsync) {
  const bytes = encodeFrame(frame);
  const size = fs.fstatSync(fd).size;
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, size + offset);
      if (!written) throw new Error('Incomplete WAL write');
      offset += written;
    }
    if (fsync) fs.fsyncSync(fd);
  } catch (error) {
    fs.ftruncateSync(fd, size);
    throw error;
  }
}

function notify(listeners, frame) {
  for (const { listener } of [...listeners]) {
    try {
      listener(structuredClone(frame));
    } catch {
      // A listener cannot roll back a durable commit or block the next listener.
    }
  }
}

export function createWalEngine({ dataDir, clock = systemClock, fsync = true, initialState = createInitialState }) {
  const reducers = new Map();
  const listeners = new Set();
  const mutex = createMutex();
  let fd = null;
  let state = initialState();
  let lastLsn = 0;

  function requireClosed() {
    if (fd !== null) throw new InvalidStateError('Engine already open', { code: 'ENGINE_ALREADY_OPEN' });
  }

  function withOpenFile(action) {
    return mutex.runExclusive(() => {
      if (fd === null) throw new InvalidStateError('Engine not open', { code: 'ENGINE_NOT_OPEN' });
      return action();
    });
  }

  return {
    register(op, reducer) {
      validateOp(op);
      if (typeof reducer !== 'function') throw new ValidationError('Expected a reducer', { details: { field: 'reducer' } });
      requireClosed();
      if (reducers.has(op)) throw new ConflictError('Duplicate operation', { code: 'OP_ALREADY_REGISTERED' });
      reducers.set(op, reducer);
    },
    open({ repairTail = true } = {}) {
      return mutex.runExclusive(() => {
        requireClosed();
        const recovered = recover(dataDir, initialState, reducers, repairTail);
        fd = recovered.fd;
        state = recovered.state;
        lastLsn = recovered.report.lastLsn;
        return recovered.report;
      });
    },
    isOpen: () => fd !== null,
    commit(op, data) {
      return withOpenFile(() => {
        const reducer = reducers.get(op);
        if (!reducer) throw new ValidationError('Unknown operation', { code: 'UNKNOWN_OP', details: { field: 'op' } });
        const input = JSON.parse(JSON.stringify(data ?? null));
        const at = clock.now();
        const lsn = lastLsn + 1;
        const draft = structuredClone(state);
        const result = reducer(draft, structuredClone(input), { lsn, at, op });
        if (result?.[unchanged]) return { lsn: null, at, value: structuredClone(result.value) };
        const value = structuredClone(result);
        const frame = { lsn, at, op, data: input };
        append(fd, frame, fsync);
        state = draft;
        lastLsn = lsn;
        notify(listeners, frame);
        return { lsn, at, value };
      });
    },
    read: fn => structuredClone(fn(state)),
    getState: () => structuredClone(state),
    getLastLsn: () => lastLsn,
    onCommit(listener) {
      const subscription = { listener };
      listeners.add(subscription);
      return () => listeners.delete(subscription);
    },
    compact: () => withOpenFile(() => {
      writeSnapshot(dataDir, { lastLsn, state }, { fsync });
      fs.ftruncateSync(fd, 0);
      if (fsync) fs.fsyncSync(fd);
      return { lastLsn };
    }),
    close: () => mutex.runExclusive(() => {
      if (fd === null) return;
      fs.closeSync(fd);
      fd = null;
    }),
  };
}
