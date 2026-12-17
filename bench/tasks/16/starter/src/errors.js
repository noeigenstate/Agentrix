export const ErrorCode = Object.freeze({
  NOT_LEADER: 'NOT_LEADER',
  WRONG_GROUP: 'WRONG_GROUP',
  STALE_EPOCH: 'STALE_EPOCH',
  SHARD_MIGRATING: 'SHARD_MIGRATING',
  TXN_ABORTED: 'TXN_ABORTED',
  TXN_LOCKED: 'TXN_LOCKED',
  CONFIG_CHANGE_IN_PROGRESS: 'CONFIG_CHANGE_IN_PROGRESS',
  LEARNER_NOT_CAUGHT_UP: 'LEARNER_NOT_CAUGHT_UP',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  TIMEOUT: 'TIMEOUT',
  ALREADY_EXISTS: 'ALREADY_EXISTS',
  NOT_FOUND: 'NOT_FOUND',
  IO_ERROR: 'IO_ERROR',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED'
});

export class RaftKVError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'RaftKVError';
    this.code = code;
    this.meta = meta;
  }
}
