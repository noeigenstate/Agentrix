const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const FALLBACK = 'claude-sonnet-4-5';

// A session on the scripted SDK with its first turn under way.
async function running(t, spec = {}, models = []) {
  const fake = fakeSdk({ auto: false, init: false }), events = [], flags = [];
  const sdk = { query: options => Object.assign(fake.sdk.query(options), { setModel: async () => {}, supportedModels: async () => models,
    applyFlagSettings: async patch => { flags.push(patch); }, getContextUsage: async () => ({ model: 'claude-opus-4-5' }) }) };
  const session = createClaudeSession({ agent: 'claude', transport: 'claude-agent-sdk', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(),
    cwd: __dirname, env: {}, model: 'claude-opus-4-5', effort: 'high', fast: false, ...spec }, event => events.push(event), {
    loadSdk: async () => sdk, resolveExecutable: async () => process.execPath, credentials: { read: () => 'sk-ant-offline-truth-not-real' },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }), summary: () => ({}) } });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'go', text: 'go' });
  fake.emit({ type: 'system', subtype: 'init', session_id: fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'claude-opus-4-5', fast_mode_state: 'off' });
  const of = type => events.filter(event => event.type === type).map(event => event.payload);
  const f = { session, fake, events, flags, of, options: () => fake.calls.at(-1).options,
    system: (subtype, fields) => fake.emit({ type: 'system', subtype, uuid: randomUUID(), session_id: fake.sessionId, ...fields }),
    retry: fields => f.system('api_retry', { attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: 'overloaded', ...fields }),
    reply: (model = 'claude-opus-4-5') => fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'go', message: { id: randomUUID(), model, content: [{ type: 'text', text: 'ok' }] } }),
    async finish(fields) {
      fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'go', user_message_uuids: ['go'], subtype: 'success', terminal_reason: 'completed',
        queued_turn_count: 0, total_cost_usd: 0.1, modelUsage: {}, ...fields });
      await waitFor(() => of('turn.completed').length, 'the turn ends');
    } };
  return f;
}
const told = f => f.of('error').map(({ message, willRetry }) => [message, willRetry]);

test('a retry is told once for its cause and taken back when output resumes', async t => {
  const f = await running(t);
  f.retry(); f.retry({ attempt: 2 }); f.retry({ attempt: 3, error_status: null, error: 'unknown' });
  f.reply(); f.reply();
  await f.finish();
  assert.deepEqual(told(f), [['Claude 服务繁忙。', true], ['无法连接 Claude 服务。', true], ['', false]]);
  assert.ok(f.events.filter(event => event.type === 'error').every(event => event.payload.code === 'provider_error' && event.payload.stage === 'turn'));
});

test('a retry that never succeeds is not left standing when its turn fails, and a role is told none', async t => {
  const f = await running(t);
  f.retry({ error_status: 500, error: 'server_error' });
  await f.finish({ is_error: true, terminal_reason: 'api_error' });
  assert.deepEqual(told(f), [['Claude 服务暂时出错。', true], ['', false]]);
  assert.ok(f.events.findIndex(event => event.type === 'error' && !event.payload.message) < f.events.findIndex(event => event.type === 'turn.completed'));

  const role = await running(t, { owner: 'dispatch' });
  role.retry(); role.reply();
  await role.finish();
  assert.deepEqual(told(role), []);
});

test('a refused request names the model that took over, once, and one no model took over is an error', async t => {
  const f = await running(t), refused = { original_model: 'claude-opus-4-5', fallback_model: FALLBACK, direction: 'retry', trigger: 'refusal' };
  const notices = () => [...new Set(f.of('routing.updated').map(row => row.notice).filter(Boolean))];
  f.system('model_refusal_fallback', { ...refused, scope: 'local' });
  await waitFor(() => notices().length, 'the sub-agent’s fallback');
  assert.equal(notices()[0], `claude-opus-4-5 拒绝了助手的请求，已由 ${FALLBACK} 回答。`);
  f.system('model_refusal_fallback', { ...refused, scope: 'session' });
  f.reply(FALLBACK);
  f.system('model_refusal_no_fallback', { original_model: 'claude-opus-4-5' });
  await f.finish();
  assert.deepEqual(notices().slice(1), [`claude-opus-4-5 拒绝了这次请求，已改用 ${FALLBACK}。`]);
  const last = f.of('routing.updated').at(-1);
  assert.deepEqual([last.reason, last.observed.model], ['model_mismatch', FALLBACK]);
  assert.deepEqual(told(f), [['claude-opus-4-5 拒绝了这次请求，没有其他模型接手。', false]]);
});

test('a refusal no model took over is why its turn failed; one the turn went on from is not', async t => {
  const end = async went => {
    const f = await running(t);
    f.system('model_refusal_no_fallback', { original_model: 'claude-opus-4-5' });
    if (went) f.fake.emit({ type: 'stream_event', uuid: randomUUID(), event: { type: 'message_start', message: { id: 'next', model: 'claude-opus-4-5' } } });
    await f.finish({ is_error: true, terminal_reason: 'api_error' });
    const { status, error, message } = f.of('turn.completed')[0];
    return [status, error, message];
  };
  const why = 'claude-opus-4-5 拒绝了这次请求，没有其他模型接手。', other = 'API 请求失败，本轮未能完成。';
  assert.deepEqual([await end(false), await end(true)], [['failed', why, why], ['failed', other, other]]);
});

test('an automatic permission denial is told once for its call', async t => {
  const f = await running(t), denied = { tool_name: 'Bash', tool_use_id: 'toolu_1', message: 'denied by rule' };
  f.system('permission_denied', denied); f.system('permission_denied', denied); f.system('permission_denied', { ...denied, tool_name: 'WebFetch', tool_use_id: 'toolu_2' });
  f.reply();
  await f.finish();
  assert.deepEqual(told(f), [['Claude Code 自动拒绝了 Bash 操作，没有执行。', false], ['Claude Code 自动拒绝了 WebFetch 操作，没有执行。', false]]);
});

test('the depth “default” is no depth: it is not sent, and no depth that runs differs from it', async t => {
  const f = await running(t, { effort: 'default' }), stop = () => f.options().hooks.Stop[0].hooks[0]({ effort: { level: 'medium' } });
  assert.equal('effort' in f.options(), false);
  await waitFor(() => f.events.some(event => event.type === 'routing.updated'), 'the first report');
  await stop();
  await f.finish();
  await f.session.applyRouting({ model: 'claude-opus-4-5', effort: 'low', fast: false });
  await f.session.applyRouting({ model: 'claude-opus-4-5', effort: 'default', fast: false });
  assert.deepEqual(f.flags.map(patch => patch.effortLevel), ['low', null]);
  assert.equal(f.of('routing.updated').at(-1).effective.effort, null);
  assert.deepEqual(f.of('routing.updated').filter(row => row.reason === 'effort_mismatch'), []);
});

test('/status gives the depth that runs once it is known, else the chosen one', async t => {
  const f = await running(t), effort = async () => (await f.session.send({ clientMessageId: randomUUID(), text: '/status' })).local.session.effort;
  await waitFor(() => f.events.some(event => event.type === 'routing.updated'), 'the first report');
  assert.equal(await effort(), 'high');
  await f.options().hooks.Stop[0].hooks[0]({ effort: { level: 'medium' } });
  assert.equal(await effort(), 'medium');
});

test('the model list tells a model without depths from one whose depths were not named', async t => {
  const row = (value, extra) => ({ value, displayName: value, description: '', ...extra });
  const f = await running(t, {}, [row('none', { supportsEffort: false }), row('empty', { supportsEffort: true, supportedEffortLevels: [] }), row('unnamed'), row('named', { supportedEffortLevels: ['low'] })]);
  const facts = (await f.session.models()).slice(0, 4).map(({ efforts, supportsEffort, supportedEffortLevels }) => ({ efforts, supportsEffort, supportedEffortLevels }));
  assert.deepEqual(facts, [{ efforts: [], supportsEffort: false, supportedEffortLevels: undefined }, { efforts: [], supportsEffort: true, supportedEffortLevels: [] },
    { efforts: [], supportsEffort: undefined, supportedEffortLevels: undefined }, { efforts: ['low'], supportsEffort: undefined, supportedEffortLevels: undefined }]);
});

test('what the session tells of itself is valid for the window', async t => {
  const f = await running(t, { projectId: 'project', terminalId: 'pane' });
  f.retry(); f.system('model_refusal_no_fallback', { original_model: 'claude-opus-4-5' });
  await f.finish();
  const errors = f.events.filter(row => row.type === 'error');
  assert.equal(errors.length, 2);
  for (const event of errors) assert.ok(validEvent(event));
});

test('a command that writes the global settings or cannot work here is refused before sending, but a repository file of that name runs', async t => {
  const f = await running(t);
  await f.finish();
  const send = (clientMessageId, text) => f.session.send({ clientMessageId, text });
  await assert.rejects(send('a', '/autocompact 100000'), { code: 'command-refused' });
  await assert.rejects(send('b', '/config theme=light'), { code: 'command-refused' });
  await assert.rejects(send('c', '/model opus'), { code: 'routing-owned' });
  await f.session.commands(['config', 'tasks'].map(name => ({ name: '/' + name, description: '', source: 'project', view: 'reading' })));
  await send('d', '/tasks all');
  await assert.rejects(send('f', '/config theme=light'), { code: 'command-refused' });
  await assert.rejects(send('e', '/autocompact 100000'), { code: 'command-refused' });
});
