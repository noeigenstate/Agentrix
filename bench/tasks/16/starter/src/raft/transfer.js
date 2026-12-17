import { ErrorCode, RaftKVError } from '../errors.js';

export function transferLeadership(node, targetNodeId, timeoutTicks) {
  return Promise.reject(new RaftKVError(ErrorCode.NOT_IMPLEMENTED, 'Leadership transfer is unavailable'));
}

export function tickTransfer(node) {}

export function handleTimeoutNow(node, msg) {}
