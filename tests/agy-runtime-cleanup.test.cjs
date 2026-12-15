const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createRequests } = require('../electron/features/agy-acp/requests.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { readUsage } = require('../electron/features/agy-acp/usage-reader.cjs');

test('clearing approvals whose answers cannot be written still clears every one and does not throw', () => {
  const published = [];
  const rpc = { closed: false, respond() { throw Object.assign(new Error('frame_limit'), { code: 'frame_limit' }); } };
  const requests = createRequests({ spec: { owner: 'gui', permissions: 'ask' }, rpc, events: { publish: type => published.push(type) },
    providerSessionId: () => 's', active: () => true, setState() {} });
  for (const id of ['1', '2']) requests.open({ id, method: 'session/request_permission', params: { sessionId: 's',
    toolCall: { toolCallId: id, name: 'read_file', rawInput: { AbsolutePath: '/x' } }, options: [{ kind: 'allow_once', optionId: 'a' }, { kind: 'reject_once', optionId: 'r' }] } });
  assert.equal(requests.snapshot().length, 2);
  requests.clear();
  assert.deepEqual(requests.snapshot(), []);
  assert.equal(published.filter(type => type === 'request.resolved').length, 2);
});

test('a cancelled local model probe starts no agy', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cleanup-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let launched = 0;
  const runtime = createAgyRuntime({ dataDir, resolveExecutable: async () => { launched++; return null; } });
  await assert.rejects(runtime.models({ cwd: dataDir, env: {} }, { signal: AbortSignal.abort() }), { code: 'session_closed' });
  assert.equal(launched, 0);
});

test('a usage read keeps its own reason when stopping the CLI fails', async () => {
  const spawnProcess = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
    queueMicrotask(() => child.emit('error', new Error('spawn agy ENOENT')));
    return child;
  };
  const result = await readUsage({ env: {}, locate: () => 'agy', spawnProcess, stopChild: async () => { throw new Error('process_stop_timeout'); } });
  assert.equal(result.reason, '无法启动 agy。');
});
