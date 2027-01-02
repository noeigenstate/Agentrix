// Cuts the waiting ops into batches the hub accepts. The readings of one visit stay in one batch whenever a batch can
// hold them, so that nobody at the office looks at half a visit.
import { byteLength } from '../util/text.js';
import { ENVELOPE_BYTES } from './limits.js';

// An op in a request: its JSON and the comma behind it.
export const sizeOf = op => byteLength(JSON.stringify(op)) + 1;

// Where the last visit of `batch` begins, if `op` goes on with it and something stands before it; else the batch's end.
function cutBefore(batch, op) {
  if (op.visit === null || batch.at(-1).visit !== op.visit) return batch.length;
  let cut = batch.length;
  while (cut > 0 && batch[cut - 1].visit === op.visit) cut -= 1;
  return cut || batch.length;
}

export function cutBatches(ops, { maxOps, maxBytes }) {
  const room = maxBytes - ENVELOPE_BYTES;
  const batches = [];
  let batch = [], bytes = 0;
  for (const op of ops) {
    const size = sizeOf(op);
    // Once more when the beginning of the visit and this op are too much together: then the visit has to be parted.
    while (batch.length && (batch.length === maxOps || bytes + size > room)) {
      const cut = cutBefore(batch, op);
      batches.push(batch.slice(0, cut));
      // The beginning of the visit moves on to the next batch.
      batch = batch.slice(cut);
      bytes = batch.reduce((sum, carried) => sum + sizeOf(carried), 0);
    }
    batch.push(op);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
