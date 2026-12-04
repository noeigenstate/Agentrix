const SILENCE_MS = 5 * 60_000;
const START_MS = 60_000;
const END_RECORD_MS = 15_000;

function memberStuck(runId, { startedAt, confirmedAt, lastMessageAt, turnEndedAt, processExitedAt, commandRunning,
  workerAlive, restartedAt = 0, ended = false }, now) {
  if (ended) return undefined;
  const stoppedAt = Math.max(turnEndedAt ?? 0, processExitedAt ?? 0);
  const since = (reason, at, timeout) => at != null && now - Math.max(at, restartedAt) >= timeout
    ? { runId, reason, since: Math.max(at, restartedAt) } : undefined;
  if (confirmedAt == null) {
    return since('start_failed', processExitedAt ?? startedAt, processExitedAt != null && !restartedAt ? 0 : START_MS);
  }
  if (stoppedAt) return since('not_ending', stoppedAt, END_RECORD_MS);
  if (workerAlive === true && commandRunning === false) return since('silent', lastMessageAt, SILENCE_MS);
}

module.exports = { memberStuck, SILENCE_MS, START_MS, END_RECORD_MS };
