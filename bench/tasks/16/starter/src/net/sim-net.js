import { ErrorCode, RaftKVError } from '../errors.js';
import { Transport } from './transport.js';

function invalid(message) {
  return new RaftKVError(ErrorCode.INVALID_ARGUMENT, message);
}

function isRate(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function isDelay(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function before(a, b) {
  return a.due < b.due || (a.due === b.due && a.seq < b.seq);
}

class MessageQueue {
  #heap = [];

  get size() {
    return this.#heap.length;
  }

  peek() {
    return this.#heap[0];
  }

  push(item) {
    const heap = this.#heap;
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i], heap[parent])) break;
      [heap[i], heap[parent]] = [heap[parent], heap[i]];
      i = parent;
    }
  }

  pop() {
    const heap = this.#heap;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length === 0) return top;
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let min = i;
      if (left < heap.length && before(heap[left], heap[min])) min = left;
      if (right < heap.length && before(heap[right], heap[min])) min = right;
      if (min === i) return top;
      [heap[i], heap[min]] = [heap[min], heap[i]];
      i = min;
    }
  }
}

export class SimNet extends Transport {
  #queue = new MessageQueue();
  #seq = 0;
  #hook = null;
  #blocked = new Set();
  #isolated = new Set();

  constructor({ clock, prng, dropRate = 0, duplicateRate = 0, minDelay = 1, maxDelay = 1 } = {}) {
    super();
    if (!clock || !prng) throw invalid('SimNet needs a clock and a prng');
    this.clock = clock;
    this.prng = prng;
    this.dropRate = 0;
    this.duplicateRate = 0;
    this.minDelay = 1;
    this.maxDelay = 1;
    this.configure({ dropRate, duplicateRate, minDelay, maxDelay });
  }

  configure(options = {}) {
    const next = {
      dropRate: options.dropRate ?? this.dropRate,
      duplicateRate: options.duplicateRate ?? this.duplicateRate,
      minDelay: options.minDelay ?? this.minDelay,
      maxDelay: options.maxDelay ?? this.maxDelay,
    };
    if (!isRate(next.dropRate) || !isRate(next.duplicateRate)) throw invalid('Rates must be within [0, 1]');
    if (!isDelay(next.minDelay) || !isDelay(next.maxDelay) || next.minDelay > next.maxDelay) {
      throw invalid('Delays must be integers with minDelay <= maxDelay');
    }
    Object.assign(this, next);
  }

  setHook(fn) {
    if (fn !== null && typeof fn !== 'function') throw invalid('Hook must be a function or null');
    this.#hook = fn;
  }

  setPeer() {}

  #hookResult(msg) {
    const result = this.#hook ? this.#hook(structuredClone(msg)) : undefined;
    if (result === undefined || result === null) return {};
    if (typeof result !== 'object') throw invalid('Hook must return an object or undefined');
    if (result.delay !== undefined && !isDelay(result.delay)) throw invalid('Hook delay must be a nonnegative integer');
    if (result.copies !== undefined && !isDelay(result.copies)) throw invalid('Hook copies must be a nonnegative integer');
    return result;
  }

  #delay(override) {
    if (override !== undefined) return Math.max(1, override);
    const delay = this.minDelay === this.maxDelay ? this.minDelay : this.prng.nextInt(this.minDelay, this.maxDelay + 1);
    return Math.max(1, delay);
  }

  send(msg) {
    if (!msg || typeof msg.from !== 'string' || typeof msg.to !== 'string') throw invalid('Message needs from and to');
    if (this.isBlocked(msg.from, msg.to)) return;
    const wire = JSON.stringify(msg);
    const hook = this.#hookResult(msg);
    const drop = hook.drop !== undefined ? Boolean(hook.drop) : this.dropRate > 0 && this.prng.chance(this.dropRate);
    if (drop) return;
    const duplicate = this.duplicateRate > 0 && hook.copies === undefined && this.prng.chance(this.duplicateRate);
    const copies = hook.copies ?? (duplicate ? 2 : 1);
    const now = this.clock.now();
    for (let i = 0; i < copies; i++) {
      this.#queue.push({ due: now + this.#delay(hook.delay), seq: ++this.#seq, wire });
    }
  }

  tick() {
    const now = this.clock.now();
    while (this.#queue.size && this.#queue.peek().due <= now) {
      const msg = JSON.parse(this.#queue.pop().wire);
      if (!this.isBlocked(msg.from, msg.to)) this.deliver(msg);
    }
  }

  pending() {
    return this.#queue.size;
  }

  isBlocked(from, to) {
    if (from === to) return false;
    return this.#isolated.has(from) || this.#isolated.has(to) || this.#blocked.has(JSON.stringify([from, to]));
  }

  block(from, to) {
    this.#blocked.add(JSON.stringify([from, to]));
  }

  partition(leftIds, rightIds) {
    for (const left of leftIds) {
      for (const right of rightIds) {
        this.block(left, right);
        this.block(right, left);
      }
    }
  }

  isolate(nodeId) {
    this.#isolated.add(nodeId);
  }

  heal() {
    this.#blocked.clear();
    this.#isolated.clear();
  }
}
