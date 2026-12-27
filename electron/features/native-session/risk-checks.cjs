// Only the desktop changes this private conversation record. A synchronous read and atomic replacement keep simultaneous
// handbacks and waivers together. The signed run list proves origin at handback, before a read result can age out of it.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('./storage.cjs');
const { roleConversation, readLeadRolesSync, readLeadTurn, completedLeadTurn } = require('../agents/lead-runs.cjs');
const { baseSeatId } = require('../routing/seat-rules.mjs');
const { changedCount } = require('./role-batches.cjs');

const CHANNEL_ID = /^[a-f\d]{64}$/;
const RUN_ID = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/g;
const KEPT = 256;
const LOOK_MS = 10_000;
// How long an ended role whose handback has not reached the lead yet still holds a reminder or the warning.
const HOLD_MS = 5 * 60_000;
const PLACE_CHARS = 120;
const WAKE_KEY = 'risk-notice-';
const LEFT_ITEMS = 5;
// Only for these can a test the lead names stand in for the check.
const TESTABLE = new Set(['concurrency', 'crash-recovery']);
const testable = ({ points }) => !!points?.length && points.every(({ kind }) => TESTABLE.has(kind));
// The control channel takes run ids and a reason only, so waive_check (role-tools.cjs) sends its basis before the reason. It takes
// the separator out of the lead's own words, so no wording of a reason reads as a basis.
const BASIS = /^(named-test|owner-declined|checked-elsewhere)\x1f/;
const CHECK_REQUIRED = 'A named test or a reason without a basis does not clear this risk: start one independent check whose brief names this run.';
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
  return `Check ${id} ${said} ${why ? 'Check the rest or call waive_check with its basis and your reason.'
    : 'Check what is unchecked, fix what is broken.'}`;
}
function prompt(risks, { checks = [] }, seats) {
  const rows = list => list.map(({ id, points }) => `run ${id}: ${points?.map(placeOf).join(', ') || 'high-risk change'}`).join('; ');
  const open = risks.filter(risk => risk.found?.length), due = risks.filter(risk => !open.includes(risk));
  const said = [due.length && `this round's changes need a check. ${rows(due)}.`, open.length && `a check left risks open. ${rows(open)}.`];
  const tested = risks.filter(testable).map(risk => risk.id);
  return [`[Agentrix] Risk check ${risks[0].id}: ${said.filter(Boolean).join(' ')}`,
    ...checks.filter(check => check.missed && risks.some(risk => risk.missed === check.id || risk.found?.includes(check.id))).map(shortLine),
    `Start one readOnly check ${due.length ? 'now, beside the tests' : 'only for a risk left unchecked'}. Name every run id; it settles only those.`,
    seats.length ? `Only a check by these seats counts: ${seats.join(', ')}. One that changes files settles nothing.`
      : 'No seat of this team can make a check that counts: ask the owner to add one, or call waive_check with its basis and your reason.',
    tested.length ? `Only for run${tested.length > 1 ? 's' : ''} ${tested.join(', ')} can waive_check with a named test replace it.`
      : 'No named test replaces it.',
    "Fix only blockers, under the checked run's task_id. A risky fix needs its own check, or your review: waive_check both runs with checked-elsewhere and why.",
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
// these runs are due for one more reminder. Checks of one round run side by side: only one started after such a check ended rechecks it,
// so one that ran beside it brings no reminder of its own unless it found something too, and `found` keeps every finding for the text.
function settleChecked({ rounds, checks = [] }) {
  const all = rounds.flatMap(round => round.risks);
  const read = checks.map(check => {
    const named = all.filter(risk => risk.endedAt < check.startedAt && check.runIds.includes(risk.id));
    return { check, named: new Set(named), left: new Set(leftBy(check, named)) };
  });
  for (const round of rounds) {
    for (const risk of round.risks.filter(item => !item.reason)) {
      const rows = read.filter(({ named }) => named.has(risk)), short = rows.filter(({ left }) => left.has(risk)).map(({ check }) => check);
      const open = short.filter(check => check.missed.open), reopened = Math.max(-1, ...open.map(check => check.endedAt));
      const done = rows.find(({ check, left }) => !left.has(risk) && check.startedAt > reopened)?.check;
      if (done && !risk.checkedBy) Object.assign(risk, { checkedBy: done.id, checkedAt: done.endedAt });
      if (done || !short.length) continue;
      risk.found = open.filter(({ endedAt }) => !rows.some(({ check }) => !check.missed?.why && check.startedAt > endedAt)).map(check => check.id);
      const last = short.findLast(check => check.missed.open || check.startedAt > reopened);
      if (risk.missed === last.id) continue;
      risk.missed = last.id;
      for (const key of ['asked', 'checkedBy', 'checkedAt']) delete risk[key];
      // A notice on its way was written before this check: it is not the reminder that says so.
    }
    if (!unasked(round).length) delete round.wake;
  }
}
function namedRuns(run) {
  try { return [...new Set(fs.readFileSync(path.join(run.artifacts.folder, 'brief.md'), 'utf8').match(RUN_ID))]; } catch { return []; }
}

// An automatic turn after a restart can put a run seen before in another round: it stays where it was first kept.
function keepRisks(rounds, roundId, { risks, ...run }) {
  if (!risks.length || rounds.some(round => round.risks.some(risk => risk.id === run.id))) return false;
  const round = rounds.find(row => row.id === roundId) ?? { id: roundId, risks: [] };
  if (!rounds.includes(round)) rounds.push(round);
  round.risks.push({ ...run, points: risks.map(trimmed) });
  return true;
}

// A late receipt belongs to the conversation that prepared the notice, even after a switch.
function mark(file, matches, fields) {
  const state = readJson(file, null);
  let changed = false;
  for (const round of state?.rounds ?? []) {
    const rows = round.risks.filter(matches);
    changed ||= rows.length > 0;
    for (const risk of rows) Object.assign(risk, fields);
    if (rows.length && fields.asked) delete round.wake;
  }
  if (changed) writeJson(file, state);
}

// The lead has these risks as the notice listed them. One a check left open since needs the reminder that says so.
const markAsked = (file, risks) => mark(file, ({ id, missed }) => risks.some(risk => risk.id === id && risk.missed === missed), { asked: true });

// The host notes a notice on its risks before it records the key (`settle` in host.cjs). A recorded wake beside a risk not `asked` thus
// left it out, or a check has failed since: the wake goes and the risk gets a reminder of its own.
// Compat (remove after 1.7.4): the reminder and the warning were kept on the round, for its first `warnedCount` risks.
function upgrade(rounds, received) {
  for (const round of rounds) {
    const { wake, warned } = round;
    if (!warned && !wake?.sent && !(wake && received(wake.key))) continue;
    const told = wake?.key?.startsWith(WAKE_KEY) ? [] : round.risks.slice(0, wake?.warnedCount);
    for (const risk of told) Object.assign(risk, { asked: true, ...(warned && { warned: true }) });
    delete round.wake;
    delete round.warned;
  }
}

function keep(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > KEPT) map.delete(map.keys().next().value);
}

function createRiskChecks(deps) {
  const now = deps.now ?? Date.now, lastRounds = new Map(), watches = new Map(), looked = new Set();
  // Of roles this pane's calls do not know: null for one without a record, 'ended' for one whose handback is still to come.
  const receipts = new Map(), endedSince = new Map();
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
    upgrade(state.rounds, key => received(session, key, 'system'));
    let runs;
    return { session, project, state, file, runs: () => runs ??= readLeadRolesSync(session.bootstrapFile, {
      terminalId: session.terminalId, sessionKey: session.sessionKey, projectPath: project.path,
    }) };
  }

  const seatsOf = project => deps.routing.seatsInfo(project.id).fresh ?? [];
  // A run that may change files does work, whatever its seat: that needs a check and is none.
  const isCheck = (project, run) => run.readOnly === true && (run.fresh ?? seatsOf(project).includes(run.baseSeat ?? baseSeatId(run.seat))) === true;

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
    const checking = isCheck(project, run);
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
    // A change that declared no risk is in no round yet. What a check of it alone finds is that run's risk: the lead knows both.
    const endOf = item => item.endedAt ?? callsOf(s.terminalId).get(item.id)?.finishedAt ?? item.observedEndAt;
    const changes = !checking || checks || wrote ? [] : runs.filter(item => named.includes(item.id) && item.origin === 'lead' && !item.ownerMessageId
      && !item.readOnly && endOf(item) < startedAt);
    const due = changes.length ? changes.map(item => ({ run: item, endedAt: endOf(item), risks: reported, sent: true }))
      : [{ run, endedAt, risks: checks && !wrote ? [] : reported }];
    const kept = due.filter(({ run: { id, ownerRound }, ...row }) => keepRisks(state.rounds, ownerRound ?? state.current, { id, ...row }));
    if (kept.length || runIds.length) {
      settleChecked(state);
      writeJson(ctx.file, state);
    }
    return reported.length ? () => mark(ctx.file, risk => risk.id === event.id, { sent: true }) : undefined;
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

  // The signed roles whose handback the lead does not have yet. One it is not told of (it answers the owner) would hold a reminder
  // or the warning with nothing to release it. `ended`: those whose handbacks go out now.
  function openRoles({ session, runs }, ended = new Set()) {
    const calls = callsOf(session.terminalId);
    // The lead's tools can read an end before its handback gets here, so the list's word counts only for a role without a call.
    return runs().filter(run => run.origin === 'lead' && !run.toOwner && !(run.end && !calls.has(run.id)) && !ended.has(run.id)
      && !received(session, run.id)).map(run => ({ id: run.id, cwd: run.cwd, run, call: calls.get(run.id) }));
  }
  // Those the warning of a round waits for: its own, a check of any round, and a call that is not signed.
  function roundRoles(ctx, round) {
    const signed = new Set(ctx.runs().map(run => run.id));
    const strange = [...callsOf(ctx.session.terminalId)].filter(([id, call]) => call.dispatch && !call.done && !signed.has(id) && !call.roomOwner && !call.toOwner);
    return [...strange.map(([id, call]) => ({ id, call })),
      ...openRoles(ctx).filter(({ run }) => (run.ownerRound ?? round.id) === round.id || isCheck(ctx.project, run))];
  }
  // A role that waits for the owner, is stuck or was given up holds nothing.
  function holds({ id, call }) {
    if (call ? call.done : receipts.get(id) === 'ended') {
      if (!endedSince.has(id)) keep(endedSince, id, now());
      return now() - endedSince.get(id) < HOLD_MS;
    }
    return call ? !call.awaiting && !call.stuck && !call.reviewed : receipts.get(id) !== null;
  }
  // After a restart only its receipt says whether a role still runs.
  async function readReceipts(ctx) {
    const calls = callsOf(ctx.session.terminalId), due = ctx.state.rounds.filter(round => round.risks.some(pending)).flatMap(round => roundRoles(ctx, round));
    const unknown = [...due, ...ownerFacing(ctx).filter(run => !run.end)].filter(role => !calls.has(role.id));
    for (const { id, cwd } of new Map(unknown.map(role => [role.id, role])).values()) {
      const receipt = await Promise.resolve().then(() => deps.readRoleReceipt?.(cwd, id, ctx.session.bootstrapFile) ?? null).catch(() => undefined);
      if (receipt !== undefined) keep(receipts, id, receipt && (receipt.ended || receipt.settled || receipt.startFailed ? 'ended' : 'running'));
    }
  }

  // The risks to ask about now: the lead has the handback, or gets it with this notice, and no check at work can still settle them.
  // Other roles hold none, so a check runs beside those still writing.
  function dueRisks(ctx, ended) {
    const told = ctx.state.rounds.flatMap(unasked).filter(risk => risk.sent || ended?.has(risk.id) || received(ctx.session, risk.id));
    if (!told.length) return told;
    const checks = openRoles(ctx, ended).filter(role => isCheck(ctx.project, role.run) && holds(role))
      .map(({ run, call }) => ({ startedAt: run.startedAt ?? call?.startedAt ?? run.calledAt, runIds: namedRuns(run) }));
    const due = told.filter(risk => !checks.some(check => check.startedAt >= risk.endedAt && check.runIds.includes(risk.id)));
    if (due.length < told.length) watch(ctx.session.terminalId, ctx.project);
    return due;
  }
  // A check can stop holding a reminder without an end the lead is told of, so a held one is looked at again.
  function watch(id, project) {
    if (watches.has(id)) return;
    watches.set(id, every(() => {
      watches.get(id)?.();
      watches.delete(id);
      const s = deps.sessions.get(id);
      return s && !deps.quitting ? resume(s, project).catch(deps.report) : undefined;
    }, LOOK_MS));
  }

  // The notice of a handback carries its reminder. The turn that started the role can still start its check, so that turn's end asks;
  // a later turn takes only the notice's own risks, as its end asks for the others. One a reminder of its own is on its way for is left to that.
  function lines(s, project, ends) {
    if (!ends.length || !hasRiskFile(s)) return [];
    try {
      const ctx = open(s, project), turn = readLeadTurn(s.bootstrapFile), ended = new Set(ends.map(end => end.event?.id));
      const earlier = id => ended.has(id) && ctx.runs().find(run => run.id === id)?.leadTurn !== turn.id;
      const waking = new Set(ctx?.state.rounds.filter(round => round.wake).flatMap(round => round.risks));
      const risks = ctx ? dueRisks(ctx, ended).filter(risk => turn ? earlier(risk.id) : ended.has(risk.id) || !waking.has(risk)) : [];
      if (!risks.length) return [];
      const [end] = ends, { riskReceipt } = end;
      end.riskReceipt = () => { riskReceipt?.(); markAsked(ctx.file, risks); };
      return [prompt(risks, ctx.state, seatsOf(project))];
    } catch (error) { deps.report(error); return []; }
  }

  // A named test, or a reason without a basis, clears only the risks a test can prove; the other runs are refused one by one.
  // Runs without a pending risk are named beside those settled.
  function waiveCheck(session, project, { runIds, reason: given }) {
    const [start, basis] = BASIS.exec(given) ?? [''], reason = given.slice(start.length).trim();
    const ctx = session?.cliActive && hasRiskFile(session) ? open(session, project) : null;
    const selected = new Set(runIds), rows = [];
    // Compat (remove after 1.7.4): one run could be kept in two rounds, and every copy still pending is waived.
    for (const round of ctx?.state.rounds ?? []) {
      for (const risk of round.risks) if (selected.has(risk.id) && (pending(risk) || risk.reason === reason && risk.basis === basis)) rows.push({ round, risk });
    }
    if (!rows.length) return { available: false, reason: 'risk_check_not_pending' };
    const refused = new Map();
    for (const { round, risk } of rows) {
      if ((!basis || basis === 'named-test') && pending(risk) && !testable(risk)) {
        refused.set(risk.id, { runId: risk.id, risks: risk.points?.map(placeOf).join(', ') || 'high-risk change', reason: CHECK_REQUIRED });
        continue;
      }
      Object.assign(risk, { reason, ...(basis && { basis }) });
      if (!unasked(round).length) delete round.wake;
    }
    const known = new Set(rows.map(({ risk }) => risk.id)), notPending = [...selected].filter(id => !known.has(id));
    const waived = [...known].filter(id => !refused.has(id));
    if (waived.length) writeJson(ctx.file, ctx.state);
    return { available: waived.length > 0, ...(waived.length ? { runIds: waived } : { reason: 'risk_check_required' }),
      ...(refused.size && { refused: [...refused.values()] }), ...(notPending.length && { notPending }) };
  }

  // One notice asks for every risk that is due. The round of the first keeps the notice's key until the lead has it. Each notice has
  // a key of its own and keeps the runs its text listed: one that left out a risk under check must not count as that risk's reminder.
  // It is called after a wait or a turn's end, so it takes nothing read before: a receipt can have changed the file since.
  // Returns nothing when no risk is due any more.
  function wake(s, project) {
    const opened = open(s, project), [first] = opened ? dueRisks(opened) : [];
    if (!first) return;
    const { file, state } = opened, { terminalId, roleDeliveryId } = s, round = state.rounds.find(row => row.risks.includes(first));
    if (!round.wake) {
      round.wake = { key: WAKE_KEY + randomUUID() };
      writeJson(file, state);
    }
    const { key } = round.wake;
    let listed = [];
    return deps.deliverSystemNotice(s, project, {
      key, riskReceipt: () => markAsked(file, listed),
      // A switch or reconnect can replace the session while this notice waits. Only its conversation can take it.
      get text() {
        const session = deps.sessions.get(terminalId), ctx = session?.roleDeliveryId === roleDeliveryId ? open(session, project) : null;
        const keyed = ctx?.state.rounds.find(row => row.wake?.key === key), risks = keyed ? dueRisks(ctx) : [];
        if (!risks.some(risk => keyed.risks.includes(risk))) return '';
        listed = risks;
        return prompt(risks, ctx.state, seatsOf(project));
      },
    });
  }

  async function resume(s, project) {
    const idle = () => (hasRiskFile(s) || hasFile(s, 'runs.json')) && !readLeadTurn(s.bootstrapFile);
    const ctx = idle() ? open(s, project) : null;
    if (!ctx) return;
    await readReceipts(ctx);
    await readOwnerFacing(ctx, project);
    if (idle()) await wake(s, project);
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
    // The router finishes publishing the turn before the wake can start another one. That can confirm the notice of the last risk due.
    if (dueRisks(ctx).length) return Promise.resolve().then(() => wake(s, project) ?? resume(s, project));
    // Only the warning waits for the whole round: the lead can still have one check cover it all.
    const unchecked = state.rounds.filter(round => !unasked(round).length && unanswered(round).length && !roundRoles(ctx, round).some(holds)).map(unanswered);
    for (const risk of unchecked.flat()) risk.warned = true;
    // Written before any is published: what the publication sets off can change the file.
    if (unchecked.length) writeJson(ctx.file, state);
    for (const [{ id }] of unchecked) {
      // A notice item is shown in the conversation, excluded from the lead's result and never sent to the provider.
      turn.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '高风险改动未经独立检查。' } },
        { itemId: `notice:risk-${id}` });
    }
    if (ownerFacing(ctx).length) return Promise.resolve().then(() => resume(s, project));
  }

  return { observe, recounted, lines, waiveCheck, turnEnded, resume };
}

module.exports = { createRiskChecks };
