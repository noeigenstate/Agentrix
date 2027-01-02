// Only the desktop changes this private conversation record. A synchronous read and atomic replacement keep simultaneous
// handbacks and waivers together. The signed run list proves origin at handback, before a read result can age out of it.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('./storage.cjs');
const { roleConversation, readLeadRolesSync, readLeadTurn, completedLeadTurn } = require('../agents/lead-runs.cjs');
const { baseSeatId } = require('../routing/seat-rules.mjs');
const { resolveDbPath, openMemoryDb } = require('../memory/db.cjs');

const CHANNEL_ID = /^[a-f\d]{64}$/;
const LAST_ROUND_LIMIT = 256, NAMED_CHECK_LIMIT = 256, WAIVE_LIMIT = 100;
const RUN_ID = /\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/gi;
const pending = risk => !risk.reason && !risk.checkedBy;
const risksOf = state => state.rounds.flatMap(round => round.risks);
// A reminder's key stands for exactly the runs its text names, so one that was refused can never hold back a later one. One more
// after a check that could not be tied to a run (`again`) has a key of its own.
const keyOf = risks => `risk-${createHash('sha256').update(risks.map(({ id, again }) => again ? id + '+' : id).join()).digest('hex')}`;
const readable = round => Array.isArray(round?.risks) && round.risks.every(risk => typeof risk?.id === 'string');
const valid = data => data?.version === 1 && Array.isArray(data.rounds);
// A damaged round or named check is skipped, so it cannot stop the reminders of the others.
function load(file) {
  const state = readJson(file, { version: 1, rounds: [] }, { validate: valid });
  const named = [state.named ?? []].flat().filter(run => Array.isArray(run?.runIds));
  return { ...state, rounds: state.rounds.filter(readable), named };
}
// One line that ends with a full stop: lead-runs.cjs knows Agentrix's own notices by that form.
function prompt(ids, seats) {
  const waive = `waive_check with runIds${ids.length > WAIVE_LIMIT ? ` (at most ${WAIVE_LIMIT} a call)` : ''} and a reason.`;
  return `[Agentrix] Risk check ${ids[0]}: high-risk changes are neither checked nor waived, runs ${ids.join(', ')}. `
    + (seats.length ? `For what the runs' own tests show or the task does not ask for, call ${waive} Give the rest now, without waiting for other parts, to a readOnly check by ${seats.join(' or ')} whose brief names their ids in full.`
      : `This team has no seat that checks: name these ids in full in another readOnly role's brief, or record another review with ${waive}`);
}
const deliveryFile = (session, name) => path.join(path.dirname(path.dirname(session.bootstrapFile)), 'role-delivery', session.roleDeliveryId, name);
function hasFile(session, name) {
  if (!session?.bootstrapFile || !CHANNEL_ID.test(session.roleDeliveryId)) return false;
  return !!fs.lstatSync(deliveryFile(session, name), { throwIfNoEntry: false });
}
const hasRiskFile = session => hasFile(session, 'risk-checks.json');

// A successful check covers only changes that ended before it started, so never its own, and of them the runs listed in `named`: those
// its launch or brief ties it to (askedRuns, namedRuns). A change can hand back after its check. Records up to 1.7.6 also hold a `check`
// of a round, which named no runs: it settles nothing any more.
function settle(state) {
  for (const risk of risksOf(state).filter(pending)) {
    const check = state.named.find(run => run.startedAt > risk.endedAt && run.runIds.includes(risk.id));
    if (check) risk.checkedBy = check.id;
  }
}

function recordEnd(state, roundId, { id, startedAt, endedAt, checking, runIds, unsure, risky, allow, title, seat }) {
  let round = state.rounds.find(row => row.id === roundId), changed = false;
  if (!round) state.rounds.push(round = { id: roundId, risks: [] });
  // A second notice of a check may no longer find its brief: what the first one recorded stays.
  const checked = Number.isSafeInteger(startedAt) && startedAt <= endedAt && !state.named.some(run => run.id === id);
  if (checked && (checking || runIds.length)) {
    state.named = [...state.named, { id, startedAt, runIds }].slice(-NAMED_CHECK_LIMIT);
    // The lead may take these for checked, so it is reminded of each once more, whatever further checks follow.
    for (const risk of risksOf(state).filter(item => pending(item) && !item.again && startedAt > item.endedAt && unsure.includes(item.id))) {
      risk.again = true;
      delete risk.asked;
    }
    changed = true;
  }
  if (risky && !round.risks.some(item => item.id === id)) {
    round.risks.push({ id, endedAt, allow, title, seat });
    changed = true;
  }
  if (changed) settle(state);
  return changed;
}

// In a team without a seat that checks: the runs of this conversation a role's own brief names in full. A brief that cannot be read names none, so the reminder stays.
function namedRuns(run, { state }, runs) {
  try {
    const brief = fs.readFileSync(path.join(run.artifacts.folder, 'brief.md'), 'utf8');
    const named = new Set((brief.match(RUN_ID) ?? []).map(id => id.toLowerCase()));
    return [...new Set([...runs, ...risksOf(state)].map(({ id }) => id))].filter(id => id !== run.id && named.has(id));
  } catch { return []; }
}

// Words of a brief, in lower case. LEFT_OUT marks what a check is told to leave, ASKS what it is told to do.
const LEFT_OUT = new RegExp([/\b(?:ignor(?:e|ing)|skip|except|excluding|other than|but not)\b/, /\b(?:not|don't|never) (?:\w+ )?(?:check|review|audit|verify|inspect|judge)\w*/,
  /\bmid-rewrite\b|\bin progress\b|\b(?:being|still) (?:\w+ )?(?:re)?(?:written|built)\b/, /\b(?:already|separately) (?:\w+ )?(?:checked|reviewed|audited)\b/,
  /不(?:要|用|必|需要?)?再?(?:看|审|查|检查|核查|复核|包括|包含|含)|不在(?:本次|这次)?(?:检查|审查)?范围|跳过|忽略|除了|(?<![清删移解排])除.+外/,
  /仍在(?:施工|开发|改|重写|并行|别人)|正在(?:另行|并行|由)|在别人手里|另有人审|已(?:经|另行|单独)?(?:审|检查|核查)过?/].map(rule => rule.source).join('|'), 'g');
const ASKS = /\b(?:re-?)?(?:check|audit|review|verif|inspect|examin|prob)\w*|审(?!计)|查(?!询|找)|核(?:对|实|验)|验证|只看/;
const ONLY = /\b(?:re-?)?(?:check|audit|review|verify|inspect|probe) (?:only|just)\b|\bonly (?:check|audit|review|verify)\b|[只仅](?:审|查|检|核|复|看|验)/;
const WHOLE = /\beverything\b|\bwhole (?:change|diff|rewrite|project)\b|\ball (?:the )?(?:changes|parts|modules)\b|(?:全部|所有|整个)的?(?:改动|修改|变更|部分|模块)/;
const FILES = /(?<![\w/.-])(?:[\w.*@-]+\/[\w.*@/-]*|[\w-][\w.-]*\.[a-z]{1,5}\b)/g;
const TEST_FILE = /^tests?\/|\.test\./;
const asksFor = text => ASKS.test(text.replace(LEFT_OUT, ' '));
const listed = file => {
  const name = file.replace(/^\.\/|[./-]+$/g, '');
  return /\*|\.[a-z]{1,5}$/.test(name) ? name : name + '/**';
};

// A brief's clauses: the files and runs each names, and whether it leaves them out. A list goes on as it began, and "…, leave it"
// belongs to the files just named, unless those were asked for.
function clausesOf(text) {
  const inner = [], clauses = [];
  const main = text.replace(/([^\s{}]*)\{([^{}\s]+)\}([\w./*-]*)/g, (_, start, names, end) => names.split(',').map(name => start + name + end).join(' '))
    .replace(/[(（]([^()（）]*)[)）]/g, (_, part) => part.search(LEFT_OUT) < 0 ? ` ${part} ` : (inner.push(part), ' '));
  for (const sentence of [main, ...inner].join('\n').split(/[。；;\n]|\.(?=\s|$)/)) {
    const asked = asksFor(sentence);
    let last;
    for (const said of sentence.split(/[，,:：]|(?=\b(?:except|excluding|but not|other than|do not|don't)\b)|(?=不(?:要|用|必)?[看审查检]|除了)/)) {
      const files = (said.match(FILES) ?? []).map(listed), ids = said.match(RUN_ID) ?? [], names = files.length + ids.length > 0;
      const words = said.replace(FILES, ' ').replace(RUN_ID, ' '), told = said.search(LEFT_OUT) >= 0 && !asksFor(said);
      const goesOn = names && last?.left && !words.replace(/\b(?:and|or)\b|[\s、和与及或]/g, '');
      if (told && !names && last && !asksFor(last.words) && !/other|其他|其它/.test(words)) last.left = true;
      clauses.push(last = { files, ids, words, asked, asks: asksFor(said), left: told || goesOn });
    }
  }
  return clauses;
}

const before = glob => glob.split('*')[0];
const meet = (a, b) => a === b || a.includes('*') && before(b).startsWith(before(a)) || b.includes('*') && before(a).startsWith(before(b));
const holds = (outer, inner) => outer === inner || outer.endsWith('**') && inner.startsWith(outer.slice(0, -2));
// The part a title names: "Store: atomic commit" is the Store, "P3 …" also P3, and a repair is what it repairs.
function partNames(title) {
  const [head, ...rest] = title.split(/[:：]/), name = (rest.length && /^(?:修复|返工|fix|repair)$/.test(head.trim()) ? rest.join(':') : head).trim();
  return [name, /^[a-z]{1,3}\d+\b/.exec(name)?.[0]].filter(part => part?.length > 1)
    .map(part => new RegExp(`(?<![a-z\\d])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z\\d])`));
}

// The runs of the tasks a run was started after (depends_on), which only the project's memory keeps.
function dependencies({ id, cwd }) {
  let db;
  try {
    db = openMemoryDb(resolveDbPath(cwd, { fromFiles: true }).dbPath, { readOnly: true, waitForLock: false });
    return !db.available ? [] : db.prepare('SELECT r.id FROM runs own JOIN task_deps d ON d.task_id=own.task_id'
      + ' JOIN runs r ON r.task_id=d.depends_on_task_id WHERE own.id=?').all(id).map(row => row.id);
  } catch { return []; } finally { db?.close?.(); }
}

// The changes a check was asked to look at (`runIds`): the runs its launch or brief names, else those whose allowed files or part its brief
// names, else, where it asks for all changes, all but what it leaves out. `unsure` are those it may have looked at, though nothing says so.
function askedRuns(run, { state }, runs) {
  const known = [...risksOf(state), ...runs.filter(item => item.origin === 'lead' && !item.readOnly)].map(({ id, allow = [], title = '' }) =>
    [id, { id, allow: allow.map(glob => glob.toLowerCase()), parts: partNames(title.toLowerCase()) }]);
  const changes = [...new Map(known).values()].filter(change => change.id !== run.id);
  let brief = '';
  try { brief = fs.readFileSync(path.join(run.artifacts.folder, 'brief.md'), 'utf8'); } catch { /* Its launch can still tell. */ }
  const text = `${run.title}\n${brief}`.replaceAll('\\', '/').replaceAll(run.cwd.replaceAll('\\', '/') + '/', '').toLowerCase();
  const clauses = clausesOf(text), asked = clauses.filter(clause => !clause.left), left = clauses.filter(clause => clause.left);
  const ids = new Set([...dependencies(run), ...asked.flatMap(clause => clause.ids)]), skipped = new Set(left.flatMap(clause => clause.ids));
  const named = changes.filter(({ id }) => ids.has(id) && !skipped.has(id)), idsOf = list => list.map(({ id }) => id);
  const settled = new Set(idsOf(risksOf(state).filter(risk => !pending(risk))));
  if (named.some(({ id }) => !settled.has(id))) return { runIds: idsOf(named), unsure: [] };

  // A name without a folder stands for every allowed file of that name.
  const filesOf = list => list.flatMap(clause => clause.files).flatMap(file => file.includes('/') ? file
    : [file, ...changes.flatMap(({ allow }) => allow.filter(glob => glob.endsWith('/' + file)))]);
  const out = filesOf(left), anywhere = ({ allow }) => !allow.length || allow.some(glob => glob.startsWith('*'));
  const owns = ({ allow }, files) => allow.some(glob => files.some(file => meet(glob, file)
    && !out.some(gone => gone !== file && holds(file, gone) && holds(gone, glob))));
  const says = ({ parts }, list) => parts.some(part => list.some(clause => part.test(clause.words)));
  const only = ONLY.test(text), asking = asked.filter(clause => clause.asks);
  const pointed = filesOf(asked.filter(clause => only || clause.asked)), files = filesOf(asked);
  const whole = asking.some(clause => !clause.files.length && WHOLE.test(clause.words));
  const tied = (change, list) => says(change, asking) || !anywhere(change) && owns(change, list);
  if (!whole && changes.some(change => tied(change, pointed))) {
    const covered = changes.filter(change => tied(change, files) || named.includes(change));
    return { runIds: idsOf(covered), unsure: idsOf(changes.filter(change => anywhere(change) && !covered.includes(change))) };
  }
  if (named.length) return { runIds: idsOf(named), unsure: [] };
  const kept = changes.filter(change => {
    const code = change.allow.filter(glob => !TEST_FILE.test(glob));
    return !skipped.has(change.id) && !says(change, left) && (anywhere(change) || owns({ allow: code.length ? code : change.allow }, ['**']));
  });
  return whole ? { runIds: idsOf(kept), unsure: [] } : { runIds: [], unsure: only && pointed.length ? [] : idsOf(kept) };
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
    const { runIds, unsure } = checking ? askedRuns(run, ctx, runs)
      : { runIds: run.readOnly && !seats.length ? namedRuns(run, ctx, runs) : [], unsure: [] };
    // What a read-only run lists is what it found, not a change of its own.
    const risky = !run.readOnly && Array.isArray(result.risks) && result.risks.length > 0;
    if (!checking && !runIds.length && !risky) return;
    const { state } = ctx;
    // An automatic turn after restart has no in-memory owner. The signed launches survive an interrupted turn.
    state.current = runs.findLast(item => item.ownerRound)?.ownerRound ?? state.current ?? lastRounds.get(s.roleDeliveryId) ?? run.leadTurn ?? event.id;
    const id = run.ownerRound ?? state.current;
    const start = run.startedAt ?? event.startedAt ?? s.calls?.calls?.get(event.id)?.startedAt ?? run.calledAt;
    const end = { id: event.id, startedAt: start, endedAt: event.endedAt ?? run.endedAt ?? now(), checking, runIds, unsure, risky, allow: run.allow, title: run.title, seat: run.seat };
    if (recordEnd(state, id, end)) writeJson(ctx.file, state);
    return risky ? () => mark(ctx.file, [event.id], 'sent') : undefined;
  }

  // A later member of the same batch may have checked an earlier one. Read what is still due just before sending.
  function lines(s, project, ends) {
    const ids = ends.filter(end => end.riskReceipt).map(end => end.event.id);
    if (!ids.length || !hasRiskFile(s)) return [];
    try {
      const ctx = open(s, project), due = ctx ? risksOf(ctx.state).filter(risk => pending(risk) && ids.includes(risk.id)) : [];
      return due.length ? [prompt(due.map(risk => risk.id), checkers(project))] : [];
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

  // The risks of the project's open conversations that nobody checked or waived, each with the seat as it was called, null where an older version
  // recorded none. A record that cannot be read, or a damaged round, may hold one: it throws and leaves the file, where `load` goes on without them.
  function pendingChecks(projectId) {
    return [...deps.sessions.values()].filter(s => s.projectId === projectId && s.nativeStructured && hasRiskFile(s)).flatMap(s => {
      const state = JSON.parse(fs.readFileSync(deliveryFile(s, 'risk-checks.json'), 'utf8'));
      if (!valid(state) || !state.rounds.every(readable)) throw new Error('A risk check record is damaged.');
      return risksOf(state).filter(pending).map(({ id, seat }) => ({ id, seat: seat ?? null }));
    });
  }

  // The open risks of every round whose handbacks have all reached the lead.
  const told = (s, risk) => risk.sent || received(s, risk.id, 'finished');
  const openRisks = ({ session, state }) => state.rounds.map(round => round.risks.filter(pending))
    .filter(risks => risks.every(risk => told(session, risk))).flat();

  // What a reminder would name now: the open ones the lead was not asked about yet, or is asked about once more.
  const due = ctx => openRisks(ctx).filter(risk => !risk.asked);

  function remind({ session: { terminalId, roleDeliveryId }, file }, project, risks) {
    const key = keyOf(risks), ids = risks.map(risk => risk.id);
    // A switch or reconnect can replace the session while the reminder is held, but only its conversation takes it.
    const current = () => {
      const session = deps.sessions.get(terminalId);
      return session?.roleDeliveryId === roleDeliveryId ? open(session, project) : null;
    };
    return deps.deliverSystemNotice(deps.sessions.get(terminalId), project, {
      key, riskReceipt: () => mark(file, ids, 'asked'),
      // Asked before every attempt to send. Once other runs are due, a reminder of its own that names those takes this one's place.
      expired() {
        const ctx = current(), next = ctx ? due(ctx) : risks;
        if (keyOf(next) === key) return false;
        if (next.length) remind(ctx, project, next);
        return true;
      },
      get text() { return current() ? prompt(ids, checkers(project)) : ''; },
    });
  }

  function resume(s, project) {
    if (!hasRiskFile(s)) return;
    const ctx = open(s, project);
    const risks = ctx ? due(ctx) : [];
    if (!risks.length || running(s.terminalId) || readLeadTurn(s.bootstrapFile)) return;
    return remind(ctx, project, risks);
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
    const risks = due(ctx), unwarned = openRisks(ctx).filter(risk => !risk.warned);
    if (!risks.length && !unwarned.length || running(s.terminalId)) return;
    if (ctx.runs().some(run => run.leadTurn === turnId && !run.end && !received(s, run.id, 'finished'))) return;
    // The router finishes publishing the turn before the reminder can start another one.
    if (risks.length) return Promise.resolve().then(() => remind(ctx, project, risks));
    for (const risk of unwarned) risk.warned = true;
    writeJson(ctx.file, state);
    // A notice item is shown in the conversation, excluded from the lead's result and never sent to the provider.
    turn.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '高风险改动未经独立检查。' } },
      { itemId: `notice:risk-${unwarned[0].id}` });
  }

  return { observe, lines, waiveCheck, pendingChecks, turnEnded, resume };
}

module.exports = { createRiskChecks };
