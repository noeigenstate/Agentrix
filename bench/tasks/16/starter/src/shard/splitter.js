import { ErrorCode, RaftKVError } from '../errors.js';

export class ShardSplitter {
  constructor({ host }) {
    this.host = host;
  }

  async splitShard(args) {
    throw new RaftKVError(ErrorCode.NOT_IMPLEMENTED, 'Online splitting is unavailable');
  }

  tick() {}
}
