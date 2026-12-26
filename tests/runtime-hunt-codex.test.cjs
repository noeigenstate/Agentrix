const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createRequests } = require('../electron/features/codex-app-server/requests.cjs');
const { waitFor } = require('../scripts/wait.mjs');

test('allowing an MCP tool call, which Codex asks for with a form without fields, accepts it', () => {
  const writes = [], resolved = [];
  const api = createRequests({ respond: (id, result) => writes.push({ id, result }), reject() {} },
    { binding: { providerSessionId: 'thread', turnId: 'turn' }, publish: (type, payload) => { if (type === 'request.resolved') resolved.push(payload.resolution); } }, () => {});
  const ask = (id, properties) => api.open({ id, method: 'mcpServer/elicitation/request', params: { threadId: 'thread', turnId: 'turn', serverName: 'agentrix', mode: 'form',
    message: 'Allow the agentrix MCP server to run tool "start_role"?', requestedSchema: { type: 'object', properties } } });
  ask(1, {});
  api.answer(api.snapshot()[0].requestId, { decision: 'allow' });
  assert.deepEqual([writes, resolved], [[{ id: 1, result: { action: 'accept', content: {}, _meta: null } }], ['allowed']]);
  // A form with fields still needs them.
  ask(2, { pick: { type: 'string' } });
  assert.throws(() => api.answer(api.snapshot()[0].requestId, { decision: 'allow' }), /invalid_answer/);
});

// An in-process app-server with one finished turn, enough to free and wake its conversation.
function server(rollout) {
  const child = Object.assign(new EventEmitter(), { pid: 1000, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  child.kill = () => { if (child.exitCode === null) { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); } };
  const thread = { id: 'thread', turns: [], status: { type: 'idle' }, path: rollout };
  const opened = p => ({ thread, cwd: p.cwd, model: 'gpt', reasoningEffort: 'high', serviceTier: null, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'dangerFullAccess' } });
  const replies = { initialize: () => ({ userAgent: 'codex/0.180.0' }), 'config/read': () => ({ config: { mcp_servers: {} }, origins: {} }), 'thread/start': opened, 'thread/resume': opened,
    'thread/read': () => ({ thread }), 'thread/turns/list': () => ({ data: [{ id: 'old', status: 'completed', items: [] }], nextCursor: null }) };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const { id, method, params } of bytes.toString().trim().split('\n').map(JSON.parse)) {
      // The start's probe resumes without a thread and must be refused.
      if (method === 'thread/resume' && !params.threadId) child.stdout.write(JSON.stringify({ id, error: { code: -32602, message: 'missing threadId' } }) + '\n');
      else if (['turn/start', 'turn/steer', 'turn/interrupt'].includes(method)) child.stdout.write(JSON.stringify({ id, error: { code: -32602, message: 'missing threadId' } }) + '\n');
      else if (id != null) queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result: replies[method]?.(params) ?? { data: [] } }) + '\n'));
    }
    done();
  } });
  return child;
}

test('reading older history of a freed conversation asks the host to wake it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hunt-codex-')), rollout = path.join(dir, 'rollout.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(rollout, '');
  let starts = 0, asked = 0;
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'codex', spawnProcess: () => { starts++; return server(rollout); }, stopChild: async child => child.kill() });
  const session = runtime.create({ owner: 'gui', projectId: 'p', terminalId: 't', cwd: dir, env: { CODEX_HOME: dir }, permissions: 'full',
    requestWake: async () => { asked++; await session.wake(); } }, () => {});
  t.after(() => session.close());
  await session.resume({ providerSessionId: 'thread' });
  assert.equal(await session.park(), true, JSON.stringify(session.parkable()));
  await session.loadOlderHistory({ cursor: 'c1' }).catch(() => {});
  assert.deepEqual([asked, starts, session.parked], [1, 2, false]);
});

test('a permission change on a freed conversation waits for room: a stop starts nothing, and a wake under way is shared', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hunt-codex-')), rollout = path.join(dir, 'rollout.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(rollout, '');
  let starts = 0, clock = 1_000_000, freeIdle, room = null;
  const processBudget = { setFreeIdle(fn) { freeIdle = fn; }, async acquire(_kind, { signal, onWait }) {
    if (room) { signal.addEventListener('abort', () => room.reject(Object.assign(new Error('stopped'), { code: 'interrupted' }))); onWait({ reason: 'memory', freePercent: 6 }); await room.promise; }
    return () => {};
  } };
  const codex = createCodexRuntime({ resolveExecutable: async () => 'codex', spawnProcess: () => { starts++; return server(rollout); }, stopChild: async child => child.kill() });
  const router = createRouter({ claude: {}, codex, settings: { get: () => ({}) }, processBudget, now: () => clock, emit() {},
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: dir, env: { CODEX_HOME: dir }, permissions: 'full', providerSessionId: 'thread' }) });
  t.after(() => router.close());
  const { runtimeSessionId: session } = await router.start('t', { agent: 'codex', resume: true });
  clock += 61_000;
  assert.equal(await freeIdle(), 1);
  room = Promise.withResolvers();
  const stopped = assert.rejects(router.runOptions('t', session, { permissions: 'config' }));
  await waitFor(() => router.waitingFor('t'), 'the change waits for room');
  await router.interrupt('t', session);
  await stopped;
  assert.deepEqual([starts, router.isParked('t'), router.waitingFor('t')], [1, true, null]);
  room = Promise.withResolvers();
  const warmed = router.warm('t');
  await waitFor(() => router.waitingFor('t'), 'the wake waits for room');
  // What this server answers to the change itself does not matter here.
  const change = router.runOptions('t', session, { permissions: 'config' }).catch(() => {});
  room.resolve();
  assert.equal(await warmed, true);
  await change;
  assert.deepEqual([starts, router.isParked('t')], [2, false]);
});

test('real Codex: an MCP tool call the owner allows in an "ask" session runs', { skip: !process.env.AGENTRIX_REAL_CODEX && 'set AGENTRIX_REAL_CODEX', timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-hunt-codex-')), cwd = path.join(root, 'project'), script = path.join(root, 'mcp.cjs');
  fs.mkdirSync(cwd);
  fs.writeFileSync(script, `require('readline').createInterface({ input: process.stdin }).on('line', line => { const { id, method, params } = JSON.parse(line); if (id == null) return;
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agentrix', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'poke', description: 'poke', inputSchema: { type: 'object', properties: {} } }] } : method === 'tools/call' ? { content: [{ type: 'text', text: 'POKED' }] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); });`);
  const outputs = [], model = require('node:http').createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const data = JSON.parse(body), id = 'r' + Math.random().toString(36).slice(2), reply = data.input?.find(item => /_call_output$/.test(item.type));
    if (reply) outputs.push(JSON.stringify(reply.output));
    const tools = data.tools || data.input?.find(item => item.type === 'additional_tools')?.tools || [], exec = tools.find(tool => tool.type === 'custom' && tool.name === 'exec');
    const item = reply || !body.includes('POKE_NOW') ? { type: 'message', role: 'assistant', id: 'm' + id, content: [{ type: 'output_text', text: 'OFFLINE' }] }
      : exec ? { type: 'custom_tool_call', id: 'f' + id, call_id: 'c' + id, name: 'exec', input: 'text(JSON.stringify(await tools.mcp__agentrix__poke({})));' }
        : { type: 'function_call', id: 'f' + id, call_id: 'c' + id, namespace: 'mcp__agentrix', name: 'poke', arguments: '{}' };
    const frames = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const home = path.join(root, 'codex'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), `model = "gpt-6.1-sol"\nmodel_provider = "local"\n[model_providers.local]\nname = "Local"\nbase_url = "http://127.0.0.1:${model.address().port}/v1"\nwire_api = "responses"\nenv_key = "STANDIN_API_KEY"\n`);
  const env = { CODEX_HOME: home, USERPROFILE: root, HOME: root, TEMP: root, TMP: root, STANDIN_API_KEY: 'offline-key', PATH: path.dirname(process.execPath) };
  for (const name of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[name]) env[name] = process.env[name];
  const events = [], runtime = createCodexRuntime({ resolveExecutable: async () => process.env.AGENTRIX_REAL_CODEX });
  const session = runtime.create({ owner: 'gui', projectId: 'p', terminalId: 't', cwd, env, permissions: 'ask', roleServer: { command: process.execPath, args: [script] } }, event => {
    events.push(event);
    if (event.type === 'request.opened') session.answer(event.payload.requestId, { decision: 'allow' });
  });
  t.after(async () => { await session.close(); model.closeAllConnections(); model.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  await session.start();
  await session.send({ clientMessageId: 'm', text: 'POKE_NOW' });
  await waitFor(() => events.some(event => event.type === 'turn.completed'), 'the turn ends');
  assert.equal(events.filter(event => event.type === 'request.opened').length, 1);
  assert.match(outputs[0], /POKED/);
});
