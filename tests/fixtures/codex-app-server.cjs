// Stand-in contract (tests/fake-cli-contract.test.cjs): --version answers at once and writes nothing; AGENTRIX_STAND_IN_ECHO names the file that gets the arguments, --settings and hooks it was given.
if (process.env.AGENTRIX_STAND_IN_ECHO) require('./stand-in-echo.cjs')();
if (process.argv.includes('--version')) { console.log('codex-cli 0.166.0'); process.exit(0); }
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const mode = process.env.SYNTHETIC_CODEX_MODE || 'normal';
// Delays name individual RPC methods and apply only to the synthetic peer's replies.
const readDelays = JSON.parse(process.env.SYNTHETIC_CODEX_READ_DELAYS || '{}');
let threadId = 'synthetic-thread', turnId = 'turn-1', turns = 0, skillReads = 0, account = process.env.SYNTHETIC_CODEX_ACCOUNT;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => send({ method, params: { threadId, ...params } });
// A process of its own, like the shells and helpers the real CLI starts: it runs in the session's folder until something stops it.
// Node would put it in a job that ends with this process on Windows; Codex's own children have no such job, so neither has this one.
if (mode === 'grandchild') {
  const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'],
    { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' });
  fs.writeFileSync(process.env.SYNTHETIC_GRANDCHILD_PID, String(helper.pid)); helper.unref();
}
const SANDBOX_TYPES = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line), params = request.params || {};
  if (process.env.SYNTHETIC_CODEX_LOG) fs.appendFileSync(process.env.SYNTHETIC_CODEX_LOG, JSON.stringify(request) + '\n');
  if (!request.method) return;
  if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(request.method) && !params.threadId) {
    return send({ id: request.id, error: { code: mode === 'missing-steer' && request.method === 'turn/steer' ? -32601 : -32600,
      message: 'Invalid request: missing field `threadId`' } });
  }
  const refusesTier = params.serviceTier === 'ultrafast' && ['fast-only', 'standard-only'].includes(mode) || params.serviceTier === 'fast' && mode === 'standard-only';
  if (refusesTier && ['thread/start', 'thread/resume', 'turn/start'].includes(request.method)) {
    return send({ id: request.id, error: { code: -32602, message: 'Unsupported serviceTier ' + params.serviceTier } });
  }
  let result = {};
  if (request.method === 'initialize') result = { userAgent: mode === 'unknown-version' ? 'codex/9.99.0' : 'codex/0.166.0' };
  else if (request.method === 'windowsSandbox/readiness') result = { status: 'ready' };
  else if (request.method === 'command/exec') result = { exitCode: 0, stdout: params.cwd };
  else if (request.method === 'thread/start' || request.method === 'thread/resume') {
    if (mode === 'empty-thread' && request.method === 'thread/resume') return send({ id: request.id,
      error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } });
    threadId = params.threadId || threadId;
    if (mode === 'resume-frame-limit') return send({ id: request.id, result: { thread: { id: threadId, turns: [] }, sandbox: { type: SANDBOX_TYPES[params.sandbox || 'workspace-write'] }, padding: 'x'.repeat(4 * 1024 * 1024) } });
    if (mode.startsWith('long-') && request.method === 'thread/resume' && params.excludeTurns !== true) return send({ id: request.id, result: { thread: { id: threadId, turns: [] }, padding: 'x'.repeat(4 * 1024 * 1024) } });
    let sandbox = params.sandbox || 'workspace-write';
    if (mode === 'windows-sandbox' && params.config?.['windows.sandbox'] !== 'unelevated') sandbox = 'read-only';
    if (mode === 'sandbox-persist') {
      sandbox = params.sandbox || (fs.existsSync(process.env.SYNTHETIC_POLICY_FILE) ? JSON.parse(fs.readFileSync(process.env.SYNTHETIC_POLICY_FILE)).sandbox : 'read-only');
      fs.writeFileSync(process.env.SYNTHETIC_POLICY_FILE, JSON.stringify({ sandbox }));
    }
    result = { thread: { id: threadId, turns: [] }, cwd: params.cwd, model: params.model, serviceTier: params.serviceTier,
      reasoningEffort: params.config?.model_reasoning_effort, approvalPolicy: params.approvalPolicy || 'on-request', sandbox: { type: SANDBOX_TYPES[sandbox] } };
  } else if (request.method === 'turn/start') {
    if (mode === 'fast-only' || mode === 'standard-only') {
      notify('thread/settings/updated', { threadSettings: { model: params.model, effort: params.effort, serviceTier: params.serviceTier } });
    }
    if (mode === 'skill-catalog') notify('skills/changed', {});
    if (mode === 'sandbox-persist' && JSON.parse(fs.readFileSync(process.env.SYNTHETIC_POLICY_FILE)).sandbox === 'workspace-write') fs.writeFileSync(path.join(process.cwd(), 'synthetic-write-proof.txt'), 'workspace-write');
    turnId = 'turn-' + ++turns;
    if (mode === 'reset-retry-disconnect' && turns === 2) return process.exit(1);
    result = { turn: { id: turnId, status: 'inProgress', items: [] } };
    send({ id: request.id, result });
    notify('turn/started', result);
    if (mode === 'weekly-limit') {
      notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex',
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 200 },
        rateLimitReachedType: 'rate_limit_reached' } });
      if (turns === 2) {
        notify('turn/completed', { turn: { id: turnId, status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded' } } });
        return;
      }
    }
    if (mode.startsWith('reset-') && (turns === 1 || mode === 'reset-repeat')) {
      const items = [];
      if (mode.startsWith('reset-notification')) notify('account/rateLimits/updated', { rateLimits: { rateLimitReachedType: 'rate_limit_reached' } });
      if (mode === 'reset-consumed') notify('item/completed', { turnId, item: { type: 'userMessage', id: 'consumed', clientId: params.clientUserMessageId, content: params.input } });
      if (mode === 'reset-mid') {
        items.push({ type: 'agentMessage', id: 'already-worked', text: 'Work started' });
        notify('item/agentMessage/delta', { turnId, itemId: 'already-worked', delta: 'Work started' });
      }
      setTimeout(() => notify('turn/completed', { turn: { id: turnId, status: 'failed',
        ...(mode === 'reset-unknown' ? {} : { items }), error: { codexErrorInfo: 'usageLimitExceeded' } } }), 10);
      return;
    }
    notify('item/agentMessage/delta', { turnId, itemId: 'message-' + turns, delta: 'partial 汉字' });
    if (mode === 'approval') send({ id: 91, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'command', approvalId: 'a', command: 'echo example' } });
    if (mode === 'unread-worker' && params.input?.some(item => item.text?.includes('The owner says: '))) setTimeout(() => {
      notify('item/completed', { turnId, item: { type: 'userMessage', id: 'resumed-input', clientId: params.clientUserMessageId, content: params.input } });
      notify('item/completed', { turnId, item: { type: 'agentMessage', id: 'resumed-answer', text: 'Correction handled', phase: 'final_answer' } });
      notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
    }, 20);
    const completeTurn = () => {
      if (mode === 'structured') notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 13 },
        last: { inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 13 }, modelContextWindow: 456789 } });
      notify('item/completed', { turnId, item: { type: 'agentMessage', id: 'message-' + turns, text: 'final answer', phase: 'final_answer' } });
      notify('turn/completed', { turn: { id: turnId, status: mode === 'spend-limit' ? 'failed' : 'completed', durationMs: mode === 'structured' ? 123 : null,
        ...(mode === 'spend-limit' ? { error: { codexErrorInfo: 'usageLimitExceeded', message: 'Never expose this raw provider error' } } : {}) } });
    };
    if (mode === 'account-report') {
      // The test acknowledges the report before the peer completes the turn or changes accounts.
      process.once('message', command => {
        if (command === 'complete-turn') return completeTurn();
        if (command !== 'switch-account' || !process.env.SYNTHETIC_CODEX_NEXT_ACCOUNT) return;
        account = process.env.SYNTHETIC_CODEX_NEXT_ACCOUNT;
        notify('account/updated', {});
        notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 200 } } });
        process.once('message', command => { if (command === 'complete-turn') completeTurn(); });
      });
    } else if (mode === 'quick-usage' || mode === 'skill-catalog') completeTurn();
    else if (mode === 'worker') process.send?.('turn-ready');
    else if (!['hold', 'approval', 'unread-worker'].includes(mode)) setTimeout(completeTurn, 60);
    return;
  } else if (request.method === 'turn/steer') {
    if (mode === 'disconnect') return process.exit(1);
    if (mode === 'race') return send({ id: request.id, error: { code: -32602, message: 'Turn ended' } });
    if (params.expectedTurnId !== turnId) return send({ id: request.id, error: { code: -32602, message: 'Turn ended' } });
    result = { turnId };
    if (mode === 'unread-worker') setTimeout(() => {
      notify('item/completed', { turnId, item: { type: 'agentMessage', id: 'old-answer', text: 'Old answer', phase: 'final_answer' } });
      notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
    }, 20);
    if (mode === 'worker') {
      const complete = () => {
        notify('item/completed', { turnId, item: { type: 'userMessage', id: 'steered-input', clientId: params.clientUserMessageId, content: params.input } });
        notify('item/completed', { turnId, item: { type: 'agentMessage', id: 'message-1', text: params.input[0].text, phase: 'final_answer' } });
        notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
      };
      // The local control test acknowledges its receipt over IPC. The SSH fixture has no IPC channel.
      if (process.send) process.once('message', command => { if (command === 'complete-turn') complete(); });
      else setTimeout(complete, 20);
    }
  } else if (request.method === 'turn/interrupt') {
    notify('turn/completed', { turn: { id: turnId, status: 'interrupted' } });
  } else if (request.method === 'skills/list' && mode === 'missing-skills') return send({ id: request.id, error: { code: -32601, message: 'Unsupported method' } });
  // host-setup: the owner's Codex home configures one MCP server and one skill of its own beside a project's (agent-projection).
  else if (request.method === 'config/read' && mode === 'host-setup') result = { config: { mcp_servers: { node_repl: { command: 'node' }, project_tool: { command: 'tool' } } },
    origins: { 'mcp_servers.node_repl.command': { name: { type: 'user' } }, 'mcp_servers.project_tool.command': { name: { type: 'project' } } } };
  else if (request.method === 'skills/list' && mode === 'host-setup') result = { data: [{ cwd: process.cwd(), skills: [
    { name: 'owner-skill', enabled: true, scope: 'user', path: path.join(process.cwd(), 'owner', 'SKILL.md') },
    { name: 'repo-skill', enabled: true, scope: 'repo', path: path.join(process.cwd(), 'repo', 'SKILL.md') }] }] };
  else if (request.method === 'skills/list') result = { data: [{ cwd: process.cwd(), skills: mode === 'skill-catalog' ? [
    // The catalog's reads are counted (they name forceReload); the start's one read of the host's skills is not.
    { name: (params.forceReload === undefined ? 1 : ++skillReads) === 1 ? 'offline' : 'replacement', description: 'Offline skill', enabled: true, path: process.env.SYNTHETIC_SKILL_PATH },
    { name: 'disabled', enabled: false, path: process.env.SYNTHETIC_SKILL_PATH },
  ] : [] }] };
  else if (request.method === 'account/rateLimits/read') result = { rateLimits: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 100 } }, rateLimitResetCredits: { availableCount: 2 }, ordinaryUsageAllowed: true };
  else if (request.method === 'thread/read') result = { thread: { id: threadId, status: { type: 'idle' }, turns: [{ id: turnId, status: 'completed', items: [] }] } };
  else if (request.method === 'thread/list') result = { data: [{ id: threadId, cwd: params.cwd, preview: 'Remote history', updatedAt: 1000 }], nextCursor: null };
  else if (request.method === 'thread/turns/list') {
    if (mode.startsWith('long-')) {
      const total = mode === 'long-many' ? 1200 : mode === 'long-large' ? 60 : mode === 'long-mixed' ? 600 : 2, offset = Number(params.cursor || 0);
      const count = Math.min(params.limit, total - offset);
      result = { data: Array.from({ length: count }, (_, i) => ({ id: 'history-' + (total - offset - i), status: 'completed',
        items: params.itemsView === 'notLoaded' ? [] : [{ id: 'item-' + (total - offset - i), type: 'agentMessage',
          text: (['long-huge', 'long-mixed'].includes(mode) && offset + i === 0 ? 'x'.repeat(65 * 1024 * 1024) : mode === 'long-large' ? '汉'.repeat(200000) : 'small') + '-END' }] })),
        nextCursor: offset + count < total ? String(offset + count) : null, backwardsCursor: null };
    } else result = { data: [{ id: mode === 'race' ? turnId : 'history', status: 'completed', items: [] }], nextCursor: 'next-page', backwardsCursor: null };
  }
  else if (request.method === 'model/list') result = { data: [{ model: 'synthetic-model',
    ...(mode === 'ultrafast' && { serviceTiers: [{ id: 'priority' }, { id: 'ultrafast' }], supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }) }] };
  else if (request.method === 'account/usage/read') result = { tokenUsage: { totalTokens: 50 } };
  // A synthetic account only when a test names one; otherwise account/read stays empty (an account nobody named).
  else if (request.method === 'account/read' && account) result = { account: JSON.parse(account) };
  if (request.id === undefined) return;
  const delay = readDelays[request.method];
  const reply = () => send({ id: request.id, result });
  if (delay === 'hold') {
    const release = command => {
      if (command?.reply !== request.method) return;
      process.off('message', release);
      reply();
    };
    process.on('message', release);
    process.send({ heldRead: request.method });
  } else if (delay > 0) setTimeout(reply, delay);
  else reply();
});
