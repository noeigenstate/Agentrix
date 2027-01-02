// The receipts of all deliveries, by key. They come out of the log itself, so a receipt exists exactly when its delivery
// is logged.
const receiptOf = ({ first, last }) => ({ firstSeq: first, lastSeq: last });

export function createReceipts(log) {
  const byKey = new Map(log.deliveries().map(line => [line.key, receiptOf(line)]));
  return {
    find: key => byKey.get(key) ?? null,
    add(key, receipt) { byKey.set(key, receipt); },
    size: () => byKey.size,
  };
}
