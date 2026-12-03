import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [, , cli, ...args] = process.argv;
const output = process.env.AGENTRIX_FAKE_OUTPUT;
const file = name => path.join(output, name);
const firstLine = text => text.includes('\n') ? text.slice(0, text.indexOf('\n')) : text;
const log = value => fs.appendFileSync(file(cli + '-trace.jsonl'), JSON.stringify({ at: Date.now(), ...value }) + '\n');
const versions = { claude: '2.1.317 (Claude Code)', codex: 'codex-cli 0.166.0', agy: 'agy 1.5.18' };
const require = createRequire(import.meta.url);
if (process.env.AGENTRIX_STAND_IN_ECHO) require('./stand-in-echo.cjs')();
assert.ok(output && versions[cli]);

if (args.includes('--version')) console.log(versions[cli]);
else if (cli === 'codex' && process.env.AGENTRIX_RUN_ID) codexRole();
else if (cli === 'codex') require('./claude-sdk-cli.cjs');
else if (cli === 'agy' && args.includes('acp')) acp();
else if (cli === 'claude') await claude();

function acp() {
  const sessionId = randomUUID();
  let owner = false;
  const options = [
    { id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
    { id: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high' }] },
    { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }] },
  ];
  createInterface({ input: process.stdin }).on('line', async line => {
    const { id, method, params } = JSON.parse(line);
    const instruction = params?._meta?.antigravity?.systemPrompt?.append;
    log({ method, ...(params?.configId === 'model' && { model: params.value }),
      ...(params?.mcpServers?.length && { ownerStart: true, hasHandoff: typeof instruction === 'string' && instruction.includes('/lead-switch/') }) });
    let result = {};
    if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } };
    if (method === 'session/list') result = { sessions: [] };
    if (method === 'session/new') {
      if (params.mcpServers?.length) while (fs.existsSync(file('hold-target'))) await delay(40);
      result = { sessionId, configOptions: options };
    }
    if (method === 'session/set_config_option') {
      options.find(option => option.id === params.configId).currentValue = params.value;
      result = { configOptions: options };
    }
    if (method === 'session/prompt') result = { stopReason: 'end_turn' };
    const requiresLogin = ['session/list', 'session/new'].includes(method) && fs.existsSync(file('agy-signed-out'));
    const reply = requiresLogin ? { error: { code: -32000, message: 'Authentication required' } } : { result };
    // Ready once the owner session is open and again after each change to it: the program sends no configuration call
    // for a model or effort that is already current, so no single call can mark the end of its startup.
    if (method === 'session/new' && params.mcpServers?.length && reply.result) owner = true;
    if (owner && reply.result && ['session/new', 'session/set_config_option'].includes(method)) {
      log({ ready: true, sessionId, model: options.find(option => option.id === 'model').currentValue });
    }
    // The reply goes out after the mark, so a caller that has its answer can already read the mark.
    if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n');
  });
}

function codexRole() {
  const threadId = randomUUID(), turn = { id: randomUUID(), status: 'inProgress', items: [] };
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  let roleServer;
  createInterface({ input: process.stdin }).on('line', async line => {
    const { method, id, params } = JSON.parse(line);
    if (id === undefined) return;
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params.threadId) {
      send({ id, error: { code: -32602, message: 'Missing required threadId' } });
      return;
    }
    if (method === 'turn/start') {
      send({ id, result: { turn } });
      send({ method: 'turn/started', params: { threadId, turn } });
      log({ running: process.env.AGENTRIX_RUN_ID, pid: process.pid });
      while (fs.existsSync(file('hold-role'))) await delay(40);
      send({ method: 'item/completed', params: { threadId, turnId: turn.id,
        item: { id: 'answer', type: 'agentMessage', text: 'Fixture independent role completed.' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turn.id, status: 'completed' } } });
      log({ finished: process.env.AGENTRIX_RUN_ID });
      return;
    }
    if (method === 'turn/steer') {
      const text = params.input.find(part => part.type === 'text')?.text || '';
      const messageId = /message_id=([a-f0-9-]{36})/.exec(text)?.[1];
      send({ id, result: { turnId: turn.id } });
      if (messageId) await replyToOwner(roleServer, messageId);
      return;
    }
    let result = {};
    if (method === 'initialize') result = { userAgent: 'codex/0.166.0' };
    if (method === 'thread/start') {
      roleServer = params.config?.mcp_servers?.agentrix_role;
      const sandbox = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
      result = { thread: { id: threadId, turns: [] }, cwd: params.cwd, model: params.model, reasoningEffort: 'high',
        approvalPolicy: params.approvalPolicy, sandbox: { type: sandbox[params.sandbox] } };
      log({ roleSandbox: params.sandbox, approvalPolicy: params.approvalPolicy });
    }
    if (method === 'account/read') result = { account: { type: 'chatgpt', email: 'fixture@example.invalid' } };
    send({ id, result });
  });
}

async function replyToOwner({ command, args, env }, messageId) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'reply_owner', arguments: { message_id: messageId, text: 'Fixture role answered while working.' } } }) + '\n');
  assert.deepEqual(await closed, [0, null], stderr);
  const result = JSON.parse(stdout).result;
  assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
}

async function startIndependentRole(cwd) {
  const { run } = require('../../integration/dispatch.cjs');
  const { createRoleTools } = require('../../integration/role-tools.cjs');
  const { tools } = createRoleTools({ cwd, engine: run });
  const role = await tools.start_role({ seat: 'developer', title: 'Independent Codex fixture', brief: 'Wait until the switch is checked.', readOnly: true });
  log({ role: role.id });
}

async function claude() {
  const cwd = process.cwd(), resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  const sessionId = resume || randomUUID();
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl');
  const bootstrap = JSON.parse(fs.readFileSync(process.env.AGENTRIX_BOOTSTRAP, 'utf8'));
  const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
  const socket = process.platform === 'win32' && !bootstrap.pipeName.startsWith('\\') ? '\\\\.\\pipe\\' + bootstrap.pipeName : bootstrap.pipeName;
  const append = value => fs.appendFileSync(transcript, JSON.stringify({ cwd, sessionId, timestamp: new Date().toISOString(), ...value }) + '\n');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.appendFileSync(transcript, '');
  await new Promise((resolve, reject) => {
    const client = net.connect(socket);
    client.once('error', reject);
    client.once('connect', () => client.end(JSON.stringify({ projectId: bootstrap.projectId, sessionKey: bootstrap.sessionKey, type: 'agent-activity',
      agent: 'claude', state: 'session', sessionId, eventId: randomUUID(), sentAt: Date.now(), sessionSource: resume ? 'resume' : 'startup', transcriptPath: transcript }) + '\n'));
    client.once('close', resolve);
  });
  log({ sessionId, resume });
  const hook = async (kind, extra) => {
    const { url, headers } = settings.hooks[kind][0].hooks[0];
    assert.ok(new URL(url).hostname === '127.0.0.1');
    const response = await fetch(url, { method: 'POST', headers,
      body: JSON.stringify({ session_id: sessionId, transcript_path: transcript, ...extra }) });
    assert.equal(response.status, 200);
    const { hookSpecificOutput } = await response.json();
    if (hookSpecificOutput?.additionalContext) log({ routingNote: hookSpecificOutput.additionalContext });
  };
  const draw = (text = '') => process.stdout.write('\x1b[2J\x1b[HClaude Code v2.1.317\r\n' +
    '\u2500'.repeat(32) + '\r\n\u276f ' + firstLine(text).slice(0, 70) + '\r\n' + '\u2500'.repeat(32) + '\r\n');
  terminalInput(draw, async prompt => {
    log({ prompt, sessionId });
    const promptId = randomUUID();
    await hook('UserPromptSubmit', { prompt, prompt_id: promptId });
    append({ type: 'user', uuid: promptId, message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
    const hold = prompt === 'Hold this owner turn' ? 'hold-turn' : null;
    while (hold && fs.existsSync(file(hold))) await delay(40);
    if (prompt === 'Start the independent role') await startIndependentRole(cwd);
    if (hold === 'hold-turn' && fs.existsSync(file('hold-background'))) {
      const task = { agent_id: randomUUID(), agent_type: 'developer', prompt_id: promptId };
      await hook('SubagentStart', task);
      void (async () => {
        while (fs.existsSync(file('hold-background'))) await delay(40);
        await hook('SubagentStop', task);
        log({ backgroundFinished: true });
      })().catch(error => log({ error: error.message }));
    }
    const reply = 'Fixture reply to ' + prompt;
    append({ type: 'assistant', uuid: randomUUID(), parentUuid: promptId, effort: 'high', message: { id: randomUUID(), role: 'assistant',
      model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] } });
    log({ turnFinished: prompt, sessionId });
    await hook('Stop', { stop_hook_active: false, prompt_id: promptId });
    draw();
  });
}

const pasteStart = '\x1b[200~', pasteEnd = '\x1b[201~';
function terminalInput(draw, submit) {
  let buffer = '', draft = '', pasting = false, turns = Promise.resolve();
  process.stdin.setRawMode?.(true);
  process.stdin.setEncoding('utf8');
  draw();
  process.stdin.on('data', data => {
    buffer += data;
    while (buffer) {
      const marker = pasting ? pasteEnd : pasteStart;
      if (buffer.startsWith(marker)) { buffer = buffer.slice(marker.length); pasting = !pasting; continue; }
      if (marker.startsWith(buffer)) break;
      if (!pasting && buffer.startsWith('\x1b[')) {
        // xterm answers terminal queries when a renderer attaches again.
        const reply = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(buffer);
        if (!reply) break;
        buffer = buffer.slice(reply[0].length);
        continue;
      }
      const char = buffer[0];
      buffer = buffer.slice(1);
      if (!pasting && (char === '\r' || char === '\n')) {
        const prompt = draft.trim();
        draft = '';
        if (prompt) turns = turns.then(() => submit(prompt)).catch(error => { log({ error: error.message }); process.exit(1); });
      } else if (!pasting && char === '\x15') { draft = ''; draw(); }
      else if (pasting || char >= ' ') draft += char;
    }
    if (draft && !pasting) draw(draft);
  });
}

