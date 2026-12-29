const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { historyDirectory } = require('../electron/features/agy-acp/history.cjs');
const { supportedExecutable } = require('../electron/features/agy-acp/locator.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');
const { WorkspaceStore, cleanSettings } = require('../electron/state.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { temporary, recordEvents, recordSession, fakeProcess } = require('./helpers/agy-runtime.cjs');

const agy = 'agy', neon = 'gemini-4-neon', flash = 'gemini-3.8-flash';
const modelIds = [neon, 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', flash,
  'agy:claude-opus-5-5', 'agy:claude-sonnet-5-5', 'agy:gpt-oss-120b-medium'];
const sessionId = '670f1895-da18-4940-b596-4e80e0c3c387';
const done = events => events.wait(event => event.type === 'turn.completed');
const approval = events => events.wait(event => event.type === 'request.opened');
const send = (runtime, text) => runtime.send({ clientMessageId: randomUUID(), text });

async function fixture(t, options = {}) {
  const cwd = await temporary(t), geminiDir = path.join(cwd, 'private-profile'), trace = path.join(cwd, 'protocol.jsonl');
  const { scenario = 'owner', ...injected } = options;
  const factory = createAgyRuntime({ resolveExecutable: () => 'fake-agy', spawnProcess: fakeProcess(trace, scenario), ...injected });
  const spec = { owner: 'gui', agent: agy, projectId: 'project', terminalId: 'terminal', runtimeSessionId: randomUUID(),
    cwd, geminiDir, model: flash, effort: 'low' };
  const events = recordEvents();
  const log = async () => (await fs.promises.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { spec, events, factory, log };
}

test('agy owner uses its isolated test profile and reports the effective model, context and turn usage', { timeout: 10000 }, async t => {
  const { spec, events, factory, log } = await fixture(t);
  const adapter = adapterOf(agy);
  const context = adapter.nativePolicy.ownerContext({ context: 'Use the project routing guide.',
    roleServer: { command: 'node', args: ['role-tools'], env: { EXAMPLE: 'yes' } } }, adapter);
  const runtime = factory.create({ ...spec, ...context }, events.emit);
  try {
    assert.deepEqual(await runtime.start(), { providerSessionId: sessionId });
    assert.equal(runtime.modelOptions().effort, 'low');
    const finished = done(events);
    await send(runtime, 'OK');
    assert.equal((await finished).payload.tokens.output, 66);
    const usage = createNativeUsage(agy);
    events.all.forEach(event => usage.apply(event));
    assert.partialDeepStrictEqual(usage.snapshot(), { provider: 'Google Antigravity', model: flash,
      context: { used: 10220, window: 1048576 }, round: { input: 20250, cached: 15976, output: 66 } });
    assert.ok(events.all.every(event => event.provider === agy && event.transport === 'agy-acp'));
    const rows = await log(), launch = rows[0].launch, open = rows.find(row => row.method === 'session/new');
    assert.deepEqual([launch.acp, launch.flag, launch.autoUpdate], ['acp', '--gemini-dir', 'true']);
    assert.equal(fs.realpathSync.native(launch.profile), fs.realpathSync.native(spec.geminiDir));
    assert.deepEqual(open.params._meta, context._meta);
    assert.deepEqual(open.params.mcpServers, context.mcpServers);
  } finally { await runtime.close(); }
});

test('agy owner history filters every page by cwd and replays messages without starting a turn', { timeout: 10000 }, async t => {
  const { spec, events, factory, log } = await fixture(t);
  assert.equal(historyDirectory('/C:/Project', 'win32'), 'C:/Project');
  assert.equal(historyDirectory('C:/Project', 'win32'), 'C:/Project');
  assert.equal(historyDirectory('relative', 'win32'), null);
  assert.deepEqual(await factory.history(spec), [{ id: sessionId, title: 'Previous session', at: Date.parse('2026-11-26T16:36:09Z') }]);
  await recordSession(spec.geminiDir, sessionId);
  const runtime = factory.create({ ...spec, providerSessionId: sessionId, _meta: { antigravity: { systemPrompt: { append: 'Original note' } } } }, events.emit);
  try {
    await runtime.resume();
    const messages = runtime.snapshot().events.filter(event => event.type === 'item.upsert');
    assert.deepEqual(messages.map(event => [event.payload.kind, event.payload.content.text, event.replay]),
      [['user-message', 'Previous question', true], ['agent-message', 'Previous answer', true]]);
    assert.ok(events.all.filter(event => event.type.startsWith('item.')).every(event => event.replay));
    assert.ok(!events.all.some(event => event.type.startsWith('turn.')));
    const rows = await log(), applied = rows.filter(row => row.method === 'session/set_config_option').map(row => [row.params.configId, row.params.value]);
    assert.deepEqual(applied, [['model', flash], ['thought_level', 'low']]);
    assert.equal(rows.filter(row => row.method === 'session/load').length, 1);
    assert.ok(!rows.some(row => row.method === 'session/prompt' || row.method === 'session/resume'));
  } finally { await runtime.close(); }
});

test('agy owner models change on the same session and restore from the workspace setting', { timeout: 10000 }, async t => {
  const { spec, events, factory, log } = await fixture(t);
  const file = path.join(spec.cwd, 'workspace.json'), store = new WorkspaceStore(file);
  const { project } = store.add(spec.cwd);
  const id = project.id, settings = { get: () => ({ claudePath: 'terminal-only' }) };
  const restore = () => store.findTerminal(id).record.restore;
  const router = createRouter({ settings, agy: factory, claude: { usage: { summary: () => ({}) } }, emit: events.emit,
    resolveSpec: () => ({ ...spec, terminalId: id, projectId: id, ...(restore()?.nativeModelOptions || {}), providerSessionId: restore()?.threadId }),
    saveSession: (_, saved) => store.setRestore(id, { agent: saved.agent, threadId: saved.providerSessionId, nativeTransport: 'agy-acp' }),
    saveModelOptions: (_, nativeModelOptions) => store.setRestore(id, { nativeModelOptions }) });
  try {
    const { runtimeSessionId } = await router.start(id, { agent: agy });
    const changed = await router.applyRouting(id, { model: neon, effort: 'xhigh' });
    assert.partialDeepStrictEqual(changed, { model: neon, effort: 'xhigh' });
    assert.deepEqual(changed.models.map(option => option.value), modelIds);
    assert.ok(changed.efforts.some(option => option.value === 'xhigh'));
    await assert.rejects(router.applyRouting(id, { model: 'gemini-unknown', effort: 'low' }), { code: 'agy_invalid_model' });
    assert.equal(router.snapshot(id).runtimeSessionId, runtimeSessionId);
    assert.partialDeepStrictEqual(restore(), { agent: agy, nativeTransport: 'agy-acp', threadId: sessionId,
      nativeModelOptions: { model: neon, effort: 'xhigh' } });
    store.flushRestore();
    assert.deepEqual(new WorkspaceStore(file).findTerminal(id).record.restore.nativeModelOptions, { model: neon, effort: 'xhigh' });
    await router.stop(id, runtimeSessionId);
    const next = await router.start(id, { agent: agy, resume: true });
    const rows = await log(), loadIndex = rows.findLastIndex(row => row.method === 'session/load');
    const applied = rows.slice(loadIndex + 1).filter(row => row.method === 'session/set_config_option').map(row => [row.params.configId, row.params.value]);
    assert.deepEqual(applied, [['thought_level', 'xhigh']], 'the resumed session skips unchanged model and applies only the differing effort');
    const routing = router.snapshot(id).events.findLast(event => event.type === 'routing.updated')?.payload;
    assert.deepEqual(routing?.effective, { model: neon, effort: 'xhigh', fast: false }, 'the resumed session starts on the restored choice');
    await router.stop(id, next.runtimeSessionId);
    store.removeTerminal(id);
    const reopened = new WorkspaceStore(file).findTerminal(id);
    assert.equal(reopened.record.restore.threadId, undefined);
    assert.deepEqual(reopened.project.quotaAgents, [agy]);
  } finally { await router.close(); }
});

test('an existing agy lead choice remains effective without appearing in the model dropdown', { timeout: 10000 }, async t => {
  const { spec, factory, events } = await fixture(t);
  const savedModel = 'gemini-pro-orchestrator-neon';
  const runtime = factory.create({ ...spec, model: savedModel, effort: 'default' }, events.emit);
  try {
    await runtime.start();
    assert.deepEqual(runtime.modelOptions().models.map(option => option.value), modelIds);
    assert.equal(runtime.modelOptions().model, savedModel);
    await runtime.applyRouting({ model: 'gemini-pro-orchestrator-argon', effort: 'default' });
    assert.equal(runtime.modelOptions().model, 'gemini-pro-orchestrator-argon');
  } finally { await runtime.close(); }
});

test('agy full answers automatically and ask waits for the owner through allow, deny and interrupt', { timeout: 15000 }, async t => {
  const { spec, events, factory, log } = await fixture(t);
  for (const permissions of ['full', 'ask']) {
    const runtime = factory.create({ ...spec, permissions }, events.emit);
    try {
      await runtime.start();
      const opened = permissions === 'ask' && approval(events);
      let finished = done(events);
      await send(runtime, 'ALLOW');
      if (opened) {
        const { requestId } = (await opened).payload;
        assert.equal(runtime.snapshot().state, 'waiting');
        await assert.rejects(runtime.setModelOptions({ model: neon }), { code: 'agy_session_busy' });
        runtime.answer(requestId, { decision: 'allow' });
      }
      assert.partialDeepStrictEqual((await finished).payload, { status: 'completed', terminalReason: 'end_turn' });
      if (!opened) {
        assert.ok(!events.all.some(event => event.type === 'request.opened'));
        continue;
      }
      const deny = approval(events);
      finished = done(events);
      await send(runtime, 'DENY');
      runtime.answer((await deny).payload.requestId, { decision: 'deny' });
      await finished;
      const pending = approval(events);
      finished = done(events);
      await send(runtime, 'CANCEL');
      const { requestId } = (await pending).payload;
      await runtime.interrupt();
      assert.equal((await finished).payload.status, 'interrupted');
      assert.throws(() => runtime.answer(requestId, { decision: 'allow' }), { code: 'request_expired' });
      finished = done(events);
      await send(runtime, 'OK');
      assert.partialDeepStrictEqual((await finished).payload, { status: 'completed', terminalReason: 'end_turn' });
    } finally { await runtime.close(); }
  }
  const wire = await log();
  assert.deepEqual(wire.flatMap(row => row.result?.outcome?.optionId ?? []), ['permit-once', 'permit-once', 'reject-once']);
  assert.equal(wire.filter(row => row.method === 'session/cancel').length, 1);
});

test('agy applies the changed lead model and effort before a queued turn starts', { timeout: 10000 }, async t => {
  const { spec, events, factory, log } = await fixture(t);
  const runtime = factory.create({ ...spec, permissions: 'ask' }, events.emit);
  try {
    await runtime.start();
    const opened = approval(events);
    await send(runtime, 'ALLOW');
    const { requestId } = (await opened).payload;
    await runtime.applyRouting({ model: flash, effort: 'low' });
    assert.equal(runtime.snapshot().state, 'waiting');
    const draft = await send(runtime, 'keep this'), stopped = done(events);
    const first = runtime.applyRouting({ model: 'gemini-4-carbon', effort: 'high' });
    assert.throws(() => runtime.answer(requestId, { decision: 'allow' }), { code: 'request_expired' });
    const nextId = randomUUID(), second = events.wait(event => event.type === 'turn.started' && event.payload.clientMessageId === nextId);
    assert.equal((await runtime.send({ clientMessageId: nextId, text: 'OK' })).status, 'queued');
    const changed = runtime.applyRouting({ model: neon, effort: 'xhigh' });
    assert.equal((await stopped).payload.status, 'interrupted');
    const [, latest] = await Promise.all([first, changed]);
    assert.partialDeepStrictEqual(latest, { model: neon, effort: 'xhigh' });
    const { turnId } = await second;
    const finished = event => event.type === 'turn.completed' && event.turnId === turnId;
    assert.partialDeepStrictEqual((events.all.find(finished) ?? await events.wait(finished)).payload, { status: 'completed', terminalReason: 'end_turn' });
    const told = events.all.filter(event => event.type === 'input.receipt' && event.payload.clientMessageId === draft.clientMessageId);
    assert.deepEqual(told.map(event => event.payload.status), ['queued', 'delivered', 'consumed'], 'the message that waited goes out once');
    const methods = (await log()).filter(row => ['session/cancel', 'session/set_config_option', 'session/prompt'].includes(row.method));
    assert.deepEqual(methods.slice(-6).map(row => row.params.value ?? row.params.prompt?.[0].text ?? row.method), ['ALLOW', 'session/cancel', neon, 'xhigh', 'keep this', 'OK']);
  } finally { await runtime.close(); }
});

test('an owner stop empties the agy queue and gives each message back, while keepQueue runs the next one', { timeout: 15000 }, async t => {
  const { spec, events, factory } = await fixture(t);
  const load = require('./helpers/hook-harness.cjs').rendererLoader({ './i18n': { t: text => text, currentLanguage: () => 'zh' }, './feed-parts': {} }, /^\.\.?\//);
  const { nativePending, nativeEntries } = load('src/features/native-session/native-entries.ts'), { fromSnapshot } = load('src/features/native-session/native-model.ts');
  const message = { text: 'OK', images: ['data:image/png;base64,AQID'] };
  const router = createRouter({ agy: factory, claude: {}, settings: { get: () => ({}) }, resolveSpec: () => ({ ...spec, permissions: 'ask' }),
    emit: events.emit });
  const id = spec.terminalId, started = clientMessageId => events.all.some(event => event.type === 'turn.started' && event.payload.clientMessageId === clientMessageId);
  try {
    const { runtimeSessionId } = await router.start(id, { agent: agy });
    const queueBehindApproval = async () => {
      const opened = approval(events), next = randomUUID();
      await router.send(id, runtimeSessionId, { clientMessageId: randomUUID(), text: 'CANCEL' });
      await opened;
      assert.equal((await router.send(id, runtimeSessionId, { clientMessageId: next, ...message }, 'owner')).status, 'queued');
      return next;
    };
    const kept = await queueBehindApproval();
    const keptStarted = events.wait(event => event.type === 'turn.started' && event.payload.clientMessageId === kept);
    await router.interrupt(id, runtimeSessionId, { keepQueue: true });
    const { turnId } = await keptStarted;
    const keptDone = event => event.type === 'turn.completed' && event.turnId === turnId;
    assert.equal((events.all.find(keptDone) ?? await events.wait(keptDone)).payload.status, 'completed');

    const dropped = await queueBehindApproval(), stopped = done(events);
    const idle = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
    await router.interrupt(id, runtimeSessionId);
    assert.ok(events.all.some(event => event.type === 'input.receipt' && event.payload.clientMessageId === dropped && event.payload.status === 'rejected'));
    assert.equal((await stopped).payload.status, 'interrupted');
    await idle;
    assert.equal(started(dropped), false, 'a plain stop never runs the message it gave back');
    const before = fromSnapshot(router.snapshot(id)), local = [{ id: dropped, ...message, at: 1 }];
    for (const sent of [[], local]) assert.deepEqual(nativePending(before, sent).prompts.map(p => [p.id, p.text, p.images]), [[dropped, message.text, message.images]]);
    const resent = done(events);
    await router.send(id, runtimeSessionId, { clientMessageId: randomUUID(), ...message }, 'owner');
    await resent;
    const after = fromSnapshot(router.snapshot(id));
    for (const sent of [[], local]) assert.deepEqual(nativePending(after, sent).prompts, [], 'resend retires the old card even after remounting');
    assert.deepEqual(nativeEntries(after).flatMap(entry => entry.images ?? []), [...message.images, ...message.images], 'both the kept turn and the resend remain');
  } finally { await router.close(); }
});

test('agy startup explains missing installation, old version and missing login', { timeout: 10000 }, async t => {
  const messages = { agy_cli_required: /未找到/, agy_cli_outdated: /版本过低/, agy_auth_required: /先登录/ };
  const options = { agy_cli_required: { resolveExecutable: () => null }, agy_cli_outdated: {
    resolveExecutable: env => supportedExecutable(env, () => ({ file: 'fake-agy', version: '1.5.17' })),
  }, agy_auth_required: { scenario: 'auth' } };
  for (const [code, injected] of Object.entries(options)) {
    const { spec, factory } = await fixture(t, injected);
    const router = createRouter({ agy: factory, claude: {}, settings: { get: () => ({}) }, resolveSpec: () => spec,
      emit() { } });
    try {
      await assert.rejects(router.start(spec.terminalId, { agent: agy }), error => error.code === code && messages[code].test(error.message));
    } finally { await router.close(); }
  }
});

test('agy permissions default to full and agree with renderer settings', async t => {
  const { AGY_PERMISSIONS } = require('../electron/agy-permissions.mjs');
  const { AGY_PERMISSIONS: shared, isAgyPermissions } = require('../src/shared/agy-permissions.ts');
  assert.deepEqual(shared, AGY_PERMISSIONS);
  for (const choice of shared) {
    assert.equal(isAgyPermissions(choice), true);
    assert.equal(cleanSettings({ agyPermissions: choice }).agyPermissions, choice);
  }
  assert.equal(isAgyPermissions('config'), false);
  assert.equal(cleanSettings({ agyPermissions: 'config' }).agyPermissions, 'full');
  const file = path.join(await temporary(t), 'workspace.json'), store = new WorkspaceStore(file);
  assert.equal(store.settings.agyPermissions, 'full');
  const handlers = new Map();
  registerWorkspaceIpc({ handle: (name, handler) => handlers.set(name, handler), updateStoreSettings: patch => store.updateSettings(patch),
    getSettings: () => store.settings, chooseVoiceModel() {}, broadcast() {} });
  assert.throws(() => handlers.get('workspace:settings')({ agyPermissions: 'config' }), /无效的 Antigravity/);
  handlers.get('workspace:settings')({ agyPermissions: 'ask' });
  assert.equal(new WorkspaceStore(file).settings.agyPermissions, 'ask');
});

test('agy replay buffers multi-chunk messages and publishes each item once on finish', () => {
  const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
  const published = [];
  const events = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => published.push(event), () => 100);
  const replay = turnItems(events, 'turn-1', true);
  for (const piece of ['[Agentrix] ', 'CI watch ', '2a8b84f']) replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: piece } });
  for (const piece of ['Part 1 ', 'Part 2 ', 'Part 3']) replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } });
  replay.update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'npm test' }, status: 'in_progress' });
  replay.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawOutput: 'ok' });
  replay.update({ sessionUpdate: 'tool_call', toolCallId: 'call-orphan', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'echo hi' }, status: 'in_progress' });
  for (const piece of ['Done ', 'now']) replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } });
  assert.equal(published.length, 0, 'chunks and tool updates stay in memory until finish');
  replay.finish('completed');
  assert.deepEqual(published.map(event => [event.payload.kind, event.payload.status, event.payload.content.text ?? event.payload.content.output ?? null, event.replay]), [
    ['user-message', 'completed', '[Agentrix] CI watch 2a8b84f', true],
    ['agent-message', 'completed', 'Part 1 Part 2 Part 3', true],
    ['command', 'completed', 'ok', true],
    ['command', 'unknown', null, true],
    ['agent-message', 'completed', 'Done now', true],
  ]);
  assert.deepEqual(published.map(event => event.occurredAtMs), [95, 96, 97, 98, 99]);
});

test('agy owner resume recovers transcript timestamps and leaks no replay events through the router', { timeout: 10000 }, async t => {
  const restartAt = Date.parse('2026-11-27T12:00:00Z');
  const qAt = Date.parse('2026-11-26T16:30:00Z'), aAt = Date.parse('2026-11-26T16:31:00Z');
  const { spec, factory } = await fixture(t, { now: () => restartAt });
  const logsDir = path.join(spec.geminiDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  await fs.promises.mkdir(logsDir, { recursive: true });
  await fs.promises.writeFile(path.join(logsDir, 'transcript.jsonl'), [
    'not-valid-json',
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-26T16:30:00Z', content: '<USER_REQUEST>\nPrevious question\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-26T16:31:00Z', content: 'Previous answer' }),
  ].join('\n') + '\n');
  const emitted = [];
  const router = createRouter({ agy: factory, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) }, now: () => restartAt,
    resolveSpec: () => ({ ...spec, providerSessionId: sessionId }), emit: event => emitted.push(event) });
  try {
    await router.start(spec.terminalId, { agent: agy, resume: true });
    const replayed = router.snapshot(spec.terminalId).events.filter(event => event.type === 'item.upsert');
    assert.deepEqual(replayed.map(event => [event.payload.kind, event.payload.content.text, event.occurredAtMs, event.receivedAtMs]), [
      ['user-message', 'Previous question', qAt, restartAt],
      ['agent-message', 'Previous answer', aAt, restartAt],
    ]);
    assert.equal(emitted.some(event => event.replay), false);
    assert.equal(emitted.some(event => event.type.startsWith('item.') || event.type.startsWith('turn.') || event.type === 'limits.updated'), false);
    assert.deepEqual(emitted.filter(event => event.type === 'session.state').map(event => event.payload.state), ['starting', 'idle']);
    assert.deepEqual(emitted.map(event => event.type), ['session.state', 'routing.updated', 'usage.updated', 'session.state', 'path.changed']);
  } finally { await router.close(); }

  const noTranscript = await fixture(t, { now: () => 50000 });
  await recordSession(noTranscript.spec.geminiDir, sessionId);
  const fallbackRuntime = noTranscript.factory.create({ ...noTranscript.spec, providerSessionId: sessionId }, noTranscript.events.emit);
  try {
    await fallbackRuntime.resume();
    const fallbackTimes = fallbackRuntime.snapshot().events.filter(event => event.type === 'item.upsert').map(event => event.occurredAtMs);
    assert.deepEqual(fallbackTimes, [49998, 49999]);
  } finally { await fallbackRuntime.close(); }
});

