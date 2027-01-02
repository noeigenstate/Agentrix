// Takes deliveries. A delivery is logged once: when its key is known, the first receipt is given again and nothing else
// happens.
import { checkOp } from '../domain/ops.js';
import { TidewellError, isCode } from '../errors.js';
import { requireCount, requireText } from '../util/guard.js';

const MAX_KEY = 120;

function checkDelivery({ key, from, to, ops }, notebook) {
  requireText(key, 'key', { min: 1, max: MAX_KEY });
  requireCount(from, 'from', { min: 1 });
  requireCount(to, 'to', { min: from });
  if (!Array.isArray(ops) || !ops.length) throw new TidewellError('BAD_REQUEST', 'a delivery has at least one op');
  let before = from - 1;
  for (const op of ops) {
    checkOp(op);
    if (op.notebook !== notebook) throw new TidewellError('BAD_REQUEST', `op of ${op.notebook} delivered by ${notebook}`);
    if (op.number <= before || op.number > to) throw new TidewellError('BAD_REQUEST', `op ${op.number} out of order`);
    before = op.number;
  }
}

export function createIntake({ log, receipts, table, sheets, now, report = () => {} }) {
  return {
    deliver(message, notebook) {
      try { checkDelivery(message, notebook); } catch (error) {
        throw isCode(error, 'INVALID') ? new TidewellError('BAD_REQUEST', error.message) : error;
      }
      const { key, ops } = message;
      const known = receipts.find(key);
      if (known) {
        report('repeated', { notebook, key, seqs: `${known.firstSeq}-${known.lastSeq}` });
        return { ...known, repeated: true };
      }
      const receipt = log.append({ key, notebook, at: now(), ops });
      receipts.add(key, receipt);
      for (const entry of log.entriesAfter(receipt.firstSeq - 1)) {
        table.apply(entry.op);
        sheets.post(entry);
      }
      sheets.markThrough(receipt.lastSeq);
      report('delivery', { notebook, key, ops: ops.length, seqs: `${receipt.firstSeq}-${receipt.lastSeq}` });
      return { ...receipt, repeated: false };
    },
  };
}
