import { fail } from '../core/errors.js';
import { verifySignature } from '../auth/signature.js';
import { createJob, planEvent } from '../routing/plan.js';
import { decodeBatch } from './decode.js';
import { assertFresh, isNonceTaken } from './identity.js';

const MAX_BYTES = 65536;

// Runs inside the commit queue, so the nonce and event ids are checked against the latest committed state.
async function commitBatch(hub, raw, grant, now) {
  const state = hub.state;
  if (isNonceTaken(state.nonces, grant.nonce, now)) fail('REPLAY');
  const events = decodeBatch(raw);
  assertFresh(events, state.jobs);
  const plans = events.map((event) => planEvent(event, hub.options.routes));
  if (plans.some((plan) => plan.length === 0)) fail('NO_ROUTE');
  const jobs = events.flatMap((event, i) => plans[i].map(({ endpoint, body }) => createJob(event, endpoint, body, now)));
  const audit = jobs.map((job, i) => ({ seq: state.nextAuditSeq + i, at: now, action: 'accepted', id: job.id }));
  const next = {
    ...state,
    jobs: [...state.jobs, ...jobs],
    nonces: [...state.nonces.filter((entry) => now <= entry.expiresAt), grant],
    audit: [...state.audit, ...audit],
    nextAuditSeq: state.nextAuditSeq + audit.length,
  };
  await hub.store.commit(next);
  hub.state = next;
  return { accepted: events.map((event) => event.id), queued: jobs.length };
}

export async function acceptBatch(hub, raw, headers) {
  if (hub.closed) fail('CLOSED');
  if (!Buffer.isBuffer(raw)) fail('BAD_INPUT');
  if (raw.length > MAX_BYTES) fail('TOO_LARGE');
  const now = hub.clock.now();
  const grant = verifySignature({ secret: hub.options.secret, raw, headers, now, equal: hub.options.equal });
  const bytes = Buffer.from(raw);
  return hub.enqueueCommit(() => commitBatch(hub, bytes, grant, now));
}
