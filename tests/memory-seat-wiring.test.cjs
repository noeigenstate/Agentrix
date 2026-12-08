const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMemorySeat } = require('../electron/app/memory-seat.cjs');
const { agyProfileDir } = require('../electron/features/agy-acp/profile.cjs');

const MINUTE = 60_000;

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
let turnTier = null;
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
      hooks: threadParams.config?.['features.hooks'],
      dev: threadParams.config?.developer_instructions,
      speed: [threadParams.serviceTier, turnTier],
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
    if (mode === 'fast_only' && msg.params.serviceTier === 'ultrafast') {
      send({ id: msg.id, error: { code: -32602, message: 'Unsupported service tier' } });
      return;
    }
    const returnedModel = mode === 'swap' ? 'gpt-5-mini' : msg.params.model;
    send({ id: msg.id, result: { thread: { id: 'th-1' }, model: returnedModel, sandbox: { type: 'readOnly' }, approvalPolicy: 'never' } });
  } else if (msg.method === 'turn/start') {
    turnTier = msg.params.serviceTier;
    send({ id: msg.id, result: { turn: { id: 't1' } } });
    const mode = process.env.FAKE_CODEX_MODE || 'ok';
    if (mode === 'rate_limit') {
      send({ method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded', message: 'rate limited' } } } });
      return;
    }
    send({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't1', command: 'rm -rf /' } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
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
  let codexMode = 'ok';
  const seat1 = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: true,
        chain: [
          { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: 'ultrafast' },
          { agent: 'agy', model: 'gemini-4-neon', effort: 'medium', fast: false },
          { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', fast: false },
        ],
      }),
    }),
    resolveCodexExecutable: async () => fakeCodex,
    spawnProcess: nodeLauncher(fakeCodex),
    getEnv: () => ({ ...process.env, FAKE_CODEX_MODE: codexMode }),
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
  // Codex did not report a model on the answer: the requested one is recorded and marked as not observed.
  assert.deepEqual([codexRes.receipt.actual.observedModel, codexRes.receipt.actual.modelSource], ['gpt-6.2-sol', 'requested']);
  assert.equal(codexRes.receipt.usage.inputTokens, 42);
  assert.equal(codexRes.receipt.usage.cachedTokens, 5);
  assert.equal(codexRes.receipt.usage.outputTokens, 11);
  const codexEcho = JSON.parse(codexRes.text);
  assert.deepEqual(codexEcho.speed, ['ultrafast', 'ultrafast']);
  assert.equal(codexRes.receipt.configuredPrimary.fast, 'ultrafast');
  assert.equal(codexEcho.ephemeral, true);
  assert.equal(codexEcho.sandbox, 'read-only');
  assert.equal(codexEcho.approvalPolicy, 'never');
  assert.equal(codexEcho.mcpServers, undefined, 'no MCP server, and no host server to turn off');
  assert.equal(codexEcho.hooks, false, 'host hooks stay out (agent-projection)');
  assert.equal(codexEcho.dev, 'Only JSON');
  assert.deepEqual(codexEcho.approvalReply, { decision: 'decline' });
  codexMode = 'fast_only';
  const downgraded = await seat1.runMemoryCall({ projectId: 'p1', cwd: workDir, prompt: 'Extract more facts' });
  assert.equal(downgraded.ok, true);
  assert.deepEqual(JSON.parse(downgraded.text).speed, ['fast', 'fast']);
  assert.deepEqual([downgraded.receipt.configuredPrimary.fast, downgraded.receipt.actual.fast], ['ultrafast', true]);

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
  assert.equal(agySeen[0].geminiDir, agyProfileDir({ dataDir, projectId: 'p1' }));
  assert.notEqual(agySeen[0].geminiDir, path.join(os.homedir(), '.gemini'));
  assert.deepEqual(agySeen[0].mcpServers, []);
  assert.equal(agySeen[0].allowModelFallback, false);
  assert.equal(agySeen[0].decidePermission({ operation: 'read' }), 'service_read_only_denied');
  assert.equal(agySeen[0]._meta?.antigravity?.systemPrompt?.append, 'System guidance');

  // 3. Claude asks through the Agent SDK with no tools, MCP, settings files or saved session. A saved key is the API path
  // (bare mode, the saved key in place of any inherited one); without one Claude Code's own sign-in is used.
  let saved = true;
  const sdkCalls = [];
  const sdk = { query: ({ prompt, options }) => {
    sdkCalls.push({ prompt, options });
    return (async function* () {
      yield { type: 'system', subtype: 'init' };
      yield { type: 'result', subtype: 'success', is_error: false, result: `reply to ${prompt}`, duration_ms: 17, total_cost_usd: 0.0012,
        usage: { input_tokens: 33, cache_read_input_tokens: 4, output_tokens: 9 }, modelUsage: { [options.model]: { inputTokens: 33, outputTokens: 9 } } };
    })();
  } };
  const seat3 = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({
        enabled: true,
        isDefault: false,
        chain: [{ agent: 'claude', model: 'claude-opus-5-5', effort: 'low', fast: false }],
      }),
    }),
    getClaudeRuntime: () => ({
      credentials: { status: () => ({ saved }), read: () => (saved ? 'sk-ant-api03-test-fixture-key-1234567890' : null) },
      facts: () => [],
    }),
    loadClaudeSdk: async () => sdk,
    resolveClaudeExecutable: async () => fakeClaude,
    getEnv: () => ({ PATH: process.env.PATH, ...(saved && { ANTHROPIC_API_KEY: 'sk-ant-env-should-be-replaced' }), AGENTRIX_BOOTSTRAP: '/tmp/boot.json' }),
  });

  const apiRes = await seat3.runMemoryCall({ projectId: 'p1', cwd: workDir, prompt: 'Say OK', systemPrompt: 'Brief' });
  assert.equal(apiRes.ok, true);
  assert.equal(apiRes.text, 'reply to Say OK');
  assert.equal(apiRes.receipt.actual.billingPath, 'api');
  assert.equal(apiRes.receipt.actual.observedModel, 'claude-opus-5-5');
  assert.equal(apiRes.receipt.usage.reportedCostUsd, 0.0012);
  const api = sdkCalls[0].options;
  assert.equal(api.pathToClaudeCodeExecutable, fakeClaude);
  assert.equal(api.env.ANTHROPIC_API_KEY, 'sk-ant-api03-test-fixture-key-1234567890');
  assert.equal(api.env.AGENTRIX_BOOTSTRAP, undefined);
  assert.equal(api.systemPrompt, 'Brief');
  assert.equal(api.effort, 'low');
  assert.deepEqual([api.tools, api.mcpServers, api.settingSources, api.strictMcpConfig, api.persistSession, api.permissionMode, api.maxTurns],
    [[], {}, [], true, false, 'plan', 1]);
  assert.deepEqual(api.extraArgs, { 'disable-slash-commands': null, bare: null });

  saved = false;
  const subRes = await seat3.runMemoryCall({ projectId: 'p1', cwd: workDir, prompt: 'Sub OK', systemPrompt: 'Brief' });
  assert.equal(subRes.ok, true);
  assert.equal(subRes.receipt.actual.billingPath, 'subscription');
  assert.equal(subRes.receipt.usage.reportedCostUsd, null);
  const sub = sdkCalls[1].options;
  assert.equal(sub.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(sub.env.AGENTRIX_BOOTSTRAP, undefined);
  assert.deepEqual(sub.extraArgs, { 'disable-slash-commands': null });
  assert.deepEqual([sub.tools, sub.persistSession], [[], false]);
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

test('the seat keeps no per-day count: retired limit files go on start and calls past the old caps still run', async t => {
  const dataDir = makeTempDir(t);
  const retired = ['memory-seat-usage.json', 'memory-seat-limits.json'].map(name => path.join(dataDir, name));
  fs.writeFileSync(retired[0], JSON.stringify({ version: 1, date: '2026-12-02', global: 30, projects: { p1: 10 } }));
  fs.writeFileSync(retired[1], JSON.stringify({ version: 1, project: 0, global: 0 }));
  let launched = 0;
  const seat = createMemorySeat({
    dataDir,
    getRouting: () => ({
      memorySeat: () => ({ enabled: true, isDefault: true, chain: [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', fast: false }] }),
    }),
    providers: {
      codex: async () => { launched++; return { ok: true, text: 'ok', observedModel: 'gpt-6.2-sol' }; },
    },
  });

  assert.deepEqual(retired.filter(file => fs.existsSync(file)), []);
  assert.equal(Object.hasOwn(seat, 'getDailyUsage'), false);
  for (let i = 0; i < 31; i++) assert.equal((await seat.runMemoryCall({ projectId: 'p1', prompt: String(i) })).ok, true);
  assert.equal(launched, 31);
});

test('all four recovery events clear their matching cooldowns', async t => {
  const dataDir = makeTempDir(t);
  const nowMs = 1_700_000_000_000;
  let codexFailure = { ok: false, reason: 'not_installed' };
  let agyFailure = { ok: false, reason: 'model_unavailable' };
  let claudeApiFailure = { ok: false, reason: 'not_logged_in' };
  let claudeSubFailure = { ok: false, reason: 'quota_exhausted' };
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
    getClaudeRuntime: () => fakeClaudeRuntime,
    getProjectAccounts: () => ({ snapshot: () => projectAccountsSnap }),
    readSubscriptionLimits: () => subscriptionLimitsSnap,
    providers: {
      codex: async () => codexFailure,
      agy: async () => agyFailure,
      claude: async ({ spec }) => (spec.billingPath === 'api' ? claudeApiFailure : claudeSubFailure),
    },
  });
  seat.observeClaudeRuntime(fakeClaudeRuntime);

  // Seed cooldowns: codex=not_installed, agy=model_unavailable, claude(api)=not_logged_in
  await seat.runMemoryCall({ projectId: 'p1', prompt: 'seed-1' });
  // Seed claude(subscription)=quota_exhausted: without a saved key Claude Code's own sign-in is used
  fakeClaudeRuntime.saved = false;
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
  // The new key works, so the later seeding run that reaches Claude is answered on the API path.
  claudeApiFailure = { ok: true, text: 'ok', observedModel: 'claude-opus-5-5' };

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
    getClaudeRuntime: () => ({ credentials: { status: () => ({ saved: true }) }, facts: () => [] }),
    getProjectAccounts: () => ({ snapshot: () => ({ agy: agySnap }) }),
    providers: {
      agy: async () => ({ ok: true, text: 'agy', observedModel: 'gemini-4-neon' }),
      codex: async () => ({ ok: false, reason: 'quota_exhausted' }),
      claude: async () => ({ ok: false, reason: 'quota_exhausted' }),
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
