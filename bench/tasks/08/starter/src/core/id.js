// Record ids look like `BK-0001`: a prefix and a number that only grows.
export function formatId(prefix, number) {
  return `${prefix}-${String(number).padStart(4, '0')}`;
}

export function parseIdNumber(id) {
  const match = typeof id === 'string' ? /^[A-Z]+-(\d+)$/.exec(id) : null;
  return match ? Number(match[1]) : null;
}

export function compareIds(a, b) {
  return (parseIdNumber(a) ?? 0) - (parseIdNumber(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
}

// Sort order for records that carry `createdAt` (UTC ISO text): oldest first, then by id.
export function byCreatedAtThenId(a, b) {
  return (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) || compareIds(a.id, b.id);
}
