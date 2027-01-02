// Takes out of the sealed segments what no reader needs any more: amendments of which every field has been amended again.
// A record stays, it says where a reading belongs. A withdrawal stays too, and with it all the rest that still counts: a
// notebook that has been away for weeks has the reading and must hear that it was withdrawn.
import { isLater } from '../clock/stamps.js';

const slot = (op, field) => `${op.reading}|${field}`;

export function compact(log) {
  const sealed = log.sealed();
  // For each field of each reading the entry that decides it: the one with the latest stamp, which need not be the last
  // one in the log. What was changed on Saturday without a connection is logged on Monday.
  const deciding = new Map();
  for (const { seq, op } of sealed.flatMap(segment => segment.entries)) {
    for (const field of Object.keys(op.fields ?? {})) {
      if (isLater(op.stamp, deciding.get(slot(op, field))?.stamp)) deciding.set(slot(op, field), { seq, stamp: op.stamp });
    }
  }
  const wanted = ({ seq, op }) =>
    op.type !== 'amend' || Object.keys(op.fields).some(field => deciding.get(slot(op, field)).seq === seq);
  return sealed.reduce((dropped, segment) => dropped + segment.keep(wanted), 0);
}
