const { randomUUID } = require('node:crypto');

// The owner switched a running lead's mode. The mode itself already holds (each CLI's own sub-agents follow the mode file);
// what is decided here is when the session's running work is stopped and when the session is told. Work in the background is
// the owner's to end: with any running, the session shows a question (stop it and switch now, or switch when it has ended) and
// nothing is stopped until it is answered. The lead switch asks the same question for the same reason (switches.cjs).
const idle = { known: true, count: 0 };
const busy = background => !background.known || background.count > 0;
const stable = phase => !phase || phase === 'stable';
// A change of model, depth or speed on the same CLI is on its way (the router's applyRouting). It takes no session over, so a mode
// change waits for it and then asks and stops as it does without one.
const rerouting = record => !!record.routingTarget;
function background(record) {
  const seen = record.runtime.activity?.();
  if (!seen) return idle;
  return seen.known === true && Number.isSafeInteger(seen.count) && seen.count >= 0 ? { known: true, count: seen.count } : { known: false, count: null };
}
// One stop or reopen at a time for a session: whoever comes next waits for record.modeFlight.
function fly(record, run) {
  const flight = record.modeFlight = run().finally(() => { if (record.modeFlight === flight) record.modeFlight = null; });
  return flight;
}
// Every mode change that waits for a reroute shares one wait, which lasts through a reroute that replaces it: they go on in the
// order they came, so the newest one holds the question.
function rerouted(record) {
  return record.modeWait ||= (async () => {
    while (rerouting(record) && record.routing) await record.routing.catch(() => {});
  })().finally(() => { record.modeWait = null; });
}

// The open questions, one per session. `take(record, stopBackground, seen)` stops and applies; an entry's promise resolves as
// apply() does (below).
function createQuestions({ live, switchPhase, publish, take, pollMs }) {
  const pending = new Map();
  let changeId = 0, pollTimer = null;
  function tell(entry) { publish(entry.record, 'mode.updated', { ...entry.state }); }
  // One shared interval polls every waiting session, stopped as soon as none waits.
  function syncTimer() {
    let active = false;
    for (const entry of pending.values()) if (!entry.taking) { active = true; break; }
    if (!active) {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      return;
    }
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      for (const record of [...pending.keys()]) review(record);
    }, pollMs);
    pollTimer.unref?.();
  }
  // null: the change was dropped before anything was stopped or told, so there is nothing to tell the session.
  function settle(entry, outcome) {
    if (pending.get(entry.record) !== entry) return;
    pending.delete(entry.record);
    syncTimer();
    entry.state = { ...entry.state, phase: 'stable', requestId: null, reason: null };
    tell(entry);
    entry.resolve(outcome);
  }
  // A stop the owner chose that could not be confirmed leaves the question open, asked again with what is still running.
  function askAgain(entry) {
    entry.taking = false;
    entry.state = { ...entry.state, requestId: randomUUID(), reason: 'stop_unconfirmed', background: background(entry.record) };
    tell(entry);
    syncTimer();
    review(entry.record);
  }
  function finish(entry, stopBackground) {
    entry.taking = true;
    syncTimer();
    entry.step = fly(entry.record, () => take(entry.record, stopBackground, entry))
      .then(stopped => settle(entry, stopped), () => (stopBackground ? askAgain(entry) : settle(entry, false)));
  }
  // A session that ended or was replaced has nothing to be told: its successor opens in the mode. One a lead switch took over
  // is told as any session in a switch is. Background work that ended by itself leaves nothing to ask about, and the change
  // goes on as it does for a session with none.
  function review(record) {
    const entry = pending.get(record);
    if (!entry || entry.taking) return;
    if (!live(record)) return settle(entry, null);
    if (rerouting(record)) return;
    if (!stable(switchPhase(record))) return settle(entry, false);
    const now = background(record);
    if (!busy(now)) return finish(entry, false);
    if (now.known === entry.state.background.known && now.count === entry.state.background.count) return;
    entry.state = { ...entry.state, background: now };
    tell(entry);
  }
  return {
    of: record => pending.get(record),
    settle, review,
    ask(record) {
      const state = { changeId: ++changeId, requestId: randomUUID(), phase: 'awaiting-choice', background: background(record), reason: null };
      const entry = { record, state, taking: false, step: null };
      pending.set(record, entry);
      syncTimer();
      tell(entry);
      return new Promise(resolve => { entry.resolve = resolve; });
    },
    answer(record, { changeId: version, requestId, action }) {
      const entry = pending.get(record);
      if (!entry || entry.taking || entry.state.changeId !== version || entry.state.requestId !== requestId) return { accepted: false };
      if (action === 'now') { finish(entry, true); return { accepted: true }; }
      if (entry.state.phase !== 'awaiting-choice') return { accepted: false };
      entry.state = { ...entry.state, phase: 'waiting-background' };
      tell(entry);
      review(record);
      return { accepted: true };
    },
    close() { for (const entry of [...pending.values()]) settle(entry, null); syncTimer(); },
  };
}

function createModeChanges({ live, switchPhase, stopTurn, publish, pollMs = 1000 }) {
  // Stops what is running, lets the runtime take the mode, and says whether a turn was stopped for it. Background work is
  // stopped after the turn that owns it; what a runtime has no call to stop ends when it reopens for the mode.
  // `seen` remembers a turn stopped by an earlier try of the same change.
  async function take(record, stopBackground = false, seen = {}) {
    if (record.turnActive === true) { await stopTurn(record); seen.stopped = true; }
    if (stopBackground) await record.runtime.stopBackground?.();
    const settled = live(record) && !record.turnActive;
    if (settled && stable(switchPhase(record))) await record.runtime.applyMode?.();
    return seen.stopped === true && settled;
  }
  const questions = createQuestions({ live, switchPhase, publish, take, pollMs });
  return {
    // Resolves once the mode is taken: true when a turn was stopped for it, false when none was, null when the change was
    // dropped and the session is to be told nothing. A second switch while the question is open takes the first one back.
    async apply(record, leaving = false) {
      // One change at a time: this one starts when the one before it has finished stopping and applying.
      for (;;) {
        const entry = questions.of(record);
        if (entry && !entry.taking) { questions.settle(entry, null); return null; }
        const before = entry ? entry.step
          : !leaving && record.modeWait || record.modeFlight || !leaving && rerouting(record) && record.routing && rerouted(record);
        if (!before) break;
        await Promise.resolve(before).catch(() => {});
      }
      if (!live(record)) return false;
      const phase = switchPhase(record);
      // A session being replaced is the lead switch's: it asks about background work itself. Only the turn it waits for is
      // stopped, which lets it go ahead; one already handing over is left to finish.
      if (leaving || !stable(phase)) {
        if (record.turnActive === true && !busy(background(record)) && (stable(phase) || phase === 'waiting-turn')) await fly(record, () => stopTurn(record));
        return false;
      }
      return busy(background(record)) ? questions.ask(record) : fly(record, () => take(record));
    },
    observe: questions.review,
    state: record => questions.of(record)?.state || null,
    answer: questions.answer,
    close: questions.close,
  };
}

module.exports = { createModeChanges };
