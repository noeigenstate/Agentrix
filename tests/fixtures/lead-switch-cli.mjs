import assert from 'node:assert/strict';
import fs from 'node:fs';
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
const log = value => fs.appendFileSync(file(cli + '-trace.jsonl'), JSON.stringify({ at: Date.now(), ...value }) + '\n');
const versions = { claude: '2.1.317 (Claude Code)', codex: 'codex-cli 0.166.0', agy: 'agy 1.5.18' };
const require = createRequire(import.meta.url);
if (process.env.AGENTRIX_STAND_IN_ECHO) require('./stand-in-echo.cjs')();
assert.ok(output && versions[cli]);

if (args.includes('--version')) console.log(versions[cli]);
else if (cli === 'codex' && process.env.AGENTRIX_RUN_ID) codexRole();
else if (cli === 'codex') require('./claude-sdk-cli.cjs');
else if (cli === 'agy' && args.includes('acp')) acp();
// Claude runs in the app (beta.8): the offline SDK peer answers in echo mode, traced in claude-trace.jsonl.
else if (cli === 'claude') { process.env.AGENTRIX_FAKE_ECHO = '1'; require('./claude-sdk-cli.cjs'); }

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
