// Layer 1 — time entries kept in one JSON file.
// Contract: docs/interfaces.md, "1. 数据层".
//
// createEntryRepo(filePath) → { add(entry), get(id), list({ project, from, to }), remove(id) }, all synchronous.

export function createEntryRepo(filePath) {
  throw new Error('not implemented: createEntryRepo');
}
