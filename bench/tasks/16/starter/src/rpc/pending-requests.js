import { ErrorCode, RaftKVError } from '../errors.js';
import { responseTypeOf } from './types.js';

export function errorFromPayload(payload) {
  const error = payload?.error;
  if (!error || typeof error !== 'object') return null;
  const code = typeof error.code === 'string' ? error.code : ErrorCode.IO_ERROR;
  const meta = error.meta && typeof error.meta === 'object' ? error.meta : {};
  return new RaftKVError(code, String(error.message ?? code), meta);
}

export function errorToPayload(err) {
  const known = err instanceof RaftKVError || (err && Object.hasOwn(ErrorCode, err.code ?? ''));
  const code = known ? err.code : ErrorCode.IO_ERROR;
  const meta = known && err.meta && typeof err.meta === 'object' ? err.meta : {};
  return { error: { code, message: String(err?.message ?? code), meta } };
}

export class PendingRequests {
  #entries = new Map();

  get size() {
    return this.#entries.size;
  }

  add(msg, deadline) {
    const responseType = responseTypeOf(msg?.type);
    if (!responseType || !Number.isSafeInteger(deadline) || this.#entries.has(msg.id)) {
      return Promise.reject(new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid or duplicate pending request'));
    }
    return new Promise((resolve, reject) => {
      this.#entries.set(msg.id, { from: msg.from, to: msg.to, groupId: msg.groupId, responseType, deadline, resolve, reject });
    });
  }

  resolve(response) {
    const entry = this.#entries.get(response?.id);
    if (!entry || entry.to !== response.from || entry.from !== response.to) return false;
    if (entry.groupId !== response.groupId || entry.responseType !== response.type) return false;
    this.#entries.delete(response.id);
    const error = errorFromPayload(response.payload);
    if (error) entry.reject(error);
    else entry.resolve(response.payload);
    return true;
  }

  expire(now) {
    for (const [id, entry] of [...this.#entries]) {
      if (now < entry.deadline) continue;
      this.#entries.delete(id);
      entry.reject(new RaftKVError(ErrorCode.TIMEOUT, 'Request timed out'));
    }
  }

  clear(error) {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    for (const entry of entries) entry.reject(error);
  }
}
