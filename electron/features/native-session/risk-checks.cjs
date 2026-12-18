// Only the desktop changes this private conversation record. A synchronous read and atomic replacement keep simultaneous
// handbacks and waivers together. The signed run list proves origin at handback, before a read result can age out of it.
const path = require('node:path');
const { readJson, writeJson } = require('./storage.cjs');
const { roleConversation, readLeadRolesSync, readLeadTurn, completedLeadTurn } = require('../agents/lead-runs.cjs');
const { baseSeatId } = require('../routing/seat-rules.mjs');

const pending = risk => !risk.reason && !risk.checkedBy;
const outstanding = round => !round.warned && round.risks.some(pending);
const prompt = id => `[Agentrix] Risk check ${id}: high-risk changes reported. Start a check role from the team's fresh seats or call waive_check with runIds and a reason.`;
const hold = 'agentrix-risk-check';

// Turn ends publish their own activity immediately after this. An idle answer needs to replay the held snapshot.
function syncHold(session, active, replay = false) {
  const work = session.completionWork;
  if (active) work?.notifications?.add(hold);
  else if (work?.notifications?.delete(hold) && replay) work.changed?.();
}

function save({ file, state, session }, replay) {
  writeJson(file, state);
  syncHold(session, state.rounds.some(outstanding), replay);
}

// A change reported after everything was answered is a new question: the lead gets one reminder for it too.
function settle(round) {
  if (!round.risks.some(pending)) delete round.wake;
}

// Reminders belong to an owner round. The latest successful check can cover earlier changes anywhere in this
// conversation, even if their handbacks arrive after the check.
function applyChecks(rounds) {
  let latest;
  for (const { check } of rounds) if (check?.startedAt > (latest?.startedAt ?? -1)) latest = check;
  if (!latest) return;
  for (const round of rounds) {
    for (const risk of round.risks) if (pending(risk) && latest.startedAt > risk.endedAt) risk.checkedBy = latest.id;
    settle(round);
  }
}

function recordEnd(rounds, roundId, id, startedAt, endedAt, checking, risky) {
  let round = rounds.find(row => row.id === roundId);
  if (!round) rounds.push(round = { id: roundId, risks: [] });
  let changed = false;
  if (checking && Number.isSafeInteger(startedAt) && startedAt <= endedAt && startedAt > (round.check?.startedAt ?? -1)) {
    round.check = { id, startedAt, endedAt };
    changed = true;
  }
  let risk = round.risks.find(item => item.id === id);
  if (risky && !risk) {
    risk = { id, endedAt };
    round.risks.push(risk);
    changed = true;
  }
  if (changed) applyChecks(rounds);
  return { changed, line: risk && pending(risk) && !round.warned ? prompt(id) : null };
}

function createRiskChecks(deps, running) {
  const now = deps.now ?? Date.now;
  function open(session, project) {
    if (!session?.nativeStructured || !session.bootstrapFile || project?.kind !== 'local' || deps.quitting
      || deps.sessions.get(session.terminalId) !== session || !deps.routing?.seatsInfo(project.id)?.conductor) return;
    const channel = roleConversation(session.bootstrapFile, project.path);
    if (!channel || channel.id !== session.roleDeliveryId || channel.sessionKey !== session.sessionKey || channel.projectId !== session.terminalId) return;
    const file = path.join(channel.root, 'risk-checks.json');
    const state = readJson(file, { version: 1, rounds: [] }, { validate: data => data?.version === 1 && Array.isArray(data.rounds) });
    return { session, project, state, file, runs: () => readLeadRolesSync(session.bootstrapFile, {
      terminalId: session.terminalId, sessionKey: session.sessionKey, projectPath: project.path,
    }) };
  }

  function observe(s, project, event, result) {
    if (event.reason !== 'exit' || event.exitCode != null && event.exitCode !== 0 || result?.source !== 'finish-role') return;
    const ctx = open(s, project);
    if (!ctx) return;
    const runs = ctx.runs(), run = runs.find(item => item.id === event.id);
    if (run?.origin !== 'lead' || run.ownerMessageId) return;
    const checking = (run.fresh ?? deps.routing.seatsInfo(project.id).fresh?.includes(run.baseSeat ?? baseSeatId(run.seat))) === true;
    const risky = Array.isArray(result?.risks) && result.risks.length > 0;
    if (!checking && !risky) return;
    const { state } = ctx;
    // An automatic turn after restart has no in-memory owner. The signed launches survive an interrupted turn.
    state.current = runs.findLast(item => item.ownerRound)?.ownerRound ?? state.current ?? run.leadTurn ?? event.id;
    const id = run.ownerRound ?? state.current;
    const start = run.startedAt ?? event.startedAt ?? s.calls?.calls?.get(event.id)?.startedAt ?? run.calledAt;
    const { changed, line } = recordEnd(state.rounds, id, event.id, start, event.endedAt ?? run.endedAt ?? now(), checking, risky);
    if (changed) save(ctx, true);
    return line;
  }

  function waiveCheck(session, project, { runIds, reason }) {
    const ctx = session?.cliActive ? open(session, project) : null;
    const selected = new Set(runIds), rows = [];
    for (const round of ctx?.state.rounds ?? []) {
      for (const risk of round.risks) if (selected.has(risk.id)) rows.push({ round, risk });
    }
    if (!ctx || rows.length !== selected.size || rows.some(({ risk }) => !pending(risk) && risk.reason !== reason.trim())) {
      return { available: false, reason: 'risk_check_not_pending' };
    }
    for (const { round, risk } of rows) {
      risk.reason = reason.trim();
      settle(round);
    }
    save(ctx, true);
    return { available: true, runIds: [...selected] };
  }

  const received = (s, id, kind) => deps.hasRoleNotice?.(s.terminalId, { id, kind });
  const wake = (s, project, round) => deps.deliverSystemNotice(s, project, {
    key: round.wake.key, text: prompt(round.risks.find(pending).id),
  });

  function prepareWake(ctx, round, turnId = null) {
    if (!round.wake) {
      round.wake = { key: `risk-${round.risks.find(pending).id}`, turnId };
      save(ctx);
    }
    return !received(ctx.session, round.wake.key, 'system');
  }

  function resume(s, project) {
    if (!s || deps.quitting || deps.sessions.get(s.terminalId) !== s) return;
    const ctx = open(s, project);
    const waiting = ctx?.state.rounds.filter(outstanding) ?? [];
    syncHold(s, waiting.length, true);
    if (!waiting.length || running(s.terminalId) || readLeadTurn(s.bootstrapFile)) return;
    return Promise.all(waiting.filter(round => prepareWake(ctx, round)).map(round => wake(s, project, round)));
  }

  // Called before publication of the turn end. Do not charge the lead for a handback still in its batch or input queue.
  function turnEnded(spec, turnId) {
    const turn = completedLeadTurn(spec, turnId);
    const s = deps.sessions.get(spec.terminalId), project = deps.store?.findTerminal?.(spec.terminalId)?.project;
    if (!s || s.nativeRuntimeSessionId !== spec.runtimeSessionId) return;
    const ctx = turn && open(s, project);
    if (!ctx) return syncHold(s, false);
    const { state } = ctx;
    if (turn.ownerRound && state.current !== turn.ownerRound) {
      state.current = turn.ownerRound;
      writeJson(ctx.file, state);
    }
    const waiting = state.rounds.filter(outstanding);
    syncHold(s, waiting.length);
    if (!waiting.length || running(s.terminalId)) return;
    const told = id => received(s, id, 'finished');
    if (ctx.runs().some(run => run.leadTurn === turnId && !run.end && !told(run.id))) return;
    for (const round of waiting) {
      if (round.risks.some(risk => pending(risk) && !told(risk.id))) continue;
      // The router finishes publishing the turn before the wake can start another one.
      if (prepareWake(ctx, round, turnId)) return Promise.resolve().then(() => wake(s, project, round));
      if (round.wake.turnId === turnId) continue;
      round.warned = true;
      save(ctx);
      deps.store.expectCompletion?.(project.id, false);
      // A notice item is shown in the conversation, excluded from the lead's result and never sent to the provider.
      turn.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '高风险改动未经独立检查。' } },
        { itemId: `notice:${round.wake.key}` });
    }
  }

  return { observe, waiveCheck, turnEnded, resume };
}

module.exports = { createRiskChecks };
