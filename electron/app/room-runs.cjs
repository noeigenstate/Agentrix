const { agentOfModel } = require('../features/routing/seat-rules.mjs');
const { adapterOf } = require('../features/cli-adapters/registry.cjs');
const { readLeadRoles, readLeadRolesSync } = require('../features/agents/lead-runs.cjs');
const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');
const { roomSeatName } = require('./room-launch.cjs');

const modelObserved = model => typeof model === 'string' && !!model && !/^(unreported|unknown|<)/i.test(model);
// A synthetic process-loss end (reason 'killed' with an unexpected-exit detail and no proved stop source) is a failure, not a stop.
const isStoppedFailure = failure => failure?.reason === 'killed' && (!failure.detail || !!failure.stoppedBy);
const settledState = end => isStoppedFailure(end) ? 'stopped' : end.exitCode || end.reason && end.reason !== 'exit' ? 'failed' : 'done';

function teamFor(room, routing, memberPresence = info => info) {
  const info = memberPresence(routing?.seatsInfo(room.project.id, room.terminalId), room.project.id, room.terminalId), session = room.session;
  const leadSeat = info?.lead ?? 'orchestrator';
  const configured = info?.roles?.filter(role => role.enabled) ?? [];
  const seats = info?.current ?? info?.effective;
  const roles = configured.flatMap(role => {
    const lead = role.id === leadSeat;
    const model = (lead && room.lead?.model) || seats?.[role.id]?.model || null;
    const agent = (lead && (session?.agent ?? room.lead?.agent)) || (model && agentOfModel(model));
    const currentRole = info?.currentRoles?.find(row => row.id === role.id) ?? role;
    const presence = currentRole.presence;
    const displayAgent = agent ?? (presence?.reason === 'no_model' ? session?.agent ?? room.lead?.agent : null);
    return displayAgent ? [{ id: role.id, name: role.name, model, agent: displayAgent, presence, access: role.definition?.access ?? 'read' }] : [];
  });
  if (!roles.some(role => role.id === leadSeat) && room.lead?.agent) {
    roles.unshift({ id: leadSeat, name: room.lead.seatName || '总指挥', model: room.lead.model, agent: room.lead.agent });
  }
  for (const role of roles) role.billing = adapterOf(role.agent)?.usage?.roomBilling?.(role.id === leadSeat ? session : null) ?? role.agent;
  return { leadSeat, roles, conductor: info?.conductor === true };
}

function callRun(room, call, binding = {}) {
  const seat = call.seat ?? call.declaredSpelling ?? binding.seat ?? null;
  const model = modelObserved(call.model) ? call.model : null;
  const taskId = typeof call.taskId === 'string' && call.taskId ? call.taskId : (binding.taskId ?? null);
  const origin = ['lead', 'owner'].includes(binding.origin) ? binding.origin : binding.ownerMessageId ? 'owner' : null;
  return { id: call.key, seat, title: call.title, startedAt: call.startedAt, endedAt: call.finishedAt ?? null,
    ...(taskId ? { taskId } : {}),
    state: call.done ? isStoppedFailure(call.failure) ? 'stopped' : call.failure ? 'failed' : 'done'
      : call.starting || call.unconfirmed ? 'starting' : call.awaiting ? 'waiting' : 'running',
    ...(call.stuck && !call.done && { stuck: call.stuck }),
    readOnly: binding.readOnly ?? call.readOnly ?? ['调查', '审查'].includes(call.role), ownerStarted: !!binding.ownerMessageId || call.roomOwner === true,
    ...(binding.ownerMessageId ? { ownerMessageId: binding.ownerMessageId } : {}),
    ...(origin ? { origin } : {}),
    ...(binding.toOwner === true && { toOwner: true }),
    agent: call.sourceAgent, cwd: call.cwd, session: call.sessionId ?? null, segmentId: binding.segmentId ?? room.segmentId,
    speaker: { kind: 'agent', role: 'role', seatId: seat, seatName: roomSeatName(room, seat, call.seatName),
      agent: call.sourceAgent ?? null, model, modelVerified: !!model, runId: call.key } };
}

async function registeredRuns(room) {
  const { session, terminalId } = room;
  return session?.bootstrapFile ? readLeadRoles(session.bootstrapFile, { terminalId, sessionKey: session.sessionKey }) : [];
}

// One dispatch event asks the lead's signed run list up to five questions in one synchronous turn: the file is read once for them.
const turnLeadRoles = new WeakMap();
function leadRolesNow(session) {
  if (!session?.bootstrapFile) return [];
  let runs = turnLeadRoles.get(session);
  if (!runs) {
    try { runs = readLeadRolesSync(session.bootstrapFile, session); } catch { runs = []; }
    turnLeadRoles.set(session, runs);
    queueMicrotask(() => turnLeadRoles.delete(session));
  }
  return runs;
}

function ownerRunBinding(session, id) {
  return leadRolesNow(session).find(run => run.id === id && run.ownerMessageId) ?? null;
}

// A run the lead passed through to answer the owner (start_role toOwner), by the lead's own signed record of it.
function passThroughBinding(session, id) {
  return leadRolesNow(session).find(run => run.id === id && run.origin === 'lead' && run.toOwner === true) ?? null;
}

function rosterRuns(room, records, registered, ownerRuns, savedRuns = []) {
  const trusted = new Map(registered.map(run => [run.id, run]));
  for (const run of ownerRuns.values()) {
    if (!run.restored && run.terminalId === room.terminalId && run.segmentId === room.segmentId && !trusted.has(run.id)) trusted.set(run.id, run);
  }
  const savedById = new Map(savedRuns.map(run => [run.id, run]));
  const runs = new Map(records.map(run => [run.id, run]));
  const since = room.session?.roomStartedAt ?? room.session?.activitySince ?? 0;
  for (const call of room.session?.calls?.calls?.values() ?? []) {
    const owned = ownerRuns.get(call.key);
    const paneOwned = owned?.terminalId === room.terminalId ? owned : null;
    if (!call.dispatch || !trusted.has(call.key) && !runs.has(call.key) && !paneOwned && call.startedAt < since) continue;
    runs.set(call.key, callRun(room, call, trusted.get(call.key) ?? paneOwned ?? runs.get(call.key)));
  }
  for (const run of trusted.values()) {
    const projection = runs.get(run.id), saved = savedById.get(run.id);
    const end = saved?.endedAt ? saved : run.end ? run : null;
    const state = end
      ? settledState(end)
      : projection?.state ?? (run.confirmedAt || run.startedAt ? 'running' : 'starting');
    runs.set(run.id, { ...run, ...projection, ...saved, seat: run.seat, startedAt: saved?.startedAt ?? projection?.startedAt ?? run.startedAt ?? run.calledAt,
      state, endedAt: end?.endedAt ?? end?.observedEndAt ?? projection?.endedAt ?? null, session: saved?.session ?? projection?.session ?? null });
  }
  return [...runs.values()];
}

async function reconcileRoster(runs, { readRun }) {
  return Promise.all(runs.map(async run => {
    const active = ['starting', 'running', 'waiting'].includes(run.state);
    if (!run.cwd || !active && run.session) return run;
    const receipt = await readRun(run);
    if (!receipt) return run;
    const session = receipt.started?.session ?? run.session;
    if (!active) return { ...run, session };
    if (receipt.ended || receipt.settled) {
      return { ...run, session, stuck: undefined, endedAt: receipt.endedAt ?? receipt.ended?.at ?? null,
        state: settledState(receipt.ended ?? { exitCode: receipt.exitCode }) };
    }
    // A started receipt says nothing of the owner's confirmation: a waiting run stays waiting.
    const state = ['starting', 'waiting'].includes(run.state) ? run.state : receipt.started ? 'running' : run.state;
    return { ...run, state, session };
  }));
}

// A handed-back list as the report's panels show it: its first entries as one-line words, each cut to a length a panel row holds.
function listed(json, limit, length) {
  let rows;
  try { rows = JSON.parse(json ?? '[]'); } catch { rows = []; }
  return (Array.isArray(rows) ? rows : []).map(row => typeof row === 'string' ? row : row?.text ?? row?.summary ?? row?.title ?? '')
    .map(text => String(text).trim()).filter(Boolean).slice(0, limit).map(text => text.slice(0, length));
}
const CHECK_STATES = new Set(['pass', 'fail', 'skipped', 'error', 'running']);

// `remoteAnswer` is the role's words as an SSH run's end brought them: main's memory holds no record of a run on a server.
function handback(result, event, remoteAnswer) {
  const run = result?.run;
  let decisions;
  try { decisions = JSON.parse(run?.needs_decision_json ?? 'null'); } catch { decisions = null; }
  const count = status => result?.checks?.find(check => check.status === status)?.count ?? 0;
  const summary = run?.answer_text ?? (typeof remoteAnswer === 'string' ? remoteAnswer : '');
  const mention = detectOwnerMention(summary);
  const mentionsOwner = !!(mention || event?.mentionsOwner === true);
  // The role's own fields, apart from its words: what it found or changed, each check it ran and what it left unchecked.
  const findings = listed(run?.findings_json, 12, 500), unverified = listed(run?.unverified_json, 8, 300);
  const ran = (Array.isArray(result?.ran) ? result.ran : []).filter(row => typeof row?.command === 'string' && CHECK_STATES.has(row.status))
    .slice(0, 12).map(row => ({ command: row.command.slice(0, 200), status: row.status, ...(row.note && { note: String(row.note).slice(0, 300) }) }));
  return { summary, changedFiles: Math.max(result?.files ?? 0, event?.filesChangedCount ?? 0),
    checks: { passed: event?.checks?.passed ?? count('pass'), failed: event?.checks?.failed ?? (count('fail') + count('error')) },
    ...(findings.length && { findings }), ...(ran.length && { ran }), ...(unverified.length && { unverified }),
    ...(decisions?.[0]?.question && { decisionText: decisions[0].question.slice(0, 600) }),
    ...(mentionsOwner && { mentionsOwner: true, ownerMentionExcerpt: mention?.excerpt ?? event?.ownerMentionExcerpt ?? '' }),
    needsDecision: decisions?.length ?? (event?.needsDecision || run?.answer_source === 'legacy-heading' ? 1 : 0) };
}

module.exports = { teamFor, callRun, registeredRuns, rosterRuns, reconcileRoster, handback, ownerRunBinding, passThroughBinding };
