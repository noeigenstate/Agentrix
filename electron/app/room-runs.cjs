const { agentOfModel } = require('../features/routing/seat-rules.mjs');
const { adapterOf } = require('../features/cli-adapters/registry.cjs');
const { readLeadRoles, readLeadRolesSync } = require('../features/agents/lead-runs.cjs');
const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');
const { roomSeatName, missingCli, authFailure, permissionFailure, startFailure } = require('./room-launch.cjs');

const modelObserved = model => typeof model === 'string' && !!model && !/^(unreported|unknown|<)/i.test(model);
// A synthetic process-loss end (reason 'killed' with an unexpected-exit detail and no proved stop source) is a failure, not a stop.
const isStoppedFailure = failure => failure?.reason === 'killed' && (!failure.detail || !!failure.stoppedBy);
// The rule of agents/dispatch-events.cjs leftOpenStep, read from a receipt: it names the result's source, and with a finish_role
// result the helper ends a run with permission only when that result asks for an approval (dispatch.cjs endReason).
const leftOpenStep = end => end?.reason === 'permission' && end.result?.source === 'finish-role';
const settledState = end => isStoppedFailure(end) ? 'stopped' : leftOpenStep(end) ? 'done' : end.exitCode || end.reason && end.reason !== 'exit' ? 'failed' : 'done';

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
    // Held until the computer has room: beside the state, which stays 'starting', never 'waiting' (that is the owner's).
    ...(call.waitingFor && !call.done && { waitingFor: call.waitingFor }),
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
  // A wait for resources is live only: a record saved during one says nothing of now.
  const runs = new Map(records.map(({ waitingFor: _waitingFor, ...run }) => [run.id, run]));
  for (const call of room.session?.calls?.calls?.values() ?? []) {
    const owned = ownerRuns.get(call.key);
    const paneOwned = owned?.terminalId === room.terminalId ? owned : null;
    if (!call.dispatch || room.session.calls.replaying && !trusted.has(call.key) && !runs.has(call.key) && !paneOwned) continue;
    runs.set(call.key, callRun(room, call, trusted.get(call.key) ?? paneOwned ?? runs.get(call.key)));
  }
  for (const run of trusted.values()) {
    const projection = runs.get(run.id), saved = savedById.get(run.id);
    const end = saved?.endedAt ? saved : run.end ? run : null;
    // The record holds the reason alone. A line saved as done under permission was judged with the role's result (agent-calls.cjs).
    const state = end
      ? end.reason === 'permission' && projection?.state === 'done' ? 'done' : settledState(end)
      : projection?.state ?? (run.confirmedAt || run.startedAt ? 'running' : 'starting');
    runs.set(run.id, { ...run, ...projection, ...saved, seat: run.seat, startedAt: saved?.startedAt ?? projection?.startedAt ?? run.startedAt ?? run.calledAt,
      state, endedAt: end?.endedAt ?? end?.observedEndAt ?? projection?.endedAt ?? null, session: saved?.session ?? projection?.session ?? null });
  }
  return [...runs.values()].filter(run => room.includesRun?.(run) !== false);
}

async function reconcileRoster(runs, { readRun }) {
  return Promise.all(runs.map(async run => {
    const active = ['starting', 'running', 'waiting'].includes(run.state);
    if (!run.cwd || !active && run.session) return run;
    const receipt = await readRun(run);
    if (!receipt) return run;
    const session = receipt.started?.session ?? run.session;
    if (!active) return { ...run, session, ...(leftOpenStep(receipt.ended) && { state: 'done' }) };
    if (receipt.ended || receipt.settled) {
      return { ...run, session, stuck: undefined, waitingFor: undefined, endedAt: receipt.endedAt ?? receipt.ended?.at ?? null,
        state: settledState(receipt.ended ?? { exitCode: receipt.exitCode }) };
    }
    const { kind, reason, freePercent = null } = receipt.waiting ?? {}, waitingFor = kind === 'resources' ? { kind, reason, freePercent } : undefined;
    // A started receipt says nothing of the owner's confirmation: a waiting run stays waiting.
    const state = ['starting', 'waiting'].includes(run.state) ? run.state : receipt.started ? 'running' : run.state;
    return { ...run, state, session, waitingFor };
  }));
}

// A list as main's memory keeps it; null for none, or for words that hold none.
function parsed(json) {
  try { return JSON.parse(json ?? 'null'); } catch { return null; }
}
const rowsOf = json => { const rows = parsed(json); return Array.isArray(rows) ? rows : []; };
// A handed-back list as the report's panels show it: its first entries as one-line words, each cut to a length a panel row holds.
function listed(json, limit, length) {
  return rowsOf(json).map(row => typeof row === 'string' ? row : row?.text ?? row?.summary ?? row?.title ?? '')
    .map(text => String(text).trim()).filter(Boolean).slice(0, limit).map(text => text.slice(0, length));
}
const CHECK_STATES = new Set(['pass', 'fail', 'skipped', 'error', 'running']);

// The helper's own code before its words for the owner: it stays in the run's details and in the log.
const START_CODE = /^Codex app-server startup failed \([^)]*\)/;
// Details of a start that tell the owner nothing: that code alone, another code, or the helper's own note.
const NO_WORDS = new RegExp(`${START_CODE.source}$|^[a-z][a-z0-9]*(?:[._][a-z0-9]+)+$`
  + '|^(?:worker ended without execution evidence|helper ended before confirmation(?: \\([^)]*\\))?)$');
const PROGRAM_GONE = /^(?:disconnected|closed|write_failed|process_(?:exited|failed))$/;
function startSummary(detail, agent, remote) {
  if (remote) return NO_WORDS.test(detail) ? '远程角色未能启动，请重试。' : `角色未能启动。${detail}`;
  if (!NO_WORDS.test(detail)) return startFailure({ message: detail }, agent);
  const said = startFailure({ message: detail }, agent), name = adapterOf(agent)?.manifest.label ?? '角色使用的 CLI';
  return said === `角色未能启动。${detail}` ? `${name} 没有启动成功。请再试一次；如果仍然这样，请检查它能否正常启动。` : said;
}

function failureSummary(failure, event, { remote = false, agent } = {}) {
  if (!failure) return '';
  const reason = failure.reason ?? event?.reason ?? null;
  const exitCode = failure.exitCode !== undefined ? failure.exitCode : event?.exitCode;
  const detail = String(failure.detail ?? event?.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const stoppedBy = failure.stoppedBy ?? (reason === 'killed' ? event?.stoppedBy : undefined);
  if (settledState({ reason, exitCode, detail, stoppedBy }) !== 'failed') return '';
  if (detail) {
    if (/[一-鿿]/.test(detail)) return detail.replace(new RegExp(START_CODE.source + '：'), '');
    const cliAgent = agent ?? failure.agent ?? event?.agent ?? null;
    if (reason === 'unconfirmed') {
      if (missingCli(detail, cliAgent)) return remote ? '找不到这个角色需要的 CLI，请先在远程服务器上安装。' : '找不到这个角色需要的 CLI，请先安装。';
      if (remote && authFailure('', detail)) return '这个角色使用的 CLI 在远程服务器上尚未登录，请先登录后重试。';
      if (remote && permissionFailure('', detail, cliAgent)) return '远程角色启动被拒绝，请检查权限后再试。';
      return startSummary(detail.replace(/^run_failed: /, ''), cliAgent, remote);
    }
    if (PROGRAM_GONE.test(detail)) return '成员的程序意外结束了，这次任务没有做完。';
    return NO_WORDS.test(detail) ? '执行失败。' : `执行失败。${detail}`;
  }
  const refusal = failure.refusal ?? event?.refusal ?? event?.refused?.[0]?.reason ?? null;
  if (reason === 'unconfirmed') return remote ? '远程角色未能确认启动，请重试。' : '角色未能确认启动。';
  if (reason === 'permission') return refusal ? `未完成：操作被拒绝（${refusal}）。` : '未完成：操作被拒绝';
  if (reason === 'restart-interrupted') return '应用重启时中断';
  if (reason === 'capacity') return '角色未能启动。达到容量上限。';
  if (reason === 'no-result') return '执行失败。角色未交回结果。';
  return '执行失败。';
}

// `remoteAnswer` is the role's words as an SSH run's end brought them: main's memory holds no record of a run on a server.
function handback(result, event, remoteAnswer, failure, options) {
  const run = result?.run;
  const decisions = parsed(run?.needs_decision_json), approvals = rowsOf(run?.needs_approval_json);
  const approvalText = [approvals[0]?.action, approvals[0]?.reason].filter(Boolean).join('\n').slice(0, 600);
  const count = status => result?.checks?.find(check => check.status === status)?.count ?? 0;
  const raw = run?.answer_text ?? (typeof remoteAnswer === 'string' ? remoteAnswer : '');
  const summary = raw.trim() ? raw : failureSummary(failure, event, options);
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
    ...(approvals.length && { needsApproval: approvals.length, ...(approvalText && { approvalText }) }),
    ...(mentionsOwner && { mentionsOwner: true, ownerMentionExcerpt: mention?.excerpt ?? event?.ownerMentionExcerpt ?? '' }),
    needsDecision: decisions?.length ?? (event?.needsDecision || run?.answer_source === 'legacy-heading' ? 1 : 0) };
}

module.exports = { teamFor, callRun, registeredRuns, rosterRuns, reconcileRoster, handback, failureSummary, ownerRunBinding, passThroughBinding };
