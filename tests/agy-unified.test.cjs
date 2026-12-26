const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { temporary, session, recordEvents, recordSession } = require('./helpers/agy-runtime.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const text = value => ({ type: 'text', text: value });

// A session on a scripted agy: `prompts` answers each prompt in turn, with a result, an { error } or nothing yet. `beside`: a session of the
// same app, whose runtime makes this one too.
async function open(t, { owner = 'gui', prompts = [], beside, id = SESSION, hello = {}, configOptions = [], ...spec } = {}) {
  const child = Object.assign(new EventEmitter(), { pid: 1000, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null }), written = [];
  const say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const replies = { initialize: { protocolVersion: 1, ...hello }, 'session/new': { sessionId: id, configOptions } };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const message of bytes.toString().trim().split('\n').map(JSON.parse)) {
      written.push(message);
      if (replies[message.method]) say({ id: message.id, result: replies[message.method] });
      if (message.method !== 'session/prompt') continue;
      const { updates = [], error, result } = prompts.shift() ?? {};
      for (const update of updates) say({ method: 'session/update', params: { sessionId: id, update } });
      if (error || result) say({ id: message.id, ...(error ? { error } : { result }) });
    }
    done();
  } });
  const dir = beside?.dir ?? await temporary(t), children = beside?.children ?? [], asked = { owner, permissions: 'ask', geminiDir: dir, ...spec };
  children.push(child);
  const own = beside ? { factory: beside.factory, events: recordEvents() }
    : session(dir, asked, { resolveExecutable: () => 'agy', spawnProcess: () => children.shift(), stopChild: async () => {} });
  const { events, factory, runtime = factory.create({ cwd: dir, runtimeSessionId: id, projectId: 'project', terminalId: id, ...asked }, events.emit) } = own;
  t.after(() => runtime.close());
  await runtime.start();
  const next = type => events.wait(event => event.type === type);
  let count = 0;
  const turn = async (words = 'go') => { const end = next('turn.completed'); await runtime.send({ text: words, clientMessageId: `m${++count}` }); return (await end).payload; };
  const start = async () => { const sent = events.wait(event => event.payload.status === 'delivered'); await runtime.send({ text: 'work', clientMessageId: 'work' }); await sent; };
  const told = async (type, message) => { const event = next(type); say(message); return (await event).payload; };
  const update = (type, value) => told(type, { method: 'session/update', params: { sessionId: SESSION, update: value } });
  return { runtime, events, written, say, turn, start, told, update, dir, children, factory };
}
const DONE = { stopReason: 'end_turn', usage: { outputTokens: 3 } }, reply = value => ({ sessionUpdate: 'agent_message_chunk', content: text(value) });

test('a refused prompt says why, without secrets, and a limit is the shared notice until a turn completes', async t => {
  const refuse = message => ({ error: { code: -32603, message } });
  const { events, turn } = await open(t, { prompts: [refuse('Prompt too large, token=abcd1234efgh'), refuse("You've reached your quota limit. Resets in 3h."),
    refuse('RESOURCE_EXHAUSTED'), { result: DONE }] });
  const { message, error, terminalReason } = await turn();
  assert.deepEqual([message, error, terminalReason], [...Array(2).fill('Google Antigravity CLI（agy）拒绝了请求：Prompt too large, token=<secret>'), 'rpc_rejected']);
  assert.match((await turn()).message, /Resets in 3h/);
  await turn();
  await turn();
  const limits = events.all.filter(event => event.type === 'limits.updated').map(event => event.payload);
  assert.deepEqual(limits.map(({ notice, ordinaryUsageAllowed }) => [notice?.code, notice?.message, ordinaryUsageAllowed]),
    [['spend_limit', '用量已达上限', false], ['rate_limited', '请求受到限流', false], [undefined, undefined, true]]);
});

test('a limit notice goes in every project once any conversation of the account completes a turn', async t => {
  const refused = { error: { code: -32603, message: 'Quota exceeded' } }, id = digit => SESSION.replace(/^./, digit);
  const first = await open(t, { prompts: [refused] }), closed = await open(t, { beside: first, id: id(1), projectId: 'other', prompts: [refused] });
  const server = await open(t, { beside: first, id: id(2), projectId: 'far', prompts: [refused] });
  server.runtime.turns.spec.kind = 'ssh'; // Another account: the notice there is its own.
  for (const { turn } of [first, closed, server]) await turn();
  await closed.runtime.close();
  const usable = ({ events }) => events.all.filter(event => event.type === 'limits.updated').map(event => event.payload.ordinaryUsageAllowed);
  const good = await open(t, { beside: first, id: id(3), prompts: [{ result: DONE }, { result: DONE }] });
  await good.turn();
  await good.turn();
  assert.deepEqual([first, closed, server, good].map(usable), [[false, true], [false], [false], []]);
  // The notice of a project whose conversation has closed goes with that project's next completed turn.
  const later = await open(t, { beside: first, id: id(4), projectId: 'other', prompts: [{ result: DONE }] });
  await later.turn();
  assert.deepEqual(usable(later), [true]);
});

const choices = (id, currentValue) => ({ id, currentValue, options: [{ value: currentValue }] });
const KNOWN = { hello: { agentInfo: { version: '1.5.21' }, agentCapabilities: { loadSession: true } },
  configOptions: [choices('model', 'gemini-4-neon'), choices('thought_level', 'high')] };

test('/status, /usage and /context are answered from what the session knows, also while it works or is freed: nothing is sent, told or woken', async t => {
  let woken = 0;
  const { runtime, events, written, start, say, update, dir } = await open(t, { ...KNOWN, requestWake: async () => { woken++; } });
  await recordSession(dir, SESSION);
  const ask = async command => {
    const before = [written.length, events.all.length], { local, ...receipt } = await runtime.send({ text: command, clientMessageId: 'ask' });
    assert.deepEqual([receipt, written.length, events.all.length], [{ clientMessageId: 'ask', status: 'consumed' }, ...before]);
    return local;
  };
  const session = { model: 'gemini-4-neon', effort: 'high', cwd: dir, version: '1.5.21', permissions: 'ask' };
  assert.deepEqual(await ask('/status'), { command: 'status', session, context: {}, limits: null });
  await start();
  await update('usage.updated', { sessionUpdate: 'usage_update', used: 400, size: 2000 });
  assert.deepEqual(await ask('/context'), { command: 'context', session, context: { tokens: 400, window: 2000 }, limits: null });
  const end = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  say({ id: written.at(-1).id, result: DONE });
  await end;
  assert.equal(await runtime.park(), true);
  for (const command of ['status', 'usage', 'context'])
    assert.deepEqual(await ask('/' + command), { command, session, context: { tokens: 400, window: 2000 }, limits: null });
  assert.deepEqual([runtime.parked, woken], [true, 0]);
  await runtime.close();
  await assert.rejects(runtime.send({ text: '/status', clientMessageId: 'late' }), { message: 'session_closed' });
});

test('the answer tells the limit agy named until a turn completes, and leaves out what the session does not know', async t => {
  const { runtime, turn } = await open(t, { prompts: [{ error: { code: -32603, message: 'Quota exceeded' } }, { result: DONE }] });
  const usage = async () => (await runtime.send({ text: '/usage', clientMessageId: 'ask' })).local;
  assert.deepEqual(Object.keys((await usage()).session), ['cwd', 'permissions']);
  await turn();
  assert.equal((await usage()).limits.notice.message, '用量已达上限');
  await turn();
  assert.equal((await usage()).limits.notice, undefined);
});

test('longer words, a picture and a role’s session still go to agy', async t => {
  const prompts = () => Array.from({ length: 2 }, () => ({ result: DONE })), sent = async (session, text, images) => {
    const end = session.events.wait(event => event.type === 'turn.completed');
    const receipt = await session.runtime.send({ text, images, clientMessageId: text });
    await end;
    assert.deepEqual([receipt, session.written.at(-1).params.prompt[0].text], [{ clientMessageId: text, status: 'queued' }, text]);
  };
  const owner = await open(t, { prompts: prompts() });
  await sent(owner, '/status now');
  await sent(owner, '/status', ['data:image/png;base64,AAAA']);
  await sent(await open(t, { owner: 'dispatch', prompts: prompts() }), '/status');
});

test('steps keep what they were asked, their failure and their pictures', async t => {
  const { start, update } = await open(t);
  await start();
  const step = async (name, rawInput, more) => (await update('item.upsert', { sessionUpdate: 'tool_call', toolCallId: name, name, rawInput, status: 'completed', ...more }));
  assert.deepEqual((await step('grep_search', { SearchPath: 'src', Query: 'park' })).content,
    { tool: 'grep_search', name: 'grep_search', arguments: { path: 'src', query: 'park' }, path: 'src' });
  assert.partialDeepStrictEqual(await step('read_url_content', { Url: 'https://x.test/?token=abcd1234efgh' }), { kind: 'web', content: { query: 'https://x.test/?token=<secret>' } });
  assert.partialDeepStrictEqual((await step('call_mcp_tool', { ServerName: 'agentrix_role', ToolName: 'memory_search', Arguments: { query: 'q' } })).content,
    { name: 'mcp_agentrix_role_memory_search', arguments: { query: 'q' } });
  assert.equal(typeof (await step('schedule', { Prompt: 'x'.repeat(50000) })).content.arguments, 'string');
  assert.equal((await step('view_file', { AbsolutePath: 'a' }, { status: 'failed', content: [{ content: text('No such file, token=abcd1234efgh') }] })).content.error, 'No such file, token=<secret>');
  const picture = { type: 'image', mimeType: 'image/png', data: 'AAAA' };
  assert.partialDeepStrictEqual((await step('mcp_x_draw', {}, { content: [{ content: picture }, { content: { ...picture, data: 'A'.repeat(1024 * 1024) } }] })).content,
    { images: ['data:image/png;base64,AAAA'], imagesOmitted: true });
});

test('the to-do list of agy is the shared plan once its call completed', async t => {
  const { start, update, events } = await open(t);
  await start();
  const steps = ['done', 'in_progress', 'pending', 'skipped', 'failed'].map((status, index) => ({ title: `step ${index}`, status }));
  const item = await update('item.upsert', { sessionUpdate: 'tool_call', toolCallId: 'p', name: 'update_steps', rawInput: { steps }, status: 'in_progress' });
  assert.equal(item.content.name, 'TodoWrite');
  assert.equal(events.all.some(event => event.type === 'plan.updated'), false);
  const plan = await update('plan.updated', { sessionUpdate: 'tool_call_update', toolCallId: 'p', status: 'completed' });
  assert.deepEqual([plan.explanation, plan.steps.map(step => step.status)], [null, ['completed', 'in-progress', 'pending', 'completed', 'pending']]);
});

test('the command list is what agy offers, without model routing', async t => {
  const { runtime, start, say, update } = await open(t);
  assert.deepEqual(runtime.commands(), []);
  await start();
  say({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'available_commands_update',
    availableCommands:
    [{ name: 'usage', description: 'Show usage' }, { name: '/tidy', description: 'Tidy up' }, { name: 'model' }, { name: 'a b' }, null] } } });
  await update('item.delta', reply('read'));
  assert.deepEqual(runtime.commands(), [{ name: '/usage', description: '查看额度', source: 'builtin', view: 'reading' },
    { name: '/tidy', description: 'Tidy up', source: 'skill', view: 'reading' }]);
});

test('a command left running after its turn is background work until it is stopped', async t => {
  const call = (toolCallId, name, rawInput, output) => ({ sessionUpdate: 'tool_call', toolCallId, name, rawInput, status: 'completed', rawOutput: output });
  const task = `${SESSION}/task-1`;
  const started = call('a', 'run_command', { CommandLine: 'npm run dev', IsDaemon: true }, `Tool is running as a background task with task id: ${task}`);
  const { runtime, turn } = await open(t, { prompts: [{ updates: [started], result: DONE }, { updates: [call('b', 'manage_task',
    { Action: 'kill', TaskId: task }, 'ok')], result: DONE }] });
  await turn();
  assert.deepEqual([runtime.activity(), runtime.parkable().ok], [{ known: true, count: 1 }, false]);
  await turn();
  assert.deepEqual(runtime.activity(), { known: true, count: 0 });
});

test('an approval card says what is asked in words', async t => {
  const { runtime, start, told } = await open(t);
  await start();
  const ask = async (name, rawInput) => {
    const { title, preview, requestId } = await told('request.opened', { id: name, method: 'session/request_permission',
    params: { sessionId: SESSION, options: [{ optionId: 'no', kind: 'reject_once' }], toolCall: { toolCallId: name, name, rawInput } } });
    runtime.answer(requestId, { decision: 'deny' });
    return [title, preview];
  };
  assert.deepEqual(await ask('run_command', { CommandLine: 'echo \u202ea' }), ['它要运行命令', 'echo \\u202ea']);
  assert.deepEqual(await ask('search_web', { query: 'agy' }), ['它要搜索网页', 'agy']);
  assert.deepEqual(await ask('call_mcp_tool', { ServerName: 'db', ToolName: 'query', Arguments: { sql: 'select 1' } }), ['它要使用 MCP 工具', 'db · query\nsql: select 1']);
});

const PROPERTIES = { pick: { type: 'string', title: 'Which?', oneOf: [{ const: 'a', title: 'First' }, { const: 'b', title: 'Second' }] },
  many: { type: 'array', items: { enum: ['x', 'y'] } }, port: { type: 'integer' }, sure: { type: 'boolean' } };
const form = (id, properties = PROPERTIES) => ({ id, method: 'elicitation/create', params:
  { sessionId: SESSION, mode: 'form', message: 'Choose', requestedSchema: { type: 'object', properties, required: ['pick'] } } });

test("agy's questions open the shared form, and the answers go back as the values it asked for", async t => {
  const { runtime, written, start, told, say, update, events } = await open(t);
  assert.deepEqual(written[0].params.clientCapabilities, { elicitation: { form: {} } });
  await start();
  const card = await told('request.opened', form('f1'));
  assert.partialDeepStrictEqual(card, { kind: 'elicitation', title: '它有问题要问你', preview: 'Choose' });
  assert.deepEqual(card.questions.map(({ id, type, required, multiSelect, options }) => [id, type, required, multiSelect, options?.map(option => option.label)]),
    [['pick', 'string', true, undefined, ['First', 'Second']],
      ['many', 'string', false, true, ['x', 'y']], ['port', 'integer', false, undefined, undefined], ['sure', 'boolean', false, undefined, undefined]]);
  for (const answers of [{}, { pick: 'Third' }, { pick: 'First', port: '8.5' }, { pick: 'First', other: 'x' }])
    assert.throws(() => runtime.answer(card.requestId, { answers }), { code: 'invalid_answer' });
  runtime.answer(card.requestId, { answers: { pick: 'Second', many: ['x'], port: '8080', sure: 'false' } });
  assert.deepEqual(written.at(-1), { jsonrpc: '2.0', id: 'f1', result: { action: 'accept', content: { pick: 'b', many: ['x'], port: 8080, sure: false } } });
  runtime.answer((await told('request.opened', form('f2'))).requestId, { decision: 'deny' });
  assert.deepEqual(written.at(-1).result, { action: 'decline' });
  runtime.cancel((await told('request.opened', form('f3'))).requestId);
  assert.deepEqual(written.at(-1).result, { action: 'cancel' });
  // One that cannot be shown whole is refused, and agy asks in the chat.
  say(form('f4', { nested: { type: 'object' } }));
  await update('item.delta', reply('read'));
  assert.ok(written.at(-1).error);
  for (const event of events.all) assert.ok(validEvent(event), event.type);
});

test('choices with one title are told apart without a secret or a hidden character, and each answers its own value', async t => {
  const secret = 'synthetic-' + 'a'.repeat(36), { runtime, written, start, told } = await open(t, { sessionKey: secret });
  await start();
  const values = ['/srv/keep\u202Etxt.exe', secret, secret + 'b', 'v'.repeat(20000), 'x\u00ady'];
  const ask = async (id, items) => { const card = await told('request.opened', form(id, { many: { type: 'array', items } })); return [card.requestId, card.questions[0].options]; };
  const [requestId, options] = await ask('t1', { oneOf: values.map((value, index) => ({ const: value, title: index < 4 ? 'Delete' : 'Keep', description: 'why' })) });
  const labels = options.map(option => option.label);
  assert.deepEqual(labels.slice(0, 3).concat(labels[4]), ['Delete · /srv/keep\\u202etxt.exe', 'Delete · <secret>', 'Delete · <secret>b', 'Keep']);
  assert.ok(new Set(labels).size === 5 && labels.every(label => label.length <= 1010) && options.every(option => option.description === 'why'));
  runtime.answer(requestId, { answers: { many: labels } });
  assert.deepEqual(written.at(-1).result.content.many, values);
  assert.deepEqual((await ask('t2', { enum: [secret, '<secret>', 'x\u00ady'] }))[1].map(option => option.label), ['<secret> (1)', '<secret> (2)', 'x\\u00ady']);
});

test('a role is offered no form', async t => {
  const { written } = await open(t, { owner: 'dispatch' });
  assert.deepEqual(written[0].params.clientCapabilities, {});
});
