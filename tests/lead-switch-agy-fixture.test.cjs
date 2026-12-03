// The lead switch smoke waits for the fake Antigravity's ready mark. That mark must follow the program's real startup
// steps: a new session whose model and effort are already current gets no configuration call at all.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { initialize, openSession, configure } = require('../electron/features/agy-acp/session.cjs');

const fixture = path.join(__dirname, 'fixtures', 'lead-switch-cli.mjs');
const ownerServers = [{ name: 'agentrix_role', command: 'node', args: [], env: [] }];

function startFake(output) {
  const child = spawn(process.execPath, [fixture, 'agy', 'acp'], { env: { ...process.env, AGENTRIX_FAKE_OUTPUT: output },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const waiting = new Map();
  let next = 1;
  createInterface({ input: child.stdout }).on('line', line => {
    const { id, result, error } = JSON.parse(line);
    const reply = waiting.get(id);
    waiting.delete(id);
    if (error) reply?.reject(Object.assign(new Error('rpc_rejected'), { serverMessage: error.message }));
    else reply?.resolve(result);
  });
  const backendRequest = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { backendRequest, stop: () => { child.stdin.end(); child.kill(); } };
}

const trace = output => fs.readFileSync(path.join(output, 'agy-trace.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

for (const [name, spec] of [
  ['already current, so no configuration call', { model: 'gemini-4-neon', effort: 'high' }],
  ['the default model and effort', {}],
]) test(`the fake Antigravity marks the owner session ready after the program's own startup steps: ${name}`, async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-agy-fixture-'));
  const fake = startFake(output);
  t.after(() => { fake.stop(); fs.rmSync(output, { recursive: true, force: true }); });
  await initialize(fake);
  const session = await openSession(fake, { cwd: output, mcpServers: ownerServers });
  await configure(fake, session, spec);
  const rows = trace(output), ready = rows.findLast(row => row.ready);
  assert.ok(ready, 'the smoke would wait for a ready mark that never comes: ' + JSON.stringify(rows));
  assert.equal(ready.sessionId, session.sessionId);
  assert.equal(ready.model, 'gemini-4-neon');
  assert.ok(rows.indexOf(ready) > rows.findLastIndex(row => row.method), 'ready follows the last startup call');
});

test('the catalog session the program opens without role tools is never marked ready', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-agy-fixture-'));
  const fake = startFake(output);
  t.after(() => { fake.stop(); fs.rmSync(output, { recursive: true, force: true }); });
  await initialize(fake);
  await openSession(fake, { cwd: output, mcpServers: [] });
  assert.equal(trace(output).some(row => row.ready), false);
});
