// A small in-memory implementation of the 12-method VFS contract (SPEC section 9). `hook(op, name)` runs before every
// changing or reading call and may throw; `maxRead`/`maxWrite` cap one call, as the "actual count" contract allows.
const fail = (code, message) => { throw Object.assign(new Error(`${code}: ${message}`), { code }); };

export class MemVfs {
  hook = null;
  maxRead = Infinity;
  maxWrite = Infinity;
  #live = new Map();
  #durable = new Map();
  #fds = new Map();
  #next = 3;

  #call(op, name) { this.hook?.(op, name); }
  #entry(fd) { return this.#fds.get(fd) ?? fail('EBADF', `descriptor ${fd}`); }

  open(name, mode) {
    if (typeof name !== 'string' || !name || name === '.' || name.includes('..') || /[/\\\0]/.test(name)) fail('EINVAL', 'name');
    if (!['r', 'rw', 'rwc', 'rwct'].includes(mode)) fail('EINVAL', 'mode');
    if (!this.#live.has(name)) {
      if (!mode.startsWith('rwc')) fail('ENOENT', name);
      this.#call('create', name);
      this.#live.set(name, { data: Buffer.alloc(0), synced: Buffer.alloc(0) });
    }
    const file = this.#live.get(name);
    if (mode === 'rwct') file.data = Buffer.alloc(0);
    this.#fds.set(this.#next, { file, name, writable: mode !== 'r' });
    return this.#next++;
  }
  close(fd) { this.#entry(fd); this.#fds.delete(fd); }
  read(fd, u8, offset, length, position) {
    const { file, name } = this.#entry(fd);
    this.#call('read', name);
    const count = Math.max(0, Math.min(length, this.maxRead, file.data.length - position));
    if (count) file.data.copy(u8, offset, position, position + count);
    return count;
  }
  write(fd, u8, offset, length, position) {
    const { file, name, writable } = this.#entry(fd);
    if (!writable) fail('EBADF', 'read-only descriptor');
    this.#call('write', name);
    const count = Math.min(length, this.maxWrite);
    if (position + count > file.data.length) file.data = Buffer.concat([file.data, Buffer.alloc(position + count - file.data.length)]);
    else file.data = Buffer.from(file.data);
    file.data.set(u8.subarray(offset, offset + count), position);
    return count;
  }
  sync(fd) { const { file, name } = this.#entry(fd); this.#call('sync', name); file.synced = Buffer.from(file.data); }
  truncate(fd, length) {
    const { file, name } = this.#entry(fd);
    this.#call('truncate', name);
    const next = Buffer.alloc(length);
    file.data.copy(next, 0, 0, Math.min(length, file.data.length));
    file.data = next;
  }
  size(fd) { return this.#entry(fd).file.data.length; }
  exists(name) { return this.#live.has(name); }
  unlink(name) { this.#call('unlink', name); if (!this.#live.delete(name)) fail('ENOENT', name); }
  rename(from, to) {
    this.#call('rename', from);
    const file = this.#live.get(from) ?? fail('ENOENT', from);
    this.#live.delete(from);
    this.#live.set(to, file);
  }
  syncDir() { this.#call('syncDir', ''); this.#durable = new Map(this.#live); }
  list() { return [...this.#live.keys()].sort(); }

  get openFds() { return this.#fds.size; }
  largest() { return this.list().reduce((a, b) => (this.#live.get(b).data.length > this.#live.get(a).data.length ? b : a)); }
  sizeOf(name) { return this.#live.get(name).data.length; }

  // What the next process finds: 'kill' keeps everything written, 'power' only what was synced.
  after(crash) {
    const next = new MemVfs();
    for (const [name, file] of crash === 'kill' ? this.#live : this.#durable) {
      const data = Buffer.from(crash === 'kill' ? file.data : file.synced);
      next.#live.set(name, { data, synced: Buffer.from(data) });
    }
    next.#durable = new Map(next.#live);
    return next;
  }
  flip(name, offset) {
    const file = this.#live.get(name);
    file.data = Buffer.from(file.data);
    file.data[offset] ^= 0x10;
    file.synced = Buffer.from(file.data);
  }
}
