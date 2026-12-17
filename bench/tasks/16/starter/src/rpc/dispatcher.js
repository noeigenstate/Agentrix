import { ErrorCode, RaftKVError } from '../errors.js';
import { PendingRequests, errorToPayload } from './pending-requests.js';
import { isRaftMessage, responseTypeOf } from './types.js';

const sequences = new WeakMap();

function nextSequence(transport, nodeId) {
  let byNode = sequences.get(transport);
  if (!byNode) sequences.set(transport, byNode = new Map());
  const seq = (byNode.get(nodeId) ?? 0) + 1;
  byNode.set(nodeId, seq);
  return seq;
}

export class RpcDispatcher {
  #pending = new PendingRequests();
  #closed = false;

  constructor({ nodeId, transport, handle, now }) {
    if (typeof nodeId !== 'string' || !nodeId || !transport || typeof handle !== 'function' || typeof now !== 'function') {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid dispatcher options');
    }
    this.nodeId = nodeId;
    this.transport = transport;
    this.handle = handle;
    this.now = now;
  }

  receive(msg) {
    if (this.#closed || !msg || typeof msg.type !== 'string') return;
    if (isRaftMessage(msg.type)) {
      this.handle(msg);
    } else if (msg.type.endsWith('Resp')) {
      this.#pending.resolve(msg);
    } else if (responseTypeOf(msg.type)) {
      this.#serve(msg);
    }
  }

  #serve(msg) {
    let result;
    try {
      result = this.handle(msg);
    } catch (err) {
      this.#reply(msg, errorToPayload(err));
      return;
    }
    if (result && typeof result.then === 'function') {
      result.then(payload => this.#reply(msg, payload), err => this.#reply(msg, errorToPayload(err)));
    } else {
      this.#reply(msg, result);
    }
  }

  #reply(req, payload) {
    if (this.#closed) return;
    const type = responseTypeOf(req.type);
    this.transport.send({ id: req.id, from: this.nodeId, to: req.from, groupId: req.groupId, type, payload: payload ?? {} });
  }

  async request(to, groupId, type, payload, timeoutTicks) {
    if (isRaftMessage(type) || !responseTypeOf(type) || !Number.isSafeInteger(timeoutTicks) || timeoutTicks < 0) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid application request');
    }
    if (this.#closed) throw new RaftKVError(ErrorCode.TIMEOUT, 'Dispatcher closed');
    const now = this.now();
    const id = `${this.nodeId}:${now}:${nextSequence(this.transport, this.nodeId)}`;
    const msg = { id, from: this.nodeId, to, groupId, type, payload };
    this.transport.send(msg);
    return this.#pending.add(msg, now + timeoutTicks);
  }

  tick() {
    this.#pending.expire(this.now());
  }

  close() {
    this.#closed = true;
    this.#pending.clear(new RaftKVError(ErrorCode.TIMEOUT, 'Dispatcher closed'));
  }
}
