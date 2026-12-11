const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');

function session(kind, dependencies) {
  const states = [];
  const spec = { agent: 'claude', owner: 'gui', kind, runtimeSessionId: randomUUID(), terminalId: 'terminal', projectId: 'project', cwd: __dirname };
  const emit = event => { if (event.type === 'session.state') states.push(event.payload.state); };
  return { states, session: createClaudeSession(spec, emit, { loadSdk: async () => ({}), ...dependencies }) };
}

test('an SSH Claude channel that opens after close() is closed by the start, which says nothing more', async () => {
  const late = Promise.withResolvers(), connection = { closes: 0, close() { connection.closes++; } };
  connection.request = async () => ({ root: false });
  const { session: claude, states } = session('ssh', { launchRemote: () => late.promise });
  const starting = claude.start();
  await claude.close();
  late.resolve({ connection, cwd: '/srv/project' });
  await assert.rejects(starting, /会话已停止/);
  assert.equal(connection.closes, 1, 'the late channel is closed');
  assert.equal(states.at(-1), 'stopped', 'no idle follows the stop');
});

test('a Claude start whose SDK loads after close() stops there and never reports idle', async () => {
  const late = Promise.withResolvers(), loading = Promise.withResolvers();
  const loadSdk = () => { loading.resolve(); return late.promise; };
  const { session: claude, states } = session('local', { resolveExecutable: async () => 'claude', loadSdk });
  const starting = claude.start();
  // The close comes while the start waits on the SDK it asked for.
  await loading.promise;
  await claude.close();
  late.resolve({});
  await assert.rejects(starting, /会话已停止/);
  assert.equal(states.includes('idle'), false);
});
