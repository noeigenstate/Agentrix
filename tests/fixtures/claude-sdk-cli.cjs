// Two offline wire peers. The installed SDK and packaged main remain real; only the provider executables are fake.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const mode = process.argv[2], args = process.argv.slice(3);
if (mode === 'tool') {
  process.stdout.write(JSON.stringify({ keyPresent: Object.keys(process.env).some(name => /^(ANTHROPIC_|CLAUDE_CODE_OAUTH)/i.test(name)) }));
  process.exit(0);
}
// Stand-in contract (tests/fake-cli-contract.test.cjs): --version answers at once and writes nothing; AGENTRIX_STAND_IN_ECHO names the file that gets the arguments, --settings and hooks it was given.
if (process.env.AGENTRIX_STAND_IN_ECHO) require('./stand-in-echo.cjs')();
if (args.includes('--version')) {
  console.log(mode === 'claude' ? '2.1.317 (Claude Code)' : 'codex-cli 0.166.0'); process.exit(0);
}
if (mode === 'codex' && args.length === 2 && args[0] === 'features' && args[1] === 'list') {
  console.log('FIXTURE_FEATURES_STABLE'); process.exit(0);
}
const output = process.env.AGENTRIX_FAKE_OUTPUT;
const SANDBOX_TYPES = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const append = value => fs.appendFileSync(path.join(output, `${mode}-wire.jsonl`), JSON.stringify(value) + '\n');
// A flag's value, given as `--name=value` or `--name value`.
const flag = name => args.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1) || (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const resume = flag('--resume');
let sessionId = resume || randomUUID();
const costsFile = path.join(output, 'fake-costs.json');
const costs = fs.existsSync(costsFile) ? JSON.parse(fs.readFileSync(costsFile, 'utf8')) : {};
let total = costs[sessionId] || 0, turns = 0, activeTurn;
// The turns waiting for the host's answer to a tool's approval (APPROVE, ASK), by the control request that asked it.
const approvals = new Map();
// A role whose Claude Code cannot start (AGENTRIX_FAKE_ROLE_START_FAIL): the role's result server names it one.
if (mode === 'claude' && process.env.AGENTRIX_FAKE_ROLE_START_FAIL === '1' && args.some(arg => arg.includes('agentrix_role'))) {
  process.stderr.write('Claude Code could not start: the fixture role refuses to start.\n');
  process.exit(1);
}
// As Claude Code does on a host without bubblewrap (AGENTRIX_FAKE_NO_BWRAP): the subprocess scrub refuses to start.
if (mode === 'claude' && process.env.AGENTRIX_FAKE_NO_BWRAP === '1' && process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1') {
  process.stderr.write('Claude Code could not start: bubblewrap is required for subprocess env scrubbing and isolation.\n');
  process.exit(1);
}
// As Claude Code does: bypassPermissions runs a tool unasked, and is refused for root (AGENTRIX_FAKE_ROOT stands for one).
let bypass = flag('--permission-mode') === 'bypassPermissions';
if (mode === 'claude' && process.env.AGENTRIX_FAKE_ROOT === '1' && (bypass || args.includes('--allow-dangerously-skip-permissions'))) {
  process.stderr.write('--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons\n');
  process.exit(1);
}
append({ spawn: true, pid: process.pid, parentPid: process.ppid, node: process.execPath, args, scrub: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1',
  configDir: process.env.CLAUDE_CONFIG_DIR || null, hasBootstrap: !!process.env.AGENTRIX_BOOTSTRAP });
process.once('exit', code => append({ exit: true, pid: process.pid, code }));
function toolEnvironment() {
  const env = { ...process.env };
  if (env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1') for (const name of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH)/i.test(name)) delete env[name];
  }
  return env;
}
function transcriptFile() {
  const key = process.cwd().replace(/[^A-Za-z0-9]/g, '-');
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || process.env.USERPROFILE, '.claude'), 'projects', key, sessionId + '.jsonl');
}
if (mode === 'claude' && !args.some(arg => arg === '--input-format' || arg.startsWith('--input-format='))) {
  if (fs.existsSync(path.join(output, 'exit-terminal'))) process.exit(2);
  const transcript = transcriptFile();
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
  const bootstrap = JSON.parse(fs.readFileSync(process.env.AGENTRIX_BOOTSTRAP, 'utf8'));
  const socket = process.platform === 'win32' && !bootstrap.pipeName.startsWith('\\') ? '\\\\.\\pipe\\' + bootstrap.pipeName : bootstrap.pipeName;
  const connection = require('node:net').connect(socket);
  connection.on('error', error => { throw error; });
  connection.on('connect', () => connection.end(JSON.stringify({ projectId: bootstrap.projectId, sessionKey: bootstrap.sessionKey, type: 'agent-activity',
    agent: 'claude', state: 'session', sessionId, eventId: randomUUID(), sentAt: Date.now(), sessionSource: resume ? 'resume' : 'startup', transcriptPath: transcript }) + '\n'));
  console.log('OFFLINE_TERMINAL_READY'); process.stdin.resume();
  return;
}
// The PreToolUse hook the host registered at initialize, and the tool checks waiting for its answer.
let preToolUseHook = null;
const hookAnswers = new Map();
// A tool the model would use, put to the host's PreToolUse hook as Claude Code does: its answer allows or denies it.
function preToolUse(name, input, toolUseId) {
  const requestId = randomUUID();
  send({ type: 'control_request', request_id: requestId, request: { subtype: 'hook_callback', callback_id: preToolUseHook, tool_use_id: toolUseId,
    input: { hook_event_name: 'PreToolUse', session_id: sessionId, cwd: process.cwd(), tool_name: name, tool_input: input, tool_use_id: toolUseId } } });
  return new Promise(resolve => hookAnswers.set(requestId, resolve));
}
// The role's handback through its result server, as the CLI starts it from --mcp-config: initialize, then finish_role.
const finishRole = answer => callTool('agentrix_role', 'finish_role', { answer, deadEnds: [] });
// One tool of an MCP server the CLI was given (--mcp-config), started as Claude Code starts it: initialize, the tool list, then the
// call. The answer is the call's result, with the names the server listed (`listed`).
function callTool(name, tool, input) {
  const server = JSON.parse(flag('--mcp-config')).mcpServers[name];
  const child = require('node:child_process').spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = readline.createInterface({ input: child.stdout });
  let listed;
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    lines.on('line', line => {
      const reply = JSON.parse(line);
      if (reply.id === 1) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      if (reply.id === 2) {
        listed = reply.result.tools.map(entry => entry.name);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool, arguments: input } }) + '\n');
      }
      if (reply.id === 3) { child.stdin.end(); resolve({ ...reply.result, listed }); }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '1' } } }) + '\n');
  });
}
// A role's edits, each put to the hook first, then its handback and its reply: the files its brief names (AGENTRIX_FAKE_FILES=a|b),
// else one inside its scope and one outside.
async function roleEdits(message) {
  const base = { session_id: sessionId, parent_tool_use_id: null, user_message_uuid: message.uuid };
  const named = /AGENTRIX_FAKE_FILES=(\S+)/.exec(message.message.content)?.[1]?.split('|');
  for (const [index, file] of (named ?? ['allowed.txt', 'outside.txt']).entries()) {
    const id = `toolu_fixture_edit_${index}`, input = { file_path: file, content: 'role edit' };
    send({ ...base, type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), type: 'message', role: 'assistant', model: 'fake-claude',
      content: [{ type: 'tool_use', id, name: 'Write', input }], usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } });
    const output = (await preToolUse('Write', input, id))?.hookSpecificOutput ?? {};
    const allowed = output.permissionDecision === 'allow';
    if (allowed) fs.writeFileSync(path.resolve(file), 'role edit');
    send({ ...base, type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id,
      content: allowed ? 'written' : output.permissionDecisionReason || 'denied', is_error: !allowed }] } });
  }
  await finishRole('ROLE_DONE');
  reply(message, 'ROLE_DONE');
}
// A lead that starts a role with its role tools (the agentrix server of its --mcp-config), as the model would call start_role; what
// the tool answered is kept in lead-role.json. The role's brief names its own turn.
async function leadStartsRole(message) {
  const result = await callTool('agentrix', 'start_role', { seat: 'developer', title: 'SSH role', allow: ['allowed.txt'],
    brief: `Make only the permitted edit. AGENTRIX_FAKE_TURN=${process.env.AGENTRIX_FAKE_ROLE_TURN || 'ROLE_EDITS'}` });
  fs.writeFileSync(path.join(output, 'lead-role.json'), JSON.stringify(result));
  reply(message, 'LEAD_DONE');
}
// A lead that reads a role's result with its role tools (role_result for the run named in lead-role-id.txt), as the model would
// after its role ended; what the tool answered is kept in lead-role.json.
async function leadReadsRole(message) {
  const id = fs.readFileSync(path.join(output, 'lead-role-id.txt'), 'utf8').trim();
  const result = await callTool('agentrix', 'role_result', { id });
  fs.writeFileSync(path.join(output, 'lead-role.json'), JSON.stringify(result));
  reply(message, 'LEAD_DONE');
}
// A role that tries to start a role of its own, as the model would in Bash: the variables of Agentrix it holds and what the
// dispatch helper (its result server's) answered are kept in role-dispatch.json, then it hands back.
async function roleDispatch(message) {
  const helper = JSON.parse(flag('--mcp-config')).mcpServers.agentrix_role.args[0], brief = path.join(output, 'nested-brief.md');
  fs.writeFileSync(brief, 'Nested role.');
  const done = spawnSync(process.execPath, [helper, 'claude', '--seat', 'developer', '--role', 'exec', '--title', 'Nested', '--cwd', process.cwd(),
    '--brief', brief, '--out', path.join(output, 'nested.md'), '--model', 'opus', '--effort', 'low', '--permission', 'acceptEdits', '--allow', '**'], { env: process.env, encoding: 'utf8', timeout: 60000 });
  fs.writeFileSync(path.join(output, 'role-dispatch.json'), JSON.stringify({ env: Object.keys(process.env).filter(name => /^AGENTRIX_|^CLAUDE_CODE_ENTRYPOINT$/i.test(name)),
    status: done.status, output: `${done.stdout}${done.stderr}` }));
  await finishRole('ROLE_DONE');
  reply(message, 'ROLE_DONE');
}
// A role's brief is its whole prompt: a turn it names (AGENTRIX_FAKE_TURN=NAME) stands for that word.
const turnOf = text => /AGENTRIX_FAKE_TURN=(\w+)/.exec(text)?.[1] ?? text;
function claudeUser(message) {
  const text = turnOf(typeof message.message?.content === 'string' ? message.message.content : 'image');
  for (const state of ['queued', 'started']) send({ type: 'command_lifecycle', command_uuid: message.uuid, state, uuid: randomUUID(), session_id: sessionId });
  send({ type: 'system', subtype: 'init', session_id: sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake-claude',
    tools: ['Read'], mcp_servers: [], permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.317', uuid: randomUUID() });
  if (process.env.AGENTRIX_FAKE_ECHO === '1') return void echoTurn(message, text).catch(error => { trace({ error: String(error?.stack || error) }); process.exit(3); });
  if (text === 'CREDITS_TURN') {
    send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), user_message_uuid: message.uuid,
      error: 'billing_error', message: { id: randomUUID(), role: 'assistant', model: '<synthetic>',
        content: [{ type: 'text', text: 'Credit balance is too low' }], usage: { input_tokens: 0, output_tokens: 0 } } });
    send({ type: 'result', session_id: sessionId, uuid: randomUUID(), subtype: 'error_during_execution', terminal_reason: 'api_error', is_error: true,
      result: 'Credit balance is too low', errors: ['Credit balance is too low'], user_message_uuid: message.uuid, user_message_uuids: [message.uuid], queued_turn_count: 0,
      total_cost_usd: total, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {} });
    return;
  }
  const childResults = ['bash', 'hook', 'mcp'].map(kind => {
    const child = spawnSync(process.execPath, [__filename, 'tool'], { env: toolEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' });
    if (child.status !== 0) throw new Error('fake tool failed');
    return { kind, ...JSON.parse(child.stdout) };
  });
  append({ user: true, pid: process.pid, sessionId, childResults });
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || process.env.USERPROFILE, '.claude'), 'projects', 'fake-session.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.appendFileSync(transcript, JSON.stringify({ sessionId, childResults }) + '\n');
  const history = transcriptFile(), answerId = randomUUID(); fs.mkdirSync(path.dirname(history), { recursive: true });
  for (const entry of [{ type: 'user', uuid: message.uuid, parentUuid: null, message: message.message },
    { type: 'assistant', uuid: answerId, parentUuid: message.uuid, message: { role: 'assistant', content: [{ type: 'text', text: 'PACKAGED_CLAUDE_OK' }] } }]) {
    fs.appendFileSync(history, JSON.stringify({ ...entry, sessionId, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, userType: 'external' }) + '\n');
  }
  if (text === 'HOLD') return;
  // A long laid-out answer (headings, lists, code, tables) for a reading view to scroll.
  if (text === 'LONG') {
    return reply(message, Array.from({ length: 40 }, (_, i) => `## Step ${i}\n\nThis step changed the **checkout page** and added its tests.\n\n`
      + '- adds `applyCoupon`\n- updates `Checkout.tsx`\n\n```ts\nexport function applyCoupon(total: number, rate: number) {\n  return Math.round(total * (1 - rate));\n}\n```\n\n'
      + `| File | Change |\n| --- | --- |\n| price.ts | +12 −3 |\n| Checkout.tsx | +${i} −1 |`).join('\n\n'));
  }
  // A turn that works until the test releases it: an agentrix-release file in the project folder ends it with RELEASED.
  if (text === 'WAIT') {
    const release = path.join(process.cwd(), 'agentrix-release');
    const poll = setInterval(() => {
      if (!fs.existsSync(release)) return;
      clearInterval(poll); fs.rmSync(release, { force: true }); reply(message, 'RELEASED');
    }, 100);
    return;
  }
  if (text === 'ROLE_EDITS') return void roleEdits(message).catch(error => { process.stderr.write(String(error?.stack || error)); process.exit(3); });
  // A role that is still working: a command of its own runs (role-hold.pid names it) and the turn does not end.
  if (text === 'ROLE_HOLD') {
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(output, 'role-hold.pid'), String(child.pid));
    return;
  }
  if (text === 'LEAD_RESULT') return void leadReadsRole(message).catch(error => { process.stderr.write(String(error?.stack || error)); process.exit(3); });
  if (text === 'LEAD_ROLE') return void leadStartsRole(message).catch(error => { process.stderr.write(String(error?.stack || error)); process.exit(3); });
  if (text === 'ROLE_DISPATCH') return void roleDispatch(message).catch(error => { process.stderr.write(String(error?.stack || error)); process.exit(3); });
  // A command, asked of the host outside bypassPermissions, and a question, whose card is the answer, asked in every mode.
  // The reply names the answer.
  if (text === 'APPROVE' && bypass) return reply(message, 'APPROVAL bypass');
  // A command the model ran on its own (allowed unasked), its result, then the reply.
  if (text === 'PWD') {
    const base = { session_id: sessionId, parent_tool_use_id: null, user_message_uuid: message.uuid };
    send({ ...base, type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), type: 'message', role: 'assistant', model: 'fake-claude',
      content: [{ type: 'tool_use', id: 'toolu_fixture_pwd', name: 'Bash', input: { command: 'pwd', description: 'Print the folder' } }],
      usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } });
    send({ ...base, type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture_pwd', content: '/srv/project', is_error: false }] },
      tool_use_result: { stdout: '/srv/project', stderr: '', interrupted: false } });
    return reply(message, 'The folder is /srv/project.');
  }
  const asks = { APPROVE: { tool_name: 'Bash', input: { command: 'echo approved' } },
    ASK: { tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] }, requires_user_interaction: true },
    // What Claude Code's own safety check stops for in every mode (as 2.1.340 asks about it), and a call an ask rule of the owner's settings names.
    SAFETY: { tool_name: 'Bash', input: { command: 'cd ../other && rm -f fr/*' }, decision_reason_type: 'subcommandResults', suppress_always_allow_rule: true },
    RULE: { tool_name: 'Bash', input: { command: 'git push' }, decision_reason_type: 'rule', matched_ask_rule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'git push' } } };
  if (asks[text]) {
    const requestId = randomUUID();
    approvals.set(requestId, message);
    send({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', ...asks[text], tool_use_id: `toolu_fixture_${text}` } });
    return;
  }
  reply(message, 'PACKAGED_CLAUDE_OK');
}
// The lead-switch fixture's Claude (AGENTRIX_FAKE_ECHO=1, tests/fixtures/lead-switch-cli.mjs): every turn answers "Fixture reply to
// <text>" and is traced in claude-trace.jsonl. The held turn waits while hold-turn exists and, with hold-background present, ends
// with a background task running until that file goes too; "Start the independent role" starts a read-only role with the lead's
// role tools.
const trace = value => fs.appendFileSync(path.join(output, 'claude-trace.jsonl'), JSON.stringify({ at: Date.now(), ...value }) + '\n');
const held = name => fs.existsSync(path.join(output, name));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function echoTurn(message, text) {
  trace({ prompt: text, sessionId });
  if (text === 'Hold this owner turn') {
    while (held('hold-turn')) await pause(40);
    if (held('hold-background')) {
      const task = { task_id: randomUUID(), session_id: sessionId };
      send({ type: 'system', subtype: 'task_started', ...task, is_backgrounded: true, description: 'Fixture background task', uuid: randomUUID() });
      void (async () => {
        while (held('hold-background')) await pause(40);
        send({ type: 'system', subtype: 'task_notification', ...task, status: 'completed', summary: 'Fixture background task finished', uuid: randomUUID() });
        trace({ backgroundFinished: true });
      })();
    }
  }
  if (text === 'Start the independent role') {
    const result = await callTool('agentrix', 'start_role', { seat: 'developer', title: 'Independent Codex fixture', brief: 'Wait until the switch is checked.', readOnly: true });
    const body = result.content?.[0]?.text ?? '';
    if (result.isError) throw new Error(body);
    trace({ role: JSON.parse(body).id });
  }
  const answer = 'Fixture reply to ' + text, history = transcriptFile(), answerId = randomUUID();
  fs.mkdirSync(path.dirname(history), { recursive: true });
  for (const entry of [{ type: 'user', uuid: message.uuid, parentUuid: null, message: message.message },
    { type: 'assistant', uuid: answerId, parentUuid: message.uuid, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: answer }] } }]) {
    fs.appendFileSync(history, JSON.stringify({ ...entry, sessionId, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, userType: 'external' }) + '\n');
  }
  reply(message, answer);
  trace({ turnFinished: text, sessionId });
}
function reply(message, text) {
  send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), user_message_uuid: message.uuid,
    message: { id: randomUUID(), type: 'message', role: 'assistant', model: 'fake-claude', content: [{ type: 'text', text }],
      usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 } } });
  total += 0.01;
  costs[sessionId] = total; fs.writeFileSync(costsFile, JSON.stringify(costs));
  send({ type: 'result', session_id: sessionId, uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed', is_error: false, result: text,
    user_message_uuid: message.uuid, user_message_uuids: [message.uuid], queued_turn_count: 0, total_cost_usd: total,
    duration_ms: 1, duration_api_ms: 1, num_turns: 1, permission_denials: [], usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 },
    modelUsage: { 'fake-claude': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 100 } } });
}
const reader = readline.createInterface({ input: process.stdin });
reader.on('line', line => {
  const message = JSON.parse(line);
  if (mode === 'claude') {
    if (message.type === 'control_request') {
      append({ control: message.request?.subtype });
      if (message.request?.subtype === 'initialize') {
        preToolUseHook = message.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0] ?? null;
        if (process.env.AGENTRIX_FAKE_ECHO === '1') trace({ sessionId, resume });
      }
      if (process.env.AGENTRIX_FAKE_INIT_FAILURE === '1') return process.exit(7);
      // The plan usage the server's account reads (get_usage), as AGENTRIX_FAKE_USAGE gives it.
      // The session's mode changed between messages (Settings → Claude Code 权限): later asks follow it.
      if (message.request?.subtype === 'set_permission_mode') {
        bypass = message.request.mode === 'bypassPermissions';
        return send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { mode: message.request.mode } } });
      }
      if (message.request?.subtype === 'get_usage' && process.env.AGENTRIX_FAKE_USAGE) {
        return send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: JSON.parse(process.env.AGENTRIX_FAKE_USAGE) } });
      }
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {
        commands: JSON.parse(process.env.AGENTRIX_FAKE_COMMANDS || '[]'), models: [], agents: [], output_style: 'default', available_output_styles: ['default'],
        account: process.env.AGENTRIX_FAKE_OMIT_BILLING === '1' ? {} : { apiKeySource: process.env.AGENTRIX_FAKE_API_SOURCE || 'ANTHROPIC_API_KEY', tokenSource: process.env.AGENTRIX_FAKE_TOKEN_SOURCE || 'none' },
        hook_on_failure_supported: true, hooks_applied: true,
      } } });
    } else if (message.type === 'user') claudeUser(message);
    else if (message.type === 'control_response' && hookAnswers.has(message.response?.request_id)) {
      const answered = hookAnswers.get(message.response.request_id);
      hookAnswers.delete(message.response.request_id);
      answered(message.response.response);
    } else if (message.type === 'control_response' && approvals.has(message.response?.request_id)) {
      const asked = approvals.get(message.response.request_id);
      approvals.delete(message.response.request_id);
      reply(asked, `APPROVAL ${message.response.response?.behavior}`);
    }
    return;
  }
  const params = message.params || {};
  append({ rpc: message.method, threadId: params.threadId, pid: process.pid });
  if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(message.method)
      && !params.threadId) {
    send({ id: message.id, error: { code: -32602, message: 'Missing required threadId' } });
    return;
  }
  let result = {};
  if (message.method === 'initialize') result = { userAgent: 'codex/0.166.0' };
  else if (message.method === 'thread/start' || message.method === 'thread/resume') {
    sessionId = params.threadId || sessionId;
    // As Codex does, the sandbox and approvals asked for come back; with none asked, this stand-in's own configuration is workspace-write.
    result = { thread: { id: sessionId, turns: [] }, cwd: params.cwd, model: params.model, reasoningEffort: 'high',
      serviceTier: params.serviceTier, sandbox: { type: SANDBOX_TYPES[params.sandbox || 'workspace-write'] }, approvalPolicy: params.approvalPolicy || 'on-request' };
  } else if (message.method === 'thread/turns/list') result = { data: [], nextCursor: null, backwardsCursor: null };
  else if (message.method === 'turn/start') {
    activeTurn = `turn-${++turns}`; result = { turn: { id: activeTurn, status: 'inProgress', items: [] } };
    send({ id: message.id, result });
    send({ method: 'turn/started', params: { threadId: sessionId, turn: result.turn } });
    append({ user: true, sessionId });
    if (params.input?.[0]?.text === 'HOLD') return;
    send({ method: 'thread/tokenUsage/updated', params: { threadId: sessionId, tokenUsage: {
      total: { inputTokens: turns * 10, cachedInputTokens: turns * 2, cacheWriteInputTokens: 0, outputTokens: turns * 3, reasoningOutputTokens: 0, totalTokens: turns * 13 },
      last: { inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 0, totalTokens: 13 }, modelContextWindow: 456789 } } });
    send({ method: 'item/completed', params: { threadId: sessionId, turnId: activeTurn,
      item: { id: `item-${turns}`, type: 'agentMessage', phase: 'final_answer', text: 'PACKAGED_CODEX_OK' } } });
    send({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: activeTurn, status: 'completed', durationMs: 2 } } });
    return;
  } else if (message.method === 'turn/interrupt') {
    send({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: activeTurn, status: 'interrupted' } } });
  } else if (message.method === 'account/read') result = { account: { type: 'chatgpt', email: 'private-offline-fixture' } };
  else if (message.method === 'account/rateLimits/read') result = {};
  if (message.id !== undefined) send({ id: message.id, result });
});
reader.on('close', () => process.exit(0));
