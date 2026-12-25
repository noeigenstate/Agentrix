const { AgentCalls } = require('../agents/agent-calls.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');

const activityOf = s => adapterOf(s.agent)?.transcript?.activity;
const boundOf = s => s.cliProviderId || activityOf(s)?.bound(s) || s.reportedThreadId;
const matchesThread = (s, bound, id) => !bound || !id || bound === id || activityOf(s)?.matches?.(bound, id);
// Prompts the CLI holds back while it works, as the prompt queue and the conversation's queue show them.
const queuedOf = s => s.promptQueue.list?.().some(item => item.state === 'queued') || !!s.conversation?.queue?.length;
// A pane at work, or about to be: a prompt the CLI holds back, a dispatch still out.
const paneWorking = (s, held, now) => s.codexActivity === 'working'
  || s.codexActivity !== 'complete' && (!!s.completionWork?.reading || queuedOf(s) || !!held?.count && !(Number.isFinite(held.deadline) && held.deadline <= now));
const paneWaiting = s => s.codexActivity !== 'complete' && (!!s.needsInput || s.nativeState === 'waiting');

// A native session's turn snapshots become its lights and the completion alert. `deps` is the app shell (main.cjs),
// read on every call so its late values are current.
function createTurnActivity(deps) {
  const { Date = globalThis.Date } = deps;
  // Publication observes an existing tracker; it never creates one.
  const dispatchOf = s => (s.calls || AgentCalls.forTerminal(deps.sessions, s.terminalId))?.openDispatch?.() || null;
  // Another pane at work or waiting for the owner holds back the project's completion. One never used, interrupted or failed does not: nothing of it is still to come.
  const othersHold = (project, s) => {
    const now = Date.now();
    for (const item of deps.sessions.values()) {
      if (item !== s && (item.projectId === project.id || item.terminalId === project.id) && item.cliActive
        && (paneWorking(item, dispatchOf(item), now) || paneWaiting(item))) return true;
    }
    return false;
  };
  function fallbackState(s, snapshot, queued, held) {
    if (!['complete', 'interrupted'].includes(snapshot.state)) { s.dispatchWait = null; return snapshot.state; }
    const previous = s.dispatchWait, now = Date.now();
    const same = previous && previous.threadId === snapshot.threadId && previous.turnId === snapshot.turnId
      && (snapshot.turnId != null || previous.updatedAt === snapshot.updatedAt);
    const expired = !!(same && (previous.expired || Number.isFinite(previous.deadline) && previous.deadline <= now)
      || held?.count && Number.isFinite(held.deadline) && held.deadline <= now);
    s.dispatchWait = { threadId: snapshot.threadId, turnId: snapshot.turnId, updatedAt: snapshot.updatedAt,
      deadline: held?.count ? held.deadline : null, expired };
    return expired ? 'interrupted' : queued || held?.count ? 'working' : snapshot.state;
  }
  function replayCompletion(project, s) {
    if (s && deps.sessions.get(s.terminalId) === s && s.cliActive && (s.activityRawSnapshot || s.activitySnapshot)) {
      deps.applyActivity(project, s, s.activityRawSnapshot || s.activitySnapshot, { replay: true });
    }
  }

  // One place turns an agent's turn state into lights and completion alerts, for every CLI alike.
  function applyActivity(project, s, snapshot) {
    const { sessions, store, scheduleState, summarizeTask, notifyCompletion, scrubProjectSkills, broadcast } = deps;
    if (sessions.get(s.terminalId) !== s || !s.cliActive) return;
    if (snapshot.updatedAt < (s.activitySince || 0)) return;
    if (!matchesThread(s, boundOf(s), snapshot.threadId)) return;
    // Readers deduplicate snapshots. Retain even a completion hidden by provisional
    // input so that expiring that submission can replay it without another record.
    if (snapshot.updatedAt >= (s.activityRawSnapshot?.updatedAt || 0)) s.activityRawSnapshot = snapshot;
    // A result from before new input cannot end this interaction.
    if (snapshot.updatedAt < (s.activityInputAt || 0)) return;
    if (s.completionWork?.reading) {
      if (s.codexActivity !== 'working') { s.codexActivity = 'working'; scheduleState(); }
      return;
    }
    const prevActivity = s.codexActivity, prevCompletedAt = s.lastCompletedAt;
    const prevMain = s.completionWork?.mainTurn(s.activitySnapshot);
    const prevTask = s.lastTask, prevTaskSummary = s.lastTaskSummary, prevTaskTitle = s.lastTaskTitle;
    const prevUnread = project.unread, prevProjectCompletedAt = project.lastCompletedAt;
    if (snapshot.ended || ['complete', 'interrupted'].includes(snapshot.state)) {
      s.completionWork?.end(snapshot.updatedAt);
      s.promptQueue.finish?.(snapshot.updatedAt);
    }
    s.activitySnapshot = snapshot;
    const queued = queuedOf(s), held = dispatchOf(s);
    s.dispatchHold = held;
    const state = s.completionWork?.state(snapshot, { queued, held }) || fallbackState(s, snapshot, queued, held);
    const stopped = snapshot.ended && snapshot.state === 'unknown' || snapshot.state === 'interrupted' || state === 'interrupted';
    if (stopped && !othersHold(project, s)) store.expectCompletion(project.id, false);
    snapshot = { ...snapshot, state };
    s.rootThreadId = snapshot.threadId;
    // Keep the last prompt that named work; bare continuations and background callbacks cannot replace it.
    const task = summarizeTask(snapshot.prompt, { spoken: true });
    if (task) { s.lastTask = task; s.lastTaskSummary = summarizeTask(snapshot.prompt); s.lastTaskTitle = snapshot.prompt; }
    if (activityOf(s)?.trackTurns) store.setRestore(s.terminalId, { threadId: snapshot.threadId });
    s.codexActivity = snapshot.state;
    if (snapshot.state === 'complete' && snapshot.turnId) {
      s.lastCompletedAt = snapshot.updatedAt;
      if (!othersHold(project, s) && store.complete(project.id, `${snapshot.threadId}:${snapshot.turnId}`, snapshot.updatedAt)) notifyCompletion(project);
    }
    if (['complete', 'interrupted'].includes(snapshot.state) && snapshot.threadId && project.kind !== 'ssh') void scrubProjectSkills(project).catch(() => {});
    const nextMain = s.completionWork?.mainTurn(s.activitySnapshot);
    const mainChanged = prevMain?.state !== nextMain?.state || prevMain?.updatedAt !== nextMain?.updatedAt || prevMain?.background !== nextMain?.background;
    if (prevActivity !== s.codexActivity || mainChanged || prevCompletedAt !== s.lastCompletedAt
      || prevTask !== s.lastTask || prevTaskSummary !== s.lastTaskSummary || prevTaskTitle !== s.lastTaskTitle
      || prevUnread !== project.unread || prevProjectCompletedAt !== project.lastCompletedAt) {
      broadcast();
    }
  }

  return { applyActivity, replayCompletion };
}

module.exports = { createTurnActivity, paneWorking, paneWaiting };
