require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { run } = require('../integration/dispatch.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');

test('an accepted unread Codex steer resumes the same thread once before helper exit', { timeout: 15000 }, async t => {
  const lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-unread-codex-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const git = args => execFileSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true });
  initMemoryTestGit(root); fs.writeFileSync(path.join(root, '.gitignore'), '.dispatch/\n'); git(['add', '.gitignore']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture']);
  const work = path.join(root, '.dispatch'); fs.mkdirSync(work);
  const log = path.join(work, 'wire.jsonl'), brief = path.join(work, 'brief.md'), out = path.join(work, 'answer.md'), bootstrap = path.join(work, 'bootstrap.json');
  fs.writeFileSync(brief, 'Initial task');
  const control = createDispatchControl({ resolveRun: auth => auth.capability === 'offline-capability' ? {
    runId: auth.runId, projectId: 'p', cwd: root, allow: [], agent: 'codex', readOnly: true,
  } : null });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  const project = { id: 'p', kind: 'local', path: root };
  const memoryErrors = [], memory = createMainMemory({ userData: work, report: reason => memoryErrors.push(reason) });
  // The record is what this test reads, however slow the machine: only the test's own time limit ends the wait.
  const facts = createRunFacts({ memory, projectOf: () => project, wait: 2 ** 31 - 1 });
  lifetime.defer('flush project memory', () => memory.flush());
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, controlCapability: 'offline-capability', sessionKey: 'offline-key', projectId: 'p', pipeName: 'offline-absent-events' }));
  const started = Promise.withResolvers(), peers = [];
  let stdout = '', finished = false;
  const activity = [];
  const diagnostics = () => [stdout, ...memoryErrors, ...peers.map(({ child, stdout, stderr }) =>
    `Fake Codex pid=${child.pid} exit=${child.exitCode} signal=${child.signalCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`)].join('\n');
  const result = run(['codex', '--role', 'review', '--title', 'Unread correction', '--model', 'synthetic-model', '--effort', 'high',
    '--cwd', root, '--brief', brief, '--out', out], { env: { PATH: '', HOME: work, USERPROFILE: work, CODEX_HOME: work,
    AGENTRIX_BOOTSTRAP: bootstrap, SYNTHETIC_CODEX_MODE: 'unread-worker', SYNTHETIC_CODEX_LOG: log },
    stdout: { write: value => { stdout += value; } },
    detached: { id: randomUUID(), admitted() {}, activity: evidence => activity.push(evidence) },
    onEvent: event => { if (event.type === 'dispatch.started') started.resolve(event.id); },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
    launch(file, args, options) {
      const child = lifetime.child(spawn(file, args, options)), peer = { child, stdout: '', stderr: '' };
      peers.push(peer);
      for (const stream of ['stdout', 'stderr']) child[stream]?.on('data', chunk => { peer[stream] = (peer[stream] + chunk).slice(-4096); });
      return child;
    },
  }).finally(() => { finished = true; });
  lifetime.defer('finish helper', async () => { if (!finished) control.close(); await lifetime.wait(result, 'Codex helper'); });
  const id = await lifetime.wait(Promise.race([started.promise, result.then(() => null)]), 'start synthetic Codex')
    .catch(error => { throw new Error(diagnostics(), { cause: error }); });
  assert.ok(id, diagnostics());
  const target = { terminalId: 'p', callId: `dispatch:${id}`, parentSessionId: 'planner', confirmed: true, local: true,
    route: 'dispatch', runId: id, cwd: root, projectPath: root, title: 'Unread correction' };
  const api = createInterventions({ resolve: () => target, pushControl: control.pushControl, facts });
  const receipt = await api.interveneAgent('p', target.callId, 'Handle this correction');
  assert.equal(await result, 0, diagnostics());
  assert.notEqual(receipt.recordingFailed, true, diagnostics());
  assert.ok(fs.existsSync(out), diagnostics());
  assert.equal(fs.readFileSync(out, 'utf8'), 'Correction handled', diagnostics());
  const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(requests.filter(value => value.method === 'thread/start').length, 1);
  const resumes = requests.filter(value => value.method === 'thread/resume' && value.params?.threadId);
  assert.equal(resumes.length, 1); assert.equal(resumes[0].params.threadId, 'synthetic-thread');
  const recorded = (await api.receipts('p', target.callId)).find(value => value.id === receipt.id);
  assert.ok(recorded, `Missing durable receipt ${receipt.id}\n${diagnostics()}`);
  assert.equal(recorded.status, 'consumed', diagnostics());
  assert.ok(activity.some(event => event.confirmedAt && event.lastMessageAt && event.commandRunning === false), diagnostics());
  assert.ok(activity.some(event => event.turnEndedAt), diagnostics());
  assert.ok(activity.some(event => event.processExitedAt), diagnostics());
});
