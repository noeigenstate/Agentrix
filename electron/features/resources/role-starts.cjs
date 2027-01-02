// A role's worker starts once the process budget (process-budget.cjs) has room for it. The role's helper (integration/dispatch.cjs) runs
// outside main and asks here over its control channel, before each worker it starts: the answer is the go-ahead. The hold ends with the
// worker: when main's own broker is done with it (releasesStart), or when the helper's channel closes. A closed channel is no answer: a
// Codex role's helper keeps waiting and asks again once Agentrix is back, saying since when it waits.
const os = require('node:os');
const { channel } = require('node:diagnostics_channel');
const { markStage } = require('../memory/stage-marks.cjs');

// The bound run of a control connection → what ends its hold.
const holds = new WeakMap();

function endHold(run, why) {
  const end = holds.get(run);
  holds.delete(run);
  end?.(why);
}

// Told by run id just before main lets a role begin. A role starts by main's word alone, so one this was never told of never began (room-host.cjs).
const roleBegins = channel('agentrix.role.begins');

// What the lead reads of a waiting role: that it waits, and that it needs no second start.
function waitingMessage({ reason, freePercent }) {
  const free = Number.isFinite(freePercent) ? `: ${Math.round(freePercent)} % ${reason === 'cpu' ? 'CPU' : 'memory'} free` : '';
  return `waiting for system resources${free}. The role starts by itself when there is room; do not start it again.`;
}

// What the record keeps of one ask (memory's STAGE_KINDS): when it was made, when it really began to wait, and its answer with the time each
// reason took. A helper that asks again after its channel broke says the same `since`, so that mark is one; each wait under it is its own.
function createWait(run, since, now) {
  const mark = fields => markStage(run.cwd, { subject: run.runId, ...fields }), spent = {};
  let reason = null, from = 0;
  const settle = at => { if (reason) spent[reason] = (spent[reason] ?? 0) + Math.max(0, at - from); };
  mark({ kind: 'room-asked', n: Math.trunc(since), at: Math.trunc(since) });
  return {
    turn(why, at) {
      if (!reason) mark({ kind: 'room-wait', n: at, at, code: why });
      settle(at);
      reason = why; from = at;
    },
    end(kind, code) {
      const at = now();
      settle(at);
      mark({ kind, n: at, at, code, ...(reason && { stats: spent }) });
    },
  };
}

function registerRoleStarts({ control, processBudget, now = Date.now }) {
  if (!processBudget) return () => {};
  // One place in the budget's queue for each waiting role.
  const places = new Set();

  // Roles that come back after a restart ask in any order. Room goes to the one of a kind that has waited longest, and the role whose
  // place came up takes over the other's place.
  function fill(place, release) {
    places.delete(place);
    let longest = place;
    for (const other of places) if (other.kind === place.kind && other.ask.since < longest.ask.since) longest = other;
    const { ask } = longest;
    longest.ask = place.ask;
    if (longest !== place && longest.why) place.ask.wait.turn(longest.why, now());
    ask.start(release);
  }
  function queue(kind, ask) {
    const controller = new AbortController(), { signal } = controller, place = { kind, ask, controller };
    places.add(place);
    const onReason = ({ why, at }) => { place.why = why; place.ask.wait.turn(why, at); };
    processBudget.acquire(kind, { signal, onReason, onWait: ({ reason, freePercent }) => place.ask.stream.emit({ type: 'resources.waiting',
      payload: { message: waitingMessage({ reason, freePercent }), reason, freePercent } }) }).then(release => {
      if (signal.aborted) release();
      else fill(place, release);
    }, error => {
      places.delete(place);
      // The budget closed because Agentrix quits: nothing starts from here, and the helper sees its channel close.
      if (error?.code !== 'interrupted') place.ask.start(() => {});
    });
  }

  return control.onRequest('resources.hold', async (run, payload, stream) => {
    // A role of an SSH project runs on its server.
    if (run.remote) return;
    const answered = Promise.withResolvers();
    let release = null;
    const ask = { stream, since: Number.isFinite(payload?.since) ? payload.since : now(),
      start(done) { roleBegins.publish(run.runId); release = done; ask.wait.end('room-granted'); answered.resolve(); } };
    endHold(run, 'asked-again');
    ask.wait = createWait(run, ask.since, now);
    holds.set(run, why => {
      if (!release) ask.wait.end('room-cancelled', why);
      for (const place of places) if (place.ask === ask) { places.delete(place); place.controller.abort(); }
      release?.();
      answered.resolve();
    });
    // The broker's own listener takes this place once it drives the worker.
    stream.onControl(async message => {
      if (message.type !== 'disconnect') throw new Error('control_unavailable');
      endHold(run, 'disconnected');
    });
    queue(run.agent, ask);
    await answered.promise;
  });
}

// Wraps a broker's request handler: its worker has exited, or never started, once the handler settles.
function releasesStart(handler) {
  return async (run, ...rest) => {
    roleBegins.publish(run.runId);
    try { return await handler(run, ...rest); }
    finally { endHold(run, 'ended'); }
  };
}

// Role CLIs give way to the owner's own programs. A process already gone or a system that refuses changes nothing.
function lowerPriority(pid, setPriority = os.setPriority) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
}

module.exports = { registerRoleStarts, releasesStart, lowerPriority };
