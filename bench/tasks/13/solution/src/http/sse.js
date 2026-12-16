// Server-sent event streams with Last-Event-ID replay.
import { systemTimers } from '../core/clock.js';
import { ValidationError } from '../core/errors.js';

const EVENT_ID_PATTERN = /^(0|[1-9]\d*)$/;
const REPLAY_PAGE = 1000;

export function parseLastEventId(headerValue, queryValue) {
  const raw = headerValue !== undefined ? headerValue : queryValue;
  if (raw === undefined || raw === null) return null;
  const value = typeof raw === 'string' && EVENT_ID_PATTERN.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value)) {
    throw new ValidationError('lastEventId must be a non-negative integer', {
      code: 'INVALID_LAST_EVENT_ID',
      details: { field: 'lastEventId' },
    });
  }
  return value;
}

export function formatSseEvent(event) {
  return `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createSseHub({ eventBus, timers = systemTimers, heartbeatMs = 15000 }) {
  const connections = new Set();

  function open(res, { tenantId, runId = null, lastEventId = null, headers = {} }) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...headers,
    });
    res.write(': connected\n\n');
    const conn = { res, lastSentId: lastEventId ?? 0, buffer: [], live: false, timer: null, unsubscribe: null, closed: false };
    const wanted = event => event.tenantId === tenantId && (runId === null || event.runId === runId);
    const send = event => {
      if (conn.closed || event.eventId <= conn.lastSentId || !wanted(event)) return;
      conn.lastSentId = event.eventId;
      res.write(formatSseEvent(event));
    };
    conn.cleanup = () => {
      if (conn.closed) return;
      conn.closed = true;
      connections.delete(conn);
      conn.unsubscribe?.();
      if (conn.timer !== null) timers.clearTimeout(conn.timer);
      conn.timer = null;
    };
    connections.add(conn);
    res.on('close', conn.cleanup);
    conn.unsubscribe = eventBus.subscribe({ tenantId, runId }, event => (conn.live ? send(event) : conn.buffer.push(event)));
    if (lastEventId !== null) replay(conn, { tenantId, runId, afterEventId: lastEventId }, send);
    for (const event of conn.buffer) send(event);
    conn.buffer = [];
    conn.live = true;
    const ping = () => {
      if (conn.closed) return;
      res.write(': ping\n\n');
      conn.timer = timers.setTimeout(ping, heartbeatMs);
    };
    if (!conn.closed) conn.timer = timers.setTimeout(ping, heartbeatMs);
  }

  function replay(conn, { tenantId, runId, afterEventId }, send) {
    let after = afterEventId;
    for (;;) {
      const page = eventBus.list({ tenantId, runId, afterEventId: after, limit: REPLAY_PAGE });
      for (const event of page) send(event);
      if (page.length < REPLAY_PAGE || conn.closed) return;
      after = page[page.length - 1].eventId;
    }
  }

  function close() {
    for (const conn of [...connections]) {
      conn.cleanup();
      conn.res.end();
    }
  }

  return { open, close, size: () => connections.size };
}
