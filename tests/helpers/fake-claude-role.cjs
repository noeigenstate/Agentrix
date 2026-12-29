// The one stand-in for a Claude role. It plays main's Agent SDK broker ('claude-sdk.run') as the dispatch helper hears it over
// the control channel, the only way a Claude role runs; no process and no Claude Code is started.
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { loadWithStubs } = require('./load-with-stubs.cjs');
const { roleResultServer } = require('../../integration/role-artifacts.cjs');

const HELPER = require.resolve('../../integration/dispatch.cjs');

function writeBootstrap(file, fields = {}) {
  fs.writeFileSync(file, JSON.stringify({ pipeName: 'synthetic-pipe', controlAddress: 'synthetic', controlCapability: 'synthetic',
    projectId: 'synthetic', sessionKey: 'synthetic-key', ...fields }), { mode: 0o600 });
  return file;
}

// What the broker sends for one record of a Claude Code session (electron/features/claude-sdk/normalize.cjs).
function brokerEvents(record) {
  if (record.parent_tool_use_id) return [];
  const content = record.message?.content;
  if (record.type === 'system') return [['routing.updated', { observed: { model: record.model ?? null, effort: record.effort ?? null,
    fast: record.fast_mode_state ? record.fast_mode_state === 'on' : null } }]];
  if (record.type === 'user') return typeof content === 'string'
    ? [['item.upsert', { kind: 'user-message', content: { clientMessageId: record.uuid, text: content } }, { itemId: record.uuid }]] : [];
  if (record.type === 'assistant') return [['routing.updated', { observed: { model: record.message.model } }],
    ...(content ?? []).filter(part => part.type === 'text').map(({ text }) =>
      ['item.upsert', { kind: 'agent-message', status: 'completed', content: { text, phase: 'commentary' } }])];
  const usage = record.usage ?? {};
  return [
    ['usage.updated', { input: usage.input_tokens, cacheWrite: usage.cache_creation_input_tokens, cachedInput: usage.cache_read_input_tokens,
      output: usage.output_tokens, costUsdMicros: record.total_cost_usd === undefined ? undefined : record.total_cost_usd * 1e6 }],
    ['item.upsert', { kind: 'agent-message', status: 'completed', content: { text: record.result } }],
    ['turn.completed', { status: record.is_error ? 'failed' : 'completed' }]];
}

// The real helper with this broker behind its control channel. `work(role)` is one run of the role: it may return the run's status,
// and what it throws refuses the run. `onFrame` gets every event for the app, `refuseStop` is why a stop fails, and `stub` replaces
// further modules.
function dispatchWithClaudeRole({ session = randomUUID(), work = () => {}, onFrame, refuseStop, stub = (name, load) => load(name) } = {}) {
  return loadWithStubs(HELPER, (name, load) => {
    if (name.endsWith('dispatch-outbox.cjs') && onFrame) {
      const outbox = stub(name, load);
      return { ...outbox, eventSink: (...args) => new Proxy(outbox.eventSink(...args),
        { apply(send, self, [event, ...rest]) { onFrame(event); return send(event, ...rest); } }) };
    }
    if (!name.endsWith('dispatch-control.cjs')) return stub(name, load);
    return { ...load(name), connectDispatchControl: async ({ onEvent, runId }) => {
      const stopped = Promise.withResolvers(), delivered = [];
      let begun = false, ended = false;
      const push = (type, payload = {}, fields = {}) => {
        if (type === 'turn.started') begun = true;
        if (type === 'turn.completed') ended = true;
        onEvent({ type, payload, providerSessionId: session, turnId: 'turn', ...fields });
      };
      const record = value => {
        const events = brokerEvents(value);
        if (!begun && value.type !== 'system') push('turn.started');
        for (const event of events) push(...event);
        if (!begun) push('turn.started');
      };
      return { connected: true, close() {}, async request(method, payload = {}) {
        if (method === 'resources.hold') return {};
        if (method === 'control.finish') return { status: 'completed' };
        if (method === 'control.deliver' && payload.type === 'stop') {
          if (refuseStop) throw new Error(refuseStop);
          stopped.resolve('interrupted');
          return 'delivered';
        }
        if (method === 'control.deliver') { delivered.push(payload.messageId); return 'queued'; }
        if (method !== 'claude-sdk.run') throw new Error(`Unexpected request: ${method}`);
        push('path.changed', { selected: 'subscription' });
        const role = { runId, payload, session, delivered, push, record, stopped: stopped.promise,
          server: roleResultServer(HELPER, runId, payload.roleResultFolder) };
        const status = await Promise.race([work(role), stopped.promise]) ?? 'completed';
        if (begun && !ended) push('turn.completed', { status });
        return { status };
      } };
    } };
  });
}

// The lines a fixture gives its worker: a session record, a wait, or a file the role writes in `cwd`.
async function playLines({ record }, lines, cwd) {
  for (const line of lines) {
    if (line.delay) await delay(line.delay);
    if (line.write) {
      const file = path.resolve(cwd, line.write);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, line.text ?? '');
    } else record(line.record);
  }
}

// The role's own finish_role call, through the result server it is given.
function finishRole({ server }, args) {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'finish_role', arguments: { deadEnds: [], risks: [], ...args } } };
  const reply = execFileSync(server.command, server.args, { input: JSON.stringify(request) + '\n', encoding: 'utf8',
    env: { ...process.env, ...server.env }, windowsHide: true });
  return JSON.parse(JSON.parse(reply).result.content[0].text);
}

module.exports = { dispatchWithClaudeRole, writeBootstrap, playLines, finishRole };
