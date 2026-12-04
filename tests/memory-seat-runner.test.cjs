const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const {
  createServiceRunner,
  withMemberPresence,
  COOLDOWN_MS,
  ESCALATING_COOLDOWN_MS,
  MAX_QUOTA_COOLDOWN_MS,
} = require('../electron/features/native-session/service-runner.cjs');

const MINUTE = 60_000;
const DEFAULT_CHAIN = [
  { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
  { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false },
  { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
];

function createFakeClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: ms => { current += ms; },
    set: value => { current = value; },
  };
}

function createFakeRuntimeProvider(behavior) {
  const calls = [];
  return {
    calls,
    create(spec, emit) {
      const record = { spec, sent: [], answers: [], interrupted: false, closed: 0, started: false };
      calls.push(record);
      return {
        async start(startSpec) {
          record.started = true;
          record.startSpec = startSpec;
          if (behavior.onStart) await behavior.onStart(record, emit);
        },
        async send(input) {
          record.sent.push(input);
          if (behavior.onSend) return await behavior.onSend(record, emit, input);
          if (behavior.requestPermission) {
            emit({ type: 'request.opened', payload: { requestId: 'req-1', kind: 'command' } });
          }
          if (behavior.observedModel !== undefined || behavior.routingEvent) {
            emit({
              type: 'routing.updated',
              payload: behavior.routingEvent || {
                declared: { model: spec.model, effort: spec.effort, fast: spec.fast },
                effective: { model: behavior.effectiveModel ?? spec.model, effort: spec.effort, fast: spec.fast },
                observed: { model: behavior.observedModel, effort: spec.effort, fast: spec.fast },
                reason: behavior.routingReason ?? null,
              },
            });
          }
          if (behavior.limitsEvent) emit({ type: 'limits.updated', payload: behavior.limitsEvent });
          if (behavior.errorEvent) emit({ type: 'error', payload: behavior.errorEvent });
          if (behavior.usage) emit({ type: 'usage.updated', payload: behavior.usage });
          if (behavior.text !== undefined) {
            emit({ type: 'item.upsert', itemId: 'msg-1', payload: { kind: 'agent-message', status: 'completed', content: { text: behavior.text } } });
          }
          if (behavior.turnCompleted !== false) {
            emit({
              type: 'turn.completed',
              payload: behavior.turnCompleted || { status: 'completed', durationMs: 42 },
            });
          }
          return { status: 'queued' };
        },
        async answer(requestId, decision) { record.answers.push({ requestId, decision }); },
        async interrupt() { record.interrupted = true; },
        async close() { record.closed += 1; },
      };
    },
  };
}

function makeRunner(overrides = {}) {
  const clock = overrides.clock || createFakeClock();
  const chain = overrides.chain || DEFAULT_CHAIN;
  const enabled = overrides.enabled !== false;
  const agyBackgroundDir = path.join(os.tmpdir(), 'agentrix-test-agy-bg');
  const providers = overrides.providers || {
    codex: createFakeRuntimeProvider({ text: 'codex ok', observedModel: 'gpt-6.2-sol', usage: { input: 100, cachedInput: 20, output: 30 } }),
    agy: createFakeRuntimeProvider({ text: 'agy ok', observedModel: 'gemini-4-neon', usage: { input: 90, cachedInput: 10, output: 25 } }),
    claude: createFakeRuntimeProvider({ text: 'claude ok', observedModel: 'claude-opus-5-5', usage: { input: 80, cachedInput: 0, output: 20, costUsdMicros: 1250 } }),
  };
  const runner = createServiceRunner({
    now: clock.now,
    routing: { memorySeat: () => ({ enabled, isDefault: true, chain }) },
    getSettings: () => ({ claudePath: 'api-then-terminal' }),
    getAccountState: agent => (agent === 'claude' ? { hasApiKey: true, loggedIn: true } : { loggedIn: true, billingPath: 'subscription' }),
    agyBackgroundDir,
    providers,
    ...overrides,
  });
  return { runner, clock, providers, agyBackgroundDir };
}

test('primary available uses primary with strict Codex read-only constraints, denies approvals, and closes immediately', async () => {
  const codex = createFakeRuntimeProvider({
    text: 'extracted memory facts',
    observedModel: 'gpt-6.2-sol',
    requestPermission: true,
    usage: { input: 120, cachedInput: 40, output: 35, costUsdMicros: 0 },
  });
  const agy = createFakeRuntimeProvider({ text: 'should not run', observedModel: 'gemini-4-neon' });
  const { runner } = makeRunner({ providers: { codex, agy } });

  const result = await runner.runMemoryCall({
    projectId: 'p1',
    cwd: path.join(os.tmpdir(), 'proj'),
    prompt: 'Summarize decisions',
    systemPrompt: 'Extract concise memory entries.',
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'extracted memory facts');
  assert.equal(codex.calls.length, 1);
  assert.equal(agy.calls.length, 0);
  const spec = codex.calls[0].spec;
  assert.equal(spec.owner, 'service');
  assert.equal(spec.ephemeral, true);
  assert.equal(spec.readOnly, true);
  assert.equal(spec.sandbox, 'read-only');
  assert.equal(spec.approvalPolicy, 'never');
  assert.equal(spec.autoReset, false);
  assert.equal(spec.allowAutoReset, false);
  assert.deepEqual(spec.tools, []);
  assert.equal(codex.calls[0].closed, 1);
  assert.deepEqual(codex.calls[0].answers, [{ requestId: 'req-1', decision: { decision: 'deny' } }]);

  assert.equal(result.receipt.seat, 'memory');
  assert.equal(result.receipt.status, 'succeeded');
  assert.equal(result.receipt.fallbackIndex, 0);
  assert.deepEqual(result.receipt.configuredPrimary, { model: 'gpt-6.2-sol', effort: 'medium', fast: false });
  assert.deepEqual(result.receipt.actual, {
    agent: 'codex',
    model: 'gpt-6.2-sol',
    observedModel: 'gpt-6.2-sol',
    modelSource: 'observed',
    effort: 'medium',
    fast: false,
    billingPath: 'subscription',
  });
  assert.equal(result.receipt.attempts.length, 1);
  assert.equal(result.receipt.attempts[0].outcome, 'succeeded');
  assert.deepEqual(result.receipt.usage, {
    inputTokens: 120,
    cachedTokens: 40,
    outputTokens: 35,
    reportedCostUsd: 0,
    durationMs: 42,
  });
});

test('pre-flight skips unavailable models without calling them and respects unrefreshed catalogs and agy quota groups', async () => {
  const clock = createFakeClock();
  const codex = createFakeRuntimeProvider({ text: 'codex', observedModel: 'gpt-6.2-sol' });
  const agy = createFakeRuntimeProvider({ text: 'agy ok', observedModel: 'gemini-4-neon' });
  const claude = createFakeRuntimeProvider({ text: 'claude ok', observedModel: 'claude-opus-5-5' });

  // Codex is too old; agy has unrefreshed catalog (must NOT skip!) and 3p quota exhausted (gemini is healthy, must NOT skip!).
  const { runner } = makeRunner({
    clock,
    providers: { codex, agy, claude },
    getInstallState: agent => (agent === 'codex' ? { installed: true, status: 'too_old' } : { installed: true, status: 'ok' }),
    getModelCatalog: agent => (agent === 'agy' ? { refreshedAt: null, models: [] } : null),
    getQuotaState: agent => (agent === 'agy' ? {
      limitsById: {
        '3p': { primary: { usedPercent: 100, resetsAtMs: clock.now() + 60 * MINUTE } },
        gemini: { primary: { usedPercent: 30, resetsAtMs: clock.now() + 60 * MINUTE } },
      },
    } : null),
  });

  const res1 = await runner.runMemoryCall({ projectId: 'p1', prompt: 'hello' });
  assert.equal(res1.ok, true);
  assert.equal(res1.text, 'agy ok');
  assert.equal(codex.calls.length, 0);
  assert.equal(agy.calls.length, 1);
  assert.equal(res1.receipt.fallbackIndex, 1);
  assert.equal(res1.receipt.attempts[0].outcome, 'skipped');
  assert.equal(res1.receipt.attempts[0].reason, 'not_installed');
  assert.equal(res1.receipt.attempts[0].detail, 'cli_too_old');
  assert.equal(res1.receipt.attempts[1].outcome, 'succeeded');

  // Once agy's catalog IS refreshed without gemini-4-neon, agy is skipped pre-flight and Claude runs.
  const { runner: runner2 } = makeRunner({
    clock,
    providers: { codex, agy, claude },
    getInstallState: agent => (agent === 'codex' ? { installed: false } : { installed: true }),
    getModelCatalog: agent => (agent === 'agy' ? { refreshedAt: clock.now() - 1000, models: [{ model: 'gemini-4-flash', listed: true }] } : null),
  });
  const res2 = await runner2.runMemoryCall({ projectId: 'p1', prompt: 'hello again' });
  assert.equal(res2.ok, true);
  assert.equal(res2.text, 'claude ok');
  assert.equal(res2.receipt.fallbackIndex, 2);
  assert.equal(res2.receipt.attempts[0].reason, 'not_installed');
  assert.equal(res2.receipt.attempts[1].reason, 'model_unavailable');
  assert.equal(res2.receipt.attempts[2].outcome, 'succeeded');
});

test('runtime failures classify into canonical reasons and immediately fall back with truthful attempt records', async () => {
  const codex = createFakeRuntimeProvider({
    turnCompleted: { status: 'failed', terminalReason: 'rateLimitExceeded', error: 'Codex rate limited' },
  });
  const agy = createFakeRuntimeProvider({
    onStart: () => { throw Object.assign(new Error('Please sign in'), { code: 'agy_auth_required' }); },
  });
  const claude = createFakeRuntimeProvider({
    text: 'claude rescue',
    observedModel: 'claude-opus-5-5',
    usage: { input: 50, cachedInput: 10, output: 15, costUsdMicros: 2500 },
  });
  const { runner } = makeRunner({ providers: { codex, agy, claude } });

  const result = await runner.runMemoryCall({ projectId: 'p1', prompt: 'extract memory' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'claude rescue');
  assert.equal(result.receipt.fallbackIndex, 2);
  assert.equal(result.receipt.actual.agent, 'claude');
  assert.equal(result.receipt.actual.billingPath, 'api');
  assert.equal(result.receipt.usage.reportedCostUsd, 0.0025);
  assert.deepEqual(
    result.receipt.attempts.map(a => ({ index: a.index, agent: a.agent, outcome: a.outcome, reason: a.reason })),
    [
      { index: 0, agent: 'codex', outcome: 'failed', reason: 'rate_limited' },
      { index: 1, agent: 'agy', outcome: 'failed', reason: 'not_logged_in' },
      { index: 2, agent: 'claude', outcome: 'succeeded', reason: null },
    ],
  );
  assert.equal(codex.calls[0].closed, 1);
  assert.equal(agy.calls[0].closed, 1);
  assert.equal(claude.calls[0].closed, 1);
});

test('all unavailable, disabled seat, or broken dependencies return skipped without ever throwing', async () => {
  // 1. Disabled seat
  const { runner: disabledRunner } = makeRunner({ enabled: false });
  const disabled = await disabledRunner.runMemoryCall({ projectId: 'p1', prompt: 'hello' });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(disabled.receipt.status, 'skipped');
  assert.equal(disabled.receipt.fallbackIndex, null);
  assert.equal(disabled.receipt.actual, null);

  // 2. All 3 skipped pre-flight
  const { runner: noneRunner } = makeRunner({ getInstallState: () => ({ installed: false }) });
  const none = await noneRunner.runMemoryCall({ projectId: 'p1', prompt: 'hello' });
  assert.equal(none.ok, false);
  assert.equal(none.skipped, true);
  assert.equal(none.reason, 'all_unavailable');
  assert.equal(none.receipt.status, 'skipped');
  assert.equal(none.receipt.attempts.length, 3);

  // 3. All 3 fail at runtime
  const failing = () => createFakeRuntimeProvider({
    onStart: () => { throw new Error('boom unexpected crash'); },
  });
  const { runner: crashRunner } = makeRunner({ providers: { codex: failing(), agy: failing(), claude: failing() } });
  const crashed = await crashRunner.runMemoryCall({ projectId: 'p1', prompt: 'hello' });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.skipped, true);
  assert.equal(crashed.reason, 'all_failed');
  assert.equal(crashed.receipt.status, 'failed');
  assert.equal(crashed.receipt.attempts.every(a => a.reason === 'launch_failed'), true);

  // 4. Routing itself throws synchronously
  const brokenRunner = createServiceRunner({
    routing: { memorySeat: () => { throw new Error('corrupt routing'); } },
  });
  const broken = await brokenRunner.runMemoryCall({ projectId: 'p1', prompt: 'hello' });
  assert.equal(broken.ok, false);
  assert.equal(broken.skipped, true);
  assert.equal(broken.reason, 'internal_error');
});

test('memory runner rejects silent model swaps, records unreported observed models, and honors cooldowns without a daily count', async () => {
  const clock = createFakeClock();
  let codexMode = 'swap';
  const codex = {
    calls: [],
    create(spec, emit) {
      const rec = { spec, closed: 0 };
      this.calls.push(rec);
      return {
        async start() {},
        async send() {
          if (codexMode === 'swap') {
            // Provider silently returns a cheaper model than requested.
            emit({
              type: 'routing.updated',
              payload: {
                declared: { model: spec.model, effort: spec.effort, fast: false },
                effective: { model: 'gpt-5-mini', effort: 'medium', fast: false },
                observed: { model: 'gpt-5-mini', effort: 'medium', fast: false },
                reason: null,
              },
            });
            emit({ type: 'item.upsert', itemId: 'm1', payload: { kind: 'agent-message', status: 'completed', content: { text: 'cheap reply' } } });
          } else {
            // Provider succeeds and does not report observedModel.
            emit({ type: 'item.upsert', itemId: 'm1', payload: { kind: 'agent-message', status: 'completed', content: { text: 'honest reply' } } });
          }
          emit({ type: 'turn.completed', payload: { status: 'completed', durationMs: 15 } });
          return { status: 'queued' };
        },
        async close() { rec.closed += 1; },
      };
    },
  };
  const agy = createFakeRuntimeProvider({ text: 'agy fallback without observed model' });
  const { runner } = makeRunner({ clock, providers: { codex, agy } });

  // Call 1: Codex silently swaps model -> rejected as model_unavailable -> agy succeeds without observedModel -> requested model, not observed.
  const r1 = await runner.runMemoryCall({ projectId: 'p1', prompt: 'turn 1' });
  assert.equal(r1.ok, true);
  assert.equal(r1.text, 'agy fallback without observed model');
  assert.equal(r1.receipt.fallbackIndex, 1);
  assert.equal(r1.receipt.attempts[0].outcome, 'failed');
  assert.equal(r1.receipt.attempts[0].reason, 'model_unavailable');
  assert.equal(r1.receipt.actual.model, 'gemini-4-neon');
  assert.deepEqual([r1.receipt.actual.observedModel, r1.receipt.actual.modelSource], ['gemini-4-neon', 'requested']);
  assert.equal(r1.receipt.attempts[1].modelSource, 'requested');

  // Call 2 (within 60 min model_unavailable cooldown): Codex skipped via cooldown; clearing cooldown retries primary immediately!
  clock.advance(10 * MINUTE);
  codexMode = 'unreported_ok';
  const r2Blocked = await runner.runMemoryCall({ projectId: 'p1', prompt: 'turn 2' });
  assert.equal(r2Blocked.ok, true);
  assert.equal(r2Blocked.receipt.fallbackIndex, 1);
  assert.equal(r2Blocked.receipt.attempts[0].outcome, 'skipped');
  assert.equal(r2Blocked.receipt.attempts[0].reason, 'cooldown');
  assert.equal(codex.calls.length, 1);

  // Call 3: no per-day count, so a third call in the same day still runs (on the fallback while Codex cools down).
  const r3 = await runner.runMemoryCall({ projectId: 'p1', prompt: 'turn 3' });
  assert.equal(r3.ok, true);
  assert.equal(r3.receipt.fallbackIndex, 1);

  // Clearing the codex cooldown -> next call starts from primary again and records the requested model as not observed.
  runner.clearCooldown({ agent: 'codex', reason: 'model_unavailable' });
  const r4 = await runner.runMemoryCall({ projectId: 'p1', prompt: 'turn 4' });
  assert.equal(r4.ok, true);
  assert.equal(r4.text, 'honest reply');
  assert.equal(r4.receipt.fallbackIndex, 0);
  assert.equal(r4.receipt.actual.agent, 'codex');
  assert.deepEqual([r4.receipt.actual.observedModel, r4.receipt.actual.modelSource], ['gpt-6.2-sol', 'requested']);
  assert.equal(codex.calls.length, 2);
});

test('cooldown ladders escalate 5 -> 15 -> 30 min, quota honors reset capped at 6h (or 30m default), and expiry retries primary', async () => {
  const clock = createFakeClock();
  let failKind = 'rate_limited';
  let quotaReset = null;
  let codexAttempts = 0;
  const codex = async () => {
    codexAttempts += 1;
    if (failKind === 'ok') return { ok: true, text: 'codex back', observedModel: 'gpt-6.2-sol' };
    return { ok: false, reason: failKind, resetsAtMs: quotaReset };
  };
  const agy = async () => ({ ok: true, text: 'agy', observedModel: 'gemini-4-neon' });
  const { runner } = makeRunner({ clock, providers: { codex, agy } });

  // Strike 1: rate_limited -> 5 min cooldown
  await runner.runMemoryCall({ projectId: 'p1', prompt: 's1' });
  assert.equal(codexAttempts, 1);
  clock.advance(4 * MINUTE);
  const stillCooled1 = await runner.runMemoryCall({ projectId: 'p1', prompt: 's1-cool' });
  assert.equal(stillCooled1.receipt.attempts[0].reason, 'cooldown');
  assert.equal(codexAttempts, 1);

  // Advance past 5 min -> Strike 2: rate_limited -> 15 min cooldown
  clock.advance(2 * MINUTE);
  await runner.runMemoryCall({ projectId: 'p1', prompt: 's2' });
  assert.equal(codexAttempts, 2);
  clock.advance(14 * MINUTE);
  assert.equal((await runner.runMemoryCall({ projectId: 'p1', prompt: 's2-cool' })).receipt.attempts[0].reason, 'cooldown');
  assert.equal(codexAttempts, 2);

  // Advance past 15 min -> Strike 3: rate_limited -> 30 min cooldown
  clock.advance(2 * MINUTE);
  await runner.runMemoryCall({ projectId: 'p1', prompt: 's3' });
  assert.equal(codexAttempts, 3);
  clock.advance(29 * MINUTE);
  assert.equal((await runner.runMemoryCall({ projectId: 'p1', prompt: 's3-cool' })).receipt.attempts[0].reason, 'cooldown');
  assert.equal(codexAttempts, 3);

  // After 30 min expires -> primary succeeds and resets strike ladder.
  clock.advance(2 * MINUTE);
  failKind = 'ok';
  const recovered = await runner.runMemoryCall({ projectId: 'p1', prompt: 'recover' });
  assert.equal(recovered.receipt.fallbackIndex, 0);
  assert.equal(codexAttempts, 4);

  // Quota exhausted without resetsAtMs -> 30 min cooldown.
  failKind = 'quota_exhausted';
  quotaReset = null;
  await runner.runMemoryCall({ projectId: 'p1', prompt: 'q-default' });
  assert.equal(runner.cooldowns().find(c => c.reason === 'quota_exhausted').until, clock.now() + COOLDOWN_MS.quota_exhausted);

  // Quota exhausted with official reset 10h ahead -> clamped to 6h max.
  runner.clearCooldown({ agent: 'codex' });
  quotaReset = clock.now() + 10 * 60 * MINUTE;
  await runner.runMemoryCall({ projectId: 'p1', prompt: 'q-cap' });
  assert.equal(runner.cooldowns().find(c => c.reason === 'quota_exhausted').until, clock.now() + MAX_QUOTA_COOLDOWN_MS);

  // Verify fixed constants match specification.
  assert.equal(COOLDOWN_MS.not_installed, 10 * MINUTE);
  assert.equal(COOLDOWN_MS.not_logged_in, 15 * MINUTE);
  assert.equal(COOLDOWN_MS.quota_exhausted, 30 * MINUTE);
  assert.equal(COOLDOWN_MS.model_unavailable, 60 * MINUTE);
  assert.deepEqual(ESCALATING_COOLDOWN_MS, [5 * MINUTE, 15 * MINUTE, 30 * MINUTE]);
});

test('agy uses isolated background dir and denies permissions; Claude follows claudePath setting and reports billingPath truthfully', async () => {
  const agySeen = [];
  const agy = createFakeRuntimeProvider({
    text: 'agy memory',
    observedModel: 'gemini-4-neon',
    requestPermission: true,
    onStart: rec => agySeen.push(rec.spec),
  });
  const agyDir = path.join(os.tmpdir(), 'isolated-agy-memory');
  const { runner: agyRunner } = makeRunner({
    chain: [{ agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false }],
    agyBackgroundDir: agyDir,
    providers: { agy },
  });
  const agyRes = await agyRunner.runMemoryCall({ projectId: 'p1', prompt: 'run agy' });
  assert.equal(agyRes.ok, true);
  assert.equal(agySeen[0].geminiDir, path.resolve(agyDir));
  assert.equal(agySeen[0].allowModelFallback, false);
  assert.equal(agySeen[0].decidePermission({ operation: 'command' }), 'service_read_only_denied');
  assert.deepEqual(agy.calls[0].answers, [{ requestId: 'req-1', decision: { decision: 'deny' } }]);

  // Claude with api-only, terminal-only, and api-then-terminal (no API key -> subscription)
  const claudeSeen = [];
  const claudeProvider = async ({ spec }) => {
    claudeSeen.push(spec);
    return { ok: true, text: `claude-${spec.billingPath}`, observedModel: 'claude-opus-5-5' };
  };
  const claudeChain = [{ agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false }];

  // terminal-only -> subscription with --no-session-persistence and --tools ""
  const { runner: subRunner } = makeRunner({
    chain: claudeChain,
    getSettings: () => ({ claudePath: 'terminal-only' }),
    getAccountState: () => ({ hasApiKey: true, loggedIn: true }),
    providers: { claude: claudeProvider },
  });
  const subRes = await subRunner.runMemoryCall({ projectId: 'p1', prompt: 'run claude sub' });
  assert.equal(subRes.ok, true);
  assert.equal(subRes.receipt.actual.billingPath, 'subscription');
  assert.equal(claudeSeen[0].persistSession, false);
  assert.equal(claudeSeen[0].noSessionPersistence, true);
  assert.deepEqual(claudeSeen[0].tools, []);
  assert.ok(claudeSeen[0].cliArgs.includes('--no-session-persistence'));
  assert.ok(claudeSeen[0].cliArgs.includes('--tools'));

  // api-only without key -> skipped as not_logged_in (never uses subscription!)
  const { runner: apiOnlyRunner } = makeRunner({
    chain: claudeChain,
    getSettings: () => ({ claudePath: 'api-only' }),
    getAccountState: () => ({ hasApiKey: false, loggedIn: true }),
    providers: { claude: claudeProvider },
  });
  const apiOnlyRes = await apiOnlyRunner.runMemoryCall({ projectId: 'p1', prompt: 'run claude api' });
  assert.equal(apiOnlyRes.ok, false);
  assert.equal(apiOnlyRes.skipped, true);
  assert.equal(apiOnlyRes.receipt.attempts[0].reason, 'not_logged_in');

  // api-then-terminal without key -> falls back to subscription and records billingPath='subscription'
  const { runner: hybridRunner } = makeRunner({
    chain: claudeChain,
    getSettings: () => ({ claudePath: 'api-then-terminal' }),
    getAccountState: () => ({ hasApiKey: false, loggedIn: true }),
    providers: { claude: claudeProvider },
  });
  const hybridRes = await hybridRunner.runMemoryCall({ projectId: 'p1', prompt: 'run claude hybrid' });
  assert.equal(hybridRes.ok, true);
  assert.equal(hybridRes.receipt.actual.billingPath, 'subscription');
});

test('timeout and external AbortSignal cancel promptly and close the runtime session', async () => {
  // 1. Timeout on primary interrupts/closes primary and falls back to secondary.
  const hangingCodex = createFakeRuntimeProvider({ turnCompleted: false });
  const fastAgy = createFakeRuntimeProvider({ text: 'fast fallback', observedModel: 'gemini-4-neon' });
  const { runner } = makeRunner({
    now: Date.now,
    providers: { codex: hangingCodex, agy: fastAgy },
  });
  const timedOut = await runner.runMemoryCall({ projectId: 'p1', prompt: 'slow', timeoutMs: 40 });
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.text, 'fast fallback');
  assert.equal(timedOut.receipt.fallbackIndex, 1);
  assert.equal(timedOut.receipt.attempts[0].outcome, 'failed');
  assert.equal(timedOut.receipt.attempts[0].reason, 'timeout');
  assert.equal(hangingCodex.calls[0].interrupted, true);
  assert.equal(hangingCodex.calls[0].closed, 1);

  // 2. External abort cancels mid-turn, closes runtime, does NOT fall back, and does NOT set cooldown.
  const hangingCodex2 = createFakeRuntimeProvider({ turnCompleted: false });
  const agy2 = createFakeRuntimeProvider({ text: 'must not run', observedModel: 'gemini-4-neon' });
  const { runner: abortRunner } = makeRunner({
    now: Date.now,
    providers: { codex: hangingCodex2, agy: agy2 },
  });
  const controller = new AbortController();
  const pending = abortRunner.runMemoryCall({ projectId: 'p1', prompt: 'cancel me', timeoutMs: 5000, signal: controller.signal });
  setTimeout(() => controller.abort(), 25);
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.skipped, true);
  assert.equal(aborted.reason, 'aborted');
  assert.equal(aborted.receipt.status, 'failed');
  assert.equal(hangingCodex2.calls[0].interrupted, true);
  assert.equal(hangingCodex2.calls[0].closed, 1);
  assert.equal(agy2.calls.length, 0);
  assert.deepEqual(abortRunner.cooldowns(), []);
});

test('headless helper derives dual billing, quota groups, aliases and transport specs from the CLI adapter registry', () => {
  const { buildProviderSpec, hasDualBilling, modelsMatch, quotaGroupFor } = require('../electron/features/native-session/headless-call.cjs');
  assert.equal(hasDualBilling('claude'), true);
  assert.equal(hasDualBilling('codex'), false);
  assert.equal(hasDualBilling('agy'), false);
  assert.equal(hasDualBilling('unknown'), false);

  assert.equal(quotaGroupFor('agy', 'gemini-4-neon'), 'gemini');
  assert.equal(quotaGroupFor('agy', 'agy:claude-opus-5-5'), '3p');
  assert.equal(quotaGroupFor('codex', 'gpt-6.2-sol'), null);
  assert.equal(quotaGroupFor('claude', 'claude-opus-5-5'), null);

  assert.equal(modelsMatch('opus', 'claude-opus-5-5'), true);
  assert.equal(modelsMatch('opus', 'gpt-5-mini'), false);

  const agyDir = path.join(os.tmpdir(), 'registry-dispatch-agy');
  const codexSpec = buildProviderSpec({
    candidate: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
    projectId: 'p1', cwd: os.tmpdir(), systemPrompt: '', billingPath: 'unknown', runtimeSessionId: 'r1',
  }, {});
  assert.equal(codexSpec.sandbox, 'read-only');
  assert.equal(codexSpec.approvalPolicy, 'never');
  assert.equal(codexSpec.allowAutoReset, false);

  const agySpec = buildProviderSpec({
    candidate: { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: true },
    projectId: 'p1', cwd: os.tmpdir(), systemPrompt: '', billingPath: 'unknown', runtimeSessionId: 'r2',
  }, { agyBackgroundDir: agyDir });
  assert.equal(agySpec.geminiDir, path.resolve(agyDir));
  assert.equal(agySpec.fast, false);
  assert.equal(agySpec.allowModelFallback, false);

  const claudeSpec = buildProviderSpec({
    candidate: { agent: 'claude', model: 'claude-opus-5-5', effort: 'low', fast: false },
    projectId: 'p1', cwd: os.tmpdir(), systemPrompt: 'Brief', billingPath: 'api', runtimeSessionId: 'r3',
  }, {});
  assert.equal(claudeSpec.billingPath, 'api');
  assert.ok(claudeSpec.cliArgs.includes('--bare'));
  assert.ok(claudeSpec.cliArgs.includes('--no-session-persistence'));
});
test('member presence uses local facts, shared cooldown recovery and an active run wins', async () => {
  const agent = 'codex', model = 'gpt-5.6', now = 1_700_000_000_000;
  let install, catalog, account, quota, calls = 0;
  const runner = createServiceRunner({ now: () => now, getInstallState: () => install, getModelCatalog: () => catalog,
    getAccountState: () => account, getQuotaState: () => quota, getMemorySeat: () => ({ chain: [{ agent, model }] }),
    caller: { async call() { calls++; return { ok: false, reason: 'launch_failed' }; } } });
  const check = options => runner.presence({ agent, model, ...options });
  assert.deepEqual(check(), { state: 'online' });
  assert.equal(check({ model: null }).reason, 'no_model');
  assert.equal(check({ ssh: true }).reason, 'ssh');
  assert.equal(check({ noLead: true }).reason, 'no_lead');
  install = { installed: false }; assert.equal(check().reason, 'not_installed');
  install = { installed: true, tooOld: true }; assert.equal(check().reason, 'cli_too_old');
  install = null;
  catalog = { models: [], refreshedAt: now }; assert.equal(check().reason, 'model_unavailable');
  catalog = null; account = { loggedIn: false }; assert.equal(check().reason, 'not_logged_in');
  account = null; quota = { exhausted: true, resetsAtMs: now + 5000 };
  assert.deepEqual(check(), { state: 'offline', reason: 'quota_exhausted', resetsAt: now + 5000 });
  assert.deepEqual(check({ running: true, ssh: true }), { state: 'online' });
  quota = null;
  assert.equal(calls, 0);
  await runner.runMemoryCall({ projectId: 'p', prompt: 'fixture' });
  assert.equal(check().reason, 'launch_cooldown');
  runner.clearCooldown({ agent });
  assert.deepEqual(check(), { state: 'online' });
  assert.equal(calls, 1);
  runner.observeRoleLaunch(agent, model, false);
  assert.equal(check().reason, 'launch_cooldown');
  runner.observeRoleLaunch(agent, model, true);
  assert.deepEqual(check(), { state: 'online' });
  const roles = [{ id: 'lead' }, { id: 'worker' }], seats = { lead: { model }, worker: { model } };
  const info = { lead: 'lead', roles, currentRoles: roles, effective: seats, current: seats };
  const sessions = new Map([['pane', { projectId: 'p', terminalId: 'pane', cliActive: true,
    calls: { calls: new Map([['run', { dispatch: true, seat: 'worker' }]]) } }]]);
  const decorated = withMemberPresence(info, { id: 'p', kind: 'ssh' }, 'pane', sessions, runner.presence);
  for (const list of [decorated.roles, decorated.currentRoles]) assert.deepEqual(list.map(role => role.presence.state), ['online', 'online']);
});

test('unverified agy end and error words alone do not mark a role offline', async () => {
  const [codex, agy, claude] = DEFAULT_CHAIN;
  const { runner } = makeRunner({ chain: [agy, codex, claude], providers: {
    agy: createFakeRuntimeProvider({ text: 'OK', turnCompleted: { status: 'unknown', terminalReason: 'end_turn' } }),
    codex: createFakeRuntimeProvider({ onStart: () => { throw new Error('please sign in'); } }),
    claude: createFakeRuntimeProvider({ text: 'confirmed', observedModel: claude.model }),
  } });
  const result = await runner.runMemoryCall({ projectId: 'p1', prompt: 'extract facts' });
  assert.equal(result.text, 'confirmed');
  assert.deepEqual(result.receipt.attempts.map(attempt => attempt.reason), ['unknown', 'not_logged_in', null]);
  assert.deepEqual(runner.cooldowns().map(entry => entry.agent), ['codex']);
  assert.equal(runner.presence(agy).state, 'online');
  assert.equal(runner.presence(codex).state, 'online');
});
