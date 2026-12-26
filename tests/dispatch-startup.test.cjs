require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createEventServer } = require('../electron/events.cjs');
const { run, commandOf, claudeStreamInput, argumentsOf } = require('../integration/dispatch.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { apiEnvironment } = require('../electron/features/claude-sdk/credentials.cjs');
const { answeringBroker } = require('./fixtures/claude-broker.cjs');

async function visibilityFixture(t, refused, agent = 'claude', connect = null) {
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
  const { EventEmitter } = require('node:events'), { PassThrough, Writable } = require('node:stream');
  const { Module, createRequire } = require('node:module');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-starting-row-'));
  const calls = new AgentCalls({ local: false });
  const parent = { terminalId: 'terminal', sessionKey: 'synthetic-admission-key' };
  // Every row change arrives as a dispatch event, so each accepted event wakes the waiters.
  const events = [], waiters = new Set(), helper = path.join(__dirname, '../integration/dispatch.cjs'), realRequire = createRequire(helper);
  const server = await createEventServer(event => {
    events.push(event);
    acceptDispatch(parent, event, calls);
    for (const wake of waiters) wake();
  });
  t.after(() => server.close());
  const loaded = new Module(helper, module); loaded.filename = helper; loaded.paths = module.paths;
  loaded.require = name => {
    if (name.replaceAll('\\', '/').endsWith('/features/agents/dispatch-control.cjs')) return { async connectDispatchControl(auth) {
      assert.equal(auth.cwd, root); assert.equal(auth.agent, agent); assert.deepEqual(auth.allow, []);
      if (connect) return connect();
      if (refused) throw Object.assign(new Error('control_unavailable'), { stage: 'control_register',
        category: agent === 'codex' ? 'dispatch.project_mismatch' : 'dispatch.unknown_run', leadMode: 'native' });
      return { connected: true, close() {}, async request(method) { assert.equal(method, 'claude-sdk.run'); } };
    } };
    return realRequire(name);
  };
  loaded._compile(fs.readFileSync(helper, 'utf8'), helper);
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: server.address, controlAddress: 'synthetic-control', projectId: parent.terminalId,
    sessionKey: parent.sessionKey, controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, 'Synthetic task');
  let launched, output = '', child;
  const ready = new Promise(resolve => { launched = resolve; });
  const finished = loaded.exports.run([agent, '--role', 'review', '--title', 'Synthetic visibility', '--model', 'synthetic-model', '--effort', 'high',
    ...(agent === 'claude' ? ['--permission', 'plan'] : []), '--cwd', root, '--brief', brief, '--out', out], {
    env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap },
    stdout: { write: text => { output += text; } },
    resolveExecutable: () => ({ file: 'synthetic-cli', args: [] }),
    launch: () => {
      child = new EventEmitter(); child.pid = process.pid; child.exitCode = null;
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = agent === 'codex' ? new PassThrough() : new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      child.kill = () => child.end();
      child.end = () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit('exit', 0); child.emit('close', 0, null);
      };
      if (connect) child.remote = true;
      else if (agent === 'codex') {
        // This in-memory peer owns termination; no OS process or process tree belongs to it.
        child.remote = true;
        const peer = path.join(__dirname, 'fixtures/codex-app-server.cjs');
        require('node:vm').runInNewContext(fs.readFileSync(peer, 'utf8'), { require: createRequire(peer), setTimeout, clearTimeout,
          process: { argv: ['node', peer, 'app-server'], env: {}, cwd: () => root, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
            exit: () => child.end() } });
      }
      launched(child); return child;
    },
  });
  t.after(async () => { child?.end(); await finished; calls.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  await Promise.race([ready, finished]);
  const until = predicate => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(wake); reject(new Error('Synthetic visibility event was not received')); }, 1500);
    const wake = () => { if (predicate()) { clearTimeout(timer); waiters.delete(wake); resolve(); } };
    waiters.add(wake); wake();
  });
  return { calls, events, child, until, finished, output: () => output };
}

test('a refused control registration ends a Claude role with its code and never invokes a CLI', async t => {
  const f = await visibilityFixture(t, true);
  assert.equal(f.child, undefined);
  assert.equal(await f.finished, 1);
  assert.match(f.output(), /failed to start .*control_register\/dispatch\.unknown_run/);
  assert.doesNotMatch(f.output(), /claude-cli:/);
});

test('a Codex worker under a native lead still starts after a project-mismatch control refusal', async t => {
  const f = await visibilityFixture(t, true, 'codex');
  assert.ok(f.child, f.output());
  assert.equal(await f.finished, 0, f.output());
  await f.until(() => f.events.some(event => event.type === 'dispatch-start' && !event.unconfirmed));
  assert.match(f.output(), /control_register\/dispatch\.project_mismatch/);
  assert.doesNotMatch(f.output(), /failed to start|claude-cli:/);
});

test('a control connection lost before the Codex runtime exists is opened again', async t => {
  let connections = 0, reopened;
  const again = new Promise(resolve => { reopened = resolve; });
  const f = await visibilityFixture(t, false, 'codex', () => {
    if (++connections === 2) reopened();
    return { connected: connections > 1, close() {} };
  });
  assert.ok(f.child, f.output());
  await again;
  assert.equal(connections, 2);
});

for (const scenario of ['native', 'no_environment', 'missing_address', 'invalid_json', 'missing_file', 'missing_capability', 'missing_session_key', 'rejected_registration', 'dead_address']) {
  test(`helper startup diagnoses ${scenario} without exposing bootstrap paths or credentials`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-startup-')), lifetime = resources(t);
    t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
    const control = createDispatchControl({ resolveRun: auth => auth.capability === 'synthetic-capability'
      ? { runId: auth.runId, projectId: 'p', agent: 'codex', cwd: root, allow: [], readOnly: true } : null });
    const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
    const config = path.join(root, 'bootstrap-private.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
    const fixture = path.join(root, 'fixture.json'), sessionId = randomUUID();
    fs.writeFileSync(brief, 'Synthetic task');
    fs.writeFileSync(fixture, JSON.stringify({ sessionId, lines: [
      { record: { type: 'thread.started', thread_id: sessionId } },
      { rollout: { type: 'session_meta', payload: { id: sessionId } } },
      { rollout: { type: 'turn_context', payload: { model: 'synthetic-model', effort: 'high', service_tier: 'fast' } } },
      { record: { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } },
    ] }));
    const bootstrap = { controlAddress: scenario === 'dead_address' ? address + '-absent' : address, projectId: 'p',
      sessionKey: 'synthetic-private-key', controlCapability: 'synthetic-capability' };
    if (scenario === 'missing_address') delete bootstrap.controlAddress;
    if (scenario === 'missing_capability') delete bootstrap.controlCapability;
    if (scenario === 'missing_session_key') delete bootstrap.sessionKey;
    if (scenario === 'rejected_registration') bootstrap.controlCapability = 'synthetic-stale-capability';
    if (scenario !== 'missing_file') fs.writeFileSync(config, scenario === 'invalid_json' ? '{' : JSON.stringify(bootstrap));
    let stdout = '', launches = 0;
    const code = await run(['codex', '--role', 'review', '--title', 'Synthetic startup', '--model', 'synthetic-model', '--effort', 'high',
      '--fast', '--read-only', '--cwd', root, '--brief', brief, '--out', out], {
      env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        ANTHROPIC_API_KEY: 'synthetic-injected',
        ...(scenario === 'no_environment' ? {} : { AGENTRIX_BOOTSTRAP: config }),
        SYNTHETIC_CODEX_MODE: 'missing-steer', DISPATCH_FIXTURE: fixture, DISPATCH_CAPTURE: path.join(root, 'capture.json') },
      stdout: { write: value => { stdout += value; } },
      resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures',
        args[0] === 'app-server' ? 'codex-app-server.cjs' : 'dispatch-worker.cjs'), ...args] }),
      launch: (file, args, options) => { launches++; return lifetime.child(spawn(file, args, options)); },
    });
    assert.equal(code, 1, stdout);
    const transport = stdout.split('\n').filter(line => line.includes('failed to start'));
    assert.equal(transport.length, 1, 'one startup failure regardless of control availability');
    assert.ok(transport[0].includes('capability_probe/rpc_-32601'), transport[0]);
    assert.equal(transport[0].includes(root), false); assert.equal(transport[0].includes('synthetic-private-key'), false);
    assert.equal(launches, 1); assert.doesNotMatch(stdout, /fallback/);
    const diagnostics = stdout.split('\n').filter(line => line.includes('Agentrix control unavailable'));
    if (scenario === 'native') assert.equal(diagnostics.length, 0);
    else {
      assert.equal(diagnostics.length, 1, 'one safe diagnostic per control failure');
      const reasons = { no_environment: /bootstrap\/missing_environment/, missing_address: /bootstrap\/missing_address/,
        invalid_json: /bootstrap\/invalid_json/, missing_file: /bootstrap\/ENOENT/,
        missing_capability: /bootstrap\/missing_capability/, missing_session_key: /bootstrap\/missing_session_key/,
        rejected_registration: /control_register\/(?:dispatch\.[a-z_]+|timeout)/, dead_address: /control_connect\/(?:ENOENT|ECONNREFUSED)/ };
      assert.match(diagnostics[0], reasons[scenario]);
      assert.ok(!diagnostics[0].includes(root)); assert.ok(!diagnostics[0].includes('synthetic-private-key'));
    }


  });
}

test('a GUI Claude SDK planner passes its bootstrap to the helper and its role runs on the SDK broker without a CLI', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-gui-bootstrap-')), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-session' && auth.capability === 'synthetic-capability'
    ? { runId: auth.runId, projectId: 'p', agent: 'claude', cwd: root, allow: [], readOnly: true } : null });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  let brokerCalls = 0, launched = false, stdout = '';
  control.onRequest('claude-sdk.run', answeringBroker('Synthetic GUI answer', { onRun: () => { brokerCalls++; } }));
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, 'Synthetic task');
  const env = apiEnvironment({ PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap }, 'sk-ant-api03-gui-offline-only', 'gui');
  assert.equal(env.AGENTRIX_BOOTSTRAP, bootstrap); assert.equal(Object.hasOwn(env, 'CLAUDE_CONFIG_DIR'), false);
  const code = await run(['claude', '--role', 'review', '--title', 'Synthetic GUI worker', '--model', 'synthetic-model', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    env, stdout: { write: value => { stdout += value; } },
    launch: () => { launched = true; throw new Error('a Claude role must not launch a CLI'); },
  });
  assert.equal(code, 0, stdout); assert.equal(brokerCalls, 1); assert.equal(launched, false);
  assert.equal(fs.readFileSync(out, 'utf8'), 'Synthetic GUI answer');
  assert.doesNotMatch(stdout, /claude-cli:|bootstrap\/missing_environment/);
});

test('claudeStreamInput and the Lab\'s commandOf encode validated multimodal stream-json payloads', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const webp = 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
  const line = claudeStreamInput(Buffer.from('Inspect this layout'), [`data:image/png;base64,${png}`, `data:image/webp;base64,${webp}`]);
  assert.ok(line.endsWith('\n'));
  const message = JSON.parse(line);
  assert.deepEqual(message, {
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this layout' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
        { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: webp } },
      ],
    },
  });
  for (const bad of ['C:/secret.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,']) {
    assert.throws(() => claudeStreamInput('hi', [bad]), /Invalid room attachments/);
  }
  const base = { agent: 'claude', model: 'sonnet', effort: 'high', permission: 'dontAsk' };
  assert.equal(commandOf(base), 'broker', 'a Claude role runs on the SDK broker');
  assert.equal(commandOf(base, true).includes('--input-format'), false);
  assert.deepEqual(commandOf({ ...base, inputFormat: 'stream-json' }, true).slice(-2), ['--input-format', 'stream-json']);
  assert.deepEqual(commandOf({ agent: 'codex', inputFormat: 'stream-json' }), ['app-server', '--listen', 'stdio://']);
});

test('a Claude role hands room image attachments to the SDK broker', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-images-')), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-session' && auth.capability === 'synthetic-capability'
    ? { runId: auth.runId, projectId: 'p', agent: 'claude', cwd: root, allow: [], readOnly: true } : null });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const images = [`data:image/png;base64,${png}`];
  let brokerPayload = null, stdout = '';
  control.onRequest('claude-sdk.run', answeringBroker('已收到截图并定位按钮对齐问题。', { onRun: (_run, payload) => { brokerPayload = payload; } }));
  const roleArtifacts = await createRoleArtifacts(root);
  fs.writeFileSync(path.join(roleArtifacts.folder, 'room-images.json'), JSON.stringify(images), { mode: 0o600 });
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, '请检查这张截图的按钮对齐问题。');
  const code = await run(['claude', '--role', 'investigate', '--title', '前端 · 回答主人', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    roleArtifacts,
    env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap,
      AGENTRIX_ROOM_OWNER_MESSAGE_ID: randomUUID() },
    stdout: { write: value => { stdout += value; } },
    launch: () => { throw new Error('a Claude role must not launch a CLI'); },
  });
  assert.equal(code, 0, stdout);
  assert.deepEqual(brokerPayload.images, images);
  assert.match(brokerPayload.prompt, /请检查这张截图的按钮对齐问题。/);
  assert.equal(fs.readFileSync(out, 'utf8'), '已收到截图并定位按钮对齐问题。');
});

test('the retired --effort-cap lowers nothing, and --stagger-ms takes 0 to 2000', () => {
  const cwd = os.tmpdir();
  const options = (...flags) => argumentsOf(['codex', '--role', 'review', '--title', 'T', '--model', 'gpt-6.1-sol', '--cwd', cwd,
    '--brief', 'b.md', '--out', 'o.md', '--read-only', ...flags], {});
  for (const [effort, cap] of [['xhigh', 'medium'], ['high', 'low'], ['high', 'bogus'], ['custom', 'low']]) {
    const parsed = options('--effort', effort, '--effort-cap', cap);
    assert.deepEqual([parsed.effort, parsed.model, Object.hasOwn(parsed, 'effortCap')], [effort, 'gpt-6.1-sol', false], `${effort} with --effort-cap ${cap}`);
  }
  assert.equal(options('--effort', 'high', '--stagger-ms', '150').staggerMs, 150);
  assert.equal(options('--effort', 'high', '--stagger-ms', '9999').staggerMs, 2000);
  assert.equal(options('--effort', 'high').staggerMs, undefined);
  for (const bad of ['abc', '-5', '1.5']) assert.throws(() => options('--effort', 'high', '--stagger-ms', bad), /Expected --stagger-ms 0 to 2000/);
});

test('a Claude role sends the shared part as systemPrefix and its own part as the prompt, after its stagger and at its full effort', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-prefix-')), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-session' && auth.capability === 'synthetic-capability'
    ? { runId: auth.runId, projectId: 'p', agent: 'claude', cwd: root, allow: [], readOnly: true } : null });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  let payload, requestedAt, stdout = '';
  control.onRequest('claude-sdk.run', answeringBroker('Synthetic answer', { onRun: (_run, value) => { payload = value; requestedAt = Date.now(); } }));
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, 'Synthetic task');
  const env = apiEnvironment({ PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap }, 'sk-ant-api03-gui-offline-only', 'gui');
  const startedAt = Date.now();
  const code = await run(['claude', '--role', 'review', '--title', 'Prefixed role', '--model', 'synthetic-model', '--effort', 'xhigh', '--effort-cap', 'medium',
    '--stagger-ms', '2000', '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    env, stdout: { write: value => { stdout += value; } }, launch: () => { throw new Error('a Claude role must not launch a CLI'); },
  });
  assert.equal(code, 0, stdout);
  assert.ok(requestedAt - startedAt >= 2000, `${requestedAt - startedAt} ms`);
  assert.equal(payload.effort, 'xhigh');
  assert.match(payload.systemPrefix, /^# Standing rules\n/);
  assert.doesNotMatch(payload.prompt, /# Standing rules/);
  assert.match(payload.prompt, /# Task\n\nSynthetic task/);
  assert.doesNotMatch(payload.systemPrefix, /Synthetic task/);
});

test('a Claude role stopped while it staggers wakes at once and never sends its request', async t => {
  const { execFileSync } = require('node:child_process');
  const { projectTeam } = require('../electron/features/team/team.cjs');
  const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-stagger-stop-'))), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // A Git folder gives the run its team, whose inbox carries the stop.
  execFileSync('git', ['init', '-q', root], { windowsHide: true });
  // The run waits for main's go-ahead before it staggers, and a stop in that wait ends it another way. Only the stagger's own
  // timer, known by its length, tells that the run staggers now; a run that slept it out ends after staggerOver is set.
  const staggerMs = 1999, staggering = Promise.withResolvers(), realSetTimeout = setTimeout;
  let reference;
  t.after(() => clearTimeout(reference));
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms === staggerMs) { reference = realSetTimeout(() => { staggerOver = true; }, ms); staggering.resolve(true); }
    return realSetTimeout(callback, ms, ...args);
  });
  const control = createDispatchControl({ resolveRun: auth => {
    if (auth.sessionKey !== 'synthetic-session' || auth.capability !== 'synthetic-capability') return null;
    return { runId: auth.runId, projectId: 'p', agent: 'claude', cwd: root, allow: [], readOnly: true };
  } });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  let requested = false, stdout = '', staggerOver = false;
  control.onRequest('claude-sdk.run', answeringBroker('Synthetic answer', { onRun: () => { requested = true; } }));
  const bootstrap = path.join(root, '.git', 'bootstrap.json'), brief = path.join(root, '.git', 'brief.md'), out = path.join(root, '.git', 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, 'Synthetic task');
  const env = apiEnvironment({ ...dispatchEnvironment(), HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'),
    AGENTRIX_BOOTSTRAP: bootstrap }, 'sk-ant-api03-gui-offline-only', 'gui');
  const finished = run(['claude', '--role', 'review', '--title', 'Staggered role', '--model', 'synthetic-model', '--effort', 'high',
    '--stagger-ms', String(staggerMs), '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    env, stdout: { write: value => { stdout += value; } }, launch: () => { throw new Error('a Claude role must not launch a CLI'); },
  });
  const team = projectTeam(root);
  let worker;
  for (let n = 0; n < 400 && !(worker = team?.live().find(entry => entry.controls)); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(worker, stdout);
  assert.equal(await Promise.race([staggering.promise, finished]), true, stdout);
  await team.queueControl(worker.id, { id: randomUUID(), type: 'stop', at: Date.now(), reason: 'lead', noResume: true });
  assert.equal(await finished, 1, stdout);
  assert.equal(staggerOver, false, 'the stop woke the stagger');
  assert.equal(requested, false, 'a stopped role never sends claude-sdk.run');
  assert.match(stdout, /Dispatch interrupted before launch/);
});
