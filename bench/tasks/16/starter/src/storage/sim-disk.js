import { ErrorCode, RaftKVError } from '../errors.js';
import { checkLength, diskPath } from './disk.js';

export class SimDisk {
  #prefix = '';
  #state = {
    durable: new Map(),
    staged: new Map(),
    stats: { writes: 0, appends: 0, syncs: 0 },
  };

  namespace(prefix) {
    const view = new SimDisk();
    view.#state = this.#state;
    view.#prefix = this.#prefix + diskPath(prefix) + '/';
    return view;
  }

  #get(key) {
    return this.#state.staged.get(key) ?? this.#state.durable.get(key);
  }

  #stage(key, buf, sync) {
    this.#state.staged.set(key, buf);
    if (sync) this.#flush(key);
  }

  #flush(key) {
    const { staged, durable } = this.#state;
    if (!staged.has(key)) return;
    durable.set(key, staged.get(key));
    staged.delete(key);
    this.#state.stats.syncs++;
  }

  writeFile(rel, buf, { sync = true } = {}) {
    this.#stage(this.#prefix + diskPath(rel), Buffer.from(buf), sync);
    this.#state.stats.writes++;
  }

  appendFile(rel, buf, { sync = true } = {}) {
    const key = this.#prefix + diskPath(rel);
    const prev = this.#get(key);
    this.#stage(key, prev ? Buffer.concat([prev, buf]) : Buffer.from(buf), sync);
    this.#state.stats.appends++;
  }

  truncate(rel, len, { sync = true } = {}) {
    checkLength(len);
    const key = this.#prefix + diskPath(rel);
    const prev = this.#get(key);
    if (!prev) throw new RaftKVError(ErrorCode.IO_ERROR, 'Missing file', { rel });
    const next = Buffer.alloc(len);
    prev.copy(next);
    this.#stage(key, next, sync);
    this.#state.stats.writes++;
  }

  readFile(rel) {
    const buf = this.#get(this.#prefix + diskPath(rel));
    return buf ? Buffer.from(buf) : null;
  }

  exists(rel) {
    return this.#get(this.#prefix + diskPath(rel)) !== undefined;
  }

  unlink(rel) {
    const key = this.#prefix + diskPath(rel);
    this.#state.staged.delete(key);
    this.#state.durable.delete(key);
  }

  list(prefix = '') {
    const filter = this.#prefix + diskPath(prefix, true);
    const { staged, durable } = this.#state;
    const keys = new Set([...staged.keys(), ...durable.keys()]);
    return [...keys].filter(key => key.startsWith(filter)).map(key => key.slice(this.#prefix.length)).sort();
  }

  sync(rel) {
    if (rel !== undefined) return this.#flush(this.#prefix + diskPath(rel));
    for (const key of this.#state.staged.keys()) {
      if (key.startsWith(this.#prefix)) this.#flush(key);
    }
  }

  crash({ dropUnsynced = true, corruptTail } = {}) {
    const { staged, durable } = this.#state;
    const key = corruptTail && this.#prefix + diskPath(corruptTail.path);
    if (corruptTail) checkLength(corruptTail.bytes);
    if (dropUnsynced) staged.clear();
    if (!key) return;
    const target = staged.has(key) ? staged : durable;
    const buf = target.get(key);
    if (buf) target.set(key, buf.subarray(0, Math.max(0, buf.length - corruptTail.bytes)));
  }

  stats() {
    return { ...this.#state.stats };
  }
}
