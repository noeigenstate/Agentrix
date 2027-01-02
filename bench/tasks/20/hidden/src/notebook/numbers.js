// Numbers for everything a notebook makes: readings, amendments, visits. They are taken from blocks, and a block is put
// down as used before its first number is given out. After a start the rest of the block is left unused: nothing on the
// device tells which of its numbers are already known elsewhere, since delivered ops leave the outbox.
import { readCell, writeCell } from '../disk/cell.js';

const FILE = 'numbers.json';
export const BLOCK = 50;

export function openNumbers(disk, { block = BLOCK } = {}) {
  let reserved = readCell(disk, FILE)?.reserved ?? 0;
  let next = reserved + 1;

  return {
    take() {
      if (next > reserved) {
        writeCell(disk, FILE, { reserved: next + block - 1 });
        reserved = next + block - 1;
      }
      next += 1;
      return next - 1;
    },
  };
}
