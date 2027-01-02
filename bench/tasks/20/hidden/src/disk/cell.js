// A file that holds one value and is always replaced as a whole.
import { TidewellError } from '../errors.js';
import { openLine, sealLine } from '../util/checksum.js';

// The stored value, null when there is no file; a file that is not whole is DAMAGED.
export function readCell(disk, name) {
  const text = disk.read(name);
  if (text === null) return null;
  const value = openLine(text.replace(/\n$/, ''));
  if (value === undefined) throw new TidewellError('DAMAGED', `${name} does not pass its checksum`, { file: name });
  return value;
}

export const writeCell = (disk, name, value) => disk.write(name, `${sealLine(value)}\n`);
