const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createInstall, native, nativePolicy } = require('../electron/features/agy-acp/adapter.cjs');
const { createAgyRuntime, readActualModel } = require('../electron/features/agy-acp/index.cjs');
const { locateAgy, supportedExecutable } = require('../electron/features/agy-acp/locator.cjs');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { session, recordSession, fakeProcess } = require('./helpers/agy-runtime.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { agyProfileDir } = require('../electron/features/agy-acp/profile.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');

const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const { roleTools, notes } = adapterOf('agy');
const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
const roleServer = { command: process.execPath, args: ['role.cjs'], env: { ELECTRON_RUN_AS_NODE: '1' } };
const flash = { model: 'gemini-3.8-flash', effort: 'low' };
const input = (text, id = text) => ({ text, clientMessageId: id });

async function temporary(t) {
  const dir = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(tmpdir(), 'agy-acp-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function fake(t, spec = {}, scenario) {
  let runtime;
  t.after(() => runtime?.close());
  const dataDir = await temporary(t), trace = path.join(dataDir, 'trace.jsonl');
  const launched = session(dataDir, spec, { resolveExecutable: () => process.execPath, spawnProcess: fakeProcess(trace, scenario || 'normal') });
  runtime = launched.runtime;
  const wire = () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  return { ...launched, dataDir, wire };
}

async function sendTurn(runtime, events, text, id) {
  const done = events.wait(event => event.type === 'turn.completed');
  const idle = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  await runtime.send(input(text, id));
  const completion = await done;
  await idle;
  return completion;
}

test('a role sends ACP image blocks only when the connected tool offers image prompts', async t => {
  const input = { clientMessageId: 'room-picture', text: '保留原文', images: ['data:image/png;base64,AQID'] };
  const accepting = await fake(t, { owner: 'dispatch' });
  await accepting.runtime.start();
  const completed = accepting.events.wait(event => event.type === 'turn.completed');
  await accepting.runtime.send(input); await completed;
  const sent = accepting.wire().find(row => row.method === 'session/prompt');
  assert.deepEqual(sent.params.prompt, [{ type: 'text', text: input.text }, { type: 'image', mimeType: 'image/png', data: 'AQID' }]);
  const textOnly = await fake(t, { owner: 'dispatch' }, 'text-only');
  await textOnly.runtime.start();
  const result = await textOnly.runtime.send(input);
  assert.equal(result.status, 'rejected');
  assert.match(result.reason, /这个角色收不了图片.*Antigravity/);
  assert.ok(!textOnly.wire().some(row => row.method === 'session/prompt'));
});

test('finds agy on PATH and in its platform installation directory', async t => {
  const root = await temporary(t), pathFolder = path.join(root, 'path');
  const windows = process.platform === 'win32', name = windows ? 'agy.exe' : 'agy';
  const fallback = path.join(root, ...(windows ? ['agy', 'bin'] : ['.local', 'bin']));
  const home = windows ? { LOCALAPPDATA: root } : { HOME: root };
  for (const directory of [fallback, pathFolder]) {
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(path.join(directory, name), '', { mode: 0o755 });
  }
  assert.equal(fs.realpathSync.native(locateAgy({ ...home, PATH: pathFolder })), fs.realpathSync.native(path.join(pathFolder, name)));
  assert.equal(fs.realpathSync.native(locateAgy(home)), fs.realpathSync.native(path.join(fallback, name)));
  const install = createInstall(async () => ({ installed: true, version: '1.5.18', file: path.join(fallback, name), reason: null }));
  assert.equal(install.peek(), null);
  assert.equal((await install.refresh(home)).version, '1.5.18');
  assert.equal(install.peek().installed, true);
  assert.equal(await native.load(), createAgyRuntime);
  assert.equal(nativePolicy.transport, 'agy-acp');
});

test('skips Agentrix shims for role, owner and model catalog launches', async t => {
  const dataDir = await temporary(t), windows = process.platform === 'win32', name = windows ? 'agy.exe' : 'agy';
  const marked = path.join(dataDir, 'shims'), linked = path.join(dataDir, 'linked'), installed = path.join(dataDir, 'bin');
  const shim = path.join(marked, name), cli = path.join(installed, name);
  for (const directory of [marked, installed]) await fs.promises.mkdir(directory);
  for (const file of [shim, cli]) await fs.promises.writeFile(file, '', { mode: 0o755 });
  await fs.promises.writeFile(path.join(marked, '.agentrix-shims'), '');
  if (windows) await fs.promises.symlink(marked, linked, 'junction');
  else {
    await fs.promises.mkdir(linked);
    await fs.promises.symlink(shim, path.join(linked, name));
  }
  const env = { HOME: dataDir, LOCALAPPDATA: dataDir, PATH: [marked, linked].join(path.delimiter) };
  assert.equal(locateAgy(env), null);
  assert.equal(locateAgy({ ...env, PATH: [env.PATH, installed].join(path.delimiter) }), cli);
  const expectations = { code: 'agy_cli_required' }, spawnProcess = () => assert.fail('must not start the shim');
  for (const owner of [undefined, 'gui']) {
    const { runtime } = session(dataDir, { owner, env }, { spawnProcess });
    t.after(() => runtime.close());
    await assert.rejects(runtime.start(), expectations);
  }
  const factory = createAgyRuntime({ dataDir, spawnProcess });
  await assert.rejects(factory.models({ cwd: dataDir, env }), expectations);
});

test('starts and resumes with isolated ACP configuration', { timeout: 10000 }, async t => {
  const fresh = await fake(t, { ...flash, ...roleTools.config(roleServer), ...notes.startup('Role note').config }, 'unsafe-mode');
  assert.deepEqual(await fresh.runtime.start(), { providerSessionId: SESSION });
  const [{ launch }, initialize, open, ...settings] = fresh.wire();
  assert.equal(launch.acp, 'acp');
  assert.equal(launch.flag, '--gemini-dir');
  assert.equal(launch.autoUpdate, 'true');
  assert.equal(fs.realpathSync.native(launch.profile), fs.realpathSync.native(agyProfileDir({ dataDir: fresh.dataDir, projectId: 'project' })));
  assert.deepEqual(initialize.params, { protocolVersion: 1, clientCapabilities: {},
    clientInfo: { name: 'Agentrix', title: 'Agentrix', version: '0.0.0' } });
  assert.equal(open.method, 'session/new');
  assert.equal(fs.realpathSync.native(open.params.cwd), fresh.dataDir);
  assert.deepEqual(open.params.mcpServers, [{ name: 'agentrix_role', command: roleServer.command, args: roleServer.args,
    env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] }]);
  assert.equal(open.params._meta.antigravity.systemPrompt.append, 'Role note');
  assert.deepEqual(settings.map(row => [row.params.configId, row.params.value]), [['model', 'gemini-3.8-flash'], ['thought_level', 'low'], ['mode', 'default']]);
  assert.equal(fresh.runtime.snapshot().events.at(-1).transport, 'agy-acp');
  await fresh.runtime.close();

  const resumed = await fake(t, { model: 'agy:gpt-oss-120b-medium', effort: 'default', providerSessionId: SESSION, ...notes.startup('Already persisted').config });
  await recordSession(agyProfileDir({ dataDir: resumed.dataDir, projectId: 'project' }), SESSION);
  assert.deepEqual(await resumed.runtime.resume(), { providerSessionId: SESSION });
  const rows = resumed.wire();
  assert.equal(rows[2].method, 'session/resume');
  assert.equal(rows[2].params.sessionId, SESSION);
  assert.equal(rows[2].params._meta, undefined);
  assert.deepEqual(rows.slice(3).map(row => row.params.configId), ['model']);
  assert.equal(rows[3].params.value, 'gpt-oss-120b-medium');
});

test('configuration and a queued routing change keep the ACP runtime busy without background tasks', { timeout: 10000 }, async t => {
  const { runtime, events } = await fake(t, flash);
  await runtime.start();
  const rpc = runtime.connection.rpc, request = rpc.request.bind(rpc);
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const firstReply = Promise.withResolvers(), secondReply = Promise.withResolvers();
  rpc.request = async (method, params, ...rest) => {
    if (method === 'session/set_config_option' && params.configId === 'thought_level') {
      const [ready, reply] = params.value === 'high' ? [first, firstReply] : [second, secondReply];
      ready.resolve();
      await reply.promise;
    }
    return request(method, params, ...rest);
  };
  t.after(() => { firstReply.resolve(); secondReply.resolve(); });
  const configuring = runtime.setModelOptions({ effort: 'high' });
  await first.promise;
  assert.equal(runtime.snapshot().state, 'running');
  assert.deepEqual(runtime.activity(), { known: true, count: 0 });
  const queued = runtime.applyRouting({ effort: 'low' });
  firstReply.resolve();
  await second.promise;
  assert.equal(runtime.snapshot().state, 'running');
  const idle = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  secondReply.resolve();
  await Promise.all([configuring, queued, idle]);
  assert.equal(runtime.snapshot().state, 'idle');
  assert.equal(events.all.some(event => event.type === 'turn.started'), false);
});

test('agy never publishes or uses a model whose effort failed and can restore the model default', { timeout: 10000 }, async t => {
  const { runtime, events } = await fake(t, { ...flash, owner: 'gui' });
  await runtime.start();
  const rpc = runtime.connection.rpc, request = rpc.request.bind(rpc), before = events.all.length;
  rpc.request = async (method, params, ...rest) => {
    if (params.value === 'xhigh') throw new Error('effort refused');
    return request(method, params, ...rest);
  };
  const model = 'gemini-4-neon';
  await assert.rejects(runtime.applyRouting({ model, effort: 'xhigh' }), /effort refused/);
  assert.equal(events.all.slice(before).some(event => event.type === 'routing.updated'), false);
  assert.partialDeepStrictEqual(runtime.modelOptions(), flash);
  await sendTurn(runtime, events, 'NEXT');
  assert.deepEqual(runtime.routing.observed, { ...flash, fast: null }, 'the refused change left nothing behind');
  await runtime.applyRouting({ model, effort: 'low' });
  assert.partialDeepStrictEqual(await runtime.applyRouting({ model, effort: 'default' }), { model, effort: 'high' });
});

test('agy cancels before switching effort and ignores the old turn’s late output and model', { timeout: 10000 }, async t => {
  const { runtime, events, written, say, until, writeModel } = await startScriptedRole(t, { spec: { owner: 'gui' }, levels: ['low', 'default'] });
  const prompt = until('session/prompt'), cancelled = until('session/cancel'), configured = until('session/set_config_option');
  await runtime.send(input('first'));
  const { id } = await prompt;
  await writeModel(flash.model + '-low');
  const before = events.all.length;
  const changed = runtime.applyRouting({ model: flash.model, effort: 'default' });
  await cancelled;
  assert.equal(written.at(-1).method, 'session/cancel');
  say({ id, result: { stopReason: 'end_turn', usage: { outputTokens: 1 } } });
  const update = await configured;
  assert.deepEqual([update.params.configId, update.params.value], ['thought_level', 'default']);
  say({ id: update.id, result: { configOptions: runtime.options.map(row => row.id === 'thought_level' ? { ...row, currentValue: 'default' } : row) } });
  await changed;
  assert.equal(events.all.findLast(event => event.type === 'turn.completed').payload.status, 'interrupted');
  assert.deepEqual(events.all.slice(before).filter(event => event.type === 'routing.updated').map(event => event.payload.effective.effort), ['default']);
});

test('answers exact string IDs using structured tool intents', { timeout: 10000 }, async t => {
  const intents = [];
  const { runtime, events, wire } = await fake(t, { ...flash, ...roleTools.config(roleServer), owner: 'dispatch', allow: ['result.txt'], decidePermission: intent => {
    intents.push(intent);
    return intent.operation === 'edit' ? 'role_denied_edit' : null;
  } });
  await runtime.start();
  const done = await sendTurn(runtime, events, 'ALLOW');
  assert.equal(done.payload.status, 'completed');
  assert.equal(done.payload.terminalReason, 'end_turn');
  assert.equal(done.payload.error, null);
  assert.ok(events.all.some(event => event.type === 'worker.activity' && event.payload.confirmedAt));
  assert.ok(events.all.some(event => event.type === 'worker.activity' && event.payload.turnEndedAt));
  assert.deepEqual(done.payload.tokens, { input: 4274, cachedInput: 15976, cacheWrite: 0, output: 66, reasoning: 1 });
  const snapshot = runtime.snapshot().events;
  assert.ok(snapshot.some(event => event.type === 'item.upsert' && event.payload.kind === 'agent-message'
    && event.payload.status === 'completed' && event.payload.content.text === 'OK'));
  assert.ok(snapshot.some(event => event.type === 'item.upsert' && event.payload.kind === 'command'
    && event.payload.status === 'completed' && event.payload.content.output === 'PROBE_TOOL_RESULT_719'
    && event.payload.content.command === 'echo ACP_MARK'));
  assert.ok(events.all.some(event => event.type === 'item.delta' && event.payload.channel === 'reasoning-summary' && event.payload.text === 'Thought'));
  const usage = snapshot.find(event => event.type === 'usage.updated').payload;
  assert.deepEqual([usage.contextTokens, usage.contextWindow, usage.round.cachedInput, usage.costUsdMicros], [10220, 1048576, 15976, null]);
  assert.equal(await runtime.readActualModel(), 'gemini-3.8-flash-low');
  await sendTurn(runtime, events, 'DENY');
  await sendTurn(runtime, events, 'ROLE');
  await sendTurn(runtime, events, 'UNKNOWN');
  assert.deepEqual(intents.map(({ operation, command, paths }) => [operation, command, paths]), [
    ['command', 'echo ACP_MARK', []], ['edit', undefined, ['result.txt']],
  ]);
  assert.deepEqual(wire().filter(row => row.result).map(row => [row.id, row.result.outcome.optionId]), [
    ['jetski-acp-front:1', 'allow'], ['jetski-acp-front:2', 'deny'], ['jetski-acp-front:3', 'allow'], ['jetski-acp-front:4', 'deny'],
  ]);
  assert.ok(events.all.some(event => event.type === 'request.resolved' && event.payload.reason === 'role_denied_edit'));
  assert.ok(events.all.some(event => event.type === 'request.resolved' && event.payload.reason === 'unknown_tool'));
});

test('agy approvals apply the shared command and file policy and recognize SearchDirectory', async t => {
  const cwd = await temporary(t);
  const cases = [
    ['run_command', { CommandLine: 'npm test' }, null, null],
    ['run_command', { CommandLine: 'git status' }, null, null],
    ...['git commit -m fixture', 'git push', 'git reset --hard HEAD'].map(CommandLine => ['run_command', { CommandLine }, 'git_forbidden', 'git_forbidden']),
    ['find_by_name', { SearchDirectory: cwd }, null, null],
    ['find_by_name', { Pattern: '*.txt' }, null, null],
    ['grep_search', { SearchDirectory: path.dirname(cwd) }, null, null],
    ['write_file', { file_path: 'allowed.txt' }, 'read_only', null],
    ['write_file', { file_path: 'other.txt' }, 'read_only', 'outside_scope'],
    ['write_file', { file_path: '../other.txt' }, 'read_only', 'outside_worktree'],
    ['edit_file', { Path: path.join(cwd, 'allowed.txt'), Target: 'old', Replacement: 'new' }, 'read_only', null],
    ['edit_file', { Path: path.join(cwd, 'other.txt'), Target: 'old', Replacement: 'new' }, 'read_only', 'outside_scope'],
    ['edit_file', { Path: path.join(path.dirname(cwd), 'other.txt') }, 'read_only', 'outside_worktree'],
    ['edit_file', { Target: 'old', Replacement: 'new' }, 'read_only', 'invalid_path'],
    ['read_file', { Path: path.join(cwd, 'other.txt') }, null, null],
    ['read_file', { Path: path.join(path.dirname(cwd), 'other.txt') }, null, null],
    ['unknown', {}, 'unknown_tool', 'unknown_tool'],
    ['unknown_edit', { Path: path.join(cwd, 'allowed.txt') }, 'unknown_tool', 'unknown_tool'],
  ];
  for (const file of ['allowed.txt', 'other.txt']) await fs.promises.writeFile(path.join(cwd, file), 'old');
  for (const [tool, rawInput, readReason, writeReason] of cases) {
    for (const readOnly of [true, false]) {
      const response = Promise.withResolvers(), resolved = Promise.withResolvers();
      const approvals = createRequests({
        spec: { cwd, readOnly, allow: ['allowed.txt'], decidePermission: () => null },
        rpc: { respond: (_id, value) => response.resolve(value.outcome.optionId) },
        events: { publish(type, payload) { if (type === 'request.resolved') resolved.resolve(payload.reason); } },
        providerSessionId: () => SESSION, active: () => true, setState() {},
      });
      approvals.open({ id: 'request', method: 'session/request_permission', params: { sessionId: SESSION,
        toolCall: { name: tool, rawInput }, options: [{ optionId: 'allow' }, { optionId: 'deny' }] } });
      const reason = readOnly ? readReason : writeReason;
      assert.deepEqual(await Promise.all([response.promise, resolved.promise]), [reason ? 'deny' : 'allow', reason], tool);
    }
  }
});

test('an older agy is refused before launching a role or probing a catalog', async t => {
  const dataDir = await temporary(t);
  const installed = version => async () => ({ file: process.execPath, version });
  assert.equal(await supportedExecutable({}, installed('1.5.18')), process.execPath);
  const { factory, runtime, events } = session(dataDir, flash, {
    resolveExecutable: env => supportedExecutable(env, installed('1.5.17')), spawnProcess: () => assert.fail('outdated CLI must not start'),
  });
  t.after(() => runtime.close());
  await assert.rejects(runtime.start(), { code: 'agy_cli_outdated', message: /1\.5\.17.*1\.5\.18/ });
  await assert.rejects(factory.models({ cwd: dataDir }), { code: 'agy_cli_outdated' });
  assert.match(events.all.find(event => event.type === 'error').payload.message, /upgrade/);
});

test('project agy configuration warns about hooks and MCP and refuses a role server name collision before launch', async t => {
  const f = await fake(t, flash), folder = path.join(f.dataDir, '.agents');
  await fs.promises.mkdir(folder);
  await fs.promises.writeFile(path.join(folder, 'hooks.json'), '{}');
  const mcp = names => fs.promises.writeFile(path.join(folder, 'mcp_config.json'), JSON.stringify({ mcpServers: names }));
  await mcp({ fixture: {} });
  await f.runtime.start();
  assert.match(f.events.all.find(event => event.type === 'worker.notice')?.payload.text, /agy hooks and MCP servers.*approvals may have bypassed/);
  await f.runtime.close();
  await mcp({ agentrix_role: {} });
  const blocked = session(f.dataDir, flash, { resolveExecutable: () => assert.fail('conflict must refuse before launch') });
  t.after(() => blocked.runtime.close());
  await assert.rejects(blocked.runtime.start(), { code: 'agy_role_server_conflict', message: /agentrix_role conflicts/ });
});

test('a busy catalog directory does not discard probed rows and is removed on the next probe', { timeout: 10000 }, async t => {
  const { factory, dataDir } = await fake(t);
  const rm = fs.promises.rm;
  let leftover;
  const mock = t.mock.method(fs.promises, 'rm', async (folder, options) => {
    if (!leftover && path.basename(folder).startsWith('catalog-')) {
      leftover = folder;
      throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    }
    return rm(folder, options);
  });
  try {
    assert.equal((await factory.models({ cwd: dataDir })).length, 8);
    assert.ok(fs.existsSync(leftover));
    assert.equal((await factory.models({ cwd: dataDir })).length, 8);
    assert.deepEqual(await fs.promises.readdir(path.dirname(leftover)), []);
  } finally { mock.mock.restore(); }
});

test('blocks a second connection to the same session until the first closes', { timeout: 10000 }, async t => {
  const { dataDir, runtime } = await fake(t, flash);
  const options = { resolveExecutable: () => process.execPath, spawnProcess: fakeProcess(path.join(dataDir, 'resume.jsonl'), 'normal') };
  const resumed = () => session(dataDir, { ...flash, providerSessionId: SESSION }, options).runtime;
  const second = resumed(), third = resumed();
  await runtime.start();
  try {
    await assert.rejects(second.resume(), { code: 'agy_session_in_use' });
    await runtime.close();
    assert.deepEqual(await third.resume(), { providerSessionId: SESSION });
  } finally { await Promise.all([second.close(), third.close()]); }
});

// An agy that optionally answers initialize and leaves other calls to the test, in memory, so a fake clock drives every deadline.
// What it says reaches the connection at once, so each message re-arms the deadline before the clock moves on.
function scriptedAgy({ autoInitialize = true } = {}) {
  const child = new EventEmitter(), written = [], waiters = new Map();
  Object.assign(child, { stdin: new PassThrough(), stdout: new EventEmitter(), stderr: new PassThrough(), pid: 1 });
  const say = message => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`));
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      written.push(row);
      if (autoInitialize && row.method === 'initialize') say({ id: row.id, result: { protocolVersion: 1 } });
      const waiter = waiters.get(row.method);
      if (waiter) { waiters.delete(row.method); waiter(row); }
    }
  });
  const until = method => new Promise(resolve => waiters.set(method, resolve));
  // Lets the promise callbacks already queued run, without waiting on any clock.
  const settle = async () => { for (let step = 0; step < 50; step++) await null; };
  return { child, written, say, until, settle };
}

for (const lost of ['initialize', 'session/new', 'session/load', 'session/set_config_option']) {
  test(`automatic restore after agy exits awaiting ${lost} retries only outside the conversation request`, async t => {
    const cwd = await temporary(t), resume = lost === 'session/load' || lost === 'session/set_config_option';
    const open = resume ? 'session/load' : 'session/new';
    if (resume) await recordSession(cwd, SESSION);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = scriptedAgy({ autoInitialize: lost !== 'initialize' }), next = scriptedAgy();
    const peers = [first, next];
    const agy = createAgyRuntime({ resolveExecutable: () => 'agy', spawnProcess: () => peers.shift().child, stopChild() {} });
    const router = createRouter({ agy, claude: {}, settings: { get: () => ({}) }, emit() {},
      resolveSpec: terminalId => ({ terminalId, owner: 'gui', projectId: 'p', cwd, geminiDir: cwd, providerSessionId: resume ? SESSION : null }) });
    t.after(() => router.close());
    const written = first.until(lost);
    const opening = router.start('t', { agent: 'agy', resume, restoring: true });
    if (lost === 'session/set_config_option') {
      first.say({ id: (await first.until(open)).id, result: { configOptions: [{ id: 'mode', currentValue: 'auto' }] } });
    }
    await written;
    first.child.emit('exit', 1);
    await first.settle();
    t.mock.timers.tick(1000);
    if (lost === open) {
      await assert.rejects(opening, { code: 'process_exited', uncertain: true });
      assert.equal(peers.length, 1);
    } else {
      next.say({ id: (await next.until(open)).id, result: { sessionId: SESSION } });
      await opening;
      assert.deepEqual([peers.length, router.snapshot('t').state], [0, 'idle']);
    }
  });
}

async function resumeScripted(t, spec = {}, scriptOptions = {}) {
  const agy = scriptedAgy(scriptOptions), dataDir = await temporary(t);
  const fullSpec = { owner: 'gui', providerSessionId: SESSION, geminiDir: path.join(dataDir, 'profile'), ...spec };
  await recordSession(fullSpec.geminiDir, SESSION);
  const { runtime, events } = session(dataDir, fullSpec,
    { resolveExecutable: () => 'agy', spawnProcess: () => agy.child, stopChild: async () => {} });
  t.after(() => runtime.close());
  const openMethod = fullSpec.owner === 'gui' ? 'session/load' : 'session/resume';
  const loaded = scriptOptions.autoInitialize === false ? null : agy.until(openMethod);
  const init = scriptOptions.autoInitialize === false ? agy.until('initialize') : null;
  const resumed = runtime.resume();
  return { ...agy, runtime, events, resumed, ...(loaded ? { load: await loaded } : {}), ...(init ? { init: await init } : {}) };
}

test('agy owner replay keeps pictures with their text and keeps an unavailable picture as a message', async t => {
  const { say, load, resumed, runtime } = await resumeScripted(t);
  const chunk = (content, sessionUpdate = 'user_message_chunk') => say({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate, content } } });
  const next = () => chunk({ type: 'text', text: 'OK' }, 'agent_message_chunk');
  const image = { type: 'image', mimeType: 'image/png', data: 'AQID' };
  chunk({ type: 'text', text: 'look ' }); chunk(image); chunk({ type: 'text', text: 'here' });
  chunk({ ...image, mimeType: 'image/webp', data: 'BAUG' }); next();
  chunk(image); next(); chunk({ type: 'image', uri: 'file:///missing.png' }); next();
  chunk({ ...image, data: 'bad@data' }); next(); chunk({ ...image, data: 'A'.repeat(1024 * 1024 + 4) });
  say({ id: load.id, result: { sessionId: SESSION, configOptions: [{ id: 'mode', currentValue: 'default', options: [] }] } });
  await resumed;
  const items = runtime.snapshot().events.filter(event => event.payload.kind === 'user-message');
  assert.deepEqual(items.map(event => event.payload.content), [
    { text: 'look here', images: ['data:image/png;base64,AQID', 'data:image/webp;base64,BAUG'] },
    { text: '', images: ['data:image/png;base64,AQID'] },
    ...Array(3).fill({ text: '', images: [], imagesOmitted: true }),
  ]);
});

test('a resume waits for agy as long as it replays, and fails once after a silence of thirty seconds without trying again', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replaying = await resumeScripted(t);
  for (let step = 0; step < 4; step++) {
    t.mock.timers.tick(20000);
    replaying.say({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `old ${step}` } } } });
  }
  replaying.say({ id: replaying.load.id, result: { sessionId: SESSION, configOptions: [{ id: 'mode', currentValue: 'default', options: [] }] } });
  assert.deepEqual(await replaying.resumed, { providerSessionId: SESSION }, 'eighty seconds of replay is not a timeout');
  await replaying.runtime.close();

  const silent = await resumeScripted(t);
  let settled = false;
  silent.resumed.catch(() => {}).finally(() => { settled = true; });
  t.mock.timers.tick(29999);
  await silent.settle();
  assert.equal(settled, false, 'agy 1.5.21 needs about five seconds before any reply: the old eight-second deadline is gone');
  t.mock.timers.tick(1);
  await assert.rejects(silent.resumed, { code: 'rpc_timeout', uncertain: true });
  t.mock.timers.tick(120000);
  await silent.settle();
  assert.equal(silent.written.filter(row => row.method === 'session/load').length, 1, 'no second attempt');
  assert.equal(silent.runtime.snapshot().state, 'failed');
});

test('initialize and startup configuration use the silence deadline and survive waits longer than eight seconds', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const choices = [
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }] },
  ];
  const slow = await resumeScripted(t, { model: 'gemini-3.8-flash', effort: 'low' }, { autoInitialize: false });
  t.mock.timers.tick(15000);
  await slow.settle();
  const loadWait = slow.until('session/load');
  slow.say({ id: slow.init.id, result: { protocolVersion: 1 } });
  const load = await loadWait;
  const modelWait = slow.until('session/set_config_option');
  slow.say({ id: load.id, result: { sessionId: SESSION, configOptions: choices } });
  const modelReq = await modelWait;
  assert.deepEqual([modelReq.params.configId, modelReq.params.value], ['model', 'gemini-3.8-flash']);
  t.mock.timers.tick(15000);
  await slow.settle();
  const effortWait = slow.until('session/set_config_option');
  const afterModel = [{ ...choices[0], currentValue: 'gemini-3.8-flash' }, choices[1], choices[2]];
  slow.say({ id: modelReq.id, result: { configOptions: afterModel } });
  const effortReq = await effortWait;
  assert.deepEqual([effortReq.params.configId, effortReq.params.value], ['thought_level', 'low']);
  t.mock.timers.tick(15000);
  await slow.settle();
  const afterEffort = [afterModel[0], { ...choices[1], currentValue: 'low' }, choices[2]];
  slow.say({ id: effortReq.id, result: { configOptions: afterEffort } });
  assert.deepEqual(await slow.resumed, { providerSessionId: SESSION });
  await slow.runtime.close();

  const stuck = await resumeScripted(t, {}, { autoInitialize: false });
  t.mock.timers.tick(30000);
  await assert.rejects(stuck.resumed, { code: 'rpc_timeout', uncertain: false });
});

test('resuming skips unchanged config values and falls back with a non-fatal notice when saved options are unavailable or rejected', { timeout: 10000 }, async t => {
  const carbonOptions = [
    { id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'medium', name: 'medium' }, { value: 'high', name: 'high' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }] },
  ];

  const unchanged = await resumeScripted(t, { model: 'agy:gemini-4-carbon', effort: 'high' });
  unchanged.say({ id: unchanged.load.id, result: { sessionId: SESSION, configOptions: carbonOptions } });
  assert.deepEqual(await unchanged.resumed, { providerSessionId: SESSION });
  assert.deepEqual(unchanged.written.filter(row => row.method === 'session/set_config_option'), []);
  const unchangedRouting = unchanged.events.all.find(event => event.type === 'routing.updated')?.payload;
  assert.equal(unchangedRouting.reason, 'model_unverified');
  assert.equal(unchangedRouting.notice, undefined);
  await unchanged.runtime.close();

  const retired = await resumeScripted(t, { model: 'agy:gemini-retired-1', effort: 'xhigh' });
  retired.say({ id: retired.load.id, result: { sessionId: SESSION, configOptions: carbonOptions } });
  assert.deepEqual(await retired.resumed, { providerSessionId: SESSION });
  assert.equal(retired.runtime.snapshot().state, 'idle');
  assert.deepEqual(retired.written.filter(row => row.method === 'session/set_config_option'), []);
  assert.equal(retired.events.all.some(event => event.type === 'error'), false);
  const retiredRouting = retired.events.all.findLast(event => event.type === 'routing.updated')?.payload;
  assert.deepEqual(retiredRouting.effective, { model: 'gemini-4-carbon', effort: 'high', fast: false });
  assert.equal(retiredRouting.reason, 'model_fallback');
  assert.equal(retiredRouting.notice, '设置的是 gemini-retired-1 · xhigh，实际运行的是 Gemini 4 Carbon · high。');
  await retired.runtime.close();

  const rejected = await resumeScripted(t, { owner: 'dispatch', model: 'gemini-3.8-flash', effort: 'high' });
  const setReq = rejected.until('session/set_config_option');
  rejected.say({ id: rejected.load.id, result: { sessionId: SESSION, configOptions: carbonOptions } });
  rejected.say({ id: (await setReq).id, error: { code: -32602, message: 'Model deprecated' } });
  assert.deepEqual(await rejected.resumed, { providerSessionId: SESSION });
  assert.equal(rejected.runtime.snapshot().state, 'idle');
  assert.equal(rejected.events.all.find(event => event.type === 'routing.updated')?.payload.notice, '原来的模型 gemini-3.8-flash 已不可用，当前继续使用 Gemini 4 Carbon。');
  assert.equal(rejected.events.all.find(event => event.type === 'worker.notice')?.payload.text, '原来的模型 gemini-3.8-flash 已不可用，当前继续使用 Gemini 4 Carbon。');
  await rejected.runtime.close();

  const effortOnly = await resumeScripted(t, { model: 'gemini-4-carbon', effort: 'xhigh' });
  effortOnly.say({ id: effortOnly.load.id, result: { sessionId: SESSION, configOptions: carbonOptions } });
  assert.deepEqual(await effortOnly.resumed, { providerSessionId: SESSION });
  assert.deepEqual(effortOnly.written.filter(row => row.method === 'session/set_config_option'), []);
  const effortRouting = effortOnly.events.all.findLast(event => event.type === 'routing.updated')?.payload;
  assert.equal(effortRouting.reason, 'model_fallback');
  assert.equal(effortRouting.notice, '原来的思考强度 xhigh 已不可用，当前继续使用 high。');
  await effortOnly.runtime.close();
});

test('startup and resume errors map each real cause to a plain message without advising a new conversation', { timeout: 10000 }, async t => {
  const { translate } = require('../electron/i18n.cjs');
  const spec = { providerSessionId: SESSION };

  const missing = await resumeScripted(t);
  missing.say({ id: missing.load.id, error: { code: -32002, message: 'Session not found' } });
  const missingError = await missing.resumed.catch(error => error);
  assert.equal(missingError.code, 'agy_session_not_found');
  assert.equal(nativePolicy.startupMessage(missingError, spec), 'Google Antigravity CLI（agy）确认找不到这条对话，已无法接回（原对话可能已被删除或清理）。');
  await missing.runtime.close();

  const exited = await resumeScripted(t);
  exited.child.emit('exit', 1);
  const exitedError = await exited.resumed.catch(error => error);
  assert.equal(exitedError.code, 'process_exited');
  assert.equal(nativePolicy.startupMessage(exitedError, spec), 'Google Antigravity CLI（agy）进程意外退出，请重试。');
  await exited.runtime.close();

  const cases = [
    [Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout', waitedMs: 30000 }), 'Google Antigravity CLI（agy）等待 30 秒后仍未回应，请重试。'],
    [Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout' }), 'Google Antigravity CLI（agy）等待回应超时，请重试。'],
    [Object.assign(new Error('frame_limit'), { code: 'frame_limit' }), 'Google Antigravity CLI（agy）返回的单条内容过大，超出通信上限，暂时无法加载。'],
    [Object.assign(new Error('disconnected'), { code: 'disconnected' }), '与 Google Antigravity CLI（agy）的连接已断开，请重试。'],
    [Object.assign(new Error('rpc_rejected'), { code: -32000, serverMessage: 'Internal server error' }), '暂时无法连回 Google Antigravity CLI（agy）会话，请重试。'],
  ];
  for (const [error, expected] of cases) {
    const message = nativePolicy.startupMessage(error, spec);
    assert.equal(message, expected);
    assert.doesNotMatch(message, /开始新的对话|无法接回/);
    assert.doesNotMatch(translate('en', message), /[\u4e00-\u9fff]/, `English translation missing for: ${message}`);
  }
  assert.equal(nativePolicy.missingResume, '没有找到可恢复的 Google Antigravity CLI（agy）会话。');
  assert.doesNotMatch(nativePolicy.missingResume, /开始新的对话/);
  for (const phrase of [
    nativePolicy.missingResume,
    nativePolicy.startupMessage(missingError, spec),
    nativePolicy.startupMessage(exitedError, spec),
    '原来的模型 gemini-retired-1 已不可用，当前继续使用 Gemini 4 Carbon。',
    '原来的思考强度 xhigh 已不可用，当前继续使用 high。',
  ]) {
    assert.doesNotMatch(translate('en', phrase), /[\u4e00-\u9fff]/, `English translation missing for: ${phrase}`);
  }
});

test('interactive answers and cancellation resolve each approval once', { timeout: 10000 }, async t => {
  const { runtime, events, wire } = await fake(t);
  await runtime.start();
  const request = () => events.wait(event => event.type === 'request.opened');
  let opened = request(), finished = sendTurn(runtime, events, 'ALLOW', 'accepted');
  const first = (await opened).payload.requestId;
  assert.equal(runtime.workerIntent(first).command, 'echo ACP_MARK');
  runtime.answer(first, { decision: 'allow' });
  assert.throws(() => runtime.answer(first, { decision: 'allow' }), { code: 'request_expired' });
  await finished;
  opened = request();
  finished = sendTurn(runtime, events, 'ALLOW', 'denied');
  runtime.cancel((await opened).payload.requestId);
  await finished;
  assert.deepEqual(runtime.snapshot().requests, []);
  assert.deepEqual(wire().filter(row => row.result).map(row => row.result.outcome.optionId), ['allow', 'deny']);
});

test('interrupts a waiting turn and sends the next prompt on the same session', { timeout: 10000 }, async t => {
  const { runtime, events, wire } = await fake(t, { allow: ['one.txt', 'two.txt'], decidePermission: () => new Promise(() => {}) });
  await runtime.start();
  const opened = ['call_1', 'call_2'].map(id => events.wait(event => event.type === 'request.opened' && event.payload.providerData.itemId === id));
  const cancelled = sendTurn(runtime, events, 'CANCEL_MULTIPLE');
  const pending = await Promise.all(opened);
  await runtime.interrupt();
  assert.equal((await cancelled).payload.status, 'interrupted');
  for (const { payload } of pending) assert.throws(() => runtime.cancel(payload.requestId), { code: 'request_expired' });
  assert.deepEqual(runtime.snapshot().requests, []);
  assert.equal((await sendTurn(runtime, events, 'NEXT')).payload.status, 'completed');
  assert.deepEqual(wire().filter(row => row.method === 'session/cancel'), [{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION } }]);
  assert.deepEqual(wire().filter(row => row.result), ['jetski-acp-front:1', 'jetski-acp-front:2']
    .map(id => ({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })));
});

test('process exit leaves sent input unknown and rejects unsent queued input', { timeout: 10000 }, async t => {
  const { runtime, events } = await fake(t, { decidePermission: () => new Promise(() => {}) });
  await runtime.start();
  const published = events.wait(event => event.type === 'request.opened');
  const disconnected = events.wait(event => event.type === 'session.state' && event.payload.state === 'disconnected');
  await runtime.send(input('EXIT'));
  await published;
  assert.equal((await runtime.send(input('NEXT'))).status, 'queued');
  await disconnected;
  assert.deepEqual(runtime.snapshot().requests, []);
  assert.equal((await runtime.send(input('EXIT'))).status, 'unknown');
  assert.equal((await runtime.send(input('NEXT'))).status, 'rejected');
  assert.equal(events.all.filter(event => event.type === 'turn.started').length, 1);
  assert.equal(events.all.find(event => event.type === 'turn.completed').payload.status, 'unknown');
});

test('a process exit after the prompt response preserves the completed turn', { timeout: 10000 }, async t => {
  const { runtime, events } = await fake(t, flash);
  await runtime.start();
  const completed = events.wait(event => event.type === 'turn.completed');
  const disconnected = events.wait(event => event.type === 'session.state' && event.payload.state === 'disconnected');
  await runtime.send(input('EXIT_AFTER_REPLY'));
  assert.equal((await completed).payload.status, 'completed');
  await disconnected;
  assert.equal((await runtime.send(input('EXIT_AFTER_REPLY'))).status, 'consumed');
});

test('probes model choices without a prompt and verifies models from transcripts', { timeout: 10000 }, async t => {
  const { factory, runtime, events, dataDir, wire } = await fake(t, { ...flash, model: 'agy:gemini-3.8-flash' });
  const standard = ['low', 'medium', 'high'], extended = [...standard, 'xhigh'];
  const expected = [
    ['gemini-4-neon', 'Gemini 4 Neon', extended],
    ['gemini-4-carbon', 'Gemini 4 Carbon', standard],
    ['gemini-4-argon', 'Gemini 4 Argon', standard],
    ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', extended],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash', standard],
    ['agy:claude-opus-5-5', 'Claude Opus 5.5', standard],
    ['agy:claude-sonnet-5-5', 'Claude Sonnet 5.5', standard],
    ['agy:gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', ['default']],
  ];
  assert.deepEqual(await factory.models({ cwd: dataDir }), expected.map(([model, label, efforts], index) => ({
    model, label, efforts, defaultEffort: efforts.includes('high') ? 'high' : 'default', fast: false, isDefault: index === 0,
  })));
  const probeRequests = wire().slice(1);
  const probedIds = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', flash.model, 'claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b-medium'];
  assert.deepEqual(probeRequests.map(row => row.method), ['initialize', 'session/new', ...probedIds.map(() => 'session/set_config_option'), 'session/close']);
  assert.deepEqual(probeRequests.slice(2, -1).map(row => row.params.value), probedIds);
  assert.deepEqual(await fs.promises.readdir(path.join(dataDir, 'agy')), []);
  await runtime.start();
  assert.equal(wire().findLast(row => row.params?.configId === 'model').params.value, flash.model);
  assert.equal(await runtime.readActualModel(), null);
  assert.equal(await readActualModel(wire()[0].launch.profile, '../settings'), null);
  await sendTurn(runtime, events, 'NEXT');
  const routing = () => runtime.snapshot().events.find(event => event.type === 'routing.updated').payload;
  assert.equal(routing().effective.model, flash.model);
  assert.deepEqual(routing().observed, { model: flash.model, effort: flash.effort, fast: null });
  await sendTurn(runtime, events, 'NO_TRANSCRIPT');
  assert.equal(routing().reason, 'model_unverified');
  assert.equal(routing().observed.model, null);
});

test('internal system turns in agy-acp publish automatic origin and content.internal', { timeout: 10000 }, async t => {
  const { runtime, events } = await fake(t, flash);
  await runtime.start();
  const done = events.wait(event => event.type === 'turn.completed');
  const idle = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  await runtime.send({ clientMessageId: 'ci-wake-1', text: 'NEXT', internal: true });
  await done;
  await idle;
  const started = events.all.find(event => event.type === 'turn.started' && event.payload.clientMessageId === 'ci-wake-1');
  const item = events.all.find(event => event.type === 'item.upsert' && event.payload.kind === 'user-message'
    && event.payload.content.clientMessageId === 'ci-wake-1');
  assert.equal(started?.payload.origin, 'automatic');
  assert.equal(item?.payload.content.internal, true);
  assert.equal(runtime.snapshot().events.find(event => event.itemId === item.itemId)?.payload.content.internal, true);
});

test('agy replay prioritizes ACP timestamps, aligns transcript tail, buffers drops and stays before restart', () => {
  const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
  const make = now => {
    const published = [];
    const events = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => published.push(event), now);
    return { published, replay: turnItems(events, 'turn-r', true) };
  };
  const acp = make(() => 99999);
  const t1 = Date.parse('2026-11-20T10:00:00Z'), t2 = Date.parse('2026-11-20T10:01:00Z'), t3 = Date.parse('2026-11-20T10:02:00Z');
  acp.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q' }, timestamp: '2026-11-20T10:00:00Z' });
  acp.replay.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', rawInput: { CommandLine: 'ls' }, status: 'completed', occurredAtMs: t2 });
  acp.replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } }, { createdAt: '2026-11-20T10:02:00Z' });
  assert.equal(acp.published.length, 0);
  acp.replay.finish('completed', { nowMs: 99999 });
  assert.deepEqual(acp.published.map(event => event.occurredAtMs), [t1, t2, t3]);

  const aligned = make(() => 999999);
  aligned.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second turn' } });
  aligned.replay.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
  aligned.replay.update({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'read_file', rawInput: { Path: 'a.js' }, status: 'completed' });
  aligned.replay.drop(4096);
  aligned.replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second reply' } });
  assert.equal(aligned.published.length, 0, 'dropped frames stay buffered until replay finish');
  aligned.replay.finish('completed', {
    nowMs: 999999,
    transcript: {
      events: [
        { kind: 'user-message', at: 1000, text: 'First turn dropped by cap' },
        { kind: 'agent-message', at: 1500, text: 'First reply' },
        { kind: 'user-message', at: 2000, text: 'Second turn' },
        { kind: 'tool', at: 2600, tool: 'read_file' },
        { kind: 'agent-message', at: 3200, text: 'Second reply' },
      ],
      firstAt: 1000, lastAt: 3200, mtimeMs: 3200, birthtimeMs: 1000,
    },
  });
  assert.deepEqual(aligned.published.map(event => [event.type, event.replay, event.occurredAtMs]), [
    ['item.upsert', true, 2000], ['item.upsert', true, 2300], ['item.upsert', true, 2600], ['item.dropped', true, 2900], ['item.upsert', true, 3200],
  ]);

  const mtimeOnly = make(() => 9000);
  mtimeOnly.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'One' } });
  mtimeOnly.replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Two' } });
  mtimeOnly.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Three' } });
  mtimeOnly.replay.finish('completed', { nowMs: 9000, transcript: { events: [], firstAt: null, lastAt: null, birthtimeMs: 4000.7, mtimeMs: 6000.9 } });
  assert.deepEqual(mtimeOnly.published.map(event => event.occurredAtMs), [4000, 5000, 6000]);

  const clampedSession = make(() => 10000);
  clampedSession.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'U1' } });
  clampedSession.replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A1' } });
  clampedSession.replay.finish('completed', { nowMs: 10000, sessionEndMs: 10000 });
  assert.deepEqual(clampedSession.published.map(event => event.occurredAtMs), [9998, 9999]);

  const fallback = make(() => 10000);
  fallback.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'U1' } });
  fallback.replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A1' } });
  fallback.replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'U2' } });
  fallback.replay.finish('completed', { nowMs: 10000 });
  assert.deepEqual(fallback.published.map(event => event.occurredAtMs), [9997, 9998, 9999]);
});

async function startScriptedRole(t, { now = Date.now, spec = {}, stopChild = async () => {}, levels = [flash.effort] } = {}) {
  const agy = scriptedAgy(), dataDir = await temporary(t), profile = path.join(dataDir, 'profile');
  const { runtime, events } = session(dataDir, { ...flash, geminiDir: profile, ...spec },
    { resolveExecutable: () => 'agy', spawnProcess: () => agy.child, stopChild, now });
  t.after(() => runtime.close());
  const opened = agy.until('session/new');
  const starting = runtime.start();
  const options = [
    { id: 'model', currentValue: flash.model, options: [{ value: flash.model, name: 'Gemini 3.8 Flash' }] },
    { id: 'thought_level', currentValue: flash.effort, options: levels.map(value => ({ value, name: value })) },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }] },
  ];
  agy.say({ id: (await opened).id, result: { sessionId: SESSION, configOptions: options } });
  await starting;
  const update = payload => agy.say({ method: 'session/update', params: { sessionId: SESSION, update: payload } });
  const writeModel = async model => {
    const folder = path.join(profile, 'antigravity-cli', 'brain', SESSION, '.system_generated', 'logs');
    await fs.promises.mkdir(folder, { recursive: true });
    await fs.promises.appendFile(path.join(folder, 'transcript_full.jsonl'), `${JSON.stringify({ type: 'PLANNER_RESPONSE', model })}\n`);
  };
  return { ...agy, runtime, events, profile, update, writeModel };
}

test('verifies actual agy model mid-turn on first update without duplicate reports', { timeout: 10000 }, async t => {
  const { runtime, events, say, until, settle, update, writeModel } = await startScriptedRole(t);
  let reads = 0, pendingRead = Promise.resolve();
  const realRead = fs.createReadStream;
  const mock = t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = realRead(file, options);
    if (String(file).endsWith('transcript_full.jsonl')) {
      reads += 1;
      pendingRead = new Promise(resolve => stream.once('close', resolve));
    }
    return stream;
  });
  t.after(() => mock.mock.restore());

  const prompt1 = until('session/prompt');
  await runtime.send(input('early', 'early'));
  const req1 = await prompt1;
  await writeModel('gemini-3.8-flash-low');
  const verified1 = events.wait(event => event.type === 'routing.updated' && event.payload.observed.model === flash.model);
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
  const firstRouting = await verified1;
  await pendingRead;
  assert.deepEqual(firstRouting.payload.observed, { model: flash.model, effort: flash.effort, fast: null });
  assert.equal(firstRouting.payload.reason, null);
  assert.equal(events.all.some(event => event.type === 'turn.completed'), false, 'must report before turn ends');
  const readsAfterVerify = reads;
  update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'read_file', rawInput: { Path: 'a.txt' }, status: 'in_progress' });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
  await settle();
  assert.equal(reads, readsAfterVerify, 'stops mid-turn reads once verified');
  const done1 = events.wait(event => event.type === 'turn.completed');
  const idle1 = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  say({ id: req1.id, result: { stopReason: 'end_turn' } });
  assert.equal((await done1).payload.status, 'unknown');
  await idle1;
  const confirmed1 = events.all.filter(event => event.type === 'routing.updated' && event.payload.observed.model === flash.model);
  assert.equal(confirmed1.length, 1, 'same model reported once per turn');

  const prompt2 = until('session/prompt');
  await runtime.send(input('later-phase', 'later-phase'));
  const req2 = await prompt2;
  const beforeTurn2 = events.all.length;
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Still streaming' } });
  await pendingRead;
  await settle();
  assert.equal(events.all.slice(beforeTurn2).some(event => event.type === 'routing.updated' && event.payload.observed.model), false);
  await writeModel('gemini-3.8-flash-low');
  const verified2 = events.wait(event => event.type === 'routing.updated' && event.payload.observed.model === flash.model);
  update({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'read_file', rawInput: { Path: 'b.txt' }, status: 'in_progress' });
  await verified2;
  assert.equal(events.all.filter(event => event.type === 'turn.completed').length, 1, 'second turn reports before completing');
  const done2 = events.wait(event => event.type === 'turn.completed');
  const idle2 = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  say({ id: req2.id, result: { stopReason: 'end_turn' } });
  assert.equal((await done2).payload.status, 'unknown');
  await idle2;
  const confirmed2 = events.all.slice(beforeTurn2).filter(event => event.type === 'routing.updated' && event.payload.observed.model === flash.model);
  assert.equal(confirmed2.length, 1);
});

test('throttles unwritten mid-turn probes, keeps turn-end fallback, and survives read errors', { timeout: 10000 }, async t => {
  let clock = 1000, reads = 0, failReads = false, pendingRead = Promise.resolve();
  const { runtime, events, say, until, settle, update, writeModel } = await startScriptedRole(t, { now: () => clock });
  const realRead = fs.createReadStream;
  const mock = t.mock.method(fs, 'createReadStream', (file, options) => {
    if (String(file).endsWith('transcript_full.jsonl')) {
      reads += 1;
      if (failReads) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      const stream = realRead(file, options);
      pendingRead = new Promise(resolve => stream.once('close', resolve));
      return stream;
    }
    return realRead(file, options);
  });
  t.after(() => mock.mock.restore());

  const prompt1 = until('session/prompt');
  await runtime.send(input('throttled', 'throttled'));
  const req1 = await prompt1;
  const turn1Start = events.all.length;
  for (let i = 0; i < 15; i += 1) update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `t${i}` } });
  await pendingRead;
  await settle();
  assert.equal(reads, 1, 'rapid updates in same phase trigger one read');
  update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'read_file', rawInput: { Path: 'a.txt' }, status: 'in_progress' });
  await pendingRead;
  await settle();
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part 1' } });
  await pendingRead;
  await settle();
  for (let step = 0; step < 5; step += 1) {
    clock += 10000;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `part ${step + 2}` } });
    await pendingRead;
    await settle();
  }
  assert.equal(reads, 4, 'mid-turn probes stay bounded across long turns');
  assert.equal(events.all.slice(turn1Start).some(event => event.type === 'routing.updated' && event.payload.observed.model), false);

  await writeModel('gemini-3.8-flash-low');
  const done1 = events.wait(event => event.type === 'turn.completed');
  const idle1 = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  say({ id: req1.id, result: { stopReason: 'end_turn' } });
  assert.equal((await done1).payload.status, 'unknown');
  await idle1;
  assert.deepEqual(runtime.snapshot().events.find(event => event.type === 'routing.updated').payload.observed,
    { model: flash.model, effort: flash.effort, fast: null }, 'turn-end fallback still verifies model');

  failReads = true;
  const prompt2 = until('session/prompt');
  await runtime.send(input('read-error', 'read-error'));
  const req2 = await prompt2;
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thought' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still OK' } });
  await settle();
  const done2 = events.wait(event => event.type === 'turn.completed');
  const idle2 = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  say({ id: req2.id, result: { stopReason: 'end_turn' } });
  assert.equal((await done2).payload.status, 'unknown');
  await idle2;
  assert.equal(events.all.some(event => event.type === 'error'), false);
  assert.equal(runtime.snapshot().events.find(event => event.type === 'routing.updated').payload.reason, 'model_unverified');
});

test('agy owner snapshots keep pictures, including pictures alone, and mark ones too large for the event', async t => {
  const { runtime, events, say, until, update } = await startScriptedRole(t, { spec: { owner: 'gui' } });
  const images = ['data:image/jpeg;base64,AQID'], caption = { ...input('look'), images }, picture = { ...input('', 'picture'), images };
  const large = { ...input('', 'large'), images: ['data:image/png;base64,' + 'A'.repeat(1024 * 1024)] };
  for (const message of [caption, picture, large]) {
    const prompt = until('session/prompt'), idle = events.wait(event => event.payload.state === 'idle');
    await runtime.send(message.text ? { ...message, roomNote: 'for the model only' } : message);
    const { id } = await prompt;
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/jpeg', data: 'AQID' } });
    say({ id, result: { stopReason: 'end_turn' } });
    await idle;
  }
  const items = runtime.snapshot().events.filter(event => event.payload.kind === 'user-message');
  assert.deepEqual(items.map(event => event.payload.content), [caption, picture, { ...input('', 'large'), images: [], imagesOmitted: true, missingImages: 1 }]);
});

test('an agy owner stop keeps each unstarted message once, including on disconnect, and never returns an internal message', async t => {
  const { runtime, events, until, child } = await startScriptedRole(t, { spec: { owner: 'gui' } });
  const prompt = until('session/prompt'), waiting = { ...input('later'), images: ['data:image/png;base64,AQID'] };
  await runtime.send(input('first')); await prompt;
  await runtime.send(waiting); await runtime.send({ ...input('wake'), internal: true });
  await runtime.interrupt(); await runtime.interrupt();
  assert.equal((await runtime.send(waiting)).status, 'rejected');
  await runtime.send(input('last'));
  child.emit('exit', 1);
  const users = events.all.filter(event => event.payload.kind === 'user-message');
  assert.deepEqual(users.map(event => event.payload.content), [input('first'), { ...waiting, unsent: true }, { ...input('last'), unsent: true }]);
  assert.deepEqual(users.slice(1).map(event => [event.itemId, event.payload.status]), [['later', 'interrupted'], ['last', 'interrupted']]);
});

test('a plain stop rejects queued input, also while cancelling, and keepQueue goes on to the next prompt', { timeout: 10000 }, async t => {
  const { runtime, events, written, say, until, settle } = await startScriptedRole(t);
  const receipts = id => events.all.filter(event => event.type === 'input.receipt' && event.payload.clientMessageId === id).map(event => event.payload.status);
  const prompts = () => written.filter(row => row.method === 'session/prompt').map(row => row.params.prompt[0].text);
  let prompt = until('session/prompt');
  await runtime.send(input('one'));
  const first = await prompt;
  await runtime.send(input('two'));
  await runtime.interrupt({ keepQueue: true });
  assert.deepEqual(receipts('two'), ['queued']);
  prompt = until('session/prompt');
  say({ id: first.id, result: { stopReason: 'cancelled' } });
  const second = await prompt;
  assert.deepEqual(prompts(), ['one', 'two']);

  await runtime.send(input('three'));
  await runtime.interrupt();
  await runtime.send(input('four'));
  await runtime.interrupt();
  assert.deepEqual([receipts('three'), receipts('four')], [['queued', 'rejected'], ['queued', 'rejected']]);
  assert.equal(written.filter(row => row.method === 'session/cancel').length, 2, 'a second stop while cancelling sends no second cancel');
  const idle = events.wait(event => event.type === 'session.state' && event.payload.state === 'idle');
  say({ id: second.id, result: { stopReason: 'cancelled' } });
  await idle;
  await settle();
  assert.deepEqual(prompts(), ['one', 'two']);
  assert.ok(!events.all.some(event => event.payload.content?.unsent));
});

test('a cancel agy never answers disconnects the session with cancel_timeout and stops its process', { timeout: 10000 }, async t => {
  let stops = 0;
  const { runtime, events, until } = await startScriptedRole(t, { spec: { cancelTimeoutMs: 50 }, stopChild: async () => { stops += 1; } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const prompt = until('session/prompt');
  await runtime.send(input('one'));
  await prompt;
  await runtime.interrupt();
  const disconnected = events.wait(event => event.type === 'session.state' && event.payload.state === 'disconnected');
  t.mock.timers.tick(49);
  assert.equal(events.all.some(event => event.type === 'session.state' && event.payload.state === 'disconnected'), false);
  t.mock.timers.tick(1);
  assert.equal((await disconnected).payload.reason, 'cancel_timeout');
  assert.equal(events.all.find(event => event.type === 'turn.completed').payload.status, 'unknown');
  await runtime.close();
  assert.equal(stops, 1);
});

test('a prompt agy goes silent on disconnects after the silence, and a number stays a fixed deadline', { timeout: 10000 }, async t => {
  const silent = [10 * 60 * 1000 - 1, 1];
  for (const [spec, waits] of [[{ owner: 'gui' }, silent], [{ owner: 'dispatch' }, silent], [{ owner: 'gui', turnTimeoutMs: 1000 }, [500, 500]]]) {
    const { runtime, events, until, update } = await startScriptedRole(t, { spec });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const prompt = until('session/prompt');
    await runtime.send(input('one'));
    await prompt;
    if (spec.turnTimeoutMs) update({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress' });
    const disconnected = events.wait(event => event.type === 'session.state' && event.payload.state === 'disconnected');
    t.mock.timers.tick(waits[0]);
    // A fixed deadline ignores what agy says; the silence deadline restarts on it, so it is not spoken here.
    if (spec.turnTimeoutMs) update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'still here' } });
    assert.equal(events.all.some(event => event.type === 'session.state' && event.payload.state === 'disconnected'), false);
    t.mock.timers.tick(waits[1]);
    assert.equal((await disconnected).payload.reason, 'rpc_timeout');
    t.mock.timers.reset();
  }
});

const MINUTE = 60_000;
const AGENT = '11111111-2222-3333-4444-555555555555';
const agentLaunch = conversationId => 'Created the following subagent:\n' + JSON.stringify({ description: 'x'.repeat(600), conversationId });
const taskMessage = (sender, content = 'done') => ({ type: 'SYSTEM_MESSAGE', created_at: Date.now(),
  content: '[Message] timestamp=now sender=' + sender + ' priority=MESSAGE_PRIORITY_HIGH content=' + content });

async function timedOwner(t, { serverDataFolder = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const peer = await startScriptedRole(t, { spec: { owner: 'gui', serverDataFolder } });
  const dir = path.join(peer.profile, 'antigravity-cli', 'brain', SESSION, '.system_generated', 'logs');
  const log = (...rows) => fs.appendFileSync(path.join(dir, 'transcript.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''));
  const background = id => 'Tool is running as a background task with task id: ' + SESSION + '/task-' + id;
  if (!serverDataFolder) {
    fs.mkdirSync(dir, { recursive: true });
    log({ type: 'GENERIC', status: 'RUNNING', content: background(1) });
  }
  const prompt = peer.until('session/prompt');
  await peer.runtime.send(input('work'));
  await prompt;
  const tick = async ms => { t.mock.timers.tick(ms); await peer.settle(); };
  const reason = () => peer.events.all.find(event => event.type === 'session.state' && event.payload.state === 'disconnected')?.payload.reason;
  return { ...peer, log, background, tick, reason };
}

test('an owner finds a command launched before the last 512 KiB and keeps waiting past its two-minute reminder until completion', async t => {
  const { update, log, background, tick, reason, written, events } = await timedOwner(t);
  const sender = SESSION + '/task-2';
  update({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', name: 'run_command' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
  log({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { NotificationTimeoutSeconds: '120' } }] },
    { type: 'GENERIC', status: 'RUNNING', content: 'Created At: ' + new Date().toISOString() + '\n' + background(2) },
    { type: 'GENERIC', status: 'DONE', content: '字'.repeat(200000) });
  await tick(2 * MINUTE);
  log(taskMessage(sender, 'Background command is still running after 120 seconds'));
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'waiting' } });
  await tick(10 * MINUTE);
  await tick(21 * MINUTE);
  assert.equal(reason(), undefined);
  log(taskMessage(sender, 'Task id "' + sender + '" finished with result:'));
  await tick(MINUTE);
  await tick(10 * MINUTE - 1);
  assert.equal(reason(), undefined);
  await tick(1);
  assert.deepEqual([reason(), events.all.find(event => event.type === 'turn.completed').payload.status, written.filter(row => row.method === 'session/prompt').length],
    ['rpc_timeout', 'unknown', 1]);
});

test('daemon commands and timers do not extend the silence deadline, even when the log repeats an ACP launch', async t => {
  const { update, log, background, tick, reason } = await timedOwner(t);
  update({ sessionUpdate: 'tool_call', toolCallId: 'd', name: 'run_command', status: 'in_progress', rawInput: { IsDaemon: true } });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'd', status: 'completed', rawOutput: background(2) });
  log({ type: 'GENERIC', status: 'RUNNING', content: background(2) },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: '3600', IsDaemon: true } }] },
    { type: 'GENERIC', status: 'RUNNING', content: background(3) });
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

const daemonTimer = { name: 'schedule', args: { IsDaemon: true } };
const commandCall = { name: 'run_command', args: {} };

test('a daemon timer reported before a parallel file read does not extend the deadline', async t => {
  const { log, background, tick, reason } = await timedOwner(t);
  log({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }, daemonTimer] },
    { type: 'GENERIC', status: 'RUNNING', content: background(2) }, { type: 'GENERIC', status: 'DONE', content: 'file' });
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

test('a failed sub-agent launch cannot take a daemon timer’s settings', async t => {
  const { log, background, tick, reason } = await timedOwner(t);
  log({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent' }, daemonTimer] },
    { type: 'GENERIC', status: 'FAILED', content: 'refused' }, { type: 'GENERIC', status: 'RUNNING', content: background(2) });
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

const shortTimer = { name: 'schedule', args: { DurationSeconds: 30 } };
for (const [source, timer, commandRow, timerRow] of [
  ['anonymous launches', daemonTimer, {}, {}],
  ['call IDs', shortTimer, { tool_call_id: 'cmd' }, { call_id: 'timer' }],
  ['tool names', shortTimer, { tool_name: 'run_command' }, { tool_name: 'schedule' }],
  ['ACP', shortTimer, {}, {}],
]) {
  test('a command reported before a parallel timer waits only for its own reply using ' + source, async t => {
    const { log, update, background, tick, reason } = await timedOwner(t);
    if (source === 'ACP') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', name: 'run_command', status: 'in_progress', rawInput: {} });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed', rawOutput: background(2) });
    }
    const tool_calls = commandRow.tool_call_id ? [{ ...timer, id: 'timer' }, { ...commandCall, id: 'cmd' }] : [timer, commandCall];
    log({ type: 'PLANNER_RESPONSE', tool_calls },
      { type: 'GENERIC', status: 'RUNNING', content: background(2), ...commandRow },
      { type: 'GENERIC', status: 'RUNNING', content: background(3), ...timerRow });
    await tick(10 * MINUTE);
    assert.equal(reason(), undefined);
    log(taskMessage(SESSION + '/task-2'));
    await tick(MINUTE);
    await tick(10 * MINUTE);
    assert.equal(reason(), 'rpc_timeout');
  });
}

test('an anonymous command launch cannot inherit the deadline of a parallel short timer', async t => {
  const { log, background, tick, reason } = await timedOwner(t);
  log({ type: 'PLANNER_RESPONSE', tool_calls: [shortTimer, commandCall] },
    { type: 'GENERIC', status: 'RUNNING', content: background(2) }, { type: 'GENERIC', status: 'DONE', content: 'timer expired' });
  await tick(10 * MINUTE);
  assert.equal(reason(), undefined);
});

test('an out-of-order sub-agent launch waits for its reply and leaves a scheduled wait to expire at its duration', async t => {
  const { update, log, background, tick, reason } = await timedOwner(t);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'agent', name: 'invoke_subagent', status: 'completed' });
  log({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }, { name: 'invoke_subagent' }] },
    { type: 'GENERIC', status: 'DONE', content: agentLaunch(AGENT) }, { type: 'GENERIC', status: 'DONE', content: 'file' });
  await tick(10 * MINUTE);
  update({ sessionUpdate: 'tool_call', toolCallId: 'timer', name: 'schedule', args: { DurationSeconds: 2100 }, status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'timer', status: 'completed', rawOutput: background(3) });
  log(taskMessage(AGENT));
  await tick(10 * MINUTE);
  await tick(25 * MINUTE);
  await tick(10 * MINUTE - 1);
  assert.equal(reason(), undefined);
  await tick(1);
  assert.equal(reason(), 'rpc_timeout');
});

test('without a local log an unconfirmed sub-agent ID does not prolong the turn', async t => {
  const { update, tick, reason } = await timedOwner(t, { serverDataFolder: true });
  for (const id of ['missing', 'invalid']) update({ sessionUpdate: 'tool_call_update', toolCallId: id, name: 'invoke_subagent', status: 'completed',
    rawOutput: id === 'missing' ? undefined : agentLaunch(id) });
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

for (const name of ['run_command', 'run_workflow', 'invoke_subagent']) test('ACP confirms a bounded wait for ' + name + ' without a local log', async t => {
  const { update, background, tick, reason } = await timedOwner(t, { serverDataFolder: true });
  const rawOutput = name === 'invoke_subagent' ? agentLaunch(AGENT) : background(2);
  const rawInput = name === 'run_command' ? { NotificationTimeoutSeconds: 120 } : undefined;
  update({ sessionUpdate: 'tool_call_update', toolCallId: name, name, status: 'completed', rawInput, rawOutput });
  await tick(10 * MINUTE);
  await tick(110 * MINUTE);
  assert.equal(reason(), undefined);
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

test('a pending approval, a failure and a synchronous command with notification parameters do not defer a prompt', async t => {
  const { update, tick, reason } = await timedOwner(t);
  for (const status of ['pending', 'failed', 'completed']) {
    update({ sessionUpdate: 'tool_call', toolCallId: status, name: 'run_command', rawInput: { NotificationTimeoutSeconds: 3600 }, status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: status, status, rawOutput: 'done' });
  }
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

test('a long foreground tool can still be stopped and the cancel watchdog gets its own fifteen seconds', async t => {
  const { update, tick, runtime, reason, written } = await timedOwner(t);
  update({ sessionUpdate: 'tool_call', toolCallId: 'long', name: 'read_file', status: 'in_progress' });
  await tick(10 * MINUTE);
  await tick(21 * MINUTE);
  await runtime.interrupt();
  await tick(14999);
  assert.equal(reason(), undefined);
  await tick(1);
  assert.deepEqual([reason(), written.filter(row => row.method === 'session/cancel').length], ['cancel_timeout', 1]);
});

test('closing while waiting for a sub-agent logged without a planner row sends one cancel and leaves the owner stopped', async t => {
  const { update, log, tick, runtime, written, reason } = await timedOwner(t);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'agent', name: 'invoke_subagent', status: 'completed' });
  log({ type: 'GENERIC', status: 'DONE', content: agentLaunch(AGENT) });
  await tick(10 * MINUTE);
  await tick(21 * MINUTE);
  await runtime.close();
  await tick(10 * MINUTE);
  assert.deepEqual([reason(), runtime.snapshot().state, written.filter(row => row.method === 'session/cancel').length], [undefined, 'stopped', 1]);
});

test('a missing final tool update cannot keep an owner prompt alive indefinitely', async t => {
  const { update, tick, reason } = await timedOwner(t);
  update({ sessionUpdate: 'tool_call', toolCallId: 'stale', status: 'in_progress' });
  await tick(10 * MINUTE);
  await tick(110 * MINUTE);
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

test("a sub-agent of agy's own that starts while they are off ends the turn at once, and one that was refused or allowed does not", { timeout: 15000 }, async t => {
  const dir = await temporary(t), bootstrapFile = path.join(dir, 'lead.json');
  updateBootstrapMode(bootstrapFile, true);
  const { runtime, events, wire } = await fake(t, { owner: 'gui', bootstrapFile });
  await runtime.start();
  const stops = () => wire().filter(row => row.method === 'session/cancel').length;
  const errors = () => events.all.filter(event => event.type === 'error' && event.payload.code === 'own_agents_off');
  const replies = () => events.all.filter(event => event.type === 'item.upsert' && event.payload.kind === 'agent-message').map(event => event.payload.content.text);
  // The hook answered, as it does: agy reports the call failed, and the turn goes on.
  assert.equal((await sendTurn(runtime, events, 'OWN_AGENT_REFUSED')).payload.terminalReason, 'end_turn');
  assert.deepEqual([stops(), errors().length], [0, 0]);
  // The hook did not hold (agy lets the tool run when a hook fails): the sub-agent started, so the turn is stopped and says why.
  assert.deepEqual((({ status, terminalReason }) => [status, terminalReason])((await sendTurn(runtime, events, 'OWN_AGENT')).payload), ['interrupted', 'cancelled']);
  assert.deepEqual([stops(), errors().length, errors()[0].payload.stage, replies().includes('OWN_AGENT')], [1, 1, 'turn', false]);
  assert.ok(events.all.some(event => event.type === 'item.upsert' && event.payload.content.tool === 'invoke_subagent' && event.payload.status === 'completed'),
    'the call stays in the conversation as it happened');
  // In native mode the same call is the lead's own business.
  updateBootstrapMode(bootstrapFile, false);
  assert.equal((await sendTurn(runtime, events, 'OWN_AGENT', 'native')).payload.terminalReason, 'end_turn');
  assert.deepEqual([stops(), errors().length, replies().includes('OWN_AGENT')], [1, 1, true]);

  // A role works alone in either mode, and its conductor reads why the turn stopped.
  const role = await fake(t, { ...flash, ...roleTools.config(roleServer), owner: 'dispatch', bootstrapFile });
  await role.runtime.start();
  assert.equal((await sendTurn(role.runtime, role.events, 'OWN_AGENT')).payload.status, 'interrupted');
  assert.ok(role.events.all.some(event => event.type === 'worker.notice' && /sub-agent of its own/.test(event.payload.text)));
});

test("a sub-agent call named only in its first frame still ends the turn while agy's own agents are off, and a failed one does not", async t => {
  const dir = await temporary(t), bootstrapFile = path.join(dir, 'lead.json');
  updateBootstrapMode(bootstrapFile, true);
  const { runtime, events, update, until } = await startScriptedRole(t, { spec: { owner: 'gui', bootstrapFile } });
  const prompt = until('session/prompt');
  await runtime.send(input('work'));
  await prompt;
  const cancelled = until('session/cancel');
  for (const [toolCallId, status] of [['refused', 'failed'], ['agent', 'completed']]) {
    update({ sessionUpdate: 'tool_call', toolCallId, name: 'invoke_subagent', status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', toolCallId, status });
  }
  assert.equal(events.all.filter(event => event.type === 'error' && event.payload.code === 'own_agents_off').length, 1);
  await cancelled;
});

test('an approval whose tool call ID is outside the event form opens without that link, and agy is answered by its own request ID', () => {
  const opened = [], answers = [], options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }];
  const approvals = createRequests({ spec: { owner: 'gui', permissions: 'ask' }, rpc: { respond: (id, value) => answers.push([id, value.outcome.optionId]) },
    events: { publish: (type, _payload, extra) => { if (type === 'request.opened') opened.push(extra.itemId); } },
    providerSessionId: () => SESSION, active: () => true, setState() {} });
  for (const [id, toolCallId] of [['slash', 'order/read'], ['long', 'x'.repeat(161)], ['plain', 'call_1']]) {
    approvals.open({ id, method: 'session/request_permission', params: { sessionId: SESSION, options,
      toolCall: { toolCallId, name: 'run_command', rawInput: { CommandLine: 'ls' } } } });
  }
  for (const { requestId } of approvals.snapshot()) approvals.answer(requestId, { decision: 'allow' });
  assert.deepEqual([opened, answers], [[null, null, 'call_1'], [['slash', 'allow'], ['long', 'allow'], ['plain', 'allow']]]);
});

test('an end_turn is a completed turn only when the model reported its output', () => {
  const { turnOutcome } = require('../electron/features/agy-acp/turns.cjs');
  // Seen from agy 1.5.25: a turn whose model never ran ends with end_turn, a "⚠ failed to construct executor" reply and no usage.
  assert.deepEqual(turnOutcome({ stopReason: 'end_turn' }), { status: 'unknown', terminalReason: 'end_turn', error: null });
  assert.equal(turnOutcome({ stopReason: 'end_turn', usage: { outputTokens: 0 } }).status, 'unknown');
  assert.equal(turnOutcome({ stopReason: 'end_turn', usage: { inputTokens: 10065, outputTokens: 23 } }).status, 'completed');
  assert.equal(turnOutcome({ stopReason: 'cancelled', usage: { outputTokens: 23 } }).status, 'interrupted');
  assert.deepEqual(turnOutcome({ stopReason: 'max_tokens', usage: { outputTokens: 23 } }), { status: 'failed', terminalReason: 'max_tokens', error: 'max_tokens' });
});

test('active streaming past 30 minutes is not cut off for owner or dispatch roles, while 10 minutes of silence still disconnects', async t => {
  for (const owner of ['gui', 'dispatch']) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const peer = await startScriptedRole(t, { spec: { owner } });
    const prompt = peer.until('session/prompt');
    await peer.runtime.send(input('stream-' + owner));
    await prompt;
    const tick = async ms => { t.mock.timers.tick(ms); await peer.settle(); };
    const reason = () => peer.events.all.find(event => event.type === 'session.state' && event.payload.state === 'disconnected')?.payload.reason;
    for (let step = 0; step < 9; step++) {
      await tick(5 * MINUTE);
      peer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk ' + step } });
    }
    assert.equal(reason(), undefined, `${owner}: 45 minutes of active streaming stays alive`);
    await tick(10 * MINUTE - 1);
    assert.equal(reason(), undefined, `${owner}: still inside 10-minute silence window`);
    await tick(1);
    assert.equal(reason(), 'rpc_timeout', `${owner}: 10 minutes of silence disconnects`);
    await peer.runtime.close();
    t.mock.timers.reset();
  }
});

test('a dispatched agy role defers silence during an active tool or background command and still times out once idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const peer = await startScriptedRole(t, { spec: { owner: 'dispatch' } });
  const prompt = peer.until('session/prompt');
  await peer.runtime.send(input('dispatch-bg'));
  await prompt;
  const tick = async ms => { t.mock.timers.tick(ms); await peer.settle(); };
  const reason = () => peer.events.all.find(event => event.type === 'session.state' && event.payload.state === 'disconnected')?.payload.reason;
  peer.update({ sessionUpdate: 'tool_call', toolCallId: 'cmd1', name: 'run_command', status: 'in_progress' });
  await tick(10 * MINUTE);
  await tick(25 * MINUTE);
  assert.equal(reason(), undefined, 'in-progress command defers past 10m and 30m');
  peer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd1', status: 'completed', rawOutput: 'done' });
  await tick(10 * MINUTE - 1);
  assert.equal(reason(), undefined);
  await tick(1);
  assert.equal(reason(), 'rpc_timeout');
  await peer.runtime.close();
});

test('agy turnItems filters empty deltas, avoids empty upserts, preserves continuous text across thoughts, settles on tool switch, and keeps head-prefix 256KB', () => {
  const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
  let clock = 1000;
  const published = [], captured = [];
  const emit = event => published.push(event);
  emit.captureReply = (_turnId, itemId, update) => captured.push([itemId, update.text]);
  const events = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, emit, () => clock);
  const turn = turnItems(events, 'turn-live');
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } });
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  ' } });
  assert.equal(published.length, 0, 'empty and leading-whitespace deltas emit nothing');
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
  for (let i = 0; i < 50; i++) turn.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `think-${i}-` + 'x'.repeat(1000) } });
  clock += 1000;
  turn.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'heartbeat' } });
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
  assert.equal(published.some(event => event.type === 'item.upsert' && event.payload.content?.text === ''), false, 'no empty item.upsert');
  const textDeltas = published.filter(event => event.type === 'item.delta' && event.payload.channel === 'text');
  assert.deepEqual(textDeltas.map(event => [event.itemId, event.payload.text]), [['turn-live:text:1', '  Hello '], ['turn-live:text:1', 'world']]);
  const thoughts = published.filter(event => event.type === 'item.delta' && event.payload.channel === 'reasoning-summary');
  assert.equal(thoughts.length, 2, '50 rapid thoughts throttled to leading + 1s heartbeat');
  assert.ok(thoughts[0].payload.text.length <= 512, 'thought snippet stays bounded');
  assert.equal(published.some(event => event.type === 'item.upsert' && event.payload.kind === 'reasoning-summary'), false);

  turn.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'read_file', rawInput: { Path: 'a.js' }, status: 'in_progress' });
  const settledIdx = published.findIndex(event => event.type === 'item.upsert' && event.itemId === 'turn-live:text:1');
  const toolIdx = published.findIndex(event => event.type === 'item.upsert' && event.itemId === 'c1');
  assert.ok(settledIdx >= 0 && settledIdx < toolIdx, 'previous text block settles immediately before tool_call');
  assert.equal(published[settledIdx].payload.status, 'completed');
  assert.equal(published[settledIdx].payload.content.text, '  Hello world');

  const head = 'A'.repeat(200000), tail = 'B'.repeat(200000);
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: head } });
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tail } });
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'EXTRA_DROPPED' } });
  const deltas2 = published.filter(event => event.type === 'item.delta' && event.itemId === 'turn-live:text:2');
  const expectedHead = head + 'B'.repeat(262144 - 200000);
  assert.equal(deltas2.map(event => event.payload.text).join(''), expectedHead);
  assert.equal(deltas2.length, 2, 'stops emitting deltas once 256KB head cap is reached');
  turn.finish('completed');
  assert.equal(published.filter(event => event.type === 'item.upsert' && event.itemId === 'turn-live:text:1').length, 1, 'already-settled block not re-emitted on finish');
  const final2 = published.findLast(event => event.type === 'item.upsert' && event.itemId === 'turn-live:text:2');
  assert.equal(final2.payload.content.text, expectedHead, 'finish keeps head-prefix without overwriting to tail 256KB');
  assert.equal(captured.filter(([id]) => id === 'turn-live:text:2').map(([, text]) => text).join(''), head + tail + 'EXTRA_DROPPED');

  const replayPublished = [];
  const replay = turnItems(createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => replayPublished.push(event), () => 100), 'turn-rep', true);
  replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } });
  replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: head } });
  replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tail } });
  replay.finish('completed');
  assert.equal(replayPublished[0].payload.content.text, expectedHead, 'replay keeps head-prefix 256KB too');
});

test('agy throttles streaming usage_update bursts and flushes latest context on turn completion', async t => {
  let clock = 1000;
  const due = new Set();
  const timers = {
    setTimeout: (run, ms) => { const task = { run, at: clock + ms }; due.add(task); return task; },
    clearTimeout: task => due.delete(task),
    advance(ms) { clock += ms; for (const task of [...due].filter(item => item.at <= clock)) { due.delete(task); task.run(); } },
  };
  const { createEvents } = require('../electron/features/agy-acp/events.cjs');
  const published = [];
  const events = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => published.push(event), () => clock, timers);
  events.beginRound();
  for (let i = 1; i <= 20; i++) {
    clock += 10;
    events.context({ used: i * 100, size: 1048576 });
  }
  assert.equal(published.length, 1, 'rapid streaming context updates emit leading edge once');
  assert.equal(published[0].payload.contextTokens, 100);
  timers.advance(750);
  assert.equal(published.length, 2, 'trailing timer publishes newest context');
  assert.equal(published[1].payload.contextTokens, 2000);
  clock += 10;
  events.context({ used: 2500, size: 1048576 });
  assert.equal(published.length, 2);
  events.tokens({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 });
  assert.equal(published.length, 3);
  assert.deepEqual([published[2].payload.contextTokens, published[2].payload.round.output, due.size], [2500, 5, 0]);
  clock += 10;
  events.context({ used: 3000, size: 1048576 });
  assert.equal(published.length, 3);
  events.tokens(null);
  assert.equal(published.length, 4);
  assert.deepEqual([published[3].payload.contextTokens, due.size], [3000, 0]);
  events.dispose();
});

test('agy live and replay use the same splitting rules across mid-reply thoughts and whitespace before tools', () => {
  const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');
  function runPair(updates) {
    const livePublished = [], replayPublished = [];
    const liveEvents = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => livePublished.push(event), () => 100);
    const replayEvents = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => replayPublished.push(event), () => 100);
    const live = turnItems(liveEvents, 'turn-pair', false), replay = turnItems(replayEvents, 'turn-pair', true);
    for (const update of updates) { live.update(update); replay.update(update); }
    live.finish('completed');
    replay.finish('completed');
    const summary = events => events.snapshot().events.filter(event => event.type === 'item.upsert')
      .map(event => [event.payload.kind, event.payload.status, event.payload.content]);
    return { live: summary(liveEvents), replay: summary(replayEvents), replayPublished };
  }
  const midThought = runPair([
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A'.repeat(200000) } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'mid-thought' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B'.repeat(100000) } },
  ]);
  assert.deepEqual(midThought.replay, midThought.live, 'mid-reply thought keeps one merged agent-message on both live and replay');
  assert.equal(midThought.live.length, 1);
  assert.equal(midThought.live[0][2].text, 'A'.repeat(200000) + 'B'.repeat(62144));

  const wsBeforeTool = runPair([
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   ' } },
    { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'read_file', rawInput: { Path: 'a.js' }, status: 'completed' },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  ' } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
  ]);
  assert.deepEqual(wsBeforeTool.replay, wsBeforeTool.live, 'whitespace before tool is discarded identically on live and replay');
  assert.deepEqual(wsBeforeTool.live, [
    ['tool', 'completed', { tool: 'read_file', name: 'read_file', arguments: { path: 'a.js' }, path: 'a.js' }], ['agent-message', 'completed', { text: '  done' }]]);
  assert.equal(wsBeforeTool.replayPublished.some(event => event.payload?.kind === 'agent-message' && !event.payload.content.text.trim()), false);
});
