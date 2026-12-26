const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequests } = require('../electron/features/codex-app-server/requests.cjs');
const { assertCompatible } = require('../electron/features/codex-app-server/compatibility.cjs');

function fixture({ active = () => true, respond, permissions } = {}) {
  const writes = [], events = [], states = [], notices = [], binding = { providerSessionId: 'thread', turnId: 'turn' };
  const api = createRequests({ respond: respond || ((id, result) => writes.push({ id, result })), reject: (id, code = -32601) => writes.push({ id, code }) },
    { binding, publish: (type, payload, extra) => events.push({ type, payload, extra }), notice: text => notices.push(text),
      helper: id => id === 'child' ? 'reviewer' : null, helperEnded: () => false }, state => states.push(state), active, permissions, undefined, { sessionKey: 'synthetic-secret' });
  const open = (method, params = {}, id = 1) => api.open({ method, id, params: { threadId: 'thread', turnId: 'turn', itemId: 'same-item', ...params } });
  const card = () => api.snapshot().at(-1), form = (properties, more = {}) => {
    open('mcpServer/elicitation/request', { mode: 'form', serverName: 'docs', message: 'Set up', requestedSchema: { type: 'object', properties, ...more } }, 'form');
    return card();
  };
  return { api, open, events, writes, states, notices, binding, card, form };
}

test('late and unknown resolutions leave idle alone, and a real resolution only resumes an active turn', () => {
  let active = false;
  const f = fixture({ active: () => active });
  f.api.resolved(99);
  assert.deepEqual(f.states, []);
  f.open('item/commandExecution/requestApproval');
  f.api.resolved(1);
  assert.deepEqual(f.states, []);
  active = true;
  f.open('item/commandExecution/requestApproval');
  f.api.resolved(1);
  assert.deepEqual(f.states, ['waiting', 'running']);
});

test('a disconnected transport still settles every approval without resuming work', () => {
  const f = fixture({ respond() { throw new Error('closed'); } });
  f.open('item/commandExecution/requestApproval', {}, 1);
  f.open('item/fileChange/requestApproval', {}, 2);
  const ids = f.api.snapshot().map(request => request.requestId);
  f.api.cancelAll();
  assert.deepEqual(f.api.snapshot(), []);
  assert.deepEqual(f.events.filter(event => event.type === 'request.resolved').map(event => event.payload),
    ids.map(requestId => ({ requestId, resolution: 'cancelled', reason: null })));
  assert.deepEqual(f.states, ['waiting', 'waiting']);
});

test('Codex version is taken from its product token, even with another version before it', () => {
  assert.equal(assertCompatible({ userAgent: 'desktop/0.158.1 codex_cli_rs/0.166.2' }).reason, null);
  assert.throws(() => assertCompatible({ userAgent: 'desktop/9.1.1 codex_cli_rs/0.165.1' }), { code: 'unsupported_codex_version' });
  assert.notEqual(assertCompatible({ userAgent: 'desktop/0.166.1 codex-cli/0.167.0' }).reason, null);
});

test('same item approvals retain distinct RPC identities and old turn requests are rejected', () => {
  const f = fixture();
  f.open('item/commandExecution/requestApproval', { approvalId: 'one' }, 1);
  f.open('item/commandExecution/requestApproval', { approvalId: 'two' }, '1');
  const [a, b] = f.api.snapshot(); assert.notEqual(a.requestId, b.requestId);
  f.api.answer(b.requestId, { decision: 'deny' }); f.api.answer(a.requestId, { decision: 'allow' });
  assert.deepEqual(f.writes, [{ id: '1', result: { decision: 'decline' } }, { id: 1, result: { decision: 'accept' } }]);
  f.open('item/commandExecution/requestApproval', { turnId: 'old-turn' }, 3); assert.equal(f.writes.at(-1).code, -32601);
});

test('questions validate without consuming invalid answers, preserve secret metadata and never publish answers', () => {
  const f = fixture();
  f.open('item/tool/requestUserInput', { isBlocking: false, questions: [{ id: 'q', question: 'Synthetic question', isSecret: true, isOther: true }] });
  const request = f.api.snapshot()[0]; assert.equal(request.blocking, false); assert.equal(request.questions[0].isSecret, true);
  assert.throws(() => f.api.answer(request.requestId, { answers: { foreign: 'bad' } }), /invalid/); assert.equal(f.api.snapshot().length, 1);
  f.api.answer(request.requestId, { answers: { q: 'synthetic-answer' } });
  assert.deepEqual(f.writes[0].result, { answers: { q: { answers: ['synthetic-answer'] } } });
  assert.equal(JSON.stringify(f.events).includes('synthetic-answer'), false);
});

test('declining a Codex question cancels it once and resumes the turn', () => {
  const f = fixture();
  f.open('item/tool/requestUserInput', { questions: [{ id: 'q', question: 'Continue?' }] });
  const { requestId } = f.api.snapshot()[0];
  f.api.answer(requestId, { decision: 'deny' });
  assert.deepEqual([f.writes, f.events.at(-1).payload.resolution, f.states], [[{ id: 1, result: { answers: {} } }], 'cancelled', ['waiting', 'running']]);
  assert.throws(() => f.api.answer(requestId, { decision: 'deny' }), /request_expired/);
});

test('permissions grant only the requested profile and URL elicitation needs an explicit answer', () => {
  const f = fixture(), permissions = { network: { enabled: true }, fileSystem: null };
  f.open('item/permissions/requestApproval', { permissions }); f.api.answer(f.api.snapshot()[0].requestId, { decision: 'allow' });
  assert.deepEqual(f.writes[0].result, { permissions: { network: { enabled: true } }, scope: 'turn' });
  f.open('mcpServer/elicitation/request', { mode: 'url', url: 'https://example.invalid/authorize' }, 2);
  assert.equal(f.writes.length, 1); f.api.answer(f.api.snapshot()[0].requestId, { decision: 'deny' });
  assert.equal(f.writes[1].result.action, 'cancel');
});

test('MCP forms validate string enums and decline unsupported form content', () => {
  const f = fixture();
  f.open('mcpServer/elicitation/request', { mode: 'form', requestedSchema: { type: 'object', properties: { pick: { type: 'string', enum: ['a', 'b'] } } } });
  const request = f.api.snapshot()[0];
  assert.throws(() => f.api.answer(request.requestId, { answers: { pick: 'c' } }), { code: 'invalid_answer' });
  f.api.answer(request.requestId, { answers: { pick: 'a' } });
  assert.deepEqual(f.writes[0].result, { action: 'accept', content: { pick: 'a' }, _meta: null });
  f.open('mcpServer/elicitation/request', { mode: 'unknown', serverName: 'docs' }, 2);
  assert.deepEqual([f.writes[1].result.action, f.api.snapshot(), f.notices.length], ['decline', [], 1]);
});

test('server resolution and stop expire tickets and unknown tool requests fail immediately', () => {
  const f = fixture();
  f.open('item/fileChange/requestApproval', {}, 5); const request = f.api.snapshot()[0]; f.api.resolved(5);
  assert.throws(() => f.api.answer(request.requestId, { decision: 'allow' }), /expired/);
  f.open('item/permissions/requestApproval', {}, 6); f.open('item/tool/requestUserInput', { questions: [] }, 7);
  f.api.cancelAll(); assert.deepEqual(f.api.snapshot(), []);
  assert.deepEqual(f.writes[0].result, { permissions: {}, scope: 'turn' }); assert.deepEqual(f.writes[1].result, { answers: {} });
  f.open('item/tool/call', {}, 8); assert.equal(f.writes.at(-1).code, -32601);
});

test('cancel sends the protocol refusal of each kind once and never an approval', () => {
  const f = fixture();
  const refusals = [['item/commandExecution/requestApproval', { decision: 'cancel' }], ['item/fileChange/requestApproval', { decision: 'cancel' }],
    ['item/permissions/requestApproval', { permissions: {}, scope: 'turn' }], ['mcpServer/elicitation/request', { action: 'cancel', content: null, _meta: null }],
    ['item/tool/requestUserInput', { answers: {} }]];
  for (const [id, [method, result]] of refusals.entries()) {
    f.open(method, { permissions: { network: { enabled: true } }, mode: 'form', requestedSchema: { type: 'object' }, questions: [{ id: 'q', question: 'Synthetic question' }] }, id);
    const { requestId } = f.api.snapshot()[0];
    f.api.cancel(requestId);
    assert.deepEqual(f.writes.at(-1), { id, result });
    assert.throws(() => f.api.cancel(requestId), /expired/);
  }
  assert.equal(f.writes.length, refusals.length);
  assert.deepEqual(f.events.filter(event => event.type === 'request.resolved').map(event => event.payload.resolution), refusals.map(() => 'cancelled'));
});

test('compatibility accepts unknown CLI versions for capability probing, never a nonexistent protocol version', () => {
  assert.doesNotThrow(() => assertCompatible({ userAgent: 'codex_cli_rs/0.166.0 (synthetic)' }));
  assert.match(assertCompatible({ userAgent: 'codex_cli_rs/0.167.0' }).reason, /Codex 版本未经验证/);
  assert.throws(() => assertCompatible({ userAgent: 'codex_cli_rs/0.165.0' }), /unsupported_codex_version/);
  assert.throws(() => assertCompatible({ protocolVersion: 1 }), /unsupported/);
});

test('an MCP form is published as typed questions and its text answers become the values its schema names', () => {
  const f = fixture(), request = f.form({
    name: { type: 'string', title: 'Name', description: 'Shown to all' }, port: { type: 'integer', minimum: 1, maximum: 65535 }, rate: { type: 'number' }, tls: { type: 'boolean' },
    level: { type: 'string', oneOf: [{ const: 'lo', title: 'Low' }, { const: 'hi', title: 'High' }] }, tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
  }, { required: ['name', 'port', 'tls'] });
  assert.deepEqual([request.kind, request.title, request.preview], ['elicitation', '它需要你填写信息', 'Set up']);
  assert.deepEqual(request.questions, [
    { id: 'name', question: 'Name · Shown to all', type: 'string', required: true }, { id: 'port', question: 'port · 1–65535', type: 'integer', required: true },
    { id: 'rate', question: 'rate', type: 'number', required: false }, { id: 'tls', question: 'tls', type: 'boolean', required: true },
    { id: 'level', question: 'level', type: 'string', required: false, options: [{ label: 'Low' }, { label: 'High' }], allowFreeText: false },
    { id: 'tags', question: 'tags', type: 'string', required: false, options: [{ label: 'a' }, { label: 'b' }], allowFreeText: false, multiSelect: true }]);
  const good = { name: 'main', port: ' 8080 ', tls: 'false' };
  for (const bad of [{ port: '80.5' }, { port: '0' }, { port: '0x10' }, { tls: 'yes' }, { name: '' }, { level: 'Mid' }, { tags: ['c'] }, { rate: 'x' }, { rate: ['1', '2'] }]) {
    assert.throws(() => f.api.answer(request.requestId, { answers: { ...good, ...bad } }), { code: 'invalid_answer', message: '回答不符合要求，请检查后再提交。' }, JSON.stringify(bad));
  }
  assert.throws(() => f.api.answer(request.requestId, { answers: { ...good, constructor: 'x' } }), { code: 'invalid_answer' });
  assert.equal(f.writes.length, 0);
  f.api.answer(request.requestId, { answers: { ...good, level: 'High', tags: ['b', 'a'], rate: '' } });
  assert.deepEqual(f.writes[0].result, { action: 'accept', content: { name: 'main', port: 8080, tls: false, level: 'hi', tags: ['b', 'a'] }, _meta: null });
  f.api.answer(f.form({ note: { type: 'string' } }).requestId, { answers: {} });
  assert.deepEqual(f.writes[1].result.content, {}, 'all of it was optional');
});

test('a link is offered whole and accepted only by the owner; what cannot be shown is declined at once, with a line that says so', () => {
  const f = fixture(), url = 'https://example.invalid/authorize?state=1';
  f.open('mcpServer/elicitation/request', { mode: 'url', message: 'Sign in', url });
  assert.deepEqual([f.card().link, f.card().preview, f.writes], [{ url }, 'Sign in', []]);
  assert.throws(() => f.api.answer(f.card().requestId, { answers: {} }), /invalid_answer/);
  f.api.answer(f.card().requestId, { decision: 'allow' });
  assert.deepEqual(f.writes[0].result, { action: 'accept', content: null, _meta: null });
  const opened = f.events.length;
  for (const params of [{ mode: 'url', url: 'javascript:alert(1)' }, { mode: 'openai/userVerification' }, { mode: 'form' },
    { mode: 'form', requestedSchema: { type: 'object', properties: { a: { type: 'object' } } } }, { mode: 'form', requestedSchema: { type: 'object', properties: { a: { type: 'array', items: { type: 'string' } } } } }]) {
    f.open('mcpServer/elicitation/request', { serverName: 'docs', ...params });
    assert.deepEqual([f.writes.at(-1).result, f.api.snapshot()], [{ action: 'decline', content: null, _meta: null }, []], JSON.stringify(params));
  }
  assert.deepEqual([f.events.length, f.notices.length, f.notices[0]], [opened, 5, 'docs · 它发来的请求无法在这里显示，已拒绝。']);
});

test('a helper of this conversation asks through a named card that outlives the lead’s turn but not a stop; unknown threads stay refused', () => {
  let mode = 'ask';
  const f = fixture({ permissions: () => mode }), ask = id => f.open('item/commandExecution/requestApproval', { threadId: 'child', turnId: 'its-own', command: 'npm test' }, id);
  ask(1);
  assert.deepEqual([f.card().asker, f.card().title, f.events[0].extra.itemId], ['reviewer', '它要运行命令', null]);
  f.api.cancelAll({ keepHelpers: true });
  f.api.answer(f.card().requestId, { decision: 'allow' });
  assert.deepEqual(f.writes, [{ id: 1, result: { decision: 'accept' } }]);
  f.open('item/commandExecution/requestApproval', { threadId: 'stranger', turnId: 'x' }, 2);
  assert.deepEqual(f.writes.at(-1), { id: 2, code: -32601 });
  ask(3); f.api.cancelAll({ resume: true }); ask(4);
  assert.deepEqual([f.api.snapshot(), f.writes.slice(-2)], [[], [3, 4].map(id => ({ id, result: { decision: 'cancel' } }))], 'a stop ends its card and the asks after it');
  f.binding.turnId = 'next'; ask(5);
  assert.equal(f.api.snapshot().length, 1);
  mode = 'full'; ask(6);
  assert.deepEqual([f.writes.at(-1), f.api.snapshot().length], [{ id: 6, result: { decision: 'accept' } }, 1], 'full permissions ask nothing');
  f.open('mcpServer/elicitation/request', { threadId: 'child', turnId: null, mode: 'form', requestedSchema: { type: 'object', properties: { a: { type: 'string' } } } }, 7);
  assert.equal(f.api.snapshot().length, 2, 'a form is still the owner’s to fill');
});

test('a card names the command or the files, and quotes the reason apart, cleaned and bounded', () => {
  const f = fixture(), change = (id, threadId, ...files) => f.api.observeFileChange('item/started', { threadId, turnId: threadId === 'child' ? 'its-own' : 'turn',
    item: { type: 'fileChange', id, changes: files.map(path => ({ path, kind: { type: 'update' } })) } });
  f.open('item/commandExecution/requestApproval', { command: 'curl -H synthetic-secret \u202e' + 'x'.repeat(20000) + 'END', reason: 'Needs the network' }, 1);
  assert.match(f.card().preview, /^curl -H <secret> \\u202ex+\n…\nx+END$/);
  assert.equal(f.card().facts[1], '给出的原因：“Needs the network”');
  assert.ok(f.card().preview.length <= 16100);
  change('same-item', 'thread', 'src/a.js', 'src/b.js'); change('same-item', 'child', 'src/c.js'); change('same-item', 'stranger', 'src/d.js');
  f.open('item/fileChange/requestApproval', { reason: 'Outside the project' }, 2);
  assert.deepEqual([f.card().title, f.card().facts, f.card().preview], ['它要修改文件', ['下面列出的文件会被修改内容。', '给出的原因：“Outside the project”'], 'src/a.js\nsrc/b.js']);
  f.open('item/fileChange/requestApproval', { threadId: 'child', turnId: 'its-own' }, 3);
  assert.equal(f.card().preview, 'src/c.js');
  f.open('item/fileChange/requestApproval', { itemId: 'unseen', grantRoot: '/w' }, 4);
  assert.deepEqual([f.card().facts, f.card().preview], [['这次会话里可以写入：/w', '它没有说明要修改哪些文件。'], '']);
});
