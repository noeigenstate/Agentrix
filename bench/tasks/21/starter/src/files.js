// Saves a text beside its target and renames it over, so a failure leaves the old file whole.
import fsp from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);

// On Windows another program reading the target can refuse the rename for a moment.
async function replace(from, to) {
  for (let tries = 0; ; tries += 1) {
    try {
      return await fsp.rename(from, to);
    } catch (error) {
      if (tries >= 20 || !HELD.has(error.code)) throw error;
      await wait(50);
    }
  }
}

export async function saveText(file, text) {
  const beside = `${file}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(beside, text);
    await replace(beside, file);
  } catch (error) {
    await fsp.rm(beside, { force: true });
    throw error;
  }
}
