// After an update the conversation whose work ended last goes on by itself: which one it was is on the disk before the app closes,
// and the next start tells that conversation, once, that the app was updated, or that the update was not installed.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { paneWorking } = require('../features/terminal-events/turn-activity.cjs');

// How often the conversation is looked at, and how long it may take to open, or to be back after a turn: a sign-in nobody answers ends the wait.
const LOOK_MS = 1000, OPEN_MS = 5 * 60_000;
const isWhole = saved => ['projectId', 'terminalId', 'threadId', 'version'].every(key => typeof saved?.[key] === 'string' && saved[key]);
// The app's own versions, 1.7.5 or 1.7.5-beta.3: a release comes after its betas.
const rank = version => version.includes('-') ? version : version + '-zzz';
const isOlder = (version, than) => rank(version).localeCompare(rank(than), 'en', { numeric: true }) < 0;
// One line that starts as every notice of the app does: lead-runs.cjs knows such lines again in a conversation's history. It may follow words of the owner
// that ended the work, so those come first. reason: why an update was not installed, null when nobody said.
const noticeText = (from, to, reason) => (from === to ? `[Agentrix] An update of Kapelo was not installed, so it reopened as ${to}. `
  : `[Agentrix] Kapelo was updated from ${from} to ${to} and reopened. `)
  + 'Go on with the unfinished work and the standing orders of this conversation. ' + (reason ? `Why the update failed: ${reason}. ` : '')
  + "The owner's latest words come before this notice: if they say to stop or not to go on, do not go on. "
  + 'Check your scheduled jobs: some may be gone, so set again those still wanted. If nothing is left to do, say so in one line.';

// The input an event belongs to: a message's or a `!` command's receipt, or the card of a command, which one that was cut off has alone.
const inputOf = ({ type, itemId, payload }) => type === 'input.receipt' ? payload.clientMessageId : itemId?.startsWith('shell:') ? itemId.slice('shell:'.length) : null;

// `--update-failed=<code>` says why the update the app closed for was not installed; the code comes from outside, so only a short plain word is passed on.
const FAILED_FLAG = '--update-failed=';
function failureReason(argv) {
  const code = argv.find(arg => arg.startsWith(FAILED_FLAG))?.slice(FAILED_FLAG.length);
  return code === undefined ? null : /^[a-z0-9-]{1,32}$/.test(code) ? code : 'failed';
}

// host: main's, read on every call.
function createCarryOn({ host, file, version, argv = process.argv, report = error => console.error('Carry on after an update:', error),
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  // kept: the ids of what the owner sent there as the app closed, which goes first; null for nothing. The record stays on the disk meanwhile, so an app
  // that ends before the notice tells it at its next start. heard: the messages that went to the conversation in this start.
  let timer = null, until = 0, pending = read(), kept = null;
  const keptFile = path.join(path.dirname(file), 'held-messages.json'), heard = new Set();

  function read() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; report(error); }
    // One of this same version is there only when the app closed for an update that was not installed, whoever opened the app again.
    if (isWhole(saved) && !isOlder(version, saved.version)) return saved;
    removeFile();
    return null;
  }
  function removeFile() {
    try { fs.rmSync(file, { force: true }); return true; } catch (error) { report(error); return false; }
  }
  function forget() { pending = null; removeFile(); }

  const waitsForOwner = (id, s) => !!s?.needsInput || s?.nativeState === 'waiting' || !!ownerDecisionsOf(host.sessions).get(id);
  // Only a turn of this start of the app counts: one the update itself cut off is in the history as interrupted too.
  function isStopped(id, { nativeRuntimeSessionId, activitySnapshot }) {
    if (host.nativeSessions.isOwnerStopped(id, nativeRuntimeSessionId)) return true;
    return !!activitySnapshot?.ended && !!host.nativeSessions.snapshot(id)?.events.some(({ type, turnId, payload }) =>
      type === 'turn.completed' && turnId === activitySnapshot.turnId && payload.status === 'interrupted');
  }
  // What of it no session has yet: it is off the disk as it goes out (typed-drafts.cjs createHeldMessages).
  function keptIds(id) {
    try { return JSON.parse(fs.readFileSync(keptFile, 'utf8')).filter(row => row.terminalId === id).map(({ message }) => message.clientMessageId); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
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
  function note() {
    const s = host.store.settings.autoUpdate ? lastWorked() : null, found = s && host.store.findTerminal(s.terminalId), restore = found?.record.restore;
    if (!restore?.terminal || !restore.threadId || waitsForOwner(s.terminalId, s) || isStopped(s.terminalId, s)) return forget();
    writeFileAtomic(file, JSON.stringify({ projectId: found.project.id, terminalId: s.terminalId, threadId: restore.threadId, version }), undefined, { flush: true });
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
    const from = pending.version, armed = project.completionArmed;
    if (!removeFile()) { pending = null; return; }
    // Work like any other: the owner hears when it is done.
    if (!armed) host.store.expectCompletion(project.id);
    const text = noticeText(from, version, from === version ? failureReason(argv) : null);
    const receipt = await host.nativeSessions.send(id, nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'system')
      .catch(error => { report(error); return null; });
    if (['queued', 'delivered', 'consumed'].includes(receipt?.status)) { pending = null; return; }
    if (!armed) host.store.expectCompletion(project.id, false);
    // Refused, the session never had it. After any other failure it may have.
    if (receipt?.status === 'rejected' && pending && now() < until) later(); else pending = null;
  }

  // A message is about to go to its session: new words of the owner take the notice's place. Any other may start a turn that hides how the last one ended.
  function hear({ terminalId: id }, { clientMessageId }, source) {
    if (pending?.terminalId !== id) return;
    heard.add(clientMessageId);
    const s = host.sessions.get(id);
    if (source === 'owner' ? !kept?.has(clientMessageId) : s && (isStopped(id, s) || isCutShort(s))) forget();
  }
  return {
    // starts: whether the app now closes for an update, or stays after all. It never keeps an install from going on.
    installing(starts) {
      try { if (starts) note(); else forget(); } catch (error) { report(error); forget(); }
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
    },
    // host.rememberNativeInput, which runs before a message goes to its session.
    hearOwner: remember => (spec, message, source) => {
      try { hear(spec, message, source); } catch (error) { report(error); forget(); }
      return remember(spec, message, source);
    },
  };
}

module.exports = { createCarryOn };
