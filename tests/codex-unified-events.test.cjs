const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEvents, itemPayload, turnCompletion, limitNotice } = require('../electron/features/codex-app-server/events.cjs');

const spec = { projectId: 'p', terminalId: 't', runtimeSessionId: 'r', env: { DOCS_API_KEY: 'synthetic-secret-value' } };
function stream(more = {}) {
  const rows = [], events = createEvents({ ...spec, ...more }, row => rows.push(row), () => 1);
  Object.assign(events.binding, { providerSessionId: 'lead', turnId: 'turn' });
  return { rows, events, steps: () => rows.filter(row => row.type === 'item.upsert').map(row => row.payload),
    item: value => { events.notification('item/completed', { turnId: 'turn', item: { id: `i${rows.length}`, ...value } }); return rows.at(-1).payload; } };
}

test('a tool step keeps its arguments, bounded and cleaned with their shape, and the reason it failed', () => {
  const f = stream(), args = { brief: 'synthetic-secret-value' + 'x'.repeat(200000), seat: 'qa', title: 'Check', deep: [{ on: true, count: 2, none: null }] };
  const { content, status } = f.item({ type: 'mcpToolCall', server: 'agentrix', tool: 'start_role', status: 'failed', arguments: args,
    error: { message: '{"error":{"message":"The seat is busy\\nsynthetic-secret-value"}}' } });
  assert.deepEqual([status, content.name, content.server, content.error], ['failed', 'start_role', 'agentrix', 'The seat is busy <secret>']);
  assert.ok(content.arguments.brief.startsWith('<secret>xxx') && content.arguments.brief.length === 16000);
  assert.deepEqual({ ...content.arguments, brief: '' }, { ...args, brief: '' });
  const wide = f.item({ type: 'dynamicToolCall', tool: 'x', status: 'completed', arguments: Array(90).fill(Array(90).fill('y'.repeat(900))) }).content;
  assert.ok(JSON.stringify(wide.arguments).length < 200000);
  assert.equal(Object.hasOwn(wide, 'error'), false);
});

test('a web step says what it looked for, a command what it reads, a picture its file, and a review keeps its words', () => {
  const content = item => itemPayload(item, true).content, web = (action, query = '') => content({ type: 'webSearch', query, action }).query;
  assert.deepEqual([web({ type: 'search', query: 'node 24', queries: null }), web({ type: 'search', query: null, queries: ['a', 'b'] }), web({ type: 'openPage', url: 'https://example.invalid' }),
    web({ type: 'findInPage', url: 'https://example.invalid', pattern: 'x' }), web(null, 'plain'), web({ type: 'other' })],
  ['node 24', 'a、b', 'https://example.invalid', 'x · https://example.invalid', 'plain', '']);
  const actions = [{ type: 'read', command: 'cat a.js', name: 'a.js', path: '/w/a.js' }];
  assert.deepEqual(content({ type: 'commandExecution', command: 'cat a.js', commandActions: actions }).commandActions, actions);
  assert.equal(content({ type: 'imageView', path: '/w/shot.png' }).path, '/w/shot.png');
  assert.equal(content({ type: 'exitedReviewMode', review: 'Two findings' }).text, 'Two findings');
});

test('a helper’s steps carry its task, and the threads of this conversation’s helpers are known by name', () => {
  const f = stream(), { helper } = f.events;
  assert.deepEqual(f.item({ type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', prompt: 'Find the bug', receiverThreadIds: ['c1'] }).content,
    { text: null, providerType: 'collabAgentToolCall', name: 'spawnAgent', arguments: { prompt: 'Find the bug' } });
  assert.equal(helper('c1'), '#1');
  const step = (kind, id, agentPath) => f.item({ type: 'subAgentActivity', kind, agentThreadId: id, agentPath }).content.arguments;
  assert.deepEqual(step('started', 'c1', '/root/bug_hunt'), { kind: 'started', prompt: 'Find the bug' });
  assert.deepEqual(step('started', 'c2', '/root/fix-tests'), { kind: 'started', description: 'fix tests' });
  f.events.notification('thread/started', { thread: { id: 'c3', parentThreadId: 'c2', agentNickname: 'Ada' } });
  f.events.notification('thread/started', { thread: { id: 'other', parentThreadId: 'someone-else', agentNickname: 'Eve' } });
  assert.deepEqual(['c1', 'c2', 'c3', 'other', 'lead'].map(helper), ['bug hunt', 'fix tests', 'Ada', null, null]);
  f.events.forgetChildren();
  assert.equal(helper('c1'), null);
});

test('a retry and the newer failures say their cause, never the server’s words, and every spending limit raises the notice', () => {
  const f = stream(), say = (codexErrorInfo, willRetry) => { f.events.notification('error', { error: { message: 'raw words', codexErrorInfo }, willRetry }); return f.rows.at(-1).payload.message; };
  assert.deepEqual([say({ responseStreamDisconnected: { httpStatusCode: 502 } }, true), say('serverOverloaded', true), say('serverOverloaded', false), say('constructor', true), say('other', true)],
    ['回复连接已断开。', '服务繁忙。', '服务繁忙，本轮未能完成。', 'Codex 报告了错误', 'Codex 报告了错误']);
  const spent = ['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded'];
  for (const code of [...spent, 'bioPolicy', 'inferenceHookDenied']) {
    const { terminalReason, message } = turnCompletion({ status: 'failed', error: { message: 'raw words', codexErrorInfo: code } });
    assert.deepEqual([terminalReason, message === 'Codex 本轮执行失败', limitNotice(terminalReason)], [code, false, spent.includes(code) ? 'spend_limit' : null]);
  }
  assert.deepEqual([limitNotice('rateLimitExceeded'), limitNotice('failed')], ['rate_limited', null]);
});

test('a warning reaches the owner once; Agentrix’s own and a role’s stay out', () => {
  const f = stream(), warn = to => { for (const [method, params] of [['warning', { message: 'Long threads lose detail synthetic-secret-value' }],
    ['warning', { message: 'Under-development features enabled: x.' }], ['configWarning', { summary: 'Unknown key' }]]) to.events.notification(method, params); };
  warn(f); f.events.beginTurn(); warn(f);
  assert.deepEqual(f.steps().map(step => [step.kind, step.content.text]), [['other', 'Codex 提醒：Long threads lose detail <secret>'], ['other', 'Codex 提醒：Unknown key']]);
  const role = stream({ owner: 'dispatch' }); warn(role);
  assert.deepEqual(role.rows, []);
});
