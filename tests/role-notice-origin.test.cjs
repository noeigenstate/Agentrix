require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { run } = require('../integration/dispatch.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { adapterOf, adapterOfModel } = require('../electron/features/cli-adapters/registry.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { readRoomTimeline } = require('../electron/features/memory/room-timeline.cjs');
const { registerClaudeWorker, registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');

const reminder = '[Agentrix] A command has run for at least 5 minutes without a registered wait. Register it with long_wait or narrow the scope.';

test('backfill keeps role and lead reminders internal and preserves owner input and quotations', () => {
  using db = openMemoryDb(':memory:');
  const insert = db.prepare(`INSERT INTO timeline (id,kind,speaker_kind,speaker_agent,provider_session_id,body,provenance,occurred_at,recorded_at,metadata_json)
    VALUES (?,?,?,'claude','chat',?,?,1,1,'{"terminalId":"pane"}')`);
  const wait = `[Agentrix] Role wait ${randomUUID()}: the review role has run for 10 minutes excluding registered waits.`;
  const risk = `[Agentrix] Risk check ${randomUUID()}: high-risk changes reported.`;
  const pasted = `<pasted_content>\n[Agentrix notice ${randomUUID()}] ${risk}\n</pasted_content>`;
  for (const [id, body] of Object.entries({ wait, risk, reminder, pasted, quote: 'Check ' + wait, prose: '[Agentrix] What changed?' })) {
    insert.run(id, 'session_input', 'unknown', body, 'transcript_backfill');
  }
  insert.run('owner', 'owner_ask', 'owner', reminder, 'ipc_send');
  const segment = { providerSessionId: 'chat', agent: 'claude', runIds: [], endedAt: 10 };
  const { rows } = readRoomTimeline(db, { segment, terminalId: 'pane', limit: 10 });
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.is_internal])), { wait: 1, risk: 1, reminder: 1, pasted: 1, quote: 0, prose: 0, owner: 0 });
});

for (const [agent, model, ...flags] of [['claude', 'sonnet', '--permission', 'dontAsk'], ['agy', 'gemini-3.8-flash', '--read-only']]) {
  test(`${agent} delivers reminders to the runtime as internal and labels only owner corrections on resume`, { timeout: 15000 }, async t => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agx-notice-')));
    initMemoryTestGit(cwd);
    const control = createDispatchControl({ resolveRun: ({ runId, projectId }) => ({ runId, projectId, agent, cwd, allow: [], local: true }) });
    t.after(async () => { control.close(); await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 }); });
    const started = Promise.withResolvers(), inputs = [], providerSessionId = randomUUID();
    function create(spec, emit) {
      const event = (type, payload) => emit({ type, payload, providerSessionId, turnId: 'turn' });
      const finish = () => { event('turn.completed', { status: 'completed' }); event('session.state', { state: 'idle' }); };
      return { start() {}, resume() {}, close() {}, send(input) {
        inputs.push(input);
        if (inputs.length === 1 || spec.providerSessionId) {
          event('turn.started', { clientMessageId: input.clientMessageId });
          if (spec.providerSessionId) finish();
          else started.resolve({ runId: spec.runId, finish });
        }
        return { status: 'queued' };
      } };
    }
    const env = () => ({ PATH: '' });
    registerClaudeWorker({ control, env, claude: { create, apiState: () => ({ status: 'ready' }), route: () => ({ billing: 'subscription' }) } });
    registerAgyWorker({ control, env, adapterOf, adapterOfModel, runtimeOf: () => ({ create }) });
    const bootstrap = path.join(cwd, 'pane.json'), { address } = await control.listen();
    await fs.writeFile(bootstrap, JSON.stringify({ controlAddress: address, controlCapability: 'fixture', projectId: 'p', sessionKey: 'fixture' }), { mode: 0o600 });
    await fs.writeFile(path.join(cwd, 'brief'), 'Review', { mode: 0o600 });
    const result = run([agent, '--role', 'review', '--title', 'Review', '--model', model, '--effort', 'high', '--cwd', cwd, '--brief', 'brief', '--out', 'answer', ...flags],
      { env: { PATH: '', HOME: cwd, USERPROFILE: cwd, AGENTRIX_BOOTSTRAP: bootstrap }, stdout: null, launch: () => assert.fail('Unexpected CLI') });
    const { runId, finish } = await Promise.race([started.promise, result]);
    assert.ok(runId);
    for (const text of [reminder, 'Check again']) {
      const id = randomUUID();
      await projectTeam(cwd).queueControl(runId, { id, at: 1, text });
      await control.pushControl(runId, { messageId: id, type: 'intervene', text });
    }
    finish();
    assert.equal(await result, 0);
    assert.match(inputs[3].text, /(?:^|\n)\[Agentrix\] A command .*\n\nThe owner says: Check again/);
    assert.deepEqual(inputs.slice(1, 3).map(({ text, internal }) => [text, internal]), [[reminder, true], ['Check again', undefined]]);
  });
}
