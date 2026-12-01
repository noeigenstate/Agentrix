require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { run, commandOf, claudeStreamInput } = require('../integration/dispatch.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { apiEnvironment } = require('../electron/features/claude-sdk/credentials.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

async function visibilityFixture(t, refused, agent = 'claude') {
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
  const { EventEmitter } = require('node:events'), { PassThrough, Writable } = require('node:stream');
  const { Module, createRequire } = require('node:module');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-starting-row-'));
  const calls = new AgentCalls({ local: false });
  const parent = { terminalId: 'terminal', sessionKey: 'synthetic-admission-key' };
  // Every row change arrives as a dispatch event, so each accepted event wakes the waiters.
  const events = [], waiters = new Set(), helper = path.join(__dirname, '../integration/dispatch.cjs'), realRequire = createRequire(helper);
  const loaded = new Module(helper, module); loaded.filename = helper; loaded.paths = module.paths;
  loaded.require = name => {
    if (name === 'node:net') return { connect() {
      const socket = new EventEmitter(); socket.setTimeout = () => socket;
      socket.end = (bytes, callback) => queueMicrotask(() => {
        const event = JSON.parse(bytes); events.push(event); acceptDispatch(parent, event, calls); for (const wake of waiters) wake(); callback?.(); socket.emit('close');
      });
      socket.destroy = () => socket.emit('close'); queueMicrotask(() => socket.emit('connect')); return socket;
    } };
    if (name.replaceAll('\\', '/').endsWith('/features/agents/dispatch-control.cjs')) return { async connectDispatchControl(auth) {
      assert.equal(auth.cwd, root); assert.equal(auth.agent, agent); assert.deepEqual(auth.allow, []);
      if (refused) throw Object.assign(new Error('control_unavailable'), { stage: 'control_register',
        category: agent === 'codex' ? 'dispatch.project_mismatch' : 'dispatch.unknown_run', leadMode: refused === 'native' ? 'native' : 'terminal' });
      return { connected: true, close() {}, async request(method) {
        assert.equal(method, 'claude-sdk.run');
        auth.onEvent({ type: 'path.changed', payload: { selected: 'terminal', reason: 'terminal lead (subscription)' } });
      } };
    } };
    return realRequire(name);
  };
  loaded._compile(fs.readFileSync(helper, 'utf8'), helper);
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'synthetic-events', controlAddress: 'synthetic-control', projectId: parent.terminalId,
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
      if (agent === 'codex') {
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

test('a terminal-only Claude helper creates one running sidebar row before its first result', async t => {
  const f = await visibilityFixture(t, false);
  await f.until(() => f.calls.snapshot()[0]?.items[0]?.state === 'starting');
  assert.equal(f.events.filter(event => event.type === 'dispatch-declared').length, 1);
  f.child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'synthetic-session', model: 'synthetic-model' }) + '\n');
  await f.until(() => f.calls.snapshot()[0]?.items[0]?.state === 'running');
  assert.equal(f.calls.snapshot()[0].items.length, 1);
  assert.match(f.output(), /claude-cli: terminal lead \(subscription\)/);
  f.child.stdout.write(JSON.stringify({ type: 'result', result: 'Synthetic result', usage: { output_tokens: 1 }, duration_api_ms: 1 }) + '\n');
  f.child.end(); assert.equal(await f.finished, 0);
});

test('a rejected execution-control registration does not discard an authenticated Claude visibility declaration', async t => {
  const f = await visibilityFixture(t, true);
  await f.until(() => !!f.calls.snapshot()[0]?.items[0]?.controlFailure);
  const item = f.calls.snapshot()[0].items[0];
  assert.equal(item.state, 'starting'); assert.match(item.controlFailure, /^control_register\//);
  f.child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'synthetic-session', model: 'synthetic-model' }) + '\n');
  await f.until(() => f.calls.snapshot()[0]?.items[0]?.state === 'running');
  assert.equal(f.calls.snapshot()[0].items[0].id, item.id);
  f.child.stdout.write(JSON.stringify({ type: 'result', result: 'Synthetic result', usage: { output_tokens: 1 }, duration_api_ms: 1 }) + '\n');
  f.child.end(); assert.equal(await f.finished, 0);
});

test('an authenticated native-lead refusal ends startup with its code and never invokes a CLI', async t => {
  const f = await visibilityFixture(t, 'native');
  assert.equal(f.child, undefined);
  assert.equal(await f.finished, 1);
  assert.match(f.output(), /failed to start .*control_register\/dispatch\.unknown_run/);
  assert.doesNotMatch(f.output(), /claude-cli:/);
});

test('a Codex worker under a native lead still starts after a project-mismatch control refusal', async t => {
  const f = await visibilityFixture(t, 'native', 'codex');
  assert.ok(f.child, f.output());
  assert.equal(await f.finished, 0, f.output());
  assert.ok(f.events.some(event => event.type === 'dispatch-start' && !event.unconfirmed));
  assert.match(f.output(), /control_register\/dispatch\.project_mismatch/);
  assert.doesNotMatch(f.output(), /failed to start|claude-cli:/);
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
        AGENTRIX_SDK_PARENT: '1', ANTHROPIC_API_KEY: 'synthetic-injected',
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

test('a GUI Claude SDK planner passes its bootstrap to the helper and its CLI fallback uses the inherited default config', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-gui-bootstrap-')), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-session' && auth.capability === 'synthetic-capability'
    ? { runId: auth.runId, projectId: 'p', agent: 'claude', cwd: root, allow: [], readOnly: true } : null });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  let brokerCalls = 0, launched = false, stdout = '';
  control.onRequest('claude-sdk.run', async (_run, _payload, stream) => {
    brokerCalls++; stream.emit({ type: 'path.changed', payload: { selected: 'terminal', reason: 'synthetic_fallback' } });
  });
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, 'Synthetic task');
  const env = apiEnvironment({ PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap }, 'sk-ant-api03-gui-offline-only', 'gui');
  assert.equal(env.AGENTRIX_BOOTSTRAP, bootstrap); assert.equal(Object.hasOwn(env, 'CLAUDE_CONFIG_DIR'), false);
  const code = await run(['claude', '--role', 'review', '--title', 'Synthetic GUI worker', '--model', 'synthetic-model', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    env, stdout: { write: value => { stdout += value; } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server-env.cjs'), ...args] }),
    launch: (file, args, options) => {
      launched = true; assert.equal(Object.hasOwn(options.env, 'CLAUDE_CONFIG_DIR'), false);
      assert.equal(options.env.HOME, root); assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(options.env.AGENTRIX_BOOTSTRAP, undefined);
      return lifetime.child(spawn(file, args, options));
    },
  });
  assert.equal(code, 0); assert.equal(brokerCalls, 1); assert.equal(launched, true);
  assert.match(stdout, /claude-cli: synthetic_fallback/); assert.doesNotMatch(stdout, /bootstrap\/missing_environment/);
});

test('claudeStreamInput and commandOf encode validated multimodal stream-json payloads', () => {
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
  assert.equal(commandOf(base).includes('--input-format'), false);
  assert.deepEqual(commandOf({ ...base, inputFormat: 'stream-json' }).slice(-2), ['--input-format', 'stream-json']);
  assert.deepEqual(commandOf({ agent: 'codex', inputFormat: 'stream-json' }), ['app-server', '--listen', 'stdio://']);
});

test('claude-cli fallback delivers room image attachments over stream-json stdin', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-cli-images-')), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const control = createDispatchControl({ resolveRun: auth => auth.sessionKey === 'synthetic-session' && auth.capability === 'synthetic-capability'
    ? { runId: auth.runId, projectId: 'p', agent: 'claude', cwd: root, allow: [], readOnly: true } : null });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const images = [`data:image/png;base64,${png}`];
  let brokerImages = null, stdout = '';
  control.onRequest('claude-sdk.run', async (_run, payload, stream) => {
    brokerImages = payload.images;
    stream.emit({ type: 'path.changed', payload: { selected: 'terminal', reason: 'terminal_selected' } });
  });
  const roleArtifacts = await createRoleArtifacts(root);
  fs.writeFileSync(path.join(roleArtifacts.folder, 'room-images.json'), JSON.stringify(images), { mode: 0o600 });
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  const fixtureFile = path.join(root, 'fixture.json'), captureFile = path.join(root, 'capture.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, projectId: 'p', sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability' }));
  fs.writeFileSync(brief, '请检查这张截图的按钮对齐问题。');
  fs.writeFileSync(fixtureFile, JSON.stringify({ lines: [
    { record: { type: 'system', subtype: 'init', session_id: 'claude-img-session', model: 'claude-sonnet-5-5' } },
    { record: { type: 'result', result: '已收到截图并定位按钮对齐问题。', usage: { output_tokens: 8 }, duration_api_ms: 12 } },
  ] }));
  const code = await run(['claude', '--role', 'investigate', '--title', '前端 · 回答主人', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    roleArtifacts,
    env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap,
      AGENTRIX_ROOM_OWNER_MESSAGE_ID: randomUUID(), DISPATCH_FIXTURE: fixtureFile, DISPATCH_CAPTURE: captureFile },
    stdout: { write: value => { stdout += value; } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/dispatch-worker.cjs'), ...args] }),
    launch: (file, args, options) => lifetime.child(spawn(file, args, options)),
  });
  assert.equal(code, 0, stdout);
  assert.deepEqual(brokerImages, images);
  assert.match(stdout, /claude-cli: terminal_selected/);
  assert.equal(fs.readFileSync(out, 'utf8'), '已收到截图并定位按钮对齐问题。');
  const capture = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.deepEqual(capture.args.slice(-5), ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json']);
  const payload = JSON.parse(capture.brief);
  assert.equal(payload.type, 'user');
  assert.equal(payload.parent_tool_use_id, null);
  assert.equal(payload.message.role, 'user');
  assert.equal(payload.message.content[0].type, 'text');
  assert.match(payload.message.content[0].text, /请检查这张截图的按钮对齐问题。/);
  assert.deepEqual(payload.message.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
});

test('claude-cli resumes a running worker with stream-json when a mid-run room follow-up carries images', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-cli-resume-img-')), lifetime = resources(t);
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  initMemoryTestGit(root);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const images = [`data:image/png;base64,${png}`];
  const brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  const fixtureFile = path.join(root, 'fixture.json'), release = path.join(root, 'release');
  const captures = [path.join(root, 'capture-1.json'), path.join(root, 'capture-2.json')];
  fs.writeFileSync(brief, '先检查页面结构。');
  fs.writeFileSync(fixtureFile, JSON.stringify({ release, lines: [
    { record: { type: 'system', subtype: 'init', session_id: 'claude-resume-session', model: 'claude-sonnet-5-5' } },
    { record: { type: 'result', result: '已完成。', usage: { output_tokens: 5 }, duration_api_ms: 10 } },
  ] }));
  let segment = 0, runId = null, queued = false, stdout = '';
  const team = projectTeam(root, true);
  const code = await run(['claude', '--role', 'investigate', '--title', '前端 · 回答主人', '--model', 'sonnet', '--effort', 'high',
    '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', out], {
    env: { PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), DISPATCH_FIXTURE: fixtureFile },
    stdout: { write: value => {
      stdout += value;
      const match = /\[dispatch\] started ([\da-f-]{36}) /.exec(stdout);
      if (match && !queued) {
        queued = true;
        runId = match[1];
        void team.queueControl(runId, { id: randomUUID(), at: Date.now(), text: '补发一张最新报错截图。',
          room: { ownerMessageId: randomUUID(), images } }).then(() => fs.writeFileSync(release, 'go'));
      }
    } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/dispatch-worker.cjs'), ...args] }),
    launch: (file, args, options) => {
      const env = { ...options.env, DISPATCH_CAPTURE: captures[segment++] };
      return lifetime.child(spawn(file, args, { ...options, env }));
    },
  });
  assert.equal(code, 0, stdout);
  assert.equal(segment, 2);
  const first = JSON.parse(fs.readFileSync(captures[0], 'utf8'));
  assert.equal(first.args.includes('--input-format'), false);
  assert.match(first.brief, /先检查页面结构。/);
  const second = JSON.parse(fs.readFileSync(captures[1], 'utf8'));
  assert.deepEqual(second.args.slice(0, 3), ['-p', '--resume', 'claude-resume-session']);
  assert.deepEqual(second.args.slice(-2), ['--input-format', 'stream-json']);
  const resumed = JSON.parse(second.brief);
  assert.equal(resumed.type, 'user');
  assert.match(resumed.message.content[0].text, /补发一张最新报错截图。/);
  assert.deepEqual(resumed.message.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
});
