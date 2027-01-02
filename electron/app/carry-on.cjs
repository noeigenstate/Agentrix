// Every conversation at work goes on after an update or an end without a quit: which ones is on the disk before the app closes, and the next start tells each of
// them, once, that the app was updated, that the update was not installed, or that the app closed unexpectedly. After a quit, and where one could not go on in
// time, nothing starts by itself: the record is held (`held`), nothing wakes that conversation, and it goes on with the owner's click (goOn) or next words.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { retryFileOperation } = require('../file-retry.cjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { projectTerminalIds } = require('./public-state.cjs');
const { paneWorking } = require('../features/terminal-events/turn-activity.cjs');
const { validSeat } = require('../features/agents/dispatch-events.cjs');
const { positionOf } = require('../shared/positions.mjs');

// How often a conversation is looked at, and how long it may take to open, or to be back after a turn: a sign-in nobody answers ends the wait.
const LOOK_MS = 1000, OPEN_MS = 5 * 60_000;
// How long a record the disk refused waits for its next try: each try may hold the app up for a second.
const SAVE_AGAIN_MS = 30_000;
// How long after the app closed a conversation still goes on by itself. Later it waits for the owner.
const GOES_ON_MS = 24 * 60 * 60_000;
// One conversation of the record: how: how the app ended, 'quit', 'crash' or 'update' (absent in older records, where `roles` marks a crash); held: why it waits for
// the owner, 'quit' or 'late', absent for one that goes on by itself; telling: the id of its notice, from just before that is sent until it is known to be read.
// threadId: null for one nobody had written to yet: its program may keep nothing of it and open another, so the record means whatever its pane holds.
const isWhole = saved => ['projectId', 'terminalId', 'threadId', 'version'].every(key => typeof saved?.[key] === 'string' && saved[key] || key === 'threadId' && saved?.threadId === null);
// The file is the first conversation, with the others as its `also`, each whole in itself. 1.7.6 wrote one there alone, as an object without the fields both share,
// the time of the end among them. In a list a row without a time has none (takeOver): the first may have waited for days.
function conversationsOf(record) {
  const { also = [], ...first } = record ?? {}, { projectId, version, closedAt } = first;
  return [first, ...(Array.isArray(also) ? also : [{ projectId, version, closedAt, ...also }])].filter(isWhole);
}
const recordOf = ([first, ...also]) => ({ ...first, ...(also.length && { also }) });
const union = (one = [], other = []) => [...new Set([...one ?? [], ...other ?? []])];
// The same conversation cut off again before it was told of the last time: one notice tells both, and names every member.
function joined(before, next) {
  // Another conversation in the same pane has nothing to do with the one before.
  if (!before || before.threadId !== next.threadId) return next;
  if (before.held && !before.telling) return before;
  const roles = union(before.roles, next.roles), letters = union(before.letters, next.letters);
  return { ...next, ...(before.asked && { asked: true }), ...((before.roles || next.roles) && { roles }), ...(letters.length && { letters }) };
}
const howOf = ({ how, roles }) => how ?? (roles ? 'crash' : 'update');
// The app's own versions, 1.7.5 or 1.7.5-beta.3: a release comes after its betas.
const rank = version => version.includes('-') ? version : version + '-zzz';
const isOlder = (version, than) => rank(version).localeCompare(rank(than), 'en', { numeric: true }) < 0;
// One line that starts as every notice of the app does: lead-runs.cjs knows such lines again in a conversation's history, one after a quit by its `Role wait`
// head (id). It may follow words of the owner that ended the work, so those come first. reason: why an update was not installed, null when nobody said.
// roles: those an end cut off and no notice of their own tells of. ownNotices: whether others have one to come. byOwner: the owner let it go on.
// asked: whether a request of the program was open, which went with it. letters: what the turn that was cut off had begun with, from the other position.
function whatHappened({ how, from, to, roles, id }) {
  const named = roles.length ? ` Roles cut off: ${roles.join(', ')}.` : '';
  if (how === 'quit') return `Role wait ${id}: Kapelo was closed by the owner and is open again. The owner lets this conversation go on now.${named} `;
  if (how === 'crash') return `Kapelo closed unexpectedly and is open again.${named} `;
  return from === to ? `An update of Kapelo was not installed, so it reopened as ${to}. ` : `Kapelo was updated from ${from} to ${to} and reopened. `;
}
const noticeText = ({ reason, ownNotices, byOwner, asked, letters, ...what }) => '[Agentrix] ' + whatHappened(what)
  + 'Go on with the unfinished work and the standing orders of this conversation. '
  + (ownNotices ? 'Members cut off at work are told each in a notice of its own, with the reason: do not start their work again before it, or before roles_status shows their end. ' : '')
  + (byOwner && what.roles.length ? `${what.how === 'update' ? `Roles cut off: ${what.roles.join(', ')}. ` : ''}Read in roles_status how each role ended before you start its work again. ` : '')
  + (asked ? 'A question or an approval was open and was cut off unanswered: assume no answer to it, and ask again if it is still needed. ' : '')
  + (letters?.length ? `Letters of the turn that was cut off: ${letters.join(', ').replaceAll('[Agentrix]', 'Agentrix')}. ` : '') + (reason ? `Why the update failed: ${reason}. ` : '')
  + "The owner's latest words come before this notice: if they say to stop or not to go on, do not go on. "
  + 'Jobs kept with schedule are still there. Timers of your own program may be back: list both, and add only what is missing. '
  + 'If nothing is left to do, say so in one line.';

// A role of this conversation at work, here or on its server, by its seat (validSeat in dispatch-events.cjs) and its run.
const cutOff = calls => [...calls?.calls.values() ?? []].filter(call => call.dispatch && !call.roomOwner && !call.done && !call.reviewed)
  .map(({ seat, key }) => `${validSeat(seat) ? seat : 'Role'} (${key})`);
const runOf = role => role.slice(role.lastIndexOf('(') + 1, -1);
// A question or an approval of the program itself. It ends with the program, unlike a question card, which stays open beside the work.
const asks = s => !!s?.needsInput || s?.nativeState === 'waiting';

// The input an event belongs to: a message's or a `!` command's receipt, or the card of a command, which one that was cut off has alone.
const inputOf = ({ type, itemId, payload }) => type === 'input.receipt' ? payload.clientMessageId : itemId?.startsWith('shell:') ? itemId.slice('shell:'.length) : null;

const receiptOf = (events, id) => events.findLast(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id)?.payload;
// Whether a conversation's program has read this message: null while nothing tells. That its turn was announced proves nothing: Antigravity's is before its
// program has the message (agy-acp/turns.cjs). What the program puts out in that turn does, and so does its good end.
function isRead(events, id) {
  const turn = events.find(({ type, payload }) => type === 'turn.started' && payload.clientMessageId === id)?.turnId;
  const answers = ({ type, turnId, payload }) => turnId === turn && (type === 'item.upsert' ? payload.kind !== 'user-message' : type === 'turn.completed' && payload.status === 'completed');
  if (turn && events.some(answers)) return true;
  const status = receiptOf(events, id)?.status;
  return status === 'consumed' || (status === 'rejected' ? false : null);
}

// `--update-failed=<code>` says why the update the app closed for was not installed; the code comes from outside, so only a short plain word is passed on.
const FAILED_FLAG = '--update-failed=';
function failureReason(argv) {
  const code = argv.find(arg => arg.startsWith(FAILED_FLAG))?.slice(FAILED_FLAG.length);
  return code === undefined ? null : /^[a-z0-9-]{1,32}$/.test(code) ? code : 'failed';
}

// host: main's, read on every call. keeps: whether an app that ends without a quit is carried on too (abnormal-exit.cjs), and ended: whether the last start was one.
// closedAt: when that one ended, null when Setup or an uninstaller ended it: nothing goes on by itself then.
function createCarryOn({ host, heldMessages, file, version, keeps = false, ended = false, closedAt, argv = process.argv, report = error => console.error('Carry on:', error),
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  // pending: the conversations of the record, by pane. kept: the ids of what the owner sent there, which goes first; null for nothing. The record stays on the
  // disk until the notice is read, so an app that ends before tells it at its next start. passing: its notice is being sent, given: the session took it. failed: it broke off,
  // or was refused by the program, once.
  // click: the owner's click that waits for its answer. owned: why it was held, once words or a task of the owner's let it go on. turn: the pane's last turn then.
  // heard: the messages that went to a conversation in this start.
  const keptFile = path.join(path.dirname(file), 'held-messages.json'), heard = new Set(), pending = new Map();
  // What a start leaves that ends without a quit: { work, waiting }, written while it runs. written: what of it is on the disk.
  const openFile = path.join(path.dirname(file), 'carry-on-open.json');
  // left: the messages of the last start that could not go to the kept ones yet. stops: the turn the owner stopped in a terminal, null for all until they write again.
  // closed: the owner's quit is on the disk. ending: what was at work as the app began to close, null while it stays.
  // unsaved: the disk refused the record last. again: the next try to write a record the disk did not take.
  let written = null, installs = false, closed = false, ending = null, unsaved = false, left = [], again = null, byItself = !ended || closedAt !== null && isRecent(closedAt);
  const stops = new Map();

  function isRecent(at = now()) { return now() - at <= GOES_ON_MS; }
  const entry = saved => ({ saved, kept: null, until: 0, timer: null, passing: false, given: false, click: null, owned: null, turn: undefined });
  const isHeld = one => !!one?.saved.held && !one.passing;
  // The held conversation of a pane, where the pane still has it.
  function heldAt(id) { const one = pending.get(id); return isHeld(one) && !isGone(one.saved) ? one : null; }
  // Whether the owner lets it go on, by a click, words or a task, and not the app by itself.
  const isOwners = ({ saved, owned }) => !!(saved.held || owned) || howOf(saved) === 'quit';

  function read() {
    let record = null;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') report(error); }
    // One of this same version that waits for nobody is there only when the app closed for an update that was not installed, whoever opened the app again.
    return conversationsOf(record).filter(saved => saved.held || !isOlder(version, saved.version));
  }
  // What waits, and with it `more`.
  function waitingWith(more) {
    const rows = new Map([...pending].map(([id, { saved }]) => [id, saved]));
    for (const saved of more) rows.set(saved.terminalId, joined(rows.get(saved.terminalId), saved));
    return [...rows.values()];
  }
  // The record: what waits, and what was at work as the app began to close, however late a notice is answered. It throws where the disk does not take it.
  function save() {
    const rows = waitingWith(ending ?? []);
    unsaved = true;
    if (rows.length) writeFileAtomic(file, JSON.stringify(recordOf(rows)), undefined, { flush: true }); else retryFileOperation(() => fs.rmSync(file, { force: true }));
    unsaved = false;
  }
  // The same, tried again until the disk has it: what is over must not come back at the next start.
  function put(isFirst = true) {
    try { save(); return true; }
    catch (error) {
      if (isFirst) report(error);
      again ??= setTimer(() => { again = null; if (!closed && !installs) put(false); }, SAVE_AGAIN_MS);
      again?.unref?.();
      return false;
    }
  }
  const answer = (one, error) => { one.click?.resolve(error); one.click = null; };
  // What waited for a conversation nobody holds any more: the ends of its members, letters, the instructions of its position.
  function freed({ saved: { terminalId: id, projectId } }) {
    setTimer(() => { void host.flushRoleEnds?.(id); void host.deliverLetters?.(projectId); }, LOOK_MS)?.unref?.();
    host.broadcast?.();
  }
  function forget(one) {
    clearTimer(one.timer);
    if (pending.get(one.saved.terminalId) !== one) return;
    pending.delete(one.saved.terminalId);
    put();
    answer(one, null);
    if (isOwners(one)) freed(one);
  }
  // From here on it waits for the owner.
  function hold(one, held) {
    clearTimer(one.timer);
    Object.assign(one, { saved: { ...one.saved, held }, kept: null, owned: null });
    put();
    host.broadcast?.();
  }
  // It did not open in time.
  function late(one) {
    if (pending.get(one.saved.terminalId) !== one) return;
    if (one.click) answer(one, host.t('对话 5 分钟内没有打开，还没有接着做。请再点一次。'));
    if (!one.saved.held) hold(one, one.owned ?? 'late');
  }
  // Something says not to go on. What the owner's own words had let go on waits for them again.
  const leave = one => one.owned ? hold(one, one.owned) : forget(one);

  // A question an earlier run of the app left open stops nothing: the work went on beside it.
  const hasCard = id => ownerDecisionsOf(host.sessions).hasForProject({ id });
  const atWork = s => asks(s) || paneWorking(s, s.calls?.openDispatch?.(), now());
  // Only a turn of this start of the app counts: one the update itself cut off is in the history as interrupted too.
  function isStopped(id, { nativeRuntimeSessionId, activitySnapshot }) {
    // The manager of a split lead stays stopped over a restart.
    if (host.positionStopped?.(id)) return true;
    if (stops.has(id) && [null, activitySnapshot?.turnId].includes(stops.get(id))) return true;
    if (host.nativeSessions.isOwnerStopped(id, nativeRuntimeSessionId)) return true;
    return !!activitySnapshot?.ended && !!host.nativeSessions.snapshot(id)?.events.some(({ type, turnId, payload }) =>
      type === 'turn.completed' && turnId === activitySnapshot.turnId && payload.status === 'interrupted');
  }
  // What of it no session has yet: it is off the disk as it goes out (typed-drafts.cjs createHeldMessages).
  function keptRows() {
    try { return JSON.parse(fs.readFileSync(keptFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  const keptIds = id => keptRows().filter(row => row.terminalId === id).map(({ message }) => message.clientMessageId);
  // A turn after the owner's kept words that was stopped or failed ends the matter, as does one of them that came back or a command that was cut off.
  const isCutShort = ({ kept, owned, turn: before }, { activitySnapshot: turn }) => !!kept && !!turn?.ended && turn.state !== 'complete' && !(owned && turn.turnId === before);
  const cameBack = kept => event => kept.has(inputOf(event)) && ['rejected', 'unknown', 'interrupted'].includes(event.payload.status);
  // A `!` command goes to its session unheard (hearOwner): its receipt or card is all that tells of a new one.
  const isUnheard = kept => event => { const input = inputOf(event); return !!input && !heard.has(input) && !kept?.has(input); };

  // A letter that waits would begin a turn at the next start.
  function hasLetter(id) {
    const project = host.store.findTerminal(id)?.project, position = positionOf(project, id);
    return !!position && !!host.letters?.ready?.(project.id, position).length;
  }
  // After a quit one click lets it go on, so a question card takes nothing away there, nor does a Stop that left its members at work.
  function isLeftOut(s, how) {
    const id = s.terminalId;
    if (heldAt(id)) return true;
    if (how !== 'quit') return hasCard(id) || isStopped(id, s);
    return isStopped(id, s) && (host.positionStopped?.(id) || !s.calls?.openDispatch?.()?.count);
  }
  // busy: cut off at work, where the app ends now.
  function workOf(s, how, busy) {
    const found = host.store.findTerminal(s.terminalId), restore = found?.record.restore;
    // A letter that waits is shown there, and is not in the conversation yet.
    const isNew = !s.activitySnapshot && !host.nativeSessions.snapshot(s.terminalId)?.events.some(({ type, payload }) => type === 'item.upsert' && payload.kind !== 'letter');
    if (!found || !isNew && !(restore?.terminal && restore.threadId) || isLeftOut(s, how)) return null;
    const letters = host.leadPositions?.carried(s.terminalId) ?? [], roles = cutOff(s.calls);
    return { projectId: found.project.id, terminalId: s.terminalId, threadId: isNew ? null : restore.threadId, version, how, ...((how !== 'update' || roles.length) && { roles }),
      ...(asks(s) && { asked: true }), ...(letters.length && { letters }), ...(how === 'crash' && busy && { busy }), ...(how === 'quit' && { held: 'quit' }) };
  }
  // What is to go on: every conversation at work. Where none is, the one that worked last, but for a quit. how: how the app ends.
  function worksAt(how) {
    // One that had no turn yet has no snapshot: only a letter can wait there.
    const letterWaits = s => how === 'quit' && hasLetter(s.terminalId), endedAt = s => s.activitySnapshot?.updatedAt ?? 0;
    const busy = new Map([...host.sessions.values()].filter(s => s.nativeStructured && (s.activitySnapshot || letterWaits(s)))
      .map(s => [s, atWork(s) || letterWaits(s)]));
    const latest = [...busy.keys()].sort((a, b) => busy.get(b) - busy.get(a) || endedAt(b) - endedAt(a));
    return latest.filter((s, index) => busy.get(s) || how !== 'quit' && !index).map(s => workOf(s, how, busy.get(s))).filter(Boolean);
  }
  const closedNow = works => works.map(saved => ({ ...saved, closedAt: now() }));
  // An update the owner installs by hand closes the app as their quit does, and its notice tells of the update.
  const quitNow = () => closedNow(worksAt('quit')).map(saved => installs ? { ...saved, how: 'update' } : saved);
  // The turn a notice began as the app closes is cut off like the others.
  function cutAsToldOf({ saved: { projectId, terminalId, threadId } }) {
    return { projectId, terminalId, threadId, version, how: installs ? 'update' : 'quit', closedAt: now(), ...(!(installs && host.store.settings.autoUpdate) && { held: 'quit' }) };
  }

  // An app that is killed writes nothing any more, so this is on the disk all the time: the work with its roles, and the owner's messages no CLI has.
  function keep() {
    // With what the disk did not take into the record: this is all there is of it then. busy: it is to wait after a quit too (takeOver).
    const atWorkNow = worksAt('crash'), works = unsaved ? waitingWith(atWorkNow).map(saved => pending.has(saved.terminalId) ? { ...saved, busy: true } : saved) : atWorkNow;
    const work = works.length ? recordOf(works) : null;
    const waiting = [...host.sessions.keys()].flatMap(id => heldMessages.unsent(id).map(message => ({ id, message })));
    const state = JSON.stringify([work, left.length, waiting.map(({ id, message }) => [id, message.id])]);
    if (state === written) return;
    // They may have gone out since this was written: the owner is told that nobody knows (typed-drafts.cjs UNSURE).
    const rows = [...left, ...waiting.map(({ id, message: { id: clientMessageId, text, pictures } }) => ({ terminalId: id, command: false, unsent: true, unsure: true,
      threadId: host.store.findTerminal(id)?.record.restore?.threadId ?? null, message: { clientMessageId, text, images: pictures } }))];
    if (work || rows.length) writeFileAtomic(openFile, JSON.stringify({ work, waiting: rows }), undefined, { flush: true }); else fs.rmSync(openFile, { force: true });
    written = state;
  }
  function keepOn(once = false) {
    if (!keeps) return;
    // Either may still be called off.
    if (!host.quitting && !installs && !closed) try { keep(); } catch (error) { report(error); }
    if (!once) setTimer(keepOn, LOOK_MS)?.unref?.();
  }
  // Before anything else reads any of the files.
  function takeOver() {
    const found = new Map(), { work, waiting } = readOpen(), isSetup = ended && closedAt === null;
    for (const saved of read()) if (saved.held || !isSetup) found.set(saved.terminalId, saved);
    // Without a mark of a sudden end, what still lies there is of a quit that did not get to write its record (closing): what was at work then is held.
    const cut = conversationsOf(work).filter(({ busy }) => ended ? !isSetup : busy).map(({ busy: _busy, ...saved }) =>
      ({ how: 'crash', ...saved, ...(!ended && { how: 'quit', held: 'quit' }) }));
    for (const saved of cut) found.set(saved.terminalId, joined(found.get(saved.terminalId), saved));
    for (const row of found.values()) {
      // What was at work has no time of its own yet: it is that of this end.
      const saved = { ...row, closedAt: row.closedAt ?? closedAt ?? now() };
      const isLate = !saved.held && !isRecent(saved.closedAt);
      if (isLate && !ended) byItself = false;
      pending.set(saved.terminalId, entry(isLate ? { ...saved, held: 'late' } : saved));
    }
    const rows = ended ? waiting : [], isSaved = put();
    try {
      if (rows.length || !byItself || [...pending.values()].some(isHeld)) keepMessages(rows);
      if (isSaved) fs.rmSync(openFile, { force: true });
    } catch (error) { report(error); left = rows; }
  }
  // Whether this start may let the pane's conversation go on by itself.
  function goesOn(id) { return byItself && !isHeld(pending.get(id)); }
  // Among those an update kept, which go out by themselves only as long as their conversation goes on by itself.
  function keepMessages(waiting) {
    const rows = soundRows().map(row => goesOn(row.terminalId) ? row : { ...row, unsent: true }), there = new Set(rows.map(({ message }) => message.clientMessageId));
    const next = [...rows, ...waiting.filter(({ message }) => !there.has(message.clientMessageId))];
    if (next.length) writeFileAtomic(keptFile, JSON.stringify(next), undefined, { flush: true });
  }
  // A damaged record is set aside as it is, as typed-drafts.cjs does: what waits here must not go with it.
  function soundRows() {
    let rows = null;
    try { rows = keptRows(); } catch (error) { if (!(error instanceof SyntaxError)) throw error; report(error); }
    if (Array.isArray(rows)) return rows.filter(row => row?.message);
    fs.renameSync(keptFile, `${keptFile}.${randomUUID()}.corrupt`);
    return [];
  }
  function readOpen() {
    try { return JSON.parse(fs.readFileSync(openFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') report(error); return { work: null, waiting: [] }; }
  }

  function later(one, ms = LOOK_MS) {
    clearTimer(one.timer);
    one.timer = setTimer(() => look(one).catch(error => { report(error); late(one); }), ms);
    one.timer?.unref?.();
  }
  const wait = one => now() < one.until ? later(one) : late(one);
  // One whose pane is gone, or holds another conversation by now, or none: a project's first pane stays in the workspace after it was closed.
  function isGone({ projectId, terminalId, threadId }) {
    const found = host.store.findTerminal(terminalId);
    return host.workspaceLoaded !== false && (found?.project.id !== projectId || threadId !== null && found.record.restore?.threadId !== threadId);
  }
  // A message of the owner's that stands there as not sent may say to stop. After the owner's own click or words it is theirs to send.
  const mayNotGoOn = (one, s) => !one.saved.held && !one.owned && (hasCard(one.saved.terminalId) || asks(s) || host.nativeSessions?.standsUnsent(one.saved.terminalId));
  async function look(one) {
    const { terminalId: id, threadId, projectId } = one.saved, { kept } = one, { nativeSessions } = host;
    // An app closed while it waits leaves the record for the next start.
    if (pending.get(id) !== one || host.quitting) return;
    if (isGone(one.saved)) return forget(one);
    const s = host.sessions.get(id);
    if (mayNotGoOn(one, s)) return forget(one);
    if (!s?.nativeStructured || !s.cliActive || threadId !== null && nativeSessions?.providerSessionId(id) !== threadId) {
      one.passing = one.given = false;
      return wait(one);
    }
    const events = nativeSessions.snapshot(id)?.events ?? [], byOwner = isOwners(one);
    if (one.given) return lookGiven(one, s, events);
    if (!byOwner && events.some(isUnheard(kept))) return forget(one);
    // A question to the owner out of the turn their words began is theirs to answer first.
    if (nativeSessions.atWork(id) || one.owned && hasCard(id)) {
      if (s.activitySnapshot) one.until = now() + OPEN_MS;
      return later(one);
    }
    if (kept && events.some(cameBack(kept))) return leave(one);
    // The turn of the owner's words or task has not begun yet.
    if (one.owned && s.activitySnapshot?.turnId === one.turn && now() < one.until) return later(one);
    if (isStopped(id, s)) return forget(one);
    if (isCutShort(one, s)) return leave(one);
    if (kept && !one.owned && keptIds(id).length) return wait(one);
    if (one.saved.telling && !await isUntold(one, events)) return;
    // One that is held was only looked at for what became of its notice.
    if (!one.saved.held || one.click) return tell(one, host.store.findTerminal(id).project ?? host.findProject(projectId), s);
  }
  // The session took the notice: it is told once the program has read it, or its turn is over without a word of that.
  function lookGiven(one, s, events) {
    const { terminalId: id, telling } = one.saved, read = isRead(events, telling);
    if (read === false) return refused(one, receiptOf(events, telling).reason);
    const isOver = !host.nativeSessions.atWork(id) && (s.activitySnapshot?.turnId !== one.turn || now() >= one.until);
    return read || isOver ? finish(one) : later(one);
  }
  // The program refused what its session had taken: it is told once more, and then the owner decides.
  function refused(one, reason) {
    // The turn that failed is the notice's own: what the owner had sent before it is over.
    for (const input of one.kept ?? []) heard.add(input);
    Object.assign(one, { passing: false, given: false, kept: null });
    untell(one);
    if (!one.failed) { one.failed = true; return wait(one); }
    answer(one, host.t(reason ?? '没有启动成功。'));
    if (one.saved.held) host.broadcast?.(); else late(one);
  }
  // Whether the notice sent before, by this start or the last one, is still to be told. Else that is settled here: it is told, or where the saved
  // conversation proves nothing (host.savedInput answers null) the owner decides.
  async function isUntold(one, events) {
    const { terminalId: id, telling } = one.saved;
    // The last start sent it, and a turn of its conversation was cut off: told or not, the work does not go on without it (hasNotice).
    const isCut = !one.failed && !!host.store.findTerminal(id)?.record.restore?.interrupted;
    const told = isCut ? false : isRead(events, telling) ?? await host.savedInput(id, telling);
    if (pending.get(id) !== one) return false;
    if (told) { finish(one); return false; }
    if (told === null && !one.click) { late(one); return false; }
    untell(one);
    return true;
  }
  function untell(one) {
    const { telling: _telling, ...saved } = one.saved;
    one.saved = saved;
    put();
  }
  // The end of a cut-off member is told once. In a local project its own notice tells it, before or after this one, with its reason and last words
  // (dispatch-intake.cjs joinCutOff). A server keeps no end for the next start, and with conductor mode off its notice waits, so there it is named here. So it is
  // where the owner lets the conversation go on: that one message names them all, and the ends it names bring no notice of their own (finish).
  function untold(one, project) {
    const { terminalId: id, roles } = one.saved, how = howOf(one.saved), byOwner = isOwners(one);
    const names = byOwner || how === 'crash' ? (roles ?? []).filter(role => !host.hasRoleNotice?.(id, { id: runOf(role), kind: 'finished' })) : [];
    const own = !byOwner && project.kind !== 'ssh' && host.routing?.seatsInfo(project.id)?.conductor === true;
    return { how, byOwner, roles: own ? [] : names, ownNotices: own && names.length > 0 };
  }
  // That it is being told is on the disk first, and the record goes once it is: an app that ends in between looks for it in the saved conversation.
  async function tell(one, project, { terminalId: id, nativeRuntimeSessionId, activitySnapshot }) {
    const telling = randomUUID(), before = one.saved, { version: from, asked, letters } = before;
    one.saved = { ...before, telling };
    try { save(); } catch (error) {
      report(error);
      one.saved = before;
      if (one.click) answer(one, host.t('没能保存到磁盘，什么也没有变。请再试一次。'));
      return before.held ? undefined : wait(one);
    }
    // Work like any other: the owner hears when it is done, from the Researcher where a manager does it.
    const armed = project.completionArmed || positionOf(project, id) === 'manager', what = untold(one, project);
    const reason = what.how === 'update' && from === version ? failureReason(argv) : null;
    Object.assign(one, { passing: true, turn: activitySnapshot?.turnId });
    // Its receipt is none of the owner's words (isUnheard).
    heard.add(telling);
    if (!armed) host.store.expectCompletion(project.id);
    const receipt = await host.nativeSessions.send(id, nativeRuntimeSessionId,
      { clientMessageId: telling, text: noticeText({ ...what, id: telling, from, to: version, reason, asked, letters }) }, 'system')
      .catch(error => { report(error); return null; });
    const accepted = ['queued', 'delivered', 'consumed'].includes(receipt?.status);
    if (accepted) {
      Object.assign(one, { given: true, until: now() + OPEN_MS });
      // Its turn is the app's own, but what it goes on with is the owner's: a conversation at work beside it holds the alert back, and loses none.
      host.ownerRound?.(project, id);
    } else if (!armed) host.store.expectCompletion(project.id, false);
    if (pending.get(id) !== one) return;
    if (receipt?.status === 'consumed') {
      ending?.push(cutAsToldOf(one));
      return finish(one, what.byOwner);
    }
    if (accepted) return look(one);
    one.passing = false;
    // Refused, the session never had it. After any other failure it may have.
    if (receipt?.status === 'rejected') untell(one);
    else if (one.failed) return late(one);
    else one.failed = true;
    wait(one);
  }
  // The conversation has its notice. byOwner: as it was sent, for a quit may have come since.
  function finish(one, byOwner = isOwners(one)) {
    const { terminalId: id, roles } = one.saved;
    try { for (const role of byOwner && roles || []) host.markRoleNotice?.(id, { id: runOf(role), kind: 'finished' }); } catch (error) { report(error); }
    // A sudden end from here on finds it at work by this.
    keepOn(true);
    one.passing = true;
    if (!byOwner) notices.add(one.saved.telling);
    forget(one);
  }
  // The notices a conversation got for an end of the app alone, without the owner.
  const notices = new Set();

  // The owner's words, or a task of theirs, let a held conversation go on: they go first and alone, and the notice follows once their turn has ended by itself.
  function release(one, input) {
    // Also once the notice was refused, which ended what went first before.
    if (!one.kept) Object.assign(one, { kept: new Set(), turn: host.sessions.get(one.saved.terminalId)?.activitySnapshot?.turnId, until: now() + OPEN_MS });
    if (!one.owned) {
      const { held, ...saved } = one.saved;
      Object.assign(one, { saved, owned: held });
      put();
      answer(one, null);
      freed(one);
    }
    if (input) one.kept.add(input);
    later(one);
  }
  // A message is about to go to its session: new words of the owner take the notice's place. Any other may start a turn that hides how the last one ended.
  function hear({ terminalId: id }, { clientMessageId }, source) {
    if (source === 'owner') stops.delete(id);
    const one = pending.get(id);
    if (!one || one.passing) return;
    heard.add(clientMessageId);
    if (source === 'owner' && (one.saved.held || one.owned)) return release(one, clientMessageId);
    const s = host.sessions.get(id);
    if (source === 'owner' ? !one.kept?.has(clientMessageId) : s && (isStopped(id, s) || isCutShort(one, s))) leave(one);
  }
  // The owner stopped the conversation. That its turn has ended may come later, or, for what goes on after a turn, never.
  function hearStop(id, runtimeSessionId, turn) {
    if (host.sessions.get(id)?.nativeRuntimeSessionId !== runtimeSessionId) return;
    stops.set(id, turn && !turn.ended ? turn.turnId : null);
    stopHeld(id);
    keepOn(true);
  }
  function stopHeld(id) { if (pending.has(id) && !host.quitting) forget(pending.get(id)); }

  // Opens the pane's saved conversation, where nothing does yet.
  async function open(one) {
    const { terminalId: id } = one.saved, { kind } = host.store.findTerminal(id).project;
    await host.pendingStartupRestore?.(id);
    const s = host.sessions.get(id), isShell = s && !s.nativeStructured && s.status !== 'exited';
    if (!one.click || isGone(one.saved) || host.nativeSessions.rest(id) !== null) return;
    // A server's pane opens as its terminal, and its conversation from there.
    if (kind === 'ssh') { if (!isShell) host.startTerminal(id); return; }
    if (isShell) return answer(one, host.t('这里开着一个终端，原来的对话没有打开。先关掉这个终端，再点“接着做”。'));
    host.startupErrors.delete(id);
    await host.openConversation(id);
    const failed = host.startupErrors.get(id);
    if (failed) answer(one, host.t(failed));
  }
  function clicked(one) {
    if (one.click) return one.click.promise;
    const { promise } = one.click = Promise.withResolvers();
    Object.assign(one, { until: now() + OPEN_MS, failed: false });
    open(one).catch(error => { report(error); answer(one, String(error?.message ?? error)); });
    later(one, 0);
    return promise;
  }
  const heldIn = projectId => [...pending.values()].filter(one => isHeld(one) && one.saved.projectId === projectId && !isGone(one.saved));

  takeOver();
  return {
    goesOn,
    // Whether the pane's conversation waits for the owner: nothing else wakes it (native-session/host.cjs).
    holds: id => !!heldAt(id),
    // Whether its conversation is to hear of the end of the app from here: then nothing else tells it to go on (terminal-lifecycle.cjs).
    hasNotice: id => pending.has(id) && !isGone(pending.get(id).saved),
    // Whether the one message the owner lets out names this member: until then its end waits, and then it needs no notice of its own (finish).
    tells(id, runId) { const one = pending.get(id); return !!one && isOwners(one) && (one.saved.roles ?? []).some(role => runOf(role) === runId); },
    // A task of the owner's goes to a conversation that is held: the same as the click.
    letGo(id) { const one = heldAt(id); if (one) release(one); },
    // Whether this message told a conversation of an end of the app: nobody asked for its turn.
    isNotice: clientMessageId => notices.has(clientMessageId) || [...pending.values()].some(one => !isOwners(one) && one.saved.telling === clientMessageId),
    // For the page: Project.heldWork.
    heldWork(projectId) {
      const [last] = heldIn(projectId).map(({ saved }) => saved).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
      return last ? { at: last.closedAt ?? now(), reason: last.held } : null;
    },
    // The owner's click: every held conversation of the project gets its one message. { ok: true }, also where nothing waits any more, or why not in the owner's words.
    async goOn(projectId) {
      if (!host.store.projects.some(({ id }) => id === projectId)) return { ok: false, error: host.t('项目不存在。') };
      if (host.quitting) return { ok: false, error: host.t('没有启动成功。') };
      const errors = (await Promise.all(heldIn(projectId).map(clicked))).filter(Boolean);
      return errors.length ? { ok: false, error: [...new Set(errors)].join('') } : { ok: true };
    },
    // The native sessions, with every way the owner stops one on the disk before anything else happens.
    hearStops(sessions) {
      const { interrupt, stop, stopNow } = sessions, turnOf = id => host.sessions.get(id)?.activitySnapshot;
      return Object.assign(sessions, {
        interrupt(id, runtimeSessionId, options) {
          const turn = turnOf(id), answer = interrupt.call(sessions, id, runtimeSessionId, options);
          // A message taken back is no stop, nor is a waiting one sent now: that only ends the reply in hand.
          if (options?.keepQueue) keepOn(true); else if (!options?.takeBack) hearStop(id, runtimeSessionId, turn);
          return answer;
        },
        stop(id, runtimeSessionId) {
          const turn = turnOf(id), answer = stop.call(sessions, id, runtimeSessionId);
          hearStop(id, runtimeSessionId, turn);
          return answer;
        },
        // The stop of a position, which may have no session yet.
        stopNow(id, options) {
          if (options?.byOwner !== false) stopHeld(id);
          return stopNow.call(sessions, id, options);
        },
      });
    },
    // starts: whether the app now closes for an update, or stays after all. It never keeps an install from going on. Without automatic updates it is the owner's quit.
    installing(starts) {
      installs = starts;
      written = null;
      try {
        ending = !starts ? null : host.store.settings.autoUpdate ? closedNow(worksAt('update')) : quitNow();
        save();
        // One that is ended while it closes for an update was updated.
        if (starts) fs.rmSync(openFile, { force: true });
      } catch (error) { report(error); }
      if (!starts) for (const one of pending.values()) if (!isHeld(one)) later(one);
    },
    // The owner quits, before any session closes: what is at work is held, and with it what an earlier end left that nobody was told of yet.
    closing() {
      if (closed || installs && host.store.settings.autoUpdate) return;
      try {
        ending = quitNow();
        // What is at work again since the owner's words, or before it was told, is told with what was cut off before.
        for (const one of pending.values()) if (!one.saved.held) {
          const again = ending.find(({ terminalId }) => terminalId === one.saved.terminalId);
          one.saved = { ...(again ? joined(one.saved, again) : one.saved), held: one.owned ?? 'quit' };
        }
        save();
        closed = true;
        fs.rmSync(openFile, { force: true });
      } catch (error) { report(error); }
      // A turn that is cut off now is not carried on by the next start either (terminal-lifecycle.cjs restoreTerminal).
      for (const id of (host.store?.projects ?? []).flatMap(projectTerminalIds)) {
        if (host.store.findTerminal(id).record.restore?.interrupted) host.store.setRestore(id, { interrupted: false });
      }
    },
    // Once the terminals of the last run are being restored. What the owner sent as the app closed (router.cjs keptFor), a `!` command too, goes first; the notice
    // follows once its turn has ended by itself. Where it went back to the message box instead, the owner decides.
    start() {
      for (const [id, one] of [...pending]) {
        one.until = now() + OPEN_MS;
        if (one.saved.held) {
          if (isGone(one.saved)) forget(one); else if (one.saved.telling) later(one);
          continue;
        }
        try {
          if (host.nativeSessions?.keptFor(id)) {
            one.kept = new Set(keptIds(id));
            if (!one.kept.size) forget(one);
          }
        } catch (error) { report(error); forget(one); }
        if (pending.has(id)) later(one);
      }
      try { for (; left.length; left = left.slice(1)) heldMessages.keep(left[0]); } catch (error) { report(error); }
      keepOn();
    },
    // host.rememberNativeInput, which runs before a message goes to its session.
    hearOwner: remember => (spec, message, source) => {
      try { hear(spec, message, source); } catch (error) { report(error); if (pending.has(spec.terminalId)) forget(pending.get(spec.terminalId)); }
      keepOn(true);
      return remember(spec, message, source);
    },
  };
}

module.exports = { createCarryOn };
