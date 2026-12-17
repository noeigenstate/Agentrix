import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ErrorCode, RaftKVError } from '../errors.js';

export function diskPath(rel, prefix = false) {
  if (typeof rel !== 'string') throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a relative path');
  if (prefix && !rel) return '';
  const name = rel.replaceAll('\\', '/');
  const parts = name.split('/');
  if (prefix && name.endsWith('/')) parts.pop();
  for (const part of parts) {
    if (!part || /[. ]$|[:*?"<>|\x00-\x1f]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid disk path', { rel });
    }
  }
  return name;
}

export function checkLength(len) {
  if (!Number.isSafeInteger(len) || len < 0) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid byte count');
}

function update(fd, sync, operation) {
  try {
    operation?.(fd);
    if (sync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class FsDisk {
  #root;

  constructor(rootDir) {
    fs.mkdirSync(rootDir, { recursive: true });
    this.#root = fs.realpathSync.native(rootDir);
  }

  #checkedRoot() {
    if (fs.realpathSync.native(this.#root) !== this.#root) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Disk root was redirected');
    }
    return this.#root;
  }

  #path(rel) {
    let file = this.#checkedRoot();
    for (const part of diskPath(rel).split('/')) {
      file = path.join(file, part);
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Symlinks are not allowed on disk', { rel });
      }
    }
    return file;
  }

  namespace(prefix) {
    return new FsDisk(this.#path(prefix));
  }

  writeFile(rel, buf, { sync = true } = {}) {
    const file = this.#path(rel);
    const parent = path.dirname(file);
    fs.mkdirSync(parent, { recursive: true });
    const temp = path.join(parent, randomUUID() + '.tmp');
    const fd = fs.openSync(temp, 'wx');
    try {
      update(fd, sync, handle => fs.writeFileSync(handle, buf));
      fs.renameSync(temp, file);
    } catch (err) {
      fs.rmSync(temp, { force: true });
      throw err;
    }
  }

  appendFile(rel, buf, { sync = true } = {}) {
    const file = this.#path(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    update(fs.openSync(file, 'a'), sync, fd => fs.writeFileSync(fd, buf));
  }

  truncate(rel, len, { sync = true } = {}) {
    checkLength(len);
    update(fs.openSync(this.#path(rel), 'r+'), sync, fd => fs.ftruncateSync(fd, len));
  }

  readFile(rel) {
    try {
      return fs.readFileSync(this.#path(rel));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  exists(rel) {
    return fs.existsSync(this.#path(rel));
  }

  unlink(rel) {
    fs.rmSync(this.#path(rel), { force: true });
  }

  list(prefix = '') {
    const filter = diskPath(prefix, true);
    const files = [];
    function visit(dir, base) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = base + entry.name;
        if (entry.isDirectory()) visit(path.join(dir, entry.name), rel + '/');
        if (entry.isFile() && rel.startsWith(filter)) files.push(rel);
      }
    }
    visit(this.#checkedRoot(), '');
    return files.sort();
  }

  sync(rel) {
    const file = this.#path(rel);
    if (fs.existsSync(file)) update(fs.openSync(file, 'r+'), true);
  }
}
