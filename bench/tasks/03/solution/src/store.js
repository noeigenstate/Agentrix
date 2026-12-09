import fs from 'node:fs/promises';
import path from 'node:path';

const fileQueues = new Map();
let tmpSeq = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeLockKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function enqueueByPath(lockKey, operation) {
  const prev = fileQueues.get(lockKey) ?? Promise.resolve();
  const next = prev.then(operation);
  const tail = next.catch(() => {});
  fileQueues.set(lockKey, tail);
  tail.finally(() => {
    if (fileQueues.get(lockKey) === tail) {
      fileQueues.delete(lockKey);
    }
  });
  return next;
}

async function atomicRename(tmpPath, targetPath) {
  const retries = 5;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      await fs.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY');
      if (!transient || attempt === retries - 1) {
        throw err;
      }
      await sleep(10 * (attempt + 1));
    }
  }
}

export function createStore(filePath) {
  const lockKey = normalizeLockKey(filePath);

  async function readUnsafe() {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        nextId: Number.isInteger(parsed.nextId) ? parsed.nextId : 1,
        tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { nextId: 1, tickets: [] };
      }
      throw err;
    }
  }

  async function writeUnsafe(data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    tmpSeq += 1;
    const tmpPath = `${filePath}.${process.pid}.${tmpSeq}.tmp`;
    const serialized = JSON.stringify(data, null, 2);
    try {
      await fs.writeFile(tmpPath, serialized, 'utf8');
      await atomicRename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  function load() {
    return enqueueByPath(lockKey, () => readUnsafe());
  }

  function save(data) {
    return enqueueByPath(lockKey, () => writeUnsafe(data));
  }

  function transact(mutator) {
    return enqueueByPath(lockKey, async () => {
      const data = await readUnsafe();
      const result = await mutator(data);
      await writeUnsafe(data);
      return result;
    });
  }

  return { load, save, transact };
}
