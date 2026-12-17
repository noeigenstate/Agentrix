import { ErrorCode, RaftKVError } from '../errors.js';
import { decodeFrame, decodeJson, encodeFrame, encodeJson } from '../util/encoding.js';
import { isRpcType } from './types.js';

function invalid(message) {
  return new RaftKVError(ErrorCode.INVALID_ARGUMENT, message);
}

function isId(value) {
  return typeof value === 'string' && value.length > 0;
}

export function validateMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw invalid('Message must be an object');
  for (const field of ['id', 'from', 'to', 'groupId']) {
    if (!isId(msg[field])) throw invalid(`Message field ${field} must be a nonempty string`);
  }
  if (!isRpcType(msg.type)) throw invalid(`Unknown message type ${String(msg.type)}`);
  const { payload } = msg;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('Message payload must be an object');
  return { id: msg.id, from: msg.from, to: msg.to, groupId: msg.groupId, type: msg.type, payload };
}

export function encodeMessage(msg) {
  return encodeFrame(encodeJson(validateMessage(msg)));
}

export function decodeMessage(buf, offset = 0) {
  const frame = decodeFrame(buf, offset);
  if (!frame) return null;
  return { message: validateMessage(decodeJson(frame.payload)), nextOffset: frame.nextOffset };
}
