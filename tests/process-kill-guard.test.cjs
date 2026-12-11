// A lead stopping its own test server ran `taskkill //F //IM node.exe` and ended every Node process on the computer.
// Every session Agentrix starts refuses a stop by program name at its CLI's own checkpoint, and every role card says why.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable, Writable } = require('node:stream');
const { killsByName, KILL_BY_NAME_HINT } = require('../electron/features/cli-adapters/process-kill.cjs');
const { gitMutationInCommand } = require('../electron/features/cli-adapters/worker-git.cjs');
const { workerRefusal, workerOf, workerIds } = require('../electron/features/cli-adapters/workers.cjs');
const { adapterOf, adapterOfModel } = require('../electron/features/cli-adapters/registry.cjs');
const { profileHooks, prepareProfile } = require('../electron/features/agy-acp/profile.cjs');
const { registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
const { createPolicy } = require('../electron/features/claude-sdk/policy.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { guardHookCommand } = require('../electron/features/codex-app-server/process-guard.cjs');
const { run } = require('../integration/dispatch.cjs');

const BY_NAME = {
  taskkill: ['taskkill /F /IM node.exe', 'taskkill //F //IM node.exe', 'taskkill.exe -im node.exe', 'taskkill /FI "IMAGENAME eq node.exe" /F'],
  'Stop-Process -Name': ['Stop-Process -Name node -Force', 'spps -n node', 'kill -Name node'],
  'Get-Process | Stop-Process': ['Get-Process node | Stop-Process', 'Get-Process | Where-Object Name -eq node | Stop-Process -Force',
    '(Get-Process node).Kill()', 'Stop-Process -Id (Get-Process node).Id', 'foreach ($p in Get-Process node) { Stop-Process $p }'],
  wmic: ['wmic process where name="node.exe" delete', 'wmic process where "name=\'node.exe\'" call terminate',
    'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Invoke-CimMethod -MethodName Terminate'],
  pkill: ['pkill -f vite', 'sudo pkill node'],
  killall: ['killall node', 'killall -9 node'],
  'kill $(pgrep …)': ['kill $(pgrep node)', 'kill -9 `pgrep node`', 'for pid in $(pgrep node); do kill $pid; done', 'kill -9 -1'],
  'pgrep … | xargs kill': ['pgrep -f vite | xargs kill', "ps aux | grep node | awk '{print $2}' | xargs kill -9"],
  'inside a shell': ['cmd /c "taskkill /IM node.exe /F"', 'powershell -Command "Stop-Process -Name node"', "bash -lc 'pkill node'", 'npm test && taskkill /IM node.exe'],
  // What an independent check found passing before: a lookup piped into kill, taskkill's joined values, a stop inside a script
  // block, and a shell told its script another way.
  'piped into kill': ['ps node | kill', 'Get-Process node | kill', 'Get-Process node | kill -Force', 'gps node | kill'],
  'taskkill /IM:value': ['taskkill /im:node.exe', 'taskkill /IM:node.exe /F', 'taskkill //im:node.exe', 'taskkill -im:node.exe',
    'taskkill /fi:"IMAGENAME eq node.exe" /f'],
  'script block': ['Get-Process node | ForEach-Object { Stop-Process -Id $_.Id }', 'Get-Process node | % { Stop-Process $_ }',
    'Get-Process node | ForEach-Object { taskkill /F /PID $_.Id }', 'Get-Process node | ForEach-Object { Write-Host $_.Id; Stop-Process $_ }',
    'gps node |%{kill $_}'],
  'shell wrapper': ['cmd //c taskkill //F //IM node.exe', 'powershell "Stop-Process -Name node"', 'powershell -NoProfile "Stop-Process -Name node"',
    'pwsh "Stop-Process -Name node"', 'bash -ec "pkill node"', 'sh -ec "pkill node"', 'powershell -ExecutionPolicy Bypass -NoProfile Stop-Process -Name node'],
  'a lookup reaching the stop': [`for /f "tokens=2" %i in ('tasklist /fi "imagename eq node.exe" /nh') do taskkill /f /pid %i`,
    'pids=$(pgrep node); kill $pids', '$procs = Get-Process node; $procs | Stop-Process', 'pgrep node | while read pid; do kill $pid; done',
    'kill "$(pgrep node)"', 'pgrep node 2>&1 | xargs kill', 'taskkill /F /PID (Get-Process node).Id', 'tskill node'],
  'a here-document given to a shell': ['bash <<EOF\npkill node\nEOF', 'cat <<EOF | sh\nkillall node\nEOF'],
  'evaluated': ['eval "pkill node"', 'Invoke-Expression "Stop-Process -Name node"', 'iex "taskkill /IM node.exe"', 'cmd /c "echo ok # & taskkill /IM node.exe"'],
};
const ALLOWED = {
  'by process ID': ['taskkill /PID 1234 /F', 'taskkill //F //T //PID 1234', 'kill 1234', 'kill -9 1234', 'kill %1', 'kill $SERVER_PID', 'kill $!',
    'Stop-Process -Id 1234', 'Stop-Process -Id $server.Id -Force', '$server | Stop-Process', 'Get-Process -Id 1234 | Stop-Process',
    'wmic process where processid=1234 delete', 'pgrep -f vite && kill 4321'],
  'only as text': ['echo taskkill /IM node.exe', 'grep -n pkill notes.txt', 'cat pkill.txt', 'git log --grep "pkill fix"', '# pkill node',
    'Write-Output "Stop-Process -Name node"', 'node scripts/taskkill-helper.cjs', 'man killall', 'which pkill', 'pkill --help'],
  'lookups alone': ['Get-Process node', 'pgrep -f vite', 'ps aux', 'tasklist /FI "IMAGENAME eq node.exe"'],
  // Documents and samples written through a here-document, and comments, are text.
  'here-document text': ["cat <<'EOF' > README.md\nStop with taskkill /F /IM node.exe or:\ntaskkill /F /IM node.exe\npkill node\nStop-Process -Name node\nEOF",
    'cat <<EOF\r\npkill node\r\nEOF\r\necho done', 'cat <<-EOF > notes.txt\n\tkillall node\n\tEOF', 'cat << "END" > sample.ps1\nGet-Process node | Stop-Process\nEND'],
  'comments': ['echo ok # ; killall node', 'npm test # then: pkill node'],
  // A lookup and a stop of an ID the line holds otherwise only share the line.
  'a lookup beside a stop by ID': ['ps aux && kill $MY_PID', 'tasklist && taskkill /PID $MY_PID /F', 'Get-Process && Stop-Process -Id $myPid',
    'MY_PID=$!; ps aux; kill $MY_PID', 'taskkill /PID:1234 /F', 'tskill 1234'],
  'other programs': ['npm run kill-server', 'git log --grep "remove killall"', 'bash script.sh', 'powershell -File stop.ps1'],
};

test('a stop by program name or pattern is refused in every spelling; a stop by process ID and a mere mention pass', () => {
  for (const [kind, commands] of Object.entries(BY_NAME)) for (const command of commands) {
    assert.equal(killsByName(command), true, `${kind}: ${command}`);
    assert.equal(workerRefusal({}, { operation: 'command', command }), 'kill_by_name', `${kind}: ${command}`);
  }
  for (const [kind, commands] of Object.entries(ALLOWED)) for (const command of commands) {
    assert.equal(killsByName(command), false, `${kind}: ${command}`);
    assert.equal(workerRefusal({}, { operation: 'command', command }), null, `${kind}: ${command}`);
  }
});

test('the shell reading shared with the Git guard: a wider shell wrapper is followed, and a here-document still counts for Git', () => {
  for (const command of ['bash -ec "git push"', 'cmd //c git push', 'powershell -NoProfile "git commit -m x"', 'git push 2>&1',
    'cat <<EOF\ngit push\nEOF', 'echo ok # ; git push', 'a || git reset --hard']) assert.equal(gitMutationInCommand(command), true, command);
  for (const command of ['git status', 'git log --grep push', 'bash script.sh']) assert.equal(gitMutationInCommand(command), false, command);
});

test('Claude: the PreToolUse policy refuses a stop by name with the hint in an owner session and a role alike, and leaves other commands to the owner', async () => {
  const cwd = os.tmpdir();
  for (const spec of [{ owner: 'gui', cwd, env: {} }, { owner: 'dispatch', cwd, allow: ['**'], env: {} }]) {
    const options = queryOptions(spec, { key: null, executable: process.execPath, abort: new AbortController(), policy: createPolicy(spec),
      canUseTool: async () => ({ behavior: 'deny', message: 'unused' }) });
    const hook = input => options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', ...input });
    for (const [tool_name, command] of [['Bash', 'taskkill //F //IM node.exe'], ['PowerShell', 'Get-Process node | Stop-Process']]) {
      const { hookSpecificOutput: decision } = await hook({ tool_name, tool_input: { command } });
      assert.equal(decision.permissionDecision, 'deny', `${spec.owner} ${command}`);
      assert.ok(decision.permissionDecisionReason.includes(KILL_BY_NAME_HINT));
    }
    const kept = await hook({ tool_name: 'Bash', tool_input: { command: 'kill 1234' } });
    if (spec.owner === 'gui') assert.deepEqual(kept, {}, 'the owner session keeps its own rules for every other command');
    else assert.equal(kept.hookSpecificOutput.permissionDecision, 'allow');
  }
});

function agyRequests(spec) {
  const events = [];
  let answer;
  const answered = new Promise(resolve => { answer = resolve; });
  const requests = createRequests({ spec, rpc: { respond: (id, result) => answer({ id, result }), reject: () => {} },
    events: { publish: (type, payload) => events.push({ type, payload }) }, providerSessionId: () => 'session-1', active: () => true, setState: () => {} });
  const ask = CommandLine => requests.open({ id: 7, method: 'session/request_permission', params: { sessionId: 'session-1',
    toolCall: { name: 'run_command', rawInput: { CommandLine }, toolCallId: 'call-1' },
    options: [{ kind: 'allow_once', optionId: 'allow-once' }, { kind: 'reject_once', optionId: 'reject-once' }] } });
  return { events, answered, ask };
}

test('Antigravity: the permission request refuses a stop by name at once, in an owner session that allows everything and in a role', async () => {
  for (const [spec, outcome] of [[{ owner: 'gui', permissions: 'full' }, { outcome: 'selected', optionId: 'reject-once' }],
    [{ owner: 'dispatch', cwd: os.tmpdir(), allow: ['**'] }, { outcome: 'cancelled' }]]) {
    const refused = agyRequests(spec);
    refused.ask('Stop-Process -Name node -Force');
    assert.deepEqual((await refused.answered).result.outcome, outcome, spec.owner);
    assert.deepEqual(refused.events.map(event => [event.type, event.payload.resolution, event.payload.reason]),
      [['request.resolved', 'denied', 'kill_by_name']], 'no approval card opens before the refusal');
  }
  const allowed = agyRequests({ owner: 'gui', permissions: 'full' });
  allowed.ask('Stop-Process -Id 1234');
  assert.deepEqual(await allowed.answered, { id: 7, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
});

test('Antigravity: the profile hook refuses a stop by name before agy asks, with the reason the model reads', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy guard & (1) '));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  await prepareProfile(profile, profileHooks());
  const config = path.join(profile, 'config'), hooks = JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'));
  const [own, guard] = hooks['agentrix-own-agents'].PreToolUse;
  assert.equal(own.matcher, 'invoke_subagent', 'the sub-agent refusal stays');
  assert.equal(guard.matcher, 'run_command');
  // agy runs the command through the shell from the folder that holds hooks.json, the call on stdin.
  const shell = process.platform === 'win32' ? [process.env.ComSpec, ['/c', guard.hooks[0].command]] : ['/bin/sh', ['-c', guard.hooks[0].command]];
  const hook = input => {
    const done = spawnSync(...shell, { cwd: config, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout;
  };
  for (const call of [{ toolCall: { name: 'run_command', rawInput: { CommandLine: 'taskkill //F //IM node.exe' } } },
    { tool_name: 'run_command', tool_input: { command: ['powershell', '-Command', 'Stop-Process -Name node'] } }]) {
    const { decision, reason } = JSON.parse(hook(call));
    assert.equal(decision, 'deny');
    assert.ok(reason.includes(KILL_BY_NAME_HINT), reason);
  }
  assert.equal(hook({ toolCall: { name: 'run_command', rawInput: { CommandLine: 'taskkill /PID 1234 /F' } } }), '');
  assert.equal(hook('not json'), '', 'input the hook cannot read lets agy go on to its permission request');
});

test('Antigravity: a role refused a stop by name is told, in the turn that continues it, to stop only its own processes by ID', async () => {
  let handler, runtime;
  const sent = [], controls = [], prompted = Promise.withResolvers();
  registerAgyWorker({ control: { onRequest: (_method, onRequest) => { handler = onRequest; } }, adapterOf, adapterOfModel,
    roleResultServer: () => ({ command: process.execPath, args: ['role-server.cjs'] }), readRoleResult: async () => null,
    runtimeOf: () => ({ create(_spec, emit) {
      runtime = { emit, close: async () => {}, start: async () => ({}), send: async input => { sent.push(input.text); prompted.resolve(); return { status: 'consumed' }; } };
      return runtime;
    } }) });
  const stream = { emit() {}, supportsFinish: true, onControl: listener => { controls.push(listener); return () => {}; } };
  const run = { agent: 'agy', local: true, cwd: os.tmpdir(), allow: ['**'], readOnly: false, runId: 'run-1', projectId: 'project-1' };
  const finished = handler(run, { prompt: 'Stop the test server.', model: 'gemini-3.8-flash', effort: 'low', roleResultFolder: os.tmpdir() }, stream);
  await prompted.promise;
  const event = (type, payload, extra = {}) => runtime.emit({ type, payload, providerSessionId: 'session-1', turnId: 'turn-1', itemId: null, replay: false, ...extra });
  event('request.resolved', { requestId: 'request-1', resolution: 'denied', reason: 'kill_by_name', action: 'taskkill //F //IM node.exe' });
  event('turn.completed', { status: 'completed' });
  event('session.state', { state: 'idle' });
  assert.deepEqual(await controls[0]({ type: 'finish' }), { status: 'queued', continued: true });
  assert.match(sent[1], /^Agentrix denied this operation: taskkill \/\/F \/\/IM node\.exe \(kill_by_name\)\. /);
  assert.ok(sent[1].includes(KILL_BY_NAME_HINT), sent[1]);
  await controls[0]({ type: 'stop' });
  await finished;
});

function memoryServer(reply) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    const { id, method, params } = JSON.parse(chunk.toString());
    if (id != null) queueMicrotask(() => reply({ id, method, params }, send));
    callback();
  } });
  return child;
}

// A Codex app-server that lists one hook of the owner's own for the folder and, on a thread, the hooks its config gave it.
let servers = 0;
function codexServer({ hooks = true, trusted = true, probe } = {}) {
  const calls = [], cwd = os.tmpdir(), thread = `owner-thread-${++servers}`, seen = new Map();
  const child = memoryServer(({ id, method, params }, send) => {
    calls.push({ method, params });
    seen.get(method)?.resolve(params);
    if (method === 'thread/start' && params.ephemeral && probe) return probe(id, send);
    const type = { 'danger-full-access': 'dangerFullAccess', 'read-only': 'readOnly' }[params?.sandbox];
    if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.177.1' } });
    else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) send({ id, error: { code: -32602, message: 'Required threadId' } });
    else if (method === 'hooks/list' && !hooks) send({ id, error: { code: -32601, message: 'unknown method' } });
    else if (method === 'hooks/list' && params.cwds) send({ id, result: { data: [{ cwd, hooks: [{ key: 'owner-hook', source: 'user' }] }] } });
    else if (method === 'hooks/list') {
      const probe = calls.find(call => call.method === 'thread/start' && call.params.ephemeral).params.config;
      const own = { key: 'agentrix-guard', source: 'sessionFlags', eventName: 'preToolUse', command: probe['hooks.PreToolUse'][0].hooks[0].command, currentHash: 'sha256:guard' };
      send({ id, result: { data: [{ cwd, hooks: [{ key: 'owner-hook', source: 'user' }, ...trusted ? [own] : []] }] } });
    } else if (method === 'thread/start') send({ id, result: { thread: { id: params.ephemeral ? 'probe-thread' : thread }, cwd,
      sandbox: { type: type || 'dangerFullAccess' }, approvalPolicy: params.approvalPolicy ?? 'never', approvalsReviewer: 'user' } });
    else send({ id, result: {} });
  });
  const called = method => { if (!seen.has(method)) seen.set(method, Promise.withResolvers()); return seen.get(method).promise; };
  return { child, calls, cwd, called };
}

const PROCESS_GUARD = { command: process.execPath, args: ['dispatch.cjs', 'guard-command'] };
function codexSession(t, spec, server, unavailable = []) {
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => server.child, stopChild: async () => {},
    processGuard: PROCESS_GUARD, onGuardUnavailable: reason => unavailable.push(reason) });
  const session = factory.create({ cwd: server.cwd, env: {}, ...spec }, () => {});
  t.after(() => session.close());
  return session;
}
const threadStart = server => server.calls.filter(call => call.method === 'thread/start' && !call.params.ephemeral).at(-1).params;

test('Codex: every thread, an owner\'s and a role\'s, read-only or not, runs the guard as its one trusted hook and keeps its own sandbox', async t => {
  const hook = guardHookCommand(PROCESS_GUARD);
  for (const spec of [{ owner: 'gui', permissions: 'full' }, { owner: 'dispatch', allow: ['**'] }, { owner: 'dispatch', readOnly: true }]) {
    const server = codexServer(), unavailable = [];
    await codexSession(t, spec, server, unavailable).start();
    const { config, sandbox, approvalPolicy } = threadStart(server);
    assert.equal(config['features.hooks'], true, JSON.stringify(spec));
    assert.deepEqual(config['hooks.PreToolUse'], [{ matcher: 'Bash', hooks: [{ type: 'command', command: hook }] }]);
    assert.deepEqual(config['hooks.state'], { 'owner-hook': { enabled: false }, 'agentrix-guard': { trusted_hash: 'sha256:guard' } });
    const probe = server.calls.find(call => call.method === 'thread/start' && call.params.ephemeral).params.config;
    assert.ok(Object.values(probe.mcp_servers || {}).every(entry => entry.enabled === false), 'the probe thread starts no MCP server');
    assert.ok(server.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'probe-thread'));
    assert.deepEqual(unavailable, []);
    // A read-only role still asks no approval in a read-only sandbox: the hook is what refuses its stop by name.
    if (spec.readOnly) assert.deepEqual([sandbox, approvalPolicy], ['read-only', 'never']);
    if (spec.owner === 'dispatch' && !spec.readOnly) assert.deepEqual([sandbox, approvalPolicy], ['danger-full-access', 'untrusted']);
  }
});

test('Codex: a Codex without hooks starts the thread unguarded; one whose guard probe fails or times out also says why and lets the probe go', async t => {
  const unguarded = server => {
    const config = threadStart(server).config;
    assert.equal(config['features.hooks'], false);
    assert.equal(config['hooks.PreToolUse'], undefined);
  };
  const old = codexServer({ hooks: false }), oldReasons = [];
  await codexSession(t, { owner: 'dispatch', readOnly: true }, old, oldReasons).start();
  unguarded(old);
  assert.deepEqual(oldReasons, [], 'a Codex without hooks is no failure to report on every start');
  assert.ok(!old.calls.some(call => call.method === 'thread/start' && call.params.ephemeral), 'no probe thread without a hook list');

  // The probe thread starts, but Codex does not list the guard on it.
  const untrusted = codexServer({ trusted: false }), untrustedReasons = [];
  await codexSession(t, { owner: 'gui', permissions: 'full' }, untrusted, untrustedReasons).start();
  unguarded(untrusted);
  assert.deepEqual(untrustedReasons, ['hook_untrusted']);
  assert.ok(untrusted.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'probe-thread'));

  // The probe thread is announced and its start then fails.
  const failing = codexServer({ probe: (id, send) => {
    send({ method: 'thread/started', params: { thread: { id: 'failed-probe', ephemeral: true } } });
    send({ id, error: { code: -32000, message: 'probe failed' } });
  } }), failingReasons = [];
  await codexSession(t, { owner: 'dispatch', allow: ['**'] }, failing, failingReasons).start();
  unguarded(failing);
  assert.deepEqual(failingReasons, ['-32000']);
  assert.ok(failing.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'failed-probe'));

  // The probe start gets no answer until its deadline: the thread starts without the hook, and the probe thread Codex announces
  // late is let go.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = codexServer({ probe: () => {} }), slowReasons = [];
  const started = codexSession(t, { owner: 'gui', permissions: 'full' }, slow, slowReasons).start();
  await slow.called('thread/start');
  t.mock.timers.tick(5 * 60000);
  await started;
  unguarded(slow);
  assert.deepEqual(slowReasons, ['rpc_timeout']);
  const released = slow.called('thread/unsubscribe');
  slow.child.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'late-probe', ephemeral: true } } }) + '\n');
  assert.deepEqual(await released, { threadId: 'late-probe' });
});

test('Codex: the guard command refuses a stop by name with exit 2 and the hint, and lets every other command run', async () => {
  const guard = async input => {
    let said = '';
    const stderr = new Writable({ write(chunk, _encoding, callback) { said += chunk; callback(); } });
    return { code: await run(['guard-command'], { stdin: Readable.from([input]), stderr }), said };
  };
  const refused = await guard(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'taskkill //F //IM node.exe' } }));
  assert.equal(refused.code, 2);
  assert.ok(refused.said.includes(KILL_BY_NAME_HINT));
  for (const input of [JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'taskkill /PID 1234 /F' } }), 'not json']) {
    assert.deepEqual(await guard(input), { code: 0, said: '' });
  }
  assert.match(guardHookCommand({ command: 'C:\\Agentrix\\Agentrix.exe', args: ["it's.cjs"] }, 'win32'), /^\$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Agentrix\\Agentrix\.exe' 'it''s\.cjs'$/);
  assert.equal(guardHookCommand({ command: '/opt/agentrix', args: ["it's.cjs"] }, 'linux'), "ELECTRON_RUN_AS_NODE=1 '/opt/agentrix' 'it'\\''s.cjs'");
});

test('every role card of every CLI, regular, small, passed to the owner or read-only, says to stop only its own processes by ID', () => {
  for (const id of workerIds()) for (const options of [{ allow: ['src/**'] }, { small: true }, { toOwner: true }, { readOnly: true }]) {
    assert.match(workerOf(id).rules(options), /^- Never .*, stop processes by name \(only your own, by PID\), /m, `${id} ${JSON.stringify(options)}`);
  }
});
