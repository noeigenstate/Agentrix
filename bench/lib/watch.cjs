// Records the orchestrator's conversation as it happens and decides when the run is over: its turn ended, no role runs,
// and no new turn began for the quiet period. The automatic turn that answers a role's handback is part of the run.
const { openRuns } = require('./usage.cjs');
const { state } = require('./app.cjs');

const POLL_MS = 3000;

// Subscribes in the window to the project's native conversation events (not replays, not a role's run): each turn with
// the tokens the app reported at its end, each written model message by its message id, and each question to the owner.
async function recordLead(page, projectId) {
  await page.evaluate(id => {
    const rec = window.agentrixBench = { turns: [], messages: [], asked: [], models: [] };
    const seen = new Set();
    window.agentrix.nativeSession.onEvent(event => {
      if (event.projectId !== id || event.replay || event.runId) return;
      const at = event.receivedAtMs, payload = event.payload ?? {};
      if (event.type === 'turn.started') rec.turns.push({ startedAt: at, origin: payload.origin ?? null, completedAt: null });
      else if (event.type === 'turn.completed') {
        const turn = rec.turns.findLast(item => item.completedAt === null) ?? rec.turns[rec.turns.push({ startedAt: null, origin: null }) - 1];
        Object.assign(turn, { completedAt: at, status: payload.status, tokens: payload.tokens ?? null });
      } else if (event.type === 'item.upsert' && payload.kind === 'agent-message' && typeof event.itemId === 'string'
        && !event.itemId.startsWith('local-command:')) {
        const message = event.itemId.replace(/:\d+$/, '');
        if (!seen.has(message)) { seen.add(message); rec.messages.push(message); }
      } else if (event.type === 'request.opened') rec.asked.push({ at, kind: payload.kind ?? null });
      else if (event.type === 'routing.updated') rec.models.push(payload.observed?.model ?? payload.effective?.model ?? null);
    });
  }, projectId);
}

const recorded = page => page.evaluate(() => structuredClone(window.agentrixBench));

// One look at the run: the recorded turns, the lead pane's state and the roles still running, in the app and in its records.
async function look(page, ids, projectDir) {
  const rec = await recorded(page);
  const project = (await state(page)).projects.find(item => item.id === ids.projectId);
  const pane = project?.terminals.find(item => item.nativeRuntimeSessionId) ?? project?.terminals[0];
  const calls = pane?.agentUsage?.calls ?? [];
  const activeCalls = calls.flatMap(group => group.items ?? []).filter(item => ['starting', 'preparing', 'running'].includes(item.state)).length;
  const snapshot = pane ? (await page.evaluate(id => window.agentrix.nativeSession.snapshot(id), pane.id))?.value : null;
  const leadIdle = rec.turns.length > 0 && rec.turns.every(turn => turn.completedAt !== null) && ['idle', 'ready'].includes(snapshot?.state);
  const roleCalls = calls.flatMap(group => group.items ?? []).length;
  return { rec, leadIdle, activeCalls, roleCalls, openRuns: openRuns(projectDir), waitingForOwner: pane?.awaitingDecision ?? null };
}

const FAILED_TURNS = ['failed', 'interrupted'];

// Why a quiet run is a failed one, or null: every lead turn failed, or the last one failed with no role run and no
// message written (a first turn cut off by a rate limit). One failed turn the lead later recovered from is not a failure.
function failedRun(rec, roleCalls) {
  const { turns } = rec;
  const last = turns.at(-1);
  if (!last || !FAILED_TURNS.includes(last.status)) return null;
  if (turns.every(turn => FAILED_TURNS.includes(turn.status))) return '总指挥 ' + turns.length + ' 轮全部结束为 ' + last.status;
  if (roleCalls === 0 && rec.messages.length === 0) return '总指挥末轮结束为 ' + last.status + '，没有角色运行也没有写出消息';
  return null;
}

// Waits for the end of the run. finishedAt is the first look that found everything quiet, so it is up to one poll late.
async function waitForEnd(page, ids, projectDir, { sentAt, quietMs, limitMs, onLook = () => {} }) {
  let quietSince = null, last = null;
  for (;;) {
    const now = Date.now();
    if (now - sentAt > limitMs) return { status: 'timeout', finishedAt: null, last };
    last = await look(page, ids, projectDir);
    onLook(last);
    const lastStart = Math.max(0, ...last.rec.turns.map(turn => turn.startedAt ?? 0));
    const quiet = last.leadIdle && last.activeCalls === 0 && last.openRuns === 0;
    if (!quiet || quietSince !== null && lastStart > quietSince) quietSince = null;
    else quietSince ??= now;
    if (quietSince !== null && now - quietSince >= quietMs) {
      const error = failedRun(last.rec, last.roleCalls);
      return error ? { status: 'error', error, finishedAt: null, last } : { status: 'done', finishedAt: quietSince, last };
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

module.exports = { recordLead, recorded, look, failedRun, waitForEnd };
