import { ErrorCode, RaftKVError } from '../errors.js';

export class ShardMigrator {
  constructor({ host }) {
    this.host = host;
  }

  async receive(groupId, payload) {
    throw new RaftKVError(ErrorCode.NOT_IMPLEMENTED, 'Shard migration is unavailable');
  }
}
