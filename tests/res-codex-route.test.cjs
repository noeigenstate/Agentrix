require('./fixtures/team-isolation.cjs');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime, tierOfFast } = require('../electron/features/codex-app-server/index.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createNativeUsage } = require('../electron/features/native-session/agent-usage.cjs');

const DEPTHS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const SPEEDS = [false, true, 'ultrafast'];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SHARED = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-route-')), ROLLOUT = path.join(SHARED, 'rollout.jsonl');
fs.writeFileSync(ROLLOUT, '');
after(() => fs.rmSync(SHARED, { recursive: true, force: true }));

function makeServer(opts = {}) {
  const child = new EventEmitter(), wire = [];
  let turns = 0;
  child.pid = opts.pid || 4000;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0);
  };
  const send = msg => { if (!child.stdout.destroyed) child.stdout.write(JSON.stringify(msg) + '\n'); };
  const threadId = opts.threadId || 'route-thread';
  const notify = (method, params) => send({ method, params: { threadId, ...params } });
  const handle = req => {
    const p = req.params || {};
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(req.method) && !p.threadId) {
      return send({ id: req.id, error: { code: -32602, message: 'missing threadId' } });
    }
    const err = opts.reject?.(req.method, p, wire);
    if (err) return send({ id: req.id, error: err });
    if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'codex/0.180.0' } });
    if (req.method === 'config/read') return send({ id: req.id, result: { config: { mcp_servers: {} }, origins: {} } });
    if (req.method === 'skills/list') return send({ id: req.id, result: { data: [] } });
    if (req.method === 'account/rateLimits/read') return send({ id: req.id, result: { rateLimits: {} } });
    // What Codex answers before a park: one finished turn, nothing running, the conversation in its file.
    if (req.method === 'thread/turns/list') return send({ id: req.id, result: { data: [{ id: 'turn-0', status: 'completed', items: [] }], nextCursor: null } });
    if (req.method === 'thread/backgroundTerminals/list') return send({ id: req.id, result: { data: [], nextCursor: null } });
    if (req.method === 'thread/read') return send({ id: req.id, result: { thread: { id: p.threadId, status: { type: 'idle' }, path: ROLLOUT } } });
    if (req.method === 'thread/start' || req.method === 'thread/resume') {
      const answer = opts.onThread?.(req.method, p) || {};
      const serviceTier = Object.hasOwn(answer, 'serviceTier') ? answer.serviceTier : p.serviceTier ?? null;
      return send({ id: req.id, result: {
        thread: { id: p.threadId || threadId, turns: [], status: { type: 'idle' }, path: ROLLOUT }, cwd: p.cwd,
        model: Object.hasOwn(answer, 'model') ? answer.model : p.model ?? null,
        reasoningEffort: Object.hasOwn(answer, 'effort') ? answer.effort : p.config?.model_reasoning_effort ?? null,
        serviceTier, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user',
      } });
    }
    if (req.method === 'thread/settings/update') {
      const answer = opts.onUpdate?.(p);
      if (answer !== 'silent') {
        const notices = Array.isArray(answer) ? answer : [answer || {}];
        for (const row of notices) {
          const serviceTier = Object.hasOwn(row, 'serviceTier') ? row.serviceTier : p.serviceTier ?? null;
          notify('thread/settings/updated', { threadSettings: {
            model: Object.hasOwn(row, 'model') ? row.model : p.model,
            effort: Object.hasOwn(row, 'effort') ? row.effort : p.effort,
            ...(serviceTier !== 'omit' && { serviceTier }),
          } });
        }
      }
      return send({ id: req.id, result: {} });
    }
    if (req.method === 'turn/start') {
      const turn = { id: `turn-${++turns}`, status: 'inProgress', items: [] };
      send({ id: req.id, result: { turn } });
      notify('turn/started', { turn });
      opts.onTurn?.(p, turn, notify);
      notify('turn/completed', { turn: { id: turn.id, status: 'completed', items: [] } });
      return;
    }
    send({ id: req.id, result: {} });
  };
  child.stdin = new Writable({
    write(bytes, _enc, done) {
      for (const line of bytes.toString().trim().split('\n')) {
        if (!line) continue;
        const req = JSON.parse(line);
        wire.push(req);
        if (req.id != null) queueMicrotask(() => handle(req));
      }
      done();
    },
  });
  return { child, wire, notify };
}

function harness(t, { spec = {}, serverFactory } = {}) {
  const root = tempDir(t), home = path.join(root, 'home');
  fs.mkdirSync(home);
  const servers = [], events = [];
  const factory = createCodexRuntime({
    platform: 'linux',
    resolveExecutable: async () => 'fake-codex',
    spawnProcess: () => {
      const srv = serverFactory ? serverFactory(servers.length) : makeServer({ pid: 4000 + servers.length });
      servers.push(srv);
      return srv.child;
    },
    stopChild: async child => { child?.kill?.(); },
  });
  const base = { owner: 'gui', projectId: 'p', terminalId: 't', cwd: root, env: { CODEX_HOME: home, PATH: '' }, permissions: 'full', ...spec };
  const session = factory.create(base, event => events.push(event));
  t.after(() => session.close());
  return { session, servers, events, routing: () => events.filter(e => e.type === 'routing.updated').map(e => e.payload) };
}

test('table: every depth and speed (normal, fast, ultrafast) holds across start, resume, mid-session change and wake after park', async t => {
  for (const effort of DEPTHS) {
    for (const fast of SPEEDS) {
      const tier = tierOfFast(fast), label = `${effort}/${String(fast)}`;
      const seat = { model: 'gpt-6.1-sol', effort, fast };

      // Start
      const started = harness(t, { spec: seat });
      await started.session.start();
      const startReq = started.servers[0].wire.find(r => r.method === 'thread/start').params;
      assert.deepEqual([startReq.model, startReq.config.model_reasoning_effort, startReq.serviceTier], ['gpt-6.1-sol', effort, tier], `start wire ${label}`);
      assert.deepEqual(started.routing().at(-1), { declared: seat, effective: seat, observed: { model: null, effort: null, fast: null }, reason: null }, `start event ${label}`);
      await started.session.send({ clientMessageId: 'turn-start', text: 'go' });
      const turnReq = started.servers[0].wire.find(r => r.method === 'turn/start' && r.params?.threadId).params;
      assert.deepEqual([turnReq.model, turnReq.effort, turnReq.serviceTier], ['gpt-6.1-sol', effort, tier], `start turn ${label}`);
      await started.session.close();

      // Resume
      const resumed = harness(t, { spec: { ...seat, providerSessionId: 'saved-thread' } });
      await resumed.session.resume();
      const resumeReq = resumed.servers[0].wire.find(r => r.method === 'thread/resume' && r.params.threadId).params;
      assert.deepEqual([resumeReq.model, resumeReq.config.model_reasoning_effort, resumeReq.serviceTier], ['gpt-6.1-sol', effort, tier], `resume wire ${label}`);
      assert.deepEqual(resumed.routing().at(-1), { declared: seat, effective: seat, observed: { model: null, effort: null, fast: null }, reason: null }, `resume event ${label}`);
      await resumed.session.close();

      // Change in the middle, then park -> change while parked -> wake
      const initial = { model: 'gpt-6.1-mini', effort: effort === 'low' ? 'high' : 'low', fast: !fast };
      const live = harness(t, { spec: initial });
      await live.session.start();
      await live.session.applyRouting(seat);
      const upd = live.servers[0].wire.findLast(r => r.method === 'thread/settings/update').params;
      assert.deepEqual([upd.model, upd.effort, upd.serviceTier], ['gpt-6.1-sol', effort, tier], `change wire ${label}`);
      assert.deepEqual(live.routing().at(-1), { declared: seat, effective: seat, observed: { model: null, effort: null, fast: null }, reason: null }, `change event ${label}`);
      await live.session.send({ clientMessageId: 'turn-mid', text: 'go' });
      const midTurn = live.servers[0].wire.findLast(r => r.method === 'turn/start' && r.params?.threadId).params;
      assert.deepEqual([midTurn.model, midTurn.effort, midTurn.serviceTier], ['gpt-6.1-sol', effort, tier], `change turn ${label}`);

      assert.equal(await live.session.park(), true, `park ${label}`);
      const next = { model: 'gpt-6.2-sol', effort, fast };
      await live.session.applyRouting(next);
      assert.deepEqual(live.routing().at(-1), {
        declared: next, effective: { model: null, effort: null, fast: null }, observed: { model: null, effort: null, fast: null }, reason: null,
      }, `parked change must leave effective null ${label}`);
      await live.session.wake();
      const wakeReq = live.servers[1].wire.find(r => r.method === 'thread/resume' && r.params.threadId).params;
      assert.deepEqual([wakeReq.model, wakeReq.config.model_reasoning_effort, wakeReq.serviceTier], ['gpt-6.2-sol', effort, tier], `wake wire ${label}`);
      assert.deepEqual(live.routing().at(-1), { declared: next, effective: next, observed: { model: null, effort: null, fast: null }, reason: null }, `wake event ${label}`);
      await live.session.close();
    }
  }
});

test('refused speed on turn/start, thread/start, update and wake keeps chosen speed, retries on next turn/session and clears on acceptance', async t => {
  const rejectTier = (denied) => (method, p) => denied(method, p.serviceTier)
    ? { code: -32602, message: `Unsupported serviceTier ${p.serviceTier}` } : null;

  // 1) turn/start refuses ultrafast -> fast -> runs default; spec.fast stays ultrafast and next turns retry it, then acceptance clears reason.
  let turnRejects = true;
  const onTurn = harness(t, {
    spec: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    serverFactory: idx => makeServer({ pid: 4100 + idx, reject: rejectTier((m, tier) => m === 'turn/start' && turnRejects && tier !== 'default') }),
  });
  await onTurn.session.start();
  await onTurn.session.send({ clientMessageId: 't1', text: 'first' });
  const t1Tiers = onTurn.servers[0].wire.filter(r => r.method === 'turn/start' && r.params.clientUserMessageId === 't1').map(r => r.params.serviceTier);
  assert.deepEqual(t1Tiers, ['ultrafast', 'fast', 'default']);
  assert.deepEqual([onTurn.routing().at(-1).declared.fast, onTurn.routing().at(-1).effective.fast, onTurn.routing().at(-1).reason], ['ultrafast', false, 'fast_unsupported']);

  await onTurn.session.send({ clientMessageId: 't2', text: 'second' });
  const t2Tiers = onTurn.servers[0].wire.filter(r => r.method === 'turn/start' && r.params.clientUserMessageId === 't2').map(r => r.params.serviceTier);
  assert.deepEqual(t2Tiers, ['ultrafast', 'fast', 'default'], 'chosen ultrafast stays stored and is tried again on the next turn');
  assert.deepEqual([onTurn.routing().at(-1).declared.fast, onTurn.routing().at(-1).effective.fast, onTurn.routing().at(-1).reason], ['ultrafast', false, 'fast_unsupported']);

  turnRejects = false;
  await onTurn.session.send({ clientMessageId: 't3', text: 'third' });
  const t3Tiers = onTurn.servers[0].wire.filter(r => r.method === 'turn/start' && r.params.clientUserMessageId === 't3').map(r => r.params.serviceTier);
  assert.deepEqual(t3Tiers, ['ultrafast']);
  const lastT3 = onTurn.routing().at(-1);
  assert.deepEqual([lastT3.declared.fast, lastT3.effective.fast, lastT3.reason], ['ultrafast', 'ultrafast', null], 'later acceptance clears fast_unsupported');

  // 2) thread/start refuses ultrafast -> fast -> default; next turn and wake after park still try ultrafast.
  let wakeRejects = true;
  const onStart = harness(t, {
    spec: { model: 'gpt-6.1-sol', effort: 'high', fast: 'ultrafast' },
    serverFactory: idx => makeServer({
      pid: 4200 + idx,
      reject: rejectTier((m, tier) => (m === 'thread/start' || m === 'turn/start' || m === 'thread/resume' && wakeRejects) && tier !== 'default'),
    }),
  });
  await onStart.session.start();
  assert.deepEqual(onStart.servers[0].wire.filter(r => r.method === 'thread/start').map(r => r.params.serviceTier), ['ultrafast', 'fast', 'default']);
  assert.deepEqual([onStart.routing().at(-1).declared.fast, onStart.routing().at(-1).effective.fast, onStart.routing().at(-1).reason], ['ultrafast', false, 'fast_unsupported']);
  await onStart.session.send({ clientMessageId: 's1', text: 'turn' });
  assert.deepEqual(onStart.servers[0].wire.filter(r => r.method === 'turn/start' && r.params?.threadId).map(r => r.params.serviceTier), ['ultrafast', 'fast', 'default']);
  assert.equal(await onStart.session.park(), true);
  wakeRejects = false;
  await onStart.session.wake();
  assert.deepEqual(onStart.servers[1].wire.filter(r => r.method === 'thread/resume' && r.params.threadId).map(r => r.params.serviceTier), ['ultrafast']);
  assert.deepEqual([onStart.routing().at(-1).declared.fast, onStart.routing().at(-1).effective.fast, onStart.routing().at(-1).reason], ['ultrafast', 'ultrafast', null]);

  // 3) thread/settings/update refuses ultrafast -> runs fast; next turn still tries ultrafast; model/effort error never swaps.
  const onUpdate = harness(t, {
    spec: { model: 'gpt-6.1-sol', effort: 'medium', fast: false },
    serverFactory: idx => makeServer({
      pid: 4300 + idx,
      reject: rejectTier((m, tier) => m === 'thread/settings/update' && tier === 'ultrafast'),
    }),
  });
  await onUpdate.session.start();
  await onUpdate.session.applyRouting({ model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' });
  assert.deepEqual(onUpdate.servers[0].wire.filter(r => r.method === 'thread/settings/update').map(r => r.params.serviceTier), ['ultrafast', 'fast']);
  assert.deepEqual([onUpdate.routing().at(-1).declared.fast, onUpdate.routing().at(-1).effective.fast, onUpdate.routing().at(-1).reason], ['ultrafast', true, 'fast_unsupported']);
  await onUpdate.session.send({ clientMessageId: 'u1', text: 'after update' });
  assert.equal(onUpdate.servers[0].wire.findLast(r => r.method === 'turn/start' && r.params?.threadId).params.serviceTier, 'ultrafast');
});

test('with no seat chosen every turn and reopening names the values the thread opened with, until a seat is chosen', async t => {
  let mode = 'native';
  const f = harness(t, { spec: { sessionMode: () => mode }, serverFactory: idx => makeServer({ pid: 4350 + idx,
    onThread: (_method, p) => p.model ? {} : { model: 'gpt-6.1-sol', effort: 'high', serviceTier: 'default' } }) });
  const lastTurn = () => {
    const { model, effort, serviceTier } = f.servers.at(-1).wire.findLast(r => r.method === 'turn/start' && r.params?.threadId).params;
    return [model, effort, serviceTier];
  };
  await f.session.start();
  await f.session.send({ clientMessageId: 'n1', text: 'go' });
  assert.deepEqual(lastTurn(), ['gpt-6.1-sol', 'high', 'default']);
  assert.deepEqual(f.routing().at(-1).declared, { model: null, effort: null, fast: null }, 'no choice is reported as made');
  mode = 'conductor';
  await f.session.send({ clientMessageId: 'n2', text: 'go' });
  const { model, serviceTier, config } = f.servers[1].wire.find(r => r.method === 'thread/resume' && r.params.threadId).params;
  assert.deepEqual([model, serviceTier, config.model_reasoning_effort], ['gpt-6.1-sol', 'default', 'high']);
  assert.deepEqual(lastTurn(), ['gpt-6.1-sol', 'high', 'default']);
  await f.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'low', fast: true });
  await f.session.send({ clientMessageId: 'n3', text: 'go' });
  assert.deepEqual(lastTurn(), ['gpt-6.2-sol', 'low', 'fast']);
});

test('serviceTier: null and unknown tiers stay unknown (null), never fast_unsupported, and keep chosen speed', async t => {
  for (const fast of SPEEDS) {
    const tier = tierOfFast(fast), label = `null-tier/${String(fast)}`;
    const f = harness(t, {
      spec: { model: 'gpt-6.1-sol', effort: 'high', fast },
      serverFactory: idx => makeServer({
        pid: 4400 + idx,
        onThread: () => ({ serviceTier: null }),
        onUpdate: () => ({ serviceTier: null }),
      }),
    });
    await f.session.start();
    assert.deepEqual(f.routing().at(-1), {
      declared: { model: 'gpt-6.1-sol', effort: 'high', fast },
      effective: { model: 'gpt-6.1-sol', effort: 'high', fast: null },
      observed: { model: null, effort: null, fast: null },
      reason: null,
    }, `start ${label}`);

    await f.session.applyRouting({ model: 'gpt-6.1-sol', effort: 'xhigh', fast });
    assert.deepEqual(f.routing().at(-1), {
      declared: { model: 'gpt-6.1-sol', effort: 'xhigh', fast },
      effective: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: null },
      observed: { model: null, effort: null, fast: null },
      reason: null,
    }, `update ${label}`);

    f.servers[0].notify('thread/settings/updated', { threadSettings: { model: 'gpt-6.1-sol', effort: 'xhigh', serviceTier: null } });
    assert.deepEqual([f.routing().at(-1).effective.fast, f.routing().at(-1).reason], [null, null], `unsolicited null ${label}`);

    f.servers[0].notify('thread/settings/updated', { threadSettings: { model: 'gpt-6.1-sol', effort: 'xhigh', serviceTier: 'unknown-tier' } });
    assert.deepEqual([f.routing().at(-1).effective.fast, f.routing().at(-1).reason], [null, null], `unknown tier ${label}`);

    await f.session.send({ clientMessageId: 'after-null', text: 'hi' });
    assert.equal(f.servers[0].wire.findLast(r => r.method === 'turn/start' && r.params?.threadId).params.serviceTier, tier, `turn preserves chosen tier ${label}`);
    await f.session.close();
  }
});

test('table: differing model, depth and speed each get their own report across start, resume, change, reroute and wake, and matching clears it', async t => {
  const cases = [
    ['all three differ', { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' }, { model: 'gpt-6.1-mini', effort: 'low', serviceTier: 'default' },
      { model: 'gpt-6.1-mini', effort: 'low', fast: false }, ['fast_unsupported', 'effort_mismatch', 'model_mismatch']],
    ['model and depth differ, tier null', { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' }, { model: 'gpt-6.1-mini', effort: 'low', serviceTier: null },
      { model: 'gpt-6.1-mini', effort: 'low', fast: null }, ['effort_mismatch', 'model_mismatch']],
    ['model differs only', { model: 'gpt-6.1-sol', effort: 'xhigh', fast: false }, { model: 'gpt-6.1-mini', effort: 'xhigh', serviceTier: 'default' },
      { model: 'gpt-6.1-mini', effort: 'xhigh', fast: false }, ['model_mismatch']],
    ['depth differs only', { model: 'gpt-6.1-sol', effort: 'xhigh', fast: false }, { model: 'gpt-6.1-sol', effort: 'low', serviceTier: 'default' },
      { model: 'gpt-6.1-sol', effort: 'low', fast: false }, ['effort_mismatch']],
    ['speed unexpectedly faster', { model: 'gpt-6.1-sol', effort: 'high', fast: false }, { model: 'gpt-6.1-sol', effort: 'high', serviceTier: 'fast' },
      { model: 'gpt-6.1-sol', effort: 'high', fast: true }, ['fast_mismatch']],
  ];
  for (const [name, chosen, answer, expectedEffective, expectedReasons] of cases) {
    // Start
    const started = harness(t, { spec: chosen, serverFactory: idx => makeServer({ pid: 4500 + idx, onThread: () => answer }) });
    await started.session.start();
    const startEvents = started.routing();
    assert.deepEqual(startEvents.map(e => e.reason), expectedReasons, `start reasons: ${name}`);
    for (const ev of startEvents) {
      assert.deepEqual(ev.declared, chosen, `start declared: ${name}`);
      assert.deepEqual(ev.effective, expectedEffective, `start effective: ${name}`);
    }
    // Later matching notice clears mismatch
    started.servers[0].notify('thread/settings/updated', { threadSettings: { model: chosen.model, effort: chosen.effort, serviceTier: tierOfFast(chosen.fast) } });
    assert.deepEqual([started.routing().at(-1).effective, started.routing().at(-1).reason], [chosen, null], `cleared: ${name}`);
    await started.session.close();

    // Resume
    const resumed = harness(t, { spec: { ...chosen, providerSessionId: 'res-id' }, serverFactory: idx => makeServer({ pid: 4600 + idx, onThread: () => answer }) });
    await resumed.session.resume();
    assert.deepEqual(resumed.routing().map(e => e.reason), expectedReasons, `resume reasons: ${name}`);
    await resumed.session.close();

    // Change in the middle
    const mid = harness(t, {
      spec: { model: 'gpt-6.0-base', effort: 'medium', fast: false },
      serverFactory: idx => makeServer({ pid: 4700 + idx, onUpdate: () => answer }),
    });
    await mid.session.start();
    const beforeMid = mid.routing().length;
    await mid.session.applyRouting(chosen);
    const midEvents = mid.routing().slice(beforeMid);
    assert.deepEqual(midEvents.map(e => e.reason), expectedReasons, `change reasons: ${name}`);
    assert.deepEqual(midEvents.at(-1).declared, chosen, `change declared: ${name}`);
    assert.deepEqual(midEvents.at(-1).effective, expectedEffective, `change effective: ${name}`);
    await mid.session.close();

    // Wake after park returning a differing answer
    let differOnWake = false;
    const parked = harness(t, {
      spec: chosen,
      serverFactory: idx => makeServer({ pid: 4800 + idx, onThread: () => differOnWake ? answer : {} }),
    });
    await parked.session.start();
    assert.equal(await parked.session.park(), true);
    differOnWake = true;
    const beforeWake = parked.routing().length;
    await parked.session.wake();
    assert.deepEqual(parked.routing().slice(beforeWake).map(e => e.reason), expectedReasons, `wake reasons: ${name}`);
    await parked.session.close();
  }
});

test('model/rerouted reports model_mismatch and clears on recovery; unsupported settings update keeps effective null', async t => {
  const reroute = harness(t, {
    spec: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    serverFactory: idx => makeServer({ pid: 4900 + idx, reject: m => m === 'thread/settings/update' ? { code: -32601, message: 'Method not found' } : null }),
  });
  await reroute.session.start();
  reroute.servers[0].notify('model/rerouted', { fromModel: 'gpt-6.1-sol', toModel: 'gpt-6.1-mini', reason: 'highRiskCyberActivity' });
  assert.deepEqual([reroute.routing().at(-1).declared.model, reroute.routing().at(-1).effective.model, reroute.routing().at(-1).reason],
    ['gpt-6.1-sol', 'gpt-6.1-mini', 'model_mismatch']);
  reroute.servers[0].notify('model/rerouted', { fromModel: 'gpt-6.1-mini', toModel: 'gpt-6.1-sol' });
  assert.deepEqual([reroute.routing().at(-1).effective.model, reroute.routing().at(-1).reason], ['gpt-6.1-sol', null]);
  await reroute.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'low', fast: true });
  assert.deepEqual(reroute.routing().at(-1), {
    declared: { model: 'gpt-6.2-sol', effort: 'low', fast: true },
    effective: { model: null, effort: null, fast: null },
    observed: { model: null, effort: null, fast: null },
    reason: null,
  }, 'unsupported thread/settings/update never copies wish into effective');
});

test('terminal-events applyNativeRouting and round memory follow observed over stale effective and clear on null', async () => {
  const project = { id: 'p', kind: 'local', path: os.tmpdir() };
  const spec = { agent: 'codex', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'rt-1', cwd: project.path, env: {} };
  const sessions = new Map(), recorded = [];
  let schedules = 0;
  const host = createShellEvents({
    sessions, nativeSpecs: new Map([['t', spec]]), quitting: false, now: () => 1000, t: x => x,
    createNativeUsage, nativeSessions: { tokenRate: () => null },
    PromptQueue: class { constructor() { this.items = []; } enqueue() {} start() {} cancel() {} deliver() {} },
    CompletionWork: class { constructor() { this.notifications = new Set(); } begin() {} },
    ActionLog: class {}, ConversationLog: class {},
    bindDispatchInbox() {}, applyActivity() {}, scheduleState: () => { ++schedules; },
    store: { projects: [project], findTerminal: () => ({ project, record: {} }), expectCompletion() {}, setRestore() {} },
    recordMemoryRound: (_project, _cwd, round) => { recorded.push(round); },
  });
  let seq = 0;
  const emit = (type, payload, extra = {}) => {
    const ev = { schemaVersion: 1, eventId: `e-${++seq}`, sequence: seq, connectionEpoch: 'ep-1', provider: 'codex',
      transport: 'codex-app-server', projectId: 'p', terminalId: 't', runtimeSessionId: 'rt-1', providerSessionId: 'th-1',
      runId: null, turnId: null, itemId: null, receivedAtMs: 1000 + seq, occurredAtMs: null, replay: false, type, payload, ...extra };
    host.observeNativeMemory(spec, ev);
    host.structuredEvent('t', ev);
  };
  emit('session.state', { state: 'starting', reason: null });
  const s = sessions.get('t');

  // 1) Initial effective populates agentSettings
  emit('routing.updated', {
    declared: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    effective: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    observed: { model: null, effort: null, fast: null }, reason: null,
  });
  assert.deepEqual(s.agentSettings, { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast', ultracode: null });
  assert.equal(s.nativeObservedModel, 'gpt-6.1-sol');

  // 2) Later event with effective: null and different observed MUST replace agentSettings and scheduleState
  const beforeObserved = schedules;
  emit('routing.updated', {
    declared: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    effective: null,
    observed: { model: 'gpt-6.1-mini', effort: 'low', fast: false }, reason: 'model_mismatch',
  });
  assert.deepEqual(s.agentSettings, { model: 'gpt-6.1-mini', effort: 'low', fast: false, ultracode: null });
  assert.equal(s.nativeObservedModel, 'gpt-6.1-mini');
  assert.equal(schedules, beforeObserved + 1);

  // 3) Event with both effective and differing observed: observed wins for both agentSettings and round memory
  emit('routing.updated', {
    declared: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    effective: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: 'ultrafast' },
    observed: { model: 'gpt-6.1-nano', effort: 'medium', fast: true }, reason: 'model_mismatch',
  });
  assert.deepEqual(s.agentSettings, { model: 'gpt-6.1-nano', effort: 'medium', fast: true, ultracode: null });
  assert.equal(s.nativeObservedModel, 'gpt-6.1-nano');
  emit('turn.started', { origin: 'user', clientMessageId: 'c1' }, { turnId: 'turn-1' });
  emit('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'done' } }, { turnId: 'turn-1', itemId: 'msg-1' });
  emit('turn.completed', { status: 'completed', error: null }, { turnId: 'turn-1' });
  await Promise.resolve();
  assert.equal(recorded.at(-1).entries[0].speaker_model, 'gpt-6.1-nano');

  // 4) Unstated fast (null) and unconfirmed all-null clear stale values instead of latching old effective
  emit('routing.updated', {
    declared: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: true },
    effective: { model: 'gpt-6.1-sol', effort: 'xhigh', fast: null },
    observed: { model: null, effort: null, fast: null }, reason: null,
  });
  assert.deepEqual(s.agentSettings, { model: 'gpt-6.1-sol', effort: 'xhigh', fast: null, ultracode: null });
  emit('routing.updated', {
    declared: { model: 'gpt-6.2-sol', effort: 'low', fast: false },
    effective: { model: null, effort: null, fast: null },
    observed: { model: null, effort: null, fast: null }, reason: null,
  });
  assert.deepEqual(s.agentSettings, { model: null, effort: null, fast: null, ultracode: null });
  assert.equal(s.nativeObservedModel, null);
});
