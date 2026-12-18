require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { run } = require('../integration/dispatch.cjs');
const { roleResultServer } = require('../integration/role-artifacts.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');

// The synthetic role calls its result/room MCP server asynchronously so the in-process room server stays responsive.
async function callRoleTool(f, name, args) {
  const { command, args: serverArgs, env } = f.sdk.calls[0].options.mcpServers.agentrix_role;
  const child = spawn(command, serverArgs, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  const reply = JSON.parse(stdout);
  return { isError: reply.result?.isError === true, text: reply.result?.content?.[0]?.text ?? '' };
}
function handBack(f, answer = 'Synthetic answer') {
  const { command, args, env } = f.sdk.calls[0].options.mcpServers.agentrix_role;
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_role', arguments: { answer, deadEnds: [], risks: [] } } };
  const reply = JSON.parse(execFileSync(command, args, { input: JSON.stringify(request) + '\n', encoding: 'utf8', env: { ...process.env, ...env } }));
  assert.equal(JSON.parse(reply.result.content[0].text).saved, true);
}
async function until(predicate) {
  for (let n = 0; n < 500; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic Claude worker timed out');
}
function sdkFixture() {
  const values = [], inputs = [], calls = [];
  let wake, error, done = false, count = 0, abortErrors = 0;
  const sessionId = randomUUID();
  const put = value => { values.push(value); wake?.(); };
  const sdk = { query(spec) {
    error = undefined; done = false;
    calls.push(spec);
    spec.options.abortController.signal.addEventListener('abort', () => { error = Object.assign(new Error('Synthetic abort'), { name: 'AbortError' }); done = true; wake?.(); }, { once: true });
    void (async () => {
      let initialized = false;
      for await (const input of spec.prompt) {
        inputs.push(input);
        if (!initialized) { initialized = true; put({ type: 'system', subtype: 'init', session_id: sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'synthetic-model' }); }
      }
    })().catch(() => {});
    return { async *[Symbol.asyncIterator]() {
      for (;;) {
        if (values.length) yield values.shift();
        else if (error) { if (error.name === 'AbortError') abortErrors++; throw error; }
        else if (done) return;
        else await new Promise(resolve => { wake = resolve; });
      }
    }, async initializationResult() { return { account: { apiKeySource: 'ANTHROPIC_API_KEY' } }; }, close() { done = true; wake?.(); } };
  } };
  return { sdk, calls, inputs, sessionId, emit: put, end() { done = true; wake?.(); }, abortErrors: () => abortErrors, fail() { error = new Error('Synthetic mid-run failure'); wake?.(); },
    finish(text = 'Synthetic answer', queuedTurns = 0, selected) {
      const input = selected || inputs.at(-1);
      put({ type: 'assistant', uuid: randomUUID(), user_message_uuid: input.uuid, message: { id: randomUUID(), content: [{ type: 'text', text }] } });
      put({ type: 'result', uuid: randomUUID(), user_message_uuid: input.uuid, user_message_uuids: (selected ? [input] : inputs).map(value => value.uuid), subtype: 'success', terminal_reason: 'completed',
        queued_turn_count: queuedTurns, total_cost_usd: ++count * 0.01, modelUsage: { synthetic: { inputTokens: count, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: count } } });
    } };
}

test('a zero queued count from the old result cannot retire an unread delivered correction', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const initial = f.sdk.inputs[0];
  await f.api.interveneAgent('terminal', `dispatch:${f.id}`, 'Late correction');
  await until(() => f.sdk.inputs.length === 2);
  f.sdk.finish('Initial answer', 0, initial);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.finished(), false, 'a delivered correction still needs its own answer');
  f.sdk.finish('Correction answer');
  assert.equal(await f.result, 0);
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'Correction answer');
});

for (const consumed of [true, false]) test(`an unread delivered correction resumes once and final consumed=${consumed}`, { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const initial = f.sdk.inputs[0];
  const receipt = await f.api.interveneAgent('terminal', f.target.callId, 'Do not lose this correction');
  await until(() => f.sdk.inputs.length === 2);
  f.sdk.finish('Old result', 1, initial); f.sdk.end();
  await until(() => f.sdk.inputs.length === 3);
  assert.equal(f.sdk.calls[1].options.resume, f.sdk.sessionId);
  assert.match(f.sdk.inputs[2].message.content, /Do not lose this correction/);
  f.sdk.finish('Resumed result', consumed ? 0 : 1, consumed ? undefined : initial);
  if (!consumed) f.sdk.end();
  assert.equal(await f.result, 0);
  assert.equal(f.sdk.calls.length, 2, 'one recovery at most for this message');
  await f.endEvent;
  const final = f.events.findLast(entry => entry.type === 'dispatch-receipt' && entry.messageId === receipt.id);
  assert.equal(final.status, consumed ? 'consumed' : 'rejected');
  if (!consumed) assert.equal(final.reason, 'worker_ended_before_read');
  const snapshot = await f.api.receipts('terminal', f.target.callId);
  assert.equal(snapshot.find(value => value.id === receipt.id).status, final.status);
  assert.doesNotMatch(JSON.stringify(snapshot), /Do not lose|planner/);
});

async function fixture(t, { late = false, lateStop = false, reopenFailure = false, disconnectAtFinish = false, seat, ownerMessageId } = {}) {
  const lifetime = resources(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-worker-'))), main = path.join(root, 'main'), repo = path.join(root, 'worker');
  fs.mkdirSync(main); fs.mkdirSync(path.join(main, 'src'));
  fs.writeFileSync(path.join(main, 'src/a.js'), 'base'); fs.writeFileSync(path.join(main, '.gitignore'), '.dispatch/\n');
  fs.writeFileSync(path.join(main, 'outside.txt'), 'original');
  const git = args => execFileSync('git', args, { cwd: main, windowsHide: true, stdio: 'ignore' });
  git(['init', '-q']); git(['add', '-A']); git(['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'Synthetic fixture']);
  git(['worktree', 'add', '-qb', 'synthetic-worker', repo]);
  const facts = createRunFacts({ projectOf: () => null });
  const team = projectTeam(repo, true), sdk = sdkFixture(), events = [], calls = new AgentCalls({ local: false, terminalId: 'terminal', facts });
  const owner = { terminalId: 'terminal', sessionKey: 'synthetic-owner' };
  const endEvent = Promise.withResolvers();
  const eventServer = await createEventServer(event => {
    events.push(event); acceptDispatch(owner, event, calls);
    if (event.type === 'dispatch-end') endEvent.resolve(event);
  });
  lifetime.defer('close events', () => eventServer.close());
  // The helper signs with the bootstrap it read first (dispatch-outbox), so a failed reopen is main refusing the second registration.
  let registrations = 0;
  const control = createDispatchControl({ resolveRun: auth => {
    if (reopenFailure && ++registrations > 1) return null;
    const entry = team.live().find(value => value.id === auth.runId);
    return auth.sessionKey === owner.sessionKey && auth.capability === 'synthetic-capability' && entry ? {
      runId: entry.id, projectId: owner.terminalId, cwd: repo, worktree: repo, allow: entry.allow, readOnly: false, agent: entry.agent,
    } : null;
  } });
  const { address } = await control.listen();
  lifetime.defer('close control', () => control.close());
  const claude = createClaudeRuntime({ directory: path.join(root, 'data'), loadSdk: async () => sdk.sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  claude.credentials.save('sk-ant-synthetic-worker-only-000000');
  lifetime.defer('close Claude runtime', () => claude.close());
  let api, target, sentLate = false;
  registerClaudeWorker({ control, claude,
    roleResultServer: (runId, folder) => roleResultServer(require.resolve('../integration/dispatch.cjs'), runId, folder),
    env: () => ({ PATH: '', NODE_ENV: 'test', BUILD_PROFILE: 'release-preview', SYNTHETIC_TOKEN: 'synthetic-private-env', SHORT_KEY: 'tiny' }) });
  const bootstrap = path.join(root, 'bootstrap.json'), brief = path.join(root, 'brief.md'), out = path.join(repo, '.dispatch/answer.md');
  fs.mkdirSync(path.dirname(out)); fs.writeFileSync(brief, 'Synthetic task');
  fs.writeFileSync(bootstrap, JSON.stringify({ pipeName: eventServer.address, controlAddress: address, controlCapability: 'synthetic-capability', ...owner, projectId: owner.terminalId }));
  const take = RunInbox.prototype.take;
  if (late || disconnectAtFinish) t.mock.method(RunInbox.prototype, 'take', async function(finish) {
    if (finish && !sentLate) {
      sentLate = true;
      if (disconnectAtFinish) control.close();
      else {
        await this.team.queueControl(this.id, { id: randomUUID(), text: 'Late owner correction', at: Date.now() });
        if (lateStop) await this.team.queueControl(this.id, { id: randomUUID(), type: 'stop', noResume: true, at: Date.now() });
      }
    }
    return take.call(this, finish);
  });
  let stdout = '', finished = false;
  const started = Promise.withResolvers();
  const result = run(['claude', '--role', 'exec', '--title', 'Synthetic Claude worker', '--model', 'synthetic-model', '--effort', 'high',
    '--permission', 'acceptEdits', '--cwd', repo, '--brief', brief, '--out', out, '--allow', 'src/**', ...(seat ? ['--seat', seat] : [])], {
    env: { PATH: '', HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), CODEX_HOME: path.join(root, 'codex'), AGENTRIX_BOOTSTRAP: bootstrap,
      ANTHROPIC_API_KEY: 'synthetic-parent-key', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-oauth',
      ...(ownerMessageId && { AGENTRIX_ROOM_OWNER_MESSAGE_ID: ownerMessageId }) },
    stdout: { write: text => { stdout += text; if (text.startsWith('[dispatch] started ')) started.resolve(); } },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server-env.cjs'), ...args] }),
    launch: () => assert.fail('API-only worker must not spawn a CLI'),
  }).finally(() => { finished = true; });
  lifetime.defer('finish Claude helper', async () => {
    if (!finished) { control.close(); await lifetime.wait(claude.close(), 'stop Claude'); }
    await lifetime.wait(result, `helper result; output=${stdout}`);
  });
  t.after(async () => { calls.reset(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await until(() => sdk.inputs.length === 1);
  const id = team.live()[0].id;
  target = { terminalId: 'terminal', callId: `dispatch:${id}`, parentSessionId: 'planner', confirmed: true, route: 'dispatch', runId: id,
    title: 'Synthetic Claude worker', cwd: repo, projectPath: repo, local: true };
  api = createInterventions({ resolve: () => target, pushControl: control.pushControl, facts });
  return { root, repo, sdk, api, id, target, team, calls, events, out, result, started: started.promise, endEvent: endEvent.promise, stdout: () => stdout, finished: () => finished };
}

test('a denied SDK tool reaches the dispatch end and leaves a successful process exit', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.started;
  const [preTool] = f.sdk.calls[0].options.hooks.PreToolUse[0].hooks;
  const blocked = await preTool({ tool_name: 'Edit', tool_input: { file_path: 'outside.txt', new_string: 'synthetic private file contents' } });
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(blocked.hookSpecificOutput.permissionDecisionReason, /授权的编辑范围内.*请勿绕过/);
  assert.equal((await preTool({ tool_name: 'Read', tool_input: { file_path: 'outside.txt' } })).hookSpecificOutput.permissionDecision, 'allow');
  await preTool({ tool_name: 'Edit', tool_input: { file_path: 'synthetic-private-env.txt' } });
  await preTool({ tool_name: 'Edit', tool_input: { file_path: 'tests/tiny/release-preview/a.cjs' } });
  await preTool({ tool_name: 'WebSearch', tool_input: { query: 'synthetic-secret' } });
  await preTool({ tool_name: 'PowerShell', tool_input: { command: 'git push synthetic-secret' } });
  for (let index = 0; index < 22; index++) await preTool({ tool_name: 'Bash', tool_input: { command: 'git push synthetic-secret' } });
  handBack(f); f.sdk.finish();
  assert.equal(await f.result, 0);
  const end = await f.endEvent;
  assert.equal(end.reason, 'exit');
  assert.equal(f.calls.snapshot().flatMap(group => group.items).find(item => item.id === f.target.callId).failure, null);
  assert.equal(end.refused.length, 20);
  assert.deepEqual(end.refused[0], { action: 'Edit: outside.txt', reason: 'outside_scope' });
  assert.deepEqual(end.refused[1], { action: 'Edit: <secret>.txt', reason: 'outside_scope' });
  assert.deepEqual(end.refused[2], { action: 'Edit: tests/tiny/release-preview/a.cjs', reason: 'outside_scope' });
  assert.deepEqual(end.refused[3], { action: 'WebSearch', reason: 'unsupported_tool' });
  assert.deepEqual(end.refused[4], { action: 'PowerShell: 推送到远程仓库', reason: 'git_forbidden' });
  assert.deepEqual(end.refused[5], { action: 'Bash: 推送到远程仓库', reason: 'git_forbidden' });
  assert.match(f.stdout(), /exit 0 reason exit · scope ok · refused 20: Edit: outside\.txt/);
  assert.doesNotMatch(fs.readFileSync(f.out + '.log', 'utf8'), /synthetic private file contents|synthetic-private-env|synthetic-secret/);
});

test('a denied SDK tool that leaves no result ends with reason permission and its refusal category', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.started;
  const [preTool] = f.sdk.calls[0].options.hooks.PreToolUse[0].hooks;
  await preTool({ tool_name: 'Edit', tool_input: { file_path: 'outside.txt' } });
  f.sdk.fail();
  assert.equal(await f.result, 1);
  const end = await f.endEvent;
  assert.equal(end.reason, 'permission');
  assert.equal(end.refusal, 'outside_scope');
  assert.deepEqual(f.calls.snapshot().flatMap(group => group.items).find(item => item.id === f.target.callId).failure,
    { reason: 'permission', exitCode: 1, refusal: 'outside_scope' });
});

test('bookkeeping denied by the SDK hook leaves a successful dispatch without refusals', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.started;
  const { tools, hooks } = f.sdk.calls[0].options;
  const [preTool] = hooks.PreToolUse[0].hooks;
  for (const name of ['TodoWrite', 'ToolSearch', 'Skill', 'Agent', 'Task', 'AskUserQuestion', 'ExitPlanMode']) {
    assert.ok(!tools.includes(name), name);
    assert.equal((await preTool({ tool_name: name, tool_input: {} })).hookSpecificOutput.permissionDecision, 'deny', name);
  }
  handBack(f); f.sdk.finish();
  assert.equal(await f.result, 0);
  const end = await f.endEvent;
  assert.equal(end.reason, 'exit');
  assert.equal(end.refused, undefined);
});

test('B1: real Claude helper publishes started and a running activity row before the first result', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await until(() => f.stdout().includes('[dispatch] started') && f.events.some(event => event.type === 'dispatch-start'));
  assert.equal(f.finished(), false); assert.equal(f.calls.snapshot()[0].running, 1);
  const receipt = await f.api.interveneAgent('terminal', f.target.callId, 'Owner correction');
  assert.ok(['queued', 'delivered'].includes(receipt.status)); await until(() => f.sdk.inputs.length === 2);
  handBack(f); f.sdk.finish(); assert.equal(await f.result, 0);
  assert.match(f.stdout(), /exit 0 reason exit · scope ok/);
  assert.doesNotMatch(f.stdout(), / · refused /);
  assert.equal((await f.endEvent).refused, undefined);
  assert.match(f.stdout(), /intervention .* consumed/); assert.doesNotMatch(f.stdout(), /intervention .* unknown/);
});

for (const ending of ['stop', 'failure']) test(`B2: ${ending} after an out-of-scope write still restores and reports the scope`, { timeout: 15000 }, async t => {
  const f = await fixture(t); await until(() => f.stdout().includes('[dispatch] started'));
  fs.writeFileSync(path.join(f.repo, 'outside.txt'), 'outside worker edit'); fs.writeFileSync(path.join(f.repo, 'new-outside.txt'), 'new outside file');
  if (ending === 'stop') await f.api.stopAgent('terminal', f.target.callId); else f.sdk.fail();
  assert.equal(await f.result, 1); assert.match(f.stdout(), /OUT OF SCOPE: new-outside\.txt, outside\.txt/);
  assert.match(f.stdout(), ending === 'stop' ? /reason killed/ : /reason error/); assert.doesNotMatch(f.stdout(), /reason unconfirmed/);
  assert.equal(fs.readFileSync(path.join(f.repo, 'outside.txt'), 'utf8'), 'original'); assert.equal(fs.existsSync(path.join(f.repo, 'new-outside.txt')), false);
  const quarantine = f.stdout().match(/quarantined scope changes: (.*?) ·/)[1];
  assert.equal(fs.readFileSync(path.join(quarantine, 'outside.txt'), 'utf8'), 'outside worker edit');
  assert.equal(fs.readFileSync(path.join(quarantine, 'new-outside.txt'), 'utf8'), 'new outside file');
  if (ending === 'stop') assert.ok(f.sdk.abortErrors() > 0, 'fake close exercises the SDK AbortError path');
  await until(() => f.events.some(event => event.type === 'dispatch-end'));
  assert.equal(f.events.find(event => event.type === 'dispatch-end').outOfScopeCount, 2);
});

test('M8: an accepted correction at the final result is processed before the worker closes', { timeout: 15000 }, async t => {
  const f = await fixture(t, { late: true }); await until(() => f.stdout().includes('[dispatch] started'));
  f.sdk.finish('First result'); await until(() => f.sdk.inputs.length === 2);
  assert.equal(f.sdk.inputs[1].message.content, 'Late owner correction'); f.sdk.finish('Correction result');
  assert.equal(await f.result, 0); assert.equal(fs.readFileSync(f.out, 'utf8'), 'Correction result');
  assert.equal(f.sdk.calls.length, 2); assert.equal(f.sdk.calls[1].options.resume, f.sdk.sessionId);
  assert.doesNotMatch(f.stdout(), /native worker ended before correction/);
});

test('M8: a correction rejected by an already-ended runtime resumes the same session instead of disappearing', { timeout: 15000 }, async t => {
  const f = await fixture(t, { late: true }); await until(() => f.stdout().includes('[dispatch] started'));
  // A queued turn prevents normal idle retirement; the ended stream stops the logical runtime instead.
  f.sdk.finish('First result', 1); f.sdk.end();
  await until(() => f.sdk.inputs.length === 2); assert.match(f.sdk.inputs[1].message.content, /Late owner correction/);
  assert.equal(f.sdk.calls[1].options.resume, f.sdk.sessionId); f.sdk.finish('Resumed correction result');
  assert.equal(await f.result, 0); assert.equal(fs.readFileSync(f.out, 'utf8'), 'Resumed correction result');
  assert.equal(f.sdk.inputs.length, 2); assert.equal(f.sdk.calls.length, 2);
  assert.match(f.stdout(), /native worker ended before correction/);
  assert.doesNotMatch(f.stdout(), /claude-cli:/);
});

test('B2: broker loss during finalization cannot turn its failed outcome into success', { timeout: 15000 }, async t => {
  const f = await fixture(t, { disconnectAtFinish: true }); await until(() => f.stdout().includes('[dispatch] started'));
  fs.writeFileSync(path.join(f.repo, 'outside.txt'), 'outside edit'); f.sdk.finish('Completed before disconnect');
  assert.equal(await f.result, 1); assert.match(f.stdout(), /reason error .*OUT OF SCOPE: outside\.txt/);
  assert.equal(fs.readFileSync(path.join(f.repo, 'outside.txt'), 'utf8'), 'original');
});

for (const ending of ['scope', 'failure', 'stop', 'reopen']) test(`N6: a deferred correction is rejected when ${ending} prevents resume`, { timeout: 15000 }, async t => {
  const f = await fixture(t, { late: true, lateStop: ending === 'stop', reopenFailure: ending === 'reopen' });
  await until(() => f.stdout().includes('[dispatch] started'));
  if (ending === 'scope') fs.writeFileSync(path.join(f.repo, 'outside.txt'), 'scope violation');
  if (ending === 'failure') f.sdk.fail();
  else { f.sdk.finish('First result', 1); f.sdk.end(); }
  assert.equal(await f.result, ['scope', 'stop'].includes(ending) ? 0 : 1);
  await f.endEvent;
  const receipts = f.events.filter(entry => entry.type === 'dispatch-receipt' && entry.id === f.id);
  const queued = receipts.find(entry => entry.status === 'queued'); assert.ok(queued);
  assert.equal(receipts.findLast(entry => entry.messageId === queued.messageId).status, 'rejected');
  assert.equal(receipts.at(-1).reason, 'worker_ended_without_resume');
  assert.match(f.stdout(), /rejected: worker_ended_without_resume/); assert.equal(f.sdk.inputs.length, 1);
});

test('a queued Claude follow-up turn whose input is consumed keeps the inbox open and allows reply_owner for both turns', { timeout: 15000 }, async t => {
  const m1 = randomUUID(), m2 = randomUUID(), m3 = randomUUID();
  const f = await fixture(t, { seat: 'backend', ownerMessageId: m1 });
  await f.started;
  await until(() => Boolean(f.team.live().find(entry => entry.id === f.id)?.room));
  const initial = f.sdk.inputs[0];
  await f.api.interveneRoom('terminal', f.target.callId, 'Second owner question', m2);
  await until(() => f.sdk.inputs.length === 2);
  const second = f.sdk.inputs[1];

  // Turn 1 ends with Turn 2 queued and M2 already marked consumed BEFORE Turn 2's first assistant frame arrives.
  const take = RunInbox.prototype.take;
  let drains = 0, armed = false;
  t.mock.method(RunInbox.prototype, 'take', async function (finish) {
    const controls = await take.call(this, finish);
    if (armed && this.id === f.id) drains++;
    return controls;
  });
  armed = true;
  f.sdk.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: initial.uuid,
    message: { id: randomUUID(), content: [{ type: 'text', text: 'Turn 1 text' }] } });
  f.sdk.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: initial.uuid, user_message_uuids: [initial.uuid, second.uuid],
    subtype: 'success', terminal_reason: 'completed', queued_turn_count: 1, total_cost_usd: 0.01,
    modelUsage: { synthetic: { inputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 1 } } });
  await until(() => drains >= 1);

  assert.equal(f.finished(), false);
  assert.equal(f.team.live().find(entry => entry.id === f.id)?.closing ?? false, false,
    'queued Turn 2 must not mark the board closing before its first assistant frame');

  // Now Turn 2's first assistant frame arrives.
  f.sdk.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: second.uuid,
    message: { id: randomUUID(), content: [{ type: 'text', text: 'Working on M2' }] } });
  await until(() => fs.readFileSync(f.out + '.log', 'utf8').split('"turn.started"').length >= 3);

  assert.equal(f.finished(), false);
  assert.equal(f.team.live().find(entry => entry.id === f.id)?.closing ?? false, false, 'active Turn 2 must not mark the board closing');

  const r2 = await callRoleTool(f, 'reply_owner', { message_id: m2, text: 'Answer to M2' });
  assert.equal(r2.isError, false, r2.text);
  assert.deepEqual(JSON.parse(r2.text), { ok: true });
  const r1 = await callRoleTool(f, 'reply_owner', { message_id: m1, text: 'Answer to M1' });
  assert.equal(r1.isError, false, r1.text);
  assert.deepEqual(JSON.parse(r1.text), { ok: true });

  // A third owner @ message during Turn 2 must still be accepted, not rejected with inbox_closed.
  const r3 = await f.api.interveneRoom('terminal', f.target.callId, 'Third owner question', m3);
  assert.ok(['queued', 'delivered'].includes(r3.status), JSON.stringify(r3));
  await until(() => f.sdk.inputs.length === 3);

  handBack(f, 'All done');
  f.sdk.finish('Final answer', 0);
  assert.equal(await f.result, 0);
  await f.endEvent;
  const replies = f.events.filter(event => event.type === 'room-message' && event.kind === 'owner-reply');
  assert.deepEqual(replies.map(event => event.replyTo), [m2, m1]);
});

test('a Claude role gets the part every role shares as its system prompt and only its own part as its first message', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.started;
  const { append } = f.sdk.calls[0].options.systemPrompt;
  const content = f.sdk.inputs[0].message.content;
  const first = typeof content === 'string' ? content : content.map(block => block.text ?? '').join('');
  assert.match(append, /# Standing rules\n/);
  assert.doesNotMatch(append, /# Files you may change|Synthetic task/);
  assert.doesNotMatch(first, /# Standing rules/);
  assert.match(first, /# Files you may change\n\n- `src\/\*\*`/);
  assert.match(first, /# Task\n\nSynthetic task/);
  handBack(f); f.sdk.finish();
  assert.equal(await f.result, 0);
});

test('a role start request takes a shared prompt part only for Claude, without NUL, and within the limit with its prompt', async () => {
  const handlers = {};
  const control = { onRequest: (method, handler) => { handlers[method] = handler; } };
  registerClaudeWorker({ control, claude: {} });
  const { registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
  registerAgyWorker({ control, adapterOf: () => ({ worker: { brokerMethod: 'agy-acp.run' } }), adapterOfModel: () => null, runtimeOf: () => null });
  const run = { runId: randomUUID(), projectId: 'p', cwd: os.tmpdir(), allow: [], readOnly: true, local: true, agent: 'agy' };
  const refused = (method, payload, problem) => assert.rejects(async () => handlers[method](run, payload, {}),
    error => error.code === 'invalid_worker_request' && error.message.includes(problem));
  await refused('claude-sdk.run', { prompt: 'Task', systemPrefix: 'Rules\0' }, 'invalid field systemPrefix');
  await refused('claude-sdk.run', { prompt: 'Task', systemPrefix: 7 }, 'invalid field systemPrefix');
  await refused('claude-sdk.run', { prompt: 'T'.repeat(200000), systemPrefix: 'R'.repeat(62145) }, 'over the 262144 limit');
  await refused('agy-acp.run', { prompt: 'Task', systemPrefix: 'Rules' }, 'invalid field systemPrefix');
});
