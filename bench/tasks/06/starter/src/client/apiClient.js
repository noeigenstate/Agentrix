// Layer 4 — the client of the HTTP interface of layer 3.
// Contract: docs/interfaces.md, "4. 客户端".
//
// createClient(baseUrl, { fetch }) → { logTime(input), listEntries(filter), deleteEntry(id), summary(range) },
// each returning a Promise; failures throw ApiError(status, message) (src/errors.js).

export function createClient(baseUrl, { fetch = globalThis.fetch } = {}) {
  throw new Error('not implemented: createClient');
}
