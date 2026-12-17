import { ErrorCode, RaftKVError } from '../errors.js';

export class Transport {
  #receivers = new Map();

  register(nodeId, receive) {
    if (typeof nodeId !== 'string' || !nodeId || typeof receive !== 'function') {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transport receiver');
    }
    this.#receivers.set(nodeId, receive);
  }

  unregister(nodeId) {
    this.#receivers.delete(nodeId);
  }

  deliver(msg) {
    const receive = this.#receivers.get(msg?.to);
    if (!receive) return false;
    receive(msg);
    return true;
  }

  send() {
    throw new RaftKVError(ErrorCode.NOT_IMPLEMENTED, 'Transport.send is not implemented');
  }

  setPeer() {
    throw new RaftKVError(ErrorCode.NOT_IMPLEMENTED, 'Transport.setPeer is not implemented');
  }
}
