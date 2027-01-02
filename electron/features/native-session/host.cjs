const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { readJson, writeJson } = require('./storage.cjs');
const { sameDirectory } = require('../../session-files.cjs');
const { retryFileOperation } = require('../../file-retry.cjs');
const { positionSeat, leadMemorySeat, roleInputDirectory, restoreRemoteScope, saveRemoteScope, remoteScopeProof, forgetRemoteScope } = require('./host-inputs.cjs');
const { registerIpc } = require('./ipc.cjs');
const { remoteGuide, modelRow } = require('../routing/store.cjs');
const { launchNote } = require('../routing/mode-notes.cjs');
const { adapters } = require('../cli-adapters/registry.cjs');
const { expireQuotaWindows } = require('./usage.cjs');
const { createDiagnosticLog, normalizeCode, timeoutDetail } = require('./diagnostics.cjs');
const { createStartGate } = require('./start-gate.cjs');
const { isLeadRun, isLeadRunRead, supersededLeadFailure, leadBatch, leadDiscussion, leadRunFile, readLeadRoles, readLeadRolesSync, readLeadTurn,
  retireRoleConversation, roleAnswerRead, roleEndText, sealLeadBatch, watchedLeadRunFile } = require('../agents/lead-runs.cjs');
const { createRoleBatches, draftLines, runProjectCheck, testScript, noCheck, HOLD_MS } = require('./role-batches.cjs');
const { createRiskChecks } = require('./risk-checks.cjs');
const { ownerDecisionsOf } = require('../../app/owner-decisions.cjs');
const { wrapRemoteClaudeRuntime } = require('./ssh-disconnect.cjs');
const { createEventBatcher } = require('./event-batcher.cjs');
const { namesInputs } = require('./arrivals.cjs');
const { POSITIONS, positionPanes, positionOf } = require('../../shared/positions.mjs');
const { createLetterDesk, letterName, noticeImages, oneNotice, pausedNote } = require('./letters.cjs');
const { createCutOffs } = require('./cut-off.cjs');

// The repos whose test script timed out this session are remembered up to this many, the oldest forgotten first.
const SLOW_CHECK_LIMIT = 64;

// How long the members a new conversation leaves may take to go: their own stop, then the end of a helper that did not (app/close-roles.cjs).
const MEMBERS_STOP_MS = 30_000, MEMBERS_LOOK_MS = 200;
// Ends the members of a pane's conversation as closing the pane does, but keeps the pane, its files and its connection, and returns
// once none is at work.
async function stopMembers({ closeRoles, t }, id) {
  const until = Date.now() + MEMBERS_STOP_MS;
  // An SSH pane's stops go out as `forget` is asked for, before its connection would close.
  closeRoles.take(id, { stays: true })?.forget(() => {});
  for (let count; (count = await closeRoles.running([id])); await new Promise(resolve => setTimeout(resolve, MEMBERS_LOOK_MS))) {
    if (Date.now() >= until) throw new Error(t('还有 {count} 位成员没有停下来，所以没有开始新对话。请稍后再试一次。', { count }));
  }
}

// Keep a short history for late echoes. An outstanding send still owns its receipt, even during a burst of ends.
function trimRoleInputs(known) {
  if (known.size <= 256) return;
  for (const [id, entry] of known) {
    if (!entry || entry.retrying && !entry.retrying.current()) known.delete(id);
    if (known.size <= 256) break;
  }
}

// given: notes a notice as given to the CLI, and given(false) that this writing came back unread. provable: the CLI's saved conversation tells whether it was
// read (arrivals.cjs). That a turn began with it proves nothing there.
function rememberRoleInput(inputs, s, clientMessageId, finish, release, queued, answered, given, provable) {
  let state = inputs.get(s);
  if (!state) inputs.set(s, state = { byId: new Map(), active: new Set() });
  const { byId: known, active } = state;
  const free = replay => {
    const callback = release;
    release = null;
    callback?.(replay);
  };
  // A started turn takes over completion, but its prompt can still be refused. Keep the notice in flight until the receipt
  // or the end of that turn. An uncertain interruption after start must never replay possibly executed work: only a saved conversation without it allows that (provable).
  const entry = {
    sessionKey: s.sessionKey,
    answered,
    start(turnId, transport) {
      if (entry.started || entry.retrying) return;
      // ACP announces a turn before writing its prompt. Keep it until the write outcome is settled.
      if (transport !== 'agy-acp' && !entry.delivered) queued?.delete(entry);
      entry.started = true;
      entry.turnId = turnId;
      free(false);
    },
    settle(status, identified = true) {
      if (known.get(clientMessageId) !== entry) return;
      if (status === 'rejected') { entry.rejected = true; given?.(false); }
      if (entry.retrying && status !== 'consumed') {
        if (status !== 'delivered' || entry.rejected || !entry.retrying.withdraw(true)) return;
        entry.retrying = null;
        entry.answered = answered;
        active.add(entry);
      }
      if (entry.delivered && status === 'unknown') { entry.uncertain = true; return; }
      // The send can return its initial queued status after a delivery event.
      if (status === 'queued' || status === 'delivered') {
        if (status === 'delivered' && !entry.delivered) { entry.delivered = true; given?.(true); }
        if (!entry.started || entry.delivered) queued?.add(entry);
        return;
      }
      queued?.delete(entry);
      const replay = status === 'rejected' || status === 'lost' || !entry.started && !entry.delivered && status !== 'consumed';
      // The router can cache an unknown receipt before the queue acknowledgement, even when send returns no id.
      const freshId = status === 'rejected' ? identified || entry.started : replay && ['unknown', 'lost'].includes(status);
      if (entry.retrying && !entry.retrying.withdraw(false)) return;
      try { entry.retrying = finish(replay, freshId, status === 'rejected'); }
      finally {
        active.delete(entry);
        if (!entry.retrying) known.set(clientMessageId, null);
        else entry.answered = null;
        trimRoleInputs(known);
        free(replay);
      }
    },
    // Its CLI is gone. A notice that was only written waits for the lead's return, and is looked up in the saved conversation then.
    gone() { entry.settle(!entry.delivered ? 'unknown' : provable ? 'lost' : 'consumed'); },
    // An interrupted turn is over and nothing said whether the notice was read: it waits as well where the saved conversation can tell.
    unproved() { entry.settle(provable ? 'lost' : 'consumed'); return !!provable; },
  };
  known.set(clientMessageId, finish ? entry : null);
  if (finish) active.add(entry);
  trimRoleInputs(known);
  return entry.settle;
}

function settleRoleInput(pending, { type, payload, turnId, transport, replay }) {
  if (!pending) return false;
  let retried = false;
  if (type === 'turn.started') pending.byId.get(payload.clientMessageId)?.start(turnId, transport);
  if (type === 'input.receipt' && ['queued', 'delivered', 'consumed', 'rejected', 'unknown'].includes(payload.status)) {
    const entry = pending.byId.get(payload.clientMessageId);
    entry?.settle(payload.status);
    if (entry?.retrying?.again()) retried = true;
  }
  if (!pending.active.size) return retried;
  // A write alone may still be rejected. Only live output from this input's own turn proves the model saw it.
  const reply = type === 'item.delta' && payload.channel === 'text' && payload.text
    || type === 'item.upsert' && payload.kind === 'agent-message' && payload.content?.text;
  if (!replay && turnId && reply) {
    for (const entry of pending.active) {
      if (!entry.answered || !entry.delivered || entry.turnId !== turnId) continue;
      entry.answered();
      entry.answered = null;
    }
  }
  if (type === 'turn.completed') {
    for (const entry of [...pending.active]) {
      if (!entry.started || entry.retrying || entry.turnId !== turnId) continue;
      // An interrupted or failed turn can still emit a rejection receipt for an unread notice; settle on idle if none arrives (unproved).
      if (payload?.status === 'completed') entry.settle('consumed');
      else entry.uncertain = true;
    }
  }
  if (type === 'session.state' && ['stopped', 'failed', 'disconnected'].includes(payload.state)) {
    for (const entry of [...pending.active]) if (!entry.retrying) entry.gone();
  }
  if (!replay && type === 'session.state' && payload.state === 'idle') {
    for (const entry of [...pending.active]) if (!entry.retrying && entry.uncertain && entry.unproved()) retried = true;
  }
  return retried;
}

// A system notice (a CI watch result) has no role run behind it: it waits out a switch or an unanswered handoff and
// is sent on the owner's next turn or once the switch settles.
const noticeKeyOf = ({ event, system, batch }) => system ? { id: system.key, kind: 'system' } : { id: event.id, kind: 'finished', ...(batch && { batch }) };
function noticeName(notice) {
  const { id, kind } = noticeKeyOf(notice);
  return `${kind}:${id}`;
}
// A notice of letters is known by theirs, so that one written before is found again.
const LETTERS = 'letters:';
const lettersOf = name => name.startsWith(`system:${LETTERS}`) ? name.slice(`system:${LETTERS}`.length).split(',') : [];
const heldKey = notice => notice.members ? `batch:${notice.batch}` : notice.event.id;
function heldFor(held, runId, project) {
  if (held.has(runId) || project.kind === 'ssh') return held.get(runId);
  for (const notice of held.values()) if (notice.members?.some(end => end.event.id === runId)) return notice;
}
const scopeId = scope => createHash('sha256').update(String(scope)).digest('hex');
const runIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const SSH_HELD_LIMIT = 256;

// The project, pane and scope survive a lead switch, including rollback. Before the
// first explicit scope, only a live handoff can carry the original launch to another CLI.
const remoteThread = s => s.claudeSessionId || s.reportedThreadId || s.nativeSpec?.providerSessionId;
const scopeDigest = (s, project, scope) => scopeId(JSON.stringify([project.id, s.terminalId, scope]));
function remoteScope(s, project) {
  const launch = remoteThread(s) ? s.sessionKey ?? s.nativeSpec?.sessionKey : s.sessionId ?? s.sessionKey;
  return scopeDigest(s, project, s.nativeSpec?.leadScope ?? launch);
}

function matchesRemoteScope(deps, s, notice) {
  if (notice.scope === remoteScope(s, notice.project)) return true;
  // An end from before the thread was named still belongs to its own launch.
  if (!s.nativeSpec?.leadScope) return !!s.sessionId && notice.scope === scopeDigest(s, notice.project, s.sessionId);
  const proof = remoteScopeProof(deps, s.nativeSpec);
  return notice.scope === proof?.legacy || !!proof?.pending && notice.scope === scopeDigest(s, notice.project, proof.pending);
}

// A room read that failed before recording the run needs its card again after a restart.
// Keep only the card fields, never the channel key, the brief or the answer.
function remoteCard(call) {
  const { startedAt, sourceAgent, title, seat, cwd, readOnly, model, roomOwner, toOwner } = call;
  return { startedAt, sourceAgent, title, seat, cwd, readOnly, model, roomOwner, toOwner };
}

function saveRemoteEnd(directory, notice, answered = false) {
  const { id, reason, exitCode, stoppedBy, endedAt, needsDecision, filesChangedCount } = notice.event;
  if (!directory || !runIdPattern.test(id) || notice.saved && notice.savedRetry === notice.retry && notice.answered === answered) return;
  const file = path.join(directory, id + '.json');
  const card = !answered && notice.call ? remoteCard(notice.call) : undefined;
  writeJson(file, { projectId: notice.project.id, scope: notice.scope, retry: notice.retry, answered, card,
    event: { id, reason, exitCode, stoppedBy, ...(card && { endedAt, needsDecision, filesChangedCount }) } });
  notice.saved = file;
  notice.savedMtime ??= fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
  notice.savedRetry = notice.retry;
  notice.answered = answered;
}

function savedEnds(directory) {
  if (!directory) return [];
  try { return fs.readdirSync(directory).filter(name => name.endsWith('.json') && runIdPattern.test(name.slice(0, -5))); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function readRemoteEnd(directory, name) {
  const saved = path.join(directory, name);
  const stat = fs.lstatSync(saved, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('dispatch.outbox_unreadable');
  const row = readJson(saved, null);
  if (!row || row.event?.id !== name.slice(0, -5) || typeof row.projectId !== 'string' || !/^[a-f\d]{64}$/.test(row.scope)
    || row.retry != null && !runIdPattern.test(row.retry)) return;
  const { id, reason, exitCode, stoppedBy, endedAt, needsDecision, filesChangedCount } = row.event;
  if (typeof reason !== 'string' || !/^[a-z-]{1,32}$/.test(reason) || exitCode != null && !Number.isSafeInteger(exitCode)) return;
  const event = { type: 'dispatch-end', id, reason, exitCode, stoppedBy };
  let call;
  if (row.card != null) {
    const { startedAt, title, cwd, sourceAgent, model, seat } = row.card;
    if (!Number.isFinite(endedAt) || !Number.isFinite(startedAt) || typeof title !== 'string' || title.length > 1024 || typeof cwd !== 'string' || cwd.length > 4096
      || typeof sourceAgent !== 'string' || model != null && typeof model !== 'string' || seat != null && typeof seat !== 'string'
      || needsDecision != null && typeof needsDecision !== 'boolean' || filesChangedCount != null && (!Number.isSafeInteger(filesChangedCount) || filesChangedCount < 0)) return;
    Object.assign(event, { endedAt, needsDecision, filesChangedCount });
    call = { ...remoteCard(row.card), key: id, dispatch: true, done: true, finishedAt: endedAt };
    if (reason !== 'exit' || exitCode !== 0) call.failure = { reason, exitCode, stoppedBy };
  }
  return { saved, savedMtime: stat.mtimeMs, savedRetry: row.retry, project: { id: row.projectId, kind: 'ssh' }, scope: row.scope, retry: row.retry, answered: row.answered === true,
    event, call };
}

// Several turns can have live replies before any of them settles. Retire only the runs of that input.
function updateAnswers(pane, fresh, add) {
  if (!add && !pane.answered?.size) return;
  const ids = pane.answered ??= new Set(), file = path.join(pane.directory, 'answered.json');
  const before = ids.size;
  for (const { event } of fresh) {
    if (add) ids.add(event.id);
    else ids.delete(event.id);
  }
  if (!add && before === ids.size) return;
  if (ids.size) writeJson(file, [...ids]);
  else fs.rmSync(file, { force: true });
}

// The notices written to a CLI and not known as read: by the id each was written with, the names of its ends (noticeName). They are on the disk, so an app that
// ends meanwhile still looks them up in the saved conversation before it tells them again. `system`: a system notice nobody tells again after that (`lasts`),
// kept from the moment it is accepted in a row of its own, under its name and with no names, as that is no writing. Such a row is all there is for a CLI whose
// saved conversation proves nothing (Codex, Antigravity), and goes once that CLI says `delivered`.
// `unsure`: the saved conversation was not read since. A row of an earlier version has no such mark, as its writing may have been refused.
// `round`: the round (pendingFor) in which it came back with no word of having been read. An app start has none, so it may write again.
const GIVEN_LIMIT = 256;
// How many unsure writings count as told where the saved conversation cannot be read.
const UNREADABLE_WRITINGS = 2;
const givenFile = directory => path.join(directory, 'given.json');
function readGiven(directory) {
  const saved = directory && readJson(givenFile(directory), null);
  const rows = Array.isArray(saved) ? saved.filter(row => Array.isArray(row) && typeof row[0] === 'string' && Array.isArray(row[1])) : [];
  // An earlier version keeps the row of an accepted notice without what it says.
  return new Map(rows.filter(([, names, system]) => names.length || system).map(([clientMessageId, names, system, unsure]) => [clientMessageId, { names, system, unsure: unsure === true }]));
}
function saveGiven({ directory, given }) {
  if (given.size) writeJson(givenFile(directory), [...given].map(([clientMessageId, { names, system, unsure }]) => [clientMessageId, names, ...(system || unsure ? [system ?? null] : []), ...(unsure ? [true] : [])]));
  else fs.rmSync(givenFile(directory), { force: true });
}
function addGiven(pane, clientMessageId, names, system) {
  pane.given.set(clientMessageId, { names, system, unsure: !system });
  // The oldest writing goes first: the row of an accepted notice is the only copy of its text.
  if (pane.given.size > GIVEN_LIMIT) pane.given.delete(([...pane.given].find(([, row]) => !row.system) ?? [...pane.given][0])[0]);
  saveGiven(pane);
}
// These ends are told: no writing of them is looked for any more.
function dropGiven(pane, names) {
  let changed = false;
  for (const name of names) if (pane.given.delete(name)) changed = true;
  for (const [clientMessageId, row] of pane.given) {
    const held = row.names, left = held.filter(name => !names.includes(name));
    if (left.length === held.length) continue;
    changed = true;
    if (left.length) pane.given.set(clientMessageId, { ...row, names: left }); else pane.given.delete(clientMessageId);
  }
  if (changed) saveGiven(pane);
}
// This writing came back unread, so it was none.
function dropWriting(pane, clientMessageId) {
  if (pane.given.delete(clientMessageId)) saveGiven(pane);
}

const roleBinding = s => ({ conversation: s.roleDeliveryId, key: s.sessionKey, scope: s.nativeSpec?.leadScope,
  pending: s.nativeSpec?.leadScopePending, bootstrap: s.bootstrapFile });

// The conversation a system notice was accepted in: it is told in no other. `pending`: a session not bound yet may still be that one.
const boundTo = (s, project) => project.kind === 'ssh' ? { scope: remoteScope(s, project) } : { binding: { ...roleBinding(s), pending: true } };
function savedSystem({ system, scope, binding }) {
  if (system?.lasts && (scope || binding.conversation)) return { key: system.key, text: system.text, scope, conversation: binding?.conversation, leadScope: binding?.scope };
}
function readSystem(project, { key, text, scope, conversation, leadScope }) {
  if (![key, text, project.kind === 'ssh' ? scope : conversation].every(value => value && typeof value === 'string')) return;
  return { project, system: { key, text, lasts: true }, ...(project.kind === 'ssh' ? { scope } : { binding: { conversation, scope: leadScope, pending: true } }) };
}

// The first binding can arrive during a read. Pin it to the original launch, then follow only that conversation across restarts.
function sameConversation(binding, s) {
  if (binding.conversation) return binding.scope === s.nativeSpec?.leadScope && binding.conversation === s.roleDeliveryId;
  if (binding.key !== s.sessionKey || binding.bootstrap !== s.bootstrapFile) return false;
  if (binding.pending) {
    binding.scope = s.nativeSpec?.leadScope;
    delete binding.pending;
  }
  if (binding.scope !== s.nativeSpec?.leadScope) return false;
  binding.conversation = s.roleDeliveryId;
  return true;
}

// Codex takes one input of up to 1 MiB. A notice stays under this: past it each handback is cut to its share, and the cut one says
// to read the rest with role_result.
const NOTICE_BYTES = 960 * 1024;
function endsText(ends, notes) {
  const join = texts => [...texts, ...notes].join('\n\n');
  const full = ends.map(end => roleEndText(end.event, end.result));
  if (Buffer.byteLength(join(full)) <= NOTICE_BYTES) return join(full);
  const texts = [...full];
  let room = NOTICE_BYTES - Buffer.byteLength(join(ends.map(() => ''))), left = ends.length;
  // Shortest first: one within its share stays whole and leaves the rest of it to the longer ones.
  for (const index of [...ends.keys()].sort((a, b) => Buffer.byteLength(full[a]) - Buffer.byteLength(full[b]))) {
    const share = Math.floor(room / left--);
    // A UTF-16 unit takes at most 3 bytes in UTF-8.
    if (Buffer.byteLength(full[index]) > share) texts[index] = roleEndText(ends[index].event, ends[index].result, Math.max(0, Math.floor(share / 3)));
    room -= Buffer.byteLength(texts[index]);
  }
  return join(texts);
}

// A batch let go again while its earlier ends still wait for the lead joins them in one notice; a lone end queued again replaces
// itself. Either way the earlier hold is freed.
function joinHeld(prior, next) {
  next.retry ??= prior.retry;
  const seq = Math.min(prior.seq ?? Infinity, next.seq ?? Infinity);
  if (Number.isFinite(seq)) next.seq = seq;
  const mtime = Math.min(prior.savedMtime ?? Infinity, next.savedMtime ?? Infinity);
  if (Number.isFinite(mtime)) next.savedMtime = mtime;
  const receivedAt = Math.min(prior.receivedAt ?? Infinity, next.receivedAt ?? Infinity);
  if (Number.isFinite(receivedAt)) next.receivedAt = receivedAt;
  if (!next.members) { prior.release?.(true); return next; }
  const ids = new Set(next.members.map(end => end.event.id));
  const members = [...prior.members.filter(end => !ids.has(end.event.id)), ...next.members];
  if (next.order) members.sort((a, b) => next.order.indexOf(a.event.id) - next.order.indexOf(b.event.id));
  return { ...next, members,
    release: replay => { prior.release?.(replay); next.release?.(replay); } };
}

const boardOf = (deps, id) => deps.sessions.get(id)?.calls || deps.AgentCalls?.forTerminal(deps.sessions, id);

// A running role found stuck, as the role waits have confirmed it, or nothing. A host without them has the pane's own check alone
// (agent-calls.cjs observeDispatchActivity).
function roleStuck(deps, id, runId) {
  if (deps.roleWaits) return deps.roleWaits.confirmedStuck(id, runId);
  const call = boardOf(deps, id)?.byId?.(`dispatch:${runId}`);
  return call && !call.done ? call.stuck ?? null : null;
}

// Whether the pane's own calls hold a role run not done.
function roleRunning(deps, id) {
  const calls = boardOf(deps, id)?.calls;
  return [...calls?.values() ?? []].some(call => call.dispatch && !call.done);
}

// The roles that always leave files alone (dispatch.cjs roleReadOnly).
const READING_ROLES = new Set(['审查', '调查']);
const within = (folder, inner) => {
  const relative = path.relative(folder, inner);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
// Who else is at work beside a test run in `cwd` (role-batches.cjs rolesBeside): this pane's other roles, and the roles of every other
// conversation in the project folder that holds `cwd`, or in `cwd` itself when it is a worktree of its own.
function rolesBeside(deps, id, project, cwd, finishedIds) {
  const root = project.path && within(project.path, cwd) ? project.path : cwd;
  const panes = (deps.store?.projects ?? []).flatMap(item => [item.id, ...(item.terminals ?? []).map(terminal => terminal.id)]);
  return [...new Set([id, ...deps.sessions.keys(), ...panes])].flatMap(paneId => {
    const own = paneId === id, board = boardOf(deps, paneId);
    if (!own && board?.local === false) return [];
    return [...board?.calls?.values() ?? []].flatMap(call => {
      const here = !!call.cwd && (within(root, call.cwd) || within(call.cwd, root));
      if (!call.dispatch || finishedIds.includes(call.key) || !own && !here) return [];
      return [{ id: call.key, seat: call.declaredSpelling || 'a role', own, done: !!(call.done || call.reviewed), writes: here && !READING_ROLES.has(call.role) }];
    });
  });
}

const CHANNEL_ID = /^[a-f\d]{64}$/;
function leadRunsPath(bootstrap, terminalId, session) {
  if (!fs.lstatSync(bootstrap + '.role-delivery', { throwIfNoEntry: false })) return leadRunFile(bootstrap, terminalId);
  if (session?.roleDeliveryId && CHANNEL_ID.test(session.roleDeliveryId)) {
    return path.join(path.dirname(path.dirname(bootstrap)), 'role-delivery', session.roleDeliveryId, 'runs.json');
  }
  return watchedLeadRunFile(bootstrap, terminalId);
}
// Only a list known to be absent is passed over. One that cannot be looked at is read and sealed as usual.
function leadRunState(bootstrap, terminalId, session) {
  try {
    const file = leadRunsPath(bootstrap, terminalId, session), exists = name => !!fs.lstatSync(name, { throwIfNoEntry: false });
    return { hasRuns: !!file && exists(file), hasLock: !!file && exists(file + '.lock') };
  } catch { return { hasRuns: true, hasLock: true }; }
}

// Whether the pane's conversation waits for the owner since the app closed (app/carry-on.cjs).
const isHeld = (deps, id) => deps.carryOn?.holds(id) === true;

// staysStopped: whether nothing may wake the pane now (createPositions). cutOffs: the members a stop of their lead ended (cut-off.cjs).
// isPausedRun: whether a member was started for a task the owner has paused (createPositions): its end waits until that one goes on. So does one that the message
// after a quit still has to name (carry-on.cjs tells).
function createRoleDelivery(deps, staysStopped = () => false, cutOffs = createCutOffs(deps), isPausedRun = () => false) {
  const risks = createRiskChecks(deps, id => roleRunning(deps, id));
  const ends = new Map(), systems = new Map(), inputs = new WeakMap(), slowCheckCwds = new Set();
  const absentWatch = new Map();
  let absentStop = null;
  const every = deps.everyRoleBatch ?? ((check, ms) => { const timer = setInterval(check, ms); timer.unref?.(); return () => clearInterval(timer); });
  const isLocalPane = (id, s = deps.sessions.get(id)) => (s?.nativeSpec?.kind ?? deps.store?.findTerminal?.(id)?.project?.kind) === 'local' && !s?.remoteConnection;
  function watchAbsent(id, pane) {
    absentWatch.set(id, pane);
    if (absentStop) return;
    absentStop = every(() => { for (const [paneId, entry] of [...absentWatch]) releaseAbsent(paneId, entry); }, HOLD_MS);
  }
  function unwatchAbsent(id) {
    absentWatch.delete(id);
    if (!absentWatch.size && absentStop) { absentStop(); absentStop = null; }
  }
  // A replacement session shares outstanding deliveries until their receipts arrive. Closing the pane retires all of them.
  function pendingFor(id) {
    if (ends.has(id)) return ends.get(id);
    const directory = roleInputDirectory(deps, id);
    // tookBack: the writing (its id) of each notice, by name, that the owner's stop took back (stopHolds).
    // round: counts the owner's turns and the session's starts, each a new occasion for a notice that waits.
    const pane = { held: new Map(), resuming: new Map(), sending: new Set(), queued: new Set(), given: new Map(), tookBack: new Map(), directory, order: 0, round: 0 };
    ends.set(id, pane);
    try { pane.given = readGiven(directory); } catch (error) { deps.report(error); }
    const { project } = deps.store?.findTerminal?.(id) ?? {};
    for (const { system } of project ? pane.given.values() : []) {
      const notice = system && readSystem(project, system);
      if (notice) holdSystem(id, notice);
    }
    if (directory) {
      const file = path.join(directory, 'answered.json');
      try {
        const answered = readJson(file, []);
        if (Array.isArray(answered) && answered.length && answered.every(runId => runIdPattern.test(runId))) {
          pane.answered = new Set(answered);
          for (const runId of answered) if (deps.markRoleNotice?.(id, { id: runId, kind: 'finished', answered: true }) === false) return pane;
          fs.rmSync(file, { force: true });
          delete pane.answered;
        }
      } catch (error) { deps.report(error); }
    }
    return pane;
  }
  const switching = id => {
    const change = deps.nativeSessions?.switchState?.(id);
    return change?.phase !== 'stable' ? change : null;
  };
  const batches = createRoleBatches({ readBatch: leadBatch, readReceipt: deps.readRoleReceipt, report: deps.report,
    awaitingVerification: (id, runId) => deps.awaitingRoleVerification?.(id, runId),
    told: (id, runId) => deps.hasRoleNotice?.(id, { id: runId, kind: 'finished' }) === true,
    pending(id, runId) {
      const pane = ends.get(id);
      return pane?.held.has(runId) || pane?.resuming.has(runId);
    },
    bindingOf: id => roleBinding(deps.sessions.get(id)),
    park: hold,
    readResult(id, project, runId, binding) {
      const s = deps.sessions.get(id);
      return s && project?.kind !== 'ssh' && sameConversation(binding, s) ? deps.readLeadHandback?.(s, project, runId) : null;
    },
    stuck: (id, runId) => roleStuck(deps, id, runId),
    bootstrapOf: id => deps.sessions.get(id)?.bootstrapFile, now: deps.now ?? Date.now,
    // A local batch's one check; role-batches.cjs never asks it for an SSH project. Once a repo's test script times out, skip it for this session.
    runBatchCheck: deps.runBatchCheck === undefined ? async (cwd, members, signal) => {
      if (slowCheckCwds.has(cwd)) return await testScript(cwd) ? noCheck('these tests took too long before') : null;
      const result = await runProjectCheck(cwd, { signal });
      // A check stopped because its pane closed says nothing about how long the repo's tests take.
      if (result && result.exitCode === null && !signal?.aborted) {
        if (slowCheckCwds.size >= SLOW_CHECK_LIMIT) slowCheckCwds.delete(slowCheckCwds.values().next().value);
        slowCheckCwds.add(cwd);
      }
      return result;
    } : deps.runBatchCheck, autoCheckMs: deps.autoCheckMs, coalesceMs: deps.roleBatchCoalesceMs,
    rolesBeside: (id, project, cwd, finishedIds) => rolesBeside(deps, id, project, cwd, finishedIds),
    hasTests: deps.runBatchCheck === undefined ? testScript : undefined,
    turnOf: id => { const bootstrap = deps.sessions.get(id)?.bootstrapFile; return bootstrap ? readLeadTurn(bootstrap)?.id : null; },
    every },
  (id, notice) => resume(id, notice, false));
  // Watches the pane's listed batches no end has reached yet (role-batches.cjs watch): one of each batch the lead has not read all
  // of, or only `turnId`'s, each discussion apart. A batch unlisted though its turn is over (an app restart lost the turn's end) is listed first.
  async function watchBatches(terminalId, bootstrap, turnId, project = deps.store?.findTerminal?.(terminalId)?.project, prefetchedRuns = null) {
    const runs = prefetchedRuns ?? await readLeadRoles(bootstrap, { terminalId, recovery: true });
    const turn = turnId ? null : readLeadTurn(bootstrap)?.id, first = new Map();
    for (const run of runs) {
      const batch = run.batch?.id, group = leadDiscussion(run) ?? batch;
      if (batch && !roleAnswerRead(run) && (turnId ? batch === turnId : batch !== turn) && !first.has(group)) first.set(group, { batch, member: run.id });
    }
    if (!first.size) return;
    const pending = pendingFor(terminalId);
    for (const { batch, member } of first.values()) {
      if (!turnId) await sealLeadBatch(bootstrap, batch, deps.now).catch(deps.report);
      if (ends.get(terminalId) !== pending) return;
      await batches.watch(terminalId, project, member);
    }
  }
  function holdSystem(id, notice) {
    if (!systems.has(id)) systems.set(id, new Map());
    const held = systems.get(id);
    held.set(notice.system.key, notice);
    if (held.size > 32) held.delete(held.keys().next().value);
  }
  // Its sender does not tell it again after an app restart, so it is on the disk before anything else can become of it.
  function keepSystem(pane, s, notice) {
    const saved = pane.directory && savedSystem(notice);
    if (saved) addGiven(pane, noticeName(notice), [], saved);
  }
  function releaseAbsent(id, pane) {
    const current = deps.sessions.get(id);
    if (current && current.status !== 'exited' && pane.held.size) return;
    unwatchAbsent(id);
    for (const [key, notice] of pane.held) {
      if (!notice.saved) continue;
      pane.held.delete(key);
      notice.release?.(true);
    }
  }
  // A signed SSH end must have a local copy before the inbox advances its sequence. A channel lost while
  // the pane is away uses the same store. Never replace a retry or a reply already recorded for this run.
  function stashRemoteEnd(s, project, event, call) {
    const id = s.terminalId, pane = pendingFor(id);
    if (deps.hasRoleNotice?.(id, noticeKeyOf({ event }))) return true;
    if (!pane.directory || !runIdPattern.test(event.id)) return false;
    try {
      if (readRemoteEnd(pane.directory, event.id + '.json')) return true;
      if (deps.sessions.get(id) === s) saveRemoteScope(deps, s.nativeSpec, remoteThread(s));
      const notice = pane.held.get(event.id) ?? { project, event, call, scope: remoteScope(s, project) };
      saveRemoteEnd(pane.directory, notice);
      return !!notice.saved;
    } catch (error) { deps.report(error); return false; }
  }
  function hold(id, notice) {
    if (notice.system) return holdSystem(id, notice);
    const pane = pendingFor(id), pending = pane.held, key = heldKey(notice), prior = pending.get(key);
    const remote = notice.project.kind === 'ssh';
    // A run waits in one notice only: its own end gives way to the batch that has it, whichever is held first.
    const single = end => end && !end.members && !end.alone;
    if (!remote && single(notice) && heldFor(pending, key, notice.project)?.members) return notice.release?.(true);
    for (const { event } of !remote && notice.members || []) {
      const own = pending.get(event.id);
      if (single(own)) { pending.delete(event.id); own.release?.(true); }
    }
    if (prior && prior !== notice) notice = joinHeld(prior, notice);
    notice.seq ??= ++pane.order;
    if (remote) notice.receivedAt ??= Date.now();
    pending.set(key, notice);
    if (remote) {
      try { saveRemoteEnd(pane.directory, notice, notice.answered === true); } catch (error) { deps.report(error); }
      if (notice.saved) watchAbsent(id, pane);
    }
    if (pending.size > (remote ? SSH_HELD_LIMIT : 128)) {
      // Evict a recoverable copy first. If the whole pane is unsaved, decline the incoming end.
      for (const [oldest, end] of pending) {
        if (end.project.kind === 'ssh' && !end.saved && oldest !== key) continue;
        pending.delete(oldest);
        if (!end.saved) for (const member of end.members ?? [end]) member.onUndelivered?.();
        end.release?.(true);
        return oldest !== key || !!end.saved;
      }
    }
  }
  function forgetSaved(notice) {
    if (!notice.saved) return;
    try { fs.rmSync(notice.saved, { force: true }); } catch (error) { deps.report(error); }
  }
  // The signed end belongs to a different room. Withdraw its unchecked copy.
  function discardRemoteEnd(s, runId) {
    const pane = ends.get(s.terminalId);
    if (!pane?.directory || !runIdPattern.test(runId)) return;
    const notice = pane.held.get(runId) ?? readRemoteEnd(pane.directory, runId + '.json');
    if (!notice?.call || !matchesRemoteScope(deps, s, notice)) return;
    pane.held.delete(runId);
    if (!pane.held.size) releaseAbsent(s.terminalId, pane);
    forgetSaved(notice);
    notice.release?.(false);
  }
  // Lets go of what was kept of a written notice. One still on its way keeps it until its own receipt.
  function forgetGiven(id, notice) {
    const pane = ends.get(id), name = noticeName(notice);
    try { if (!pane.sending.has(name)) dropGiven(pane, [name]); } catch (error) { deps.report(error); }
  }
  function discardPrevious(id, notice) {
    if (notice.system) forgetGiven(id, notice);
    for (const end of notice.members ?? [notice]) {
      end.onUndelivered?.();
      // A live end refused while another conversation owns the pane must not be
      // recreated from its receipt on return. A speculative receipt read can restart.
      if (end.live && notice.project.kind !== 'ssh') {
        try { deps.markRoleNotice?.(id, { ...noticeKeyOf(end), refused: true }); } catch (error) { deps.report(error); }
      }
      if (end.event) deps.dispatchRefused?.({ id: end.event.id, code: 'dispatch.conversation_changed' });
    }
    forgetSaved(notice);
    notice.release?.(false);
  }
  function acceptsRemoteEnd(s, notice) {
    const id = s.terminalId, { project } = notice;
    const projectId = s.projectId ?? s.nativeSpec?.projectId ?? deps.store?.findTerminal?.(id)?.project?.id;
    if (s.nativeSpec?.leadScopePending) {
      hold(id, notice);
      return false;
    }
    if (projectId && projectId !== project.id || !matchesRemoteScope(deps, s, notice)) {
      discardPrevious(id, notice);
      return false;
    }
    if (!notice.answered) return true;
    if (deps.markRoleNotice?.(id, noticeKeyOf(notice)) !== false) forgetSaved(notice);
    notice.release?.(false);
    return false;
  }
  function resume(id, notice, inherited) {
    const current = deps.sessions.get(id);
    if (!current) return hold(id, notice);
    if (notice.members) {
      const pending = ends.get(id), prior = pending?.held.get(heldKey(notice));
      if (prior) return resumeHeld(id, pending, joinHeld(prior, notice), inherited);
    }
    return send(current, notice, inherited);
  }
  // Keep each run claimed while its notice moves from the held list through asynchronous handback reads to submit.
  async function resumeHeld(id, pending, notice, inherited = true) {
    const key = heldKey(notice), members = notice.members ?? [notice];
    // Before retrying an early notice, let already arrived siblings join it, including receipt-only failures.
    if (notice.order?.length > members.length && pending.held.get(key) === notice && !switching(id)) {
      for (const runId of notice.order) {
        const peer = pending.held.get(runId);
        if (peer) await resumeHeld(id, pending, peer);
        if (pending.held.get(key) !== notice || ends.get(id) !== pending || pending.resuming.has(runId)) return;
      }
      await batches.watch(id, notice.project, members[0].event.id, true);
      if (pending.held.get(key) !== notice || ends.get(id) !== pending) return;
    }
    pending.held.delete(key);
    if (!pending.held.size) unwatchAbsent(id);
    for (const end of members) pending.resuming.set(end.event.id, notice);
    try { await resume(id, notice, inherited); }
    finally { for (const end of members) pending.resuming.delete(end.event.id); }
  }
  // Local conversation gate: holds while scope or binding is still settling and discards notices from a replaced conversation.
  function acceptsLocalEnd(id, s, notice) {
    const binding = notice.binding ??= notice.members?.find(end => end.binding)?.binding ?? roleBinding(s);
    if (s.nativeSpec?.leadScopePending) { hold(id, notice); return false; }
    if (binding.conversation && !s.roleDeliveryId) {
      if (!binding.pending && binding.scope !== s.nativeSpec?.leadScope) { discardPrevious(id, notice); return false; }
      hold(id, notice); return false;
    }
    if (!sameConversation(binding, s)) { discardPrevious(id, notice); return false; }
    return true;
  }
  // The end of a member that was stopped with its lead is told in no notice of its own.
  function dropCutOff(id, end) {
    try { if (deps.markRoleNotice?.(id, noticeKeyOf(end)) !== false) cutOffs.ended(id, end.event.id); } catch (error) { deps.report(error); }
    end.release?.(false);
  }
  const isPausedEnd = (id, { system, members, event }) => !system && (members ?? [{ event }]).every(end => isPausedRun(id, end.event.id));
  function holdOwnerStopped(id, s, notice) {
    if (isPausedEnd(id, notice)) {
      notice.release?.(false);
      // It keeps nothing behind it (drainRoleEnds).
      hold(id, { ...notice, waitsIn: pendingFor(id).round, release: undefined });
      return true;
    }
    if (!staysStopped(id) && deps.nativeSessions?.isOwnerStopped?.(id, s.nativeRuntimeSessionId) !== true) return false;
    notice.release?.(false);
    hold(id, { ...notice, release: undefined });
    return true;
  }
  // What the owner's stop took back waits for the owner's next message or the next start, whatever goes out meanwhile.
  function stopHolds(id, { tookBack }, name) {
    if (!tookBack.has(name)) return false;
    if (deps.nativeSessions?.stopTookBack?.(id, tookBack.get(name))) return true;
    tookBack.delete(name);
    return false;
  }
  // Which of these ends, by name, are told by an earlier writing (`arrived`): the lead's saved conversation holds it, or cannot be read after UNREADABLE_WRITINGS.
  // `waits`: the others that came back unread in this round already, so they go again in the next, and those the owner's stop took back (stopHolds).
  async function arrivedEnds(id, pending, notices) {
    const { given, sending } = pending, arrived = new Set(), waits = new Set(), written = new Map();
    for (const name of notices.map(noticeName)) {
      if (stopHolds(id, pending, name)) waits.add(name);
      const rows = sending.has(name) ? [] : [...given].filter(([, row]) => row.names.includes(name));
      if (rows.length) written.set(name, rows);
    }
    if (!written.size) return { arrived, waits };
    const looked = new Map([...written.values()].flat()), saved = await deps.nativeSessions?.savedInputs?.(id, [...looked.keys()]);
    for (const [name, rows] of written) {
      const told = saved ? rows.some(([clientMessageId]) => saved.has(clientMessageId)) : rows.filter(([, row]) => row.unsure).length >= UNREADABLE_WRITINGS;
      if (told) arrived.add(name); else if (rows.some(([, row]) => row.round === pending.round)) waits.add(name);
    }
    const unread = saved ? [...looked].filter(([clientMessageId, row]) => row.unsure && !saved.has(clientMessageId)) : [];
    for (const [, row] of unread) row.unsure = false;
    if (unread.length && ends.get(id) === pending) try { saveGiven(pending); } catch (error) { deps.report(error); }
    return { arrived, waits };
  }
  const wasGiven = ({ given }, notice) => [...given.values()].some(row => row.names.includes(noticeName(notice)));
  // A system notice written before is over where the saved conversation holds it, and where it no longer applies.
  function systemOver(id, notice, arrived) {
    const { system, release } = notice, read = arrived.has(noticeName(notice));
    if (!read && !system.expired?.()) return false;
    try {
      if (read) (system.riskReceipt ?? system.taken)?.();
      if (!read || deps.markRoleNotice?.(id, noticeKeyOf(notice)) !== false) forgetGiven(id, notice);
    } catch (error) { deps.report(error); }
    release?.(read);
    return true;
  }
  // `notice`: a system notice, one role end, or a turn's batch of ends (`members`, role-batches.cjs), told in one input.
  async function deliver(s, notice, inherited = false) {
    const { project, release, system, members } = notice;
    if (!s) return release?.();
    const id = s.terminalId, pending = pendingFor(id);
    // One written before may have been read, so that is looked up before it is let go (systemOver).
    if (system && !wasGiven(pending, notice) && system.expired?.()) return release?.();
    const remote = project.kind === 'ssh';
    if (!system) {
      notice.seq ??= ++pending.order;
      if (remote) notice.receivedAt ??= Date.now();
    }
    if (!remote && (!system || notice.binding) && !acceptsLocalEnd(id, s, notice)) return;
    if (!system && !members && cutOffs.isEnd(id, notice.event)) return dropCutOff(id, notice);
    if (!members && deps.hasRoleNotice?.(id, noticeKeyOf(notice))) {
      forgetSaved(notice);
      if (system) forgetGiven(id, notice);
      return release?.(true);
    }
    // Letters are the owner's word to a conversation nobody types in (createPositions), so they wait for none.
    if (!system?.letters && holdOwnerStopped(id, s, notice)) return;
    if (remote && s.status === 'exited' || switching(id)
      || !system?.letters && deps.nativeSessions?.awaitingLeadInput?.(id, s.nativeRuntimeSessionId)) return hold(id, notice);
    if (remote && (!system || notice.scope) && !acceptsRemoteEnd(s, notice)) return;
    if ((!remote || system) && !system?.letters && !(s.remoteConnection?.appliedRouting ?? deps.routing?.seatsInfo(project.id))?.conductor) {
      // An acknowledged end has no next inbox event. Rejoin it with earlier batch members
      // when conductor mode returns, without releasing unrelated batches early.
      if (system) forgetGiven(id, notice);
      if ((system || !s.bootstrapFile) && !notice.retry && !members && !notice.alone) return release?.();
      s.resumeWhenConductor = () => ends.get(id) === pending && flushRoleEnds(id, { batches: false });
      return hold(id, notice);
    }
    if (!s.nativeStructured || !s.nativeRuntimeSessionId) {
      release?.(true);
      if (s.nativeStructured || s.bootstrapFile || remote) hold(id, { ...notice, release: undefined });
      return;
    }
    const systemText = system?.text;
    if (system && (typeof systemText !== 'string' || !systemText)) return;
    const conversation = s.roleDeliveryId, away = !deps.sessions.has(id);
    // An end received with the pane already away can still enter its batch and be polled there.
    const changedConversation = () => notice.binding ? !sameConversation(notice.binding, s) : conversation !== s.roleDeliveryId;
    const changed = () => ends.get(id) !== pending || changedConversation()
      || deps.sessions.get(id) !== s && (!away || deps.sessions.has(id));
    const forward = () => {
      if (ends.get(id) !== pending) return release?.(false);
      if (changedConversation()) return discardPrevious(id, notice);
      return resume(id, notice, true);
    };
    // The live inbox checks the room itself. On recovery a readable room can still disprove the saved SSH scope.
    if (remote && inherited && notice.call && deps.roomHost?.needsLeadNotice) {
      const observed = await deps.roomHost.observe(project, s, notice.call, notice.event);
      if (changed() || !matchesRemoteScope(deps, s, notice)) return forward();
      if (observed?.available !== false && !deps.roomHost.needsLeadNotice(notice.event.id)) return discardPrevious(id, notice);
    }
    // A result the lead already read is recorded as told. An end of another conversation is let go.
    const told = system ? [notice] : [], { arrived, waits } = pending.given.size || pending.tookBack.size
      ? await arrivedEnds(id, pending, members ?? [notice]) : {};
    if (arrived && changed()) return forward();
    if (system && arrived && systemOver(id, notice, arrived)) return;
    if (system && waits?.has(noticeName(notice))) return hold(id, notice);
    let read = false, waiting = false;
    for (const end of system ? [] : members ?? [notice]) {
      const key = noticeKeyOf(end), runId = end.event.id;
      if (cutOffs.isEnd(id, end.event)) { dropCutOff(id, end); continue; }
      if (members && deps.hasRoleNotice?.(id, key)) { end.release?.(true); continue; }
      if (members && isPausedRun(id, runId)) { waiting = true; continue; }
      const result = end.result ?? (!remote && deps.readLeadHandback ? await deps.readLeadHandback(s, project, runId) : null);
      if (changed()) return forward();
      if (!remote && !result && s.bootstrapFile && (inherited || s.nativeSpec?.leadScope) && !await isLeadRun(s.bootstrapFile, runId)) {
        if (changed()) return forward();
        discardPrevious(id, end);
        continue;
      }
      let riskReceipt;
      try { riskReceipt = risks.observe(s, project, end.event, result); } catch (error) { deps.report(error); }
      const seen = arrived?.has(noticeName(end)) || !remote && s.bootstrapFile && (await isLeadRunRead(s.bootstrapFile, runId) || await supersededLeadFailure(s, project, end.event, result, deps).catch(() => false));
      if (changed()) return forward();
      if (seen) {
        if (!deps.sessions.has(id)) return forward();
        try {
          riskReceipt?.();
          if (deps.markRoleNotice?.(id, key) !== false) { forgetSaved(end); dropGiven(pending, [noticeName(end)]); }
        } catch (error) { deps.report(error); }
        end.release?.(true);
        read = true;
        continue;
      }
      if (waits?.has(noticeName(end))) { waiting = true; continue; }
      told.push({ ...end, result, riskReceipt });
    }
    // A read result needs a separate wake only when no handback in the batch will start a turn.
    if (!told.length) {
      if (waiting) hold(id, { ...notice, waitsIn: pending.round });
      return read ? risks.resume(s, project) : undefined;
    }
    if (!system && !members && !notice.alone && !remote && s.bootstrapFile && await batches.hold(s, told[0])) return;
    if (changed() || !deps.sessions.has(id)) return forward();
    if (system?.letters ? system.expired() : holdOwnerStopped(id, s, notice)) return;
    if (switching(id)) return hold(id, notice);
    if (!waiting) return submit(s, notice, told, systemText, pending);
    // Only the others of the batch go now, under an id of their own.
    hold(id, { ...notice, waitsIn: pending.round, release: undefined });
    return submit(s, { ...notice, retry: undefined }, told, systemText, pending);
  }
  function holdRetry(id, pending, notice, retry, names) {
    const retrying = { ...notice, retry, answered: undefined, release: undefined };
    hold(id, retrying);
    if (notice.system) return;
    const key = heldKey(retrying);
    // During the asynchronous handback read the retry has left held, but no
    // replacement send owns it yet. submit will filter out a late receipt.
    const current = () => {
      if (ends.get(id) !== pending || names.some(name => pending.sending.has(name))) return false;
      const next = pending.held.get(key) ?? pending.resuming.get((notice.event ?? notice.members[0].event).id);
      return next === retrying || !!retry && next?.retry === retry;
    };
    // Whether the lead's next idle moment sends it again: once in a round, so that a CLI which takes nothing is not tried without end.
    const again = () => {
      if (retrying.againIn === pending.round) return false;
      retrying.againIn = pending.round;
      return true;
    };
    return { current, again, withdraw(delivered) {
      if (!current()) return false;
      if (pending.held.get(key) === retrying) {
        pending.held.delete(key);
        retrying.release?.(false);
        if (!pending.held.size) releaseAbsent(id, pending);
      }
      if (delivered) for (const name of names) pending.sending.add(name);
      return true;
    } };
  }
  async function submit(s, notice, told, systemText, pending) {
    const { project, event, release, system, members } = notice, id = s.terminalId;
    // A notice the lead still holds queued is not sent again: it is recorded once the lead takes it.
    const inFlight = pending.sending, fresh = told.filter(end => !inFlight.has(noticeName(end)) && !deps.hasRoleNotice?.(id, noticeKeyOf(end)));
    if (!fresh.length) return release?.(true);
    if (!system && project.kind === 'ssh' && !notice.saved) {
      try { saveRemoteEnd(pending.directory, notice); } catch (error) { deps.report(error); }
    }
    // Only a role that handed back leaves notes; the lead settles them in the turn this notice starts anyway.
    const drafts = systemText || project.kind === 'ssh' ? '' : draftLines(project.path, fresh.filter(end => end.result?.source === 'finish-role').map(end => end.event.id));
    const text = systemText ?? endsText(fresh, [...risks.lines(s, project, fresh), notice.note, drafts].filter(Boolean));
    const names = fresh.map(noticeName);
    for (const name of names) inFlight.add(name);
    const inputId = notice.retry ?? (system || members?.length > 1 ? null : (event ?? members[0].event).id);
    // After an app restart the id can be that of an earlier writing, which keeps its own row.
    const clientMessageId = inputId && !pending.given.has(inputId) ? inputId : deps.randomUUID();
    const local = !system && project.kind !== 'ssh', noted = system?.sent?.(s, clientMessageId);
    const answered = !system && pending.directory ? () => {
      if (ends.get(id) !== pending) return;
      try {
        if (!local) return saveRemoteEnd(pending.directory, notice, true);
        updateAnswers(pending, fresh, true);
      } catch (error) { deps.report(error); }
    } : undefined;
    const provable = !!pending.directory && namesInputs(s.agent);
    const given = provable || pending.directory && system?.lasts ? written => {
      if (ends.get(id) !== pending) return;
      try {
        if (!provable) return written ? dropGiven(pending, names) : keepSystem(pending, s, notice);
        if (!written) return dropWriting(pending, clientMessageId);
        if (system) { Object.assign(notice, boundTo(s, project)); keepSystem(pending, s, notice); }
        addGiven(pending, clientMessageId, names);
      } catch (error) { deps.report(error); }
    } : undefined;
    const settle = rememberRoleInput(inputs, s, clientMessageId, (replay, freshId, refused) => {
      for (const name of names) inFlight.delete(name);
      if (ends.get(id) !== pending) return;
      try {
        if (refused && system?.returned) return system.returned();
        if (!replay) {
          // If the journal is unwritable, recovery only needs to record the receipt.
          try {
            for (const end of fresh) (end.riskReceipt ?? end.system?.riskReceipt ?? end.system?.taken)?.();
            for (const end of fresh) if (deps.markRoleNotice?.(id, noticeKeyOf(end)) === false) return answered?.();
          } catch (error) { answered?.(); throw error; }
          forgetSaved(notice);
          dropGiven(pending, names);
        }
        if (local) updateAnswers(pending, fresh, false);
        if (replay) {
          if (deps.nativeSessions?.stopTookBack?.(id, clientMessageId)) for (const name of names) pending.tookBack.set(name, clientMessageId);
          const row = pending.given.get(clientMessageId);
          if (row) row.round = pending.round;
          // The router remembers a rejected receipt by input id. A replay keeps the run id but needs another input id.
          return holdRetry(id, pending, notice, freshId && !system ? deps.randomUUID() : notice.retry, names);
        }
      } catch (error) { deps.report(error); }
    }, release, system && !provable ? undefined : pending.queued, answered, given, provable);
    try {
      const receipt = await deps.nativeSessions?.send(id, s.nativeRuntimeSessionId, { clientMessageId, text,
        ...((system?.letters || system?.onlyIdle) && { onlyIdle: true }), ...(system?.images?.length && { images: system.images }) }, 'system');
      // A refusal before admission names no input and has no cached receipt.
      settle(receipt?.status, receipt?.clientMessageId === clientMessageId);
      noted?.(receipt?.status);
    } catch (error) { settle('unknown'); noted?.('rejected'); deps.report(error); }
  }
  function send(s, notice, inherited) {
    return deliver(s, notice, inherited).catch(error => { notice.release?.(); deps.report(error); });
  }
  // The router detaches before close can report the last receipt. On a fresh launch written prompts end as with their CLI (gone), and
  // unwritten ACP turns are retried. A rebind alone may still get a late receipt for either.
  function retireQueue(s, starting) {
    if (!s?.sessionKey || deps.sessions.get(s.terminalId) !== s) return;
    for (const input of ends.get(s.terminalId)?.queued ?? []) {
      if (input.sessionKey === s.sessionKey) continue;
      if (input.delivered || input.started) {
        if (starting) { if (input.delivered) input.gone(); else input.settle('rejected'); }
      } else if (!starting) input.settle('unknown', false);
    }
  }
  function noticeOrder(a, b) {
    const ta = a.savedMtime ?? a.receivedAt ?? Infinity, tb = b.savedMtime ?? b.receivedAt ?? Infinity;
    return (ta !== tb ? ta - tb : 0) || (a.seq ?? 0) - (b.seq ?? 0);
  }
  async function loadRemoteEnds(id, pending) {
    let names;
    try { names = savedEnds(pending.directory); }
    catch (error) { deps.report(error); return []; }
    const claimed = runId => pending.held.has(runId) || pending.resuming.has(runId) || pending.sending.has('finished:' + runId);
    const loaded = [];
    for (const name of names) {
      const runId = name.slice(0, -5);
      // A live retry must not wait for its own saved copy. A signed end can also claim the run during verification.
      if (claimed(runId) || await deps.awaitingRoleVerification?.(id, runId)) continue;
      if (ends.get(id) !== pending || !deps.sessions.has(id)) return [];
      if (claimed(runId)) continue;
      try {
        const notice = readRemoteEnd(pending.directory, name);
        if (notice) loaded.push(notice);
      } catch (error) { deps.report(error); }
    }
    loaded.sort((a, b) => noticeOrder(a, b) || a.event.id.localeCompare(b.event.id));
    for (const notice of loaded) notice.seq ??= ++pending.order;
    return loaded;
  }
  async function drainRoleEnds(id, pending, waits, done) {
    let failed = false, failure;
    try {
      for (;;) {
        const s = deps.sessions.get(id);
        if (!s || ends.get(id) !== pending) return;
        pending.retryOnIdle = false;
        if (s.nativeSpec?.kind === 'ssh' && s.nativeSpec.leadScopePending) {
          restoreRemoteScope(deps, s.nativeSpec);
          try { saveRemoteScope(deps, s.nativeSpec, remoteThread(s)); } catch (error) { deps.report(error); }
        }
        const restored = !isLocalPane(id, s) && pending.directory && !switching(id) ? await loadRemoteEnds(id, pending) : [];
        if (ends.get(id) !== pending) return;
        const queue = [
          ...[...pending.held].map(([key, notice]) => ({ key, notice, fromDisk: false })),
          ...restored.filter(notice => !pending.held.has(heldKey(notice))).map(notice => ({ key: heldKey(notice), notice, fromDisk: true })),
        ].sort((a, b) => noticeOrder(a.notice, b.notice));
        for (const { key, notice, fromDisk } of queue) {
          if (ends.get(id) !== pending) return;
          const skipped = fromDisk ? (pending.held.has(key) || pending.resuming.has(key) || pending.sending.has('finished:' + key)) : pending.held.get(key) !== notice;
          if (skipped) continue;
          await resumeHeld(id, pending, notice);
          // One that waits for the next round keeps nothing behind it.
          if (pending.held.has(key) && pending.held.get(key).waitsIn !== pending.round) break;
        }
        if (ends.get(id) !== pending) return;
        const held = systems.get(id);
        systems.delete(id);
        for (const notice of held?.values() ?? []) {
          if (ends.get(id) !== pending) return;
          await resume(id, notice, true);
        }
        if (waits && ends.get(id) === pending) await batches.flush(id);
        if (!pending.flushAgain || ends.get(id) !== pending) return;
        waits = pending.flushWaits;
        pending.flushAgain = false;
        pending.flushWaits = false;
      }
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      done(failed, failure);
    }
  }
  // `batches: false` leaves the batches' waits alone: an owner's turn is no reason to tell a batch early.
  function flushRoleEnds(id, { batches: waits = true } = {}) {
    const s = deps.sessions.get(id);
    if (!s) return Promise.resolve();
    const existing = ends.get(id);
    if (isLocalPane(id, s) && !existing?.flushing && !existing?.held.size && !systems.get(id)?.size && (!waits || !batches.has(id))) {
      return Promise.resolve();
    }
    const pending = existing ?? pendingFor(id);
    if (pending.flushing) {
      pending.flushAgain = true;
      pending.flushWaits ||= waits;
      return pending.flushing;
    }
    const gate = Promise.withResolvers();
    pending.flushing = gate.promise;
    drainRoleEnds(id, pending, waits, (failed, error) => {
      if (pending.flushing === gate.promise) pending.flushing = null;
      pending.flushAgain = false;
      pending.flushWaits = false;
      if (failed) gate.reject(error);
      else gate.resolve();
    });
    return gate.promise;
  }
  return {
    waiveCheck: risks.waiveCheck, pendingChecks: risks.pendingChecks,
    stashRemoteEnd, discardRemoteEnd,
    // Wakes the pane's lead once with a system notice: { key } keeps it single across retries and restarts. `sent` runs as it is handed over
    // and may return what follows its receipt; `taken` runs once the lead has it. `lasts`: its sender does not tell it again after an app restart.
    // `onlyIdle`: it begins a turn of its own. `returned`: one the conversation refused goes back to its sender and is not tried again here.
    // It belongs to the conversation it is accepted in. `letters`: it begins a turn of its own or waits, and comes with `expired` (createPositions).
    // While held notices go out it only joins them, for their next pass. It never returns that flush: the end being sent can be what
    // brings the notice (risks.resume in deliver), and the flush would then wait for itself.
    deliverSystemNotice(s, project, system = {}) {
      if (typeof system.key !== 'string' || !system.key) return;
      if (!s) return;
      const pending = pendingFor(s.terminalId), notice = { project, system, ...boundTo(s, project) };
      try { if (system.lasts) keepSystem(pending, s, notice); } catch (error) { deps.report(error); }
      if (pending.flushing) {
        holdSystem(s.terminalId, notice);
        pending.flushAgain = true;
        return;
      }
      return send(s, notice);
    },
    async roleEnded(s, project, event, release, live = true) {
      const id = s?.terminalId, remote = project.kind === 'ssh', pending = remote && id ? pendingFor(id) : ends.get(id);
      if (remote && deps.sessions.get(id) === s) {
        try { saveRemoteScope(deps, s.nativeSpec, remoteThread(s)); } catch (error) { deps.report(error); }
      }
      if (pending) {
        if (pending.resuming.has(event.id) || pending.sending.has(noticeName({ event }))) return release?.(true);
        // A replay of any member retries the original notice, with its whole batch or its fresh input id.
        let held = heldFor(pending.held, event.id, project);
        if (!held && remote && pending.directory && runIdPattern.test(event.id)) {
          try { held = readRemoteEnd(pending.directory, event.id + '.json'); } catch (error) { deps.report(error); }
        }
        if (held) {
          if (remote && !held.release) held.release = release;
          else release?.(true);
          if (pending.flushing) {
            if (!pending.held.has(heldKey(held))) hold(id, held);
            pending.flushAgain = true;
            return pending.flushing;
          }
          return resumeHeld(id, pending, held, !!held.members || deps.sessions.get(id) !== s);
        }
        if (pending.flushing) {
          const scope = remote && remoteScope(s, project);
          const lead = remote ? deps.sessions.get(id) ?? s : s;
          hold(id, { project, event, release, scope, live, ...(!remote && lead && { binding: roleBinding(lead) }) });
          pending.flushAgain = true;
          return pending.flushing;
        }
      }
      const scope = remote && remoteScope(s, project);
      const lead = remote ? deps.sessions.get(id) ?? s : s;
      return send(lead, { project, event, release, scope, live });
    },
    isRoleInput: (s, clientMessageId) => inputs.get(s)?.byId.has(clientMessageId) ?? false,
    roleInputEvent(s, event) {
      const opens = event.type === 'session.state' && event.payload.state === 'starting' || event.type === 'turn.started' && event.payload.origin === 'user';
      if (settleRoleInput(inputs.get(s), event) && deps.sessions.get(s.terminalId) === s) {
        const pending = ends.get(s.terminalId);
        if (pending) pending.retryOnIdle = true;
      }
      if (event.type === 'session.state' && event.payload.state === 'starting' && !event.replay) {
        if (deps.sessions.get(s.terminalId) === s) pendingFor(s.terminalId);
        retireQueue(s, true);
        if (s.nativeSpec?.kind === 'ssh') retireQueue(s, false);
      }
      // After what the last start left unread was let go, so that this one may write it again.
      if (opens && !event.replay && deps.sessions.get(s.terminalId) === s && ends.has(s.terminalId)) ends.get(s.terminalId).round++;
      const waiting = deps.sessions.get(s.terminalId) === s && !event.replay ? ends.get(s.terminalId) : null;
      if (event.type === 'turn.started' && event.payload.origin === 'user') waiting?.tookBack.clear();
      // A message of the owner's that joined a running turn begins none, so what a stop took back is looked at as that turn ends too.
      if (event.type === 'session.state' && event.payload.state === 'idle' && (waiting?.retryOnIdle || waiting?.tookBack.size)) {
        waiting.retryOnIdle = false;
        void flushRoleEnds(s.terminalId, { batches: false });
      }
      if (event.type === 'turn.started' && event.payload.origin === 'user') void flushRoleEnds(s.terminalId, { batches: false });
    },
    // A local lead's turn has ended (router.cjs): the roles it started are listed as its batch, and their held ends look again.
    async leadTurnEnded(spec, turnId) {
      if (spec.kind === 'ssh' || !spec.bootstrapFile) return;
      let reminder;
      try { reminder = risks.turnEnded(spec, turnId)?.catch(deps.report); } catch (error) { deps.report(error); }
      const { hasRuns, hasLock } = leadRunState(spec.bootstrapFile, spec.terminalId, deps.sessions.get(spec.terminalId));
      if (hasRuns || hasLock) {
        let runs = hasRuns && !hasLock ? await readLeadRoles(spec.bootstrapFile, { terminalId: spec.terminalId, recovery: true }) : null;
        // A list that cannot be read comes back empty: the seal reads it again under its lock.
        if (!runs?.length || runs.some(run => run.batch?.id === turnId && !Array.isArray(run.batch.members))) {
          await sealLeadBatch(spec.bootstrapFile, turnId, deps.now).catch(deps.report);
          runs = null;
        }
        await batches.sealed(spec.terminalId, turnId);
        await watchBatches(spec.terminalId, spec.bootstrapFile, turnId, undefined, runs);
      } else {
        await batches.sealed(spec.terminalId, turnId);
      }
      await reminder;
    },
    // A pane's role delivery was bound again after its outbox replay (dispatch-intake.cjs bindRoleDelivery): an app restart lost the
    // waits, so each batch is looked after again.
    async resumeRoleBatches(s, project) {
      // A session carried over from an older version can still have the retired completion hold.
      s?.completionWork?.notifications?.delete('agentrix-risk-check');
      if (project?.kind === 'ssh' || !s?.bootstrapFile || s.nativeSpec?.leadScopePending) return;
      retireQueue(s, false);
      const held = ends.get(s.terminalId)?.held.size || systems.get(s.terminalId)?.size;
      const { hasRuns, hasLock } = leadRunState(s.bootstrapFile, s.terminalId, s);
      if (hasRuns || hasLock) {
        await watchBatches(s.terminalId, s.bootstrapFile, null, project);
      }
      await risks.resume(s, project);
      deps.tellTeam?.(s.terminalId);
      if (held && deps.sessions.get(s.terminalId) === s) await flushRoleEnds(s.terminalId, { batches: false });
    },
    // The letters of a notice that is on its way to the pane (`sending`), or was written before and is not known as read, while `waits(id)` for one.
    lettersUnderWay(id, waits) {
      const { sending, given } = pendingFor(id), find = names => names.map(lettersOf).find(ids => ids.some(waits)), going = find([...sending]);
      return { ids: going ?? find([...given.values()].flatMap(row => row.names)), sending: !!going };
    },
    // Whether a notice waits for the pane or is on its way to it: the end of a member, of a whole batch, or a system notice. Those of paused tasks do not count.
    holdsNotices(id) {
      const pane = ends.get(id);
      return !!([...pane?.held.values() ?? []].some(notice => !isPausedEnd(id, notice)) || pane?.resuming.size || pane?.sending.size || systems.get(id)?.size) || batches.has(id);
    },
    // A letter is to the pane what the owner's own message is to one lead: an occasion for all that waited for that.
    nextRound(id) { const pane = pendingFor(id); pane.round++; pane.tookBack.clear(); },
    pendingRoleEnds: id => ends.get(id)?.held.size ? ends.get(id).held : undefined,
    flushRoleEnds: id => flushRoleEnds(id),
    discardRoleEnds(id) {
      forgetRemoteScope(deps, id);
      if (!deps.quitting) {
        const profile = deps.directory ?? deps.app?.getPath?.('userData') ?? (deps.runtimeDir && path.dirname(deps.runtimeDir));
        try { retireRoleConversation(profile, id); } catch (error) { deps.report(error); }
      }
      const pending = ends.get(id);
      unwatchAbsent(id);
      for (const notice of pending?.held.values() ?? []) notice.release?.(false);
      const directory = pending?.directory ?? roleInputDirectory(deps, id);
      if (directory && !deps.quitting) {
        try {
          for (const name of [...savedEnds(directory), 'answered.json', 'given.json', 'lead-scope', 'pending-scope', 'lowered', 'told-team', 'stopped']) {
            try { fs.rmSync(path.join(directory, name), { force: true }); } catch (error) { deps.report(error); }
          }
        } catch (error) { deps.report(error); }
      }
      if (!deps.quitting) cutOffs.forget(id);
      ends.delete(id); systems.delete(id);
      batches.discard(id);
    },
    closeRoleDelivery() {
      absentStop?.();
      absentStop = null;
      absentWatch.clear();
      batches.close();
      for (const pending of ends.values()) {
        for (const notice of pending.held.values()) notice.release?.(false);
      }
      ends.clear();
      systems.clear();
    },
    trackSystemInput: (s, clientMessageId) => rememberRoleInput(inputs, s, clientMessageId),
  };
}

// The owner switched a running session's mode, and the switch holds at once: a running turn is stopped and the session takes
// the mode before the note that tells it, and that note, its next message, starts the turn that carries the stopped work on.
// With work in the background the owner first chooses between stopping it and waiting for it (mode-change.cjs), so the note may be
// sent much later, or never: a change the owner took back, or one whose session ended meanwhile, tells nothing.
// `leaving`: the lead is being moved to another CLI, so its successor opens in the mode and this session is not told it.
function tellMode(deps, trackInput, s, project, leaving = false, remote) {
  if (s.nativeStructured) return switchMode(deps, trackInput, s, project, leaving, remote).catch(deps.report);
}

async function switchMode(deps, trackInput, s, project, leaving, remote) {
  // The note describes the live mode. Overlapping changes finish in order and only the last one has a note to send.
  const history = s.routingHistory;
  const pending = s.routingMode ??= { revision: 0, stopped: false, stoppedAt: 0 };
  if (remote !== undefined && !pending.applying && remote === history?.expected?.conductor) return;
  const revision = ++pending.revision;
  pending.applying = true;
  const stopped = s.nativeRuntimeSessionId
    ? await Promise.resolve(deps.nativeSessions?.applyMode(s.terminalId, leaving)).catch(error => { deps.report(error); return false; }) : false;
  if (stopped === true) { pending.stopped = true; pending.stoppedAt = revision; }
  if (pending.revision !== revision) return;
  pending.applying = false;
  const change = deps.nativeSessions?.switchState?.(s.terminalId);
  if (leaving || stopped === null || deps.sessions && deps.sessions.get(s.terminalId) !== s || change?.fromAgent && change.phase !== 'stable') return;
  const info = remote === undefined ? positionSeat(deps, s.terminalId, project).seats() : s.remoteConnection?.appliedRouting;
  // Returning to the previous mode still needs a turn to continue the work we stopped.
  if (remote !== undefined && (remote !== info?.conductor || !pending.stopped && remote === history?.expected?.conductor)) return;
  const state = deps.routing.noticeState?.(project.id, s.nativeSpec, info);
  const text = deps.routing.modeNote(project, s.skillSessionId || s.nativeSpec?.skillSessionId || s.sessionId, s.agent, pending.stopped, s.nativeSpec, info);
  const delivery = deps.adapterOf(s.agent)?.notes.message(text);
  if (!delivery || !s.nativeRuntimeSessionId) return;
  const clientMessageId = deps.randomUUID();
  trackInput(s, clientMessageId);
  const settle = state && s.trackModeNotice?.(clientMessageId, history.submit(state));
  const receipt = await Promise.resolve(deps.nativeSessions?.send?.(s.terminalId, s.nativeRuntimeSessionId, { clientMessageId, text: delivery.send }, 'system'))
    .catch(error => { deps.report(error); return { status: 'rejected' }; });
  if (['queued', 'delivered', 'consumed'].includes(receipt?.status) && (pending.stoppedAt ?? 0) <= revision) pending.stopped = false;
  settle?.(receipt?.status);
  if (info?.conductor && pending.revision === revision && deps.sessions?.get(s.terminalId) === s) {
    const resume = s.resumeWhenConductor;
    delete s.resumeWhenConductor;
    await resume?.();
  }
}

function tellRemoteRouting(deps, trackInput, s, project, modeChanged, conductor) {
  if (s.cliActive && s.nativeStructured && modeChanged) return tellMode(deps, trackInput, s, project, false, conductor);
}

function nativeSubagent(deps, spec, signal, { runtimeSessionId, providerSessionId, folder }) {
  const s = deps.sessions.get(spec.terminalId), project = deps.store.findTerminal(spec.terminalId)?.project;
  if (deps.quitting || !project || deps.nativeSpecs.get(spec.terminalId) !== spec || !s?.nativeStructured || !s.cliActive
    || s.agent !== 'claude' || s.nativeRuntimeSessionId !== runtimeSessionId || s.claudeSessionId !== providerSessionId
    || signal.terminalId !== spec.terminalId) return;
  const calls = deps.callsOf(s, project);
  if (folder) calls.setFolder(folder);
  // An untyped SDK hook may belong to Claude's own helper.
  calls.subagent(signal, !signal.agentType);
  deps.scheduleState();
}

const unavailableMessage = '原生会话暂不可用，请重试。';
const unavailable = () => { throw new Error(unavailableMessage); };
const emptyUsage = () => ({ month: new Date().toISOString().slice(0, 7), todayUsdMicros: null, monthUsdMicros: null, estimated: true, apiRecords: false });

async function openControl(deps, state) {
  const { createDispatchControl } = await deps.loadDispatchControl();
  const { locateTeam } = deps.loadTeamLocator();
  const { resolveRegistration } = deps.loadDispatchRegistration();
  const letters = deps.letters && createLetterDesk({ letters: deps.letters, report: deps.report,
    deliverLetters: projectId => deps.deliverLetters(projectId, { handedOver: true }),
    stopPosition: (projectId, position) => deps.stopPosition(projectId, position, { byResearcher: true }), isBeforeStop: projectId => deps.isBeforeStop(projectId),
    whyNotRunning: projectId => managerFailure(deps, projectId) });
  // Bind each lead request to the admitted session, even if the pane changes before the request arrives.
  const control = state.dispatchControl = createDispatchControl({ ciWatch: () => deps.ciWatch, letters, schedules: () => deps.schedules,
    async resolveRun(registration) {
      const s = deps.sessions.get(registration.projectId);
      const result = await resolveRegistration({ sessions: deps.sessions, store: deps.store, locateTeam, routing: deps.routing,
        callsOf: deps.callsOf }, registration);
      if (result.lead) {
        result.lead.waiveCheck = payload => deps.waiveCheck(s, result.lead.project, payload);
        result.lead.editTeam = payload => deps.editTeam(s, result.lead.project, payload);
        result.lead.planDiscussion = payload => deps.routing.planDiscussion(result.lead.project.id, payload);
      }
      return result;
    } });
  // A role helper on an SSH server reaches this control over its pane's channel.
  state.controlTunnels = deps.createControlTunnels?.({ accept: (...args) => control.accept(...args), createProcess: deps.createRemoteClaudeProcess });
  ({ address: state.controlAddress } = await control.listen());
}

// Retried starts skip the final failure diagnostics. Keep only the classified timeout until the router
// records that retry, tied to the pane that held the attempt through backoff.
const retryTimeouts = new WeakMap();
function trackedCodex(deps, codexFactory) {
  return { create(spec, emit) {
    const runtime = codexFactory.create(spec, emit), start = runtime.start, resume = runtime.resume, close = runtime.close, bindRemote = runtime.bindHost;
    let accountBinding, accountWatch, lastAccount = null, closed = false;
    const unbindAccount = () => {
      accountWatch?.dispose(); accountBinding?.dispose(); accountWatch = accountBinding = null;
    };
    const readAccount = async () => {
      const current = await runtime.readAccount?.();
      if (current?.kind && !['none', 'unknown'].includes(current.kind)) lastAccount = current;
      else if (runtime.parked && lastAccount) return lastAccount;
      return current;
    };
    // A runtime closed before its start returned or its bind came (a commit's bind follows an await) watches no account.
    const bindAccount = () => {
      if (closed || runtime.parked) return;
      const host = deps.sessions.get(spec.terminalId);
      if (spec.switchStaged && host?.nativeRuntimeSessionId !== spec.runtimeSessionId) return;
      if (host) host.nativeReadConnection = readAccount;
      if (spec.kind !== 'ssh' && !accountWatch) {
        const options = { cwd: spec.cwd, env: spec.env, projectId: spec.projectId, accountLaunch: 'project-open-v1' };
        accountBinding = deps.codexAccounts.attachRuntime?.(options, runtime);
        accountWatch = deps.codexAccounts.watch(options, () => deps.scheduleState());
      }
    };
    const attach = async (open, value) => {
      let result;
      try { result = await open(value); }
      catch (error) {
        const pane = deps.sessions.get(spec.terminalId);
        if (pane && pane.nativeRuntimeSessionId === spec.runtimeSessionId && error?.code === 'rpc_timeout') retryTimeouts.set(pane, timeoutDetail(error));
        throw error;
      }
      bindAccount();
      return result;
    };
    runtime.bindHost = () => { bindRemote?.(); bindAccount(); };
    runtime.start = value => attach(start, value); runtime.resume = value => attach(resume, value);
    if (typeof runtime.park === 'function') {
      const park = runtime.park;
      runtime.park = async (...args) => {
        const parked = await park.apply(runtime, args);
        if (parked) unbindAccount();
        return parked;
      };
    }
    if (typeof runtime.wake === 'function') {
      const wake = runtime.wake;
      runtime.wake = async (...args) => {
        await wake.apply(runtime, args);
        if (!closed && !runtime.parked) bindAccount();
      };
    }
    runtime.close = async () => {
      closed = true;
      unbindAccount();
      await close();
    };
    return !deps.routing ? runtime : deps.routing.trackModelRuntime(runtime,
      { family: 'codex', local: spec.kind !== 'ssh', runtimes: deps.seatModelRuntimes.codex });
  } };
}

// The program a local start runs, from its locator's `start`: a missing one is searched for once more before the start is refused.
// A new answer is told to the settings, and first to `observe`, whoever else keeps what the last check said.
async function programForStart(deps, locator, observe) {
  const before = locator.peek(), found = await locator.start();
  if (found !== before) {
    await observe?.();
    deps.agents?.changed();
  }
  return found;
}

function createClaudeProvider(deps, directory, createClaudeRuntime) {
  const runtime = createClaudeRuntime({ directory, safeStorage: deps.safeStorage, translate: deps.t,
    loadSdk: deps.createSdkLoader({ packaged: deps.app.isPackaged }), request: deps.netRequest(deps.electronNet),
    inspectCli: () => deps.inspectClaude('refresh'), resolveExecutable: () => deps.resolveClaudeExecutable({
      locator: { locate: () => programForStart(deps, deps.claudeLocator, () => deps.checkClaude()) } }),
    // A role of an SSH project runs on the channel its request came over (features/ssh/control-tunnel.cjs), never a new one.
    launchRemote: (spec, options) => spec.channel ? spec.channel.open(spec, options) : launchRemote(deps, spec, { ...options, spawner: true }),
    connectionSpec: deps.connectionSpec,
    // Settings → Claude Code 权限, read again by each owner session as it decides (claude-sdk/query.cjs ownerAsks).
    permissions: () => deps.store.settings?.claudePermissions,
    onCost: entry => {
      if (entry.spec.owner === 'dispatch') return;
      const project = deps.store.findTerminal(entry.spec.terminalId)?.project; if (!project) return;
      deps.dashboard.run(project, { source: 'native', sourceAgent: 'claude', title: 'Claude API', startedAt: Date.now(), model: entry.spec.model },
        { id: entry.usageRecordId, source: 'native', model: entry.spec.model, endedAt: Date.now(), reportedCostUsd: entry.deltaUsdMicros / 1e6,
          billingPath: 'api', usageRecordId: entry.usageRecordId, costCompleteness: 'estimated', reason: 'exit', exitCode: 0 });
    },
  });
  if (typeof runtime?.create !== 'function') return runtime;
  const baseCreate = runtime.create.bind(runtime);
  runtime.create = (spec, emit) => {
    const session = wrapRemoteClaudeRuntime(spec, emit, baseCreate, deps);
    return !deps.routing?.trackModelRuntime || spec?.owner === 'dispatch' ? session : deps.routing.trackModelRuntime(session,
      { family: 'claude', local: spec?.kind !== 'ssh', runtimes: deps.seatModelRuntimes.claude });
  };
  return runtime;
}

function createCodexProvider(deps, createCodexRuntime) {
  return createCodexRuntime({ resolveExecutable: async () => (await programForStart(deps, deps.codexLocator)).file,
    renderImage: deps.generatedImages.render,
    settleImage: deps.generatedImages.settle, translate: deps.t, launchRemote: launchRemote.bind(null, deps),
    // The hook an owner's Codex thread runs before each command, to refuse a stop by program name (codex-app-server/process-guard.cjs).
    ...(deps.integrationDir && { processGuard: { command: process.execPath, args: [path.join(deps.integrationDir, 'dispatch.cjs'), 'guard-command'] } }),
    resetAtLimit: (spec, evidence) => deps.codexAccounts.resetAtLimit({ ...spec, remote: spec.kind === 'ssh', accountLaunch: 'project-open-v1' },
      { ...evidence, enabled: deps.nativeSessions?.getSettings().codexAutoReset === true,
        current: () => evidence.current() && deps.nativeSessions?.getSettings().codexAutoReset === true }) });
}

function wireNativeSessions(deps, positions, directory, codex, codexFactory, providers, state = deps) {
  const options = nativeRouterOptions(deps, directory, codex, codexFactory, providers, undefined, undefined, positions);
  options.claude = state.claudeRuntime;
  state.diagnosticLog = options.diagnosticLog;
  state.nativeSessions = deps.createNativeSessions(options);
  deps.registerClaudeWorker({ control: state.dispatchControl, claude: options.claude,
    roleResultServer: deps.roleResultServer,
    resolveBrokerImages: (run, refs) => deps.resolveBrokerImages?.(run, refs),
    env: () => deps.claudeBackgroundEnvironment(deps.withoutAppImage((deps.process ?? process).env), deps.store.settings?.claudeBackgroundTasks) });
}

async function closePartial(...resources) {
  await Promise.allSettled(resources.map(async resource => resource?.close?.()));
}

// Seed the CLI observation only after the runtime is visible to the host.
function publishClaude(deps, runtime) {
  deps.claudeRuntime = runtime;
  void Promise.resolve().then(() => deps.checkClaude()).catch(() => {});
}

const providerMessage = (deps, id) => deps.adapterOf(id).nativePolicy?.restoreWithoutNative || unavailableMessage;

// The router and the role broker keep the provider object they were given. Fill a missing provider
// in place so a later start cannot replace any other pane's runtime or its account watches.
function nativeProviders(deps, positions, directory, state) {
  const missing = new Map(), loaded = [];
  const claude = {
    facts: () => [{ name: 'billing', reason: { code: 'native_unavailable' }, message: unavailableMessage }],
    usage: { summary: emptyUsage }, credentials: { save: unavailable, clear: unavailable, status: unavailable },
    apiState: unavailable, testConnection: unavailable,
    onAvailabilityChange(fn) { state.changed = fn; return () => state.unsubscribe?.(); },
  };
  const codex = {}, providers = {};
  const loaders = { claude: factory => createClaudeProvider(deps, directory, factory), codex: factory => createCodexProvider(deps, factory) };
  for (const adapter of adapters().filter(adapter => adapter.nativePolicy?.ownerContext)) {
    const { id } = adapter.manifest;
    providers[id] = {};
    loaders[id] = async factory => {
      const runtime = await factory({ dataDir: deps.app.getPath('userData'), clientVersion: deps.app.getVersion?.(), onTreeStopFailure: deps.report, translate: deps.t,
        launchRemote: launchRemote.bind(null, deps),
        remoteContext: (spec, { context, roleServer, child }) => adapter.nativePolicy.ownerContext({ ...spec, context, roleServer, child }, adapter) });
      if (typeof runtime?.create !== 'function') return runtime;
      return { ...runtime, create: (spec, emit) => runtime.create({ ...spec, ...adapter.nativePolicy.ownerContext(spec, adapter) }, emit) };
    };
  }
  async function load([id, target]) {
    let pending;
    const refuse = () => { throw new Error(providerMessage(deps, id)); };
    Object.assign(target, { create: refuse, history: refuse, models: refuse });
    async function attempt() {
      let runtime;
      try {
        const factory = await deps.adapterOf(id).native.load();
        runtime = await loaders[id](factory);
        if (typeof runtime?.create !== 'function' || deps.quitting || state.closed) throw new Error('provider_unavailable');
        if (target === claude) {
          runtime.setBilling?.(state.nativeSessions.getSettings?.()?.claudeBilling ?? null);
          deps.memberAvailability?.observeClaudeRuntime(runtime);
          if (state.changed) state.unsubscribe = runtime.onAvailabilityChange?.(state.changed);
        }
        Object.assign(target, runtime);
        loaded.push(runtime);
        missing.delete(id);
        if (target === claude && state.ready) publishClaude(deps, runtime);
      } catch {
        if (target === claude) deps.memberAvailability?.observeClaudeRuntime(null);
        await closePartial(runtime);
        state.diagnosticLog?.record({ event: 'provider_init_failed', agent: id });
      }
    }
    const retry = () => pending ??= attempt().finally(() => { pending = null; });
    missing.set(id, retry);
    await retry();
  }
  state.claudeRuntime = claude;
  wireNativeSessions(deps, positions, directory, trackedCodex(deps, codex), codex, providers, state);
  return { missing, loaded, load: () => Promise.all(Object.entries({ claude, codex, ...providers }).map(load)) };
}

// By host: the panes whose saved conversation opens for a lead (to) the owner chose on another program since, until its move there has begun or none will.
// The window keeps the owner's words for that lead meanwhile. asks: the window's own start, which asks for the move as it is over (settleNativeStart);
// any other leaves that to whoever began it (terminal-lifecycle.cjs). continues: a turn that was cut off is carried on before. anew: that lead begins without
// the saved conversation, to is fixed from here on. clock: of the pane's opening, shared by all who wait for it, and whether it ran out: that opening was
// stopped as its program stayed silent.
const byHost = () => { const maps = new WeakMap(); return deps => maps.get(deps) ?? maps.set(deps, new Map()).get(deps); };
const takenOver = byHost();
// By host: the panes whose chosen lead began without the saved conversation (from) as that was given up, and its session, null until it has opened.
const leftBehind = byHost();
function endTakeover(deps, id, move = takenOver(deps).get(id)) {
  if (!move || takenOver(deps).get(id) !== move) return;
  clearTimeout(move.clock.timer);
  takenOver(deps).delete(id);
  deps.broadcast?.();
}
// How long the saved conversation's program may take to open it for a move. It counts from the program's last start: a wait for its turn to start, for its
// server's connection (launchRemote) or for the owner's sign-in there is not its silence. A sign-in, or a lead chosen after that time, is looked for each LOOK_MS.
const MOVE_OPENS_MS = 20_000, LOOK_MS = 1000;
function signingIn(deps, id) {
  const { kind, ssh } = deps.findProject(id);
  return kind === 'ssh' && deps.sshAuth?.getPending().some(({ host }) => host === ssh?.host);
}
function timeTakeover(deps, id) {
  if (!takenOver(deps).has(id)) return;
  const waits = signingIn(deps, id);
  lookAfter(deps, id, waits ? LOOK_MS : MOVE_OPENS_MS, waits ? timeTakeover : giveUpOpening);
}
function lookAfter(deps, id, ms, look) {
  const { clock } = takenOver(deps).get(id) ?? {};
  if (!clock || clock.out) return;
  clearTimeout(clock.timer);
  clock.timer = setTimeout(() => { clock.timer = null; look(deps, id); }, ms);
  clock.timer.unref?.();
}
function holdTakeover(deps, id) {
  const { clock } = takenOver(deps).get(id) ?? {};
  if (!clock) return;
  clearTimeout(clock.timer);
  clock.timer = null;
}
function giveUpOpening(deps, id) {
  const move = takenOver(deps).get(id);
  if (!move || move.opened || move.clock.out) return;
  // A sign-in to the server waits for the owner. A lead changed back leaves nothing to move, until the owner chooses another again.
  if (signingIn(deps, id)) return timeTakeover(deps, id);
  if (!movesTo(deps, id, move)) return lookAfter(deps, id, LOOK_MS, giveUpOpening);
  move.clock.out = true;
  // Should the chosen lead not start either, the saved conversation still opens with the next start of the app.
  const s = deps.sessions.get(id);
  if (s) s.keepRestoreOnStop = true;
  // A program that would not stop refuses the next start, which says why.
  deps.nativeSessions.stopNow(id, { byOwner: false }).catch(() => {});
}
// The lead a start of the pane's saved conversation in its own program is moved to after it, null where that one leads or the owner chose none.
function leadAfter(deps, id, { join, resume, agent }) {
  const saved = !join && resume && deps.store?.findTerminal?.(id)?.record?.restore;
  if (!saved?.threadId || agent !== (saved.agent || deps.legacyRestoreAgent)) return null;
  const seats = positionSeat(deps, id).seats();
  return seats?.leadAgent && !seats.savedLeads?.[id] && seats.leadAgent !== agent ? seats.leadAgent : null;
}
// Where a move goes: to the owner's latest choice, null once that is the saved conversation's own program again.
const movesTo = (deps, id, move) => move.anew ? move.to : leadAfter(deps, id, { resume: true, agent: move.from });
// The native sessions with what the window is told of such a move: with the session's snapshot before its view is drawn, and with the workspace until it ends.
function toldOfMoves(deps, service) {
  const leadMovesTo = id => { const move = takenOver(deps).get(id); return move ? movesTo(deps, id, move) : null; };
  const notTaken = (id, { runtimeSessionId }) => { const left = leftBehind(deps).get(id); return left && (left.session ?? runtimeSessionId) === runtimeSessionId ? left.from : null; };
  const begun = id => { const move = takenOver(deps).get(id); if (move?.opened) endTakeover(deps, id, move); };
  const givenUp = id => { const move = takenOver(deps).get(id); return !!move && (move.clock.out || !!move.anew); };
  // The owner's stop while a silent program ends is for the chosen lead's start as well.
  const stopNow = (id, options) => { if (options?.byOwner !== false && givenUp(id)) endTakeover(deps, id); return service.stopNow(id, options); };
  // The window's stop names the conversation it still shows, which is the pane's no longer once that was given up.
  const stopShown = fn => (id, runtimeSessionId, ...options) => !options[0]?.takeBack && givenUp(id) && service.snapshot(id)?.runtimeSessionId !== runtimeSessionId
    ? stopNow(id).then(() => {}) : fn(id, runtimeSessionId, ...options);
  const told = {
    'native:snapshot': fn => id => {
      const snapshot = fn(id), to = leadMovesTo(id), from = snapshot && notTaken(id, snapshot);
      return snapshot && (to || from) ? { ...snapshot, ...(to && { leadMovesTo: to }), ...(from && { leftBehind: from }) } : snapshot;
    },
    'native:interrupt': stopShown, 'native:stop': stopShown,
  };
  return { leadMovesTo, stopNow,
    register: (handle, listen) => service.register((name, fn) => handle(name, told[name]?.(fn) ?? fn), listen),
    // Once asked, the switch itself says how the move stands.
    reconcileLead(projectId, terminals) { const moved = service.reconcileLead(projectId, terminals); terminals?.forEach(begun); return moved; },
    reconcileRestored(id, ...pending) { const moved = service.reconcileRestored(id, ...pending); begun(id); return moved; },
    async continueInterrupted(id, ...turn) {
      const move = takenOver(deps).get(id);
      if (move) move.continues = true;
      try { return await service.continueInterrupted(id, ...turn); } finally { setImmediate(endTakeover, deps, id, move); }
    } };
}

// What the window's resume of a pane opens. It names the seat's program of its moment; the pane's saved conversation opens with its own
// (`savedLeads` of the routing). A lead the owner chose on another program since takes it over (`lead`), as at the startup restore.
function paneResume(deps, id, options) {
  const saved = options.join && !options.sessionId && deps.store?.findTerminal?.(id)?.record?.restore;
  const agent = saved?.threadId && (saved.agent || deps.legacyRestoreAgent), live = deps.sessions.get(id);
  if (!agent || agent === options.agent || live && live.status !== 'exited' && live.agent === options.agent) return options;
  const seats = positionSeat(deps, id).seats();
  if (!seats || seats.savedLeads?.[id]) return { ...options, agent };
  // A program that is not on this computer, looked for to the end, opens nothing to take over.
  const gone = deps.findProject(id).kind !== 'ssh' && deps.agents?.getState?.()?.[agent]?.installed === false && !seats.looking?.includes(agent);
  return gone ? { ...options, resume: false } : { ...options, agent, lead: options.agent };
}

function createNativeStartup(deps, positions) {
  let pending, service, providers, closed = false;
  // Until the router owns a start, closing its pane cancels only that pane's outstanding requests.
  const loading = new Set(), blocked = new Set(), drafts = new Set();
  function cancelLoading(id) {
    for (const request of loading) if (id === undefined || request.id === id) {
      request.cancelled = true;
      request.resolve();
    }
  }
  async function forget(id) { endTakeover(deps, id); leftBehind(deps).delete(id); cancelLoading(id); blocked.delete(id); drafts.delete(id); return service?.forget(id); }
  // While they are not there: everything the native sessions answer (index.cjs), told of none, and refused where it needs one (tests/native-stand-in.test.cjs).
  const none = () => null, no = () => false, nothing = () => {}, done = async () => {}, refuse = async () => unavailable();
  const waiting = {
    snapshot: none, switchState: none, waitingFor: none, leadMovesTo: none, tokenRate: none, providerSessionId: none, planUsage: async () => null, getSettings: () => ({ codexAutoReset: false }),
    rest: id => [...loading].some(request => request.id === id) ? 'busy' : null, renew: async () => false, showLetter: no,
    async stopNow(id) { const starts = [...loading].some(request => request.id === id); cancelLoading(id); return starts; },
    has: no, isParked: no, isUnused: no, isOwnerStopped: no, stopTookBack: no, savedInputs: async () => null, awaitingLeadInput: no, routingPending: no, deferReconnectRouting: no,
    takesKept: no, keptFor: no, standsUnsent: no, leaveWaiting: none, waitingCount: () => 0,
    applyMode: async () => false, atWork: id => [...loading].some(request => request.id === id), draftPanes: () => [...drafts], pendingStarts: () => [], pauseTurns: () => nothing,
    register: nothing, observe: nothing, input: nothing, failed: nothing, holdLimits: nothing, forgetProject: nothing, policyChanged: nothing,
    applyRouting: done, reconcile: done, reconcileLead: done, reconcileRestored: done, continueInterrupted: done, settled: done, earlierHistory: refuse, openHistory: refuse,
    send: refuse, sendKept: refuse, shell: refuse, interrupt: refuse, answer: refuse, stop: refuse, newConversation: refuse, runOptions: refuse, commands: refuse, usage: refuse,
    history: refuse, historyPage: refuse, openPrevious: refuse, testConnection: refuse, keySave: refuse, keyClear: refuse, remoteModels: unavailable, remoteCheck: unavailable,
    start, forget, warm: () => Promise.resolve(false), focusChanged: nothing,
    draftChanged(id, active) { if (active) drafts.add(id); else drafts.delete(id); },
    startupBlocked: id => blocked.has(id),
    setStartupBlocked(id, value) { if (value) blocked.add(id); else blocked.delete(id); },
    async close() { closed = true; cancelLoading(); blocked.clear(); drafts.clear(); },
  };
  async function initialize() {
    const state = {};
    try {
      await openControl(deps, state);
      if (closed || deps.quitting) unavailable();
      const directory = deps.path.join(deps.app.getPath('userData'), 'native-session');
      providers = nativeProviders(deps, positions, directory, state);
      await providers.load();
      if (closed || deps.quitting) unavailable();
      const { dispatchControl, controlTunnels, controlAddress, diagnosticLog } = state;
      service = state.nativeSessions;
      Object.assign(deps, { dispatchControl, controlTunnels, controlAddress, diagnosticLog,
        nativeSessions: { ...service, ...toldOfMoves(deps, service), start, forget, close() {
          closed = state.closed = true;
          cancelLoading();
          deps.memberAvailability?.observeClaudeRuntime(null);
          return service.close?.();
        } } });
      state.ready = true;
      if (!providers.missing.has('claude')) publishClaude(deps, state.claudeRuntime);
      // A shell login can be cancelled before the router is available to remember it.
      for (const id of blocked) service.setStartupBlocked(id, true);
      blocked.clear();
      // So can a draft be written before it.
      for (const id of drafts) service.draftChanged(id, true);
      drafts.clear();
      const warnings = deps.store?.warnings, index = warnings?.indexOf(unavailableMessage);
      if (index >= 0) warnings.splice(index, 1);
    } catch {
      deps.memberAvailability?.observeClaudeRuntime(null);
      await closePartial(state.dispatchControl, state.controlTunnels, state.nativeSessions, ...(providers?.loaded || []));
      providers = service = null;
      deps.nativeSessions = waiting;
      unavailable();
    }
  }
  function ensure() {
    if (closed || deps.quitting) return Promise.reject(new Error(unavailableMessage));
    if (service) return Promise.resolve();
    return pending ??= initialize().finally(() => { pending = null; });
  }
  async function start(id, options) {
    if (closed || deps.quitting) unavailable();
    if (deps.isStartupRestore?.(id) && waiting.startupBlocked(id)) return;
    const { lead, ...opening } = paneResume(deps, id, options), to = lead ?? leadAfter(deps, id, options);
    if (!to || !lead && takenOver(deps).has(id)) return open(id, opening);
    const move = { to, from: opening.agent, asks: !!lead, clock: takenOver(deps).get(id)?.clock ?? {} }, end = () => endTakeover(deps, id, move);
    takenOver(deps).set(id, move);
    // The chosen lead in a new conversation, never the folder's newest. The window is told what it began without.
    const beginAnew = async chosen => {
      const left = { from: move.from, session: null };
      Object.assign(move, { to: chosen, anew: true, asks: false });
      leftBehind(deps).set(id, left);
      try {
        const opened = await open(id, { ...options, agent: chosen, resume: false, restoring: false });
        left.session = opened?.runtimeSessionId;
        return opened;
      } catch (error) { leftBehind(deps).delete(id); throw error; } finally { end(); }
    };
    // Not where the owner's stop or the pane's close called it off, or where a later start waits for the same opening and begins it.
    const ranOut = () => move.clock.out && takenOver(deps).get(id) === move && !closed && !deps.quitting;
    let opened;
    try { opened = await open(id, opening); }
    catch (error) {
      if (!ranOut()) {
        const live = deps.sessions.get(id), chosen = movesTo(deps, id, move);
        if (!lead || !chosen || closed || deps.quitting || error.message === 'session_closed' || live && live.status !== 'exited') { end(); throw error; }
        // A conversation its own program cannot open has nothing to hand over.
        return beginAnew(chosen);
      }
    }
    if (!opened && ranOut()) {
      const chosen = movesTo(deps, id, move);
      // Changed back while that program ended: the saved conversation opens in it again, and moves nowhere.
      if (!chosen) { end(); return open(id, opening); }
      opened = await beginAnew(chosen);
      // Any other caller would carry on the conversation it asked for, or its cut-off turn.
      return lead ? opened : undefined;
    }
    move.opened = true;
    // Whoever began it asks for the move as this returns, or once the turn that was cut off is carried on.
    if (lead || !opened) end(); else setImmediate(() => { if (!move.continues) end(); });
    return opened;
  }
  async function open(id, options) {
    const automatic = deps.isStartupRestore?.(id);
    const load = service ? providers.missing.get(options.agent) : ensure;
    if (load) {
      const request = { id, ...Promise.withResolvers() };
      loading.add(request);
      try { await Promise.race([load(), request.promise]); }
      catch (error) { if (!request.cancelled) throw error; }
      finally { loading.delete(request); }
      if (request.cancelled) {
        if (closed) unavailable();
        if (automatic) return;
        throw new Error('session_closed');
      }
    }
    if (closed || deps.quitting) unavailable();
    if (providers.missing.has(options.agent)) throw new Error(providerMessage(deps, options.agent));
    return automatic ? deps.startRestored(id, service.start, options) : service.start(id, options);
  }
  return ensure;
}

// Use the normal IPC validators for start and resume even if the first initialization failed.
function registerUnavailableNative(deps, handle) {
  async function usage(projectId) {
    const connections = await deps.readNativeConnections(projectId);
    const limits = deps.readNativeSubscriptionLimits(projectId);
    const summary = deps.claudeRuntime?.usage.summary() || emptyUsage();
    const now = Date.now(), reason = 'native_unavailable';
    const agents = Object.fromEntries(adapters().map(({ manifest: { id } }) =>
      [id, { path: null, reason, next: { path: null, reason }, limits: expireQuotaWindows(limits[id], now) ?? null, connection: connections[id] }]));
    return { ...summary, switches: { waiting: 0 }, agents };
  }
  registerIpc({
    router: { start(id, options) { if (!deps.nativeSessions) unavailable(); return deps.nativeSessions.start(id, options); },
      snapshot(id) { deps.findProject(id); return null; }, usage,
      draftChanged(id, active) { deps.nativeSessions?.draftChanged?.(id, active); }, focusChanged(id) { deps.nativeSessions?.focusChanged?.(id); } },
    settings: { get: () => ({ codexAutoReset: false }) }, remoteModels: unavailable,
    handle(name, fn) {
      handle(name, ['native:start', 'native:resume', 'native:snapshot', 'native:usage', 'native:settings-get', 'native:composer'].includes(name) ? fn : unavailable);
    },
  });
}

// The project's channel for a native SSH session, with the server's folder, startup note and role tools. `spawner`: the session
// starts its CLI's processes itself (the Agent SDK's spawn seam), so the channel comes with `spawn` and no child. A session's
// channel opens with the pane's mode and seats (`claudeLead`), as a local lead's bootstrap holds them, so its role tools are
// there from the start and follow later saves (session-presentation.cjs). `bindHost` makes the channel the pane's own once the
// pane's record is this runtime's: the record may be made only after the start (a resume replays first), so the router calls it
// again then (runtime.bindHost).
// The SSH channels of leads staged to take over, by runtime session.
const takeovers = new Map();
const pruneTakeovers = () => { for (const [id, open] of takeovers) if (open.closed) takeovers.delete(id); };
// The switch handoff this computer wrote, sent to the server's handoff file the taking-over lead's note names. A commit the busy
// source lead put off sends it again with the same warm channel, so the channel stays held until it closes.
async function sendSwitchHandoff(spec, file) {
  pruneTakeovers();
  const remote = takeovers.get(spec.runtimeSessionId);
  if (!remote) throw new Error('switch_target_exited');
  const text = await fs.promises.readFile(file, 'utf8');
  if (remote.closed) throw new Error('switch_target_exited');
  await remote.request('write-handoff', { text });
}

async function launchRemote(deps, spec, { signal, readOnly = false, purpose, spawner = false }) {
  const project = deps.findProject(spec.terminalId);
  const agent = spec.agent ?? deps.legacyRestoreAgent ?? 'codex';
  const processOptions = spawner ? null : deps.adapterOf(agent)?.nativePolicy.remoteProcessOptions?.(purpose);
  const named = !!processOptions || spawner;
  // Keep the conversation's original seats, but render each channel's guide and startup note from the current team.
  const sessionId = spec.skillSessionId || spec.sessionId;
  const frozen = readOnly ? null : deps.routing.sessionSnapshot?.(project.id, sessionId);
  const launch = readOnly ? null : deps.routing.launch(project, true, frozen ? null : sessionId, { agent, started: !frozen, spec });
  const routing = readOnly ? null : deps.routing.seatsInfo(project.id);
  const seatsMap = readOnly ? null : deps.routing.dispatchSeats?.(project.id) ?? {};
  const guide = remoteGuide(launch?.guide);
  const remote = new deps.RemoteConnection({ ...project, id: spec.terminalId }, { integrationDir: deps.integrationDir, auth: deps.sshAuth,
    claudeLead: readOnly ? null : { conductor: routing?.conductor === true, seatsMap, launchSeatsMap: (frozen ?? launch)?.agentSeats ?? {} },
    sessionKey: spec.sessionKey, onEvent: deps.onEvent, onControl: (message, connection) => deps.controlTunnels?.receive(message, connection), codingPath: spec.cwd, askpassPath: deps.prepareAskpass(), native: true,
    ...(named && { nativeAgent: agent }),
    guide, readingNote: readOnly ? '' : deps.startupNote(deps.READING_NOTE, '{AGENTRIX_HANDOFF}',
      deps.path.posix.join(project.path, 'skills'), launch, '{AGENTRIX_DISPATCH}', spec.takeover) });
  // A lead taking over from another CLI reads the switch handoff at its note's path on the server, sent there at the commit.
  if (!readOnly && spec.takeover && spec.runtimeSessionId) {
    pruneTakeovers();
    takeovers.set(spec.runtimeSessionId, remote);
    remote.onExit?.(() => { if (takeovers.get(spec.runtimeSessionId) === remote) takeovers.delete(spec.runtimeSessionId); });
  }
  const cancel = () => remote.close();
  if (routing) {
    remote.openedSeats = seatsMap;
    remote.openedGuideKey = guide?.key;
    remote.appliedRouting = { effective: routing.effective, roles: routing.roles, conductor: routing.conductor === true };
  }
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  if (!readOnly) holdTakeover(deps, spec.terminalId);
  const bindHost = () => {
    const host = deps.sessions.get(spec.terminalId);
    if (remote.closed || !host) return;
    if (host.nativeRuntimeSessionId === spec.runtimeSessionId || !named && !host.nativeRuntimeSessionId) {
      host.remoteConnection = remote;
      host.nativeSpec = spec;
      deps.nativeSpecs?.set(spec.terminalId, spec);
    }
  };
  if (!readOnly) bindHost();
  try {
    const info = await remote.ready;
    if (!readOnly && !signal?.aborted) await refreshNativeHandoff(deps, spec, remote, info.cwd || spec.cwd);
    if (signal?.aborted) throw new Error('session_closed');
    if (named && info.nativeAgent !== agent) throw Object.assign(new Error('Remote SSH worker does not support this CLI.'), { code: 'ssh_worker_outdated' });
    if (!readOnly && spawner) spec.onRemoteChannel?.(remote);
    if (!readOnly) timeTakeover(deps, spec.terminalId);
    // The host's alias and address are redacted from a failed start's reason.
    return { cwd: info.cwd || info.root, context: info.context, roleServer: info.roleServer, hosts: [project.ssh.host, project.ssh.host.split('@').at(-1)],
      ...(spawner ? { connection: remote, spawn: options => deps.createRemoteClaudeProcess(remote, options) }
        : { child: processOptions ? deps.createRemoteAgyProcess(remote, processOptions) : deps.createRemoteCodexProcess(remote) }),
      ...(!readOnly && { bindHost }) };
  } catch (error) {
    if (takeovers.get(spec.runtimeSessionId) === remote) takeovers.delete(spec.runtimeSessionId);
    remote.close();
    throw error;
  }
  finally { signal?.removeEventListener('abort', cancel); }
}

// A local, non-takeover note was made before this refresh: once the handoff holds only the placeholder, the note no
// longer asks to read it (handoff.cjs withoutEmptyHandoff). A local conductor lead's note then ends with the project's overview.
async function refreshNativeHandoff(deps, spec, remote, cwd = spec.cwd) {
  if (!deps.refreshHandoff || spec.kind === 'ssh' && !remote) return;
  await deps.refreshHandoff(deps.findProject(spec.terminalId), spec.terminalId, cwd, remote).catch(() => {});
  // Read before the note is touched, so the note changes in one step.
  const facts = spec.kind !== 'ssh' && typeof spec.context === 'string' ? await leadFacts(deps, spec, cwd) : '';
  const prior = overviewBase.get(spec);
  if (prior && spec.context === prior.last) spec.context = prior.base;
  if (spec.kind !== 'ssh' && !spec.takeover && deps.withoutEmptyHandoff) {
    spec.context = deps.withoutEmptyHandoff(spec.context, deps.handoffFile(spec.terminalId));
  }
  if (spec.kind !== 'ssh' && typeof spec.context === 'string') {
    const base = spec.context, next = withProjectOverview(base, facts);
    overviewBase.set(spec, { base, last: next });
    spec.context = next;
  }
}

// A local conductor lead starts knowing the project's files, small entry files and test command (deps.projectFacts, main's read of
// integration/project-facts.cjs), so its first turn dispatches without looking around first. The text is the same for the same
// files (no time in it) and bounded; each refresh replaces it, and a lead outside conductor mode, or without facts, has none.
const overviewBase = new WeakMap();
const OVERVIEW_HEADING = '\n\n# Project overview (written by Agentrix at this session\'s start)\n\n';
const OVERVIEW_BYTES = 8 * 1024;
async function leadFacts(deps, spec, cwd) {
  const project = deps.findProject?.(spec.terminalId);
  const conductor = () => deps.routing?.seatsInfo?.(project.id)?.conductor === true;
  if (!deps.projectFacts || !project || project.kind === 'ssh' || !conductor()) return '';
  try {
    const facts = String(await deps.projectFacts(cwd || project.path, { maxTotalInlineBytes: 4096 }) ?? '').trim();
    // The mode may have been changed while the files were read.
    return conductor() ? facts : '';
  } catch { return ''; }
}

function withProjectOverview(base, facts) {
  if (!facts) return base;
  const bytes = Buffer.from(facts);
  if (bytes.length <= OVERVIEW_BYTES) return base + OVERVIEW_HEADING + facts;
  // Whole lines only, so no path or file is cut in two.
  const kept = bytes.subarray(0, OVERVIEW_BYTES).toString('utf8');
  return base + OVERVIEW_HEADING + kept.slice(0, Math.max(0, kept.lastIndexOf('\n'))) + '\n…';
}

// A written prompt can still be refused. Only consumption confirms its rules and supersedes
// earlier submissions, even when their receipts arrive later.
const MAX_ROUTING_NOTES = 256;
// `changed` runs after each step that can move what the conversation surely knows (`settled`).
function noticeHistory(changed) {
  const notes = [];
  let priorDelivery, earlier;
  return {
    // What it was told last, or nothing while the fate of a note is open.
    get settled() { return notes.length || priorDelivery || earlier ? undefined : this.confirmed; },
    get last() { return notes.findLast(note => note.delivered)?.state ?? priorDelivery?.state ?? earlier ?? this.confirmed; },
    get expected() { return notes.at(-1)?.state ?? this.last; },
    mayKnow(matches) {
      return matches(this.confirmed) || !!earlier && matches(earlier) || !!priorDelivery && matches(priorDelivery.state) || notes.some(note => matches(note.state));
    },
    submit(state) {
      if (notes.length === MAX_ROUTING_NOTES) {
        const oldest = notes.shift();
        // An evicted note can still be the only one consumed. Retain the possibility of native mode
        // and treat the old team's rules as unknown until a later consumption supersedes it.
        const displaced = oldest.delivered ? priorDelivery : oldest;
        if (displaced) earlier = { conductor: earlier?.conductor !== false && displaced.state.conductor };
        if (oldest.delivered) priorDelivery = oldest;
      }
      const note = { state, delivered: false };
      notes.push(note);
      changed();
      const settle = status => {
        if (status === 'delivered') { note.delivered = true; return; }
        const index = notes.indexOf(note);
        if (index < 0 && note !== priorDelivery) return;
        if (status === 'consumed') {
          this.confirmed = state;
          earlier = undefined;
          priorDelivery = undefined;
          notes.splice(0, index + 1);
        } else if (status === 'rejected' || !note.delivered) {
          if (note === priorDelivery) priorDelivery = undefined;
          else notes.splice(index, 1);
        }
      };
      return status => { settle(status); changed(); };
    },
  };
}

// What the pane's conversation was told of its team, kept beside the pane's other records so that an app restart repeats nothing.
// Without a record, or with one of another conversation, the team counts as untold and is told once. `rules` names the conductor's
// rules of that time: after an update that changed them only the mode is known, so the new rules are told with the team.
function createToldTeam(deps) {
  const fileOf = id => {
    const directory = roleInputDirectory(deps, id);
    return directory && path.join(directory, 'told-team');
  };
  const rulesOf = spec => scopeId(launchNote({ conductor: true, remote: spec?.kind === 'ssh', ownerWords: spec?.kind !== 'ssh', ...positionSeat(deps, spec?.terminalId).option }));
  return {
    read(spec, key) {
      const file = fileOf(spec.terminalId);
      try {
        const row = file && readJson(file, null);
        if (row?.key !== key || typeof row.conductor !== 'boolean' || row.team !== null && typeof row.team !== 'string'
          || typeof row.settings !== 'object') return;
        return { conductor: row.conductor, team: row.rules === rulesOf(spec) ? row.team : undefined, settings: row.settings };
      } catch (error) { deps.report(error); }
    },
    // A conversation opened in another pane is told there from now on: the record it left behind would be believed after a restart.
    claim(spec, key) {
      const own = fileOf(spec.terminalId);
      if (!own) return;
      const panes = path.dirname(path.dirname(own));
      for (const pane of fs.existsSync(panes) ? fs.readdirSync(panes) : []) {
        const file = path.join(panes, pane, 'told-team');
        try { if (file !== own && fs.existsSync(file) && readJson(file, null)?.key === key) fs.rmSync(file, { force: true }); }
        catch (error) { deps.report(error); }
      }
    },
    save(spec, key, state) {
      const file = fileOf(spec.terminalId);
      try {
        if (!file) return;
        if (state?.team === undefined) fs.rmSync(file, { force: true });
        else writeJson(file, { key, ...state, rules: rulesOf(spec) });
      } catch (error) { deps.report(error); }
    },
  };
}

const MAX_ROUTING_CONVERSATIONS = 256;
// The provider's conversation outlives the pane binding, the channel and the frozen launch files.
// Some providers first name a new conversation in a later event, after its first input.
function createRoutingHistory(deps) {
  const conversations = new Map(), told = createToldTeam(deps);
  // Only the conversation its pane holds now writes the pane's record: a late receipt of an earlier one changes nothing there.
  function save(history) {
    const s = deps.sessions.get(history.terminalId);
    if (history.key && s?.routingHistory === history) told.save({ terminalId: s.terminalId, kind: s.nativeSpec?.kind }, history.key, history.settled);
  }
  function identify(s, providerId) {
    if (!providerId || !s.routingHistory || s.routingHistory.providerId) return;
    const key = JSON.stringify([s.projectId, s.agent, providerId]);
    s.routingHistory.providerId = providerId;
    s.routingHistory.key = key;
    const existing = conversations.get(key);
    if (existing) {
      conversations.delete(key);
      conversations.set(key, existing);
      s.routingHistory = existing.history;
      s.routingHistory.terminalId = s.terminalId;
      return;
    }
    conversations.set(key, { projectId: s.projectId, history: s.routingHistory });
    if (conversations.size > MAX_ROUTING_CONVERSATIONS) conversations.delete(conversations.keys().next().value);
  }
  function bindRouting(spec, providerId, fresh, trackModeNotice) {
    const s = deps.sessions.get(spec.terminalId);
    if (!s || s.nativeRuntimeSessionId !== spec.runtimeSessionId || !deps.routing?.noticeState) return;
    s.trackModeNotice = trackModeNotice;
    const opened = s.routingHistory = noticeHistory(() => save(opened));
    opened.terminalId = s.terminalId;
    identify(s, providerId);
    const history = s.routingHistory;
    if (fresh) confirmLaunch(s, spec);
    else if (history.key) {
      told.claim(spec, history.key);
      history.confirmed ??= told.read(spec, history.key);
    }
    save(history);
  }
  function confirmLaunch(s, spec) {
    const launch = deps.routing.sessionSnapshot?.(spec.projectId, spec.skillSessionId || spec.sessionId);
    const info = spec.kind === 'ssh' && s.remoteConnection?.appliedRouting?.roles ? s.remoteConnection.appliedRouting : launch;
    if (info) s.routingHistory.confirmed = deps.routing.noticeState(spec.projectId, spec, info);
  }
  function claimRoomNote(projectId, terminalId, spec) {
    const s = deps.sessions.get(terminalId);
    if (!s?.routingHistory) return deps.roomHost?.claimNote(projectId, terminalId);
    // The room combines several notices into one text and one restore function. Collect the routing
    // receipt during that synchronous claim so a later save cannot change what this input confirms.
    const input = s.routingInput = { spec };
    try {
      const note = deps.roomHost?.claimNote(projectId, terminalId);
      return input.state && note ? { ...note, receipt: s.routingHistory.submit(input.state), delivered: input.delivered } : note;
    } finally { delete s.routingInput; }
  }
  function forgetProject(projectId) {
    for (const [key, entry] of conversations) if (entry.projectId === projectId) conversations.delete(key);
  }
  // A provider that names its conversation after the first input: from then on it can be told apart after a restart.
  function named(s, providerId) {
    if (s.routingHistory?.key) return;
    identify(s, providerId);
    if (s.routingHistory?.key) save(s.routingHistory);
  }
  return { identify: named, bindRouting, claimRoomNote, forgetProject, clear: () => conversations.clear() };
}

// The reports that already tell of a difference in words of their own.
const TOLD_DIFFERENCES = new Set(['model_mismatch', 'effort_mismatch', 'fast_unsupported', 'fast_mismatch']);
// What a start lowered because the model has lost it (routing/model-seats.cjs lowerSeat), told once in the conversation it starts.
// Every CLI reports its route as it opens and after a change of seat, so the sentence goes with those reports, as main's sentence
// of a difference does (native-model.ts), and stands until the owner closes it. A resume, a reconnect or a restart of the same
// conversation with the same values is silent: what was told is kept beside the pane's other records.
function createLoweredNotes(deps) {
  const told = new Map();
  const fileOf = id => {
    const directory = roleInputDirectory(deps, id);
    return directory && path.join(directory, 'lowered');
  };
  function read(id) {
    if (!told.has(id)) told.set(id, fileOf(id) ? readJson(fileOf(id), null) : null);
    return told.get(id);
  }
  function save(id, value) {
    told.set(id, value);
    const file = fileOf(id);
    if (!file) return;
    if (value) writeJson(file, value); else fs.rmSync(file, { force: true });
  }
  function words({ effort, fast }) {
    return [effort && deps.t('已调整：这个模型不支持所存的强度，实际使用 {substitute}', { substitute: effort.to === 'default' ? deps.t('默认') : effort.to }),
      fast && (fast.to === true ? deps.t('已调整：这个模型不支持极速，实际使用快速') : deps.t('已调整：这个模型不支持快速，已自动关闭'))]
      .filter(Boolean).join(deps.t('；'));
  }
  function describe(event) {
    const { terminalId: id, runtimeSessionId, provider, payload: { declared, reason, notice } } = event;
    const remote = deps.nativeSpecs?.get(id)?.kind === 'ssh' && !!deps.adapterOf?.(provider)?.nativePolicy?.rememberModelOptions;
    const seat = deps.routing?.leadOptions?.(event.projectId, provider, { remote });
    if (!seat?.lowered) { if (read(id)) save(id, null); return; }
    const { model, lowered: { effort, fast } } = seat;
    // A report about the seat before a change says nothing of this one. A depth of null is one its CLI has no word for.
    if (declared?.model !== model || effort && declared.effort != null && declared.effort !== effort.to
      || fast && declared.fast != null && declared.fast !== fast.to) return;
    const key = JSON.stringify([provider, model, effort ?? null, fast ?? null]), thread = event.providerSessionId ?? null, prior = read(id);
    if (prior?.key !== key || prior.runtimeSessionId !== runtimeSessionId) {
      if (prior?.key === key && thread && prior.thread === thread) return;
      save(id, { key, runtimeSessionId, thread });
    }
    if (TOLD_DIFFERENCES.has(reason)) return;
    const text = words(seat.lowered);
    return notice ? { reason, notice: text + deps.t('；') + deps.t(notice) } : { reason: 'effort_mismatch', notice: text };
  }
  return {
    // The router's own event is changed, so a snapshot read later says the same as the window heard.
    tell(event) {
      if (event.type !== 'routing.updated' || event.replay || event.runId) return;
      try {
        const difference = describe(event);
        if (difference) event.payload = { ...event.payload, ...difference };
      } catch (error) { deps.report(error); }
    },
    // Some CLIs name a new conversation only after its first message.
    bind(id, runtimeSessionId, thread) {
      const prior = told.get(id);
      if (prior?.runtimeSessionId === runtimeSessionId && prior.thread !== thread) save(id, { ...prior, thread });
    },
  };
}

function readFailure(message, { code, stage, method, category, exitCode, signal }) {
  return Object.assign(new Error(message), { code, stage, ...(method && { method }), category, exitCode, signal, uncertain: false });
}

// Whether another pane would go on with this conversation. A closed first pane keeps its record, but no hold on it.
function savedElsewhere({ store, legacyRestoreAgent }, terminalId, agent, threadId) {
  return (store?.projects ?? []).some(project => [project, ...project.terminals ?? []].some(pane => pane.id !== terminalId
    && !(pane === project && project.primaryTerminalClosed) && pane.restore?.threadId === threadId && (pane.restore.agent || legacyRestoreAgent) === agent));
}

function nativeRouterOptions(deps, directory, codex, codexFactory, providers = {}, fallbackFlush, fallbackClose, positions = null) {
  const flush = id => (deps.flushRoleEnds ?? fallbackFlush)?.(id);
  const { identify, bindRouting, claimRoomNote, forgetProject, clear: clearRoutingHistory } = createRoutingHistory(deps);
  const catalogProviders = { codex: codexFactory, ...providers };
  const boundSessions = new WeakMap(), lowered = createLoweredNotes(deps);
  // Records a history read that failed, and gives it the CLI's own words.
  function historyFailure(error, { agent, project, terminalId, nativePolicy }) {
    diagnosticLog?.record({ event: 'history_failed', agent, kind: project.kind, terminalId,
      code: normalizeCode(error.code ?? error.message), reason: normalizeCode(error.category ?? error.message), stderr: timeoutDetail(error),
      exitCode: error.ended?.exitCode ?? error.exitCode ?? null, signal: error.ended?.signal ?? error.signal ?? null });
    const message = project.kind === 'ssh' && nativePolicy.remoteHistoryError?.(error);
    const detail = message || nativePolicy.startupMessage?.(error, { kind: project.kind });
    return detail ? readFailure(deps.t(detail), error) : error;
  }
  const batch = createEventBatcher({ send: (channel, payload) => deps.send(channel, payload), now: deps.now });
  const emit = Object.assign(event => { lowered.tell(event); batch(event); }, { flush: batch.flush, close: batch.close });
  let sdkLoader;
  function bindSessionThread(current, id, providerSessionId, isDelta = false) {
    const spec = current.nativeSpec, prev = boundSessions.get(current);
    if (prev?.bound && prev.providerSessionId === providerSessionId && prev.spec === spec
      && prev.leadScope === spec?.leadScope && !spec?.leadScopePending
      && prev.sessionKey === current.sessionKey && prev.roleDeliveryId === current.roleDeliveryId
      && prev.bootstrapFile === current.bootstrapFile && prev.routingHistory === current.routingHistory
      && prev.inheritedRoleDelivery === current.inheritedRoleDelivery) {
      return;
    }
    if (isDelta && prev && !prev.bound && prev.providerSessionId === providerSessionId) return;
    let scopeSaved = true;
    try { saveRemoteScope(deps, spec, providerSessionId); }
    catch (error) { scopeSaved = false; deps.report(error); }
    identify(current, providerSessionId);
    let roleBound = true;
    if (deps.bindRoleDelivery) {
      const project = deps.store?.findTerminal?.(id)?.project;
      const hadInherited = current.inheritedRoleDelivery, wasPending = !!spec?.leadScopePending;
      const priorDeliveryId = prev?.bound ? prev.roleDeliveryId : prev?.boundDeliveryId;
      const sameBoundThread = prev?.bound ? prev.providerSessionId === providerSessionId : prev?.boundThread === providerSessionId;
      const needsNewDelivery = !!priorDeliveryId && !sameBoundThread;
      deps.bindRoleDelivery(current, project, providerSessionId);
      if (!project) {
        roleBound = false;
      } else if (project.kind !== 'ssh') {
        roleBound = !!current.bootstrapFile && !!current.roleDeliveryId && !spec?.leadScopePending
          && (!needsNewDelivery || current.roleDeliveryId !== priorDeliveryId
            || !!hadInherited && !current.inheritedRoleDelivery || wasPending && !spec?.leadScopePending);
      }
    }
    if (scopeSaved && !spec?.leadScopePending && roleBound) {
      boundSessions.set(current, {
        bound: true, providerSessionId, spec, leadScope: spec?.leadScope,
        sessionKey: current.sessionKey, roleDeliveryId: current.roleDeliveryId,
        bootstrapFile: current.bootstrapFile, routingHistory: current.routingHistory,
        inheritedRoleDelivery: current.inheritedRoleDelivery,
      });
    } else {
      boundSessions.set(current, {
        bound: false, providerSessionId,
        boundThread: prev?.bound ? prev.providerSessionId : prev?.boundThread,
        boundDeliveryId: prev?.bound ? prev.roleDeliveryId : prev?.boundDeliveryId,
      });
    }
  }
  const diagnosticLog = deps.diagnosticLog || (directory ? createDiagnosticLog({
    file: path.join(path.dirname(directory), 'logs', 'native-session.log'),
    retryDetail({ terminalId, runtimeSessionId }) {
      const pane = deps.sessions.get(terminalId);
      if (!pane || pane.nativeRuntimeSessionId !== runtimeSessionId) return;
      const detail = retryTimeouts.get(pane);
      retryTimeouts.delete(pane);
      return detail;
    },
    ...(deps.stderrTail && { redact: deps.stderrTail }),
  }) : null);
  return { directory, diagnosticLog, processBudget: deps.processBudget, claude: deps.claudeRuntime, codex, ...providers,
    // The permissions a conversation of this CLI gets from Settings. One whose policy names none (Claude Code) reads them as it runs.
    ownerPermissions: agent => {
      const { permissions } = deps.adapterOf(agent).nativePolicy, { settings = {} } = deps.store;
      return permissions ? permissions(settings).permissions : settings.claudePermissions;
    },
    resolveSpec(id, agent, resume, validateOnly, launch) {
      const spec = deps.nativeSpec(id, agent, resume, validateOnly, launch);
      // A fresh launch owns the pane before the proxy, history lookup or start queue can make it wait.
      if (!validateOnly && spec && deps.startupErrors?.delete(id)) deps.broadcast?.();
      // The owner starts a new conversation there: what the one before it asked is over. A pane at work refuses the start and keeps its own.
      if (!validateOnly && spec && !resume && !deps.sessions.has(id)) ownerDecisionsOf(deps.sessions)?.clear(id, { questions: 'drop' });
      // A pane at work keeps the spec it has.
      if (!validateOnly && spec && !deps.sessions.has(id)) positions?.launched(id);
      return spec;
    },
    conversationChanged(id, { thread }) {
      const spec = deps.nativeSpecs.get(id);
      if (!spec || !thread || thread === spec.providerSessionId) return;
      spec.providerSessionId = thread;
      if (spec.kind === 'ssh') {
        forgetRemoteScope(deps, id);
        delete spec.leadScopePending;
        delete spec.verifiedPendingScope;
        spec.leadScope = deps.randomUUID();
      }
    },
    ...(deps.refreshHandoff && { refreshHandoff: spec => refreshNativeHandoff(deps, spec) }),
    ...(deps.prepareHandoff && { prepareHandoff: (session, target, options) => deps.prepareHandoff(session, target, {
      ...options, roleEnds: () => deps.pendingRoleEnds?.(session.spec.terminalId),
    }), reserveLeadHandoff: deps.reserveLeadHandoff,
      chooseSwitchTarget: deps.leadSwitchTarget, checkSwitchTarget: deps.checkLeadSwitch, switchOptions: deps.switchOptions, sendSwitchHandoff }),
    rememberNativeInput: deps.rememberNativeInput, observeNativeMemory: deps.observeNativeMemory,
    rooms: deps.rooms, roomError: deps.report, claimRoomNote, bindRouting,
    observeSubagents: (spec, nativePolicy) => nativePolicy.observeSubagents?.(spec, nativeSubagent.bind(null, deps)),
    // An answer from the list of questions settles its own; any other message of the owner is a word on all that waits there.
    onOwnerReply(id, info) {
      const decisions = ownerDecisionsOf(deps.sessions);
      if (!decisions?.answered(info?.clientMessageId)) decisions?.clear(id, { forget: info?.forget === true });
      positions?.ownerSpoke(id);
    },
    onOwnerStop: (id, options) => positions?.ownerStopped(id, options),
    ...(positions && { ownerTime: positions.ownerTime, onOwnerRead: positions.ownerRead }),
    programStarts: id => timeTakeover(deps, id),
    staysStopped: id => positions?.isStopped(id) === true || isHeld(deps, id),
    keptLetters: spec => positions?.keptLetters(spec) ?? [],
    roomRoles: (spec, host) => deps.routing.sessionSnapshot?.(spec.projectId, spec.skillSessionId ?? host?.skillSessionId ?? spec.sessionId)?.roles ?? [],
    // A lead's notice journal is keyed by its provider session; typed notice batches read as Agentrix's own words.
    roomNoticeSender: deps.roleNoticeSender
      ? (spec, entry) => spec.providerSessionId ? deps.roleNoticeSender(spec.providerSessionId, entry) : entry
      : null,
    settleLeadSwitch: id => flush(id),
    leadTurnEnded: (spec, turnId) => deps.leadTurnEnded?.(spec, turnId),
    isFocused: id => deps.activeTerminal === id,
    hasOpenDispatch: id => ((deps.sessions?.get(id)?.calls || deps.AgentCalls?.forTerminal?.(deps.sessions, id))?.openDispatch?.()?.count ?? 0) > 0,
    membersWorking: id => deps.closeRoles?.running([id]) ?? 0,
    stopMembers: id => stopMembers(deps, id),
    hasWaitingRoomMail: id => deps.roomHost?.hasWaitingMail?.(id) === true,
    hasPendingMode: id => deps.sessions?.get(id)?.routingMode?.applying === true,
    hasDraft: id => deps.hasDraft?.(id) === true,
    onForgetProject: forgetProject,
    onClose() { clearRoutingHistory(); (deps.closeRoleDelivery ?? fallbackClose)?.(); },
    savePendingLeadSwitch: (id, pendingLeadSwitch) => {
      if (!deps.quitting && (pendingLeadSwitch || deps.store.findTerminal?.(id)?.record.restore?.pendingLeadSwitch)) {
        deps.store.setRestore(id, { pendingLeadSwitch });
      }
    },
    async reopenHistory(start, { projectId, cwd }, { agent, providerSessionId }) {
      const id = deps.store.addTerminal(projectId);
      try {
        deps.store.setRestore(id, { terminal: true, codex: true, agent, cwd, threadId: providerSessionId });
        await start(id, { agent, resume: true });
        deps.broadcast();
        return id;
      } catch (error) {
        deps.disposeTerminal(id);
        deps.startupErrors.delete(id);
        deps.store.removeTerminal(id);
        deps.broadcast();
        throw error;
      }
    },
    prepareConversation: (spec, transition = {}) => {
      const project = deps.findProject(spec.terminalId), previous = spec.skillSessionId || spec.sessionId, skillSessionId = deps.randomUUID();
      const { nativePolicy } = deps.adapterOf(spec.agent);
      const pane = positionSeat(deps, spec.terminalId, project);
      const lead = deps.routing.leadOptions(project.id, spec.agent, { remote: project.kind === 'ssh' && !!nativePolicy.rememberModelOptions, ...pane.option });
      // A move to another CLI already names the seat it goes to: model, depth and speed are taken from it together.
      const chosen = transition.crossProvider && (spec.model ?? spec.effort) != null ? spec : lead;
      const runOptions = { model: chosen?.model ?? null, effort: chosen?.effort ?? null, fast: chosen ? chosen.fast ?? false : null,
        ultracode: lead?.ultracode === true };
      const launch = deps.routing.launch(project, project.kind === 'ssh', skillSessionId, { agent: spec.agent, started: true, spec: runOptions, ...pane.option });
      const cleanBootstrap = transition.newConversation ? deps.prepareConversationBootstrap?.(spec, launch, lead || null) : null;
      if (transition.crossProvider) deps.prepareSwitchEnvironment(spec);
      Object.assign(spec, { skillSessionId, ...runOptions, ...(pane.spec ?? (spec.position && { position: null, readOnly: false })),
        ...(nativePolicy.rememberModelOptions && { launchModelOptions: { model: runOptions.model, effort: runOptions.effort } }),
        seatsMap: launch?.agentSeats,
        memorySeat: leadMemorySeat(launch),
        env: { ...spec.env, AGENTRIX_SEATS: project.kind === 'ssh' ? JSON.stringify(launch?.agentSeats ?? null) : deps.writeSeatMap(launch?.agentSeats) } });
      nativePolicy.observeSubagents?.(spec, nativeSubagent.bind(null, deps));
      if (project.kind !== 'ssh') spec.context = deps.startupNote(deps.READING_NOTE,
        spec.handoffFile || (!spec.takeover && deps.handoffFile(spec.terminalId)), deps.path.join(project.path, 'skills'), launch, null, spec.takeover);
      return committed => {
        if (!committed && cleanBootstrap) {
          try { cleanBootstrap(); } catch (error) { deps.report(error); }
        }
        if (committed && spec.bootstrapFile) {
          try { deps.updateDispatchLaunchSeats(spec.bootstrapFile, launch?.agentSeats); } catch (error) { deps.report(error); }
          try { deps.updateDispatchSeats(spec.bootstrapFile, deps.routing.dispatchSeats?.(spec.projectId) ?? launch?.agentSeats ?? {}); } catch (error) { deps.report(error); }
          if (nativePolicy.bootstrapLead) {
            try { deps.updateBootstrapLead(spec.bootstrapFile, lead); } catch (error) { deps.report(error); }
          }
        }
        // A new conversation does not inherit the previous one's CI watches.
        if (committed && transition.newConversation) {
          deps.ciWatch?.cancelTerminal(spec.terminalId);
          delete spec.leadScopePending;
          delete spec.verifiedPendingScope;
          try { saveRemoteScope(deps, spec); } catch (error) { deps.report(error); }
        }
        deps.routing.endSession(project.id, committed ? previous : skillSessionId);
      };
    },
    readHistory: async (id, { signal, agent: requested, list = false, env } = {}) => {
      const project = deps.findProject(id);
      const spec = deps.nativeSpecs.get(id);
      const saved = deps.store.findTerminal(id).record.restore;
      const agent = requested ?? (project.kind === 'ssh' ? deps.legacyRestoreAgent : spec?.agent ?? saved?.agent);
      const { nativePolicy, manifest } = deps.adapterOf(agent) || {};
      const provider = providers[agent] || (nativePolicy?.structuredHistory && codexFactory);
      if (list && (!nativePolicy?.historyList || !provider)) throw new Error('此会话不提供历史列表。');
      // An SSH pane continues only the conversation it saved; this computer's records say nothing of the server's.
      if (!provider) return project.kind === 'ssh' ? { [agent]: null } : deps.folderHistory(deps.folderOf(id));
      if (project.kind === 'ssh' && !deps.support(manifest, 'ssh.native').ok) throw new Error('此 CLI 不支持 SSH 原生会话。');
      const bound = project.kind === 'ssh' || spec?.agent === agent ? spec : null;
      const history = await provider.history({ agent, kind: project.kind, owner: 'gui', projectId: project.id, terminalId: id,
        cwd: bound?.cwd || saved?.cwd || project.path, env: env ?? bound?.env, geminiDir: bound?.geminiDir,
        sessionId: deps.randomUUID(), sessionKey: deps.randomUUID(), providerSessionId: null }, { signal })
        .catch(error => { throw historyFailure(error, { agent, project, terminalId: id, nativePolicy }); });
      if (deps.findProject(id) !== project) throw new Error('项目已变化，请重试。');
      if (nativePolicy.historyList) return list ? history : { [agent]: history[0] ?? null };
      return { [agent]: history, [deps.defaultNativeAgent ?? 'claude']: null };
    },
    // The conversations this pane's lead had before, by the project's own record: none of a member, of another folder or saved for another pane.
    earlierConversations: async ({ projectId, terminalId, agent, cwd }) => {
      const remote = deps.findProject(terminalId)?.kind === 'ssh';
      const isHere = folder => typeof folder === 'string' && (remote ? path.posix.resolve('/', folder) === path.posix.resolve('/', cwd) : sameDirectory(folder, cwd));
      return (await deps.rooms.earlier(projectId, terminalId, agent)).filter(row => isHere(row.cwd) && !savedElsewhere(deps, terminalId, agent, row.id))
        .map(row => row.id);
    },
    // One page of what the CLI itself has for the folder, whoever began it.
    listEarlier: async ({ agent, terminalId, cwd, env, geminiDir }, { cursor, signal }) => {
      const project = deps.findProject(terminalId), { nativePolicy } = deps.adapterOf(agent);
      const provider = { claude: deps.claudeRuntime, ...catalogProviders }[agent];
      if (!provider?.listHistory) throw new Error('此会话不提供历史列表。');
      const page = await Promise.resolve().then(() => provider.listHistory({ agent, kind: project.kind, owner: 'gui', projectId: project.id, terminalId,
        cwd, env, geminiDir, sessionId: deps.randomUUID(), sessionKey: deps.randomUUID(), providerSessionId: null }, { signal, cursor }))
        .catch(error => { throw historyFailure(error, { agent, project, terminalId, nativePolicy }); });
      if (deps.findProject(terminalId) !== project) throw new Error('项目已变化，请重试。');
      return page;
    },
    remoteModels: async (id, agent) => {
      const project = deps.findProject(id), { nativePolicy, manifest } = deps.adapterOf(agent) || {};
      const provider = catalogProviders[agent];
      if (project.kind !== 'ssh' || !(manifest?.models.remoteCatalog || manifest?.models.sshRoutingCatalog) || !provider?.models) throw new Error('此 CLI 不提供远端模型目录。');
      const rows = await provider.models({ agent, kind: project.kind, projectId: project.id, terminalId: id,
        cwd: project.path, sessionId: deps.randomUUID(), sessionKey: deps.randomUUID() }).catch(error => {
        throw readFailure(deps.t(nativePolicy.startupMessage(error, { kind: project.kind })), error);
      });
      if (deps.findProject(id) !== project) throw new Error('项目已变化，请重试。');
      return manifest.models.sshRoutingCatalog ? rows.map(row => modelRow(row)).filter(row => row?.family === agent) : rows;
    },
    // Whether the server of an SSH project can run this CLI (its manifest's models.sshCheck): nothing, or its sentence why not.
    remoteCheck: async (id, agent) => {
      const project = deps.findProject(id), { nativePolicy, manifest } = deps.adapterOf(agent) || {};
      if (project?.kind !== 'ssh' || !manifest?.models.sshCheck || !nativePolicy?.remoteCheck) throw new Error('此 CLI 不检查远端安装。');
      const launched = await launchRemote(deps, { agent, kind: 'ssh', terminalId: id, cwd: project.path, sessionKey: deps.randomUUID() },
        { readOnly: true, spawner: true });
      try { await nativePolicy.remoteCheck(launched.connection); }
      catch (error) { throw readFailure(deps.t(error.message), error); }
      finally { launched.connection.close(); }
    },
    readCommands: spec => {
      // The command files of an SSH project are on the server: its session lists the commands its CLI reports there, with only the
      // CLI's built-in table from here (no folder is read: listAgentCommands reads files only for a project path).
      const env = spec.env || (deps.process ?? process).env;
      const value = name => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
      return deps.listAgentCommands({ agent: spec.agent, projectPath: spec.kind === 'ssh' ? null : spec.cwd,
        home: value('USERPROFILE') || value('HOME') || require('node:os').homedir(),
        claudeHome: value('CLAUDE_CONFIG_DIR'), codexHome: value('CODEX_HOME') })
        .then(rows => rows.map(row => ({ ...row, description: deps.t(row.description) })));
    },
    connections: deps.readNativeConnections, usageInputs: deps.readNativeUsageInputs,
    remoteLimits: async (projectId, agent, read) => {
      const live = deps.liveHost(projectId, agent);
      const project = deps.store.projects.find(entry => entry.id === projectId);
      if (!live && (!project || !deps.projectAccounts?.eligible?.(project, agent))) return undefined;
      const channel = () => {
        if (live) return deps.liveHost(projectId, agent) === live ? live.remoteConnection : null;
        try { return deps.remoteFor(projectId); } catch { return null; }
      };
      const remote = channel();
      if (!remote) return null;
      // A live session there answers from its own CLI process (planUsage), without a turn.
      const result = await read(remote, { live: live ? () => deps.nativeSessions?.planUsage?.(live.terminalId) ?? null : null,
        loadSdk: deps.createSdkLoader && (sdkLoader ||= deps.createSdkLoader({ packaged: deps.app?.isPackaged === true })) });
      return channel() === remote && !remote.closed ? result : null;
    },
    validateProject: projectId => {
      const project = projectId && deps.store.projects.find(project => project.id === projectId);
      if (projectId && !project) throw new Error('项目已关闭。');
      return project || null;
    },
    activateNative: deps.activateNative,
    // A local start keeps the original launch object in the pane. Only mirror options the bound runtime has taken.
    routingApplied({ terminalId, runtimeSessionId, model, effort, fast, ultracode }) {
      const s = deps.sessions.get(terminalId);
      if (s?.nativeSpec && s.nativeRuntimeSessionId === runtimeSessionId) {
        Object.assign(s.nativeSpec, { model, effort, fast, ...(ultracode !== undefined && { ultracode }) });
        if (s.nativeSpec.launchModelOptions) s.nativeSpec.launchModelOptions = { model, effort };
      }
    },
    settleStart: (spec, reason) => settleNativeStart(deps, spec, reason, flush),
    emit, changed: (id, event) => {
      if (!event) { (id ? deps.broadcast || deps.scheduleState : deps.scheduleState)?.(); return; }
      const observeDecision = () => {
        if (event.replay || event.type === 'item.delta') return;
        const decisions = ownerDecisionsOf(deps.sessions);
        if (!decisions) return;
        if (event.type === 'session.state' && ['stopped', 'failed', 'disconnected'].includes(event.payload?.state)) {
          decisions.endSession(id);
          if (!deps.sessions.get(id)) decisions.stand(id, []);
          return;
        }
        if (event.type === 'item.upsert' && ['agent-message', 'plan'].includes(event.payload?.kind)
          && event.payload.status === 'completed' && event.payload.content && event.payload.content.discarded !== true) {
          const session = deps.sessions.get(id), said = {
            key: `native:${event.runtimeSessionId}:${event.itemId}`, at: event.occurredAtMs ?? event.receivedAtMs,
            text: event.payload.content.text,
            speaker: { kind: 'agent', role: 'lead', agent: event.provider, model: session?.nativeObservedModel ?? session?.agentSettings?.model ?? null },
          };
          // The manager of a split lead speaks to nobody: it asks and reports by letter, and the Researcher tells the owner.
          if (positionOf(deps.store?.findTerminal?.(id)?.project, id) === 'manager') return;
          decisions.questions.hear(id, said);
          if (event.payload.content.mentionsOwner === true) decisions.observe(deps.store?.findTerminal?.(id)?.project, id, said);
        }
      };
      const previous = deps.sessions.get(id);
      const switching = event.type === 'switch.updated';
      if (!switching) deps.structuredEvent(id, event);
      const current = deps.sessions.get(id);
      // A scheduled restore can report its failure between spec resolution and this runtime taking the pane.
      if (!event.replay && event.type === 'session.state' && event.payload.state === 'starting'
        && current?.nativeRuntimeSessionId === event.runtimeSessionId) deps.startupErrors?.delete(id);
      // Reconnect reuses the same launch and outbox, so bindRoleDelivery sees no change to bind again.
      if (current !== previous && current?.nativeSpec && current.nativeSpec === previous?.nativeSpec) current.roleDeliveryId ??= previous.roleDeliveryId;
      try {
        // A /new saves the thread while the old host is still present. Only its own runtime's events bind delivery.
        if (current?.nativeStructured && current.nativeRuntimeSessionId === event.runtimeSessionId) {
          if (switching && event.payload.fromAgent && event.payload.phase !== 'stable') ownerDecisionsOf(deps.sessions)?.clear(id, { leadOnly: true, questions: 'keep' });
          if (event.providerSessionId) {
            lowered.bind(id, event.runtimeSessionId, event.providerSessionId);
            bindSessionThread(current, id, event.providerSessionId, event.type === 'item.delta');
          }
        }
        observeDecision();
        // The pane may be in another conversation now, with other questions about the team. One being closed has no session left and asks none.
        if (!event.replay && ['session.state', 'switch.updated'].includes(event.type) && current) deps.showTeamQuestions?.(id);
      } catch (error) { deps.report(error); }
      finally {
        // The switch handler broadcasts immediately. Include the replacement binding in that same snapshot.
        if (switching) deps.structuredEvent(id, event);
      }
      if (event.type === 'session.state' && event.payload.state === 'disconnected') (deps.broadcast || deps.scheduleState)?.();
    },
    saveSession(id, saved) {
      deps.store.setRestore(id, { terminal: true, codex: true, agent: saved.agent, threadId: saved.providerSessionId,
        nativeTransport: deps.adapterOf(saved.agent).nativePolicy.transport, ...(saved.cwd && { cwd: saved.cwd }),
        ...(saved.interrupted !== undefined && { interrupted: saved.interrupted }) });
      const s = deps.sessions.get(id);
      if (saved.keepOnStop && s?.nativeStructured) s.keepRestoreOnStop = true;
    },
    saveModelOptions: (id, modelOptions) => deps.store.setRestore(id, { nativeModelOptions: modelOptions }),
    invalidateSession: (id, threadId, agent) => {
      const saved = deps.store.findTerminal(id)?.record.restore;
      if (threadId && saved?.threadId === threadId && (saved.agent || deps.legacyRestoreAgent) === agent) deps.store.setRestore(id, { threadId: null, interrupted: false });
    },
    saveInterrupted(id, interrupted) {
      if (!deps.quitting) deps.store.setRestore(id, { interrupted }, interrupted && deps.takeTurnStart?.(id));
    } };
}

// Whether a letter to the manager is a task or change from after its last stop, or resumes one. Without the mark (`stale` of letters.cjs) one in the owner's words is.
const isNewWork = ({ kind, owner, resumes, stale = !owner?.length }) => !!resumes || ['task', 'change'].includes(kind) && !stale;

// Whether work is from before the last stop of the manager, by one time for each Researcher, by its pane: that of the stop, kept over an app restart, and 0 once
// the Researcher has read something the owner sent later. isPaused: whether the manager is stopped or has a paused task.
function createStopTimes(deps, projectAt, isPaused) {
  const times = new Map();
  let last = 0;
  // No two are alike, so that what was sent and a stop always have an order.
  const ownerTime = () => last = Math.max(last + 1, Date.now());
  const began = ownerTime(), paneOf = project => positionPanes(project)?.researcher;
  const fileOf = id => { const directory = roleInputDirectory(deps, id); return directory && path.join(directory, 'manager-stop'); };
  function timeOf(project) {
    const id = paneOf(project);
    if (!id) return 0;
    if (!times.has(id)) {
      let saved = null;
      try { saved = fileOf(id) && readJson(fileOf(id), null); } catch (error) { deps.report(error); }
      // A stop of an earlier version, or of before a new split, has no time here: only what the owner sends in this run of the app is later.
      times.set(id, Number.isFinite(saved?.at) ? saved.at : isPaused(project) ? began : 0);
    }
    return times.get(id);
  }
  // False where the disk did not take it: it holds in this run of the app alone.
  function set(project, at) {
    const id = paneOf(project), file = id && fileOf(id);
    if (!id || times.get(id) === at) return true;
    times.set(id, at);
    try { if (file) retryFileOperation(() => writeJson(file, { at })); return true; } catch (error) { deps.report(error); return false; }
  }
  return { ownerTime, timeOf, set,
    managerStopped: project => set(project, ownerTime()),
    ownerRead(id, at) {
      const project = projectAt(id);
      if (positionOf(project, id) !== 'researcher') return;
      try { const stop = timeOf(project); if (stop && at > stop) set(project, 0); } catch (error) { deps.report(error); }
    },
  };
}

// The positions the owner stopped, kept over an app restart with the letters that waited then: those wake it no more. `opening`: the stop
// ended its start, so it has no conversation to wake. `manager`: it was the Engineering Manager's, whose members stop with it.
// `paused`: its tasks are paused on the disk (letters.cjs). owed: the panes that go on and have not been given what was held for them yet.
function createOwnerStops(deps, delivery, { waiting, projectAt, rest, stopMembers, tellCutOff, managerStopped }) {
  const stops = new Map(), owed = new Set();
  const stopFile = id => { const directory = roleInputDirectory(deps, id); return directory && path.join(directory, 'stopped'); };
  function savedStop(id) {
    if (!stops.has(id)) {
      let saved = null;
      try { saved = stopFile(id) && readJson(stopFile(id), null); } catch (error) { deps.report(error); }
      const stop = Array.isArray(saved?.letters) ? saved : null, project = projectAt(id);
      stops.set(id, stop);
      // The disk did not take the pause then, or an earlier version kept the stop.
      if (stop?.manager && !stop.paused && positionOf(project, id) === 'manager') keepStop(id, { ...stop, paused: pauseTasks(project, stop.letters) });
    }
    return stops.get(id);
  }
  // One lead is woken as ever, whatever the pane was before.
  const stopOf = id => positionOf(projectAt(id), id) ? savedStop(id) : null;
  // Letters alone wait for a stopped Researcher. Nothing at all wakes a stopped manager: nobody types to it, so nobody could stop it again there.
  const isStopped = id => positionOf(projectAt(id), id) === 'manager' && !!savedStop(id);
  // False where the disk did not take it: it holds in this run of the app alone.
  function keepStop(id, stop) {
    stops.set(id, stop);
    const file = stopFile(id);
    try { if (file && stop) retryFileOperation(() => writeJson(file, stop)); else if (file) fs.rmSync(file, { force: true }); return true; } catch (error) { deps.report(error); return false; }
  }
  // What was under way and what waited stays so until the owner resumes it, task by task. False where the disk did not take it.
  function pauseTasks(project, among) {
    let isKept = true;
    try { deps.letters?.pause(project.id, among); } catch (error) { deps.report(error); isKept = false; }
    // Nothing has started, but what hears of starts (app/manager-work.cjs) lists the tasks anew.
    try { deps.letters?.started(project.id, []); } catch (error) { deps.report(error); }
    return isKept;
  }
  function keepOwnerStop(id, { opening = false } = {}) {
    const project = projectAt(id), position = positionOf(project, id), manager = position === 'manager';
    const isTimed = !manager || managerStopped(project);
    return !position || keepStop(id, { letters: waiting(project, position).map(letter => letter.id), opening: opening || stopOf(id)?.opening === true,
      manager, ...(manager && { paused: pauseTasks(project) }) }) && isTimed;
  }
  // The manager's members stop with it, whichever way the owner stopped it.
  function ownerStopped(id, options) {
    keepOwnerStop(id, options);
    if (isStopped(id)) void stopMembers(id, { again: true });
  }
  function letGo(project, id) {
    const { opening, manager } = savedStop(id);
    // One more look at what the stopped manager had started: from here on its starts are wanted. After a join only the stop tells whose it was.
    if (manager) void stopMembers(id);
    keepStop(id, null);
    delivery.nextRound(id);
    owed.add(id);
    if (!opening || rest(id) !== null) return;
    const { agent, threadId } = deps.store.findTerminal(id)?.record?.restore ?? {};
    const start = { agent: agent ?? positionSeat(deps, id, project).seats()?.leadAgent, resume: !!threadId };
    Promise.resolve(deps.nativeSessions.start(id, start)).catch(deps.report);
  }
  // Whether letters, none of a paused task among them, may wake the pane: a stopped one only for work handed over since words of the owner's from after the stop, or
  // resumed, and one that waits for the owner after a quit (app/carry-on.cjs) only for such work in words of theirs from this run of the app.
  const began = Date.now();
  function wakeable(project, id, letters) {
    const stop = stopOf(id), held = isHeld(deps, id);
    if (!stop && !held) return true;
    const isAsked = letter => isNewWork(letter) && !stop?.letters.includes(letter.id) && (!held || letter.at >= began && (letter.resumes || letter.owner?.length > 0));
    if (!letters.some(isAsked)) return false;
    if (stop) letGo(project, id);
    if (held) deps.carryOn.letGo(id);
    return true;
  }
  // What was held goes out: into the turn of what woke the pane, or where nothing did, by itself. The members that were cut off come first.
  function handBack(id) {
    owed.delete(id);
    void Promise.resolve(tellCutOff(id)).then(() => delivery.flush(id)).catch(deps.report);
  }
  return { owed, savedStop, stopOf, isStopped, keepStop, keepOwnerStop, ownerStopped, letGo, wakeable, handBack };
}

// The task a member of the pane was started for: as the manager's work has it (app/manager-work.cjs), else as its start was signed. Null where it names none.
function taskOfRun(deps, project, id, runId) {
  const known = deps.managerWork?.taskOfRun(project, runId) ?? null, s = deps.sessions.get(id);
  return known ?? (s?.bootstrapFile ? readLeadRolesSync(s.bootstrapFile, s).find(run => run.id === runId)?.ownerTask ?? null : null);
}

// The members of a stopped manager. cutOffs: who they were, on the disk (cut-off.cjs). Those of a paused task are told of once it goes on.
function createMemberStops(deps, delivery, cutOffs, projectAt, isPausedRun) {
  // unstopped: by pane, the members that could not be stopped. Only the owner's next stop asks them again. told: by pane, the notice last handed over.
  const unstopped = new Map(), told = new Map();
  const names = titles => titles.map(title => `“${title}”`).join('、');
  const failure = titles => deps.t('这些成员没能停下来，可能还在运行：{names}。', { names: names(titles) });
  // Asks every member at work, or those of `only`, to stop. Resolves with how many were asked, with `joins` those another stop is ending now too.
  // `failed`: hears the title of one that runs on, and whether another stop heard it already; else the owner reads it.
  function stopMembers(id, { again = false, joins = false, only, failed = title => deps.report(new Error(failure([title]))) } = {}) {
    if (again) unstopped.delete(id);
    const left = unstopped.get(id);
    return Promise.resolve(deps.closeRoles?.stop?.(id, { joins, wanted: run => !left?.has(run.id) && (!only || only.includes(run.id)), asking: run => cutOffs.add(id, run),
      failed(run) {
        const heard = unstopped.get(id)?.has(run.id) === true;
        cutOffs.drop(id, run.id);
        unstopped.set(id, new Set([...unstopped.get(id) ?? [], run.id]));
        failed(run.title || run.seat || run.id, heard);
      } }) ?? 0).catch(error => { deps.report(error); return 0; });
  }
  const untold = id => cutOffs.untold(id).filter(row => !isPausedRun(id, row.id));
  const keyOf = id => { const rows = untold(id); return rows.length ? `cut-off:${rows.at(-1).id}` : null; };
  return {
    stopMembers, failure,
    owesNotice: id => { const key = keyOf(id); return !!key && told.get(id) !== key; },
    tellCutOff(id) {
      const s = deps.sessions.get(id), key = keyOf(id), rows = untold(id);
      if (!key || told.get(id) === key || !s?.nativeRuntimeSessionId) return;
      told.set(id, key);
      return delivery.deliver(s, projectAt(id), { key, text: cutOffs.noticeText(rows), expired: () => told.get(id) !== key, taken: () => cutOffs.told(id, rows.map(row => row.id)) });
    },
    // The outbox gave back what it holds: a member the stop had not reached as the app ended is asked again.
    back(id, stopped) {
      const only = stopped ? undefined : cutOffs.running(id);
      if (stopped || only.length) void stopMembers(id, { only });
    },
  };
}

// The manager's pane with no session, opened for a letter that may wake it: once for each time something is handed over or the owner speaks in this
// run of the app. wanted: by pane, the reason its card gave then for having no conversation. Another one since is a start that failed: none follows it.
function createManagerOpening(deps, projectOf) {
  const wanted = new Map(), reasonOf = id => deps.startupErrors?.get(id);
  return {
    want(project) {
      const id = positionPanes(project)?.manager;
      if (id) wanted.set(id, reasonOf(id));
    },
    settled: id => wanted.delete(id),
    // True: look again, as the app that is about to close may stay.
    open(projectId, id) {
      const s = deps.sessions.get(id);
      // Asked only of a pane with nothing at work: a conversation in it has ended, a plain shell stays.
      if (!wanted.has(id) || s && !s.nativeStructured && s.status !== 'exited' || positionPanes(projectOf(projectId))?.manager !== id) return false;
      if (deps.quitting || deps.updating) return true;
      // A pane the app's start opens is left to that until it has a session, or failed.
      if (!s && !reasonOf(id) && deps.startsWithApp?.(id)) return true;
      const isTried = reasonOf(id) !== wanted.get(id);
      wanted.delete(id);
      if (isTried) return false;
      void deps.openConversation(id);
      return true;
    },
  };
}

// Why a project's manager has no conversation now, as its card says it (app/public-state.cjs); null while it has one, or where nothing failed.
function managerFailure(deps, projectId) {
  const id = positionPanes(deps.store.projects.find(project => project.id === projectId))?.manager, s = deps.sessions.get(id);
  return !id || s?.cliActive ? null : s?.error || (s?.nativeStructured ? null : deps.startupErrors?.get(id)) || null;
}

// What the Researcher hears of a task the manager left: once for each task and turn, in words it can pass on.
const REASON_LENGTH = 300;
const plainLine = text => String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').replaceAll('[Agentrix]', 'Agentrix').trim();
// Worded as a wait's notice, which lead-runs.cjs isNoticeText reads back as Agentrix's own. wait: an id of that form, the task letter's.
function stallText({ no, title }, { failed, reason }, wait) {
  const why = plainLine(reason).slice(0, REASON_LENGTH).replace(/[.。]$/, '');
  return `[Agentrix] Role wait ${wait}: the Engineering Manager ${failed ? 'was cut off by a failure' : 'ended its turn'} without a report on task ${no} "${plainLine(title)}", `
    + `and nobody works on it now.${why ? ` Reason: ${why}.` : ''} Read manager_status, then tell the owner how the task stands.`;
}
// A task the manager left under way: its turn is over, or its program failed, and nothing that is still to come would wake it.
function createStalls(deps, delivery, { isStopped, rest, ready }) {
  // By the manager's pane: its last turn in this run of the app, the last error in it, and how it ended. told: the tasks the Researcher heard of for that turn.
  // onWay: by the same pane, the ends of its members that came and were neither told nor let go yet, one entry for each report.
  const turns = new Map(), onWay = new Map();
  const isAsked = project => !!ownerDecisionsOf(deps.sessions)?.questions.of([project]).some(({ task, written }) => task != null && !written);
  // What the Researcher heard of, over a restart too: the task as it stood then. An end with no turn of anybody's in this run of the app is the same one again.
  const standOf = (project, { no }) => {
    const letters = deps.letters.all(project.id).filter(letter => letter.task === no || letter.kind === 'task' && letter.no === no);
    return { id: `stalled:${letters[0]?.id}:${letters.at(-1)?.id}`, kind: 'system' };
  };
  function left(project, id, end) {
    const now = rest(id), tasks = (deps.letters?.tasks?.(project.id) ?? []).filter(({ paused }) => !paused);
    const isOver = turns.get(id)?.end === end && !deps.quitting && !isStopped(id) && (now === 'idle' || now === null && end.failed);
    if (!isOver || deps.nativeSessions.atWork(id) || roleRunning(deps, id) || onWay.get(id)?.size || delivery.holdsNotices(id) || deps.ciWatch?.list?.(id).length) return [];
    if (POSITIONS.some(position => ready(project, position).length) || tasks.some(({ state }) => ['question', 'objection'].includes(state)) || isAsked(project)) return [];
    const { researcher } = positionPanes(project);
    return tasks.filter(task => task.state === 'working' && !end.told.has(task.no) && (end.fresh || !deps.hasRoleNotice?.(researcher, standOf(project, task))));
  }
  return {
    event(s, { type, payload, turnId, runtimeSessionId }) {
      const id = s.terminalId, last = turns.get(id) ?? {};
      const ended = (failed, reason) => turns.set(id, { ...last, end: { turn: last.turn ?? runtimeSessionId, fresh: !!last.turn && !last.own, failed, reason,
        told: last.end?.told ?? new Set() } });
      // own: begun by the notice that the app closed alone.
      if (type === 'turn.started') turns.set(id, { turn: turnId, own: deps.carryOn?.isNotice(payload.clientMessageId) === true });
      if (type === 'error' && !payload.willRetry) turns.set(id, { ...last, error: payload.message });
      // A turn cut short was stopped, by the owner or for a change after which the app lets it go on. One of a note alone did no work.
      if (type === 'turn.completed' && payload.status !== 'interrupted' && (!s.quiet || s.quiet.turnId !== turnId)) {
        const failed = payload.status !== 'completed';
        ended(failed, failed ? payload.message ?? last.error : null);
      }
      if (type === 'session.state' && payload.state === 'failed') ended(true, last.error ?? payload.reason);
    },
    // `release` of a member's end, followed until it is called. over: looks again, as an end the manager had read already begins no turn.
    follow(id, release, over) {
      const end = {}, ends = onWay.get(id) ?? onWay.set(id, new Set()).get(id);
      ends.add(end);
      return replay => { release?.(replay); if (ends.delete(end)) over(); };
    },
    async tell(project) {
      const { researcher, manager } = positionPanes(project) ?? {}, end = turns.get(manager)?.end;
      if (!end || !left(project, manager, end).length || await deps.closeRoles?.running?.([manager])) return;
      for (const task of left(project, manager, end)) {
        const s = deps.sessions.get(researcher), letter = deps.letters.all(project.id).find(({ kind, no }) => kind === 'task' && no === task.no);
        if (!s?.nativeRuntimeSessionId || !letter) return;
        end.told.add(task.no);
        const isMoot = () => turns.get(manager)?.end !== end || !deps.letters.tasks(project.id).some(({ no, state, paused }) => no === task.no && state === 'working' && !paused);
        const sending = delivery.deliver(s, project, { key: `stalled:${end.turn}:${task.no}`, lasts: true, text: stallText(task, end, letter.id), expired: isMoot });
        // By now it is on the disk, and goes out by itself after a restart.
        deps.markRoleNotice?.(researcher, standOf(project, task));
        await sending;
      }
    },
  };
}

const feedLetter = ({ id, no, from, to, kind, title, text, task, state, result, at }) =>
  ({ id, no, from, to, kind, title, text, task, status: (typeof result === 'string' ? result : result?.status) ?? state, at });
// Each letter as an item in the feeds of both conversations, sent again when its state changes or another session shows the feed.
function createLetterFeed(deps, receivers) {
  const shown = new Map();
  return function show(project, letters) {
    for (const [, id] of receivers(project)) {
      const session = deps.sessions.get(id)?.nativeRuntimeSessionId;
      if (!session) continue;
      if (shown.get(id)?.session !== session) shown.set(id, { session, states: new Map() });
      const { states } = shown.get(id);
      for (const letter of letters.map(feedLetter)) {
        if (states.get(letter.id) !== letter.status && deps.nativeSessions.showLetter(id, letter)) states.set(letter.id, letter.status);
      }
    }
  };
}

// Whether the pane is the one lead's. A split needs a single conversation and a join leaves its pane, so panes opened since come after it.
function isOneLead(project, id) {
  if (!project || project.kind === 'ssh' || positionPanes(project)) return false;
  return id === (project.primaryTerminalClosed ? project.terminals?.find(pane => !pane.ownerShell)?.id : project.id);
}

const SAID = new Set(['turn.started', 'turn.completed', 'context.compacted', 'item.dropped']);
// Whether nothing was ever said in a pane's open conversation; a letter shown in its feed is nothing said. Unsure counts as said.
function isBlankConversation(deps, id) {
  const spec = deps.sessions.get(id)?.nativeSpec, feed = deps.nativeSessions.snapshot(id);
  // Claude Code opens a saved conversation without replaying it: the number it was opened by tells. The others number a new one too.
  const reopened = !!spec?.providerSessionId && !deps.adapterOf(spec.agent)?.nativePolicy?.newConversationIdentity;
  return !!feed && !reopened && !feed.hasEarlier && !feed.events.some(({ type, payload }) => SAID.has(type)
    || type === 'item.upsert' && payload.kind !== 'letter' && payload.content?.unsent !== true);
}

// The two conversations of a split lead (shared/positions.mjs): the letters between them (letters.cjs), and their stop, renewal and start.
// Nothing here runs for one lead, but what a join left to deliver.
const LOOK_AGAIN_MS = 1000;
const LOOK_ON = new Set(['session.state', 'turn.completed', 'request.resolved', 'input.receipt']);
function createPositions(deps, delivery, cutOffs) {
  // carried: by pane, the letters of the notice last handed over. due: the projects something waits in. blocked: those of them to look at again.
  // answering: by pane, the last stop that has not answered yet.
  // reading: by pane, the turn that began with letters and still runs: { turnId, project, ids }.
  const reading = new Map(), renewals = new Set(), carried = new Map(), due = new Set(), blocked = new Set(), looks = new Map(), leads = new Map(), answering = new Map();
  // heard: the projects with one lead again whose owner has spoken since in this run of the app.
  const heard = new Set();
  let timer = null, closed = false;
  const projectOf = id => deps.store?.projects?.find(project => project.id === id);
  const projectAt = id => deps.store?.findTerminal?.(id)?.project;
  const rest = id => deps.nativeSessions?.rest?.(id) ?? null;
  const waiting = (project, position) => deps.letters?.waiting(project.id, position) ?? [], ready = (project, position) => deps.letters?.ready(project.id, position) ?? [];
  function isPausedRun(id, runId) {
    const project = projectAt(id), isManagers = positionOf(project, id) === 'manager' || !!project && !positionPanes(project) && !heard.has(project.id);
    const paused = isManagers ? deps.letters?.paused?.(project.id) ?? [] : [];
    if (!paused.length) return false;
    const task = taskOfRun(deps, project, id, runId);
    return paused.some(({ no }) => no === task);
  }

  // The panes and what they are to the letters. After a join the one lead has the manager's.
  function receivers(project) {
    const panes = positionPanes(project);
    if (panes) { leads.set(project.id, panes.manager); return POSITIONS.map(position => [position, panes[position]]); }
    const open = [leads.get(project.id), project.id, ...(project.terminals ?? []).map(pane => pane.id)];
    const lead = open.find(id => deps.sessions.get(id)?.nativeStructured && projectAt(id) === project);
    return lead ? [['manager', lead]] : [];
  }

  const stopTimes = createStopTimes(deps, projectAt, project => isStopped(positionPanes(project).manager) || !!deps.letters?.paused?.(project.id).length);
  const { stopMembers, failure, owesNotice, tellCutOff, back } = createMemberStops(deps, delivery, cutOffs, projectAt, isPausedRun);
  const { owed, savedStop, stopOf, isStopped, keepStop, keepOwnerStop, ownerStopped, letGo, wakeable, handBack } = createOwnerStops(deps, delivery,
    { waiting, projectAt, rest, stopMembers, tellCutOff, managerStopped: stopTimes.managerStopped });
  const isOwed = id => owed.has(id) || !savedStop(id) && owesNotice(id);
  const show = createLetterFeed(deps, receivers), opening = createManagerOpening(deps, projectOf);
  const stalls = createStalls(deps, delivery, { isStopped: id => isStopped(id) || isHeld(deps, id), rest, ready });
  deps.letters?.knowStops?.(projectId => !!stopOf(positionPanes(projectOf(projectId))?.researcher));

  // The turn that carries these letters has begun, or the saved conversation holds it.
  function begun(project, id, given) {
    carried.delete(id);
    // One that waits again since this notice was written is another's to bring.
    const names = new Map(deps.letters.all?.(project.id).map(letter => [letter.id, letterName(letter)]));
    const letters = given.filter(letter => [undefined, letterName(letter)].includes(names.get(letter.id)));
    deps.letters.started(project.id, letters.map(letter => letter.id));
    show(project, letters.map(letter => ({ ...letter, state: 'delivered' })));
  }

  // The new instructions and tools of a pane, taken by opening its conversation again. One in which something was said
  // is told of them, as of a mode switch. False while it cannot.
  async function renewed(project, id) {
    if (!renewals.has(id)) return true;
    const now = rest(id);
    if (now && now !== 'idle') return false;
    renewals.delete(id);
    // With no conversation there, the next start brings them.
    if (!now) return true;
    const isBlank = isBlankConversation(deps, id);
    if (!await deps.nativeSessions.renew(id)) { renewals.add(id); return false; }
    // It has the new instructions from its start, and no earlier ones to take back: a note would only begin a turn nobody asked for.
    // The one a mode switch in the same save keeps for its first message says no more, and goes.
    if (isBlank) { deps.forgetModeNote?.(id); return true; }
    const s = deps.sessions.get(id), info = positionSeat(deps, id, project).seats();
    if (stopOf(id) || !info?.conductor || !s?.nativeRuntimeSessionId) return true;
    const text = deps.routing.modeNote(project, s.nativeSpec?.skillSessionId || s.sessionId, s.agent, false, s.nativeSpec, info);
    const note = deps.adapterOf(s.agent)?.notes.message(text), clientMessageId = deps.randomUUID();
    if (!note) return true;
    delivery.trackSystemInput(s, clientMessageId);
    // A turn of this note alone is the end of no work (terminal-events/turn-activity.cjs).
    s.quiet = { input: clientMessageId, turnId: null, over: false };
    await deps.nativeSessions.send(id, s.nativeRuntimeSessionId, { clientMessageId, text: note.send, onlyIdle: true }, 'system');
    return true;
  }

  // After a join: the tasks the owner's Stop paused stay so, and the one lead hears of them once, with the letters on them nobody has read.
  const owedPauses = (project, id) => {
    const notice = !positionPanes(project) && deps.letters?.pausedNotice?.(project.id) || null;
    return notice && (notice.letters.length || !deps.hasRoleNotice?.(id, { id: notice.key, kind: 'system' })) ? notice : null;
  };
  async function tellPaused(project, id, { key, letters, text }) {
    const s = deps.sessions.get(id);
    if (rest(id) !== 'idle' || !s?.nativeRuntimeSessionId) return rest(id) === 'busy';
    const name = [key, ...letters.map(letterName)].join(',');
    await delivery.deliver(s, project, { key: name, letters: true, text, images: noticeImages(letters),
      expired: () => { const now = owedPauses(project, id); return !now || [now.key, ...now.letters.map(letterName)].join(',') !== name; },
      sent: () => status => { if (status === 'rejected') lookAgain(project.id); },
      taken() {
        deps.letters.started(project.id, letters.map(letter => letter.id));
        deps.markRoleNotice?.(id, { id: key, kind: 'system' });
      } });
    return false;
  }

  // One look at a pane. True: something waits that no event of the session would bring up again.
  async function attend(project, position, id) {
    show(project, waiting(project, position));
    // What its turn began to start as the stop came.
    if (isStopped(id)) void stopMembers(id);
    if (isHeld(deps, id) && !wakeable(project, id, ready(project, position))) return false;
    if (!await renewed(project, id)) return rest(id) !== 'turn';
    const pauses = owedPauses(project, id);
    if (pauses) return tellPaused(project, id, pauses);
    const letters = ready(project, position);
    if (!letters.length && isOwed(id) && ['idle', 'turn'].includes(rest(id))) handBack(id);
    if (!letters.length) opening.settled(id);
    if (!letters.length || !wakeable(project, id, letters)) return false;
    const s = deps.sessions.get(id), now = rest(id);
    if (now === null) return opening.open(project.id, id);
    if (now !== 'idle' || !s?.nativeRuntimeSessionId) return now === 'busy';
    const isWaiting = name => letters.some(letter => letterName(letter) === name);
    const { ids, sending } = delivery.lettersUnderWay(id, isWaiting);
    if (sending) return false;
    // Letters written before go in the same notice again, so that the saved conversation can tell whether it was read.
    const going = ids ? letters.filter(letter => ids.includes(letterName(letter))) : oneNotice(letters);
    const text = deps.letters.noticeText(going) + (positionPanes(project) && position === 'manager' ? pausedNote(deps.letters.paused(project.id)) : '');
    await delivery.deliver(s, project, { key: LETTERS + (ids ?? going.map(letterName)).join(','), letters: true, text, images: noticeImages(going),
      expired: () => !!stopOf(id) || !going.every(letter => ready(project, position).some(other => letterName(other) === letterName(letter))),
      sent(_s, clientMessageId) {
        carried.set(id, { clientMessageId, project, letters: going });
        if (positionOf(project, id) === 'manager' && going.some(isNewWork)) deps.schedules?.hearTask(id);
        // The session is idle and stays so: nothing else would bring them up again.
        return status => { if (status === 'rejected') lookAgain(project.id); };
      },
      taken: () => begun(project, id, going) });
    return false;
  }
  // Only a turn that completed dealt with the letters it began with.
  function readingOver(id, { type, payload, turnId }) {
    const read = reading.get(id), isEnd = type === 'turn.completed' && turnId === read?.turnId;
    if (!read || !isEnd && !(type === 'session.state' && ['stopped', 'failed', 'disconnected'].includes(payload.state))) return;
    reading.delete(id);
    try { if (isEnd && payload.status === 'completed') deps.letters.dealt?.(read.project.id, read.ids); } catch (error) { deps.report(error); }
  }
  function lookAgain(projectId) {
    if (closed) return;
    blocked.add(projectId);
    timer ??= setTimeout(() => {
      timer = null;
      const ids = [...blocked];
      blocked.clear();
      for (const id of ids) void look(id);
    }, LOOK_AGAIN_MS);
    timer.unref();
  }
  // One look at a project at a time; what comes meanwhile is looked at after it.
  function look(projectId) {
    const running = looks.get(projectId);
    if (running) { running.again = true; return running.task; }
    const entry = { again: false };
    looks.set(projectId, entry);
    return entry.task = (async () => {
      let left = false;
      do {
        entry.again = false;
        const project = !closed && projectOf(projectId);
        if (!project) break;
        const panes = receivers(project), found = await Promise.all(panes.map(([position, id]) =>
          attend(project, position, id).catch(error => { deps.report(error); return false; })));
        left = found.includes(true);
        if (positionPanes(project)) heard.delete(projectId);
        if (positionPanes(project) || POSITIONS.some(position => waiting(project, position).length) || panes.some(([, id]) => owedPauses(project, id))) due.add(projectId); else due.delete(projectId);
        await stalls.tell(project);
      } while (entry.again);
      if (left) lookAgain(projectId);
    })().catch(deps.report).finally(() => looks.delete(projectId));
  }

  const NOTHING = { stopped: false, members: 0, failed: [], kept: true, turnFailed: false };
  // As the stop button, at once, also while the position starts, and the manager's members with it. stopped: whether a turn or a start was; members: how many were
  // asked to stop; failed: the titles of those that run on; kept: whether the stop is on the disk; turnFailed: its turn could not be stopped.
  async function stopPane(id, position, { byResearcher = false } = {}) {
    const project = projectAt(id), before = byResearcher ? stopTimes.timeOf(project) : 0, failed = [], kept = keepOwnerStop(id);
    let answered = false;
    const hear = (title, heard) => { if (!answered) failed.push(title); else if (!heard) deps.report(new Error(failure([title]))); };
    const members = position === 'manager' ? stopMembers(id, { again: true, joins: true, failed: hear }) : 0;
    let stopped = false, turnFailed = false;
    try {
      const stopping = deps.nativeSessions?.stopNow(id);
      // Within that call the router tells of a stop at the pane, as of the owner's own. What the Researcher read last made it call this one, so this stop has no
      // time of its own; one of the owner's that still has its time is later than all it read, and stands.
      if (byResearcher) stopTimes.set(project, before);
      stopped = await stopping === true;
    } catch (error) { deps.report(error); turnFailed = true; }
    const asked = await members;
    answered = true;
    return { stopped, members: asked, failed, kept, turnFailed };
  }
  // A stop that comes before the one before it has answered finds less at work, as that one ended it: it tells what both stopped.
  async function stopPosition(projectId, position, by) {
    const id = positionPanes(projectOf(projectId))?.[position];
    if (!id) return NOTHING;
    const before = answering.get(id), own = stopPane(id, position, by);
    const answer = Promise.all([own, before]).then(([now, first]) => first ? { ...now, stopped: now.stopped || first.stopped, members: Math.max(now.members, first.members) } : now);
    answering.set(id, answer);
    try { return await answer; } finally { if (answering.get(id) === answer) answering.delete(id); }
  }
  return {
    ownerStopped, isStopped, isPausedRun, stopPosition, ownerTime: stopTimes.ownerTime, ownerRead: stopTimes.ownerRead,
    isBeforeStop: projectId => stopTimes.timeOf(projectOf(projectId)) > 0,
    // For the page: { ok: true }, or what did not stop in the owner's words.
    async stopManager(projectId) {
      const { t } = deps, project = projectOf(projectId);
      if (!positionPanes(project)) return { ok: false, error: t(project ? '这个项目没有分成两个岗位。' : '项目不存在。') };
      const { failed, kept, turnFailed } = await stopPosition(projectId, 'manager');
      const problems = [turnFailed && t('工程经理没有停下来，请再试一次。'), failed.length && failure(failed),
        !kept && t('“停止”没能保存到磁盘，重启 Kapelo 后工程经理可能会接着做。')].filter(Boolean);
      return problems.length ? { ok: false, error: problems.join('') } : { ok: true };
    },
    // The owner's Continue at a paused task of the list: { ok: true }, also for one that goes on already, or why not in the owner's words.
    async resumeTask(projectId, no) {
      const { t } = deps, project = projectOf(projectId);
      if (!positionPanes(project)) return { ok: false, error: t(project ? '这个项目没有分成两个岗位。' : '项目不存在。') };
      try {
        const task = deps.letters.tasks(projectId).find(each => each.no === no);
        if (!task) return { ok: false, error: t('没有这个任务。') };
        if (!task.paused) return { ok: true };
        deps.letters.add(projectId, { from: 'researcher', to: 'manager', kind: 'word', task: no, text: t('主人在任务列表里按了“继续”。'), resumes: true });
      } catch (error) {
        if (!error.refusal) deps.report(error);
        return { ok: false, error: t('没能保存到磁盘，什么也没有变。请再试一次。') };
      }
      opening.want(project);
      void look(projectId);
      return { ok: true };
    },
    // A run of the pane was declared or has begun: the stop may have come in the same moment.
    memberStarted(id) { if (isStopped(id)) void stopMembers(id); },
    membersBack: id => back(id, isStopped(id)),
    endCame(s, release) {
      const id = s?.terminalId, project = projectAt(id);
      return positionOf(project, id) === 'manager' ? stalls.follow(id, release, () => setImmediate(() => look(project.id))) : release;
    },
    // Every letter a position's conversation may show again when it is read from its history (kept-letters.cjs), after a join too.
    keptLetters({ terminalId: id }) {
      const project = projectAt(id);
      try {
        if (!positionOf(project, id) && !(isOneLead(project, id) && deps.letters?.has?.(project.id))) return [];
        return (deps.letters?.all?.(project.id) ?? []).map(letter => ({ ...feedLetter(letter), notice: deps.letters.noticeText([letter]) }));
      } catch (error) { deps.report(error); return []; }
    },
    ownerSpoke(id) {
      const project = projectAt(id);
      if (!positionOf(project, id)) {
        // The ends of members of a paused task waited for these words.
        if (!project || positionPanes(project) || heard.has(project.id) || !deps.letters?.paused?.(project.id).length) return;
        heard.add(project.id);
        owed.add(id);
        setImmediate(() => look(project.id));
        return;
      }
      if (stopOf(id)) letGo(project, id);
      opening.want(project);
      try { deps.letters?.reopen?.(project.id, reading.get(positionPanes(project).researcher)?.ids); } catch (error) { deps.report(error); }
      setImmediate(() => look(project.id));
    },
    event(s, event) {
      if (event.replay) return;
      const { terminalId: id } = s, going = carried.get(id);
      if (event.type === 'turn.started' && going && going.clientMessageId === event.payload.clientMessageId) {
        try { begun(going.project, id, going.letters); } catch (error) { deps.report(error); }
        reading.set(id, { turnId: event.turnId, project: going.project, ids: going.letters.map(letter => letter.id) });
        handBack(id);
      }
      readingOver(id, event);
      const project = projectAt(id);
      if (positionOf(project, id) === 'manager') stalls.event(s, event);
      if (!LOOK_ON.has(event.type)) return;
      // The router and the pane take the event in first.
      if (project && (positionOf(project, id) || due.has(project.id) || renewals.has(id) || isOwed(id))) setImmediate(() => look(project.id));
    },
    // Tries now, or at the receiver's next idle point; the letters stay with their file until then. handedOver: a position has just written one.
    deliverLetters(projectId, { handedOver = false } = {}) {
      if (handedOver) opening.want(projectOf(projectId));
      return look(projectId);
    },
    renewPosition(id) {
      const project = projectAt(id);
      if (!project) return;
      if (!positionOf(project, id) && savedStop(id)) letGo(project, id);
      renewals.add(id);
      due.add(project.id);
      return look(project.id);
    },
    // A start has just composed the pane's instructions: they are those a renewal asked before would bring. One asked from here on still waits.
    launched(id) { renewals.delete(id); },
    startPosition(projectId, id) {
      const agent = positionSeat(deps, id, projectOf(projectId)).seats()?.leadAgent ?? deps.defaultNativeAgent;
      keepStop(id, null);
      return deps.nativeSessions.start(id, { agent, resume: false });
    },
    close() { closed = true; clearTimeout(timer); timer = null; },
  };
}

function createNativeHost(deps) {
  const cutOffs = createCutOffs(deps);
  const { trackSystemInput, lettersUnderWay, holdsNotices, nextRound, ...roles } = createRoleDelivery(deps, id => positions.isStopped(id) || isHeld(deps, id), cutOffs,
    (id, runId) => positions.isPausedRun(id, runId) || deps.carryOn?.tells(id, runId) === true);
  const positions = createPositions(deps, { lettersUnderWay, holdsNotices, nextRound, trackSystemInput, deliver: roles.deliverSystemNotice, flush: roles.flushRoleEnds }, cutOffs);
  // Main shares this provider's live catalog sources with the one-shot probe before the router loads.
  if (deps.seatModelRuntimes?.codex) {
    deps.seatModelRuntimes.codex.probeGate = { enter: createStartGate(), get closed() { return deps.quitting; } };
  }
  const initialize = createNativeStartup(deps, positions);
  const routerOptions = (directory, codex, codexFactory, providers) =>
    nativeRouterOptions(deps, directory, codex, codexFactory, providers, roles.flushRoleEnds, roles.closeRoleDelivery, positions);
  return {
    initializeNativeSessions() {
      // Before the window asks: main's first looks run since the app is ready.
      deps.routing?.awaitFirstLooks?.({ claude: deps.claudeFirst, codex: deps.codexFirst });
      return initialize();
    },
    createClaudeProvider: createClaudeProvider.bind(null, deps),
    createCodexProvider: createCodexProvider.bind(null, deps),
    wireNativeSessions: wireNativeSessions.bind(null, deps, positions),
    nativeRouterOptions: routerOptions,
    registerUnavailableNative: registerUnavailableNative.bind(null, deps),
    ...roles,
    roleInputEvent(s, event) { roles.roleInputEvent(s, event); positions.event(s, event); },
    roleEnded: (s, project, event, release, live) => roles.roleEnded(s, project, event, positions.endCame(s, release), live),
    closeRoleDelivery() { positions.close(); roles.closeRoleDelivery(); },
    resumeRoleBatches(s, project) { if (s) positions.membersBack(s.terminalId); return roles.resumeRoleBatches(s, project); },
    // Whether the pane's saved conversation has this message of the app; null where it cannot tell.
    async savedInput(id, clientMessageId) {
      if (!namesInputs(deps.sessions.get(id)?.agent)) return null;
      return (await deps.nativeSessions.savedInputs(id, [clientMessageId]))?.has(clientMessageId) ?? null;
    },
    cutOffEnd: cutOffs.endOf, memberStarted: positions.memberStarted, stopManager: positions.stopManager, resumeTask: positions.resumeTask,
    deliverLetters: positions.deliverLetters, stopPosition: positions.stopPosition, isBeforeStop: positions.isBeforeStop, positionStopped: positions.isStopped,
    renewPosition: positions.renewPosition, startPosition: positions.startPosition,
    tellMode: tellMode.bind(null, deps, trackSystemInput),
    tellRemoteRouting: tellRemoteRouting.bind(null, deps, trackSystemInput),
    nativeSubagent: nativeSubagent.bind(null, deps),
  };
}

// A start that failed leaves the pane with no session and with its reason, so the pane is the conversation and its message box again;
// a start that worked clears an earlier reason. A host that belongs to another session is left alone.
function settleNativeStart(deps, spec, reason, flush = deps.flushRoleEnds) {
  const id = spec.terminalId, s = deps.sessions.get(id);
  // The launch id survives the router's copy of the spec, including a failure before the first runtime event.
  if (spec.sessionId && deps.nativeSpecs && deps.nativeSpecs.get(id)?.sessionId !== spec.sessionId) return;
  if (s && (!s.nativeStructured || s.nativeRuntimeSessionId !== spec.runtimeSessionId)) return;
  if (reason === null) {
    deps.startupErrors?.delete(id);
    // Before anything that waited for this start goes on: the owner's words wait for the chosen lead.
    const move = takenOver(deps).get(id);
    if (move?.asks && !move.opened) {
      move.opened = true;
      void deps.nativeSessions.reconcileLead(spec.projectId, new Set([id])).catch(deps.report);
    }
    if (s && flush) void Promise.resolve(flush(id)).catch(error => deps.report?.(error));
    return;
  }
  deps.disposeTerminal(id, { preserveNative: true, preserveCalls: true });
  if (deps.store.findTerminal(id)) deps.startupErrors?.set(id, reason);
  deps.broadcast();
}

module.exports = { createNativeHost, settleNativeStart, launchRemote, sendSwitchHandoff };
