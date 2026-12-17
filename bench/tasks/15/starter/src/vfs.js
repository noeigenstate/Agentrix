import fs from 'node:fs';
import path from 'node:path';

const { O_RDONLY, O_RDWR, O_CREAT, O_TRUNC } = fs.constants;
const modes = { r: O_RDONLY, rw: O_RDWR, rwc: O_RDWR | O_CREAT, rwct: O_RDWR | O_CREAT | O_TRUNC };

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'EINVAL' });
}

export function createNodeVfs(rootDir) {
  const root = path.resolve(rootDir);
  fs.mkdirSync(root, { recursive: true });

  function file(name) {
    if (typeof name !== 'string' || !name || name === '.' || name.includes('..') || /[/\\\0]/.test(name)) {
      invalid('Invalid file name');
    }
    return path.join(root, name);
  }

  return {
    open(name, mode) {
      if (typeof mode !== 'string' || !Object.hasOwn(modes, mode)) invalid('Invalid open mode');
      return fs.openSync(file(name), modes[mode]);
    },
    close: fs.closeSync,
    read: fs.readSync,
    write: fs.writeSync,
    sync: fs.fsyncSync,
    truncate: fs.ftruncateSync,
    size(fd) {
      return fs.fstatSync(fd).size;
    },
    exists(name) {
      return fs.statSync(file(name), { throwIfNoEntry: false }) !== undefined;
    },
    unlink(name) {
      fs.unlinkSync(file(name));
    },
    rename(oldName, newName) {
      fs.renameSync(file(oldName), file(newName));
    },
    syncDir() {
      let fd;
      try {
        fd = fs.openSync(root, 'r');
        fs.fsyncSync(fd);
      } catch (error) {
        if (process.platform !== 'win32' || !['EINVAL', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
    list() {
      return fs.readdirSync(root).sort();
    }
  };
}
