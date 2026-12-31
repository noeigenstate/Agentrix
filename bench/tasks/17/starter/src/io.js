// The four file operations that change a data folder. Each resolves once the bytes are on the disk.
import fsp from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function put(file, flags, change) {
  const handle = await fsp.open(file, flags);
  try {
    await change(handle);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export const defaultIo = {
  append: (file, bytes) => put(file, 'a', (handle) => handle.appendFile(bytes)),
  write: (file, bytes) => put(file, 'w', (handle) => handle.writeFile(bytes)),

  // On Windows another program reading the target can refuse the rename for a moment.
  async rename(from, to) {
    for (let tries = 0; ; tries += 1) {
      try {
        return await fsp.rename(from, to);
      } catch (error) {
        if (tries >= 20 || !HELD.has(error.code)) throw error;
        await wait(50);
      }
    }
  },

  // A file that does not exist already has length 0.
  async truncate(file, length) {
    try {
      await put(file, 'r+', (handle) => handle.truncate(length));
    } catch (error) {
      if (error.code !== 'ENOENT' || length !== 0) throw error;
    }
  },
};
