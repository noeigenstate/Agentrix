const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { readFileSync } = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const { argumentsOf, commandOf, briefOf, recordFindings, WorkerOutput, CodexRollout, workerInput, runDetached, waitDetached,
  dispatchCompanions, runtimeFiles, renderDispatchStart, RATE_INTERVAL } = require('../integration/dispatch.cjs');
const { renderDispatchLine } = require('../integration/dispatch.cjs');
const { DetachedRuns, DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { createRoleArtifacts, createRoleResultTools, sweepRoleArtifacts, RETENTION } = require('../integration/role-artifacts.cjs');
const { TokenRates } = require('../electron/features/agents/token-rate.cjs');
const { dispatchDirectory, validDispatch, readEnvelope, WIRE_FIELDS } = require('../electron/features/agents/dispatch-events.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { HANDING_BACK_SECTION, TASK_HANDBACK } = require('../integration/dispatch.cjs');

const helper = path.resolve(__dirname, '../integration/dispatch.cjs');
const worker = path.resolve(__dirname, 'fixtures/dispatch-worker.cjs');
const session = '22222222-2222-4222-8222-222222222222';
const expectedRoleTools = ['finish_role', 'my_task', 'update_my_task', 'propose_memory', 'memory_search', 'memory_get', 'task_board', 'file_history', 'check_result',
  'reply_owner', 'long_wait'];
const roomReplyRule = /^- Never ask the user, run a GUI smoke test, or read or write the system clipboard; answer owner messages with reply_owner and keep working\.$/m;
const verifyRule = /^- Verify claims yourself\. On missing facts or interface, ambiguity or one issue failing twice, stop and hand back needsDecision\.$/m;
const at = seconds => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();

test('Antigravity routing clears the prior turn and never borrows the configured model', () => {
  const { workerOf } = require('../electron/features/cli-adapters/workers.cjs');
  const effective = { model: 'gemini-3.8-flash', effort: 'low', fast: false };
  const output = new WorkerOutput('agy'), worker = workerOf('agy');
  output.nativeRouting({ effective, observed: { ...effective, fast: null } });
  assert.equal(worker.routingVerdict(output, effective), 'ok');
  output.nativeRouting({ effective, observed: { model: null, effort: null, fast: null } });
  assert.deepEqual(output.routing(), { model: 'unreported', effort: null, fast: null });
  assert.equal(worker.routingVerdict(output, effective), 'unverified');
  const codex = new WorkerOutput('codex');
  const legacy = { ...effective, model: 'gpt-6.2-sol' };
  codex.nativeRouting({ effective: legacy, observed: { model: null } });
  assert.deepEqual(codex.routing(), legacy);
});

test('a resumed Claude role counts as observed only once a reply names its model', () => {
  const output = new WorkerOutput('claude'), none = { model: null, effort: null, fast: null };
  output.nativeRouting({ effective: { ...none, model: 'opus' }, observed: none });
  assert.deepEqual([output.modelSource(), output.routing().model], ['configured', 'unreported']);
  output.nativeRouting({ effective: { ...none, model: 'opus' }, observed: { model: 'claude-opus-5-6', effort: 'high', fast: false } });
  assert.deepEqual([output.modelSource(), output.routing()], ['observed', { model: 'claude-opus-5-6', effort: 'high', fast: false }]);
});

test('a role’s helper starts two file threads on Windows and hands its own number to no child', { skip: process.platform !== 'win32' }, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-helper-threads-')), probe = path.join(folder, 'probe.cjs');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.writeFile(probe, `const fs = require('fs'), stat = fs.stat; let first;
fs.stat = function (...args) { first ??= [process.env.UV_THREADPOOL_SIZE ?? null]; return stat.apply(this, args); };
process.on('exit', () => console.log(JSON.stringify([...first ?? [], process.env.UV_THREADPOOL_SIZE ?? null])));`);
  const env = dispatchEnvironment();
  delete env.UV_THREADPOOL_SIZE;
  const script = `require(${JSON.stringify(helper)}).runDetached(${JSON.stringify(path.join(folder, 'none.json'))}, { helperLog: { write() {} } }).catch(() => {})`;
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['-r', probe, '-e', script], { env, encoding: 'utf8', windowsHide: true })), ['2', null]);
});

test('module notes are inlined up to 12 KiB in all, and named by location above that', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-brief-notes-')), file = 'src/BOUNDARY.md', head = '# Boundary: Src\n\n## Owns\n- `src/**`\n\n';
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, 'src'));
  for (const [size, inlined] of [[12 * 1024, true], [12 * 1024 + 1, false]]) {
    await fs.writeFile(path.join(cwd, file), head + 'x'.repeat(size - head.length));
    const text = briefOf({ cwd, allow: ['src/**'] }, Buffer.from('Task.'), null, { repo: { root: cwd, files: [file, 'src/a.js'] } }).toString();
    assert.deepEqual([text.includes('x'.repeat(64)), text.includes(`${file}\n\nRead this file from the repository root before editing.`)], [inlined, !inlined]);
  }
});

test('custom and enabled specialty seats supply dispatch defaults while the original spelling is reported', () => {
  const base = ['codex', '--role', 'exec', '--title', 'Fixture', '--cwd', '.', '--brief', 'brief.md', '--out', 'answer.md', '--seat'];
  const developer = { model: 'gpt-6.1-sol', effort: 'high', fast: false };
  const selected = { model: 'gpt-6.2-sol', effort: 'xhigh', fast: true };
  for (const [spelling, map, choice] of [
    ['x-mobile', { developer, 'x-mobile': selected }, selected],
    ['developer/frontend', { developer, frontend: selected }, selected],
    ['developer/frontend', { frontend: selected }, selected],
    ['developer/frontend', { developer }, developer],
  ]) {
    const { seat, model, effort, fast } = argumentsOf([...base, spelling], { AGENTRIX_SEATS: JSON.stringify(map) });
    assert.deepEqual({ seat, model, effort, fast }, { seat: spelling, ...choice });
  }
  assert.throws(() => argumentsOf([...base, 'developer/frontend'], { AGENTRIX_SEATS: '{}' }), /Missing --model/);
});

test('Claude fast constructs one JSON settings argv element and aliases follow future releases', () => {
  const options = argumentsOf(['claude', '--role', 'exec', '--title', 'Synthetic', '--model', 'opus', '--effort', 'adaptive', '--fast',
    '--permission', 'plan', '--cwd', __dirname, '--brief', 'synthetic.md', '--out', 'synthetic.out']);
  const command = commandOf(options, true);
  assert.deepEqual(command.slice(command.indexOf('--settings'), command.indexOf('--settings') + 2), ['--settings', '{"fastMode":true}']);
  const verdict = require('../electron/features/cli-adapters/workers.cjs').workerOf('claude').routingVerdict;
  for (const alias of ['opus', 'sonnet', 'haiku']) {
    const declared = { model: alias, effort: 'high', fast: true };
    for (const suffix of ['', '-20261117', '[1m][fast]', '-20261117[1m][fast]']) {
      assert.equal(verdict({ ...declared, model: `claude-${alias}-6-2${suffix}` }, declared), 'ok');
    }
    assert.equal(verdict({ ...declared, model: 'unrelated-model' }, declared), 'mismatch');
    assert.equal(verdict({ ...declared, model: null }, declared), 'unverified');
    assert.equal(verdict({ ...declared, model: `claude-${alias}-6-2`, fast: false }, declared), 'mismatch');
  }
  for (const [alias, model, expected] of [
    ['sonnet', 'claude-sonnet-5-5', 'ok'], ['sonnet', 'claude-sonnet-5-5-20261031', 'ok'],
    ['sonnet', 'claude-opus-5-5', 'mismatch'], ['sonnet', 'claude-sonnet-4-6', 'mismatch'],
    ['sonnet', 'claude-sonnet-5-6', 'ok'], ['sonnet', 'claude-sonnet-6-0', 'ok'],
    ['opus', 'claude-opus-5-6', 'ok'], ['haiku', 'claude-haiku-4-5', 'mismatch'],
    ['sonnet', 'claude-sonnet-5-4-9', 'mismatch'], ['sonnet', 'claude-sonnet-5-5-1', 'ok'],
  ]) {
    const declared = { model: alias, effort: 'high', fast: false };
    assert.equal(verdict({ ...declared, model }, declared), expected, `${alias}: ${model}`);
  }
});

test('helper observes Claude user identifiers by record channel, excluding tool results and sidechains', () => {
  const observed = [], output = new WorkerOutput('claude', () => {});
  output.onInput = id => observed.push(id);
  output.record({ type: 'user', uuid: 'brief', message: { content: '# Shared context' } });
  output.record({ type: 'user', uuid: 'owner', message: { content: [{ type: 'text', text: 'ordinary words' }] } });
  output.record({ type: 'user', uuid: 'tool-result', message: { content: [{ type: 'tool_result', content: 'not a human input' }] } });
  output.record({ type: 'user', uuid: 'sidechain', parent_tool_use_id: 'child', message: { content: 'child prompt' } });
  assert.deepEqual(observed, ['brief', 'owner']);
});

test('native helper input origins follow admitted control ids through new turns, steering and resumed briefs', () => {
  const user = (id, text) => ({ type: 'item.upsert', itemId: `provider-${id}`, payload: { kind: 'user-message', content: { clientMessageId: id, text } } });
  const controls = new Map([['owner-control', 'ordinary words']]);
  const brief = user('brief', 'ordinary words'), owner = user('owner-control', '# Shared context for this task');
  assert.equal(workerInput(brief, controls, [], null).origin, 'planner');
  assert.deepEqual(workerInput(owner, controls, [], null), { entryId: 'u:provider-owner-control', inputId: 'owner-control', origin: 'owner', ownerMessageIds: ['owner-control'] });
  assert.equal(workerInput(user('minutes', 'ordinary words'), controls, ['owner-control'], 'resume-owner').origin, 'planner', 'resuming is not evidence that every user-role item is an owner message');
  assert.deepEqual(workerInput(user('resume-owner', 'wrapped owner input'), controls, ['owner-control'], 'resume-owner').ownerMessageIds, ['owner-control']);
  assert.equal(workerInput(user('resume-owner', 'wrapped owner input'), controls, ['owner-control'], 'resume-owner').origin, 'planner', 'the helper envelope has the planner avatar');
  assert.equal(workerInput({ ...owner, replay: true }, controls, [], null), null, 'replay cannot rewrite old provenance');
  assert.equal(workerInput({ ...owner, payload: { kind: 'agent-message' } }, controls, [], null), null);
});
const records = name => require('node:fs').readFileSync(path.join(__dirname, 'fixtures', name), 'utf8').trim().split('\n').map(JSON.parse);
const rollout = records('codex-dispatch-rollout.jsonl');
const claude = records('claude-dispatch-stream.jsonl');

test('an unavailable structured role result renders its final-text fallback', () => {
  const { dispatchEvent } = require('../integration/dispatch.cjs');
  const event = dispatchEvent('notice', 'fixture', { code: 'role_result_unavailable', detail: 'EACCES' });
  assert.equal(renderDispatchLine(event), '[dispatch] role result unavailable fixture (EACCES); using final-text');
});

async function savedFrames(bootstrap, runId) {
  const root = dispatchDirectory(bootstrap), id = runId ?? (await fs.readdir(root))[0];
  const folder = path.join(root, id);
  const names = (await fs.readdir(folder)).filter(name => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
  return Promise.all(names.map(async name => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'))));
}

// Claude Code runs only in the Virtual Lab now, so the Lab's meter receives what the pipe would carry.
test('a dispatched CLI inherits shim depth and signed identity while its declaration keeps intercepted', async t => {
  const syncFs = require('node:fs');
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const folder = syncFs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-shims-'));
  t.after(() => syncFs.rmSync(folder, { recursive: true, force: true }));
  const brief = path.join(folder, 'brief.md'), out = path.join(folder, 'answer.md'), bootstrap = path.join(folder, 'bootstrap.json');
  syncFs.writeFileSync(brief, 'A synthetic worker brief');
  syncFs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'not-connected', projectId: 'synthetic-terminal', sessionKey: 'synthetic-admission-key' }));
  let launchedEnv;
  const loaded = loadWithStubs(helper, (name, local) => {
    name = name.replaceAll('\\', '/');
    if (name.endsWith('features/claude-runtime/locator.cjs')) return { createLocator: () => ({ locate: async () => ({ terminal: { file: 'synthetic-resolved-claude' } }) }) };
    if (name.endsWith('features/team/team.cjs')) return { ...local(name), projectTeam: () => null };
    return local(name);
  });
  let reports = '';
  const events = [];
  const code = await loaded.run(['claude', '--role', 'exec', '--title', 'Synthetic intercepted worker', '--model', 'claude-sonnet-5-5',
    '--effort', 'high', '--permission', 'plan', '--cwd', folder, '--brief', brief, '--out', out, '--seat', 'developer/backend'], {
    source: 'intercepted', env: { PATH: '', AGENTRIX_BOOTSTRAP: bootstrap }, stdout: { write: value => { reports += value; } },
    labMeter: async event => { events.push(event); return true; },
    resolveExecutable: () => ({ file: 'synthetic-cli', args: [] }),
    launch: (_file, _argv, options) => {
      launchedEnv = options.env;
      const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => {
        for (const record of claude) child.stdout.write(JSON.stringify(record) + '\n');
        child.stdout.end(); child.stderr.end(); child.exitCode = 0; child.emit('exit', 0, null); child.emit('close', 0, null);
      });
      return child;
    },
  });
  assert.equal(code, 0, reports);
  const declaration = events.find(event => event.type === 'dispatch-declared');
  assert.equal(declaration.source, 'intercepted');
  const start = events.find(event => event.type === 'dispatch-start');
  assert.equal(declaration.seat, 'developer/backend');
  assert.equal(start.seat, declaration.seat);
  assert.equal(start.log, out + '.log');
  for (const event of [declaration, start]) {
    assert.equal(validDispatch(event), true);
    assert.equal(validDispatch({ ...event, seat: 'developer/../outside' }), false);
    assert.equal(validDispatch({ ...event, seat: null }), true);
  }
  assert.equal(launchedEnv.AGENTRIX_DISPATCH_DEPTH, '1'); assert.equal(launchedEnv.AGENTRIX_RUN_ID, declaration.id);
  assert.match(launchedEnv.AGENTRIX_RUN_PROOF, /^[a-f0-9]{64}$/);
  assert.equal(launchedEnv.AGENTRIX_BOOTSTRAP, undefined, 'the worker receives no reporting credential');
  assert.equal(launchedEnv.PATH.split(path.delimiter)[0], path.resolve(__dirname, '../integration/shims'));
  let resolvedFile;
  assert.equal(await loaded.run(['claude', '--role', 'exec', '--title', 'Resolved CLI', '--model', 'claude-sonnet-5-5', '--effort', 'high',
    '--permission', 'plan', '--cwd', folder, '--brief', brief, '--out', out], {
    env: { PATH: path.resolve(__dirname, '../integration/shims') }, stdout: { write: () => {} }, labMeter: async () => true,
    launch: (file, _argv, _options) => {
      resolvedFile = file;
      const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => {
        for (const record of claude) child.stdout.write(JSON.stringify(record) + '\n');
        child.stdout.end(); child.stderr.end(); child.exitCode = 0; child.emit('exit', 0, null); child.emit('close', 0, null);
      });
      return child;
    }, locate: async () => assert.fail('Claude asked for Codex'),
  }), 0);
  assert.equal(resolvedFile, 'synthetic-resolved-claude', 'the helper never launches its own shim again');
});
const codex = [
  { record: { type: 'thread.started', thread_id: session } },
  ...rollout.map(record => ({ rollout: record })),
  { record: { type: 'turn.started', timestamp: at(0) } },
  { record: { type: 'item.started', item: { type: 'reasoning', text: 'Inspect the parser' } } },
  { record: { type: 'turn.completed', usage: { output_tokens: 150, reasoning_output_tokens: 30 } } },
];

async function cleanFixture(child, finished, server, paths) {
  try {
    if (child.exitCode === null && child.signalCode === null) {
      try { if (child.connected) child.send('SIGTERM'); else child.kill('SIGTERM'); } catch {}
      await finished;
    }
  } finally {
    server.close();
    await Promise.allSettled(paths.filter(Boolean).map(target => fs.rm(target, { recursive: true, force: true })));
  }
}

// Claude Code itself runs only inside the Virtual Lab (a Claude role elsewhere runs on main's Agent SDK broker), so a Claude
// fixture runs the helper the way the Lab does unless a test says otherwise.
async function fixture(t, lines = codex, { agent = 'codex', role = '执行', declaredModel, bootstrap = true, exitCode = 0, holdStderr = false,
  hold, timeout = 30000, detached = false, extra = [], setup, isolated = false, environment = () => ({}), thread, version,
  captureWakes = false, lab = agent === 'claude', readOnly = !extra.includes('--allow'), fast = true } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-dispatch-')));
  const directory = isolated ? path.join(root, 'worker') : root;
  if (isolated) {
    const main = path.join(root, 'main'); await fs.mkdir(main); await setup(main);
    execFileSync('git', ['worktree', 'add', '-qb', 'worker', directory], { cwd: main, stdio: 'ignore', windowsHide: true });
  } else if (setup) await setup(directory);
  // A Codex worker's account reports have their own tests (dispatch-codex-usage); these follow a call's start, routing and end.
  const events = [], visibility = [], started = Promise.withResolvers();
  const receive = (event, receivedAt = Date.now()) => {
    if (event.type === 'dispatch-start') started.resolve(event);
    if (['dispatch-declared', 'dispatch-notice'].includes(event.type)) visibility.push({ ...event, receivedAt });
    else if (event.type !== 'dispatch-account') events.push({ ...event, receivedAt });
  };
  const server = await createEventServer(receive);
  const brief = path.join(directory, 'brief.md'), out = path.join(directory, 'answer.md'), runner = path.join(directory, 'runner.cjs');
  const input = path.join(directory, 'fixture.json'), capture = path.join(directory, 'capture.json'), config = path.join(directory, 'bootstrap.json');
  await fs.writeFile(brief, '# A worker brief\nKeep Unicode: 执行.\n');
  // The helper confirms a start only while the worker runs, and reads Codex's rollout asynchronously: a fixture with no
  // hold of its own stays until the helper has printed its start (or failed-start) line, so no runner is too slow for it.
  // Outside the worker's folder: the scope check reports any file that appears there.
  const release = hold === undefined ? path.join(os.tmpdir(), `agentrix-dispatch-release-${randomUUID()}`) : null;
  await fs.writeFile(input, JSON.stringify({ lines: typeof lines === 'function' ? lines(directory) : lines, exitCode,
    hold: hold ?? 150, holdStderr, release, sessionId: session, thread, version }));
  await fs.mkdir(path.join(directory, 'codex'));
  await fs.writeFile(path.join(directory, 'codex/config.toml'), 'service_tier = "flex"\n');
  await fs.writeFile(config, JSON.stringify({ pipeName: server.name.startsWith('agentrix-') ? server.name : server.address, projectId: 'project', sessionKey: 'secret-for-test' }));
  const wakeLog = path.join(root, 'wakes.jsonl'), wakeFixture = path.join(__dirname, 'fixtures', 'dispatch-wake.cjs');
  const captureWakeScript = captureWakes
    ? `require(${JSON.stringify(wakeFixture)}).captureDispatchWakes(${JSON.stringify(server.address)}, ${JSON.stringify(wakeLog)});\n` : '';
  await fs.writeFile(runner, `${captureWakeScript}const {run}=require(${JSON.stringify(helper)});
process.on('message', signal => process.emit(signal));
run(process.argv.slice(2), {startTimeout:${timeout},
  ${detached ? 'detached: { id: require("node:crypto").randomUUID(), admitted() {}, routing: value => console.error("receipt routing " + JSON.stringify(value)) },' : ''}
  ${lab ? 'labMeter: event => process.send(event),' : ''}
  resolveExecutable:(_,args)=>({file:process.execPath,args:[${JSON.stringify(worker)},...args]})})
.then(code=>{process.exitCode=code;process.disconnect?.();});`);
  const args = [agent, '--role', role, '--title', 'Exact dispatch task', '--model', declaredModel || (agent === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-5'), '--effort', agent === 'codex' ? 'max' : 'high',
    '--cwd', directory, '--brief', brief, '--out', out,
    ...(agent === 'codex' ? [...(fast ? ['--fast'] : []), '--image', 'first image.png', ...(readOnly ? ['--read-only'] : [])] : ['--permission', readOnly ? 'dontAsk' : 'acceptEdits']),
    ...extra];
  const env = { ...dispatchEnvironment(), CODEX_HOME: path.join(directory, 'codex'), DISPATCH_FIXTURE: input, DISPATCH_CAPTURE: capture };
  const profile = root + '-profile';
  env.AGENTRIX_DATA_DIR = profile;
  Object.assign(env, await environment(directory));
  if (bootstrap) env.AGENTRIX_BOOTSTRAP = config;
  const child = spawn(process.execPath, [runner, ...args], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let stdout = '', stderr = '', releaseCount = 0;
  // A test that runs the helper again on this fixture passes that run's output here too, so its worker waits the same way.
  const unlock = () => { if (!release) return; releaseCount++; require('node:fs').writeFileSync(release, ''); };
  const releaseOn = text => {
    if (text.includes('[dispatch] failed to start ') || !lab && text.includes('[dispatch] started ')) unlock();
  };
  if (lab) child.on('message', event => { receive(event); if (event.type === 'dispatch-rate') unlock(); });
  child.stdout.on('data', chunk => { stdout += chunk.toString(); releaseOn(stdout); }); child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const finished = once(child, 'close').then(async ([code]) => {
    if (release) await fs.rm(release, { force: true });
    if (captureWakes) for (const line of (await fs.readFile(wakeLog, 'utf8')).trim().split('\n')) receive(...JSON.parse(line));
    return { code, stdout, stderr };
  });
  t.after(() => cleanFixture(child, finished, server, [root, release, profile]));
  const waitForStart = () => Promise.race([started.promise, finished.then(result => { throw new Error('Worker exited before start: ' + result.stdout); })]);
  return { child, finished, events, visibility, directory, out, capture, args, stdout: () => stdout, stderr: () => stderr,
    released: () => releaseCount > 0, releaseCount: () => releaseCount, releaseOn, waitForStart,
    labMeter: async event => { receive(event); return true; } };
}

async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for dispatch');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('helper constructs exact Codex/Claude argv and rejects incomplete or ambiguous options', () => {
  const base = ['--role', '审查', '--title', 'Inspect the parser', '--model', 'test-model', '--effort', 'high', '--cwd', os.tmpdir(), '--brief', 'brief.md', '--out', 'out.md'];
  const options = argumentsOf(['codex', ...base, '--fast', '--image', 'a.png', '--image', 'b.png', '--read-only']);
  assert.deepEqual(commandOf(options), ['app-server', '--listen', 'stdio://']);
  const shells = process.platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
  const git = shells.flatMap(shell => [`${shell}(git commit *)`, `${shell}(git push *)`, `${shell}(git reset *--hard*)`]);
  assert.deepEqual(commandOf(argumentsOf(['claude', ...base, '--permission', 'acceptEdits']), true),
    ['-p', '--model', 'test-model', '--effort', 'high', '--permission-mode', 'acceptEdits', '--allowedTools', ['Read', 'Glob', 'Grep', 'LS', ...shells].join(','),
      '--disallowedTools', ['EnterPlanMode', 'Agent', 'Task', 'ExitPlanMode', 'AskUserQuestion', ...git].join(','), '--output-format', 'stream-json', '--verbose']);
  for (const seat of ['designer', 'developer/frontend', 'a' + '1'.repeat(31) + '/b' + '2'.repeat(23)]) {
    assert.equal(argumentsOf(['codex', ...base, '--seat', seat]).seat, seat);
  }
  for (const seat of ['Developer', 'developer/', 'developer/../data', 'developer/front/end', 'x'.repeat(33), 'developer/' + 'x'.repeat(25)]) {
    assert.throws(() => argumentsOf(['codex', ...base, '--seat', seat]), /lowercase seat id/);
  }
  assert.throws(() => argumentsOf(['codex', ...base, '--seat', 'designer', '--seat', 'qa']), /Repeated option --seat/);
  for (const [alias, expected] of [['exec', '执行'], ['investigate', '调查'], ['review', '审查'], ['执行', '执行'], ['调查', '调查'], ['审查', '审查']]) {
    assert.equal(argumentsOf(['codex', ...base.map(value => value === '审查' ? alias : value)]).role, expected);
  }
  for (const args of [['codex'], ['other', ...base], ['codex', ...base, '--unknown'], ['codex', ...base, '--model', 'again'], ['codex', ...base, '--image'],
    ['claude', ...base], ['claude', ...base, '--permission', 'plan', '--read-only'], ['codex', ...base, '--title', 'a\nb'],
    ['codex', ...base.map(value => value === '审查' ? 'unknown-role' : value)]]) assert.throws(() => argumentsOf(args));
});

test('worker app-server settings verify effort and speed before rollout records arrive', async t => {
  const f = await fixture(t, [{ turnStarted: true }], {
    thread: { model: 'gpt-6.1-sol', reasoningEffort: 'max', serviceTier: 'fast' },
  });
  const result = await f.finished;
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /started [\w-]+ codex model gpt-6\.1-sol effort max fast on · routing ok/);
  assert.deepEqual([f.events[0].effort, f.events[0].fast], ['max', true]);
});

test('all Codex seat speeds survive dispatch, the start and turn requests, and readback', async t => {
  for (const [fast, serviceTier] of [[false, 'default'], [true, 'fast'], ['ultrafast', 'ultrafast']]) {
    await t.test(serviceTier, async t => {
      const records = structuredClone(rollout);
      records[1].payload.thread_settings.service_tier = serviceTier;
      const seat = { model: 'gpt-6.1-sol', effort: 'max', fast };
      const f = await fixture(t, [codex[0], ...records.map(record => ({ rollout: record }))], {
        captureWakes: true, fast: false, extra: ['--seat', 'developer'], thread: { model: seat.model, reasoningEffort: seat.effort, serviceTier },
        environment: () => ({ AGENTRIX_SEATS: JSON.stringify({ developer: seat }) }),
      });
      const result = await f.finished;
      assert.equal(result.code, 0, result.stdout);
      const capture = JSON.parse(await fs.readFile(f.capture, 'utf8'));
      assert.deepEqual(capture.requests.filter(row => row.params?.serviceTier).map(row => [row.method, row.params.serviceTier]),
        [['thread/start', serviceTier], ['turn/start', serviceTier]]);
      assert.equal(f.visibility.find(row => row.type === 'dispatch-declared').expected.fast, fast);
      assert.equal(f.events.find(row => row.type === 'dispatch-start').fast, fast);
      assert.equal(f.events.find(row => row.type === 'dispatch-end').fast, fast);
      if (fast === 'ultrafast') assert.match(result.stdout, /fast ultrafast · routing ok/);
    });
  }
});

test('help prints all role aliases without launching a worker', async () => {
  const { run } = require('../integration/dispatch.cjs');
  for (const args of [['--help'], ['codex', '--help'], ['claude', '--help']]) {
    let stdout = '';
    assert.equal(await run(args, { stdout: { write: value => { stdout += value; } }, launch: () => assert.fail('help launched a worker') }), 0);
    assert.match(stdout, /--role <执行\|调查\|审查\|exec\|investigate\|review>/);
  }
});

test('dispatch emits kind and provider token and cost totals for the ledger', async t => {
  const lines = structuredClone(codex);
  for (const line of lines) {
    const record = line.rollout;
    const totals = record?.payload?.info?.total_token_usage || record?.payload?.thread_token_usage;
    if (totals) Object.assign(totals, { input_tokens: totals.output_tokens * 10, cached_input_tokens: totals.output_tokens * 2 });
  }
  const codexRun = await fixture(t, lines, { extra: ['--kind', 'core'] });
  assert.equal((await codexRun.finished).code, 0);
  const end = codexRun.events.at(-1);
  assert.equal(codexRun.events[0].kind, 'core'); assert.equal(end.inputTokens, 1200); assert.equal(end.cachedTokens, 300);
  assert.equal(end.outputTokens, 150); assert.equal(end.totalOutputTokens, 150); assert.equal(end.reportedCostUsd, null); assert.equal(end.verdict, 'ok');
  const lab = await fixture(t, lines, { lab: true, bootstrap: false });
  const labResult = await lab.finished;
  assert.equal(labResult.code, 0, labResult.stdout + labResult.stderr);
  const rate = lab.events.findLast(event => event.type === 'dispatch-rate');
  assert.deepEqual([rate.outputTokens, rate.inputTokens, rate.cachedTokens, rate.totalOutputTokens], [150, 1200, 300, 150]);
  const capture = JSON.parse(await fs.readFile(lab.capture, 'utf8'));
  assert.deepEqual(capture.args.slice(0, 2), ['-c', 'cli_auth_credentials_store="file"']);
  const claudeLines = structuredClone(claude).map(record => ({ record }));
  const result = claudeLines.at(-1).record;
  Object.assign(result.usage, { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 200 });
  result.total_cost_usd = 0.125;
  const claudeRun = await fixture(t, claudeLines, { agent: 'claude', role: '审查' });
  assert.equal((await claudeRun.finished).code, 0);
  const claudeEnd = claudeRun.events.at(-1);
  assert.equal(claudeRun.events[0].kind, 'review'); assert.equal(claudeEnd.inputTokens, 150); assert.equal(claudeEnd.cachedTokens, 200);
  assert.equal(claudeEnd.reportedCostUsd, 0.125); assert.equal(claudeEnd.verdict, 'ok');
});

test('Codex receives stdin/argv/cwd and reads its rollout for routing and final rate', async t => {
  const f = await fixture(t, codex, { captureWakes: true }), result = await f.finished;
  assert.equal(result.code, 0); assert.equal(result.stderr, '');
  const diagnostics = result.stdout.trim().split('\n');
  assert.equal(diagnostics.length, 3, result.stdout);
  assert.match(diagnostics[0], /app-server: Agentrix control unavailable \(bootstrap\/missing_address\)/);
  const signals = diagnostics.slice(1); assert.equal(signals.length, 2);
  assert.match(signals[0], /\[dispatch\] started [\w-]+ codex model gpt-6\.1-sol effort max fast on · routing ok · pid \d+ session /);
  assert.match(signals[1], /38 token\/s \(150 output tokens in 4 s\) · exit 0 reason no-result · not handed back \(finish_role not called\) · out /);
  assert.deepEqual(f.events.map(event => event.type), ['dispatch-start', 'dispatch-end']);
  const declared = f.visibility.find(event => event.type === 'dispatch-declared');
  assert.equal(declared.seq, 1); assert.equal(declared.id, f.events[0].id);
  assert.equal(declared.helperPid, f.child.pid); assert.equal(declared.requested.model, 'gpt-6.1-sol');
  assert.ok(declared.receivedAt <= f.events[0].receivedAt); assert.equal(declared.resumed, false);
  assert.ok(f.events.every(event => event.sessionKey === 'secret-for-test' && event.projectId === 'project'));
  const [start, end] = f.events;
  assert.equal(start.helperPid, f.child.pid, 'liveness follows the helper rather than its provider child');
  assert.equal(start.sessionId, session); assert.equal(start.title, 'Exact dispatch task'); assert.equal(start.declared, undefined);
  assert.equal(end.id, start.id); assert.equal(end.outputTokens, 150); assert.equal(end.activeMs, 4000);
  assert.equal(start.kind, null); assert.equal(Object.hasOwn(start, 'meeting'), false); assert.equal(Object.hasOwn(start, 'skipMeeting'), false);
  assert.equal(end.verdict, 'ok'); assert.equal(end.inputTokens, null); assert.equal(end.cachedTokens, null); assert.equal(end.reportedCostUsd, null);
  const capture = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  assert.equal(capture.cwd, f.directory); assert.match(capture.brief, /Unicode: 执行/);
  assert.deepEqual(capture.args, commandOf(argumentsOf(f.args)));
  const log = await fs.readFile(f.out + '.log', 'utf8');
  assert.ok(log.split('\n').filter(Boolean).map(JSON.parse).some(event => event.type === 'turn.completed'));
  const policy = capture.requests.find(request => request.method === 'thread/start').params;
  assert.equal(policy.sandbox, 'read-only'); assert.equal(policy.approvalPolicy, 'never'); assert.equal(policy.serviceTier, 'fast');
  assert.equal(policy.config.model_reasoning_effort, 'max');
  assert.deepEqual(policy.config.mcp_servers.agentrix_role.args.slice(1, 3), ['mcp-role', start.id]);
  assert.deepEqual(policy.config.mcp_servers.agentrix_role.tools,
    Object.fromEntries(expectedRoleTools.map(name => [name, { approval_mode: 'approve' }])));
  assert.equal(capture.requests.find(request => request.method === 'turn/start' && request.params.threadId).params.input.at(-1).type, 'localImage');
  assert.ok(!log.includes('[dispatch]'));
  assert.equal(await fs.readFile(path.join(f.directory, 'codex/config.toml'), 'utf8'), 'service_tier = "flex"\n');
  assert.equal(await fs.readFile(path.join(f.directory, `codex/sessions/2026/01/01/rollout-fixture-${session}.jsonl`), 'utf8'),
    rollout.map(record => JSON.stringify(record) + '\n').join(''));
});

test('an untimed Codex reply changes cost totals without changing the pane or helper rate', async t => {
  const lines = structuredClone(codex);
  for (const line of lines) if (line.rollout?.timestamp === at(10)) delete line.rollout.timestamp;
  const f = await fixture(t, lines), result = await f.finished;
  assert.equal(result.code, 0);
  const end = f.events.at(-1);
  assert.deepEqual([end.outputTokens, end.activeMs, end.totalOutputTokens], [100, 2000, 150]);
  assert.match(result.stdout, /50 token\/s \(100 output tokens in 2 s\)/);
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const calls = new AgentCalls({ local: false }); t.after(() => calls.reset());
  for (const event of f.events) calls.dispatch(event);
  const rate = calls.snapshot()[0].rate;
  assert.deepEqual([rate.outputTokens, rate.activeMs], [100, 2000]);
});

test('live rates tick every five seconds, flush changed totals without another response and skip unchanged ticks', { timeout: 30000 }, async t => {
  assert.equal(RATE_INTERVAL, 5000);
  const f = await fixture(t, [codex[0], ...rollout.map((record, index) => ({ rollout: record, ...(index === 7 ? { delay: 7000 } : {}) }))], { hold: 8700 });
  await until(() => f.events.some(event => event.type === 'dispatch-rate'), 10000);
  assert.equal(f.child.exitCode, null, 'the first rate arrives before worker exit');
  await f.finished;
  const rates = f.events.filter(event => event.type === 'dispatch-rate');
  assert.deepEqual(rates.map(({ outputTokens, activeMs }) => [outputTokens, activeMs]), [[100, 2000], [150, 4000]]);
  assert.ok(rates[0].receivedAt - f.events[0].receivedAt >= 3500);
  assert.ok(rates[1].receivedAt - rates[0].receivedAt >= 3500);
  assert.ok(rates[1].receivedAt - f.events[0].receivedAt >= 9600);
  assert.ok(f.events.at(-1).receivedAt - rates[1].receivedAt >= 5000, 'one unchanged tick elapsed without a report');
  assert.equal(f.events.at(-1).outputTokens, 150);
});

test('reported mismatches and missing settings never borrow the declaration', async t => {
  const changed = structuredClone(rollout);
  for (const record of changed) {
    const settings = record.type === 'turn_context' ? record.payload : record.payload.thread_settings;
    if (settings) Object.assign(settings, { model: 'gpt-6.1-terra', effort: 'high', reasoning_effort: 'high', service_tier: 'standard' });
  }
  const lines = [codex[0], ...changed.map(record => ({ rollout: record }))];
  const f = await fixture(t, lines), result = await f.finished;
  assert.match(result.stdout, /model gpt-6\.1-terra effort high fast off · routing MISMATCH \(declared gpt-6\.1-sol max fast on\)/);
  assert.deepEqual(f.events[0].declared, { model: 'gpt-6.1-sol', effort: 'max', fast: true });
  const missing = await fixture(t, [codex[0], { rollout: rollout[0] }, { rollout: { type: 'turn_context', payload: {} } }]);
  const unreported = await missing.finished;
  assert.match(unreported.stdout, /model gpt-6\.1-sol \(requested, awaiting first reply\) effort unreported fast unreported · routing unverified \(model, effort, fast\)/);
  assert.equal(missing.events[0].model, 'unreported'); assert.equal(missing.events[0].effort, null);
  assert.equal(missing.events[0].fast, null); assert.equal(missing.events[0].declared, undefined);
  assert.match(unreported.stdout, /token\/s unreported/);
  const withoutTier = structuredClone(rollout);
  delete withoutTier[1].payload.thread_settings.service_tier;
  const tier = await fixture(t, [codex[0], ...withoutTier.map(record => ({ rollout: record }))]);
  assert.match((await tier.finished).stdout, /model gpt-6\.1-sol effort max fast unreported · routing ok \(fast unverified\)/);
  assert.equal(tier.events[0].fast, null, 'global config and --fast are not session proof');
  assert.equal(tier.events[0].declared, undefined);
});

test('Codex fast downgrade reports fallback without mismatch while unexpected fast-on stays mismatch', async t => {
  const downgraded = structuredClone(rollout);
  downgraded[1].payload.thread_settings.service_tier = 'default';
  const f = await fixture(t, [codex[0], ...downgraded.map(record => ({ rollout: record }))],
    { thread: { model: 'gpt-6.1-sol', reasoningEffort: 'max', serviceTier: 'default' } });
  const result = await f.finished;
  assert.match(result.stdout, /model gpt-6\.1-sol effort max fast off · routing ok · fallback ·/);
  assert.match(result.stdout, /fast mode unavailable for gpt-6\.1-sol; running standard tier/);
  assert.equal(f.events[0].declared, undefined);
  assert.equal(f.events.find(event => event.type === 'dispatch-end').verdict, 'ok');

  const fastSeat = { model: 'gpt-6.1-sol', effort: 'max', fast: 'ultrafast' };
  const ultrafastFallback = await fixture(t, codex, {
    fast: false, extra: ['--seat', 'developer'], thread: { model: fastSeat.model, reasoningEffort: fastSeat.effort, serviceTier: 'priority' },
    environment: () => ({ AGENTRIX_SEATS: JSON.stringify({ developer: fastSeat }) }),
  });
  const fallback = await ultrafastFallback.finished;
  assert.match(fallback.stdout, /ultrafast unavailable for gpt-6\.1-sol; running fast tier/);
  assert.equal(ultrafastFallback.events.find(event => event.type === 'dispatch-end').verdict, 'ok');

  const unexpectedFast = await fixture(t, codex, { fast: false, thread: { model: 'gpt-6.1-sol', reasoningEffort: 'max', serviceTier: 'fast' } });
  const mismatch = await unexpectedFast.finished;
  assert.match(mismatch.stdout, /model gpt-6\.1-sol effort max fast on · routing MISMATCH \(declared gpt-6\.1-sol max fast off\)/);
  assert.equal(unexpectedFast.events.find(event => event.type === 'dispatch-end').verdict, 'mismatch');
});

test('an unreported model leaves routing unverified unless a reported value mismatches', async t => {
  const noModel = structuredClone(rollout);
  const settings = noModel.find(record => record.payload?.thread_settings)?.payload.thread_settings;
  const turn = noModel.find(record => record.type === 'turn_context').payload;
  delete settings.model; delete turn.model; delete turn.collaboration_mode.settings.model;
  const missing = await fixture(t, [codex[0], ...noModel.map(record => ({ rollout: record }))]);
  const missingResult = await missing.finished;
  assert.match(missingResult.stdout, /model gpt-6\.1-sol \(requested, awaiting first reply\) effort max fast on · routing unverified \(model\)/);
  assert.equal(missing.events[0].model, 'unreported'); assert.equal(missing.events[0].declared, undefined);

  settings.reasoning_effort = 'high'; turn.effort = 'high'; turn.collaboration_mode.settings.reasoning_effort = 'high';
  const mixed = await fixture(t, [codex[0], ...noModel.map(record => ({ rollout: record }))]);
  const mixedResult = await mixed.finished;
  assert.match(mixedResult.stdout, /model gpt-6\.1-sol \(requested, awaiting first reply\) effort high fast on · routing MISMATCH \(declared gpt-6\.1-sol max fast on\) \(model unverified\)/);
  assert.deepEqual(mixed.events[0].declared, { model: 'gpt-6.1-sol', effort: 'max', fast: true });
});

test('a model app-server reports after the start reaches the called-models row and replaces the placeholder', async t => {
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
  const terminal = { sessionKey: 'secret-for-test', terminalId: 'project', agent: 'claude', usage: { rates: { model: 'claude-opus-5-5' } } };
  const shown = calls => (({ model, modelUnconfirmed, effort, fast }) => ({ model, modelUnconfirmed, effort, fast }))(calls.snapshot()[0]);
  // The turn starts before its session file names the model (as the owner's beta.2 run did): the start goes out without one.
  const afterStart = [{ turnStarted: true }, { waitForStart: true }];
  const late = await fixture(t, [...afterStart, ...rollout.map(record => ({ rollout: record }))]);
  assert.match((await late.finished).stdout, /started [\w-]+ codex model gpt-6\.1-sol \(requested, awaiting first reply\) /);
  const [start, ...rest] = late.events, routes = rest.filter(event => event.type === 'dispatch-routing');
  assert.equal(start.model, 'unreported'); assert.equal(start.requestedModel, 'gpt-6.1-sol');
  assert.ok(routes.length > 0, 'the model the session file names afterwards is sent on while the worker runs');
  assert.ok(routes.every(route => route.model !== 'unreported'), 'an unknown model is never sent as an update');
  assert.ok(late.events.indexOf(routes[0]) < late.events.findIndex(event => event.type === 'dispatch-end'));
  const calls = new AgentCalls({ local: false }); t.after(() => calls.reset());
  assert.equal(acceptDispatch(terminal, start, calls), true);
  assert.deepEqual(shown(calls), { model: 'gpt-6.1-sol', modelUnconfirmed: true, effort: null, fast: null }, 'the row shows the requested model, unconfirmed');
  assert.deepEqual((({ model, modelUnconfirmed }) => ({ model, modelUnconfirmed }))(calls.feeds.entries.get(`dispatch:${start.id}`).snapshot),
    { model: 'gpt-6.1-sol', modelUnconfirmed: true }, 'and so does its view');
  for (const route of routes) assert.equal(acceptDispatch(terminal, route, calls), true);
  assert.deepEqual(shown(calls), { model: 'gpt-6.1-sol', modelUnconfirmed: undefined, effort: 'max', fast: true });
  assert.equal(calls.feeds.entries.get(`dispatch:${start.id}`).snapshot.model, 'gpt-6.1-sol');

  // The runtime names the model at thread start, so the start carries it; a configured model other than the declared one is a
  // mismatch, and a reroute while the worker runs updates the row.
  const reroute = { notify: { method: 'model/rerouted', params: { fromModel: 'gpt-6.1-terra', toModel: 'gpt-6.1-mini', reason: 'highRiskCyberActivity' } } };
  const named = await fixture(t, [...afterStart, reroute], { thread: { model: 'gpt-6.1-terra' }, detached: true });
  assert.match((await named.finished).stdout, /started [\w-]+ codex model gpt-6\.1-terra effort unreported fast unreported · routing MISMATCH \(declared gpt-6\.1-sol max fast on\)/);
  assert.match(named.stderr(), /receipt routing \{"model":"gpt-6\.1-mini",.*"verdict":"mismatch"\}/, 'the lead’s receipt follows the model the role moved to');
  assert.deepEqual(named.events.map(event => [event.type, event.model]), [['dispatch-start', 'gpt-6.1-terra'], ['dispatch-routing', 'gpt-6.1-mini'], ['dispatch-end', 'gpt-6.1-mini']]);
  assert.deepEqual(named.events[0].declared, { model: 'gpt-6.1-sol', effort: 'max', fast: true });
  for (const event of named.events.slice(0, 2)) assert.equal(acceptDispatch(terminal, event, calls), true);
  assert.equal(calls.snapshot().find(group => group.model === 'gpt-6.1-mini')?.modelUnconfirmed, undefined);
});

test('N4: the machine-readable routing verdict distinguishes a full alias from a different model', async t => {
  for (const [model, mismatch] of [['claude-sonnet-5-5', false], ['claude-sonnet-5-5-20261031', false], ['claude-opus-5-5', true], ['claude-sonnet-4-6', true]]) {
    const records = [{ record: { ...claude[0], model } }, { record: claude.at(-1) }];
    const f = await fixture(t, records, { agent: 'claude', declaredModel: 'sonnet', extra: ['--events', 'jsonl'], hold: 0 });
    const result = await f.finished;
    const started = result.stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.started');
    assert.equal(started.routing.verdict, mismatch ? 'mismatch' : 'ok', model);
    assert.equal(f.events.find(event => event.type === 'dispatch-end').verdict, mismatch ? 'mismatch' : 'ok');
  }
});

test('CLI JSONL and the default output carry the same events with the original line bytes', async t => {
  const records = claude.map(record => ({ record }));
  const human = await fixture(t, records, { agent: 'claude', bootstrap: false, hold: 0 });
  const machine = await fixture(t, records, { agent: 'claude', bootstrap: false, extra: ['--events', 'jsonl'], hold: 0 });
  const [plain, structured] = await Promise.all([human.finished, machine.finished]);
  assert.deepEqual([plain.code, structured.code], [0, 0]);
  const events = structured.stdout.trimEnd().split('\n').map(line => readEnvelope(line, { legacy: false }).value);
  assert.deepEqual(events.map(event => event.type), ['dispatch.transport', 'dispatch.started', 'dispatch.ended']);
  for (const event of events) {
    const fields = WIRE_FIELDS.dispatch[event.type];
    assert.ok(fields.required.every(key => Object.hasOwn(event, key)));
    assert.ok(Object.keys(event).every(key => fields.required.includes(key) || fields.optional.includes(key)));
    assert.equal(event.id, events[0].id);
    assert.ok(Number.isSafeInteger(event.at));
  }
  const normalize = (text, out) => text.replaceAll(events[0].id, '<run>')
    .replace(/(?<=\] (?:transport|started|ended) )[0-9a-f-]{36}/g, '<run>').replace(/ pid \d+ session /g, ' pid <pid> session ').replace(out, '<out>');
  const rendered = events.map(renderDispatchLine).join('\n') + '\n';
  assert.equal(normalize(plain.stdout, human.out), normalize(rendered, machine.out));
  assert.equal(normalize(plain.stdout, human.out), [
    '[dispatch] transport <run> claude-cli: Agentrix control unavailable (bootstrap/missing_environment)',
    '[dispatch] started <run> claude model claude-sonnet-5-5 effort high fast off · routing ok · pid <pid> session ' + session,
    '[dispatch] ended <run> claude model claude-sonnet-5-5 effort high fast off · 38 token/s (150 output tokens in 4 s) · exit 0 reason no-result · not handed back (finish_role not called) · out <out> · routing ok',
    '',
  ].join('\n'));
});

test('a Claude depth nothing reported shows as asked for and unverified; a reported one is what ran', async t => {
  const matching = await fixture(t, [{ record: { ...claude[0], effort: undefined } }, { record: claude.at(-1) }], { agent: 'claude' });
  const matchingResult = await matching.finished;
  assert.match(matchingResult.stdout, /model claude-sonnet-5-5 effort high \(requested\) fast off · routing unverified \(effort\) ·/);
  assert.equal(matching.events[0].effort, null); assert.equal(matching.events[0].fast, false);
  assert.deepEqual(matching.events[0].declared, { model: 'claude-sonnet-5-5', effort: 'high', fast: false });
  const end = matching.events.find(event => event.type === 'dispatch-end');
  assert.equal(end.effort, null); assert.equal(end.verdict, 'unverified');

  const init = { ...claude[0], model: 'claude-haiku-5-5', effort: 'low', fast_mode_state: undefined };
  const mixed = await fixture(t, [{ record: init }, { record: claude.at(-1) }], { agent: 'claude' });
  const mixedResult = await mixed.finished;
  assert.match(mixedResult.stdout, /model claude-haiku-5-5 effort low fast unreported · routing MISMATCH \(declared claude-sonnet-5-5 high fast off\) \(fast unverified\)/);
  assert.deepEqual(mixed.events[0].declared, { model: 'claude-sonnet-5-5', effort: 'high', fast: false });
  assert.equal(mixed.events[0].effort, 'low'); assert.equal(mixed.events[0].fast, null);

  const missingModel = await fixture(t, [{ record: { ...claude[0], model: undefined } }, { record: claude.at(-1) }], { agent: 'claude' });
  assert.match((await missingModel.finished).stdout, /model claude-sonnet-5-5 \(requested, awaiting first reply\) effort high fast off · routing unverified \(model\)/);

  const literal = await fixture(t, [{ record: { ...claude[0], model: 'unreported' } }, { record: claude.at(-1) }], { agent: 'claude' });
  const literalResult = await literal.finished;
  assert.match(literalResult.stdout, /model unreported effort high fast off · routing MISMATCH \(declared claude-sonnet-5-5 high fast off\)/);
  assert.doesNotMatch(literalResult.stdout, /model unverified/);
});

test('Claude JSON and recorded stream-json init/result report settings and write only final text', async t => {
  for (const format of ['lines', 'array', 'pretty']) {
    const records = claude;
    const lines = format === 'lines' ? records.map(record => ({ record })) : format === 'pretty' ? [{ raw: JSON.stringify(records, null, 2) + '\n' }] : [{ record: records }];
    const f = await fixture(t, lines, { agent: 'claude' });
    const result = await f.finished;
    assert.equal(result.code, 0); assert.match(result.stdout, /routing ok/);
    assert.equal(await fs.readFile(f.out, 'utf8'), 'Final Claude answer.\n');
    assert.deepEqual([f.events.at(-1).outputTokens, f.events.at(-1).activeMs], [150, 4000]);
  }
});

test('Claude per-message timestamps and usage give a live rate before the final API totals', { timeout: 15000 }, async t => {
  const output = new WorkerOutput('claude');
  for (const record of claude.slice(0, -1)) output.record(record);
  assert.deepEqual([output.outputTokens, output.activeMs], [150, 4000]);
  assert.deepEqual(output.routing(), { model: 'claude-sonnet-5-5', effort: 'high', fast: false });
  const f = await fixture(t, claude.map((record, index) => ({ record, ...(index === claude.length - 1 ? { delay: 5700 } : {}) })), { agent: 'claude', role: 'review' });
  await until(() => f.events.some(event => event.type === 'dispatch-rate'), 10000);
  assert.equal(f.child.exitCode, null);
  assert.equal(f.events[0].role, '审查');
  await f.finished;
  const rate = f.events.find(event => event.type === 'dispatch-rate');
  assert.deepEqual([rate.outputTokens, rate.activeMs], [150, 4000]);
});

test('Claude final-only JSON sends available totals and leaves fast mode unreported', async t => {
  const final = { ...claude.at(-1), modelUsage: { 'claude-sonnet-5-5': { outputTokens: 150 } } };
  const f = await fixture(t, [{ record: final }], { agent: 'claude' });
  const result = await f.finished;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /model claude-sonnet-5-5 effort high \(requested\) fast unreported · routing unverified \(effort, fast\)/);
  assert.deepEqual([f.events.at(-1).outputTokens, f.events.at(-1).activeMs], [150, 4000]);
  const output = new WorkerOutput('claude');
  output.record({ ...claude[0], effort: undefined, fast_mode_state: undefined });
  output.record({ ...claude[2], timestamp: undefined });
  assert.equal(output.effort, null); assert.equal(output.fast, null); assert.equal(output.activeMs, null);
  output.record(final);
  assert.equal(output.activeMs, 4000, 'only the final API duration is usable without message timestamps');
});

test('rollout discovery binds the exact exec session and follows delayed and incomplete records read-only', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-rollout-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const output = new WorkerOutput('codex'), reader = new CodexRollout(directory, output);
  output.record(codex[0].record);
  await reader.read(); assert.equal(output.confirmed, false);
  const folder = path.join(directory, 'sessions/2026/01/01');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, `rollout-decoy-${session}.jsonl`), JSON.stringify({ ...rollout[0], payload: { ...rollout[0].payload, id: randomUUID() } }) + '\n');
  await reader.read(); assert.equal(output.confirmed, false);
  const filename = path.join(folder, `rollout-fixture-${session}.jsonl`);
  const prefix = rollout.slice(0, 10).map(record => JSON.stringify(record) + '\n').join('');
  const partial = JSON.stringify(rollout[10]);
  await fs.writeFile(filename, prefix + partial.slice(0, 20));
  await until(async () => { await reader.read(); return output.confirmed; });
  assert.deepEqual(output.routing(), { model: 'gpt-6.1-sol', effort: 'max', fast: true });
  assert.deepEqual([output.outputTokens, output.activeMs], [100, 2000]);
  await fs.appendFile(filename, partial.slice(20) + '\n');
  await reader.read();
  assert.deepEqual([output.outputTokens, output.activeMs], [150, 4000]);
  assert.equal(await fs.readFile(filename, 'utf8'), prefix + partial + '\n');
});

test('Codex app-server structured failures retain capacity/error reasons and fail the helper', async t => {
  for (const [message, exitCode, reason] of [['model at capacity', 7, 'capacity'], ['provider failed', 9, 'error']]) {
    const f = await fixture(t, [...codex.slice(0, 5), { record: { type: 'turn.failed', error: { message } } }], { exitCode });
    const result = await f.finished;
    assert.equal(result.code, 1); assert.equal(f.events.at(-1).reason, reason);
    assert.match(result.stdout, new RegExp(`exit 1 reason ${reason}`));
  }
});

test('worker questions and forms receive their protocol refusals and the worker finishes', async t => {
  const requests = [
    ['item/tool/requestUserInput', { itemId: 'ask', isBlocking: true, questions: [{ id: 'q', header: 'Synthetic', question: 'Which synthetic option?' }] },
      'question opened: Which synthetic option?', 'cancelled', { answers: {} }],
    ['mcpServer/elicitation/request', { mode: 'form', message: 'Synthetic form', requestedSchema: { type: 'object', properties: { pick: { type: 'string' } } } },
      'elicitation opened: Synthetic form', 'cancelled', { action: 'cancel', content: null, _meta: null }],
  ];
  const answer = 'Synthetic answer after the refusals.';
  const f = await fixture(t, [...codex, ...requests.map(([method, params]) => ({ request: { method, params } })), { write: 'answer.md', text: answer }]);
  const result = await f.finished;
  assert.equal(result.code, 0); assert.match(result.stdout, /exit 0 reason no-result · refused 2: question request/);
  assert.deepEqual(result.stdout.split('\n').flatMap(line => /^\[dispatch\] request [\w-]+ [\w-]+ (.+)$/.exec(line)?.[1] ?? []),
    requests.flatMap(([, , opened, resolution]) => [opened, 'requires owner approval; declining', resolution]));
  const capture = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  assert.deepEqual(capture.requests.filter(request => !request.method), requests.map((request, index) => ({ id: `request-${index}`, result: request.at(-1) })));
  assert.equal(await fs.readFile(f.out, 'utf8'), answer);
});

function readCaptureSummary(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const requests = Array.isArray(data?.requests) ? data.requests : [];
    const last = requests.at(-1);
    return {
      count: requests.length,
      replies: requests.filter(row => /^request-/.test(String(row?.id ?? ''))).length,
      last: last ? (last.method ?? `reply:${last.id}`) : null,
    };
  } catch (error) {
    return { error: error.code || error.message };
  }
}

function readLogTail(file) {
  try {
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return { lines: lines.length, tail: lines.slice(-3) };
  } catch (error) {
    return { error: error.code || error.message };
  }
}

function formatApprovalTimeout(state) {
  const f = state.current;
  return '[approval-timeout] ' + JSON.stringify({
    readOnly: state.readOnly,
    step: state.step,
    ms: state.startedAt ? Date.now() - state.startedAt : null,
    released: f?.released?.() ?? null,
    releaseCount: f?.releaseCount?.() ?? null,
    child: f?.child ? { pid: f.child.pid, exitCode: f.child.exitCode, signalCode: f.child.signalCode } : null,
    events: f ? f.events.map(event => event.type) : [],
    visibility: f ? f.visibility.map(event => event.type) : [],
    capture: f?.capture ? readCaptureSummary(f.capture) : null,
    log: f?.out ? readLogTail(f.out + '.log') : null,
    stdout: f?.stdout?.() ?? '',
    stderr: f?.stderr?.() ?? '',
  });
}

test('Codex 0.170 command and file approvals use raw actions and every path from item/started', { timeout: 15000 }, async t => {
  const state = { readOnly: null, step: 'init', startedAt: Date.now(), current: null };
  t.signal.addEventListener('abort', () => {
    if (!t.passed) t.diagnostic(formatApprovalTimeout(state));
  }, { once: true });
  for (const readOnly of [true, false]) {
    state.readOnly = readOnly; state.current = null; state.step = 'creating fixture';
    const f = await fixture(t, cwd => {
      const command = (itemId, params) => ({ request: { method: 'item/commandExecution/requestApproval', params: { itemId, cwd, ...params } } });
      const file = itemId => ({ request: { method: 'item/fileChange/requestApproval', params: { itemId, reason: null, grantRoot: null } } });
      const started = (id, files) => ({ notify: { method: 'item/started', params: { item: { type: 'fileChange', id, status: 'inProgress',
        changes: files.map(entry => {
          const [filename, kind = { type: 'add' }] = [entry].flat();
          return { path: path.resolve(cwd, filename), kind, diff: '+fixture\n' };
        }) } } } });
      const move = (id, field, dest) => [started(id, [['src/start.txt', { type: 'update', [field]: dest }]]), file(id)];
      return [...codex,
        command('unity', { kind: 'command', command: '"powershell.exe" -Command \'Unity -batchmode -runTests\'',
          commandActions: [{ type: 'unknown', command: 'Unity -batchmode -runTests' }] }),
        command('inner', { kind: 'command', command: 'powershell.exe -Command ' + ' '.repeat(8500),
          commandActions: [{ type: 'unknown', command: 'git status' }, { type: 'unknown', command: "bash -lc 'git -C repo push'" }] }),
        command('legacy', { command: 'pwsh -c "git -C repo reset --hard HEAD"' }),
        command('legacy-ok', { command: 'git status', commandActions: null }),
        command('missing-command', {}),
        command('human', { kind: 'humanCommand', command: 'git status' }),
        command('stdin', { kind: 'writeStdin', command: 'git restore -- src/file.txt\n', commandActions: [{ type: 'unknown', command: 'git status' }] }),
        command('stdin-ok', { kind: 'writeStdin', command: 'yes\n' }),
        command('unknown-kind', { kind: 'unknown', command: 'git status' }),
        started('allowed', ['src/ok.txt']), file('allowed'),
        started('mixed', [...Array.from({ length: 100 }, (_, i) => `src/file-${i}.txt`), 'out-of-scope.txt']), file('mixed'),
        started('escape', ['../outside.txt']), file('escape'),
        started('skill', ['src/SKILL.md']), file('skill'),
        ...move('move-ok', 'move_path', 'src/new.txt'),
        ...move('move-scope', 'move_path', 'new.txt'),
        ...move('move-escape', 'move_path', path.resolve(cwd, '../outside.txt')),
        ...move('move-legacy', 'movePath', '../outside.txt'),
        file('missing-file'), { write: 'answer.md', text: 'Done' }];
    }, { readOnly, extra: ['--allow', 'src/**'], version: '0.170.0' });
    state.current = f; state.step = 'waiting for worker finish';
    const result = await f.finished;
    assert.equal(result.code, 0, result.stdout);
    state.step = 'reading capture';
    const { requests } = JSON.parse(await fs.readFile(f.capture, 'utf8'));
    state.step = 'asserting results';
    assert.deepEqual(requests.filter(row => /^request-/.test(row.id)).map(row => row.result.decision), readOnly ? Array(18).fill('decline') : [
      'accept', 'decline', 'decline', 'accept', 'decline', 'accept', 'decline', 'accept', 'decline',
      'accept', 'decline', 'decline', 'accept', 'accept', 'decline', 'decline', 'decline', 'decline',
    ]);
    assert.deepEqual(f.events.at(-1).refused.map(item => item.reason), readOnly ? Array(18).fill('read_only') : [
      'git_forbidden', 'git_forbidden', 'invalid_command', 'git_forbidden', 'invalid_command', 'outside_scope', 'outside_worktree',
      'outside_scope', 'outside_worktree', 'outside_worktree', 'invalid_path',
    ]);
  }
  state.step = 'done';
});

test('approval timeout diagnostic reports the stopped step, captured progress and helper output', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agx-approval-diag-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const capture = path.join(dir, 'capture.json'), out = path.join(dir, 'answer.md');
  await fs.writeFile(capture, JSON.stringify({ requests: [{ id: 1, method: 'turn/start' }, { id: 'request-0', result: { decision: 'decline' } }] }));
  await fs.writeFile(out + '.log', '{"type":"turn.started"}\n{"type":"request.opened"}\n');
  const controller = new AbortController(), lines = [];
  const state = {
    readOnly: false,
    step: 'waiting for worker finish',
    startedAt: Date.now() - 1200,
    current: {
      child: { pid: 4242, exitCode: null, signalCode: null },
      events: [{ type: 'dispatch-start' }],
      visibility: [{ type: 'dispatch-declared' }],
      capture, out,
      stdout: () => '[dispatch] started id codex\n[dispatch] request id req-0 opened\n',
      stderr: () => 'partial stderr line\n',
      released: () => true,
      releaseCount: () => 1,
    },
  };
  controller.signal.addEventListener('abort', () => lines.push(formatApprovalTimeout(state)), { once: true });
  controller.abort();
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith('[approval-timeout] '));
  const payload = JSON.parse(lines[0].slice('[approval-timeout] '.length));
  assert.equal(payload.readOnly, false);
  assert.equal(payload.step, 'waiting for worker finish');
  assert.equal(payload.released, true);
  assert.equal(payload.releaseCount, 1);
  assert.deepEqual(payload.events, ['dispatch-start']);
  assert.deepEqual(payload.capture, { count: 2, replies: 1, last: 'reply:request-0' });
  assert.equal(payload.log.lines, 2);
  assert.match(payload.stdout, /\[dispatch\] started id codex/);
  assert.equal(payload.stderr, 'partial stderr line\n');
});

test('a detached Codex role declines ungranted operations immediately and records declined items once', { timeout: 15000 }, async t => {
  const request = { method: 'item/commandExecution/requestApproval', params: { command: 'git push --token=synthetic-secret', itemId: 'asked' } };
  const declined = id => ({ notify: { method: 'item/completed', params: { item: { id, type: 'commandExecution', status: 'declined', command: 'npm test' } } } });
  const permissions = { method: 'item/permissions/requestApproval', params: { isBlocking: false, itemId: 'asked', permissions: { network: {} } } };
  const f = await fixture(t, [...codex, { request }, { request: permissions }, declined('asked'), declined('other')], { detached: true, readOnly: false });
  const result = await f.finished;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /requires owner approval; declining/);
  assert.match(result.stdout, /exit 0 reason permission · refused 3: Command/);
  assert.doesNotMatch(result.stdout, /synthetic-secret/);
  assert.deepEqual(f.events.at(-1).refused.map(item => item.reason), ['git_forbidden', 'approval_required', 'provider_declined']);
  const capture = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  assert.deepEqual(capture.requests.filter(entry => /^request-/.test(entry.id)), [
    { id: 'request-0', result: { decision: 'decline' } },
    { id: 'request-1', result: { permissions: {}, scope: 'turn' } },
  ]);
});

test('no session, timeout and spawn failure print failed-start once and end unconfirmed', async t => {
  for (const hold of [0, 2000]) {
    const f = await fixture(t, [], { hold, timeout: 50 }), result = await f.finished;
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout.split('[dispatch] failed to start').length, 2);
    assert.ok(!result.stdout.includes('[dispatch] started'));
    assert.deepEqual(f.events.map(event => event.type), ['dispatch-start', 'dispatch-end']);
    assert.equal(f.events[0].unconfirmed, true); assert.equal(f.events[0].sessionId, session);
    assert.deepEqual([f.events[0].model, f.events[0].effort, f.events[0].fast], ['unreported', null, null]);
    assert.deepEqual(f.events[0].declared, { model: 'gpt-6.1-sol', effort: 'max', fast: true });
    assert.equal(f.events[1].verdict, 'unverified');
    assert.equal(f.events[1].reason, 'unconfirmed'); assert.equal(f.events[1].id, f.events[0].id);
  }
  const { run } = require('../integration/dispatch.cjs');
  const f = await fixture(t); await f.finished;
  let stdout = '';
  const code = await run(f.args, { env: {}, stdout: { write: value => { stdout += value; } }, locate: async () => path.join(f.directory, 'missing-executable'),
    locateClaude: async () => assert.fail('a Codex run asked for Claude Code'), launch: (_, args, options) => spawn(path.join(f.directory, 'missing-executable'), args, options) });
  assert.notEqual(code, 0); assert.match(stdout, /failed to start .*ENOENT/);
  // No Codex outside the shim folder: nothing is launched, where a bare `codex` would find the shim again.
  stdout = '';
  assert.notEqual(await run(f.args, { env: {}, stdout: { write: value => { stdout += value; } }, locate: async () => null, launch: () => assert.fail('a bare codex was launched') }), 0);
  assert.match(stdout, /failed to start .*ENOENT/);
});

test('a command-line worker that exits before its session reports its exit code and redacted last stderr line', async t => {
  const home = os.userInfo().homedir, token = 'synthetic-token-0123456789';
  const said = `Error: login expired for ${path.join(home, '.claude')}, Authorization: Bearer ${token}`;
  const f = await fixture(t, [{ stderr: true, raw: 'Starting\n' }, { stderr: true, raw: said + '\n' }], { agent: 'claude', exitCode: 3, hold: 0 });
  const result = await f.finished;
  assert.notEqual(result.code, 0);
  const line = result.stdout.split('\n').find(text => text.includes('[dispatch] failed to start '));
  assert.match(line, /worker exited without a confirmed session \(exit 3\) · stderr: Starting \/ Error: login expired for /);
  const detail = f.events.at(-1).detail;
  assert.match(detail, /\(exit 3\) · stderr: .*login expired/);
  for (const text of [line, detail]) {
    assert.ok(!text.includes(home) && !text.includes(token), text);
    assert.match(text, /Bearer <secret>/);
  }
});

test('a thread id alone cannot confirm a start and an exiting worker still leaves a declared failure row', async t => {
  const f = await fixture(t, [codex[0]], { hold: 0 });
  const result = await f.finished;
  assert.notEqual(result.code, 0); assert.match(result.stdout, /failed to start/);
  assert.deepEqual(f.events.map(event => event.type), ['dispatch-start', 'dispatch-end']);
  assert.equal(f.events[0].unconfirmed, true); assert.equal(f.events[0].sessionId, session);
  assert.equal(f.events[1].reason, 'unconfirmed');
});

test('a worker that exits right after its records is confirmed from them; without them it still failed to start', async t => {
  // Claude's stream carries its brief as a user record: the helper reports it as the planner's input, after the start.
  for (const [agent, lines, inputs] of [['codex', codex, []], ['claude', claude.map(record => ({ record })), ['u:fixture-prompt']]]) {
    const f = await fixture(t, lines, { agent, hold: 0 }), result = await f.finished;
    assert.equal(result.code, 0, agent);
    assert.match(result.stdout, /\[dispatch\] started \S+ \w+ model .* · routing ok · pid \d+ session /, agent);
    assert.match(result.stdout, / exit 0 reason no-result · not handed back \(finish_role not called\) · out /, agent);
    assert.deepEqual(f.events.map(event => event.type), ['dispatch-start', ...inputs.map(() => 'dispatch-input'), 'dispatch-end'], agent);
    assert.deepEqual(f.events.slice(1, -1).map(event => [event.entryId, event.origin, event.id]), inputs.map(entry => [entry, 'planner', f.events[0].id]), agent);
    assert.equal(f.events[0].unconfirmed, undefined, agent); assert.equal(f.events.at(-1).reason, 'no-result', agent);
  }
  // A session file without its turn context proves no start, however quickly or cleanly the worker ends.
  const f = await fixture(t, [codex[0], { rollout: rollout[0] }], { hold: 0 }), result = await f.finished;
  assert.notEqual(result.code, 0); assert.match(result.stdout, /failed to start \S+: native_input_unknown/);
  assert.equal(f.events[0].unconfirmed, true); assert.equal(f.events[1].reason, 'unconfirmed');
});

test('detached Codex and Claude expose engine timing and decisions through the receipt and end line', async t => {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const { createRequire } = require('node:module'), { runInNewContext } = require('node:vm');
  const peer = path.join(__dirname, 'fixtures/codex-app-server.cjs'), peerSource = await fs.readFile(peer, 'utf8');
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-dispatch-timing-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const store = new DetachedRuns(cwd), brief = path.join(cwd, 'brief.md');
  await fs.writeFile(brief, 'Synthetic role task');
  const cases = [['codex', 'gpt-6.1-sol'], ['claude', 'claude-sonnet-5-5'], ['claude', 'claude-sonnet-5-5', true]];
  for (const [agent, model, structured] of cases) {
    const needsDecision = agent === 'claude';
    const answer = 'Done.\r\n\r\n## Needs decision\r\n\r\nPrivate options for the lead.';
    const roleArtifacts = await createRoleArtifacts(cwd);
    const id = randomUUID(), out = path.join(roleArtifacts.folder, 'answer.md');
    const policy = structured ? ['--permission', 'acceptEdits'] : agent === 'claude' ? ['--permission', 'plan'] : ['--read-only'];
    store.create({ id, cwd, out, roleArtifacts, createdAt: Date.now(), argv: [agent, '--role', 'review', '--title', 'Timed role',
      '--model', model, '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out, ...policy] });
    assert.equal(await runDetached(store.file(id), {
      env: { CODEX_HOME: cwd }, resolveExecutable: (_agent, args) => ({ file: 'synthetic-cli', args }),
      ...(agent === 'claude' && { labMeter: async () => true }),
      launch: (_file, args) => {
        const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, remote: true,
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        child.kill = () => {
          child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit('exit', 0); child.emit('close', 0);
        };
        if (agent === 'codex') {
          runInNewContext(peerSource, { require: createRequire(peer), setTimeout, clearTimeout, process: {
            argv: ['node', peer, 'app-server'], env: {}, cwd: () => cwd, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exit: child.kill,
          } });
        } else if (structured) {
          assert.ok(args.includes('--strict-mcp-config'));
          const configFile = args[args.indexOf('--mcp-config') + 1];
          const { command, args: serverArgs } = JSON.parse(readFileSync(configFile, 'utf8')).mcpServers.agentrix_role;
          const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_role', arguments: {
            deadEnds: [], risks: [], answer: 'Structured answer', needsDecision: [{ question: 'Private options', options: [{ label: 'A', effect: 'Continue' }], recommendation: 'A' }],
          } } };
          const reply = JSON.parse(execFileSync(command, serverArgs, { input: JSON.stringify(request) + '\n', encoding: 'utf8' }));
          assert.deepEqual(JSON.parse(reply.result.content[0].text), { saved: true, calls: 1 });
        }
        if (agent === 'claude') child.stdin.once('finish', () => queueMicrotask(() => {
          for (const record of claude) child.stdout.write(JSON.stringify(record.type === 'result' ? { ...record, result: answer } : record) + '\n');
          child.kill();
        }));
        return child;
      },
    }), 0, agent);
    const { format, version, createdAt, startedAt, confirmedAt, endedAt, settled, started, startedLine, ended, endedLine } = store.read(id);
    assert.deepEqual([format, version], ['agentrix.detached-run', 2]);
    assert.equal(startedLine, renderDispatchLine(started));
    assert.equal(endedLine, renderDispatchLine(ended));
    assert.equal(ended.needsDecision, needsDecision || null);
    assert.equal(ended.result.source, structured ? 'finish-role' : needsDecision ? 'legacy-heading' : 'final-text');
    if (structured) assert.equal(await fs.readFile(out, 'utf8'), 'Structured answer');
    assert.equal(settled, true);
    assert.ok(createdAt <= startedAt && startedAt <= confirmedAt && confirmedAt <= endedAt && endedAt <= Date.now(), agent);
    const timing = [];
    let output = '', jsonl = '';
    assert.equal(await waitDetached({ ids: [id], timeout: 0 }, {
      store, onTiming: status => timing.push(status), stdout: { write: value => { output += value; } },
    }), 0);
    const routing = { model, effort: 'high', fast: false, verdict: 'ok' };
    assert.deepEqual(timing, [{ id, startedAt, confirmedAt, endedAt, ...(needsDecision && { needsDecision }), routing }]);
    assert.equal(endedLine.includes(' · needs decision'), needsDecision);
    assert.doesNotMatch(endedLine, /Private options/);
    assert.equal(output.trimEnd().split('\n').at(-1), endedLine);
    assert.equal(await waitDetached({ ids: [id], timeout: 0 }, { store, jsonl: true, stdout: { write: value => { jsonl += value; } } }), 0);
    assert.deepEqual(JSON.parse(jsonl), ended);
    await sweepRoleArtifacts(cwd, { now: endedAt + RETENTION });
    await assert.rejects(fs.stat(roleArtifacts.folder), { code: 'ENOENT' });
  }
});

test('a role’s finish_role checks reach its signed end event as counts by result', async t => {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-dispatch-checks-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const server = await createEventServer(() => {});
  t.after(() => server.close());
  const store = new DetachedRuns(cwd), brief = path.join(cwd, 'brief.md'), bootstrap = path.join(cwd, 'boot.json');
  await fs.writeFile(brief, 'Synthetic role task');
  await fs.writeFile(bootstrap, JSON.stringify({ pipeName: server.name, projectId: 'fixture', sessionKey: 'synthetic-session' }));
  const id = randomUUID(), roleArtifacts = await createRoleArtifacts(cwd), out = path.join(roleArtifacts.folder, 'answer.md');
  store.create({ id, cwd, out, roleArtifacts, createdAt: Date.now(), argv: ['claude', '--role', '执行', '--title', 'Checks fixture',
    '--model', 'claude-sonnet-5-5', '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out, '--permission', 'acceptEdits'] });
  const ran = ['pass', 'pass', 'fail', 'skipped'].map(result => ({ command: 'node --test', result, note: '' }));
  const frames = [];
  assert.equal(await runDetached(store.file(id), {
    env: { AGENTRIX_BOOTSTRAP: bootstrap }, resolveExecutable: (_agent, args) => ({ file: 'synthetic-cli', args }),
    labMeter: async frame => { frames.push(frame); return true; },
    launch: (_file, args) => {
      const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.kill = () => { child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit('exit', 0); child.emit('close', 0); };
      const { command, args: serverArgs } = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.agentrix_role;
      const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_role', arguments: { answer: 'Done', verification: { ran, unverified: [] }, deadEnds: [], risks: [] } } };
      execFileSync(command, serverArgs, { input: JSON.stringify(request) + '\n', encoding: 'utf8' });
      child.stdin.once('finish', () => queueMicrotask(() => {
        for (const record of claude) child.stdout.write(JSON.stringify(record) + '\n');
        child.kill();
      }));
      return child;
    },
  }), 0);
  const end = frames.find(frame => frame.type === 'dispatch-end');
  assert.ok(validDispatch(end));
  assert.deepEqual(end.checks, { passed: 2, failed: 1, skipped: 1 });
  await sweepRoleArtifacts(cwd, { now: store.read(id).endedAt + RETENTION });
});

test('a clean exit without finish_role ends as no-result with the role’s scrubbed last words; a handback still ends as exit', async t => {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const { roleEndText } = require('../electron/features/agents/lead-runs.cjs');
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-dispatch-handback-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const server = await createEventServer(() => {});
  t.after(() => server.close());
  const store = new DetachedRuns(cwd), brief = path.join(cwd, 'brief.md'), bootstrap = path.join(cwd, 'boot.json');
  await fs.writeFile(brief, 'Synthetic role task');
  await fs.writeFile(bootstrap, JSON.stringify({ pipeName: server.name, projectId: 'fixture', sessionKey: 'synthetic-session' }));
  const said = 'Working on it.\nNOT_FOUND (code 404) token=sk-ant-synthetic1234567890';
  for (const handBack of [false, true]) {
    const id = randomUUID(), roleArtifacts = await createRoleArtifacts(cwd), out = path.join(roleArtifacts.folder, 'answer.md');
    store.create({ id, cwd, out, roleArtifacts, createdAt: Date.now(), argv: ['claude', '--role', '执行', '--title', 'Handback fixture',
      '--model', 'claude-sonnet-5-5', '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out, '--permission', 'acceptEdits'] });
    const frames = [];
    assert.equal(await runDetached(store.file(id), {
      env: { AGENTRIX_BOOTSTRAP: bootstrap }, resolveExecutable: (_agent, args) => ({ file: 'synthetic-cli', args }),
      labMeter: async frame => { frames.push(frame); return true; },
      launch: (_file, args) => {
        const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        child.kill = () => { child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit('exit', 0); child.emit('close', 0); };
        if (handBack) {
          const { command, args: serverArgs } = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.agentrix_role;
          const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_role', arguments: { answer: 'Done', deadEnds: [], risks: [] } } };
          execFileSync(command, serverArgs, { input: JSON.stringify(request) + '\n', encoding: 'utf8' });
        }
        child.stdin.once('finish', () => queueMicrotask(() => {
          for (const record of claude) child.stdout.write(JSON.stringify(record.type === 'result' ? { ...record, result: said } : record) + '\n');
          child.kill();
        }));
        return child;
      },
    }), 0);
    const end = frames.find(frame => frame.type === 'dispatch-end'), { ended, endedLine } = store.read(id);
    assert.ok(validDispatch(end));
    assert.equal(end.reason, handBack ? 'exit' : 'no-result');
    assert.equal(ended.reason, end.reason);
    if (handBack) {
      assert.deepEqual([end.detail, ended.detail], [undefined, undefined]);
      assert.doesNotMatch(endedLine, /not handed back/);
      assert.match(roleEndText(end), / Outcome: handed back\.$/);
    } else {
      assert.equal(end.detail, 'Working on it. / NOT_FOUND (code 404) token=<secret>');
      assert.equal(ended.detail, end.detail);
      assert.match(endedLine, /exit 0 reason no-result · not handed back \(finish_role not called\)/);
      assert.doesNotMatch(endedLine, /NOT_FOUND/);
      assert.match(roleEndText(end), /has ended \(no-result, exit 0\)\..* Outcome: not handed back \(failure\)\.$/);
    }
  }
});

test('a mention, a fenced example and a different heading do not add a decision note', async t => {
  const answer = 'Mention ## Needs decision in prose.\n\n~~~md\n## Needs decision\n~~~\n\n### Needs decision\n## Needs decision later\n';
  const records = claude.map(record => ({ record: record.type === 'result' ? { ...record, result: answer } : record }));
  const { finished, directory } = await fixture(t, records, { agent: 'claude' });
  const result = await finished;
  assert.equal(result.code, 0);
  assert.equal(await fs.readFile(path.join(directory, 'answer.md'), 'utf8'), answer);
  assert.match(result.stdout, /\[dispatch\] ended /);
  assert.doesNotMatch(result.stdout, / · needs decision/);
});

test('a failed Windows tree stop reports killed and retains artifacts without worker exit proof', { skip: process.platform !== 'win32' }, async t => {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-dispatch-tree-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const server = await createEventServer(() => {});
  t.after(() => server.close());
  const store = new DetachedRuns(cwd), brief = path.join(cwd, 'brief.md'), bootstrap = path.join(cwd, 'boot.json');
  await fs.writeFile(brief, 'Synthetic role task');
  await fs.writeFile(bootstrap, JSON.stringify({ pipeName: server.name, projectId: 'fixture', sessionKey: 'synthetic-session' }));
  for (const exited of [false, true]) {
    const id = randomUUID(), roleArtifacts = await createRoleArtifacts(cwd), out = path.join(roleArtifacts.folder, 'answer.md');
    store.create({ id, cwd, out, roleArtifacts, createdAt: Date.now(), argv: ['claude', '--role', 'review', '--title', 'Stop fixture',
      '--model', 'claude-sonnet-5-5', '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out, '--permission', 'plan'] });
    const frames = [];
    const code = await runDetached(store.file(id), {
      env: { AGENTRIX_BOOTSTRAP: bootstrap }, resolveExecutable: () => ({ file: 'synthetic-cli', args: [] }),
      labMeter: async frame => { frames.push(frame); return true; },
      stdout: { write: line => { if (line.startsWith('[dispatch] started ')) process.emit('SIGTERM'); } },
      launchTreeStop: () => {
        const killer = new EventEmitter();
        queueMicrotask(() => killer.emit('error', new Error('Synthetic access denied')));
        return killer;
      },
      launch: () => {
        const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        child.stdin.once('finish', () => child.stdout.write(JSON.stringify(claude[0]) + '\n'));
        child.kill = () => queueMicrotask(() => {
          if (exited) child.emit('exit', 143);
          child.stdout.end(); child.stderr.end(); child.emit('close', 143);
        });
        return child;
      },
    });
    assert.equal(code, 143);
    const receipt = store.read(id);
    assert.match(receipt.endedLine, /reason killed · tree stop failed: Synthetic access denied/);
    const end = frames.find(frame => frame.type === 'dispatch-end');
    assert.ok(validDispatch(end));
    assert.equal(end.reason, 'killed');
    assert.equal(end.treeStopFailure, 'Synthetic access denied');
    await sweepRoleArtifacts(cwd, { now: receipt.endedAt + RETENTION });
    assert.equal((await fs.stat(roleArtifacts.folder).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) === null, exited);
  }
});

test('a running worker is confirmed within a second of writing its turn context', async t => {
  const mark = path.join(os.tmpdir(), `agentrix-dispatch-mark-${randomUUID()}`); t.after(() => fs.rm(mark, { force: true }));
  // The session file exists early; its turn context arrives later with nothing after it, so only the helper's polling
  // (not the first read, nor a later record on stdout) can find it.
  const at = codex.findIndex(line => line.rollout?.type === 'turn_context');
  const lines = [...codex.slice(0, at), { ...codex[at], delay: 600 }, { mark }];
  const f = await fixture(t, lines, { hold: 2000 }); await f.finished;
  const start = f.events.find(event => event.type === 'dispatch-start');
  assert.equal(start.unconfirmed, undefined);
  const scale = Math.max(1, Number(process.env.AGENTRIX_TEST_TIMEOUT_SCALE) || 1);
  assert.ok(start.receivedAt - Number(await fs.readFile(mark, 'utf8')) < 1000 * scale, 'started within a second');
});

test("a session file in today's folder is found on the next read, without waiting for the shared listing", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-rollout-today-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { rolloutFiles } = require('../electron/session-files.cjs');
  await fs.mkdir(path.join(home, 'sessions'));
  // The shared listing is current (its first walk and the one after its watcher starts) before the file exists.
  for (let walk = 0; walk < 2; walk++) assert.deepEqual(await rolloutFiles(path.join(home, 'sessions')), []);
  const day = new Date(), pad = value => String(value).padStart(2, '0');
  const folder = path.join(home, 'sessions', String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, `rollout-today-${session}.jsonl`), rollout.slice(0, 4).map(record => JSON.stringify(record)).join('\n') + '\n');
  const output = new WorkerOutput('codex'), reader = new CodexRollout(home, output);
  output.record(codex[0].record);
  await reader.read();
  assert.equal(output.confirmed, true); assert.equal(output.model, 'gpt-6.1-sol');
});

test('exit or timeout emits the unconfirmed pair before still-open stdout closes', async t => {
  const { run } = require('../integration/dispatch.cjs');
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const f = await fixture(t, claude.map(record => ({ record })), { agent: 'claude' }); await f.finished;
  for (const cause of ['exit', 'timeout']) {
    f.events.length = 0;
    const child = new EventEmitter();
    Object.assign(child, { pid: 0, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.resume();
    let completed = false;
    const openAtFailure = [];
    const running = run(f.args, { env: { CODEX_HOME: path.join(f.directory, 'codex'), AGENTRIX_BOOTSTRAP: path.join(f.directory, 'bootstrap.json') },
      // A stand-in Claude Code: the injected launch below is what runs, whatever this machine has installed.
      stdout: { write() {} }, startTimeout: cause === 'timeout' ? 20 : 30000, locate: async () => null, locateClaude: async () => 'stand-in-claude',
      labMeter: f.labMeter,
      onEvent: event => { if (event.type === 'dispatch.start-failed') openAtFailure.push(!child.stdout.destroyed); },
      launch: () => {
        if (cause === 'exit') queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0); });
        return child;
      } }).then(code => { completed = true; return code; });
    try {
      await until(() => f.events.length === 2);
      assert.deepEqual(openAtFailure, [true], 'failure reports do not wait for stdout to close');
      if (cause === 'timeout') assert.equal(completed, false, 'a timeout alone is not evidence the worker exited');
      assert.deepEqual(f.events.map(event => event.type), ['dispatch-start', 'dispatch-end']);
      assert.equal(f.events[0].unconfirmed, true); assert.equal(f.events[1].reason, 'unconfirmed');
    } finally { child.emit('close', 0, null); }
    assert.equal(await running, 1);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) test(`${signal} forwards to the worker and dispatch-end reports killed`, async t => {
  const f = await fixture(t, codex.slice(0, 5), { hold: 20000 });
  await f.waitForStart();
  const { pid } = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  f.child.send(signal);
  const result = await f.finished;
  assert.notEqual(result.code, 0); assert.equal(f.events.at(-1).reason, 'killed');
  assert.equal(Object.hasOwn(f.events.at(-1), 'stoppedBy'), false);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('without bootstrap or with a stalled pipe the worker still runs and finishes promptly', async t => {
  const f = await fixture(t, codex, { bootstrap: false }), result = await f.finished;
  assert.equal(result.code, 0); assert.deepEqual(f.events, []);
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\dispatch-stall-${randomUUID()}` : path.join(os.tmpdir(), `ds-${randomUUID().slice(0, 8)}.sock`);
  const connections = new Set(), server = net.createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    socket.resume();
  });
  await new Promise(resolve => server.listen(address, resolve));
  server.unref();
  const closeStalled = () => {
    for (const socket of connections) socket.destroy();
    connections.clear();
    if (server.listening) server.close();
    if (process.platform !== 'win32') void fs.rm(address, { force: true }).catch(() => {});
  };
  t.signal.addEventListener('abort', closeStalled, { once: true });
  t.after(closeStalled);
  const { run } = require('../integration/dispatch.cjs');
  const bootstrap = path.join(f.directory, 'stalled.json');
  await fs.writeFile(bootstrap, JSON.stringify({ pipeName: address, sessionKey: 'test', projectId: 'project' }));
  // The stalled pipe is held for a minute, so a worker that waited on it could not finish within the budget, however
  // slow the runner is.
  const began = Date.now();
  try {
    const env = { ...dispatchEnvironment(), CODEX_HOME: path.join(f.directory, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap,
      DISPATCH_FIXTURE: path.join(f.directory, 'fixture.json'), DISPATCH_CAPTURE: f.capture };
    const code = await run(f.args, { env, stdout: { write: f.releaseOn }, pipeWakeTimeout: 60000,
      resolveExecutable: (_, args) => ({ file: process.execPath, args: [worker, ...args] }) });
    assert.equal(code, 0);
    assert.ok(Date.now() - began < 20000, 'the worker never awaits pipe acknowledgments');
  } finally {
    closeStalled();
  }
});

test('unreadable bootstrap fields warn once while the worker still finishes', async t => {
  for (const contents of ['{}', 'x'.repeat(256 * 1024 + 1)]) {
    const f = await fixture(t, codex, { bootstrap: false, hold: 0,
      environment: async folder => {
        const file = path.join(folder, 'invalid-bootstrap.json');
        await fs.writeFile(file, contents);
        return { AGENTRIX_BOOTSTRAP: file };
      },
      extra: ['--events', 'jsonl'],
    });
    const { code, stdout } = await f.finished;
    assert.equal(code, 0);
    const events = stdout.trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.filter(event => event.code === 'events_undelivered').map(event => event.detail), ['bootstrap_invalid']);
    assert.equal(events.find(event => event.type === 'dispatch.ended').reason, 'no-result');
  }
});

test('a failed final scope read after worker confirmation still publishes its routing and error end', async t => {
  const f = await fixture(t, codex, { hold: 0, setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES }) });
  assert.equal((await f.finished).code, 0);
  let reads = 0;
  const { run } = loadWithStubs(helper, (name, load) => {
    const original = load(name);
    if (!name.endsWith('boundaries.cjs')) return original;
    return { ...original, snapshot: (...args) => {
      if (++reads > 1) throw new Error('fixture final scope read failed');
      return original.snapshot(...args) ?? { root: args[0], status: [] };
    } };
  });
  const events = [], bootstrap = path.join(f.directory, 'bootstrap.json');
  const code = await run(f.args, {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap, CODEX_HOME: path.join(f.directory, 'codex'),
      DISPATCH_FIXTURE: path.join(f.directory, 'fixture.json'), DISPATCH_CAPTURE: f.capture },
    resolveExecutable: (_, args) => ({ file: process.execPath, args: [worker, ...args] }),
    onEvent: event => events.push(event),
  });
  assert.equal(code, 1);
  const starts = events.filter(event => event.type === 'dispatch.started');
  assert.equal(starts.length, 1);
  assert.equal(events.find(event => event.code === 'finalization_failed')?.detail, 'fixture final scope read failed');
  assert.deepEqual(events.filter(event => event.type === 'dispatch.ended').map(event => [event.exitCode, event.reason]), [[1, 'error']]);
  const binding = JSON.parse(await fs.readFile(bootstrap, 'utf8'));
  const outbox = new DispatchOutbox({ directory: dispatchDirectory(bootstrap), id: starts[0].id, ...binding });
  assert.deepEqual(outbox.pending().filter(event => event.type === 'dispatch-end').map(event => [event.exitCode, event.reason, event.verdict]), [[1, 'error', 'ok']]);
});

test('the dispatch CLI handles a rejected command with one diagnostic line', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-rejected-command-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const preload = path.join(folder, 'reject.cjs');
  await fs.writeFile(preload, `
    const load = require('node:module')._load;
    require('node:module')._load = function(filename, ...args) {
      const result = load.call(this, filename, ...args);
      return filename.endsWith('intercept.cjs') ? { ...result, intercept: async () => { throw new Error('fixture command failed'); } } : result;
    };
  `);
  const { promisify } = require('node:util');
  const run = promisify(require('node:child_process').execFile);
  await assert.rejects(run(process.execPath, ['--require', preload, helper, 'intercept'], { env: dispatchEnvironment() }), {
    code: 1, stdout: '', stderr: '[dispatch] fixture command failed\n',
  });
});

test('Claude stderr capacity reports stay visible after an opening bracket', async t => {
  const f = await fixture(t, [{ record: claude[0] }, { stderr: true, raw: '{\nmodel at capacity\n' }], { agent: 'claude', hold: 0, exitCode: 7,
    extra: ['--events', 'jsonl'] });
  const { code, stdout } = await f.finished;
  assert.equal(code, 7);
  assert.equal(stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.ended').reason, 'capacity');
});

test('a descendant holding stderr open cannot keep a confirmed role from settling', { timeout: 15000 }, async t => {
  let f;
  t.after(async () => {
    if (!f) return;
    const pid = await fs.readFile(f.capture + '.descendant', 'utf8').catch(() => '');
    if (pid) {
      try { process.kill(Number(pid), 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  });
  f = await fixture(t, claude.map(record => ({ record })), { agent: 'claude', hold: 0, holdStderr: true, extra: ['--events', 'jsonl'] });
  const { code, stdout } = await f.finished;
  assert.equal(code, 0);
  assert.match(await fs.readFile(f.capture + '.descendant', 'utf8'), /^\d+$/);
  const ended = stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.ended');
  assert.deepEqual([ended.exitCode, ended.reason], [0, 'no-result']);
});

// The planner's output is the only place it learns that Agentrix heard nothing; the worker's own run is unaffected (no event waits for the pipe).
test('a pipe that cannot be reached is said once on the worker’s output and the worker still runs', async t => {
  const gone = process.platform === 'win32' ? `agentrix-gone-${randomUUID()}` : path.join(os.tmpdir(), `agx-gone-${randomUUID().slice(0, 8)}.sock`);
  const unreachable = await fixture(t, codex, { bootstrap: false, environment: async directory => {
    const file = path.join(directory, 'unreachable.json');
    await fs.writeFile(file, JSON.stringify({ pipeName: gone, sessionKey: 'secret-for-test', projectId: 'project' }));
    return { AGENTRIX_BOOTSTRAP: file };
  } });
  const result = await unreachable.finished, notes = result.stdout.match(/^\[dispatch\] events not delivered to Agentrix \(([^)]+)\)$/gm) || [];
  assert.equal(result.code, 0, 'the worker finishes as it would with a listening Agentrix');
  assert.deepEqual(notes, ['[dispatch] events not delivered to Agentrix (ENOENT)'], 'one line for the whole run, with the errno code');
  assert.match(result.stdout, /\[dispatch\] started /, 'the run itself is reported as usual');
  const listening = await fixture(t, codex), reached = await listening.finished;
  assert.equal(reached.code, 0); assert.doesNotMatch(reached.stdout, /events not delivered/, 'a pipe that takes the events needs no note');
  assert.ok(listening.events.some(event => event.type === 'dispatch-end'));
});

test('eventSink timeout yields to the check phase so a same-tick pipe ENOENT is not misreported as timeout', async t => {
  const { EventEmitter } = require('node:events');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-outbox-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bootstrap = path.join(root, 'bootstrap.json');
  await fs.writeFile(bootstrap, JSON.stringify({ pipeName: 'agentrix-race-pipe', projectId: 'project', sessionKey: 'secret-for-test' }));
  for (const [label, emitError, expected] of [['same-tick ENOENT', true, 'ENOENT'], ['genuine timeout', false, 'timeout']]) {
    let onTimeout, socket;
    const { eventSink } = loadWithStubs(require.resolve('../integration/dispatch-outbox.cjs'), (name, local) => {
      if (name !== 'node:net') return local(name);
      return {
        ...local(name),
        connect() {
          socket = Object.assign(new EventEmitter(), {
            destroyed: false,
            setTimeout(_ms, cb) { onTimeout = cb; },
            destroy() { if (this.destroyed) return; this.destroyed = true; process.nextTick(() => this.emit('close')); },
            end() {},
          });
          return socket;
        },
      };
    });
    const notices = [], notified = Promise.withResolvers();
    const send = eventSink(bootstrap, (code, detail) => { notices.push([code, detail]); notified.resolve(); }, 2000);
    send({ type: 'dispatch-rate', id: randomUUID(), outputTokens: 1, activeMs: 10 });
    assert.equal(typeof onTimeout, 'function', label);
    onTimeout();
    if (emitError) socket.emit('error', Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));
    await notified.promise;
    assert.deepEqual(notices, [['events_undelivered', expected]], label);
  }
});

test('headers are read as reports and missing or backwards timing never invents a rate', () => {
  const output = new WorkerOutput('codex');
  for (const line of ['model: actual', 'reasoning effort: high', 'service tier: standard', `session id: ${session}`]) output.line(line);
  assert.deepEqual(output.routing(), { model: 'actual', effort: 'high', fast: false });
  output.line(JSON.stringify({ type: 'turn.completed', usage: { output_tokens: 50 } }));
  assert.equal(output.outputTokens, null); assert.equal(output.usage().totalOutputTokens, 50);
  output.line(JSON.stringify({ type: 'turn.started', timestamp: at(2) }));
  output.line(JSON.stringify({ type: 'turn.completed', timestamp: at(1), usage: { output_tokens: 50 } }));
  assert.equal(output.activeMs, null);
});

test('Codex rollout metering is exactly TokenRates, excluding tools and deduplicating counters and responses', () => {
  const output = new WorkerOutput('codex');
  const meter = new TokenRates('codex');
  for (const record of rollout) { output.rollout(record); meter.apply(record); }
  output.record({ type: 'turn.completed', usage: { output_tokens: 150 } });
  assert.equal(output.outputTokens, 150); assert.equal(output.activeMs, 4000);
  assert.equal(output.outputTokens, meter.snapshot().outputTokens); assert.equal(output.activeMs, meter.snapshot().activeMs);
});

test('a worker start runs no `codex --version`: the helper locates Codex with a probe that runs nothing', async t => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-locate-')));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const windows = process.platform === 'win32', file = path.join(folder, windows ? 'codex.exe' : 'codex');
  await fs.writeFile(file, '', { mode: 0o755 });
  const childProcess = require('node:child_process'), original = childProcess.execFile, probes = [];
  const cached = Object.keys(require.cache).filter(key => /[\\/]integration[\\/]dispatch\.cjs$|[\\/]codex-runtime[\\/]locator\.cjs$/.test(key));
  const saved = cached.map(key => [key, require.cache[key]]);
  // The locator takes execFile when it is loaded, so both modules are loaded again over a recording stand-in that runs nothing.
  childProcess.execFile = (program, args, ...rest) => {
    if (!Array.isArray(args) || !args.includes('--version')) return original(program, args, ...rest);
    probes.push([program, args]); rest.at(-1)?.(new Error('not run'), '');
  };
  for (const key of cached) delete require.cache[key];
  t.after(() => { childProcess.execFile = original; for (const key of cached) delete require.cache[key]; for (const [key, entry] of saved) require.cache[key] = entry; });
  const { locateCodex } = require('../integration/dispatch.cjs');
  const env = { PATH: folder, PATHEXT: '.EXE', HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, SystemRoot: process.env.SystemRoot };
  assert.equal(await locateCodex(env), file);
  assert.deepEqual(probes, []);
});

test('a stand-in Codex answers --version with the version alone: no capture, no fixture, no input', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-version-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const capture = path.join(folder, 'capture.json');
  const { stdout } = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, [worker, '--version'],
    { cwd: folder, env: { ...dispatchEnvironment(), DISPATCH_CAPTURE: capture, DISPATCH_FIXTURE: path.join(folder, 'missing.json') }, windowsHide: true, timeout: 20000 });
  assert.equal(stdout, 'codex-cli 0.166.0\n');
  assert.deepEqual(await fs.readdir(folder), []);
});

test('a real helper entrypoint resolves a fake executable without evaluating path or brief text', async t => {
  const f = await fixture(t); await f.finished;
  const bin = path.join(f.directory, 'fake bin (with spaces)');
  await fs.mkdir(bin);
  if (process.platform === 'win32') {
    // A global npm prefix as npm 10 and 11 lay it out (tests/fixtures/real-cli/codex-layouts.json): a shim that would
    // fail if it ran, and the nested platform package's codex.exe, an offline stand-in that runs the worker.
    const vendor = path.join(bin, 'node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin');
    await fs.mkdir(vendor, { recursive: true });
    await (await import('../scripts/gui-codex-env.mjs')).windowsCodexStandIn(vendor);
    await fs.writeFile(path.join(bin, 'codex.cmd'), '@echo off\r\nexit /b 93\r\n');
  } else {
    await fs.writeFile(path.join(bin, 'codex'), `#!${process.execPath}\nrequire(${JSON.stringify(worker)});\n`, { mode: 0o700 });
  }
  // The helper's Codex search reads the profile's install folders too: they are the fixture's, and no terminal told it a Codex.
  const profile = path.join(f.directory, 'profile');
  const env = { ...dispatchEnvironment(), CODEX_HOME: path.join(f.directory, 'codex'), DISPATCH_FIXTURE: path.join(f.directory, 'fixture.json'), DISPATCH_CAPTURE: f.capture,
    AGENTRIX_FAKE_NODE: process.execPath, AGENTRIX_GUI_CODEX_RPC: worker };
  for (const key of Object.keys(env)) if (/^(?:AGENTRIX_CODEX_EXECUTABLE|NPM_CONFIG_PREFIX|NPM_CONFIG_USERCONFIG|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|PROGRAMFILES)$/i.test(key)) delete env[key];
  Object.assign(env, { USERPROFILE: profile, HOME: profile, APPDATA: profile, LOCALAPPDATA: profile });
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH'; env[pathKey] = bin;
  const installed = path.join(f.directory, 'installed/integration/dispatch.cjs');
  await fs.mkdir(path.dirname(installed), { recursive: true });
  await fs.copyFile(helper, installed);
  await Promise.all(dispatchCompanions.map(file => fs.copyFile(path.join(path.dirname(helper), file), path.join(path.dirname(installed), file))));
  await require('../scripts/after-pack.cjs').copyDispatchRuntime(path.dirname(installed));
  const child = spawn(process.execPath, [installed, ...f.args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; child.stdout.on('data', chunk => { stdout += chunk; f.releaseOn(stdout); }); child.stderr.resume();
  const [code] = await once(child, 'close');
  assert.equal(code, 0); assert.match(stdout, /routing ok/);
  assert.deepEqual(JSON.parse(await fs.readFile(f.capture, 'utf8')).args, commandOf(argumentsOf(f.args)));
});

const gitInit = async (directory, files) => {
  for (const [file, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true }); await fs.writeFile(path.join(directory, file), text); }
  const run = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  run('init', '-q'); run('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', '-A'); run('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-qm', 'base');
};
const PROBE_FILES = '/brief.md\n/answer.md*\n/capture.json\n/fixture.json\n/runner.cjs\n/bootstrap.json\n/codex/\n';

test('N5: resumed roles preserve their allow list and read-only assignment', () => {
  const base = ['--role', 'exec', '--title', 'T', '--model', 'gpt-6.1-sol', '--effort', 'max', '--cwd', '.', '--brief', 'b.md', '--out', 'o.md'];
  const options = argumentsOf(['codex', ...base, '--allow', 'src/**', '--allow', './docs/*.md', '--ledger', 'ledger.md', '--resume', session]);
  assert.deepEqual(options.allow, ['src/**', 'docs/*.md']);
  assert.equal(options.ledger, path.resolve('ledger.md'));
  assert.deepEqual(commandOf(options), ['app-server', '--listen', 'stdio://']);
  assert.ok(!commandOf(options).includes('-C') && !commandOf(options).includes('-s'));
  assert.equal(options.readOnly, false);
  assert.equal(argumentsOf(['codex', ...base, '--resume', session, '--read-only']).readOnly, true);
  assert.equal(argumentsOf(['codex', ...base, '--resume', session, '--allow', 'src/**']).resume, session);
  assert.throws(() => argumentsOf(['codex', ...base, '--resume', 'bad id']), /session id/);
  const claude = argumentsOf(['claude', ...base, '--permission', 'plan', '--resume', session]);
  assert.deepEqual(commandOf(claude, true).slice(0, 3), ['-p', '--resume', session]);
});

test('the worker reads the ledger, the boundaries of the modules it may change, its allowed paths and how to hand back', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-brief-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await gitInit(directory, {
    'src/BOUNDARY.md': '# Boundary: Src\n\n## Owns\n- `src/**`\n\n## Interface\n\n## May import\n\n## Invariants\n- keep — why — test: `t` › "n"\n\n## Not ours\n',
    'src/a.js': '', 'other/BOUNDARY.md': '# Boundary: Other\n\n## Owns\n- `other/**`\n', 'other/b.js': '',
    'ledger.md': '# Ledger\n\n- The owner decided: amounts are in cents.\n',
  });
  const options = { cwd: directory, allow: ['src/**'], ledger: path.join(directory, 'ledger.md') };
  const text = briefOf(options, Buffer.from('Do the task.')).toString('utf8');
  assert.match(text, /# Shared context for this task[\s\S]*amounts are in cents/);
  assert.match(text, /# Module boundary: src\/BOUNDARY\.md/);
  assert.doesNotMatch(text, /Boundary: Other/, 'only the boundaries of modules the worker may change');
  assert.match(text, /# Files you may change\n\n- `src\/\*\*`\n\nChange nothing else; other changes are rejected\./);
  assert.ok(text.includes(HANDING_BACK_SECTION));
  assert.match(text, /^Hand back once your part's tests pass \(a fix's failed first\); /m);
  assert.match(text, /# Handing back\n\nCall finish_role with answer and deadEnds \(required, \[\] if none; repo-relative paths, e\.g\. src\/api\/\*\*/);
  // Findings name files; a role need not look up a line for each change, only for a defect or blocker it points at.
  assert.match(text, new RegExp('^finish_role\\.findings: only facts that affect progress, follow-up work, interfaces, data or decisions '
    + '\\(file paths; line numbers only for a defect or blocker\\); they join the shared context\\.$', 'm'));
  assert.doesNotMatch(text, /file:line/);
  const finishRoleTool = createRoleResultTools({ folder: directory, runId: randomUUID() }).list()[0];
  assert.equal(finishRoleTool.name, 'finish_role');
  assert.match(finishRoleTool.description, /progress, delegation, interface\/data changes, or decisions; omit filler, process logs, and irrelevant details/);
  assert.match(finishRoleTool.description, /Once saved, send nothing more, not even a short confirmation/);
  // The brief carries the answer rule once, in the task's language; the tool points at it instead of repeating it in English.
  assert.equal(finishRoleTool.inputSchema.properties.answer.description, 'Results for a person, written by the "Plain replies" rules of your brief.');
  assert.match(finishRoleTool.inputSchema.properties.findings.description, /Essential handoff details only.*omit trivial or unchanged notes/);
  assert.match(finishRoleTool.inputSchema.properties.findings.description, /file paths, commands; line numbers only for a defect or blocker\)/);
  assert.doesNotMatch(JSON.stringify(finishRoleTool), /file:line|for the lead \(answer/);
  assert.match(text, /# Task\n\nDo the task\.\n\n---\nHand this back with finish_role: the reply the task asks for is its answer\.$/);
  assert.match(briefOf({ cwd: directory, allow: [] }, Buffer.from('plain')).toString(), /# Plain replies[\s\S]*# Task\n\nplain$/);
  assert.equal(recordFindings(options, 'Done.\n\n## Findings for the ledger\n\n- `src/a.js:1` parses cents.\n', 'now · T'), true);
  assert.match(await fs.readFile(options.ledger, 'utf8'), /### now · T\n\n- `src\/a\.js:1` parses cents\./);
});

test('small role briefs trim context by permission and preserve the default bytes', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-small-brief-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const boundary = 'src/BOUNDARY.md';
  await fs.mkdir(path.join(cwd, 'src'));
  await fs.writeFile(path.join(cwd, boundary), '# Boundary: Source\n\nPrivate module context.\n\n## Owns\n- `src/**`\n');
  const repo = { root: cwd, files: [boundary, 'src/a.js'] };
  const team = { context: () => ['# Working now\n\nPeers.', '# Repository\n\n(clean)'] };
  const render = (options, currentTeam = team) => briefOf({ cwd, ...options }, Buffer.from('Inspect src/a.js.'), currentTeam, { repo });
  const read = { readOnly: true, allow: [] }, write = { allow: ['src/a.js'] };
  // Pin the default briefs, so a change made for small briefs does not reach them (repinned when a fix is asked for a test that failed first).
  assert.deepEqual([read, write].map(options => createHash('sha256').update(render(options).toString()).digest('hex')),
    ['d2162c8f30e4b43311b2da6e9ec4cdcc1be1788b99e58fafc182a23f68284234', '2a10d090d2caf85a9d72e8e74b2300727609a373733c6ff21026df96560571ed']);

  // A reviewer's own long script kept a whole round waiting.
  const limit = /Limit each command running your own script to 60 seconds\./;
  assert.match(render({ ...read, role: '审查' }).toString(), limit);
  assert.doesNotMatch(render(read).toString() + render(write).toString(), limit);
  // The one who checks others' runs blocks every breach of the owner's words.
  const checking = /^- Checking runs: a breach of the owner's words blocks, however rare\. Rerun no passed test; no style advice\.$/m;
  for (const agent of ['claude', 'codex', 'agy']) {
    const check = briefOf({ cwd, agent, ...(agent === 'claude' ? { permission: 'dontAsk' } : { readOnly: true }), allow: [], role: '审查' }, Buffer.from('x'), { context: () => [] }, { env: {} }).toString();
    assert.match(check, checking);
    assert.ok([...check].length < 3400, `${agent}: a check's brief keeps the regular limit (${[...check].length})`);
  }
  for (const options of [read, write, { ...read, role: '审查', toOwner: true }, { ...read, role: '审查', small: true }]) assert.doesNotMatch(render(options).toString(), checking);
  // A check that stops to ask settles nothing, so every review is told one thing only; the others still stop and ask.
  for (const part of [{}, { small: true }, { toOwner: true }]) {
    const review = render({ ...read, ...part, role: '审查' }).toString();
    assert.match(review, /^- Verify claims yourself\. What the spec leaves open: findings, not needsDecision\.$/m);
    assert.doesNotMatch(review, /hand back needsDecision/);
    for (const options of [{ ...read, ...part }, { ...write, ...part }, { ...write, ...part, role: '审查' }]) assert.match(render(options).toString(), verifyRule);
  }

  const readOnlyTeam = { context: () => assert.fail('small lookups should not gather team context') };
  const lookup = render({ ...read, small: true }, readOnlyTeam).toString();
  assert.doesNotMatch(lookup, /# (?:Project memory|Working now|Repository|Module boundary)/);
  assert.match(lookup, /# Files you may change\n\nNone\./);
  assert.match(lookup, /read-only: do not change, create, or delete project files\. You may use the system temp directory for temporary files\. Clean them up afterward\./);
  assert.equal(render({ permission: 'plan', allow: [], small: true }, readOnlyTeam).toString(), lookup);
  // A small brief keeps the handback rule and leaves the lead's findings note to finish_role's schema.
  assert.match(render({ ...read, small: true }, null).toString(), /^Call finish_role with answer and deadEnds \(required, \[\] if none\)\./m);
  assert.doesNotMatch(lookup, /finish_role\.findings|Skip a named skill|Take the smaller option/);

  const edit = render({ ...write, small: true }).toString();
  assert.doesNotMatch(edit, /# Project memory|Private module context/);
  assert.match(edit, /# Working now\n\nPeers\.\n\n# Repository\n\n\(clean\)/);
  assert.match(edit, /# Module boundary: src\/BOUNDARY\.md\n\nRead this file from the repository root before editing\./);
  assert.match(edit, /# Files you may change\n\n- `src\/a\.js`\n\nChange nothing else; other changes are rejected\./);
  for (const text of [lookup, edit]) assert.match(text, /# Standing rules[\s\S]*# Handing back\n\nCall finish_role[\s\S]*# Task\n\nInspect src\/a\.js\.\n\n---\nHand this back with finish_role: the reply the task asks for is its answer\.$/);
  assert.match(edit, /^- Code standard: this project has none\.$/m, 'a small edit keeps the code standard');
});

test('standing rules inline bounded standards for normal briefs and keep references for small or oversized briefs', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-standing-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const section = options => /# Standing rules\n[\s\S]*?(?=\n\n# (?:Handing back|Plain replies))/
    .exec(briefOf({ cwd: directory, allow: [], ...options }, Buffer.from('任务。')).toString())[0];
  const scoped = section({ allow: ['src/**'] });
  for (const small of [false, true]) {
    const codex = section({ agent: 'codex', readOnly: true, small });
    const claude = section({ agent: 'claude', permission: 'plan', small });
    for (const text of [codex, claude]) {
      assert.match(text, /^Unless the task says otherwise:$/m);
      assert.match(text, new RegExp('^- Never commit, push, run git reset --hard, change files outside the project '
        + '\\(system temp and caches aside; never move them into it\\), stop processes by name \\(only your own, by PID\\), or start another worker or agent\\.$', 'm'));
      assert.match(text, roomReplyRule);
      assert.match(text, verifyRule);
      assert.match(text, /Scope, UI or behavior changes and irreversible actions are decisions; record refusals in needsApproval and never work around them\./);
      assert.match(text, /^- Code and comments follow the project\.$/m);
      // A small brief drops what guides a wider task; the account line goes with it.
      assert.equal(/^- Take the smaller option, note the other; add nothing unasked\. /m.test(text), !small);
      assert.equal(/^- Skip a named skill only if it is neither installed nor in the repository's skills\/ folder\.$/m.test(text), !small);
      assert.equal(/^- Run commands with the orchestrator's account and network\. Run only the tests the task touches, never the whole suite\.$/m.test(text), !small);
      if (small) assert.match(text, /^- Run only the tests the task touches\.$/m);
      // How to hand back and which tools hold memory are said elsewhere, and only where they apply.
      assert.doesNotMatch(text, /finish_role;|check_result|short confirmation/);
      // A role that writes no code is not sent after a standard this project does not have.
      assert.doesNotMatch(text, /Code standard|code-standard/);
    }
    assert.match(claude, /do not change, create, or delete project files/);
    assert.match(claude, /Read-only tool permissions do not sandbox shell commands/);
    // ExitPlanMode is denied at the tool layer for every role, so no brief needs to forbid it.
    for (const text of [claude, codex]) assert.doesNotMatch(text, /ExitPlanMode/);
  }
  // The helper looked where the project is, so a role without a code-standard file is told so and does not search for one.
  assert.match(scoped, /^- Code standard: this project has none\.$/m);
  assert.doesNotMatch(scoped, /^- Scope:/m, 'the brief lists the paths under "Files you may change" instead');
  for (const readOnly of [section({ readOnly: true }), section({ permission: 'plan' })]) {
    assert.match(readOnly, /read-only: do not change, create, or delete project files\. You may use the system temp directory for temporary files\. Clean them up afterward\./);
    assert.doesNotMatch(readOnly, /Files you may change/);
  }
  assert.doesNotMatch(section({ lab: true }), /orchestrator's account/);
  assert.match(section({ lab: true }), /^- Run only the tests the task touches, never the whole suite\.$/m);
  const writableClaude = section({ agent: 'claude', permission: 'acceptEdits' });
  assert.match(writableClaude, /Scope: Change only what the task needs\./);
  assert.match(writableClaude, /^- Never commit, push, run git reset --hard/m);
  const base = '.claude/skills/code-standard/SKILL.md', extension = 'skills/code-standard-team/SKILL.md';
  const files = [base, extension, 'skills/other/SKILL.md'];
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), `---\nname: fixture\n---\n# ${path.basename(path.dirname(file))} rules\n`);
  }
  await fs.mkdir(path.join(directory, '.claude/skills/code-standard-empty'), { recursive: true });
  const named = section({ allow: ['src/**'] });
  assert.match(named, /# Code standards\n\n# code-standard rules\n\n# code-standard-team rules/);
  assert.doesNotMatch(named, /other rules|code-standard-empty|session was given|name: fixture/);
  assert.ok(Buffer.byteLength(named) < 8 * 1024 + 1400);
  const references = /read `\.claude\/skills\/code-standard\/SKILL\.md` and `skills\/code-standard-team\/SKILL\.md` and follow them/;
  assert.match(section({ small: true }), references);
  await fs.appendFile(path.join(directory, 'skills/code-standard-team/SKILL.md'), '汉'.repeat(3000));
  const oversized = section({ allow: ['src/**'] });
  assert.match(oversized, references);
  assert.doesNotMatch(oversized, /# Code standards|汉/);
  const referenceBytes = Buffer.byteLength(oversized);
  assert.ok(referenceBytes < 1600, `the reference section stays short (${referenceBytes})`);
  await fs.unlink(path.join(directory, extension));
  const codex = '.codex/skills/code-standard/SKILL.md';
  await fs.mkdir(path.dirname(path.join(directory, codex)), { recursive: true });
  await fs.rename(path.join(directory, base), path.join(directory, codex));
  assert.match(section({ allow: ['src/**'] }), /# Code standards\n\n# code-standard rules/);
  assert.ok(section({ small: true }).includes(codex));
});

test('a read-only Claude headless role disables writing tools and detects tracked and new writes without allow globs', async t => {
  const lines = [{ record: { type: 'system', subtype: 'init', session_id: 'read-only-session', model: 'claude-sonnet-5-5' } },
    { write: 'src/a.js', text: 'changed' }, { write: 'src/new.js', text: 'created' }];
  const f = await fixture(t, lines, { agent: 'claude', isolated: true, hold: 0,
    setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES, 'src/a.js': 'original' }) });
  const result = await f.finished;
  const { args } = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  const value = flag => args[args.indexOf(flag) + 1];
  assert.equal(value('--permission-mode'), 'dontAsk');
  const shell = process.platform === 'win32' ? ',PowerShell' : '';
  assert.equal(value('--tools'), 'Read,Glob,Grep,LS,Bash' + shell);
  assert.equal(value('--allowedTools'), ['Read,Glob,Grep,LS,Bash' + shell, ...expectedRoleTools.map(name => 'mcp__agentrix_role__' + name)].join(','));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(value('--disallowedTools').split(',').includes('Bash(git commit *)'));
  assert.ok(value('--disallowedTools').split(',').includes('Write'));
  assert.match(result.stdout, /reason no-result · files changed during run: 2 \(author unknown\)/);
  const end = f.events.find(event => event.type === 'dispatch-end');
  assert.equal(end.reason, 'no-result');
  assert.equal(end.filesChangedCount, 2);
  assert.deepEqual(end.filesChanged, ['src/a.js', 'src/new.js']);
  assert.equal(end.outOfScope, undefined);
  assert.equal(await fs.readFile(path.join(f.directory, 'src/a.js'), 'utf8'), 'changed');
  assert.equal(await fs.readFile(path.join(f.directory, 'src/new.js'), 'utf8'), 'created');
});

test('a shared checkout reports unattributed edits and the worker findings still reach the ledger', async t => {
  const answer = 'Done.\n\n## Findings for the ledger\n\n- Shortcut taken through other/b.js.\n';
  const lines = [...codex, { write: 'src/a.js', text: 'allowed change' }, { write: 'other/b.js', text: 'outside change' }, { write: 'answer.md', text: answer }];
  const { finished, events, directory } = await fixture(t, lines, {
    extra: ['--allow', 'src/**', '--ledger', 'ledger.md'],
    setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES, 'src/a.js': '', 'other/b.js': '', 'ledger.md': '# Ledger\n' }),
  });
  const { stdout } = await finished;
  assert.match(stdout, /reason no-result · files changed during run: 2 \(author unknown\) · not handed back \(finish_role not called\) · out /);
  const end = events.find(event => event.type === 'dispatch-end');
  assert.equal(end.reason, 'no-result');
  assert.deepEqual(end.filesChanged, ['other/b.js', 'src/a.js']);
  assert.equal(end.outOfScope, undefined);
  assert.match(await fs.readFile(path.join(directory, 'ledger.md'), 'utf8'), /Exact dispatch task[\s\S]*Shortcut taken through other\/b\.js/);
});

test('a shared checkout reports in-scope edits without assigning their author', async t => {
  const { finished } = await fixture(t, [...codex, { write: 'src/a.js', text: 'allowed change' }], {
    extra: ['--allow', 'src/**'], setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES, 'src/a.js': '' }),
  });
  assert.match((await finished).stdout, /reason no-result · files changed during run: 1 \(author unknown\) · not handed back \(finish_role not called\) · out /);
});

test('the end line counts what a writing role changed and added from the tree, and flags a small task over 3 files and unnamed new files', async t => {
  const lines = [...codex, ...['src/a.js', 'src/new.js', 'src/extra.js', 'docs/x.md'].map(file => ({ write: file, text: 'edit' }))];
  const { finished } = await fixture(t, lines, { extra: ['--small', '--allow', 'src/a.js', '--allow', 'src/new.js'],
    setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES, 'src/a.js': '' }) });
  assert.match((await finished).stdout, new RegExp(' · changed 4, added 3 \\(docs/x\\.md, src/extra\\.js, src/new\\.js\\), deleted 0'
    + ' · CHECK: small task changed 4 files \\(limit 3\\) · CHECK: new files not named in allow: docs/x\\.md, src/extra\\.js\\n'));
});

test('the change audit names at most 10 new files and counts deleted ones', () => {
  const { dispatchEvent } = require('../integration/dispatch.cjs');
  const added = Array.from({ length: 10 }, (_, i) => `n${i}.js`);
  const event = dispatchEvent('ended', 'fixture', { agent: 'codex', model: 'm', effort: null, fast: null, exitCode: 0, reason: 'exit', rate: null,
    scope: { state: 'off', count: 0, files: [] }, refused: { count: 0 }, needsDecision: null, result: { source: 'finish-role', out: 'o.md' },
    routing: null, audit: { changed: 13, added, addedCount: 12, deleted: 1, unnamed: added, unnamedCount: 12 } });
  assert.match(renderDispatchLine(event),
    / · changed 13, added 12 \(n0\.js, [^)]*, n9\.js and 2 more\), deleted 1 · CHECK: new files not named in allow: n0\.js, .*, n9\.js and 2 more$/);
});

test('dispatch keeps in-scope skill edits on successful and failed runs', async t => {
  for (const exitCode of [0, 9]) {
    const f = await fixture(t, [...codex, { write: 'skills/sample/SKILL.md', text: 'Worker edit.' }], {
      exitCode, extra: ['--allow', 'skills/**'], isolated: true,
      setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES, 'skills/sample/SKILL.md': 'Pre-run contents.' }),
    });
    const result = await f.finished;
    assert.equal(result.code, exitCode === 0 ? 0 : 1);
    assert.match(result.stdout, /scope ok/);
    assert.equal(await fs.readFile(path.join(f.directory, 'skills/sample/SKILL.md'), 'utf8'), 'Worker edit.');
  }
});

test('WorkerOutput tracks effective modelSource and renderDispatchStart formats observed, configured and pending starts', () => {
  const { workerOf } = require('../electron/features/cli-adapters/workers.cjs');
  const declared = { model: 'gemini-4-neon', effort: 'high', fast: false };
  const output = new WorkerOutput('agy');
  assert.equal(output.effective, null);
  assert.equal(output.modelSource(), 'pending');
  output.nativeRouting({ effective: declared, observed: { model: null, effort: null, fast: null } });
  assert.deepEqual(output.effective, declared);
  assert.deepEqual(output.routing(), { model: 'unreported', effort: null, fast: null });
  assert.equal(output.modelSource(), 'configured');
  assert.equal(workerOf('agy').routingVerdict(output, declared), 'unverified');
  output.nativeRouting({ effective: declared, observed: { model: 'gemini-4-neon', effort: 'high', fast: null } });
  assert.equal(output.modelSource(), 'observed');
  assert.equal(workerOf('agy').routingVerdict(output, declared), 'ok');

  const base = { agent: 'agy', model: 'unreported', effort: null, fast: null, pid: 'broker', session: 'sess-1' };
  assert.equal(renderDispatchStart({
    ...base, model: 'gemini-4-neon', effort: 'high', modelSource: 'observed',
    routing: { verdict: 'ok', unverified: ['fast'], fallback: false },
  }), 'agy model gemini-4-neon effort high fast unreported · routing ok (fast unverified) · pid broker session sess-1');
  assert.equal(renderDispatchStart({
    ...base, modelSource: 'configured', effective: declared,
    routing: { verdict: 'unverified', unverified: ['model', 'effort', 'fast'], fallback: false, declared },
  }), 'agy model gemini-4-neon (configured, awaiting response) effort high fast off · routing unverified (model, effort, fast) · pid broker session sess-1');
  assert.equal(renderDispatchStart({
    ...base, modelSource: 'configured', effective: { model: 'gemini-3.8-flash', effort: 'low', fast: false },
    routing: { verdict: 'unverified', unverified: ['model', 'effort', 'fast'], fallback: false, declared },
  }), 'agy model gemini-3.8-flash (configured, awaiting response) effort low fast off'
    + ' · routing MISMATCH (declared gemini-4-neon high fast off) (model, effort, fast unverified) · pid broker session sess-1');
  assert.equal(renderDispatchStart({
    ...base, agent: 'codex', modelSource: 'pending',
    routing: { verdict: 'unverified', unverified: ['model', 'effort', 'fast'], fallback: false, declared: { model: 'gpt-6.1-sol', effort: 'max', fast: true } },
  }), 'codex model gpt-6.1-sol (requested, awaiting first reply) effort unreported fast unreported · routing unverified (model, effort, fast) · pid broker session sess-1');
  assert.equal(renderDispatchStart({
    ...base, agent: 'claude', effort: 'high', fast: false,
    routing: { verdict: 'unverified', unverified: ['model'], fallback: false },
  }), 'claude model unreported effort high fast off · routing unverified (model) · pid broker session sess-1');
  assert.ok(Object.hasOwn(runtimeFiles(), 'features/agents/dispatch-scope.cjs'));
});

test('observed-routing broker worker reports configured model without verifying it and flags configured mismatches immediately', async t => {
  const syncFs = require('node:fs');
  const folder = syncFs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-configured-'));
  t.after(() => syncFs.rmSync(folder, { recursive: true, force: true }));
  const brief = path.join(folder, 'brief.md'), out = path.join(folder, 'answer.md'), bootstrap = path.join(folder, 'bootstrap.json');
  syncFs.writeFileSync(brief, 'Synthetic agy brief');
  syncFs.writeFileSync(bootstrap, JSON.stringify({ pipeName: 'not-connected', controlAddress: 'synthetic-control',
    controlCapability: 'synthetic-cap', projectId: 'synthetic-project', sessionKey: 'synthetic-key' }));

  const runCase = async effective => {
    const stream = [];
    let stdout = '';
    const loaded = loadWithStubs(helper, (name, local) => {
      name = name.replaceAll('\\', '/');
      if (name.endsWith('features/team/team.cjs')) return { ...local(name), projectTeam: () => null };
      if (name.endsWith('features/agents/dispatch-control.cjs')) {
        return { connectDispatchControl: async ({ onEvent }) => ({
          close() {},
          request: async method => {
            if (method === 'agy-acp.run') {
              onEvent({ type: 'routing.updated', providerSessionId: session,
                payload: { declared: { model: 'gemini-4-neon', effort: 'high', fast: false }, effective, observed: { model: null, effort: null, fast: null } } });
              onEvent({ type: 'turn.started', providerSessionId: session, turnId: 't1', payload: { clientMessageId: 'c1' } });
              onEvent({ type: 'item.upsert', providerSessionId: session, turnId: 't1',
                payload: { kind: 'agent-message', status: 'completed', content: { text: 'Done.' } } });
              onEvent({ type: 'turn.completed', providerSessionId: session, turnId: 't1', payload: { status: 'completed' } });
              return { status: 'completed' };
            }
            return { status: 'completed' };
          },
        }) };
      }
      return local(name);
    });
    const code = await loaded.run(['agy', '--role', 'exec', '--title', 'Configured model check', '--model', 'gemini-4-neon', '--effort', 'high',
      '--cwd', folder, '--brief', brief, '--out', out], {
      env: { PATH: '', AGENTRIX_BOOTSTRAP: bootstrap },
      onEvent: event => stream.push(event),
      stdout: { write: chunk => { stdout += chunk; } },
    });
    const signed = await savedFrames(bootstrap, stream.find(event => event.type === 'dispatch.started')?.id);
    return { code, signed, stream, stdout };
  };

  const matching = await runCase({ model: 'gemini-4-neon', effort: 'high', fast: false });
  assert.equal(matching.code, 0, matching.stdout);
  const matchStarted = matching.stream.find(event => event.type === 'dispatch.started');
  assert.equal(matchStarted.model, 'unreported');
  assert.equal(matchStarted.modelSource, 'configured');
  assert.deepEqual(matchStarted.effective, { model: 'gemini-4-neon', effort: 'high', fast: false });
  assert.equal(matchStarted.routing.verdict, 'unverified');
  assert.match(matching.stdout, /agy model gemini-4-neon \(configured, awaiting response\) effort high fast off · routing unverified \(model, effort, fast\)/);
  assert.equal(matching.signed.find(event => event.type === 'dispatch-start').model, 'unreported');
  assert.equal(matching.signed.find(event => event.type === 'dispatch-end').verdict, 'unverified');

  const mismatched = await runCase({ model: 'gemini-3.8-flash', effort: 'low', fast: false });
  assert.equal(mismatched.code, 0, mismatched.stdout);
  const mismatchStarted = mismatched.stream.find(event => event.type === 'dispatch.started');
  assert.equal(mismatchStarted.model, 'unreported');
  assert.equal(mismatchStarted.modelSource, 'configured');
  assert.equal(mismatchStarted.routing.verdict, 'mismatch');
  assert.deepEqual(mismatchStarted.routing.declared, { model: 'gemini-4-neon', effort: 'high', fast: false });
  assert.match(mismatched.stdout,
    /agy model gemini-3\.8-flash \(configured, awaiting response\) effort low fast off · routing MISMATCH \(declared gemini-4-neon high fast off\) \(model, effort, fast unverified\)/);
  assert.equal(mismatched.signed.find(event => event.type === 'dispatch-start').model, 'unreported');
  assert.equal(mismatched.signed.find(event => event.type === 'dispatch-end').verdict, 'mismatch');
});

test('stop control reason records stoppedBy on dispatch-end and dispatch.ended while unattributed stops omit it', async t => {
  const { projectTeam } = require('../electron/features/team/team.cjs');
  for (const [reason, expected] of [['lead', 'lead'], ['owner', 'owner'], ['manual', undefined]]) {
    const f = await fixture(t, codex.slice(0, 5), {
      hold: 20000, extra: ['--events', 'jsonl'],
      setup: directory => gitInit(directory, { '.gitignore': PROBE_FILES }),
    });
    const { id: runId } = await f.waitForStart();
    const team = projectTeam(f.directory);
    await team.queueControl(runId, { id: randomUUID(), type: 'stop', at: Date.now(), reason, noResume: true });
    const result = await f.finished;
    const signedEnd = f.events.find(event => event.type === 'dispatch-end');
    const jsonlEnd = result.stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.ended');
    assert.equal(signedEnd.reason, 'killed', reason);
    assert.equal(jsonlEnd.reason, 'killed', reason);
    assert.equal(validDispatch(signedEnd), true, reason);
    if (expected) {
      assert.equal(signedEnd.stoppedBy, expected, reason);
      assert.equal(jsonlEnd.stoppedBy, expected, reason);
    } else {
      assert.equal(Object.hasOwn(signedEnd, 'stoppedBy'), false, reason);
      assert.equal(Object.hasOwn(jsonlEnd, 'stoppedBy'), false, reason);
    }
  }
});

test('dispatch-start and dispatch.started include taskId when known and omit it otherwise', async t => {
  // Project memory admits the task, and only a role outside the Lab opens it: Claude Code runs only in the Lab, so Codex.
  const admitted = await fixture(t, codex, { hold: 0, extra: ['--events', 'jsonl'] });
  const admittedResult = await admitted.finished;
  assert.equal(admittedResult.code, 0, admittedResult.stdout);
  const admittedSigned = admitted.events.find(event => event.type === 'dispatch-start');
  const admittedJsonl = admittedResult.stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.started');
  assert.match(admittedSigned.taskId, /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
  assert.equal(admittedJsonl.taskId, admittedSigned.taskId);
  assert.equal(validDispatch(admittedSigned), true);

  const taskId = randomUUID();
  const explicit = await fixture(t, claude.map(record => ({ record })), {
    agent: 'claude', hold: 0, lab: true, bootstrap: false, extra: ['--task-id', taskId, '--events', 'jsonl'],
  });
  const explicitResult = await explicit.finished;
  assert.equal(explicitResult.code, 0, explicitResult.stdout);
  const explicitSigned = explicit.events.find(event => event.type === 'dispatch-start');
  const explicitJsonl = explicitResult.stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.started');
  assert.equal(explicitSigned.taskId, taskId);
  assert.equal(explicitJsonl.taskId, taskId);
  assert.equal(validDispatch(explicitSigned), true);

  const absent = await fixture(t, claude.map(record => ({ record })), {
    agent: 'claude', hold: 0, lab: true, bootstrap: false, extra: ['--events', 'jsonl'],
  });
  const absentResult = await absent.finished;
  assert.equal(absentResult.code, 0, absentResult.stdout);
  assert.equal(Object.hasOwn(absent.events.find(event => event.type === 'dispatch-start'), 'taskId'), false);
  assert.equal(Object.hasOwn(absentResult.stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'dispatch.started'), 'taskId'), false);
});

test('worker propagates structured failure codes on disconnect, error and abnormal interruption while explicit stop stays clean', async () => {
  const { registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
  const adapter = { manifest: { id: 'agy' }, worker: { brokerMethod: 'agy-acp.run' },
    notes: { startup: () => ({ config: {} }) }, roleTools: { config: () => ({}) } };
  async function runCase(drive) {
    let handler, onControl, emitEvent;
    const sent = Promise.withResolvers();
    registerAgyWorker({
      control: { onRequest(_name, fn) { handler = fn; } }, adapterOf: () => adapter, adapterOfModel: () => adapter,
      runtimeOf: async () => ({ create: (_spec, emit) => { emitEvent = emit; return { async start() {}, async send() { sent.resolve(); return { status: 'delivered' }; }, async close() {} }; } }),
    });
    const runRecord = { runId: randomUUID(), projectId: 'pane', cwd: os.tmpdir(), allow: [], readOnly: true, local: true, agent: 'agy' };
    const stream = { supportsFinish: true, emit() {}, onControl(fn) { onControl = fn; return () => {}; } };
    const task = handler(runRecord, { prompt: 'work', model: 'gemini-3.8-flash', effort: 'low' }, stream);
    await sent.promise;
    await drive({ emit: emitEvent, control: onControl });
    return task;
  }
  assert.deepEqual(await runCase(({ emit }) => {
    emit({ type: 'turn.started', payload: {} });
    emit({ type: 'session.state', payload: { state: 'disconnected', reason: 'rpc_timeout' } });
  }), { status: 'failed', reason: 'rpc_timeout', detail: 'rpc_timeout' });
  assert.deepEqual(await runCase(async ({ emit, control }) => {
    emit({ type: 'turn.started', payload: {} });
    emit({ type: 'error', payload: { code: 'rate_limited', message: '429' } });
    emit({ type: 'turn.completed', payload: { status: 'failed', terminalReason: 'error_during_execution', error: 'error_during_execution' } });
    emit({ type: 'session.state', payload: { state: 'idle' } });
    await control({ type: 'finish' });
  }), { status: 'failed', reason: 'rate_limited', detail: 'rate_limited' });
  assert.deepEqual(await runCase(({ emit }) => {
    emit({ type: 'session.state', payload: { state: 'disconnected', reason: null } });
  }), { status: 'failed', reason: 'disconnected', detail: 'disconnected' });
  assert.deepEqual(await runCase(({ control }) => control({ type: 'stop' })), { status: 'interrupted' });
});

test('dispatch preserves failure detail on broker error, disconnect and abnormal interruption without mislabeling killed, and renders stoppedBy', async t => {
  const { run, endReason } = require('../integration/dispatch.cjs');
  const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
  const baseEnd = { unconfirmed: false, stopped: false, spawnError: false, capacity: false, killedBy: 'SIGTERM', failed: false, code: 1, outOfScope: false, refused: false, hasResult: false };
  assert.equal(endReason(baseEnd), 'error');
  assert.equal(endReason({ ...baseEnd, stopped: true }), 'killed');

  const endBase = { type: 'dispatch.ended', id: randomUUID(), agent: 'agy', model: 'gemini-3.8-flash', effort: 'low', fast: false,
    exitCode: 1, reason: 'killed', rate: null, scope: { state: 'off', count: 0, files: [] }, refused: { count: 0 }, stops: 1, result: { source: 'final-text', out: 'out.md' } };
  assert.match(renderDispatchLine({ ...endBase, stoppedBy: 'lead' }), /lead stopped 1/);
  assert.match(renderDispatchLine({ ...endBase, stoppedBy: 'owner' }), /owner stopped 1/);
  assert.match(renderDispatchLine({ ...endBase, stoppedBy: 'connection' }), /connection stopped 1/);

  const cases = [
    ['rpc_timeout', (_run, _p, stream) => {
      stream.emit({ type: 'turn.started', turnId: 't1', providerSessionId: session, payload: {} });
      stream.emit({ type: 'session.state', providerSessionId: session, payload: { state: 'disconnected', reason: 'rpc_timeout' } });
      return { status: 'failed', reason: 'rpc_timeout', detail: 'rpc_timeout' };
    }, 'rpc_timeout'],
    ['rate_limited', (_run, _p, stream) => {
      stream.emit({ type: 'turn.started', turnId: 't1', providerSessionId: session, payload: {} });
      stream.emit({ type: 'error', providerSessionId: session, payload: { code: 'rate_limited', message: 'rate limited' } });
      stream.emit({ type: 'turn.completed', turnId: 't1', providerSessionId: session, payload: { status: 'failed', terminalReason: 'rate_limited', error: 'rate_limited' } });
      return { status: 'failed', reason: 'rate_limited', detail: 'rate_limited' };
    }, 'rate_limited'],
    ['abnormal_interrupted', (_run, _p, stream) => {
      stream.emit({ type: 'turn.started', turnId: 't1', providerSessionId: session, payload: {} });
      stream.emit({ type: 'turn.completed', turnId: 't1', providerSessionId: session, payload: { status: 'interrupted', terminalReason: 'cancelled', error: null } });
      return { status: 'interrupted' };
    }, 'The provider interrupted the turn without a stop request.'],
    ['broker_catch', (_run, _p, stream) => {
      stream.emit({ type: 'turn.started', turnId: 't1', providerSessionId: session, payload: {} });
      throw new Error('broker exploded');
    }, 'broker exploded'],
  ];
  for (const [label, handler, expectedDetail] of cases) {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `agx-fail-${label}-`)));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const runtimeDir = path.join(dir, 'rt'), brief = path.join(dir, 'brief.md'), out = path.join(dir, 'out.md');
    await fs.mkdir(runtimeDir, { mode: 0o700 });
    await fs.writeFile(brief, 'Do work.', { mode: 0o600 });
    const control = createDispatchControl({ resolveRun: req => ({ run: { ...req, local: true } }) });
    t.after(() => control.close());
    control.onRequest('agy-acp.run', handler);
    const { address } = await control.listen();
    const bootstrap = path.join(runtimeDir, 'pane.json');
    const info = { pipeName: `agx-unused-${randomUUID()}`, controlAddress: address, controlCapability: 'cap', sessionKey: 'key', projectId: 'pane' };
    await fs.writeFile(bootstrap, JSON.stringify(info), { mode: 0o600 });
    const events = [];
    const code = await run(['agy', '--role', 'exec', '--read-only', '--title', label, '--model', 'gemini-3.8-flash', '--effort', 'low', '--cwd', dir, '--brief', brief, '--out', out], {
      env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap }, stdout: null, onEvent: event => events.push(event),
      resolveExecutable: () => assert.fail('broker run must not launch a CLI'),
    });
    assert.equal(code, 1, label);
    const endedEvent = events.find(event => event.type === 'dispatch.ended');
    assert.equal(endedEvent.reason, 'error', label);
    assert.equal(endedEvent.detail, expectedDetail, label);
    assert.equal(Object.hasOwn(endedEvent, 'stoppedBy'), false, label);
    const signedEnd = new DispatchOutbox({ directory: dispatchDirectory(bootstrap), id: endedEvent.id, projectId: 'pane', sessionKey: 'key' }).pending().find(frame => frame.type === 'dispatch-end');
    assert.equal(validDispatch(signedEnd), true, label);
    assert.equal(signedEnd.reason, 'error', label);
    assert.equal(signedEnd.detail, expectedDetail, label);
    assert.equal(Object.hasOwn(signedEnd, 'stoppedBy'), false, label);
  }
});

test('dispatch reads role cards up to 256 KiB and shortens cards that would push a prompt past 262,144 characters with the full-text path', async t => {
  const { argumentsOf, briefSections } = require('../integration/dispatch.cjs');
  const { roleDefinitionText, roleCardKey } = require('../electron/features/agents/role-definition.cjs');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agx-card-limit-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cardDir = path.join(dir, 'cards');
  await fs.mkdir(cardDir, { mode: 0o700 });
  const bigDesc = 'Long detailed instructions. '.repeat(8800); // ~246 KiB ASCII role card
  const cardText = roleDefinitionText({ name: 'Big Role', definition: { description: bigDesc, access: 'scoped' } });
  assert.ok(Buffer.byteLength(cardText) > 200 * 1024 && Buffer.byteLength(cardText) <= 256 * 1024);
  const key = roleCardKey(cardText), cardFile = path.join(cardDir, key + '.md');
  await fs.writeFile(cardFile, cardText, { mode: 0o600 });

  const opts = argumentsOf(['claude', '--seat', 'x-big', '--role', 'exec', '--permission', 'acceptEdits', '--title', 'Big',
    '--cwd', dir, '--allow', 'src/**', '--out', 'out.md', '--brief', 'brief.md'], {},
  { orchestrator: { roleDir: cardDir }, 'x-big': { model: 'sonnet', effort: 'high', access: 'scoped', card: key, fresh: false } });
  assert.equal(opts.roleCard, cardText);
  assert.equal(opts.roleCardPath, cardFile);

  // A short task fits with the full card untouched.
  const fits = briefSections(opts, Buffer.from('Short task.'), null, {});
  assert.ok(fits.prefix.includes(cardText));
  assert.ok(fits.prefix.length + 2 + fits.body.toString('utf8').length <= 262144);

  // A task that pushes the combined prompt over 262,144 chars shortens the card in place and gives its full-text path.
  const pushed = briefSections(opts, Buffer.from('T'.repeat(30000)), null, {});
  assert.ok(pushed.prefix.length + 2 + pushed.body.toString('utf8').length <= 262144);
  assert.ok(pushed.prefix.includes('# Role: Big Role'));
  assert.ok(pushed.prefix.includes('## Permissions\nscoped writes.'));
  assert.ok(pushed.prefix.includes(cardFile), 'shortened card includes the path of its full text');
  assert.match(pushed.prefix, /Read the full text at:/);

  // Over 256 KiB on disk is rejected by readRoleCard.
  const overCard = roleDefinitionText({ name: 'Too Big', definition: { description: 'X'.repeat(262145), access: 'read' } });
  const overKey = roleCardKey(overCard);
  await fs.writeFile(path.join(cardDir, overKey + '.md'), overCard, { mode: 0o600 });
  assert.throws(() => argumentsOf(['codex', '--seat', 'x-over', '--role', 'investigate', '--title', 'Over',
    '--cwd', dir, '--out', 'out.md', '--brief', 'brief.md'], {},
  { orchestrator: { roleDir: cardDir }, 'x-over': { model: 'gpt-5.4', effort: 'high', access: 'read', card: overKey, fresh: false } }),
  /unavailable/);

  // Even when shared/brief text alone fills or exceeds 262,144 chars, permissions and shortening notice are never cut.
  const smallCard = roleDefinitionText({ name: 'Guard', definition: { description: 'Never touch production.', access: 'read' } });
  const hugeShared = path.join(dir, 'huge-shared.md');
  await fs.writeFile(hugeShared, 'S'.repeat(262100), { mode: 0o600 });
  const crowded = briefSections({ agent: 'claude', cwd: dir, allow: [], readOnly: true, shared: hugeShared, roleCard: smallCard, roleCardPath: cardFile },
    Buffer.from('Task.'), { context: () => [] }, {});
  assert.ok(crowded.prefix.includes(`[Role card shortened to fit the prompt limit. Read the full text at: ${cardFile}]`));
  assert.ok(crowded.prefix.includes('## Permissions\nread-only.'));
});
