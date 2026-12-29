// Only the desktop changes this private conversation record. A synchronous read and atomic replacement keep simultaneous
// handbacks and waivers together. The signed run list proves origin at handback, before a read result can age out of it.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('./storage.cjs');
const { roleConversation, readLeadRolesSync, readLeadTurn, completedLeadTurn } = require('../agents/lead-runs.cjs');
const { baseSeatId } = require('../routing/seat-rules.mjs');

const CHANNEL_ID = /^[a-f\d]{64}$/;
const LAST_ROUND_LIMIT = 256, NAMED_CHECK_LIMIT = 256, WAIVE_LIMIT = 100, WHY_LIMIT = 100, DETAIL_LIMIT = 3000;
const RUN_ID = /\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/gi;
const pending = risk => !risk.reason && !risk.checkedBy;
const risksOf = state => state.rounds.flatMap(round => round.risks);
// A reminder's key stands for exactly the runs its text names, so one that was refused can never hold back a later one.
const keyOf = ids => `risk-${createHash('sha256').update(ids.join()).digest('hex')}`;
const readable = round => Array.isArray(round?.risks) && round.risks.every(risk => typeof risk?.id === 'string');
// A damaged round or named check is skipped, so it cannot stop the reminders of the others.
function load(file) {
  const state = readJson(file, { version: 1, rounds: [] }, { validate: data => data?.version === 1 && Array.isArray(data.rounds) });
  const named = [state.named ?? []].flat().filter(run => Array.isArray(run?.runIds));
  return { ...state, rounds: state.rounds.filter(readable), named };
}
// A role's words inside a notice: one short line without the brackets and quotes that could end it or start another.
function quotable(text) {
  const line = Array.from(text.replace(/[\s\p{C}]+/gu, ' ').replace(/[[\]]/g, '').replaceAll('"', "'").trim());
  return line.length > WHY_LIMIT ? line.slice(0, WHY_LIMIT - 1).join('') + '…' : line.join('');
}
// Every kind a run flagged, each with its first reason and how many more it has, so a grave kind is never cut off.
function flagsOf(risks) {
  const flags = new Map();
  for (const { kind, why } of risks) {
    if (flags.has(kind)) flags.get(kind).more++;
    else flags.set(kind, { kind, why: quotable(why), more: 0 });
  }
  return [...flags.values()];
}
// A record of 1.7.5-beta.5 or earlier has no flags: its run is named alone. Past DETAIL_LIMIT a run lists its kinds only.
function runList(risks) {
  let room = DETAIL_LIMIT;
  return risks.map(({ id, flags }) => {
    const known = Array.isArray(flags) ? flags.filter(flag => typeof flag?.kind === 'string' && typeof flag.why === 'string') : [];
    if (!known.length) return id;
    const full = known.map(({ kind, why, more }) => `${kind} "${why}"${more ? ` +${more} more` : ''}`).join('; ');
    const detail = full.length <= room ? full : known.map(flag => flag.kind).join('; ');
    room -= detail.length;
    return `${id} (${detail})`;
  }).join(', ');
}
// One line that ends with a full stop: lead-runs.cjs knows Agentrix's own notices by that form.
function prompt(risks, seats) {
  const ids = risks.map(risk => risk.id);
  const waive = `waive_check with runIds${ids.length > WAIVE_LIMIT ? ` (at most ${WAIVE_LIMIT} a call)` : ''} and a reason.`;
  return `[Agentrix] Risk check ${ids[0]}: high-risk changes are neither checked nor waived, runs ${runList(risks)}. `
    + (seats.length ? `For what the runs' own tests show or the task does not ask for, call ${waive} Give the rest now, without waiting for other parts, to a readOnly check by ${seats.join(' or ')}.`
      : `This team has no seat that checks: name these ids in full in another readOnly role's brief, or record another review with ${waive}`)
    + ' Without a check, what was in the code before this task and nobody changed in it, or plain text escaping without a trust boundary, may also be waived; '
    + 'overwriting or deleting data and effects across modules may not.';
}
function hasFile(session, name) {
  if (!session?.bootstrapFile || !CHANNEL_ID.test(session.roleDeliveryId)) return false;
  const file = path.join(path.dirname(path.dirname(session.bootstrapFile)), 'role-delivery', session.roleDeliveryId, name);
  return !!fs.lstatSync(file, { throwIfNoEntry: false });
}
const hasRiskFile = session => hasFile(session, 'risk-checks.json');

// The latest successful run of a seat that checks covers every change of this conversation that ended before it started, so never its
// own. In a team without such a seat a read-only run covers those its brief names. A change can hand back after its check.
function settle(state) {
  let latest;
  for (const { check } of state.rounds) if (check?.startedAt > (latest?.startedAt ?? -1)) latest = check;
  for (const risk of risksOf(state).filter(pending)) {
    const check = latest?.startedAt > risk.endedAt ? latest
      : state.named.find(run => run.startedAt > risk.endedAt && run.runIds.includes(risk.id));
    if (check) risk.checkedBy = check.id;
  }
}

function recordEnd(state, roundId, { id, startedAt, endedAt, checking, runIds, flags }) {
  let round = state.rounds.find(row => row.id === roundId), changed = false;
  if (!round) state.rounds.push(round = { id: roundId, risks: [] });
  const checked = Number.isSafeInteger(startedAt) && startedAt <= endedAt;
  if (checked && checking && startedAt > (round.check?.startedAt ?? -1)) {
    round.check = { id, startedAt, endedAt };
    changed = true;
  }
  if (checked && runIds.length && !state.named.some(run => run.id === id)) {
    state.named = [...state.named, { id, startedAt, runIds }].slice(-NAMED_CHECK_LIMIT);
    changed = true;
  }
  if (flags && !round.risks.some(item => item.id === id)) {
    round.risks.push({ id, endedAt, flags });
    changed = true;
  }
  if (changed) settle(state);
  return changed;
}

// The runs of this conversation a role's own brief names in full. A brief that cannot be read names none, so the reminder stays.
function namedRuns(run, { state }, runs) {
  try {
    const brief = fs.readFileSync(path.join(run.artifacts.folder, 'brief.md'), 'utf8');
    const named = new Set((brief.match(RUN_ID) ?? []).map(id => id.toLowerCase()));
    return [...new Set([...runs, ...risksOf(state)].map(({ id }) => id))].filter(id => id !== run.id && named.has(id));
  } catch { return []; }
}

// A late receipt belongs to the conversation that prepared the notice, even after a switch, and only to the runs the notice named.
function mark(file, ids, field) {
  const state = load(file), rows = risksOf(state).filter(risk => ids.includes(risk.id) && !risk[field]);
  if (!rows.length) return;
  for (const risk of rows) risk[field] = true;
  writeJson(file, state);
}

// Compat (remove after 1.7.4): 1.7.3 kept one reminder and one warning on each round. Its reminder named one run and stood for all.
function upgrade(round, received) {
  const { wake, warned } = round;
  if (!wake && !warned) return;
  if (warned || wake.sent || received(wake.key)) for (const risk of round.risks) risk.asked = true;
  if (warned) for (const risk of round.risks.slice(0, wake?.warnedCount)) risk.warned = true;
  delete round.wake;
  delete round.warned;
}

function createRiskChecks(deps, running) {
  const now = deps.now ?? Date.now, lastRounds = new Map();
  const received = (s, id, kind) => deps.hasRoleNotice?.(s.terminalId, { id, kind });
  const checkers = project => deps.routing.seatsInfo(project.id).fresh ?? [];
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
    const state = load(file);
    for (const round of state.rounds) upgrade(round, key => received(session, key, 'system'));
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
    const seats = checkers(project);
    // A launch can still carry the `false` of the dropped setting.
    const checking = run.fresh === true || seats.includes(run.baseSeat ?? baseSeatId(run.seat));
    const runIds = run.readOnly && !checking && !seats.length ? namedRuns(run, ctx, runs) : [];
    // What a read-only run lists is what it found, not a change of its own.
    const risky = !run.readOnly && Array.isArray(result.risks) && result.risks.length > 0;
    if (!checking && !runIds.length && !risky) return;
    const { state } = ctx;
    // An automatic turn after restart has no in-memory owner. The signed launches survive an interrupted turn.
    state.current = runs.findLast(item => item.ownerRound)?.ownerRound ?? state.current ?? lastRounds.get(s.roleDeliveryId) ?? run.leadTurn ?? event.id;
    const id = run.ownerRound ?? state.current;
    const start = run.startedAt ?? event.startedAt ?? s.calls?.calls?.get(event.id)?.startedAt ?? run.calledAt;
    const end = { id: event.id, startedAt: start, endedAt: event.endedAt ?? run.endedAt ?? now(), checking, runIds,
      flags: risky ? flagsOf(result.risks) : null };
    if (recordEnd(state, id, end)) writeJson(ctx.file, state);
    return risky ? () => mark(ctx.file, [event.id], 'sent') : undefined;
  }

  // A later member of the same batch may have checked an earlier one. Read what is still due just before sending.
  function lines(s, project, ends) {
    const ids = ends.filter(end => end.riskReceipt).map(end => end.event.id);
    if (!ids.length || !hasRiskFile(s)) return [];
    try {
      const ctx = open(s, project), due = ctx ? risksOf(ctx.state).filter(risk => pending(risk) && ids.includes(risk.id)) : [];
      return due.length ? [prompt(due, checkers(project))] : [];
    } catch (error) { deps.report(error); return []; }
  }

  function waiveCheck(session, project, { runIds, reason }) {
    const ctx = session?.cliActive && hasRiskFile(session) ? open(session, project) : null;
    const selected = new Set(runIds), rows = ctx ? risksOf(ctx.state).filter(risk => selected.has(risk.id)) : [];
    // One that a check or an earlier waiver settled meanwhile, or that never had a risk, does not hold up the others of the same call.
    const waivable = rows.filter(risk => pending(risk) || risk.reason === reason.trim());
    if (!waivable.length) return { available: false, reason: 'risk_check_not_pending' };
    for (const risk of waivable) risk.reason = reason.trim();
    settle(ctx.state);
    writeJson(ctx.file, ctx.state);
    const waived = waivable.map(risk => risk.id), left = [...selected].filter(id => !waived.includes(id));
    return { available: true, runIds: waived, ...(left.length && { notPending: left }) };
  }

  // The open risks of every round whose handbacks have all reached the lead.
  const told = (s, risk) => risk.sent || received(s, risk.id, 'finished');
  const openRisks = ({ session, state }) => state.rounds.map(round => round.risks.filter(pending))
    .filter(risks => risks.every(risk => told(session, risk))).flat();

  // What a reminder would name now: the open ones the lead was not asked about yet.
  const due = ctx => openRisks(ctx).filter(risk => !risk.asked).map(risk => risk.id);

  function remind({ session: { terminalId, roleDeliveryId }, file }, project, ids) {
    const key = keyOf(ids);
    // A switch or reconnect can replace the session while the reminder is held, but only its conversation takes it.
    const current = () => {
      const session = deps.sessions.get(terminalId);
      return session?.roleDeliveryId === roleDeliveryId ? open(session, project) : null;
    };
    return deps.deliverSystemNotice(deps.sessions.get(terminalId), project, {
      key, riskReceipt: () => mark(file, ids, 'asked'),
      // Asked before every attempt to send. Once other runs are due, a reminder of its own that names those takes this one's place.
      expired() {
        const ctx = current(), next = ctx ? due(ctx) : ids;
        if (keyOf(next) === key) return false;
        if (next.length) remind(ctx, project, next);
        return true;
      },
      get text() {
        const ctx = current(), risks = ctx ? risksOf(ctx.state) : [];
        return ctx ? prompt(ids.map(id => risks.find(risk => risk.id === id) ?? { id }), checkers(project)) : '';
      },
    });
  }

  function resume(s, project) {
    if (!hasRiskFile(s)) return;
    const ctx = open(s, project);
    const ids = ctx ? due(ctx) : [];
    if (!ids.length || running(s.terminalId) || readLeadTurn(s.bootstrapFile)) return;
    return remind(ctx, project, ids);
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
    const ids = due(ctx), unwarned = openRisks(ctx).filter(risk => !risk.warned);
    if (!unwarned.length || running(s.terminalId)) return;
    if (ctx.runs().some(run => run.leadTurn === turnId && !run.end && !received(s, run.id, 'finished'))) return;
    // The router finishes publishing the turn before the reminder can start another one.
    if (ids.length) return Promise.resolve().then(() => remind(ctx, project, ids));
    for (const risk of unwarned) risk.warned = true;
    writeJson(ctx.file, state);
    // A notice item is shown in the conversation, excluded from the lead's result and never sent to the provider.
    turn.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '高风险改动未经独立检查。' } },
      { itemId: `notice:risk-${unwarned[0].id}` });
  }

  return { observe, lines, waiveCheck, turnEnded, resume };
}

module.exports = { createRiskChecks };
