import { fail } from '../core/errors.js';
import { verifySignature } from '../auth/signature.js';
import { assertOpen } from '../delivery/stop.js';
import { planEvent } from '../routing/plan.js';
import { decodeEvents } from './decode.js';
import { assertFresh, readEvent } from './identity.js';

const MAX_BYTES = 65536;

export async function acceptBatch(hub, raw, headers) {
  assertOpen(hub);
  if (!Buffer.isBuffer(raw)) fail('BAD_INPUT');
  if (raw.length > MAX_BYTES) fail('TOO_LARGE');
  const now = hub.clock.now();
  verifySignature({ secret: hub.options.secret, raw, headers, now });
  const events = decodeEvents(raw).map(readEvent);
  const base = hub.state;
  assertFresh(events, base.jobs);
  const jobs = events.flatMap((event) => planEvent(event, hub.options.routes, now));
  const next = { ...base, jobs: [...base.jobs, ...jobs] };
  await hub.store.write(next);
  hub.state = next;
  return { accepted: events.map((event) => event.id), queued: jobs.length };
}
