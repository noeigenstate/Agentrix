// A role's worker starts once the process budget (process-budget.cjs) has room for it. The role's helper (integration/dispatch.cjs) runs
// outside main and asks here over its control channel, before each worker it starts: the answer is the go-ahead. The hold ends with the
// worker: when main's own broker is done with it (releasesStart), or when the helper's channel closes. A closed channel is no answer: a
// Codex role's helper keeps waiting and asks again once Agentrix is back, saying since when it waits.
const os = require('node:os');
const { channel } = require('node:diagnostics_channel');

// The bound run of a control connection → what ends its hold.
const holds = new WeakMap();

function endHold(run) {
  const end = holds.get(run);
  holds.delete(run);
  end?.();
}

// Told by run id just before main lets a role begin. A role starts by main's word alone, so one this was never told of never began (room-host.cjs).
const roleBegins = channel('agentrix.role.begins');

// What the lead reads of a waiting role: that it waits, and that it needs no second start.
function waitingMessage({ reason, freePercent }) {
  const free = Number.isFinite(freePercent) ? `: ${Math.round(freePercent)} % ${reason === 'cpu' ? 'CPU' : 'memory'} free` : '';
  return `waiting for system resources${free}. The role starts by itself when there is room; do not start it again.`;
}

function registerRoleStarts({ control, processBudget }) {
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
    ask.start(release);
  }
  function queue(kind, ask) {
    const controller = new AbortController(), { signal } = controller, place = { kind, ask, controller };
    places.add(place);
    processBudget.acquire(kind, { signal, onWait: ({ reason, freePercent }) => place.ask.stream.emit({ type: 'resources.waiting',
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
    const ask = { stream, since: Number.isFinite(payload?.since) ? payload.since : Date.now(),
      start(done) { roleBegins.publish(run.runId); release = done; answered.resolve(); } };
    endHold(run);
    holds.set(run, () => {
      for (const place of places) if (place.ask === ask) { places.delete(place); place.controller.abort(); }
      release?.();
      answered.resolve();
    });
    // The broker's own listener takes this place once it drives the worker.
    stream.onControl(async message => {
      if (message.type !== 'disconnect') throw new Error('control_unavailable');
      endHold(run);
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
    finally { endHold(run); }
  };
}

// Role CLIs give way to the owner's own programs. A process already gone or a system that refuses changes nothing.
function lowerPriority(pid, setPriority = os.setPriority) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
}

module.exports = { registerRoleStarts, releasesStart, lowerPriority };
