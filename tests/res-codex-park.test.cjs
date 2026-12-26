require('./fixtures/team-isolation.cjs');
// Codex park/wake contract, every parkable() refusal reason, 100-round resource-leak check,
// SSH remoteCodexLimits live reuse, small process-kill.cjs guard, and Antigravity non-park verification.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { nativePolicy: codexPolicy } = require('../electron/features/codex-app-server/adapter.cjs');
const { guardHookCommand } = require('../electron/features/codex-app-server/process-guard.cjs');
const { OWN_AGENTS_LIMIT } = require('../electron/features/agent-projection/codex.cjs');
const { KILL_BY_NAME_HINT } = require('../electron/features/cli-adapters/process-kill.cjs');

const TYPES = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };

// What Codex keeps of a used thread: its turn list and its conversation file.
const SEED = { id: 'seed-turn', status: 'completed', items: [] };
const SHARED = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-rollout-')), EMPTY_ROLLOUT = path.join(SHARED, 'rollout.jsonl');
fs.writeFileSync(EMPTY_ROLLOUT, '');
after(() => fs.rmSync(SHARED, { recursive: true, force: true }));

function tempDir(t, prefix = 'agx-codex-park-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeReply(opts, child, send, notify, held, state) {
  const { threadId, configRead, skills, models, history, applySandbox, applyApproval, terminals, rollout } = opts;
  const { holdMethod, holdTurn, rejectMethod, crashOn, serviceTierReply } = opts;
  return function handle(req, p) {
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(req.method) && !p.threadId) {
      return send({ id: req.id, error: { code: -32602, message: 'missing threadId' } });
    }
    if (crashOn === req.method) {
      child.stderr.write('fatal: simulated crash\n');
      child.exitCode = 7; child.emit('exit', 7); child.emit('close', 7);
      return;
    }
    if (holdMethod === req.method) {
      const reply = res => send({ id: req.id, ...res });
      held.set(req.method, reply);
      state.heldWaits.get(req.method)?.resolve(reply);
      return;
    }
    if (Object.hasOwn(rejectMethod, req.method)) {
      const err = rejectMethod[req.method];
      return send({ id: req.id, error: typeof err === 'number' ? { code: err, message: 'rejected' } : err });
    }
    if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'codex/0.180.0' } });
    if (req.method === 'config/read') {
      if (configRead instanceof Error) return send({ id: req.id, error: { code: -32601, message: configRead.message } });
      return send({ id: req.id, result: configRead });
    }
    if (req.method === 'skills/list') return send({ id: req.id, result: { data: [{ cwd: p.cwds?.[0], skills }] } });
    if (req.method === 'model/list') return send({ id: req.id, result: { data: models } });
    if (req.method === 'account/read') return send({ id: req.id, result: { account: { type: 'chatgpt', email: 'owner@example.test', planType: 'plus' } } });
    if (req.method === 'account/rateLimits/read') {
      return send({ id: req.id, result: { rateLimits: { limitId: 'codex', primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 2000000000 } } } });
    }
    if (req.method === 'thread/backgroundTerminals/list') return send({ id: req.id, result: { data: terminals, nextCursor: null } });
    if (req.method === 'thread/read') return send({ id: req.id, result: { thread: { id: p.threadId, status: { type: 'idle' }, path: rollout } } });
    if (req.method === 'thread/turns/list') return send({ id: req.id, result: { data: history, nextCursor: null } });
    if (req.method === 'thread/start' || req.method === 'thread/resume') {
      const id = p.threadId || (p.ephemeral ? 'probe-1' : threadId);
      const sandbox = applySandbox ? applySandbox(p) : { type: TYPES[p.sandbox] || 'dangerFullAccess' };
      const serviceTier = serviceTierReply !== null ? serviceTierReply : (p.serviceTier ?? null);
      return send({
        id: req.id,
        result: {
          thread: { id, turns: [], status: { type: 'idle' }, ephemeral: p.ephemeral === true, path: rollout },
          cwd: p.cwd, model: p.model ?? 'gpt-6.1-sol', reasoningEffort: p.config?.model_reasoning_effort ?? 'high',
          serviceTier, approvalPolicy: applyApproval ?? p.approvalPolicy ?? 'never', approvalsReviewer: 'user', sandbox,
        },
      });
    }
    if (req.method === 'thread/settings/update') {
      send({ id: req.id, result: {} });
      notify('thread/settings/updated', {
        threadSettings: {
          model: p.model ?? 'gpt-6.1-sol', effort: p.effort ?? 'high', serviceTier: p.serviceTier ?? null,
          approvalPolicy: p.approvalPolicy ?? 'never', approvalsReviewer: 'user',
          sandboxPolicy: p.sandboxPolicy ?? { type: 'dangerFullAccess' },
        },
      });
      return;
    }
    if (req.method === 'turn/start') {
      const turn = { id: `turn-${++state.turns}`, status: 'inProgress', items: [] };
      send({ id: req.id, result: { turn } });
      notify('turn/started', { turn });
      if (!holdTurn) {
        notify('item/completed', { turnId: turn.id, item: { type: 'agentMessage', id: `msg-${turn.id}`, text: `reply-${turn.id}` } });
        notify('turn/completed', { turn: { id: turn.id, status: 'completed', items: [] } });
      }
      return;
    }
    if (req.method === 'turn/steer') return send({ id: req.id, result: { turnId: p.expectedTurnId } });
    if (req.method === 'turn/interrupt') {
      send({ id: req.id, result: {} });
      notify('turn/completed', { turn: { id: p.turnId, status: 'interrupted', items: [] } });
      return;
    }
    send({ id: req.id, result: {} });
  };
}

// In-process Codex app-server stand-in with configurable config/read, skills, models, turns, and hooks.
function makeServer(raw = {}) {
  const opts = {
    threadId: 'park-thread',
    configRead: { config: { mcp_servers: {} }, origins: {} },
    skills: [],
    models: [{ model: 'gpt-6.1-sol', displayName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high', isDefault: true }],
    history: [SEED], applySandbox: null, applyApproval: null, terminals: [], rollout: EMPTY_ROLLOUT, holdMethod: null, holdTurn: false, rejectMethod: {}, crashOn: null, serviceTierReply: null,
    pid: 1000, ...raw,
  };
  const child = new EventEmitter(), wire = [], waits = [], held = new Map(), state = { turns: 0, heldWaits: new Map() };
  child.pid = opts.pid; child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.exitCode = null; child.signalCode = null;
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0);
  };
  const send = message => { if (!child.stdout.destroyed) child.stdout.write(JSON.stringify(message) + '\n'); };
  const notify = (method, params) => send({ method, params: { threadId: opts.threadId, ...params } });
  const handle = makeReply(opts, child, send, notify, held, state);
  child.stdin = new Writable({
    write(bytes, _enc, done) {
      for (const line of bytes.toString().trim().split('\n')) {
        if (!line) continue;
        const req = JSON.parse(line), p = req.params || {};
        wire.push(req);
        for (const w of waits.filter(w => w.test(req))) { waits.splice(waits.indexOf(w), 1); w.resolve(req); }
        if (req.id != null) queueMicrotask(() => handle(req, p));
      }
      done();
    },
  });
  const written = predicate => wire.find(predicate) ? Promise.resolve(wire.find(predicate)) : new Promise(resolve => waits.push({ test: predicate, resolve }));
  const heldFor = method => held.has(method) ? Promise.resolve(held.get(method))
    : (state.heldWaits.has(method) ? state.heldWaits.get(method) : state.heldWaits.set(method, Promise.withResolvers()).get(method)).promise;
  const threadCalls = method => wire.filter(r => r.method === method && r.params?.cwd && !r.params?.ephemeral);
  return { child, wire, held, heldFor, notify, written, threadCalls };
}

function makeHarness(t, { serverFactory, platform = 'linux', spec = {}, stopChild, resolveExecutable, resetAtLimit, timers } = {}) {
  const root = tempDir(t), home = path.join(root, 'codex-home');
  fs.mkdirSync(home);
  const servers = [], events = [], spawnWaits = new Map();
  let nextPid = 5000;
  const recordServer = srv => {
    const idx = servers.length;
    servers.push(srv);
    spawnWaits.get(idx)?.resolve(srv);
    return srv;
  };
  const spawned = idx => servers[idx] ? Promise.resolve(servers[idx])
    : (spawnWaits.has(idx) ? spawnWaits.get(idx) : spawnWaits.set(idx, Promise.withResolvers()).get(idx)).promise;
  const factory = createCodexRuntime({
    platform, timers, resetAtLimit,
    resolveExecutable: resolveExecutable || (async () => 'fake-codex'),
    spawnProcess: () => recordServer(serverFactory ? serverFactory(servers.length, ++nextPid) : makeServer({ pid: ++nextPid })).child,
    launchRemote: async () => {
      const srv = recordServer(serverFactory ? serverFactory(servers.length, ++nextPid) : makeServer({ pid: ++nextPid }));
      srv.child.remote = true; srv.child.remoteScope = 'remote-scope';
      return { cwd: '/srv/project', child: srv.child, hosts: [] };
    },
    stopChild: stopChild || (async child => { child?.kill?.(); }),
  });
  const baseSpec = { owner: 'gui', projectId: 'p', terminalId: 't', cwd: root, env: { CODEX_HOME: home, PATH: '' }, permissions: 'full', ...spec };
  const waits = new Set();
  // Resolves once the condition holds, looked at after each event the session publishes.
  const until = condition => new Promise(resolve => {
    const check = () => { if (condition()) { waits.delete(check); resolve(); } };
    waits.add(check); check();
  });
  const session = factory.create(baseSpec, ev => { events.push(ev); queueMicrotask(() => { for (const check of waits) check(); }); });
  t.after(() => session.close());
  return { session, factory, servers, spawned, events, until, root, home };
}

test('parkable() rejects lifecycle, transport, role, session-id and MCP reasons', async t => {
  // not_started
  const base = makeHarness(t);
  assert.deepEqual(base.session.parkable(), { ok: false, reason: 'not_started' });
  assert.equal(await base.session.park(), false);

  // remote (SSH)
  const ssh = makeHarness(t, { spec: { kind: 'ssh', cwd: '/srv/project', env: {} } });
  await ssh.session.start();
  assert.deepEqual(ssh.session.parkable(), { ok: false, reason: 'remote' });
  assert.equal(await ssh.session.park(), false);

  // dispatch
  const role = makeHarness(t, { spec: { owner: 'dispatch' } });
  await role.session.start();
  assert.deepEqual(role.session.parkable(), { ok: false, reason: 'dispatch' });
  assert.equal(await role.session.park(), false);

  // no_session_id (rpc connected, thread/start still pending)
  const noId = makeHarness(t, { serverFactory: () => makeServer({ holdMethod: 'thread/start' }) });
  const startingNoId = noId.session.start();
  const noIdSrv = await noId.spawned(0);
  const replyStart = await noIdSrv.heldFor('thread/start');
  assert.deepEqual(noId.session.parkable(), { ok: false, reason: 'no_session_id' });
  replyStart({
    result: { thread: { id: 't-noid', turns: [], status: { type: 'idle' } }, cwd: noId.root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' },
  });
  await startingNoId;

  // not_idle (resume bound threadId, history still pending -> state === 'starting')
  const notIdle = makeHarness(t, { serverFactory: () => makeServer({ holdMethod: 'thread/turns/list' }) });
  const resuming = notIdle.session.resume({ providerSessionId: 'saved-not-idle' });
  const notIdleSrv = await notIdle.spawned(0);
  const replyHistory = await notIdleSrv.heldFor('thread/turns/list');
  assert.deepEqual(notIdle.session.parkable(), { ok: false, reason: 'not_idle' });
  replyHistory({ result: { data: [], nextCursor: null } });
  await resuming;

  // mcp_unknown (config/read failed -> unknown means not ok)
  const mcpUnknown = makeHarness(t, { serverFactory: () => makeServer({ configRead: new Error('unsupported') }) });
  await mcpUnknown.session.start();
  assert.deepEqual(mcpUnknown.session.parkable(), { ok: false, reason: 'mcp_unknown' });

  // A host MCP server the projection turned off stays parkable; an enabled project MCP blocks with external_mcp
  const hostOnly = makeHarness(t, {
    serverFactory: () => makeServer({
      configRead: {
        config: { mcp_servers: { host_srv: { command: 'node', enabled: true } } },
        origins: { 'mcp_servers.host_srv.command': { name: { type: 'user' } } },
      },
    }),
  });
  await hostOnly.session.start();
  assert.deepEqual(hostOnly.session.parkable(), { ok: true });

  const extMcp = makeHarness(t, {
    serverFactory: () => makeServer({
      configRead: {
        config: { mcp_servers: { browser_mcp: { command: 'node', enabled: true } } },
        origins: { 'mcp_servers.browser_mcp.command': { name: { type: 'project' } } },
      },
    }),
  });
  await extMcp.session.start();
  assert.deepEqual(extMcp.session.parkable(), { ok: false, reason: 'external_mcp' });
});

test('parkable() rejects active turns, requests, queued inputs, options, resets and background work', async t => {
  // turn_active & open_request
  const activeRun = makeHarness(t, { serverFactory: () => makeServer({ holdTurn: true }) });
  await activeRun.session.start();
  await activeRun.session.send({ clientMessageId: 'm1', text: 'work' });
  assert.deepEqual(activeRun.session.parkable(), { ok: false, reason: 'turn_active' });
  activeRun.servers[0].child.stdout.write(JSON.stringify({
    id: 77, method: 'item/commandExecution/requestApproval',
    params: { threadId: 'park-thread', turnId: 'turn-1', itemId: 'cmd-1', command: 'echo hi' },
  }) + '\n');
  await activeRun.until(() => activeRun.session.snapshot().requests.length > 0);
  assert.deepEqual(activeRun.session.parkable(), { ok: false, reason: 'open_request' });
  activeRun.session.cancel(activeRun.session.snapshot().requests[0].requestId);
  activeRun.servers[0].notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', items: [] } });

  // options_changing & input_queued
  const optRun = makeHarness(t, { serverFactory: () => makeServer({ holdMethod: 'thread/settings/update' }) });
  await optRun.session.start();
  const routingP = optRun.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'low', fast: false });
  const replyUpdate = await optRun.servers[0].heldFor('thread/settings/update');
  assert.deepEqual(optRun.session.parkable(), { ok: false, reason: 'options_changing' });
  const queuedSend = optRun.session.send({ clientMessageId: 'q1', text: 'after routing' });
  assert.deepEqual(optRun.session.parkable(), { ok: false, reason: 'input_queued' });
  replyUpdate({ result: {} });
  await Promise.all([routingP, queuedSend]);

  // reset_pending
  const resetHold = Promise.withResolvers();
  const resetRun = makeHarness(t, { serverFactory: () => makeServer({ holdTurn: true }), resetAtLimit: () => resetHold.promise });
  await resetRun.session.start();
  await resetRun.session.send({ clientMessageId: 'lim1', text: 'trigger limit' });
  resetRun.servers[0].notify('turn/completed', { turn: { id: 'turn-1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } } });
  await resetRun.until(() => resetRun.session.parkable().reason === 'reset_pending');
  assert.deepEqual(resetRun.session.parkable(), { ok: false, reason: 'reset_pending' });
  resetHold.resolve(null);

  // background_activity (live sub-agent after turn completion)
  const bgRun = makeHarness(t, { serverFactory: () => makeServer({ holdTurn: true }) });
  await bgRun.session.start();
  await bgRun.session.send({ clientMessageId: 'bg1', text: 'spawn' });
  bgRun.servers[0].notify('item/started', { turnId: 'turn-1', item: { id: 'sa1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-1' } });
  bgRun.servers[0].notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', items: [] } });
  await bgRun.until(() => bgRun.session.snapshot().state === 'idle');
  assert.deepEqual(bgRun.session.parkable(), { ok: false, reason: 'background_activity' });
  bgRun.servers[0].notify('item/completed', { item: { id: 'sa2', type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'child-1' } });
  await bgRun.until(() => bgRun.session.snapshot().items.some(item => item.itemId === 'sa2'));
  assert.equal(bgRun.session.activity().count, 1, 'a message to a running sub-agent does not end it');
  bgRun.servers[0].notify('item/completed', { item: { id: 'sa3', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child-1' } });
  await bgRun.until(() => bgRun.session.activity().count === 0);
  assert.deepEqual(bgRun.session.parkable(), { ok: false, reason: 'background_activity' }, 'a sub-agent that ended keeps the process');
});

test('anything a resume does not bring back keeps the process for good, whatever ends it later', async t => {
  const tool = (name, status = 'completed') => ['item/completed', { item: { id: name, type: 'dynamicToolCall', tool: name, status } }];
  const cases = [
    ['process_state', [tool('CronCreate'), tool('CronDelete')]], ['process_state', [tool('ScheduleWakeup', 'failed')]],
    ['process_state', [tool('js_repl'), tool('js_repl_reset')]], ['process_state', [['item/completed', { item: { id: 'n', type: 'someNewItem' } }]]],
    ['process_state', [['thread/realtime/started', {}], ['thread/realtime/closed', {}]]], ['process_state', [['thread/goal/updated', {}]]],
    ['background_activity', [['thread/started', { thread: { id: 'child-thread', ephemeral: false } }]]],
    ['background_activity', [['item/completed', { item: { id: 'c', type: 'collabAgentToolCall', tool: 'closeAgent', receiverThreadIds: ['child'] } }]]],
    ['external_mcp', [['item/completed', { item: { id: 'x', type: 'mcpToolCall', server: 'playwright', tool: 'open', status: 'completed' } }]]],
    ['external_mcp', [['mcpServer/startupStatus/updated', { name: 'agentrix', status: 'ready' }]]],
    ['background_terminal', [['item/started', { item: { id: 'sh', type: 'commandExecution', status: 'inProgress' } }],
      ['turn/completed', { turn: { id: 'other-turn', status: 'completed', items: [] } }],
      ['item/completed', { item: { id: 'sh', type: 'commandExecution', status: 'completed', exitCode: 0 } }]]],
  ];
  await Promise.all(cases.map(async ([reason, notices]) => {
    const f = makeHarness(t);
    await f.session.start();
    assert.deepEqual(f.session.parkable(), { ok: true });
    for (const [method, params] of notices) f.servers[0].notify(method, params);
    f.servers[0].notify('turn/diff/updated', { diff: 'last' });
    await f.until(() => f.events.some(event => event.type === 'turn.diff'));
    assert.deepEqual(f.session.parkable(), { ok: false, reason }, JSON.stringify(notices));
    assert.equal(await f.session.park(), false);
  }));

  // Agentrix's own server and ordinary finished work keep nothing.
  const plain = makeHarness(t, { spec: { roleServer: { command: 'node' } } });
  await plain.session.start();
  plain.servers[0].notify('mcpServer/startupStatus/updated', { name: 'agentrix', status: 'ready' });
  plain.servers[0].notify('item/completed', { item: { id: 'own', type: 'mcpToolCall', server: 'agentrix', tool: 'start_role', status: 'completed' } });
  await plain.session.send({ clientMessageId: 'plain', text: 'work' });
  await plain.until(() => plain.session.snapshot().state === 'idle');
  assert.equal(await plain.session.park(), true);
});

test('parking asks Codex first: a refusal, an unknown answer or anything still held keeps the process', async t => {
  const call = (type, fields) => JSON.stringify({ type: 'response_item', payload: { type, ...fields } }) + '\n';
  const exec = input => call('custom_tool_call', { name: 'exec', input });
  const foreign = name => ({ config: { mcp_servers: { [name]: { command: 'node', enabled: true } } }, origins: { [`mcp_servers.${name}.command`]: { name: { type: 'project' } } } });
  const attempt = async ({ server = {}, spec, lines = '', beforePark } = {}) => {
    const rollout = path.join(tempDir(t), 'rollout.jsonl');
    fs.writeFileSync(rollout, exec('store("old", 1)'));
    const f = makeHarness(t, { spec, serverFactory: () => makeServer({ rollout, ...server }) });
    await f.session.resume({ providerSessionId: 'park-thread' });
    fs.appendFileSync(rollout, lines);
    beforePark?.(f);
    const parked = await f.session.park();
    assert.equal(f.servers[0].child.exitCode, parked ? 0 : null);
    return parked;
  };
  const own = { roleServer: { command: 'node' } };
  const safe = exec('text(await tools.exec_command({cmd:"cat src/store.js"}))') + call('custom_tool_call_output', { output: 'Script completed' })
    + call('function_call', { name: 'start_role', namespace: 'mcp__agentrix' });
  assert.equal(await attempt({ spec: own, lines: safe }), true, 'an earlier process’s cells ended with it');
  const late = { config: { mcp_servers: {} }, origins: {} };
  const kept = {
    'a yielded cell': { lines: call('custom_tool_call_output', { output: [{ type: 'input_text', text: 'Script running with cell ID 1' }] }) },
    'a stored value': { lines: exec('store("key", 1)') }, 'an unknown tool': { lines: call('function_call', { name: 'set_alarm', arguments: '{}' }) },
    'an unknown nested tool': { lines: exec('await tools.set_alarm({})') }, 'a tool chosen at run time': { lines: exec('await tools[name]({})') },
    'an unreadable conversation file': { lines: '{"tool_call' }, 'no conversation file': { server: { rollout: null } },
    'a background terminal': { server: { terminals: [{ itemId: 'i', processId: '7' }] } },
    'a Codex that cannot list terminals': { server: { rejectMethod: { 'thread/backgroundTerminals/list': -32601 } } },
    'a foreign server named agentrix': { spec: own, server: { configRead: foreign('agentrix') } },
    'a server configured since': { server: { configRead: late }, beforePark: () => { late.config = foreign('late').config; } },
    'an input sent meanwhile': { beforePark: f => queueMicrotask(() => f.session.send({ clientMessageId: 'mid', text: 'hi' })) },
  };
  for (const [what, options] of Object.entries(kept)) assert.equal(await attempt(options), false, what);

  // A thread without a first message has no record to resume.
  const unused = makeHarness(t, { serverFactory: () => makeServer({ rejectMethod: { 'thread/turns/list': -32600 } }) });
  await unused.session.start();
  assert.equal(await unused.session.park(), false);
  // Codex applied another approval policy than the one asked for: a resume could not be checked against it.
  const managed = makeHarness(t, { serverFactory: () => makeServer({ applyApproval: 'on-request' }) });
  await managed.session.start();
  assert.deepEqual(managed.session.parkable(), { ok: false, reason: 'permissions_unconfirmed' });
});

// A parked session whose resume waits for the test: release() answers it as Codex would.
async function heldWake(t, options = {}) {
  const f = makeHarness(t, { ...options, serverFactory: (idx, pid) => makeServer({ pid, holdMethod: idx === 1 ? 'thread/resume' : null }) });
  await f.session.start();
  assert.equal(await f.session.park(), true);
  const release = async () => (await f.servers[1].heldFor('thread/resume'))({
    result: { thread: { id: 'park-thread', status: { type: 'idle' }, path: EMPTY_ROLLOUT }, cwd: f.root, model: 'gpt-6.1-sol', reasoningEffort: 'high',
      sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' },
  });
  return { ...f, release };
}

test('a process lost after a wake is reported as a disconnect', async t => {
  const f = makeHarness(t);
  await f.session.start();
  assert.equal(await f.session.park(), true);
  await f.session.wake();
  f.servers[1].child.kill();
  await f.until(() => f.session.snapshot().state === 'disconnected');
  assert.equal(f.events.at(-1).payload.state, 'disconnected');
});

test('a stop during the wake also covers !command, /compact and /review', async t => {
  for (const text of ['!echo hi', '/compact', '/review']) {
    const f = await heldWake(t), sending = f.session.send({ clientMessageId: 'cmd', text });
    await f.spawned(1);
    await f.session.interrupt();
    await assert.rejects(sending, { code: 'stopped', uncertain: false });
    assert.equal(f.servers[1].wire.some(r => ['thread/shellCommand', 'thread/compact/start', 'review/start'].includes(r.method)), false, text);
    assert.deepEqual([f.session.snapshot().state, f.session.parked, f.servers[1].child.exitCode], ['idle', true, 0]);
  }
});

// The first resume is held or fails; every later one is answered.
const secondStart = second => (idx, pid) => makeServer({ pid, ...(idx === 1 && second) });
const unsentIds = f => f.session.snapshot().items.filter(item => item.content?.unsent === true).map(item => item.itemId);
const turnsOf = server => server.wire.filter(r => r.method === 'turn/start' && r.params?.threadId).map(r => r.params.input[0].text);

test('a stop takes back a wake and all that waited for it; the session stays parked and the next order wakes it', async t => {
  const f = makeHarness(t, { serverFactory: secondStart({ holdMethod: 'thread/resume' }) });
  await f.session.start();
  assert.equal(await f.session.park(), true);
  await f.session.interrupt();
  assert.deepEqual([f.session.parked, f.servers.length], [true, 1], 'a stop with nothing running starts nothing');
  const from = f.events.length, waking = f.session.wake();
  const waiting = [f.session.send({ clientMessageId: 'a', text: 'first' }), f.session.send({ clientMessageId: 'b', text: 'second' })];
  const observed = assert.rejects(f.session.send({ clientMessageId: 's', text: '/status' }), { code: 'stopped' });
  await (await f.spawned(1)).heldFor('thread/resume');
  await f.session.interrupt();
  const after = f.session.send({ clientMessageId: 'c', text: 'after the stop' });
  await assert.rejects(waking, { code: 'interrupted' });
  assert.deepEqual((await Promise.all(waiting)).map(r => r.status), ['rejected', 'rejected']);
  await observed;
  assert.equal((await after).status, 'delivered');
  assert.deepEqual([unsentIds(f), f.servers.length, turnsOf(f.servers[2])], [['a', 'b'], 3, ['after the stop']]);
  assert.equal(f.servers[2].threadCalls('thread/resume')[0].params.threadId, 'park-thread');
  assert.equal(f.events.slice(from).some(e => e.type === 'error' || e.payload.state === 'disconnected'), false);
});

test('a stop before the released process is gone, or before the CLI is found, starts no other process', async t => {
  const gate = Promise.withResolvers(), stopping = Promise.withResolvers();
  const parking = makeHarness(t, { stopChild: async child => { stopping.resolve(); await gate.promise; child?.kill?.(); } });
  await parking.session.start();
  const released = parking.session.park();
  await stopping.promise;
  const early = [parking.session.send({ clientMessageId: 'm', text: 'taken back' }), assert.rejects(parking.session.wake(), { code: 'interrupted' })];
  await parking.session.interrupt();
  gate.resolve();
  assert.equal(await released, true);
  assert.equal((await early[0]).status, 'rejected');
  await early[1];
  assert.deepEqual([parking.session.parked, parking.servers.length], [true, 1]);

  const found = Promise.withResolvers();
  let asked = 0;
  const finding = makeHarness(t, { resolveExecutable: () => ++asked === 1 ? Promise.resolve('fake-codex') : found.promise });
  await finding.session.start();
  assert.equal(await finding.session.park(), true);
  const waking = finding.session.wake();
  await finding.session.interrupt();
  found.resolve('fake-codex');
  await assert.rejects(waking, { code: 'interrupted' });
  assert.deepEqual([finding.session.parked, finding.servers.length], [true, 1]);
});

test('a seat chosen during a wake that fails is kept for the next one', async t => {
  const f = makeHarness(t, { spec: { model: 'gpt-6.1-sol', effort: 'high', fast: false }, serverFactory: secondStart({ holdMethod: 'thread/resume' }) });
  await f.session.start();
  assert.equal(await f.session.park(), true);
  const waking = f.session.wake(), server = await f.spawned(1), refuse = await server.heldFor('thread/resume');
  const routed = f.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'low', fast: true });
  refuse({ error: { code: -32000, message: 'busy' } });
  await assert.rejects(waking);
  await routed;
  assert.equal((await f.session.send({ clientMessageId: 'm', text: 'go' })).status, 'delivered');
  const { model, serviceTier, config } = f.servers[2].threadCalls('thread/resume')[0].params;
  assert.deepEqual([model, serviceTier, config.model_reasoning_effort], ['gpt-6.2-sol', 'fast', 'low']);
});

test('a wake whose process would not stop may still hold the thread: the session is disconnected', async t => {
  let stops = 0;
  const f = makeHarness(t, { serverFactory: secondStart({ rejectMethod: { 'thread/resume': -32000 } }),
    stopChild: async child => { child?.kill?.(); if (++stops === 2) throw new Error('process_stop_timeout'); } });
  await f.session.start();
  assert.equal(await f.session.park(), true);
  await assert.rejects(f.session.wake());
  assert.deepEqual([f.session.parked, f.session.snapshot().state], [false, 'disconnected']);
});

// Every way a session lets its app-server go: a stop that fails leaves the child with the session, whose close then asks it again.
for (const way of ['park', 'wake', 'mode']) test(`a child whose stop fails (${way}) stays the session's until it has exited`, async t => {
  let stuck = false, mode = 'native';
  const f = makeHarness(t, { serverFactory: secondStart({ rejectMethod: { 'thread/resume': -32000 } }),
    spec: { permissions: 'config', sessionMode: () => mode },
    stopChild: async child => { if (stuck && child.exitCode === null) throw new Error('process_stop_timeout'); child.kill(); } });
  await f.session.start();
  if (way === 'wake') await f.session.park();
  stuck = true; mode = way === 'mode' ? 'conductor' : mode;
  await assert.rejects(way === 'mode' ? f.session.applyMode() : f.session[way]());
  const { child } = f.servers.at(-1);
  assert.deepEqual([f.session.pid, f.session.exited(), f.session.parked, f.session.snapshot().state], [child.pid, false, false, 'disconnected']);
  await assert.rejects(f.session.close(), /process_stop_timeout/);
  assert.equal(f.session.exited(), false);
  child.kill();
  assert.equal(f.session.exited(), true);
  await f.session.close();
  assert.equal(f.session.pid, undefined);
});

// The real runtime behind the real router, on stand-in servers. Every process id the system is asked for is one it has given out again.
async function routed(t, { stopChild = async child => child.kill(), parkOptions } = {}) {
  const servers = [], root = tempDir(t);
  const codex = createCodexRuntime({ resolveExecutable: async () => 'fake', platform: 'linux', stopChild,
    spawnProcess: () => { servers.push(makeServer({ pid: 5001 + servers.length })); return servers.at(-1).child; } });
  const router = createRouter({ claude: { facts: () => [], usage: { summary: () => ({}) } }, codex, settings: { get: () => ({}) }, emit() {},
    processAlive: () => true, parkOptions,
    resolveSpec: id => ({ agent: 'codex', owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, cwd: root, env: { CODEX_HOME: root }, permissions: 'full' }) });
  t.after(() => router.close());
  await router.start('pane', { agent: 'codex' });
  const sid = () => router.snapshot('pane').runtimeSessionId;
  await router.send('pane', sid(), { clientMessageId: 'one', text: 'one', images: [] }, 'owner');
  return { router, servers, sid };
}

test('a conversation whose release met a stuck process is opened again only once that process has gone', async t => {
  const { router, servers } = await routed(t, { parkOptions: { idleMs: 20, sweepMs: 10 },
    stopChild: async child => { if (child.pid === 5001 && child.exitCode === null) throw new Error('process_stop_timeout'); child.kill(); } });
  await waitFor(() => router.snapshot('pane').state === 'disconnected', 'the release fails');
  const resume = { agent: 'codex', resume: true, sessionId: 'park-thread' };
  for (let asked = 0; asked < 2; asked++) await assert.rejects(router.start('pane', resume), /process_stop_timeout/);
  assert.equal(servers.length, 1);
  servers[0].child.kill();
  await router.start('pane', resume);
  assert.deepEqual(servers.map(({ child }) => child.exitCode === null), [false, true]);
});

test('a sub-agent a later turn starts is not covered by the Stop, though Codex tells it as completed only', async t => {
  const { router, servers: [server], sid } = await routed(t);
  const ended = turnId => router.snapshot('pane').events.some(event => event.type === 'turn.completed' && event.turnId === turnId);
  await waitFor(() => ended('turn-1'), 'the first turn ends');
  await router.interrupt('pane', sid());
  const turn = { id: 'later', status: 'inProgress', items: [] };
  server.notify('turn/started', { turn });
  server.notify('item/completed', { turnId: turn.id, item: { type: 'subAgentActivity', id: 'step', kind: 'started', agentThreadId: 'helper' } });
  server.notify('turn/completed', { turn: { ...turn, status: 'completed' } });
  await waitFor(() => ended(turn.id), 'the later turn ends');
  await assert.rejects(router.newConversation('pane', sid()), { message: /后台任务还在运行/ });
});

test('a !command or /compact whose resume dies unanswered was never sent: it is not uncertain', async t => {
  for (const run of [s => s.shell('x', 'echo hi'), s => s.send({ clientMessageId: 'x', text: '/compact' })]) {
    const f = makeHarness(t, { serverFactory: secondStart({ crashOn: 'thread/resume' }) });
    await f.session.start();
    assert.equal(await f.session.park(), true);
    await assert.rejects(run(f.session), error => error.code === 'process_exited' && !error.uncertain);
    assert.equal(f.session.parked, true);
    assert.equal(f.events.some(e => e.payload?.status === 'unknown'), false);
  }
});

test('a page of older history being read keeps the process', async t => {
  const page = { data: [{ id: 'old', status: 'completed', items: [{ id: 'i', type: 'agentMessage', text: 'old' }] }], nextCursor: null };
  const f = makeHarness(t);
  await f.session.start();
  const { stdin } = f.servers[0].child, write = stdin.write.bind(stdin), asked = Promise.withResolvers();
  stdin.write = line => { const req = JSON.parse(line); if (req.params?.cursor !== 'c1') return write(line); asked.resolve(req.id); return true; };
  const older = f.session.loadOlderHistory({ cursor: 'c1' }), id = await asked.promise;
  assert.deepEqual(f.session.parkable(), { ok: false, reason: 'history_loading' });
  assert.equal(await f.session.park(), false);
  f.servers[0].child.stdout.write(JSON.stringify({ id, result: page }) + '\n');
  assert.equal((await older).events.length, 1);
  assert.deepEqual(f.session.parkable(), { ok: true });
});

test('“as Codex is configured” chosen while parked is set on the woken thread, or refused with the old choice kept', async t => {
  // Codex resumes a thread with what it last ran with; only a new thread shows what the configuration gives.
  const configured = p => p.ephemeral && !p.sandbox ? { type: 'readOnly' } : { type: TYPES[p.sandbox] || 'dangerFullAccess' };
  const f = makeHarness(t, { serverFactory: (_idx, pid) => makeServer({ pid, applySandbox: configured }) });
  await f.session.start();
  assert.equal(await f.session.park(), true);
  const changing = f.session.runOptions({ permissions: 'config' }), sending = f.session.send({ clientMessageId: 'm', text: 'go' });
  assert.equal((await changing).permissions, 'config');
  assert.equal((await sending).status, 'delivered');
  const { wire } = f.servers[1], update = wire.findIndex(r => r.method === 'thread/settings/update' && r.params.threadId);
  assert.deepEqual([wire[update].params.threadId, wire[update].params.sandboxPolicy], ['park-thread', { type: 'readOnly' }]);
  assert.ok(update < wire.findIndex(r => r.method === 'turn/start' && r.params.threadId));
  assert.equal(f.session.threadResponse.sandbox.type, 'readOnly');

  for (const second of [{ crashOn: 'thread/resume' }, { applySandbox: configured, rejectMethod: { 'thread/settings/update': -32000 } }]) {
    const refused = makeHarness(t, { serverFactory: secondStart(second) });
    await refused.session.start();
    assert.equal(await refused.session.park(), true);
    await assert.rejects(refused.session.runOptions({ permissions: 'config' }), /本会话权限未更改/);
    assert.equal((await refused.session.runOptions({})).permissions, 'full');
  }
});

// Windows without a [windows] sandbox setting: a writable thread gets its sandbox only from the request that opens it.
const unconfiguredWindows = p => p.sandbox === 'workspace-write' && p.config?.['windows.sandbox'] !== 'unelevated'
  ? { type: 'readOnly' } : { type: TYPES[p.sandbox] || 'dangerFullAccess' };
const windowsHarness = (t, spec) => makeHarness(t, { platform: 'win32', spec, serverFactory: (_idx, pid) => makeServer({ pid, applySandbox: unconfiguredWindows }) });

test('Windows: a release never takes “ask” away, whether another choice was made before it or while released', async t => {
  for (const mode of ['full', 'config']) {
    const awake = windowsHarness(t, { permissions: 'ask' });
    await awake.session.start();
    await awake.session.runOptions({ permissions: mode });
    assert.deepEqual([awake.session.parkable(), await awake.session.park()], [{ ok: false, reason: 'ask_not_restorable' }, false], mode);
    assert.equal((await awake.session.runOptions({ permissions: 'ask' })).permissions, 'ask', mode);
    assert.deepEqual([await awake.session.park(), awake.servers.length], [true, 1], 'back on “ask” a resume opens it writable again');

    assert.equal((await awake.session.runOptions({ permissions: mode })).permissions, mode);
    assert.deepEqual([awake.session.parked, awake.session.threadResponse.sandbox.type], [false, 'dangerFullAccess']);
    assert.equal(awake.servers.at(-1).threadCalls('thread/resume').at(-1).params.sandbox, 'workspace-write');
    assert.equal((await awake.session.runOptions({ permissions: 'ask' })).permissions, 'ask', `${mode} chosen while released`);
  }
});

test('Windows: a thread reopened with full access by a mode change has no sandbox, so “ask” is refused as in a session started so', async t => {
  let mode = 'native';
  const f = windowsHarness(t, { permissions: 'ask', sessionMode: () => mode });
  await f.session.start();
  await f.session.runOptions({ permissions: 'full' });
  const before = f.servers.length;
  mode = 'conductor';
  await f.session.applyMode();
  assert.equal(f.servers.length, before + 1);
  await assert.rejects(f.session.runOptions({ permissions: 'ask' }), /这个会话启动时没有 Windows 沙箱/);
  assert.equal((await f.session.runOptions({})).permissions, 'full');
});

test('a model and depth chosen during the wake are set on the resumed thread before the waiting message', async t => {
  const f = await heldWake(t, { spec: { model: 'gpt-6.1-sol', effort: 'high', fast: false } });
  const sending = f.session.send({ clientMessageId: 'm', text: 'go' });
  await f.spawned(1);
  await f.servers[1].heldFor('thread/resume');
  const routed = f.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'xhigh', fast: false });
  await f.release();
  assert.deepEqual([(await routed).model, (await routed).effort, (await sending).status], ['gpt-6.2-sol', 'xhigh', 'delivered']);
  const wire = f.servers[1].wire, update = wire.findIndex(r => r.method === 'thread/settings/update'), turn = wire.findIndex(r => r.method === 'turn/start' && r.params.threadId);
  assert.deepEqual([wire[update].params.model, wire[update].params.effort], ['gpt-6.2-sol', 'xhigh']);
  assert.ok(update < turn);
  assert.deepEqual([wire[turn].params.model, wire[turn].params.effort], ['gpt-6.2-sol', 'xhigh']);
});

test('a wake never opens another conversation or other permissions: it fails with its reason', async t => {
  const gone = { code: -32600, message: 'no rollout found for thread id 00000000-0000-4000-8000-000000000001' };
  for (const [second, reason] of [[{ rejectMethod: { 'thread/resume': gone } }, /没有找到可恢复的 Codex 会话/], [{ applyApproval: 'on-request' }, /原来的权限/]]) {
    const f = makeHarness(t, { spec: { allowFreshResume: true }, serverFactory: idx => makeServer(idx === 1 ? second : {}) });
    await f.session.start();
    assert.equal(await f.session.park(), true);
    await assert.rejects(f.session.wake());
    assert.deepEqual(f.servers[1].threadCalls('thread/start'), []);
    assert.deepEqual([f.session.parked, f.session.snapshot().state], [true, 'idle']);
    assert.match(f.events.findLast(event => event.type === 'error').payload.message, reason);
  }
});

test('parkable() rejects reopening, parking, already_parked, waking and closed', async t => {
  // reopening (during applyMode)
  let mode = 'native';
  const modeGate = Promise.withResolvers(), stopping = Promise.withResolvers();
  const modeRun = makeHarness(t, { spec: { sessionMode: () => mode }, stopChild: async child => { child?.kill?.(); stopping.resolve(); await modeGate.promise; } });
  await modeRun.session.start();
  mode = 'conductor';
  const switching = modeRun.session.applyMode();
  await stopping.promise;
  assert.deepEqual(modeRun.session.parkable(), { ok: false, reason: 'reopening' });
  modeGate.resolve();
  await switching;

  // parking, already_parked, waking, closed
  const stopGate = Promise.withResolvers();
  const wakeRun = makeHarness(t, {
    serverFactory: (idx, pid) => makeServer({ pid, holdMethod: idx === 1 ? 'thread/resume' : null }),
    stopChild: async child => { child?.kill?.(); await stopGate.promise; },
  });
  await wakeRun.session.start();
  const parkingP = wakeRun.session.park();
  assert.deepEqual(wakeRun.session.parkable(), { ok: false, reason: 'parking' });
  assert.equal(await wakeRun.session.park(), false, 'second park while parking returns false');
  stopGate.resolve();
  assert.equal(await parkingP, true);
  assert.equal(wakeRun.session.parked, true);
  assert.deepEqual(wakeRun.session.parkable(), { ok: false, reason: 'already_parked' });
  const wakingP = wakeRun.session.wake();
  assert.deepEqual(wakeRun.session.parkable(), { ok: false, reason: 'waking' });
  const wakeSrv = await wakeRun.spawned(1);
  const replyResume = await wakeSrv.heldFor('thread/resume');
  replyResume({
    result: { thread: { id: 'park-thread', turns: [], status: { type: 'idle' } }, cwd: wakeRun.root, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' },
  });
  await wakingP;
  assert.equal(wakeRun.session.parked, false);
  await wakeRun.session.close();
  assert.deepEqual(wakeRun.session.parkable(), { ok: false, reason: 'closed' });
});

test('park and wake are unseen: no state/disconnect events, no history replay, commands and models stay listed, concurrent wake shares one start', async t => {
  const skills = [{ name: 'repo-skill', enabled: true, scope: 'repo', path: path.resolve(os.tmpdir(), 'repo-skill', 'SKILL.md'), description: 'Repo skill' }];
  const history = [{ id: 'old-t', status: 'completed', items: [{ id: 'old-msg', type: 'agentMessage', text: 'earlier' }] }];
  const f = makeHarness(t, { serverFactory: (_idx, pid) => makeServer({ pid, skills, history }) });
  fs.writeFileSync(path.join(f.home, 'AGENTS.md'), 'global rules');

  const opened = await f.session.resume({ providerSessionId: 'park-thread' });
  const beforeModels = await f.session.models();
  const beforeCommands = await f.session.commands();
  assert.equal(beforeModels.length, 1);
  assert.ok(beforeCommands.some(c => c.name === '/repo-skill'));
  assert.equal(f.events.filter(e => e.type === 'session.notice').length, 1);
  assert.equal(f.events.filter(e => e.replay).length, 1);

  const eventCountBeforePark = f.events.length;
  assert.equal(await f.session.park(), true);
  assert.equal(f.session.parked, true);
  assert.equal(f.session.pid, undefined);
  assert.equal(f.session.snapshot().state, 'idle');

  assert.deepEqual(await f.session.commands(), beforeCommands);
  assert.deepEqual(await f.session.models(), beforeModels);
  assert.equal(f.session.parked, true);
  assert.equal(f.servers.length, 1, 'neither commands() nor models() woke the parked session');

  await Promise.all([f.session.wake(), f.session.wake(), f.session.wake()]);
  assert.equal(f.servers.length, 2, 'concurrent wakes share one CLI launch');
  assert.equal(f.session.parked, false);
  await f.session.wake();
  assert.equal(f.servers.length, 2, 'wake() without parked is a no-op');

  const added = f.events.slice(eventCountBeforePark);
  assert.equal(added.some(e => e.type === 'session.state'), false, 'no session.state event on park or wake');
  assert.equal(added.some(e => e.replay), false, 'history is never replayed twice');
  assert.equal(added.some(e => e.type === 'session.notice'), false, 'host_rules notice is not repeated');
  assert.equal(f.session.snapshot().runtimeSessionId, opened.runtimeSessionId);
});

test('model, effort, fast, permissions and mode changes while parked take effect on wake without waking early', async t => {
  let mode = 'native';
  const f = windowsHarness(t, { permissions: 'ask', model: 'gpt-6.1-sol', effort: 'high', fast: false, sessionMode: () => mode });
  await f.session.start();
  assert.equal((await f.session.runOptions({})).permissions, 'ask');
  assert.equal(await f.session.park(), true);
  assert.equal(f.servers.length, 1);

  await f.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'medium', fast: true });
  mode = 'conductor';
  await f.session.applyMode();
  assert.equal((await f.session.runOptions({ permissions: 'ask' })).permissions, 'ask');
  assert.equal(f.session.parked, true);
  assert.equal(f.servers.length, 1, 'none of applyRouting, applyMode, runOptions woke the parked session');

  await f.session.wake();
  const resumed = f.servers.at(-1).threadCalls('thread/resume').at(-1).params;
  assert.deepEqual([resumed.model, resumed.serviceTier, resumed.config.model_reasoning_effort], ['gpt-6.2-sol', 'fast', 'medium']);
  assert.deepEqual([resumed.sandbox, resumed.approvalPolicy, resumed.config['windows.sandbox']], ['workspace-write', 'on-request', 'unelevated']);
  for (const [k, v] of Object.entries(OWN_AGENTS_LIMIT)) assert.equal(resumed.config[k], v, k);
  assert.equal((await f.session.runOptions({})).permissions, 'ask');

  const nonWritable = makeHarness(t, { platform: 'win32', spec: { permissions: 'full' } });
  await nonWritable.session.start();
  assert.equal(await nonWritable.session.park(), true);
  await assert.rejects(nonWritable.session.runOptions({ permissions: 'ask' }), /这个会话启动时没有 Windows 沙箱/);
  assert.deepEqual([nonWritable.session.parked, nonWritable.servers.length, (await nonWritable.session.runOptions({})).permissions], [true, 1, 'full']);
});

test('send() on a parked session wakes first in order; a failed wake returns the waiting messages unsent and the next message tries again', async t => {
  const ok = makeHarness(t);
  await ok.session.start();
  assert.equal(await ok.session.park(), true);
  const [r1, r2] = await Promise.all([
    ok.session.send({ clientMessageId: 'seq-1', text: 'first' }),
    ok.session.send({ clientMessageId: 'seq-2', text: 'second' }),
  ]);
  assert.deepEqual([r1.status, r2.status, ok.servers.length], ['delivered', 'delivered', 2]);
  const sentTexts = ok.servers[1].wire.filter(r => r.method === 'turn/start' && r.params?.threadId).map(r => r.params.input[0].text);
  assert.deepEqual(sentTexts, ['first', 'second']);

  const failing = makeHarness(t, {
    serverFactory: (idx, pid) => makeServer({ pid, crashOn: idx === 1 ? 'thread/resume' : null }),
  });
  await failing.session.start();
  assert.equal(await failing.session.park(), true);
  const [f1, f2] = await Promise.all([
    failing.session.send({ clientMessageId: 'fail-1', text: 'never lost 1' }),
    failing.session.send({ clientMessageId: 'fail-2', text: 'never lost 2' }),
  ]);
  assert.deepEqual([f1.status, f2.status, failing.session.parked, failing.session.snapshot().state], ['rejected', 'rejected', true, 'idle']);
  const errEvent = failing.events.findLast(e => e.type === 'error');
  assert.ok(errEvent && /simulated crash|退出/.test(errEvent.payload.message));
  const unsentItems = failing.session.snapshot().items.filter(item => item.content?.unsent === true).map(item => [item.itemId, item.content.text]);
  assert.deepEqual(unsentItems, [['fail-1', 'never lost 1'], ['fail-2', 'never lost 2']]);
  assert.deepEqual([failing.servers.length, turnsOf(failing.servers[1])], [2, []], 'all that waited share the one start');
  assert.equal((await failing.session.send({ clientMessageId: 'next', text: 'again' })).status, 'delivered');
  assert.deepEqual([failing.session.parked, failing.servers.length, turnsOf(failing.servers[2])], [false, 3, ['again']]);
});

test('close() while parked, parking, or waking ends stopped and leaves no process or stale occupancy lock', async t => {
  // 1. close() while parked releases occupancy lock
  const a = makeHarness(t);
  await a.session.start();
  assert.equal(await a.session.park(), true);
  await a.session.close();
  assert.deepEqual([a.session.parked, a.session.snapshot().state, a.session.pid], [false, 'stopped', undefined]);
  const replacement = a.factory.create({ owner: 'gui', projectId: 'p', terminalId: 't2', cwd: a.root, env: { CODEX_HOME: a.home, PATH: '' }, permissions: 'full' }, () => {});
  t.after(() => replacement.close());
  await replacement.resume({ providerSessionId: 'park-thread' });
  await replacement.close();

  // 2. close() while parking waits for the child stop and ends stopped
  const parkStop = Promise.withResolvers();
  const p = makeHarness(t, { stopChild: async child => { await parkStop.promise; child?.kill?.(); } });
  await p.session.start();
  const parkingP = p.session.park();
  const closingP = p.session.close();
  parkStop.resolve();
  await Promise.all([parkingP, closingP]);
  assert.deepEqual([p.session.parked, p.session.snapshot().state, p.servers[0].child.exitCode], [false, 'stopped', 0]);

  // 3. close() while waking stops the spawning child cleanly without failed/disconnected
  const b = makeHarness(t, { serverFactory: (idx, pid) => makeServer({ pid, holdMethod: idx === 1 ? 'thread/resume' : null }) });
  await b.session.start();
  assert.equal(await b.session.park(), true);
  const wakingP = b.session.wake();
  const wakeSrv = await b.spawned(1);
  await wakeSrv.written(r => r.method === 'thread/resume' && r.params?.threadId);
  const statesBeforeClose = b.events.length;
  await b.session.close();
  await assert.rejects(wakingP);
  const afterStates = b.events.slice(statesBeforeClose).filter(e => e.type === 'session.state').map(e => e.payload.state);
  assert.deepEqual(afterStates, ['stopping', 'stopped']);
  assert.deepEqual([wakeSrv.child.exitCode, b.session.pid], [0, undefined]);
});

test('100 rounds of park and wake leave no process, listener or timer', async t => {
  let aliveChildren = 0;
  const activeTimers = new Set();
  const timers = {
    setTimeout(fn, delay) {
      const id = setTimeout(() => { activeTimers.delete(id); fn(); }, delay);
      activeTimers.add(id);
      return id;
    },
    clearTimeout(id) { activeTimers.delete(id); clearTimeout(id); },
  };
  const f = makeHarness(t, {
    timers,
    serverFactory: (_idx, pid) => {
      aliveChildren++;
      const srv = makeServer({ pid });
      srv.child.once('close', () => { aliveChildren--; });
      return srv;
    },
  });
  await f.session.start();
  const baselineEvents = f.events.length;
  const baselineListeners = Object.fromEntries(process.eventNames().map(name => [String(name), process.listenerCount(name)]));

  for (let i = 0; i < 100; i++) {
    assert.deepEqual(f.session.parkable(), { ok: true }, `round ${i} parkable`);
    assert.equal(await f.session.park(), true, `round ${i} park`);
    assert.equal(aliveChildren, 0, `round ${i} zero alive processes while parked`);
    assert.equal(f.session.pid, undefined);
    await f.session.wake();
    assert.equal(aliveChildren, 1, `round ${i} one alive process after wake`);
  }

  assert.equal(f.servers.length, 101);
  assert.equal(f.events.slice(baselineEvents).some(e => e.type === 'session.state' || e.replay), false, 'zero state/replay events across 100 rounds');
  assert.equal((await f.session.send({ clientMessageId: 'after-100', text: 'still works' })).status, 'delivered');
  await f.session.close();
  assert.equal(aliveChildren, 0, 'no process left after close');
  assert.equal(activeTimers.size, 0, 'no timer left after 100 rounds');
  for (const name of process.eventNames()) {
    assert.equal(process.listenerCount(name), baselineListeners[String(name)] ?? 0, `process listener leak on ${String(name)}`);
  }
});

test('remoteCodexLimits reads through the live SSH session without spawning a second remote app-server', async t => {
  const f = makeHarness(t, { spec: { kind: 'ssh', cwd: '/srv/project', env: {} } });
  await f.session.start();
  let remoteOpens = 0;
  const remote = { closed: false, request: async op => { if (op === 'codex-open') remoteOpens++; throw new Error('must not spawn'); } };

  const limits = await codexPolicy.remoteLimits(remote, { live: () => f.session.planUsage() }, () => 1000);
  assert.equal(remoteOpens, 0, 'reused live SSH Codex session instead of spawning codex-open');
  assert.equal(limits.state, 'ready');
  assert.equal(limits.limitsById.codex.primary.usedPercent, 15);
  assert.equal(limits.billingRoute, 'subscription');

  const remoteSignedOut = { closed: false, request: async () => { remoteOpens++; throw new Error('must not spawn'); } };
  const none = await codexPolicy.remoteLimits(remoteSignedOut, { live: async () => ({ account: { kind: 'none' }, limits: null }) }, () => 2000);
  assert.equal(remoteOpens, 0);
  assert.equal(none.state, 'unavailable');
  assert.match(none.reason, /没有登录/);
});

test('Codex process guard runs cli-adapters/process-kill.cjs directly instead of loading dispatch.cjs', () => {
  const hook = guardHookCommand({ command: process.execPath, args: ['/opt/integration/dispatch.cjs', 'guard-command'] }, process.platform);
  assert.doesNotMatch(hook, /dispatch\.cjs/);
  assert.match(hook, /process-kill\.cjs/);
  const runShell = (cmd, input) => process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `${cmd}; exit $LASTEXITCODE`], { input, encoding: 'utf8', windowsHide: true })
    : spawnSync('/bin/sh', ['-c', cmd], { input, encoding: 'utf8' });
  const denied = runShell(hook, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'taskkill /F /IM node.exe' } }));
  assert.equal(denied.status, 2);
  assert.ok(denied.stderr.includes(KILL_BY_NAME_HINT), denied.stderr);
  const allowed = runShell(hook, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'taskkill /PID 1234 /F' } }));
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stderr, '');
});
