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

export async function writeStateFile(dir, bytes, writeBytes) {
  await writeBytes(path.join(dir, STATE_FILE), bytes);
}
