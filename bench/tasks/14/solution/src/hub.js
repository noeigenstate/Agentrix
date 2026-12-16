import { resolveClock } from './core/clock.js';
import { readOptions } from './core/config.js';
import { clone } from './core/copy.js';
import { fail } from './core/errors.js';
import { isCount, isFiniteJsonValue, isIdentifier, isPlainObject, isReason } from './core/validate.js';
import { countStates, createGuards, withAudit } from './delivery/queue.js';
import { runRound } from './delivery/schedule.js';
import { assertOpen, stopHub } from './delivery/stop.js';
import { acceptBatch } from './intake/accept.js';
import { planEvent } from './routing/plan.js';
import { createStore } from './store/commit.js';

const EVENT_FIELDS = ['id', 'type', 'key', 'payload'];
const FILTER_FIELDS = {
  id(value) {
    if (typeof value !== 'string') return false;
    const parts = value.split(':');
    return parts.length === 2 && parts.every(isIdentifier);
  },
  endpoint: isIdentifier,
  reason: (value) => typeof value === 'string' && isReason(value),
  from: isCount,
  until: isCount,
  quarantined: (value) => typeof value === 'boolean',
  offset: isCount,
  limit: (value) => Number.isInteger(value) && value >= 1 && value <= 50,
};

function readFilter(input, replay) {
  if (!isPlainObject(input)) fail('BAD_FILTER');
  const keys = Reflect.ownKeys(input);
  if (replay && (keys.includes('offset') || keys.includes('quarantined') || !keys.some((key) => key !== 'limit'))) fail('BAD_FILTER');
  const filter = { offset: 0, limit: 20 };
  for (const key of keys) {
    const value = input[key];
    if (!Object.hasOwn(FILTER_FIELDS, key) || !FILTER_FIELDS[key](value)) fail('BAD_FILTER');
    filter[key] = value;
  }
  if (filter.from !== undefined && filter.until !== undefined && filter.from >= filter.until) fail('BAD_FILTER');
  return filter;
}

function selectDead(jobs, { id, endpoint, reason, from, until, quarantined, offset, limit }) {
  const matches = jobs.filter((job) => job.status === 'failed'
    && (id === undefined || job.id === id)
    && (endpoint === undefined || job.endpoint === endpoint)
    && (reason === undefined || job.reason === reason)
    && (from === undefined || job.failedAt >= from)
    && (until === undefined || job.failedAt < until)
    && (quarantined === undefined || job.quarantined === quarantined));
  matches.sort((a, b) => a.failedAt - b.failedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { total: matches.length, items: matches.slice(offset, offset + limit) };
}

function publicRow(job, sending) {
  const { id, eventId, type, key, endpoint, body, status, attempts, dueAt, reason, failedAt } = job;
  return {
    id, eventId, type, key, endpoint, body: clone(body),
    status: sending ? 'sending' : status, attempts, dueAt: sending ? null : dueAt, reason, failedAt,
  };
}

async function replayJobs(hub, filter, now) {
  const { items } = selectDead(hub.state.jobs, filter);
  if (filter.id && !items.length) fail('NOT_DEAD');
  if (filter.id && items[0].quarantined) fail('QUARANTINED');
  const queued = [];
  const skipped = [];
  const tail = [];
  for (const job of items) {
    if (job.quarantined) {
      skipped.push(job.id);
      continue;
    }
    queued.push(job.id);
    tail.push({ ...job, status: 'pending', replays: job.replays + 1, attempts: 0, reason: null, failedAt: null, dueAt: now });
  }
  if (tail.length) {
    const moved = new Set(queued);
    const jobs = hub.state.jobs.filter((job) => !moved.has(job.id)).concat(tail);
    const next = withAudit(hub.state, jobs, now, 'replay', queued);
    await hub.store.commit(next);
    hub.state = next;
  }
  return { queued, skipped };
}

class Hub {
  constructor({ options, clock, store, state, send }) {
    this.options = options;
    this.clock = clock;
    this.store = store;
    this.state = state;
    this.send = send;
    this.commitTail = Promise.resolve();
    // Keep sending reservations separate from the pending rows on disk.
    this.active = new Map();
    this.guards = createGuards(options.endpoints);
    this.rounds = new Set();
    this.closed = false;
    this.stopAt = Infinity;
  }

  enqueueCommit(fn) {
    const pending = this.commitTail.then(() => fn(this.clock.now()));
    this.commitTail = pending.then(() => {}, () => {});
    return pending;
  }

  async accept(raw, headers) {
    assertOpen(this);
    return acceptBatch(this, raw, headers);
  }

  runDue(options) {
    return runRound(this, options);
  }

  close(graceMs = 1000) {
    return stopHub(this, graceMs);
  }

  async list() {
    return this.state.jobs.map((job) => publicRow(job, this.active.has(job.id)));
  }

  async stats() {
    return countStates(this.state.jobs, this.active);
  }

  async preview(event) {
    if (!isPlainObject(event) || Reflect.ownKeys(event).length !== EVENT_FIELDS.length
      || !EVENT_FIELDS.every((field) => Object.hasOwn(event, field))
      || !isIdentifier(event.id) || !isIdentifier(event.type) || !isIdentifier(event.key)
      || !isFiniteJsonValue(event.payload)) fail('BAD_INPUT');
    return planEvent(event, this.options.routes);
  }

  async dead(filter = {}) {
    const { total, items } = selectDead(this.state.jobs, readFilter(filter, false));
    return { total, items: items.map((job) => ({ ...publicRow(job, false), replays: job.replays, quarantined: job.quarantined })) };
  }

  async replay(filter) {
    assertOpen(this);
    const request = readFilter(filter, true);
    return this.enqueueCommit((now) => replayJobs(this, request, now));
  }

  async metrics() {
    const stats = countStates(this.state.jobs, this.active);
    const quarantined = this.state.jobs.filter((job) => job.status === 'failed' && job.quarantined).length;
    const endpoints = Array.from(this.guards.values(), (guard) => ({ ...guard }));
    return { stats, dead: stats.failed, quarantined, endpoints };
  }

  async audit() {
    return this.state.audit.map(({ seq, at, action, id }) => ({ seq, at, action, id }));
  }
}

export async function openHub(params) {
  const options = readOptions(params);
  const { dir, send } = params;
  const clock = resolveClock(params.clock);
  const store = createStore({ dir, writeBytes: options.writeBytes });
  const state = await store.load(options.endpoints, clock.now());
  return new Hub({ options, clock, store, state, send });
}
