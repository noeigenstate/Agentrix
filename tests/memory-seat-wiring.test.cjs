const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_PROJECT_DAILY_LIMIT,
  DEFAULT_GLOBAL_DAILY_LIMIT,
  createDailyLimitStore,
  createMemorySeat,
} = require('../electron/app/memory-seat.cjs');
const { UNREPORTED_MODEL } = require('../electron/features/native-session/service-runner.cjs');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function makeTempDir(t, prefix = 'agentrix-mem-seat-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeScript(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, { mode: 0o700 });
  return file;
}

const FAKE_CODEX_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let threadParams = null;
let approvalReply = null;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    approvalReply = msg.result ?? msg.error ?? null;
    send({ method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: JSON.stringify({
      ephemeral: threadParams.ephemeral,
      sandbox: threadParams.sandbox,
      approvalPolicy: threadParams.approvalPolicy,
      mcpServers: threadParams.config?.mcp_servers,
      dev: threadParams.config?.developer_instructions,
      approvalReply,
    }) } } });
    send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 42, cachedInputTokens: 5, outputTokens: 11 } } } });
    send({ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } });
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'fake-codex', version: '0.200.0' } } });
  } else if (msg.method === 'thread/start') {
    threadParams = msg.params;
    const mode = process.env.FAKE_CODEX_MODE || 'ok';
    const returnedModel = mode === 'swap' ? 'gpt-5-mini' : msg.params.model;
    send({ id: msg.id, result: { thread: { id: 'th-1' }, model: returnedModel, sandbox: { type: 'readOnly' }, approvalPolicy: 'never' } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 't1' } } });
    const mode = process.env.FAKE_CODEX_MODE || 'ok';
    if (mode === 'rate_limit') {
      send({ method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded', message: 'rate limited' } } } });
      return;
    }
    send({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't1', command: 'rm -rf /' } });
  }
});
`;

const FAKE_CLAUDE_SCRIPT = `
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  if (process.env.FAKE_CLAUDE_FAIL) {
    process.stderr.write(process.env.FAKE_CLAUDE_FAIL);
    process.exit(1);
  }
  const modelIdx = args.indexOf('--model');
  const requested = modelIdx >= 0 ? args[modelIdx + 1] : 'claude-opus-5-5';
  const payload = {
    type: 'result',
    is_error: false,
    result: JSON.stringify({
      args,
      stdin,
      hasApiKey: !!process.env.ANTHROPIC_API_KEY,
      hasBootstrap: !!process.env.AGENTRIX_BOOTSTRAP,
    }),
    usage: { input_tokens: 33, cache_read_input_tokens: 4, output_tokens: 9 },
    total_cost_usd: 0.0012,
    duration_ms: 17,
    modelUsage: { [requested]: { inputTokens: 33, outputTokens: 9 } },
  };
  process.stdout.write(JSON.stringify(payload) + '\\n');
});
`;

function nodeLauncher(scriptPath, originalSpawn = require('node:child_process').spawn) {
  return (file, args, options) => {
    if (file === scriptPath) return originalSpawn(process.execPath, [scriptPath, ...args], options);
    return originalSpawn(file, args, options);
  };
}

test('wired memory seat follows seat order across real Codex, agy, Claude API and Claude subscription runners', async t => {
  const dataDir = makeTempDir(t);
  const workDir = makeTempDir(t, 'agentrix-mem-work-');
  const fakeCodex = writeFakeScript(dataDir, 'fake-codex.cjs', FAKE_CODEX_SCRIPT);
  const fakeClaude = writeFakeScript(dataDir, 'fake-claude.cjs', FAKE_CLAUDE_SCRIPT);

  // 1. Primary Codex succeeds via real stdio app-server JSON-RPC, enforces read-only, denies approvals.
  const seat1 = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: true,
        chain: [
          { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
          { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false },
          { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
        ],
      }),
    }),
    resolveCodexExecutable: async () => fakeCodex,
    spawnProcess: nodeLauncher(fakeCodex),
    getEnv: () => ({ ...process.env, FAKE_CODEX_MODE: 'ok' }),
  });

  const codexRes = await seat1.runMemoryCall({
    projectId: 'p1',
    cwd: workDir,
    prompt: 'Extract facts',
    systemPrompt: 'Only JSON',
  });
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.receipt.fallbackIndex, 0);
  assert.equal(codexRes.receipt.actual.agent, 'codex');
  assert.equal(codexRes.receipt.actual.observedModel, UNREPORTED_MODEL);
  assert.equal(codexRes.receipt.usage.inputTokens, 42);
  assert.equal(codexRes.receipt.usage.cachedTokens, 5);
  assert.equal(codexRes.receipt.usage.outputTokens, 11);
  const codexEcho = JSON.parse(codexRes.text);
  assert.equal(codexEcho.ephemeral, true);
  assert.equal(codexEcho.sandbox, 'read-only');
  assert.equal(codexEcho.approvalPolicy, 'never');
  assert.deepEqual(codexEcho.mcpServers, {});
  assert.equal(codexEcho.dev, 'Only JSON');
  assert.deepEqual(codexEcho.approvalReply, { decision: 'decline' });

  // 2. Codex silently swaps model -> rejected -> falls back to agy with isolated background dir and denied permissions.
  const agySeen = [];
  const seat2 = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: false,
        chain: [
          { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
          { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false },
        ],
      }),
    }),
    resolveCodexExecutable: async () => fakeCodex,
    spawnProcess: nodeLauncher(fakeCodex),
    getEnv: () => ({ ...process.env, FAKE_CODEX_MODE: 'swap' }),
    loadAgyRuntime: () => () => ({
      create(spec, emit) {
        agySeen.push(spec);
        return {
          async start() {},
          async send() {
            emit({ type: 'routing.updated', payload: { observed: { model: 'gemini-4-neon' }, effective: { model: 'gemini-4-neon' } } });
            emit({ type: 'item.upsert', itemId: 'a1', payload: { kind: 'agent-message', content: { text: 'agy reply' } } });
            emit({ type: 'turn.completed', payload: { status: 'completed', durationMs: 20 } });
            return { status: 'queued' };
          },
          async close() {},
        };
      },
    }),
  });

  const agyRes = await seat2.runMemoryCall({
    projectId: 'p1',
    cwd: workDir,
    prompt: 'Hello agy',
    systemPrompt: 'System guidance',
  });
  assert.equal(agyRes.ok, true);
  assert.equal(agyRes.text, 'agy reply');
  assert.equal(agyRes.receipt.fallbackIndex, 1);
  assert.equal(agyRes.receipt.attempts[0].reason, 'model_unavailable');
  assert.equal(agyRes.receipt.actual.observedModel, 'gemini-4-neon');
  assert.equal(agySeen[0].geminiDir, path.resolve(dataDir, 'agy', 'memory-service'));
  assert.notEqual(agySeen[0].geminiDir, path.join(os.homedir(), '.gemini'));
  assert.deepEqual(agySeen[0].mcpServers, []);
  assert.equal(agySeen[0].allowModelFallback, false);
  assert.equal(agySeen[0].decidePermission({ operation: 'read' }), 'service_read_only_denied');
  assert.equal(agySeen[0]._meta?.antigravity?.systemPrompt?.append, 'System guidance');

  // 3. Claude API path uses --bare + ANTHROPIC_API_KEY + tool-free read-only flags; subscription strips ANTHROPIC_API_KEY and omits --bare.
  let claudePath = 'api-only';
  const seat3 = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: false,
        chain: [{ agent: 'claude', model: 'claude-opus-5-5', effort: 'low', fast: false }],
      }),
    }),
    getNativeSessions: () => ({ getSettings: () => ({ claudePath }) }),
    getClaudeRuntime: () => ({
      credentials: { status: () => ({ saved: true }), read: () => 'sk-ant-api03-test-fixture-key-1234567890' },
      facts: () => [],
    }),
    resolveClaudeExecutable: async () => fakeClaude,
    spawnProcess: nodeLauncher(fakeClaude),
    getEnv: () => ({ ...process.env, ANTHROPIC_API_KEY: 'sk-ant-env-should-be-scrubbed', AGENTRIX_BOOTSTRAP: '/tmp/boot.json' }),
  });

  const apiRes = await seat3.runMemoryCall({ projectId: 'p1', cwd: workDir, prompt: 'Say OK', systemPrompt: 'Brief' });
  assert.equal(apiRes.ok, true);
  assert.equal(apiRes.receipt.actual.billingPath, 'api');
  assert.equal(apiRes.receipt.actual.observedModel, 'claude-opus-5-5');
  assert.equal(apiRes.receipt.usage.reportedCostUsd, 0.0012);
  const apiEcho = JSON.parse(apiRes.text);
  assert.equal(apiEcho.stdin, 'Say OK');
  assert.equal(apiEcho.hasApiKey, true);
  assert.equal(apiEcho.hasBootstrap, false);
  assert.ok(apiEcho.args.includes('--bare'));
  assert.ok(apiEcho.args.includes('--no-session-persistence'));
  assert.ok(apiEcho.args.includes('--tools'));
  assert.ok(apiEcho.args.includes('--strict-mcp-config'));
  assert.ok(apiEcho.args.includes('--permission-prompts'));

  claudePath = 'terminal-only';
  const subRes = await seat3.runMemoryCall({ projectId: 'p1', cwd: workDir, prompt: 'Sub OK', systemPrompt: 'Brief' });
  assert.equal(subRes.ok, true);
  assert.equal(subRes.receipt.actual.billingPath, 'subscription');
  assert.equal(subRes.receipt.usage.reportedCostUsd, null);
  const subEcho = JSON.parse(subRes.text);
  assert.equal(subEcho.stdin, 'Sub OK');
  assert.equal(subEcho.hasApiKey, false);
  assert.equal(subEcho.hasBootstrap, false);
  assert.ok(!subEcho.args.includes('--bare'));
  assert.ok(subEcho.args.includes('--no-session-persistence'));
  assert.ok(subEcho.args.includes('--tools'));
});

test('unknown install, account, quota and unrefreshed catalog states never skip candidates', async t => {
  const dataDir = makeTempDir(t);
  let calls = 0;
  const seat = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({ enabled: true, isDefault: true, chain: [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false }] }),
      modelCatalog: { timestamps: () => ({ codex: null }), rows: () => [] },
    }),
    getAgents: () => ({ getState: () => ({}) }),
    getProjectAccounts: () => ({ snapshot: () => ({}) }),
    readSubscriptionLimits: () => ({}),
    providers: {
      codex: async () => { calls++; return { ok: true, text: 'OK', observedModel: 'gpt-6.2-sol' }; },
    },
  });

  const res = await seat.runMemoryCall({ projectId: 'p1', prompt: 'ping' });
  assert.equal(res.ok, true);
  assert.equal(calls, 1);
});

test('daily limit store defaults to 10/project and 30/global, persists edits, rolls over by day, and rebuilds corrupt files', async t => {
  const dataDir = makeTempDir(t);
  let nowMs = new Date(2026, 11, 2, 10, 0, 0).getTime();
  const store = createDailyLimitStore({ dataDir, now: () => nowMs });

  assert.deepEqual(store.getLimits(), { project: DEFAULT_PROJECT_DAILY_LIMIT, global: DEFAULT_GLOBAL_DAILY_LIMIT });
  assert.equal(DEFAULT_PROJECT_DAILY_LIMIT, 10);
  assert.equal(DEFAULT_GLOBAL_DAILY_LIMIT, 30);

  // Editable & persisted across instances
  assert.deepEqual(store.setLimits({ project: 2, global: 3 }), { project: 2, global: 3 });
  assert.throws(() => store.setLimits({ project: -1 }), /invalid_daily_limits/);
  const reloaded = createDailyLimitStore({ dataDir, now: () => nowMs });
  assert.deepEqual(reloaded.getLimits(), { project: 2, global: 3 });

  // Only real launched calls consume counts; preflight-skipped calls do NOT consume.
  let codexInstalled = false;
  let launched = 0;
  const seat = createMemorySeat({
    dataDir,
    now: () => nowMs,
    getRouting: () => ({
      memorySeat: () => ({ enabled: true, isDefault: true, chain: [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false }] }),
    }),
    getInstallState: () => ({ installed: codexInstalled }),
    providers: {
      codex: async () => { launched++; return { ok: true, text: 'ok', observedModel: 'gpt-6.2-sol' }; },
    },
  });

  const skipped = await seat.runMemoryCall({ projectId: 'p1', prompt: 'not installed yet' });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.reason, 'all_unavailable');
  assert.equal(seat.getDailyUsage('p1').project, 0);
  assert.equal(seat.getDailyUsage('p1').global, 0);

  codexInstalled = true;
  assert.equal((await seat.runMemoryCall({ projectId: 'p1', prompt: '1' })).ok, true);
  assert.equal((await seat.runMemoryCall({ projectId: 'p1', prompt: '2' })).ok, true);
  // Project limit (2) reached for p1
  const p1Capped = await seat.runMemoryCall({ projectId: 'p1', prompt: '3' });
  assert.equal(p1Capped.ok, false);
  assert.equal(p1Capped.reason, 'daily_limit_reached');
  assert.equal(launched, 2);

  // Another project p2 can still use global slot 3/3, then global limit blocks p2 & p3
  assert.equal((await seat.runMemoryCall({ projectId: 'p2', prompt: '1' })).ok, true);
  const globalCapped = await seat.runMemoryCall({ projectId: 'p3', prompt: '1' });
  assert.equal(globalCapped.ok, false);
  assert.equal(globalCapped.reason, 'daily_limit_reached');
  assert.equal(launched, 3);

  // Next calendar day resets counts to 0
  nowMs += DAY;
  assert.equal(seat.getDailyUsage('p1').project, 0);
  assert.equal(seat.getDailyUsage('p1').global, 0);
  assert.equal((await seat.runMemoryCall({ projectId: 'p1', prompt: 'day2' })).ok, true);
  assert.equal(seat.getDailyUsage('p1').project, 1);
  assert.equal(seat.getDailyUsage('p1').global, 1);

  // Corrupt usage file is treated as 0 and atomically rebuilt on disk
  fs.writeFileSync(store.usageFile, '{broken-json', 'utf8');
  const afterCorrupt = seat.getDailyUsage('p1');
  assert.equal(afterCorrupt.project, 0);
  assert.equal(afterCorrupt.global, 0);
  const rebuilt = JSON.parse(fs.readFileSync(store.usageFile, 'utf8'));
  assert.equal(rebuilt.version, 1);
  assert.equal(rebuilt.global, 0);
  assert.deepEqual(rebuilt.projects, {});
});

test('all four recovery events clear their matching cooldowns', async t => {
  const dataDir = makeTempDir(t);
  const nowMs = 1_700_000_000_000;
  let codexFailure = { ok: false, reason: 'not_installed' };
  let agyFailure = { ok: false, reason: 'model_unavailable' };
  let claudeApiFailure = { ok: false, reason: 'not_logged_in' };
  let claudeSubFailure = { ok: false, reason: 'quota_exhausted' };
  let claudePath = 'api-only';
  const listeners = new Set();
  const fakeClaudeRuntime = {
    saved: true,
    limited: false,
    credentials: {
      status: () => ({ saved: fakeClaudeRuntime.saved }),
      save: () => { fakeClaudeRuntime.saved = true; for (const fn of listeners) fn(); return { saved: true }; },
    },
    facts: () => (fakeClaudeRuntime.limited ? [{ name: 'limit', reason: 'credits_exhausted' }] : []),
    onAvailabilityChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  let projectAccountsSnap = {};
  let subscriptionLimitsSnap = {};

  const seat = createMemorySeat({
    dataDir,
    now: () => nowMs,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: true,
        chain: [
          { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
          { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false },
          { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
        ],
      }),
    }),
    getNativeSessions: () => ({ getSettings: () => ({ claudePath }) }),
    getClaudeRuntime: () => fakeClaudeRuntime,
    getProjectAccounts: () => ({ snapshot: () => projectAccountsSnap }),
    readSubscriptionLimits: () => subscriptionLimitsSnap,
    providers: {
      codex: async () => codexFailure,
      agy: async () => agyFailure,
      claudeApi: async () => claudeApiFailure,
      claudeSubscription: async () => claudeSubFailure,
    },
  });
  seat.observeClaudeRuntime(fakeClaudeRuntime);

  // Seed cooldowns: codex=not_installed, agy=model_unavailable, claude(api)=not_logged_in
  await seat.runMemoryCall({ projectId: 'p1', prompt: 'seed-1' });
  // Seed claude(subscription)=quota_exhausted
  claudePath = 'terminal-only';
  await seat.runMemoryCall({ projectId: 'p1', prompt: 'seed-2' });

  const reasons = () => seat.cooldowns().map(c => `${c.agent}:${c.billingPath || '-'}:${c.reason}`).sort();
  assert.deepEqual(reasons(), [
    'agy:-:model_unavailable',
    'claude:api:not_logged_in',
    'claude:subscription:quota_exhausted',
    'codex:-:not_installed',
  ]);

  // 1. CLI reinstalled -> clears codex not_installed only
  seat.observeAgentsState({ codex: { installed: false } });
  assert.ok(reasons().includes('codex:-:not_installed'));
  seat.observeAgentsState({ codex: { installed: true, version: '0.200.0' } });
  assert.ok(!reasons().includes('codex:-:not_installed'));
  assert.equal(reasons().length, 3);

  // 2a. API key saved -> clears claude:api:not_logged_in
  fakeClaudeRuntime.credentials.save('sk-ant-api03-new-key-1234567890123456');
  assert.ok(!reasons().includes('claude:api:not_logged_in'));
  assert.equal(reasons().length, 2);

  // 2b. Login succeeded (for codex) -> clears codex not_logged_in
  codexFailure = { ok: false, reason: 'not_logged_in' };
  await seat.runMemoryCall({ projectId: 'p1', prompt: 'seed-codex-auth' });
  assert.ok(reasons().includes('codex:-:not_logged_in'));
  projectAccountsSnap = { codex: { connection: { kind: 'subscription', observedAt: nowMs + 100 } } };
  seat.observeUsageSnapshot('p1');
  assert.ok(!reasons().includes('codex:-:not_logged_in'));

  // 3. Model catalog refreshed -> clears agy:model_unavailable
  seat.observeCatalog({ agy: nowMs + 500 });
  assert.ok(!reasons().includes('agy:-:model_unavailable'));

  // 4. Quota recovered -> clears claude:subscription:quota_exhausted
  subscriptionLimitsSnap = {
    claude: { state: 'ready', observedAtMs: nowMs + 1000, limitsById: { claude: { primary: { usedPercent: 25, resetsAtMs: nowMs + 60 * MINUTE } } } },
  };
  // The shell hands every window message to the seat; only a usage change reads the snapshot.
  seat.observeWindowMessage('agents:changed', { projectId: 'p1' });
  assert.ok(reasons().includes('claude:subscription:quota_exhausted'));
  seat.observeWindowMessage('agents:usage-changed', { projectId: 'p1' });
  assert.deepEqual(reasons(), []);
});

test('native turn recovery clears API auth and quota only for API-native adapters and auth_required skips preflight', async t => {
  const dataDir = makeTempDir(t);
  const nowMs = 1_700_000_000_000;
  let agySnap = { reason: 'auth_required' };
  const seat = createMemorySeat({
    dataDir,
    now: () => nowMs,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: false,
        chain: [
          { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false },
          { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false },
          { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
        ],
      }),
    }),
    getNativeSessions: () => ({ getSettings: () => ({ claudePath: 'api-only' }) }),
    getClaudeRuntime: () => ({ credentials: { status: () => ({ saved: true }) }, facts: () => [] }),
    getProjectAccounts: () => ({ snapshot: () => ({ agy: agySnap }) }),
    providers: {
      agy: async () => ({ ok: true, text: 'agy', observedModel: 'gemini-4-neon' }),
      codex: async () => ({ ok: false, reason: 'quota_exhausted' }),
      claudeApi: async () => ({ ok: false, reason: 'quota_exhausted' }),
    },
  });

  const res = await seat.runMemoryCall({ projectId: 'p1', prompt: 'check' });
  assert.equal(res.receipt.attempts[0].outcome, 'skipped');
  assert.equal(res.receipt.attempts[0].reason, 'not_logged_in');
  const keys = () => seat.cooldowns().map(c => `${c.agent}:${c.billingPath || '-'}:${c.reason}`).sort();
  assert.deepEqual(keys(), ['claude:api:quota_exhausted', 'codex:-:quota_exhausted']);

  seat.observeNativeEvent({ provider: 'codex', type: 'turn.completed', payload: { status: 'completed' } });
  assert.deepEqual(keys(), ['claude:api:quota_exhausted', 'codex:-:quota_exhausted']);

  seat.observeNativeEvent({ provider: 'claude', type: 'turn.completed', payload: { status: 'completed' } });
  assert.deepEqual(keys(), ['codex:-:quota_exhausted']);
});
