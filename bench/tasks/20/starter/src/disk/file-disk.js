// The same five operations on a real folder. Names use forward slashes; `list` gives them back the same way.
import fs from 'node:fs';
import path from 'node:path';
import { invalid } from '../errors.js';

const NAME = /^[a-z0-9][a-z0-9.-]*(\/[a-z0-9][a-z0-9.-]*)*$/;
const RETRY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRY_MS = 1000;

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Virus scanners and backup tools hold a new file for a moment; renaming over it then fails on Windows.
function renameOver(from, to) {
  const until = Date.now() + RETRY_MS;
  for (;;) {
    try { return fs.renameSync(from, to); } catch (error) {
      if (!RETRY.has(error.code) || Date.now() > until) throw error;
      pause(20);
    }
  }
}

function writeThrough(file, flags, text) {
  const fd = fs.openSync(file, flags);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

export function createFileDisk(root) {
  const base = path.resolve(root);
  const locate = name => {
    if (!NAME.test(name)) throw invalid(`not a file name: ${name}`);
    return path.join(base, ...name.split('/'));
  };
  const prepared = name => {
    const file = locate(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return file;
  };

  return {
    read(name) {
      try { return fs.readFileSync(locate(name), 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    write(name, text) {
      const file = prepared(name), beside = `${file}.new`;
      writeThrough(beside, 'w', text);
      renameOver(beside, file);
    },
    append(name, text) { writeThrough(prepared(name), 'a', text); },
    remove(name) { fs.rmSync(locate(name), { force: true }); },
    list(prefix) {
      if (!fs.existsSync(base)) return [];
      return fs.readdirSync(base, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && !entry.name.endsWith('.new'))
        .map(entry => path.relative(base, path.join(entry.parentPath ?? entry.path, entry.name)).replaceAll('\\', '/'))
        .filter(name => name.startsWith(prefix))
        .sort();
    },
  };
}
