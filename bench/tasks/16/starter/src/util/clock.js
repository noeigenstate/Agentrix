import { ErrorCode, RaftKVError } from '../errors.js';

export class SimClock {
  #time = 0;

  constructor(start = 0) {
    this.advance(start);
  }

  now() {
    return this.#time;
  }

  advance(n = 1) {
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(this.#time + n)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid clock advance');
    }
    this.#time += n;
    return this.#time;
  }
}

export class RealClock {
  now() {
    return Date.now();
  }
}
