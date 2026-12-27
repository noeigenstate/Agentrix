const MINUTE = 60_000, POLL = 15_000;
const timestamp = value => Number.isFinite(value) && value >= 0;
const validWait = wait => typeof wait?.id === 'string' && wait.id && timestamp(wait.startedAt)
  && Number.isFinite(wait.minutes) && wait.minutes > 0 && (wait.endedAt === null || timestamp(wait.endedAt) && wait.endedAt >= wait.startedAt);
const live = entry => entry.active && !entry.call.done && !entry.call.reviewed;

const closedKey = (runId, id) => ({ id: `role-wait:${runId}:closed:${id}`, kind: 'system', closedFor: runId });

// The in-memory end wins immediately, including over a rollback while the journal was unwritable.
function saveClosed(entry, deps) {
  for (const id of entry.unsaved) {
    try {
      if (deps.markRoleNotice?.(entry.terminalId, closedKey(entry.runId, id)) === false) return;
      entry.unsaved.delete(id);
    } catch (error) { deps.report?.(error); return; }
  }
}

// A missing file reads as []. Give a lost list or a clock rollback one poll to recover.
// A replacement list can omit earlier waits, so compare only registrations it still contains.
function rememberWaits(entry, waits, at, deps) {
  if (!Array.isArray(waits) || !waits.every(validWait)) return;
  // A closed wait cannot reopen, even if a missing file is later replaced with a pre-close snapshot.
  const current = new Map(waits.map(row => [row.id, entry.closed.get(row.id) ?? { ...row }]));
  if (current.size !== waits.length) return;
  let uncertain = !current.size && entry.waits.size > 0;
  for (const row of current.values()) {
    const previous = entry.waits.get(row.id);
    if (row.startedAt > at || row.endedAt > at || previous && (row.startedAt !== previous.startedAt || row.minutes !== previous.minutes)) {
      current.delete(row.id);
      uncertain = true;
      continue;
    }
    if (entry.closed.has(row.id)) continue;
    const { id, startedAt, minutes, endedAt } = row;
    // After a restart the pane journal can disprove a stale open registration, but cannot supply its exact end time.
    if (endedAt === null) {
      if (deps.hasRoleNotice?.(entry.terminalId, closedKey(entry.runId, id))) current.delete(id);
      continue;
    }
    entry.closed.set(id, { id, startedAt, minutes, endedAt });
    entry.unsaved.add(id);
  }
  saveClosed(entry, deps);
  if (uncertain && !entry.waitsPaused) { entry.waitsPaused = true; return; }
  entry.waitsPaused = uncertain;
  entry.waits = current;
  return [...current.values()];
}

// Charge the gaps between waits. Moving the cursor only forward counts nested and overlapping waits once.
function workingTime(start, at, waits) {
  let cursor = start, worked = 0;
  for (const wait of [...waits].sort((a, b) => a.startedAt - b.startedAt)) {
    if (wait.startedAt > at) break;
    worked += Math.max(0, wait.startedAt - cursor);
    cursor = Math.max(cursor, wait.endedAt ?? at);
  }
  return worked + Math.max(0, at - cursor);
}

// Judge command timing by whether a command is running (commandAt or run/check act), not by display classification alone.
function commandStart(step) {
  if (step.status !== 'running' || step.endedAt != null) return null;
  if (timestamp(step.commandAt)) return step.commandAt;
  if ((step.act === 'run' || step.act === 'check') && timestamp(step.at)) return step.at;
  return null;
}

function updateCommands(entry, steps, removed = [], saved = false) {
  for (const step of steps) {
    if (!step?.id || saved && entry.observed.has(step.id)) continue;
    entry.observed?.add(step.id);
    const start = commandStart(step);
    if (start !== null) {
      entry.commands.set(step.id, timestamp(step.commandAt) ? start : Math.min(start, entry.commands.get(step.id) ?? Infinity));
    } else entry.commands.delete(step.id);
  }
  for (const id of Array.isArray(removed) ? removed : []) {
    if (typeof id !== 'string' || !id) continue;
    entry.observed?.add(id);
    entry.commands.delete(id);
  }
}

// Recovery replays the signed start, but acknowledged step frames have been removed. A newer live update always wins.
async function restoreCommands(entry, deps) {
  const { terminalId, project, runId, cwd } = entry;
  await deps.settleRoleDelivery?.(terminalId, runId);
  if (!live(entry)) return;
  const result = await deps.readRunView(project, runId, cwd);
  if (!result || result.available === false) return;
  const view = result.view;
  if (view?.runId === runId && view.endedAt != null) return 'ended';
  if (view?.runId === runId && Array.isArray(view.steps)) updateCommands(entry, view.steps, [], true);
  entry.observed = null;
}

async function deliver(entry, deps, id, text, { toRole, expired } = {}) {
  const { terminalId, project, runId } = entry;
  const key = `role-wait:${runId}:${id}`, notice = { id: key, kind: 'system' };
  const stale = () => !live(entry) || expired?.() === true;
  if (stale()) return;
  if (deps.hasRoleNotice?.(terminalId, notice)) { entry.sent.add(id); return; }
  entry.sending.add(id);
  try {
    const result = toRole
      ? await deps.remindRole(terminalId, `dispatch:${runId}`, `[Agentrix] ${text}.`)
      : await deps.wakeLead(terminalId, project, { key, text: `[Agentrix] Role wait ${runId}: ${text}.`, expired: stale });
    if (result?.status === 'rejected') return;
    entry.sent.add(id);
    // The native host journals lead inputs itself. A journal failure cannot undo an accepted input.
    if (toRole && live(entry)) deps.markRoleNotice?.(terminalId, notice);
  } finally { entry.sending.delete(id); }
}

async function readSize(wait, deps) {
  if (!wait.log) return null;
  try {
    const size = await deps.fileSize(wait.log);
    return Number.isSafeInteger(size) && size >= 0 ? size : null;
  } catch { return null; }
}

async function waitFacts(entry, wait, deps) {
  let alive;
  if (Number.isSafeInteger(wait.pid) && wait.pid > 0) {
    try { alive = await deps.processAlive(wait.pid); } catch { /* Unavailable is not evidence of exit. */ }
  }
  const process = alive === true ? 'process is running' : alive === false ? 'process is no longer running' : 'process status unknown';
  const before = entry.sizes.get(wait.id), size = await readSize(wait, deps);
  const growth = before == null || size == null ? 'output growth unknown' : size > before ? 'output grew' : 'output did not grow';
  return `wait ${wait.id} exceeded 1.5 times its ${wait.minutes}-minute estimate, ${process}, ${growth}`;
}

async function checkTimers(entry, deps, receipt, waits, at, now) {
  let next = at + POLL;
  const sendingOrSent = id => entry.sending.has(id) || entry.sent.has(id);
  const due = (id, deadline, text, options) => {
    if (deadline > at) { next = Math.min(next, deadline); return; }
    if (!sendingOrSent(id)) void deliver(entry, deps, id, text, options).catch(error => deps.report?.(error));
  };
  // A queued notice can outlive its command or the wait it describes. Check the latest registrations again at delivery.
  const covered = start => {
    for (const wait of entry.waits.values()) if (wait.endedAt === null || wait.endedAt > start) return true;
    return false;
  };
  for (const [id, start] of entry.commands) {
    // The wait file has no command IDs. Registration before launch and registration mid-command both cover the overlap.
    if (covered(start)) continue;
    due('worker:' + id, start + 5 * MINUTE, 'A command has run for at least 5 minutes without a registered wait. Register it with long_wait or narrow the scope', { toRole: true });
    const noticeId = 'command:' + id;
    due(noticeId, start + 10 * MINUTE, 'a command has run for at least 10 minutes without a registered wait', {
      expired: () => {
        const current = entry.commands.get(id);
        const gone = current === undefined || now() < current + 10 * MINUTE || covered(current);
        if (gone && deps.hasRoleNotice && !deps.hasRoleNotice(entry.terminalId, { id: `role-wait:${entry.runId}:${noticeId}`, kind: 'system' })) {
          entry.sent.delete(noticeId);
        }
        return gone;
      },
    });
  }
  const start = receipt.startedAt ?? entry.call.startedAt;
  if (entry.fresh && timestamp(start)) {
    const left = 10 * MINUTE - workingTime(start, at, waits);
    if (left <= 0) {
      due('review:role', at, 'You have run for 10 minutes excluding registered waits. Hand back what you found now with finish_role. List in risks each risk your brief names that you did not check, and anything else unchecked in unverified', { toRole: true });
      due('review', at, 'the review role has run for 10 minutes excluding registered waits');
    }
    else if (!waits.some(wait => wait.endedAt === null)) next = Math.min(next, at + left);
  }
  for (const wait of waits) {
    const id = 'wait:' + wait.id;
    if (wait.endedAt !== null || sendingOrSent(id) || !live(entry)) continue;
    const deadline = Math.floor(wait.startedAt + wait.minutes * 1.5 * MINUTE) + 1;
    if (at >= deadline) due(id, deadline, await waitFacts(entry, wait, deps), { expired: () => entry.waits.get(wait.id)?.endedAt !== null });
    else {
      next = Math.min(next, deadline);
      if (wait.log && !entry.sizes.has(wait.id)) {
        const size = await readSize(wait, deps);
        if (size !== null) entry.sizes.set(wait.id, size);
      }
    }
  }
  return next;
}

function createRoleWaits(deps) {
  const { now = Date.now, setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout } = deps;
  const watches = new Map(), openedAt = now();
  let disposed = false;
  function stop(entry) {
    if (!entry?.active) return;
    entry.active = false;
    if (entry.timer != null) clearTimer(entry.timer);
    watches.delete(entry.key);
  }
  function cancel(match) {
    for (const entry of watches.values()) if (match(entry)) stop(entry);
  }
  function schedule(entry, delay) {
    entry.timer = setTimer(() => tick(entry), delay);
    entry.timer?.unref?.();
  }
  async function tick(entry) {
    entry.timer = null;
    let next;
    try {
      if (entry.call.unconfirmed) return;
      if (entry.observed && await restoreCommands(entry, deps) === 'ended') return stop(entry);
      if (!live(entry)) return;
      // Read without a bootstrap: this observer never reconciles a helper, settles a run or requests a stop.
      const receipt = await deps.readRoleReceipt(entry.cwd, entry.runId);
      if (!live(entry) || !receipt || receipt.id != null && receipt.id !== entry.runId) return;
      if (receipt.ended || receipt.settled || receipt.endedAt != null || receipt.startFailed) return stop(entry);
      const folder = receipt.roleArtifacts?.folder;
      if (!folder || receipt.helperPid != null && await deps.processAlive(receipt.helperPid) !== true) return;
      const rows = await deps.readRoleWaits(folder, entry.runId);
      if (!live(entry)) return;
      const at = now(), waits = rememberWaits(entry, rows, at, deps);
      if (!waits) return;
      next = await checkTimers(entry, deps, receipt, waits, at, now);
    } catch { /* An unreadable receipt or wait list cannot prove that a command is unregistered. */ }
    finally {
      if (!live(entry)) stop(entry);
      else schedule(entry, next == null ? POLL : Math.min(POLL, Math.max(1, next - now())));
    }
  }
  function observeSteps({ terminalId, project, call, steps = [], removed = [] }) {
    if (disposed || !terminalId || project?.kind !== 'local' || !call?.key || call.done || call.reviewed || call.unconfirmed && !call.starting) return;
    const runId = call.key, key = `${terminalId}:${runId}`;
    let entry = watches.get(key);
    if (!entry) {
      let team;
      try { team = deps.teamOf(project.id, terminalId); } catch { return; }
      if (!team?.conductor) return;
      const role = (team.currentRoles ?? team.roles)?.find(row => row.id === (call.baseSeat ?? call.seat));
      entry = { key, runId, terminalId, project, call, cwd: call.cwd || project.path, active: true, fresh: role?.enabled !== false && role?.fresh === true,
        commands: new Map(), waits: new Map(), closed: new Map(), unsaved: new Set(), sizes: new Map(), sending: new Set(), sent: new Set(),
        observed: deps.readRunView && call.startedAt < openedAt ? new Set() : null };
      watches.set(key, entry);
      schedule(entry, 0);
    }
    updateCommands(entry, steps, removed);
  }
  return {
    observeSteps,
    roleEnded: (terminalId, runId) => stop(watches.get(`${terminalId}:${runId}`)),
    cancelTerminal: id => cancel(entry => entry.terminalId === id),
    cancelProject: id => cancel(entry => entry.project.id === id),
    dispose() { disposed = true; cancel(() => true); },
  };
}

module.exports = { createRoleWaits };
