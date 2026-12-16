import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail } from '../core/errors.js';

const STATE_FILE = 'state.json';

export function writeFileBytes(filePath, bytes) {
  return fs.writeFile(filePath, bytes);
}

export async function readStateFile(dir) {
  try {
    return await fs.readFile(path.join(dir, STATE_FILE));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return fail('STORAGE');
  }
}

// Writes the whole snapshot beside state.json and renames it over, so readers only ever see a complete file.
export async function replaceStateFile(dir, bytes, writeBytes) {
  const temp = path.join(dir, `${STATE_FILE}.${randomUUID()}.tmp`);
  try {
    await writeBytes(temp, bytes);
    await fs.rename(temp, path.join(dir, STATE_FILE));
  } catch {
    await fs.rm(temp, { force: true }).catch(() => {});
    fail('STORAGE');
  }
}
