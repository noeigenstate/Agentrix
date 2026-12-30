// After an update, or an end without a quit, the conversation whose work ended last goes on by itself: which one it was is on the disk before the app
// closes, and the next start tells that conversation, once, that the app was updated, that the update was not installed, or that the app closed unexpectedly.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { paneWorking } = require('../features/terminal-events/turn-activity.cjs');
const { validSeat } = require('../features/agents/dispatch-events.cjs');

// How often the conversation is looked at, and how long it may take to open, or to be back after a turn: a sign-in nobody answers ends the wait.
const LOOK_MS = 1000, OPEN_MS = 5 * 60_000;
// How long after the app closed a conversation still goes on by itself. Later it only has its unsent words and its messages back.
const GOES_ON_MS = 24 * 60 * 60_000;
const isWhole = saved => ['projectId', 'terminalId', 'threadId', 'version'].every(key => typeof saved?.[key] === 'string' && saved[key]);
// The app's own versions, 1.7.5 or 1.7.5-beta.3: a release comes after its betas.
const rank = version => version.includes('-') ? version : version + '-zzz';
const isOlder = (version, than) => rank(version).localeCompare(rank(than), 'en', { numeric: true }) < 0;
// One line that starts as every notice of the app does: lead-runs.cjs knows such lines again in a conversation's history. It may follow words of the owner
// that ended the work, so those come first. reason: why an update was not installed, null when nobody said.
// roles: those an end without a quit cut off, null after an update.
const whatHappened = (from, to, roles) => roles ? `Kapelo closed unexpectedly and is open again.${roles.length ? ` Roles cut off: ${roles.join(', ')}.` : ''} `
  : from === to ? `An update of Kapelo was not installed, so it reopened as ${to}. ` : `Kapelo was updated from ${from} to ${to} and reopened. `;
const noticeText = (from, to, reason, roles) => '[Agentrix] ' + whatHappened(from, to, roles)
  + 'Go on with the unfinished work and the standing orders of this conversation. ' + (reason ? `Why the update failed: ${reason}. ` : '')
  + "The owner's latest words come before this notice: if they say to stop or not to go on, do not go on. "
  + 'Check your scheduled jobs: some may be gone, so set again those still wanted. If nothing is left to do, say so in one line.';

// A role of this conversation at work, here or on its server, by its seat (validSeat in dispatch-events.cjs) and its run.
const cutOff = calls => [...calls?.calls.values() ?? []].filter(call => call.dispatch && !call.roomOwner && !call.done && !call.reviewed)
  .map(({ seat, key }) => `${validSeat(seat) ? seat : 'Role'} (${key})`);

// The input an event belongs to: a message's or a `!` command's receipt, or the card of a command, which one that was cut off has alone.
const inputOf = ({ type, itemId, payload }) => type === 'input.receipt' ? payload.clientMessageId : itemId?.startsWith('shell:') ? itemId.slice('shell:'.length) : null;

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
  // kept: the ids of what the owner sent there as the app closed, which goes first; null for nothing. The record stays on the disk meanwhile, so an app
  // that ends before the notice tells it at its next start. heard: the messages that went to the conversation in this start.
  const keptFile = path.join(path.dirname(file), 'held-messages.json'), heard = new Set();
  // What a start leaves that ends without a quit: { work, waiting }, written while it runs. written: what of it is on the disk.
  const openFile = path.join(path.dirname(file), 'carry-on-open.json');
  // left: the messages of the last start that could not go to the kept ones yet. stops: the turn the owner stopped in a terminal, null for all until they write again.
  let written = null, installs = false, left = [], goesOn = !ended || closedAt !== null && isRecent(closedAt);
  const stops = new Map();
  let timer = null, until = 0, pending = takeOver(), kept = null;

  function isRecent(at = now()) { return now() - at <= GOES_ON_MS; }

  function read() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; report(error); }
    // One of this same version is there only when the app closed for an update that was not installed, whoever opened the app again.
    if (isWhole(saved) && !isOlder(version, saved.version)) {
      if (isRecent(saved.closedAt)) return saved;
      goesOn = false;
    }
    removeFile();
    return null;
  }
  function removeFile() {
    try { fs.rmSync(file, { force: true }); return true; } catch (error) { report(error); return false; }
  }
  function forget() { pending = null; removeFile(); }

  // A question an earlier run of the app left open stops nothing: the work went on beside it.
  const waitsForOwner = (id, s) => !!s?.needsInput || s?.nativeState === 'waiting' || ownerDecisionsOf(host.sessions).hasForProject({ id });
  // Only a turn of this start of the app counts: one the update itself cut off is in the history as interrupted too.
  function isStopped(id, { nativeRuntimeSessionId, activitySnapshot }) {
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
  const isCutShort = ({ activitySnapshot: turn }) => !!kept && !!turn?.ended && turn.state !== 'complete';
  const cameBack = event => kept.has(inputOf(event)) && ['rejected', 'unknown', 'interrupted'].includes(event.payload.status);
  // A `!` command goes to its session unheard (hearOwner): its receipt or card is all that tells of a new one.
  const isUnheard = event => { const input = inputOf(event); return !!input && !heard.has(input) && !kept?.has(input); };
  // One still at work ends with the app, so after all others.
  function lastWorked() {
    const working = new Map([...host.sessions.values()].filter(s => s.nativeStructured && s.activitySnapshot)
      .map(s => [s, paneWorking(s, s.calls?.openDispatch?.(), now())]));
    return [...working.keys()].sort((a, b) => working.get(b) - working.get(a) || b.activitySnapshot.updatedAt - a.activitySnapshot.updatedAt)[0];
  }
  // The conversation that is to go on, null for none.
  function lastWork() {
    const s = lastWorked(), found = s && host.store.findTerminal(s.terminalId), restore = found?.record.restore;
    if (!restore?.terminal || !restore.threadId || waitsForOwner(s.terminalId, s) || isStopped(s.terminalId, s)) return null;
    return { projectId: found.project.id, terminalId: s.terminalId, threadId: restore.threadId, version };
  }
  function note() {
    const work = host.store.settings.autoUpdate ? lastWork() : null;
    if (!work) return forget();
    writeFileAtomic(file, JSON.stringify({ ...work, closedAt: now() }), undefined, { flush: true });
  }

  // An app that is killed writes nothing any more, so this is on the disk all the time: the last work with its roles, and the owner's messages no CLI has.
  function keep() {
    const last = lastWork(), work = last && { ...last, roles: cutOff(host.sessions.get(last.terminalId).calls) };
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
    if (!host.quitting && !installs) try { keep(); } catch (error) { report(error); }
    if (!once) setTimer(keepOn, LOOK_MS)?.unref?.();
  }
  // Before anything else reads any of the files. What the last start left by a quit says nothing. Returns the record of what is to go on.
  function takeOver() {
    const { work, waiting } = ended ? readOpen() : { work: null, waiting: [] };
    if (!goesOn) removeFile();
    else if (isWhole(work)) {
      try { writeFileAtomic(file, JSON.stringify({ ...work, closedAt: closedAt ?? now() }), undefined, { flush: true }); } catch (error) { report(error); }
    }
    const record = read();
    try {
      if (waiting.length || !goesOn) keepMessages(waiting);
      fs.rmSync(openFile, { force: true });
    } catch (error) { report(error); left = waiting; }
    return record;
  }
  // Among those an update kept, which go out by themselves only as long as the conversation goes on by itself.
  function keepMessages(waiting) {
    const rows = soundRows().map(row => goesOn ? row : { ...row, unsent: true }), there = new Set(rows.map(({ message }) => message.clientMessageId));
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

  function later() {
    clearTimer(timer);
    timer = setTimer(() => look().catch(error => { report(error); forget(); }), LOOK_MS);
    timer?.unref?.();
  }
  async function look() {
    // An app closed while it waits leaves the record for the next start.
    if (!pending || host.quitting) return;
    const { projectId, terminalId: id, threadId } = pending, { nativeSessions } = host;
    const found = host.store.findTerminal(id), s = host.sessions.get(id);
    // A message of the owner's that stands there as not sent may say to stop.
    if (found?.project.id !== projectId || waitsForOwner(id, s) || nativeSessions?.standsUnsent(id)) return forget();
    if (!s?.nativeStructured || !s.cliActive || nativeSessions?.providerSessionId(id) !== threadId) return now() < until ? later() : forget();
    const events = nativeSessions.snapshot(id)?.events ?? [];
    if (events.some(isUnheard)) return forget();
    if (nativeSessions.atWork(id)) {
      if (s.activitySnapshot) until = now() + OPEN_MS;
      return later();
    }
    if (isStopped(id, s) || isCutShort(s)) return forget();
    if (kept && keptIds(id).length) return now() < until ? later() : forget();
    if (kept && events.some(cameBack)) return forget();
    return tell(found.project, s);
  }
  // The record is off the disk first: an app that ends at any moment from here on has told it once or never.
  async function tell(project, { terminalId: id, nativeRuntimeSessionId }) {
    const { version: from, roles = null } = pending, armed = project.completionArmed;
    if (!removeFile()) { pending = null; return; }
    // Work like any other: the owner hears when it is done.
    if (!armed) host.store.expectCompletion(project.id);
    const text = noticeText(from, version, !roles && from === version ? failureReason(argv) : null, roles);
    const receipt = await host.nativeSessions.send(id, nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'system')
      .catch(error => { report(error); return null; });
    if (['queued', 'delivered', 'consumed'].includes(receipt?.status)) {
      pending = null;
      // Its turn is the app's own, but what it goes on with is the owner's: a conversation at work beside it holds the alert back, and loses none.
      host.ownerRound?.(project, id);
      return;
    }
    if (!armed) host.store.expectCompletion(project.id, false);
    // Refused, the session never had it. After any other failure it may have.
    if (receipt?.status === 'rejected' && pending && now() < until) later(); else pending = null;
  }

  // A message is about to go to its session: new words of the owner take the notice's place. Any other may start a turn that hides how the last one ended.
  function hear({ terminalId: id }, { clientMessageId }, source) {
    if (source === 'owner') stops.delete(id);
    if (pending?.terminalId !== id) return;
    heard.add(clientMessageId);
    const s = host.sessions.get(id);
    if (source === 'owner' ? !kept?.has(clientMessageId) : s && (isStopped(id, s) || isCutShort(s))) forget();
  }
  // The owner stopped the conversation. That its turn has ended may come later, or, for what goes on after a turn, never.
  function hearStop(id, runtimeSessionId, turn) {
    if (host.sessions.get(id)?.nativeRuntimeSessionId !== runtimeSessionId) return;
    stops.set(id, turn && !turn.ended ? turn.turnId : null);
    if (pending?.terminalId === id && !host.quitting) forget();
    keepOn(true);
  }
  return {
    // Whether this start may let a conversation go on by itself (terminal-lifecycle.cjs restoreTerminal).
    goesOn: () => goesOn,
    // The native sessions, with every way the owner stops one on the disk before anything else happens.
    hearStops(sessions) {
      const { interrupt, stop } = sessions, turnOf = id => host.sessions.get(id)?.activitySnapshot;
      return Object.assign(sessions, {
        interrupt(id, runtimeSessionId, options) {
          const turn = turnOf(id), answer = interrupt.call(sessions, id, runtimeSessionId, options);
          if (!options?.takeBack) hearStop(id, runtimeSessionId, turn);
          return answer;
        },
        stop(id, runtimeSessionId) {
          const turn = turnOf(id), answer = stop.call(sessions, id, runtimeSessionId);
          hearStop(id, runtimeSessionId, turn);
          return answer;
        },
      });
    },
    // starts: whether the app now closes for an update, or stays after all. It never keeps an install from going on.
    installing(starts) {
      installs = starts;
      try {
        if (!starts) return forget();
        note();
        // One that is ended while it closes for an update was updated.
        written = null; fs.rmSync(openFile, { force: true });
      } catch (error) { report(error); forget(); }
    },
    // Once the terminals of the last run are being restored. What the owner sent as the app closed (router.cjs keptFor), a `!` command too, goes first; the notice
    // follows once its turn has ended by itself. Where it went back to the message box instead, the owner decides.
    start() {
      until = now() + OPEN_MS;
      try {
        if (pending && host.nativeSessions?.keptFor(pending.terminalId)) {
          kept = new Set(keptIds(pending.terminalId));
          if (!kept.size) forget();
        }
      } catch (error) { report(error); forget(); }
      if (pending) later();
      try { for (; left.length; left = left.slice(1)) heldMessages.keep(left[0]); } catch (error) { report(error); }
      keepOn();
    },
    // host.rememberNativeInput, which runs before a message goes to its session.
    hearOwner: remember => (spec, message, source) => {
      try { hear(spec, message, source); } catch (error) { report(error); forget(); }
      keepOn(true);
      return remember(spec, message, source);
    },
  };
}

module.exports = { createCarryOn };
