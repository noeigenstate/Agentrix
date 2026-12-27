// Only the desktop changes this private conversation record. A synchronous read and atomic replacement keep simultaneous
// handbacks and waivers together. The signed run list proves origin at handback, before a read result can age out of it.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./storage.cjs');
const { roleConversation, readLeadRolesSync, readLeadTurn, completedLeadTurn } = require('../agents/lead-runs.cjs');
const { baseSeatId } = require('../routing/seat-rules.mjs');
const { changedCount } = require('./role-batches.cjs');

const CHANNEL_ID = /^[a-f\d]{64}$/;
const RUN_ID = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/g;
const KEPT = 256;
const LOOK_MS = 10_000;
// How long an ended role whose handback has not reached the lead yet still holds the reminder that will name it too.
const HOLD_MS = 5 * 60_000;
const PLACE_CHARS = 120;
const LEFT_ITEMS = 5;
// Only for these can an acceptance test the lead names stand in for the check.
const TESTABLE = new Set(['concurrency', 'crash-recovery']);
const testable = ({ points }) => !!points?.length && points.every(({ kind }) => TESTABLE.has(kind));
// The control channel takes run ids and a reason only, so waive_check (role-tools.cjs) sends its basis before the reason. It takes
// the separator out of the lead's own words, so no wording of a reason reads as a basis.
const BASIS = /^(acceptance-test|owner-declined|checked-elsewhere)\x1f/;
const CHECK_REQUIRED = 'An acceptance test or a reason without a basis does not clear this risk: start one independent check whose brief names this run.';
const pending = risk => !risk.reason && !risk.checkedBy;
const unasked = round => round.risks.filter(risk => pending(risk) && !risk.asked);
const unanswered = round => round.risks.filter(risk => pending(risk) && risk.asked && !risk.warned);

// A role's words stay inside the reminder's one line, which is recognized as Agentrix's own by its form.
const word = value => String(value ?? '').replace(/\[Agentrix\]/gi, 'Agentrix').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
function cut(text) {
  const chars = [...text];
  return chars.length > PLACE_CHARS ? chars.slice(0, PLACE_CHARS).join('') + '…' : text;
}
const placeOf = ({ kind, where }) => `${kind || 'unknown risk'} (${cut(where) || 'place not given'})`;
// One folder is the other or holds it.
const nested = (a, b) => [path.relative(a, b), path.relative(b, a)].some(step => !path.isAbsolute(step) && step.split(path.sep)[0] !== '..');
const trimmed = risk => ({ kind: word(risk?.kind), where: word(risk?.where) });
// Why a check settles nothing, or with `open` not all its runs, and what it left, for their next reminder. Null for one that did its
// work: what it lists in `unverified` is no named risk. The risks of one that `wrote`, or may have (a null count), are its own change's.
function shortfall(clean, event, result, risks, wrote) {
  const asks = event.needsDecision === true || [result?.needsDecision, result?.needsApproval].some(list => Array.isArray(list) && list.length);
  const why = wrote && event.filesChangedCount !== null ? 'changed project files' : !clean ? 'did not end normally'
    : asks ? 'has a question or request for you' : wrote ? 'left no record of whether it changed project files' : null;
  if (!why && !risks.length) return null;
  const all = !why || !Array.isArray(result?.verification?.unverified) ? [] : result.verification.unverified.map(word).filter(Boolean);
  const left = [...(wrote ? [] : risks).map(risk => `${placeOf(trimmed(risk))}: ${word(risk?.why)}`), ...all];
  return { ...(why ? { why } : { open: risks.map(trimmed) }), left: left.slice(0, LEFT_ITEMS).map(cut), more: Math.max(0, left.length - LEFT_ITEMS) };
}
function shortLine({ id, missed: { why, left, more } }) {
  const list = `${left.join('; ')}${more ? `; and ${more} more` : ''}.`;
  const said = !why ? `left named risks unchecked or unresolved: ${list}`
    : `${why} and settles nothing. ${left.length ? 'It left unchecked: ' + list : 'It did not say what it left unchecked.'}`;
  return `Check ${id} ${said} ${why ? 'Check the rest' : 'Fix what is broken and have it checked,'} or call waive_check with its basis and your reason.`;
}
function prompt(risks, { checks = [], failing }, seats) {
  const rows = risks.map(({ id, points }) =>
    `run ${id}: ${points?.map(placeOf).join(', ') || 'high-risk change'}`);
  const tested = risks.filter(testable).map(risk => risk.id);
  return [`[Agentrix] Risk check ${risks[0].id}: this round's changes need one check. ${rows.join('; ')}.`,
    ...checks.filter(check => check.missed && risks.some(risk => risk.missed === check.id)).map(shortLine),
    ...(failing ? [failing.unknown ? 'The result of the whole tests is unknown: their last run did not finish. Run them first.'
      : 'The last run of the whole tests failed and none has passed since: fix that first.'] : []),
    'Start one check of all these points and nothing else, naming every run id in its brief.',
    seats.length ? `Only a check by these seats counts: ${seats.join(', ')}. Start it readOnly: a run that changes project files settles nothing.`
      : 'No seat of this team can make a check that counts: ask the owner to add one, or call waive_check with its basis and your reason.',
    tested.length ? `Only for run${tested.length > 1 ? 's' : ''} ${tested.join(', ')} can waive_check with a named acceptance test replace it.`
      : 'No acceptance test replaces it.',
    "In the same round fix each blocking problem under its run's task_id or say why not; the same reviewer rechecks only that fix. The rest goes to the owner.",
  ].join(' ');
}
function hasFile(session, name) {
  if (!session?.bootstrapFile || !CHANNEL_ID.test(session.roleDeliveryId)) return false;
  const file = path.join(path.dirname(path.dirname(session.bootstrapFile)), 'role-delivery', session.roleDeliveryId, name);
  return !!fs.lstatSync(file, { throwIfNoEntry: false });
}
const hasRiskFile = session => hasFile(session, 'risk-checks.json');

// The named runs a check leaves unsettled. An open risk belongs to the runs that declared it in that place, else to those with its
// kind, else to them all: a reviewer's other wording costs one more reminder and never loses the risk.
function leftBy({ missed }, named) {
  if (!missed?.open) return missed ? named : [];
  const alike = [(a, b) => placeOf(a) === placeOf(b), (a, b) => a.kind === b.kind];
  return missed.open.flatMap(risk => alike.map(same => named.filter(({ points }) => points?.some(point => same(point, risk))))
    .find(rows => rows.length) ?? named);
}
// A check settles every run that had handed back before it started and whose id its brief names, whichever end gets here first.
// One that stopped short settles none, and one that hands back named risks as open none of those, also when an earlier check had:
// these runs are due for one more reminder.
function settleChecked({ rounds, checks = [] }) {
  const all = rounds.flatMap(round => round.risks);
  const read = checks.map(check => {
    const named = all.filter(risk => risk.endedAt < check.startedAt && check.runIds.includes(risk.id));
    return { check, named: new Set(named), left: new Set(leftBy(check, named)) };
  });
  for (const round of rounds) {
    for (const risk of round.risks.filter(item => !item.reason)) {
      const rows = read.filter(({ named }) => named.has(risk)), last = rows.at(-1)?.check;
      const reopened = Math.max(-1, ...rows.filter(({ check, left }) => check.missed?.open && left.has(risk)).map(({ check }) => check.startedAt));
      const done = rows.find(({ check, left }) => !left.has(risk) && check.startedAt > reopened)?.check;
      if (done && !risk.checkedBy) Object.assign(risk, { checkedBy: done.id, checkedAt: done.endedAt });
      else if (!done && last && risk.missed !== last.id) {
        risk.missed = last.id;
        for (const key of ['asked', 'checkedBy', 'checkedAt']) delete risk[key];
      }
    }
    if (!unasked(round).length) delete round.wake;
  }
}
function namedRuns(run) {
  try { return [...new Set(fs.readFileSync(path.join(run.artifacts.folder, 'brief.md'), 'utf8').match(RUN_ID))]; } catch { return []; }
}

// The reviewer rechecks a fix itself, so within its round the fix asks only for a risk or a place the checked work did not have.
// Only a run that continues the checked task is a fix: new work can change the same files.
function duePoints(round, run, startedAt, risks) {
  const checked = round.risks.filter(risk => risk.checkedAt < startedAt && run.taskId && run.taskId === risk.taskId);
  const same = ({ kind, where }) => JSON.stringify([kind, where]), known = new Set(checked.flatMap(risk => risk.points ?? []).map(same));
  return risks.map(trimmed)
    .filter(point => !point.kind || !point.where || !known.has(same(point)));
}

// An automatic turn after a restart can put a run seen before in another round: it stays where it was first kept.
function keepRisks(rounds, roundId, { id, taskId }, { startedAt, endedAt, risks }) {
  if (!risks.length || rounds.some(round => round.risks.some(risk => risk.id === id))) return false;
  const round = rounds.find(row => row.id === roundId) ?? { id: roundId, risks: [] }, points = duePoints(round, { taskId }, startedAt, risks);
  if (!points.length) return false;
  if (!rounds.includes(round)) rounds.push(round);
  round.risks.push({ id, endedAt, points, ...(taskId && { taskId }) });
  return true;
}

// A late receipt belongs to the conversation that prepared the notice, even after a switch.
function mark(file, ids, fields) {
  const state = readJson(file, null);
  let changed = false;
  for (const round of state?.rounds ?? []) {
    const rows = round.risks.filter(risk => ids.includes(risk.id));
    changed ||= rows.length > 0;
    for (const risk of rows) Object.assign(risk, fields);
    if (rows.length && fields.asked) delete round.wake;
  }
  if (changed && fields.asked) delete state.failing?.told;
  if (changed) writeJson(file, state);
}

// Compat (remove after 1.7.4): the reminder and the warning were kept on the round, for its first `warnedCount` risks.
function upgrade(round, received) {
  const { wake, warned } = round;
  if (!warned && !wake?.sent && !(wake && received(wake.key))) return;
  for (const risk of round.risks.slice(0, wake?.warnedCount)) Object.assign(risk, { asked: true, ...(warned && { warned: true }) });
  delete round.wake;
  delete round.warned;
}

function keep(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > KEPT) map.delete(map.keys().next().value);
}

// rerunTests(terminalId, cwd, failedCode) runs the project's tests again (role-batches.cjs).
function createRiskChecks(deps, rerunTests) {
  const now = deps.now ?? Date.now, lastRounds = new Map(), watches = new Map(), looked = new Set();
  // Of roles this pane's calls do not know: null for one without a record, 'ended' for one whose handback is still to come.
  const receipts = new Map(), endedSince = new Map(), retesting = new Map();
  const every = deps.everyRoleBatch ?? ((check, ms) => { const timer = setInterval(check, ms); timer.unref?.(); return () => clearInterval(timer); });
  const received = (s, id, kind = 'finished') => deps.hasRoleNotice?.(s.terminalId, { id, kind });
  const callsOf = id => (deps.sessions.get(id)?.calls || deps.AgentCalls?.forTerminal(deps.sessions, id))?.calls ?? new Map();
  function open(session, project) {
    if (!session?.nativeStructured || !session.bootstrapFile || session.nativeSpec?.leadScopePending || project?.kind !== 'local' || deps.quitting
      || deps.sessions.get(session.terminalId) !== session || !deps.routing?.seatsInfo(project.id)?.conductor) return;
    const channel = roleConversation(session.bootstrapFile, project.path);
    if (!channel || channel.id !== session.roleDeliveryId || channel.sessionKey !== session.sessionKey || channel.projectId !== session.terminalId) return;
    const file = path.join(channel.root, 'risk-checks.json');
    const state = readJson(file, { version: 1, rounds: [] }, { validate: data => data?.version === 1 && Array.isArray(data.rounds) });
    for (const round of state.rounds) upgrade(round, key => received(session, key, 'system'));
    let runs;
    return { session, state, file, runs: () => runs ??= readLeadRolesSync(session.bootstrapFile, {
      terminalId: session.terminalId, sessionKey: session.sessionKey, projectPath: project.path,
    }) };
  }

  const seatsOf = project => deps.routing.seatsInfo(project.id).fresh ?? [];

  // The working tree does not say who changed it: with any other role in the folder during the run, the change may be that role's.
  function ranAlone({ state, runs }, { id, cwd }, startedAt, endedAt) {
    const signed = new Map(runs().map(run => [run.id, run])), calls = new Map([...deps.sessions.keys()].flatMap(pane => [...callsOf(pane)]));
    const kept = new Map(state.rounds.flatMap(round => round.risks).map(risk => [risk.id, risk.endedAt]));
    return ![...new Set([...signed.keys(), ...calls.keys()])].some(other => {
      const run = signed.get(other), call = calls.get(other), folder = run?.cwd ?? call.cwd;
      if (other === id || !run && !call.dispatch || !folder || !nested(folder, cwd)) return false;
      return (run?.startedAt ?? call?.startedAt ?? run?.calledAt) < endedAt
        && (run?.endedAt ?? call?.finishedAt ?? kept.get(other) ?? run?.observedEndAt ?? Infinity) > startedAt;
    });
  }

  // An end rebuilt after its message was lost (dispatch-intake.cjs dispatchLost) names no count, so a check's comes from its receipt.
  // Null: unknown. A signed end without a count means none.
  // Null when there is nothing to read back: such an end goes on without waiting, or its round's completion would be told first.
  function recounted(s, project, event) {
    const run = event.filesChangedCount === undefined && open(s, project)?.runs().find(item => item.id === event.id);
    if (!run?.readOnly) return null;
    return Promise.resolve().then(() => deps.readRoleReceipt?.(run.cwd, run.id)).catch(() => null)
      .then(receipt => ({ ...event, filesChangedCount: changedCount(receipt?.ended) }));
  }

  // The returned receipt records that the lead has the handback.
  function observe(s, project, event, result) {
    const clean = event.reason === 'exit' && (event.exitCode == null || event.exitCode === 0) && result?.source === 'finish-role';
    // A role that crashes or is stopped after its handback still made the changes it declared there.
    const reported = Array.isArray(result?.risks) ? result.risks : [];
    const ctx = open(s, project);
    if (!ctx) return;
    const runs = ctx.runs(), run = runs.find(item => item.id === event.id);
    if (run?.origin !== 'lead' || run.ownerMessageId) return;
    // A run that may change files does work, whatever its seat: that needs a check and is none.
    const checking = run.readOnly === true && (run.fresh ?? deps.routing.seatsInfo(project.id).fresh?.includes(run.baseSeat ?? baseSeatId(run.seat))) === true;
    if (!checking && !reported.length) return;
    const { state } = ctx;
    // An automatic turn after restart has no in-memory owner. The signed launches survive an interrupted turn.
    state.current = runs.findLast(item => item.ownerRound)?.ownerRound ?? state.current ?? lastRounds.get(s.roleDeliveryId) ?? run.leadTurn ?? event.id;
    const startedAt = run.startedAt ?? event.startedAt ?? s.calls?.calls?.get(event.id)?.startedAt ?? run.calledAt;
    const endedAt = event.endedAt ?? run.endedAt ?? now();
    const wrote = checking && (event.filesChangedCount === null || event.filesChangedCount > 0 && ranAlone(ctx, run, startedAt, endedAt));
    const missed = checking && shortfall(clean, event, result, reported, wrote);
    // An end first heard without its result can be heard again with it.
    const prior = state.checks?.find(check => check.id === run.id), named = checking ? prior?.runIds ?? namedRuns(run) : [];
    const runIds = !prior || prior.missed?.why && !missed?.why ? named : [];
    // A check lists the named risks it left open. A role that checks no run lists those of its own change.
    const checks = state.rounds.some(round => round.risks.some(risk => named.includes(risk.id) && risk.endedAt < startedAt));
    if (runIds.length) state.checks = [...(state.checks ?? []).filter(check => check !== prior), { id: run.id, startedAt, endedAt, runIds, ...(missed && { missed }) }];
    // The signed list does not learn the task of a run that waited past its launch without a given one; its start names it.
    const work = { id: run.id, taskId: run.taskId ?? callsOf(s.terminalId).get(run.id)?.taskId };
    if (keepRisks(state.rounds, run.ownerRound ?? state.current, work, { startedAt, endedAt, risks: checks && !wrote ? [] : reported }) || runIds.length) {
      settleChecked(state);
      writeJson(ctx.file, state);
    }
    return reported.length ? () => mark(ctx.file, [event.id], { sent: true }) : undefined;
  }

  // The lead is not told of a clean end of a role that answers the owner, so its risks are looked for here.
  const ownerFacing = ({ runs }) => runs().filter(run => run.origin === 'lead' && run.toOwner && !run.ownerMessageId && !looked.has(run.id));
  async function readOwnerFacing(ctx, project) {
    const { session } = ctx, calls = callsOf(session.terminalId);
    for (const run of ownerFacing(ctx)) {
      const call = calls.get(run.id);
      if (call ? !call.done && !call.reviewed : !run.end && receipts.get(run.id) === 'running') {
        watch(session.terminalId, project);
        continue;
      }
      const result = await deps.readLeadHandback?.(session, project, run.id);
      // The pane can move to another conversation during the read; this one looks again when it is back.
      if (!result || open(session, project)?.file !== ctx.file) continue;
      observe(session, project, { id: run.id, endedAt: call?.finishedAt }, result)?.();
      looked.add(run.id);
    }
  }

  // The roles that can still add to the round's reminder: its own, and a check of any round. One the lead is not told of
  // (it answers the owner) would hold the reminder with nothing to release it. `ended`: those whose handbacks go out now.
  function openRoles({ session, runs }, round, ended) {
    const calls = callsOf(session.terminalId), signed = new Map(runs().map(run => [run.id, run]));
    const strange = [...calls].filter(([id, call]) => call.dispatch && !call.done && !signed.has(id) && !call.roomOwner && !call.toOwner);
    // The lead's tools can read an end before its handback gets here, so the list's word counts only for a role without a call.
    const own = [...signed.values()].filter(run => run.origin === 'lead' && !run.toOwner && !(run.end && !calls.has(run.id)) && !ended.has(run.id)
      && ((run.ownerRound ?? round.id) === round.id || run.fresh === true && run.readOnly) && !received(session, run.id));
    return [...strange.map(([id, call]) => ({ id, call })), ...own.map(({ id, cwd }) => ({ id, cwd, call: calls.get(id) }))];
  }
  // A role that waits for the owner, is stuck or was given up holds nothing: its own risks get a reminder when it ends.
  function holds({ id, call }) {
    if (call ? call.done : receipts.get(id) === 'ended') {
      if (!endedSince.has(id)) keep(endedSince, id, now());
      return now() - endedSince.get(id) < HOLD_MS;
    }
    return call ? !call.awaiting && !call.stuck && !call.reviewed : receipts.get(id) !== null;
  }
  // After a restart only its receipt says whether a role still runs.
  async function readReceipts(ctx) {
    const calls = callsOf(ctx.session.terminalId), due = ctx.state.rounds.filter(round => round.risks.some(pending)).flatMap(round => openRoles(ctx, round, new Set()));
    const writing = ctx.state.failing ? ctx.runs() : ownerFacing(ctx);
    const unknown = [...due, ...writing.filter(run => !run.end)].filter(role => !calls.has(role.id));
    for (const { id, cwd } of new Map(unknown.map(role => [role.id, role])).values()) {
      const receipt = await Promise.resolve().then(() => deps.readRoleReceipt?.(cwd, id, ctx.session.bootstrapFile) ?? null).catch(() => undefined);
      if (receipt !== undefined) keep(receipts, id, receipt && (receipt.ended || receipt.settled || receipt.startFailed ? 'ended' : 'running'));
    }
  }

  // The rounds the lead has every handback of and no role still works on.
  function finishedRounds(ctx, project, ended = new Set()) {
    const due = ctx.state.rounds.filter(round => unasked(round).length);
    const free = due.filter(round => !openRoles(ctx, round, ended).some(holds));
    if (free.length < due.length) watch(ctx.session.terminalId, project);
    return free.filter(round => unasked(round).every(risk => risk.sent || ended.has(risk.id) || received(ctx.session, risk.id)));
  }
  // Code that fails its whole tests changes again before a check is worth its time, so its reminder waits for one more run of them.
  // `told`: that run did not pass either, and the reminder goes and says so.
  const askable = (ctx, project) => ctx.state.failing && !ctx.state.failing.told ? [] : finishedRounds(ctx, project);
  function keepTests({ file, state }, { cwd, code, exitCode }, told) {
    // A run without a result (no script any more, stopped at its limit) proves nothing either way.
    if (exitCode === 0 ? !state.failing : exitCode == null && !(state.failing && told)) return;
    if (exitCode === 0) delete state.failing;
    else state.failing = { cwd, code, ...(told && { told }), ...(exitCode == null && { unknown: true }) };
    writeJson(file, state);
  }
  // Any role of the pane can still change the files the tests read.
  function working({ session, runs }) {
    const calls = callsOf(session.terminalId);
    return [...calls].some(([id, call]) => call.dispatch && !call.done && holds({ id, call }))
      || runs().some(run => !run.end && !calls.has(run.id) && receipts.get(run.id) === 'running');
  }
  // Nobody reports a fix the lead made itself, so the failed tests run again before the reminder goes. Stopped by a new turn, they
  // run again at its end.
  async function retest(ctx, project) {
    const { session: { terminalId }, file, state: { failing: { cwd, code } } } = ctx;
    if (working(ctx)) return watch(terminalId, project);
    const result = await rerunTests(terminalId, cwd, code), current = result && open(deps.sessions.get(terminalId), project);
    if (current?.file !== file || current.state.failing?.cwd !== cwd || current.state.failing.code !== code) return;
    keepTests(current, { cwd, code: result.code ?? code, exitCode: result.exitCode }, true);
  }
  function retestOnce(ctx, project) {
    const id = ctx.session.terminalId;
    if (!retesting.has(id)) retesting.set(id, retest(ctx, project).finally(() => retesting.delete(id)));
    return retesting.get(id);
  }

  // A role can stop holding a reminder without an end the lead is told of, so a held one is looked at again.
  function watch(id, project) {
    if (watches.has(id)) return;
    watches.set(id, every(() => {
      watches.get(id)?.();
      watches.delete(id);
      const s = deps.sessions.get(id);
      return s && !deps.quitting ? resume(s, project, true).catch(deps.report) : undefined;
    }, LOOK_MS));
  }

  // The handbacks that end a round carry its reminder. While the lead's turn runs it can start more roles: the turn's end asks.
  // `tests`: how the whole tests ended that ran for these handbacks.
  function lines(s, project, ends, tests) {
    if (!ends.length || !hasRiskFile(s)) return [];
    try {
      const ctx = open(s, project);
      if (ctx && tests) keepTests(ctx, tests);
      const risks = ctx && !ctx.state.failing && !readLeadTurn(s.bootstrapFile)
        ? finishedRounds(ctx, project, new Set(ends.map(end => end.event?.id))).flatMap(unasked) : [];
      if (!risks.length) return [];
      const [end] = ends, { riskReceipt } = end;
      end.riskReceipt = () => { riskReceipt?.(); mark(ctx.file, risks.map(risk => risk.id), { asked: true }); };
      return [prompt(risks, ctx.state, seatsOf(project))];
    } catch (error) { deps.report(error); return []; }
  }

  // An acceptance test, or a reason without a basis, clears only the risks a test can prove; the other runs are refused one by one.
  function waiveCheck(session, project, { runIds, reason: given }) {
    const [start, basis] = BASIS.exec(given) ?? [''], reason = given.slice(start.length).trim();
    const ctx = session?.cliActive && hasRiskFile(session) ? open(session, project) : null;
    const selected = new Set(runIds), rows = [];
    // Compat (remove after 1.7.4): one run could be kept in two rounds, and every copy still pending is waived.
    for (const round of ctx?.state.rounds ?? []) {
      for (const risk of round.risks) if (selected.has(risk.id) && (pending(risk) || risk.reason === reason && risk.basis === basis)) rows.push({ round, risk });
    }
    if (!ctx || new Set(rows.map(({ risk }) => risk.id)).size !== selected.size) return { available: false, reason: 'risk_check_not_pending' };
    const refused = new Map();
    for (const { round, risk } of rows) {
      if ((!basis || basis === 'acceptance-test') && pending(risk) && !testable(risk)) {
        refused.set(risk.id, { runId: risk.id, risks: risk.points?.map(placeOf).join(', ') || 'high-risk change', reason: CHECK_REQUIRED });
        continue;
      }
      Object.assign(risk, { reason, ...(basis && { basis }) });
      if (!unasked(round).length) delete round.wake;
    }
    const waived = [...selected].filter(id => !refused.has(id));
    if (waived.length) writeJson(ctx.file, ctx.state);
    return { available: waived.length > 0, ...(waived.length ? { runIds: waived } : { reason: 'risk_check_required' }),
      ...(refused.size && { refused: [...refused.values()] }) };
  }

  // One notice asks for every round that is ready. The first of them keeps its key until the lead has it.
  function wake({ session: { terminalId, roleDeliveryId }, file, state }, project, round) {
    if (!round.wake) {
      const [{ id, missed }] = unasked(round);
      round.wake = { key: `risk-${id}${missed ? ':' + missed : ''}` };
      writeJson(file, state);
    }
    const { key } = round.wake;
    let ids = [];
    return deps.deliverSystemNotice(deps.sessions.get(terminalId), project, {
      key, riskReceipt: () => mark(file, ids, { asked: true }),
      // A switch or reconnect can replace the session while this notice waits. Only its conversation can take it.
      get text() {
        const session = deps.sessions.get(terminalId), ctx = session?.roleDeliveryId === roleDeliveryId ? open(session, project) : null;
        const rounds = ctx ? askable(ctx, project) : [];
        if (!rounds.some(row => row.wake?.key === key)) return '';
        const risks = rounds.flatMap(unasked);
        ids = risks.map(risk => risk.id);
        return prompt(risks, ctx.state, seatsOf(project));
      },
    });
  }

  // `testing`: failed tests can run again now. A caller others wait for leaves that to the next look.
  async function resume(s, project, testing = false) {
    const ready = () => (hasRiskFile(s) || hasFile(s, 'runs.json')) && !readLeadTurn(s.bootstrapFile) ? open(s, project) : null;
    let ctx = ready();
    if (!ctx) return;
    await readReceipts(ctx);
    await readOwnerFacing(ctx, project);
    ctx = ready();
    if (ctx?.state.failing && !ctx.state.failing.told && finishedRounds(ctx, project).length) {
      if (!testing) return watch(s.terminalId, project);
      await retestOnce(ctx, project);
      ctx = ready();
    }
    const [round] = ctx ? askable(ctx, project) : [];
    if (round) await wake(ctx, project, round);
  }

  // Called before publication of the turn end. Do not charge the lead for a handback still in its batch or input queue.
  function turnEnded(spec, turnId) {
    const turn = completedLeadTurn(spec, turnId);
    const s = deps.sessions.get(spec.terminalId), project = deps.store?.findTerminal?.(spec.terminalId)?.project;
    if (!turn || !s || s.nativeRuntimeSessionId !== spec.runtimeSessionId) return;
    // A conversation that never started a role writes nothing: its owner round is kept in memory until the first one.
    if (!hasRiskFile(s) && !hasFile(s, 'runs.json')) {
      if (turn.ownerRound && s.roleDeliveryId && s.nativeStructured && project?.kind === 'local' && !s.nativeSpec?.leadScopePending
        && !deps.quitting && deps.routing?.seatsInfo(project.id)?.conductor) {
        keep(lastRounds, s.roleDeliveryId, turn.ownerRound);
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
    // The turn may have repaired what a reminder still on its way says of the tests.
    if (state.failing?.told) keepTests(ctx, { ...state.failing, exitCode: 1 });
    const [ready] = askable(ctx, project);
    // The router finishes publishing the turn before the wake can start another one.
    if (ready) return Promise.resolve().then(() => wake(ctx, project, ready));
    for (const round of state.rounds) {
      const risks = unanswered(round);
      if (!risks.length || unasked(round).length || openRoles(ctx, round, new Set()).some(holds)) continue;
      for (const risk of risks) risk.warned = true;
      writeJson(ctx.file, state);
      // A notice item is shown in the conversation, excluded from the lead's result and never sent to the provider.
      turn.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '高风险改动未经独立检查。' } },
        { itemId: `notice:risk-${risks[0].id}` });
    }
    const failed = state.failing && finishedRounds(ctx, project).length > 0;
    if (failed || ownerFacing(ctx).length) return Promise.resolve().then(() => resume(s, project, true));
  }

  return { observe, recounted, lines, waiveCheck, turnEnded, resume };
}

module.exports = { createRiskChecks };
