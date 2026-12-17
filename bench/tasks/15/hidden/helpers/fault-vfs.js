// In-memory VFS with the 12-method synchronous contract plus crash, fault and corruption controls for hidden tests.
// Each file is an inode with live bytes and its last synced bytes; the live namespace (staged) and the durable
// namespace map names to inodes, so unsynced content, unlinks, renames and new files are lost separately on crash.
const OPEN_MODES = new Set(['r', 'rw', 'rwc', 'rwct']);
const FAULT_OPS = new Set(['write', 'sync', 'read', 'rename', 'syncDir']);
const COUNTER_KEYS = ['readBytes', 'writeBytes', 'readCalls', 'writeCalls', 'syncCalls', 'syncDirCalls',
  'openCalls', 'renameCalls', 'unlinkCalls'];
const TEAR_SPAN = 512;

function vfsError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function checkName(name) {
  const bad = typeof name !== 'string' || name === '' || /[/\\]/.test(name) || name.includes('..');
  if (bad) throw vfsError('EINVAL', `invalid file name ${JSON.stringify(name)}`);
}

function checkCount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw vfsError('EINVAL', `${label} must be a non-negative integer`);
}

function checkRange(u8, offset, length, position) {
  if (!(u8 instanceof Uint8Array)) throw vfsError('EINVAL', 'buffer must be a Uint8Array');
  checkCount(offset, 'offset');
  checkCount(length, 'length');
  checkCount(position, 'position');
  if (offset + length > u8.length) throw vfsError('EINVAL', 'offset + length exceeds the buffer');
}

function zeroCounters() {
  return Object.fromEntries(COUNTER_KEYS.map(key => [key, 0]));
}

function makeInode(content) {
  const bytes = Buffer.from(content);
  return { bytes, length: bytes.length, synced: Buffer.from(bytes) };
}

const contentOf = inode => inode.bytes.subarray(0, inode.length);

// Grows capacity geometrically so appends stay linear; bytes past `length` may be stale and are zeroed on use.
function resize(inode, length) {
  if (length > inode.bytes.length) {
    const next = Buffer.alloc(Math.max(length, inode.bytes.length * 2, 4096));
    inode.bytes.copy(next, 0, 0, inode.length);
    inode.bytes = next;
  }
  if (length > inode.length) inode.bytes.fill(0, inode.length, length);
  inode.length = length;
}

function writeAt(inode, bytes, position) {
  if (position + bytes.length > inode.length) resize(inode, position + bytes.length);
  inode.bytes.set(bytes, position);
}

function tear(bytes, tearLastWrite) {
  if (!tearLastWrite) return bytes;
  const keepBytes = tearLastWrite.keepBytes ?? bytes.length;
  checkCount(keepBytes, 'keepBytes');
  if (keepBytes > bytes.length) throw vfsError('EINVAL', `keepBytes ${keepBytes} exceeds the write of ${bytes.length}`);
  const out = Buffer.from(bytes.subarray(0, keepBytes));
  if (tearLastWrite.corruptTail512) {
    for (let i = Math.max(0, out.length - TEAR_SPAN); i < out.length; i += 1) out[i] ^= 0xff;
  }
  return out;
}

class FaultVfs {
  #staged = new Map();
  #durableDir = new Map();
  #fds = new Map();
  #nextFd = 3;
  #unsynced = [];
  #faults = [];
  #counts = zeroCounters();
  #lastFaultSnap = null;

  constructor(initialFiles) {
    for (const [name, content] of Object.entries(initialFiles)) {
      checkName(name);
      const inode = makeInode(content);
      this.#staged.set(name, inode);
      this.#durableDir.set(name, inode);
    }
  }

  get durable() {
    return new Map([...this.#durableDir].map(([name, inode]) => [name, Buffer.from(inode.synced)]));
  }

  get staged() {
    return new Map([...this.#staged].map(([name, inode]) => [name, Buffer.from(contentOf(inode))]));
  }

  #entry(fd, needWrite) {
    const entry = this.#fds.get(fd);
    if (!entry || (needWrite && !entry.writable)) throw vfsError('EBADF', `bad file descriptor ${fd}`);
    return entry;
  }

  #trip(op) {
    let fired = null;
    for (const fault of this.#faults) {
      if (fault.onOp === op && fault.remaining-- === 0) fired ??= fault;
    }
    this.#faults = this.#faults.filter(fault => fault.remaining >= 0);
    if (fired) {
      this.#lastFaultSnap = this.snapshotDurable();
      throw vfsError(fired.code, `injected fault on ${op}`);
    }
  }

  open(name, mode) {
    checkName(name);
    if (!OPEN_MODES.has(mode)) throw vfsError('EINVAL', `invalid open mode ${JSON.stringify(mode)}`);
    this.#counts.openCalls += 1;
    let inode = this.#staged.get(name);
    if (!inode) {
      if (mode === 'r' || mode === 'rw') throw vfsError('ENOENT', `no such file ${name}`);
      inode = makeInode(Buffer.alloc(0));
      this.#staged.set(name, inode);
    } else if (mode === 'rwct') {
      inode.length = 0;
    }
    const fd = this.#nextFd;
    this.#nextFd += 1;
    this.#fds.set(fd, { inode, writable: mode !== 'r' });
    return fd;
  }

  close(fd) {
    this.#entry(fd, false);
    this.#fds.delete(fd);
  }

  read(fd, u8, offset, length, position) {
    const { inode } = this.#entry(fd, false);
    checkRange(u8, offset, length, position);
    this.#counts.readCalls += 1;
    this.#trip('read');
    const count = Math.max(0, Math.min(length, inode.length - position));
    if (count > 0) inode.bytes.copy(u8, offset, position, position + count);
    this.#counts.readBytes += count;
    return count;
  }

  write(fd, u8, offset, length, position) {
    const { inode } = this.#entry(fd, true);
    checkRange(u8, offset, length, position);
    this.#counts.writeCalls += 1;
    this.#trip('write');
    const bytes = Buffer.from(u8.subarray(offset, offset + length));
    writeAt(inode, bytes, position);
    this.#unsynced.push({ inode, position, bytes });
    this.#counts.writeBytes += length;
    return length;
  }

  sync(fd) {
    const { inode } = this.#entry(fd, false);
    this.#counts.syncCalls += 1;
    this.#trip('sync');
    inode.synced = Buffer.from(contentOf(inode));
    this.#unsynced = [];
  }

  truncate(fd, length) {
    const { inode } = this.#entry(fd, true);
    checkCount(length, 'length');
    resize(inode, length);
  }

  size(fd) {
    return this.#entry(fd, false).inode.length;
  }

  exists(name) {
    checkName(name);
    return this.#staged.has(name);
  }

  unlink(name) {
    checkName(name);
    this.#counts.unlinkCalls += 1;
    if (!this.#staged.delete(name)) throw vfsError('ENOENT', `no such file ${name}`);
  }

  rename(oldName, newName) {
    checkName(oldName);
    checkName(newName);
    this.#counts.renameCalls += 1;
    this.#trip('rename');
    const inode = this.#staged.get(oldName);
    if (!inode) throw vfsError('ENOENT', `no such file ${oldName}`);
    this.#staged.delete(oldName);
    this.#staged.set(newName, inode);
  }

  syncDir() {
    this.#counts.syncDirCalls += 1;
    this.#trip('syncDir');
    this.#durableDir = new Map(this.#staged);
    this.#unsynced = [];
  }

  list() {
    return [...this.#staged.keys()].sort();
  }

  counters() {
    return { ...this.#counts };
  }

  resetCounters() {
    this.#counts = zeroCounters();
  }

  totalBytes() {
    let total = 0;
    for (const inode of this.#staged.values()) total += inode.length;
    return total;
  }

  injectFault({ onOp, afterCalls = 0, code = 'EIO' } = {}) {
    if (!FAULT_OPS.has(onOp)) throw new TypeError(`unknown fault op ${JSON.stringify(onOp)}`);
    checkCount(afterCalls, 'afterCalls');
    this.#faults.push({ onOp, remaining: afterCalls, code });
  }

  clearFaults() {
    this.#faults = [];
  }

  lastFaultSnapshot() {
    return this.#lastFaultSnap;
  }

  // Writes since the last sync/syncDir, oldest first; `name` is the current live name or null once unlinked.
  recordUnsyncedWrites() {
    const names = new Map([...this.#staged].map(([name, inode]) => [inode, name]));
    return this.#unsynced.map(({ inode, position, bytes }) => ({ name: names.get(inode) ?? null, position, length: bytes.length }));
  }

  crash({ keepUnsyncedPrefix = 0, tearLastWrite = null } = {}) {
    checkCount(keepUnsyncedPrefix, 'keepUnsyncedPrefix');
    if (keepUnsyncedPrefix > this.#unsynced.length) {
      throw vfsError('EINVAL', `only ${this.#unsynced.length} unsynced writes, asked to keep ${keepUnsyncedPrefix}`);
    }
    const reachable = new Set(this.#durableDir.values());
    const replay = this.#unsynced.slice(0, keepUnsyncedPrefix).filter(write => reachable.has(write.inode));
    for (const inode of reachable) Object.assign(inode, { bytes: Buffer.from(inode.synced), length: inode.synced.length });
    replay.forEach((write, index) => {
      writeAt(write.inode, index === replay.length - 1 ? tear(write.bytes, tearLastWrite) : write.bytes, write.position);
    });
    for (const inode of reachable) inode.synced = Buffer.from(contentOf(inode));
    this.#fds.clear();
    this.#staged = new Map(this.#durableDir);
    this.#unsynced = [];
  }

  // Flips every bit of one byte in both the live and the durable copy, as on-disk damage would.
  corruptByte(name, offset) {
    const inode = this.#staged.get(name);
    if (!inode) throw vfsError('ENOENT', `no such file ${name}`);
    checkCount(offset, 'offset');
    if (offset >= inode.length) throw vfsError('EINVAL', `offset ${offset} is past the end of ${name}`);
    inode.bytes[offset] ^= 0xff;
    if (offset < inode.synced.length) inode.synced[offset] ^= 0xff;
  }

  largestFile() {
    let best = null;
    for (const name of this.list()) {
      if (best === null || this.#staged.get(name).length > this.#staged.get(best).length) best = name;
    }
    return best;
  }

  // Captures the durable files and the pending unsynced writes, so one crash point can be replayed many ways.
  snapshotDurable() {
    const names = new Map([...this.#durableDir].map(([name, inode]) => [inode, name]));
    return {
      files: new Map([...this.#durableDir].map(([name, inode]) => [name, Buffer.from(inode.synced)])),
      unsynced: this.#unsynced.map(({ inode, position, bytes }) => ({ name: names.get(inode) ?? null, position, bytes: Buffer.from(bytes) })),
    };
  }

  // Closes every fd and restores the snapshot; call crash() next to choose which pending writes survive.
  restoreDurable(snap) {
    const dir = new Map([...snap.files].map(([name, content]) => [name, makeInode(content)]));
    this.#fds.clear();
    this.#durableDir = dir;
    this.#staged = new Map(dir);
    this.#unsynced = snap.unsynced.map(({ name, position, bytes }) => ({ inode: dir.get(name) ?? null, position, bytes: Buffer.from(bytes) }));
  }

  openFdCount() {
    return this.#fds.size;
  }
}

export function createFaultVfs(initialFiles = {}) {
  return new FaultVfs(initialFiles);
}
