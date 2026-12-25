// Gathers high-frequency native session events across panes over one frame (~16 ms) so concurrent streams send one
// batch per frame instead of one IPC per session. First event after a quiet spell, questions, approvals, turn ends,
// errors and session/input control events go out at once on `native:event`, after flushing earlier queued events so an
// urgent event never overtakes its own session's earlier ones.
const EVENT_BATCH_MS = 16;
const EVENT_QUIET_MS = 32;
const MAX_EVENT_BATCH = 256;
const IMMEDIATE_EVENTS = new Set([
  'request.opened', 'request.resolved', 'turn.completed', 'error',
  'switch.updated', 'mode.updated', 'path.changed',
  'session.state', 'turn.started', 'input.receipt', 'routing.updated',
]);

function isImmediateEvent(event) {
  if (IMMEDIATE_EVENTS.has(event?.type)) return true;
  if (event?.type !== 'item.upsert') return false;
  return event.payload?.kind === 'user-message' || event.payload?.content?.mentionsOwner === true;
}

function createEventBatcher({
  send, windowMs = EVENT_BATCH_MS, quietMs = EVENT_QUIET_MS, maxBatch = MAX_EVENT_BATCH, now = Date.now,
}) {
  let queue = [], timer = null, lastSentAt = -Infinity, closed = false;

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    lastSentAt = now();
    if (batch.length === 1) send('native:event', batch[0]);
    else send('native:events', batch);
  }

  function emit(event) {
    if (closed) return;
    if (isImmediateEvent(event)) {
      if (queue.length) flush();
      lastSentAt = now();
      send('native:event', event);
      return;
    }
    const at = now();
    if (!queue.length && at - lastSentAt >= quietMs) {
      lastSentAt = at;
      send('native:event', event);
      return;
    }
    queue.push(event);
    if (queue.length >= maxBatch) { flush(); return; }
    if (!timer) {
      timer = setTimeout(flush, windowMs);
      timer.unref?.();
    }
  }

  emit.flush = flush;
  emit.close = () => {
    closed = true;
    try { flush(); } catch { /* The window has gone, nobody is left to hear it: the rest of the closing goes on. */ }
  };
  return emit;
}

module.exports = { EVENT_BATCH_MS, EVENT_QUIET_MS, MAX_EVENT_BATCH, isImmediateEvent, createEventBatcher };
