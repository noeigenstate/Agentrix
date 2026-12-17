import { ErrorCode, RaftKVError } from '../errors.js';

export function createPrng(seed) {
  if (!Number.isSafeInteger(seed)) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected an integer seed');
  }
  let state = seed >>> 0;

  function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 0x100000000;
  }

  function nextInt(min, maxExclusive) {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(maxExclusive) || min >= maxExclusive) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a nonempty integer range');
    }
    return min + Math.floor(next() * (maxExclusive - min));
  }

  function pick(arr) {
    if (!Array.isArray(arr) || !arr.length) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a nonempty array');
    }
    return arr[nextInt(0, arr.length)];
  }

  function chance(p) {
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a probability in [0, 1]');
    }
    return next() < p;
  }

  return { next, nextInt, pick, chance };
}
