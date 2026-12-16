export function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

// Only the public row fields leave the hub; replay counters and quarantine stay internal.
export function cloneRows(rows) {
  return rows.map(({ id, eventId, type, key, endpoint, body, status, attempts, dueAt, reason, failedAt }) => ({
    id, eventId, type, key, endpoint, body: clone(body), status, attempts, dueAt, reason, failedAt,
  }));
}
