const SILENCE_MS = 5 * 60_000;
// How long background work alone, a server left running for one, accounts for a silence.
const BACKGROUND_SILENCE_MS = 30 * 60_000;
const START_MS = 60_000;
const END_RECORD_MS = 15_000;

function memberStuck(runId, { startedAt, confirmedAt, lastMessageAt, turnEndedAt, processExitedAt, commandRunning,
  backgroundRunning, awaitingOwner, workerAlive, restartedAt = 0, ended = false }, now) {
  if (ended) return undefined;
  const stoppedAt = Math.max(turnEndedAt ?? 0, processExitedAt ?? 0);
  const since = (reason, at, timeout) => at != null && now - Math.max(at, restartedAt) >= timeout
    ? { runId, reason, since: Math.max(at, restartedAt) } : undefined;
  if (confirmedAt == null) {
    return since('start_failed', processExitedAt ?? startedAt, processExitedAt != null && !restartedAt ? 0 : START_MS);
  }
  // A process still there keeps what outlasts its turn: a command, a question to the owner, or for a time background work.
  if (processExitedAt == null) {
    if (stoppedAt && (commandRunning === true || awaitingOwner === true)) return;
    if (backgroundRunning === true && commandRunning === false && awaitingOwner !== true) {
      const found = workerAlive === true && since('silent', lastMessageAt, BACKGROUND_SILENCE_MS);
      return found ? { ...found, background: true } : undefined;
    }
  }
  if (stoppedAt) return since('not_ending', stoppedAt, END_RECORD_MS);
  if (workerAlive === true && commandRunning === false && awaitingOwner !== true) return since('silent', lastMessageAt, SILENCE_MS);
}

module.exports = { memberStuck, SILENCE_MS, BACKGROUND_SILENCE_MS, START_MS, END_RECORD_MS };
