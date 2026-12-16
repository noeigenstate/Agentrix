import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthenticationError, InsufficientFundsError, RateLimitError } from '../src/core/errors.js';
import { createManualClock } from '../src/core/clock.js';
import { createWalEngine } from '../src/storage/walEngine.js';
import { createTokenService } from '../src/security/tokenService.js';
import { can } from '../src/security/rbac.js';
import { createRateLimiter } from '../src/security/rateLimiter.js';
import { createLedgerService } from '../src/billing/ledgerService.js';

const KEYS = { k1: 'k1-secret-0123456789' };

// Cleanups run newest first, so servers and engines close before their data folder is removed.
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronomesh-test-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { dataDir: path.join(root, 'data'), onClose: close => closers.push(close) };
}

async function setup(t) {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(1_700_000_000_000);
  const engine = createWalEngine({ dataDir, clock, fsync: false });
  const tokens = createTokenService({ engine, keys: KEYS, activeKid: 'k1', clock });
  const ledger = createLedgerService({ engine });
  await engine.open();
  onClose(() => engine.close());
  await ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  return { clock, tokens, ledger };
}

test('tokens verify until they expire', async t => {
  const { clock, tokens } = await setup(t);
  const issued = await tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner', ttlSec: 60 });
  assert.equal(issued.jti, 'tok-000001');
  assert.equal(tokens.verify(issued.token).tenantId, 'acme');
  clock.advance(60_000);
  assert.throws(() => tokens.verify(issued.token), e => e instanceof AuthenticationError && e.code === 'TOKEN_EXPIRED');
});

test('roles and rate limits follow the contract', () => {
  assert.equal(can('viewer', 'billing:read'), true);
  assert.equal(can('viewer', 'billing:write'), false);
  const limiter = createRateLimiter({ clock: createManualClock(0), limits: { api: { capacity: 1, refillPerSec: 4 } } });
  assert.deepEqual(limiter.consume('acme'), { limit: 1, remaining: 0, retryAfterMs: 0 });
  assert.throws(() => limiter.consume('acme'), e => e instanceof RateLimitError && e.details.retryAfterMs === 250);
});

test('the ledger tops up, holds and refuses overdrafts', async t => {
  const { ledger } = await setup(t);
  const tx = await ledger.topUp({ tenantId: 'acme', amountMicros: 5_000 });
  assert.equal(tx.txId, 'tx-000001');
  await ledger.createHold({ tenantId: 'acme', amountMicros: 3_000 });
  assert.deepEqual(ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 2_000, heldMicros: 3_000 });
  await assert.rejects(ledger.createHold({ tenantId: 'acme', amountMicros: 2_001 }), InsufficientFundsError);
  assert.equal(ledger.trialBalance().balanced, true);
});
