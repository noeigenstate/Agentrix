// Every chronomesh service for one data folder.
import path from 'node:path';
import { systemClock, systemTimers } from './core/clock.js';
import { ValidationError } from './core/errors.js';
import { createWalEngine } from './storage/walEngine.js';
import { createEventBus } from './events/eventBus.js';
import { createTokenService } from './security/tokenService.js';
import { DEFAULT_RATE_LIMITS, createRateLimiter } from './security/rateLimiter.js';
import { createLedgerService } from './billing/ledgerService.js';
import { createScheduler } from './dag/scheduler.js';
import { createLeaseManager } from './dag/leaseManager.js';
import { verifySystemIntegrity } from './ops/integrity.js';

export async function createChronoMeshApp({ dataDir, masterKeys, activeKid, clock = systemClock, timers = systemTimers, defaults = {} }) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw new ValidationError('dataDir must be a non-empty string', { details: { field: 'dataDir' } });
  }
  const {
    leaseTtlMs = 10000,
    maxConcurrentWorkers = 16,
    rateLimits = DEFAULT_RATE_LIMITS,
    repairTail = true,
    fsync = true,
  } = defaults ?? {};
  const resolvedDir = path.resolve(dataDir);
  const engine = createWalEngine({ dataDir: resolvedDir, clock, fsync });
  const tokens = createTokenService({ engine, keys: masterKeys, activeKid, clock });
  const ledger = createLedgerService({ engine });
  const scheduler = createScheduler({ engine });
  const leases = createLeaseManager({ engine, maxConcurrentWorkers, defaultLeaseTtlMs: leaseTtlMs });
  await engine.open({ repairTail });
  let events;
  let limiter;
  try {
    events = createEventBus(engine);
    limiter = createRateLimiter({ clock, limits: rateLimits });
  } catch (err) {
    await engine.close();
    throw err;
  }

  return {
    dataDir: resolvedDir,
    clock,
    timers,
    engine,
    events,
    tokens,
    ledger,
    scheduler,
    leases,
    limiter,
    authenticate: token => tokens.verify(token),
    workerClient(tenantId, { leaseTtlMs: clientTtlMs } = {}) {
      return {
        claim: async ({ workerId }) => leases.claim({ tenantId, workerId, leaseTtlMs: clientTtlMs }),
        heartbeat: async ({ leaseId, workerId, epoch }) => leases.heartbeat({ tenantId, leaseId, workerId, epoch }),
        complete: async ({ leaseId, workerId, epoch, output }) => leases.complete({ tenantId, leaseId, workerId, epoch, output }),
        fail: async ({ leaseId, workerId, epoch, error }) => leases.fail({ tenantId, leaseId, workerId, epoch, error }),
      };
    },
    verify: () => verifySystemIntegrity(engine.getState(), { lastLsn: engine.getLastLsn(), now: clock.now() }),
    compact: async () => engine.compact(),
    close: async () => engine.close(),
  };
}
