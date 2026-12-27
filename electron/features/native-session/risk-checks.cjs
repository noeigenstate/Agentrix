// Only the desktop changes this private conversation record. A synchronous read and atomic replacement keep simultaneous
// handbacks and waivers together. The signed run list proves origin at handback, before a read result can age out of it.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./storage.cjs');
const { roleConversation, readLeadRolesSync, readLeadTurn, completedLeadTurn } = require('../agents/lead-runs.cjs');
const { baseSeatId } = require('../routing/seat-rules.mjs');

const CHANNEL_ID = /^[a-f\d]{64}$/;
const LAST_ROUND_LIMIT = 256;
const pending = risk => !risk.reason && !risk.checkedBy;
const outstanding = round => !round.warned && round.risks.some(pending);
const prompt = id => `[Agentrix] Risk check ${id}: high-risk changes reported. Start a check role from the team's fresh seats or call waive_check with runIds and a reason.`;
function hasFile(session, name) {
  if (!session?.bootstrapFile || !CHANNEL_ID.test(session.roleDeliveryId)) return false;
  const file = path.join(path.dirname(path.dirname(session.bootstrapFile)), 'role-delivery', session.roleDeliveryId, name);
  return !!fs.lstatSync(file, { throwIfNoEntry: false });
}
const hasRiskFile = session => hasFile(session, 'risk-checks.json');

// Once the changes covered by the warning are settled, later handbacks can ask for their own check.
function settle(round) {
  const count = round.wake?.warnedCount ?? round.risks.length;
  if (round.risks.some((risk, index) => index < count && pending(risk))) return;
  delete round.wake;
  delete round.warned;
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
  if (risky && !round.risks.some(item => item.id === id)) {
    // Risks are append-only. Remember the warning's extent before the first later change joins it.
    if (round.warned && round.wake) round.wake.warnedCount ??= round.risks.length;
    round.risks.push({ id, endedAt });
    changed = true;
  }
  if (changed) applyChecks(rounds);
  return changed;
}

// A late receipt belongs to the conversation that prepared the notice, even after a switch.
function receipt(file, roundId, id) {
  return () => {
    const state = readJson(file, null), round = state?.rounds.find(row => row.id === roundId);
    const record = round?.wake?.key === id ? round.wake : round?.risks.find(risk => risk.id === id);
    if (!record || record.sent) return;
    record.sent = true;
    writeJson(file, state);
  };
}

function createRiskChecks(deps, running) {
  const now = deps.now ?? Date.now, lastRounds = new Map();
  function rememberRound(id, round) {
    if (!id || !round) return;
    lastRounds.delete(id);
    lastRounds.set(id, round);
    if (lastRounds.size > LAST_ROUND_LIMIT) lastRounds.delete(lastRounds.keys().next().value);
  }
  function open(session, project) {
    if (!session?.nativeStructured || !session.bootstrapFile || session.nativeSpec?.leadScopePending || project?.kind !== 'local' || deps.quitting
      || deps.sessions.get(session.terminalId) !== session || !deps.routing?.seatsInfo(project.id)?.conductor) return;
    const channel = roleConversation(session.bootstrapFile, project.path);
    if (!channel || channel.id !== session.roleDeliveryId || channel.sessionKey !== session.sessionKey || channel.projectId !== session.terminalId) return;
    const file = path.join(channel.root, 'risk-checks.json');
    const state = readJson(file, { version: 1, rounds: [] }, { validate: data => data?.version === 1 && Array.isArray(data.rounds) });
    return { session, state, file, runs: () => readLeadRolesSync(session.bootstrapFile, {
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
    state.current = runs.findLast(item => item.ownerRound)?.ownerRound ?? state.current ?? lastRounds.get(s.roleDeliveryId) ?? run.leadTurn ?? event.id;
    const id = run.ownerRound ?? state.current;
    const start = run.startedAt ?? event.startedAt ?? s.calls?.calls?.get(event.id)?.startedAt ?? run.calledAt;
    if (recordEnd(state.rounds, id, event.id, start, event.endedAt ?? run.endedAt ?? now(), checking, risky)) writeJson(ctx.file, state);
    return risky ? receipt(ctx.file, id, event.id) : undefined;
  }

  // A later member of the same batch may have checked an earlier one. Read what is still due just before sending.
  function lines(s, project, ends) {
    const ids = ends.filter(end => end.riskReceipt).map(end => end.event.id);
    if (!ids.length || !hasRiskFile(s)) return [];
    try {
      const rounds = open(s, project)?.state.rounds ?? [];
      return ids.filter(id => rounds.some(round => !round.warned && round.risks.some(risk => risk.id === id && pending(risk)))).map(prompt);
    } catch (error) { deps.report(error); return []; }
  }

  function waiveCheck(session, project, { runIds, reason }) {
    const ctx = session?.cliActive && hasRiskFile(session) ? open(session, project) : null;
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
    writeJson(ctx.file, ctx.state);
    return { available: true, runIds: [...selected] };
  }

  const received = (s, id, kind) => deps.hasRoleNotice?.(s.terminalId, { id, kind });
  const told = (s, round) => round.risks.every(risk => !pending(risk) || risk.sent || received(s, risk.id, 'finished'));
  function wake({ session: { terminalId, roleDeliveryId }, file }, project, round) {
    const { key } = round.wake;
    return deps.deliverSystemNotice(deps.sessions.get(terminalId), project, {
      key, riskReceipt: receipt(file, round.id, key),
      // A switch or reconnect can replace the session while this notice waits. Only its conversation can take it.
      get text() {
        const session = deps.sessions.get(terminalId);
        if (session?.roleDeliveryId !== roleDeliveryId) return '';
        const current = open(session, project)?.state.rounds.find(row => row.wake?.key === key && outstanding(row));
        return current && !current.wake.sent && told(session, current) ? prompt(current.risks.find(pending).id) : '';
      },
    });
  }

  function prepareWake(ctx, round, turnId = null) {
    if (!round.wake) {
      round.wake = { key: `risk-${round.risks.find(pending).id}`, turnId };
      writeJson(ctx.file, ctx.state);
    }
    return !round.wake.sent && !received(ctx.session, round.wake.key, 'system');
  }

  function resume(s, project) {
    if (!hasRiskFile(s)) return;
    const ctx = open(s, project);
    const waiting = ctx?.state.rounds.filter(outstanding) ?? [];
    if (!waiting.length || running(s.terminalId) || readLeadTurn(s.bootstrapFile)) return;
    return Promise.all(waiting.filter(round => told(s, round) && prepareWake(ctx, round)).map(round => wake(ctx, project, round)));
  }

  // Called before publication of the turn end. Do not charge the lead for a handback still in its batch or input queue.
  function turnEnded(spec, turnId) {
    const turn = completedLeadTurn(spec, turnId);
    const s = deps.sessions.get(spec.terminalId), project = deps.store?.findTerminal?.(spec.terminalId)?.project;
    if (!turn || !s || s.nativeRuntimeSessionId !== spec.runtimeSessionId) return;
    // A conversation that never started a role writes nothing: its owner round is kept in memory until the first one.
    if (!hasRiskFile(s) && !hasFile(s, 'runs.json')) {
      if (turn.ownerRound && s.nativeStructured && project?.kind === 'local' && !s.nativeSpec?.leadScopePending
        && !deps.quitting && deps.routing?.seatsInfo(project.id)?.conductor) {
        rememberRound(s.roleDeliveryId, turn.ownerRound);
      }
      return;
    }
    const ctx = open(s, project);
    if (!ctx) return;
    const { state } = ctx;
    if (turn.ownerRound && state.current !== turn.ownerRound) {
      state.current = turn.ownerRound;
      writeJson(ctx.file, state);
    }
    const waiting = state.rounds.filter(outstanding);
    if (!waiting.length || running(s.terminalId)) return;
    if (ctx.runs().some(run => run.leadTurn === turnId && !run.end && !received(s, run.id, 'finished'))) return;
    for (const round of waiting) {
      if (!told(s, round)) continue;
      // The router finishes publishing the turn before the wake can start another one.
      if (prepareWake(ctx, round, turnId)) return Promise.resolve().then(() => wake(ctx, project, round));
      if (round.wake.turnId === turnId) continue;
      round.warned = true;
      writeJson(ctx.file, state);
      // A notice item is shown in the conversation, excluded from the lead's result and never sent to the provider.
      turn.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '高风险改动未经独立检查。' } },
        { itemId: `notice:${round.wake.key}` });
    }
  }

  return { observe, lines, waiveCheck, turnEnded, resume };
}

module.exports = { createRiskChecks };
