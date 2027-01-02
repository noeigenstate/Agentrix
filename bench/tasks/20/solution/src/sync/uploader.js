// Sends what waits in the outbox. Nothing leaves the outbox before the hub's receipt is here, and a batch whose receipt got
// lost is sent again under its key, by which the hub knows it, also in another session.
import { isCode } from '../errors.js';
import { cutBatches } from './batcher.js';

export function createUploader({ notebookId, outbox, tray, inFlight, resumePoint, ask, limits, report = () => {} }) {
  // Sends one range; false when the hub refused it for good and it was put aside.
  async function deliver({ from, to }, ops) {
    try {
      const receipt = await ask(session =>
        ({ type: 'deliver', session, notebook: notebookId, key: `${notebookId}:${from}-${to}`, from, to, ops }));
      report('receipt', { range: `${from}-${to}`, seqs: `${receipt.firstSeq}-${receipt.lastSeq}`, repeated: receipt.repeated });
      outbox.confirm(to);
      resumePoint.ownDelivery(receipt);
      return true;
    } catch (error) {
      if (!isCode(error, 'TOO_LARGE', 'BAD_REQUEST')) throw error;
      report('refused', { range: `${from}-${to}`, reason: error.code, ops: ops.length });
      tray.put(ops, error.code);
      outbox.confirm(to);
      return false;
    }
  }

  return {
    // Delivers everything that waits now and returns how many ops the hub took.
    async push() {
      let delivered = 0;
      for (;;) {
        if (!inFlight.current()) {
          const pending = outbox.pending();
          if (!pending.length) return delivered;
          inFlight.plan(cutBatches(pending, limits));
        }
        const range = inFlight.current();
        const ops = outbox.range(range.from, range.to);
        // No ops: the receipt had come, and power went before the range was crossed off.
        if (ops.length && await deliver(range, ops)) delivered += ops.length;
        inFlight.advance();
      }
    },
  };
}
