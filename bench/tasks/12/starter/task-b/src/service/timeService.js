// Layer 2 — the rules for logging time, over the repo of layer 1.
// Contract: docs/interfaces.md, "2. 服务层".
//
// createTimeService(repo, { now }) → { logTime(input), listEntries(filter), deleteEntry(id), summary(range) },
// all synchronous; bad input throws ValidationError, a missing entry NotFoundError (src/errors.js).

export function createTimeService(repo, { now = () => new Date() } = {}) {
  throw new Error('not implemented: createTimeService');
}
