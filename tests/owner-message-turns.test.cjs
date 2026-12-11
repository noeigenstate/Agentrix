// The owner's words of a lead's turn (lead-runs.cjs), followed through the real Claude session (claude-sdk/session.cjs) and the
// session router: a message Claude Code keeps for its next turn belongs to that turn and never to the one running when it was
// written, a batch keeps the order it was sent in, an automatic turn stays Agentrix's until it takes the owner's words, and the
// turn's file never outlives its session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { readLeadTurn, leadTurnFile, trackLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { writeBootstrap, removeBootstrap } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SESSION_KEY = 'the-pane-session';
const SOON = 5000;

function claudeLead(t, sdk = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-owner-turns-')), fake = fakeSdk({ auto: false, ...sdk });
  const bootstrap = path.join(directory, 'pane.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ sessionKey: SESSION_KEY }), { mode: 0o600 });
  const runtime = createClaudeRuntime({ directory, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'fake-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  const router = createRouter({ claude: runtime, codex: {}, settings: { get: () => ({ monthlyBudgetUsd: 10 }) }, emit: () => {},
    resolveSpec: id => ({ terminalId: id, projectId: 'p', owner: 'gui', agent: 'claude', cwd: directory, bootstrapFile: bootstrap,
      sessionKey: SESSION_KEY, env: { PATH: '', HOME: directory, USERPROFILE: directory } }) });
  t.after(async () => { await router.close(); await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let session;
  const lead = {
    fake, bootstrap, router,
    async start() { session = (await router.start('pane', { agent: 'claude' })).runtimeSessionId; return session; },
    async send(id, text, source = 'owner') {
      const count = fake.inputs.length;
      await router.send('pane', session, { clientMessageId: id, text }, source);
      await waitFor(() => fake.inputs.length > count, `${id} written to the CLI`, SOON);
    },
    // A reply frame of the turn that took `ids`, in the order it took them (the CLI's last one is user_message_uuid).
    frame: (ids, extra) => ({ uuid: randomUUID(), session_id: fake.sessionId, parent_tool_use_id: null, user_message_uuid: ids.at(-1), user_message_uuids: ids, ...extra }),
    reply(ids) {
      fake.emit(lead.frame(ids, { type: 'stream_event', event: { type: 'message_start', message: { id: randomUUID(), content: [] } } }));
      fake.emit(lead.frame(ids, { type: 'assistant', message: { id: randomUUID(), model: 'claude-test', content: [{ type: 'text', text: 'working' }] } }));
    },
    async end(ids, queued = 0) {
      fake.emit(lead.frame(ids, { type: 'result', subtype: 'success', terminal_reason: 'completed', queued_turn_count: queued,
        total_cost_usd: 0, modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } }));
      await waitFor(() => !fs.existsSync(leadTurnFile(bootstrap)), 'the turn ends', SOON);
    },
    words: () => readLeadTurn(bootstrap)?.inputs.map(input => input.text),
  };
  return lead;
}

test('a message Claude Code keeps for its next turn belongs to that turn, and a batch keeps the order it was sent in', async t => {
  const lead = claudeLead(t);
  await lead.start();
  await lead.send('m1', 'Fix the login page');
  lead.reply(['m1']);
  const first = readLeadTurn(lead.bootstrap);
  assert.deepEqual([first.state, lead.words()], ['owner', ['Fix the login page']]);
  // Written while the turn runs; the CLI keeps both for its next turn (queued_turn_count), so this turn's words stay its own.
  await lead.send('m4', 'Also the signup page');
  await lead.send('m5', 'And keep the old URL');
  assert.deepEqual(lead.words(), ['Fix the login page'], 'a message only written is not taken by the running turn');
  await lead.end(['m1'], 2);
  // The next turn takes both as one batch: its first frames come before the reply that begins it here.
  lead.reply(['m4', 'm5']);
  await waitFor(() => lead.words()?.length === 2, 'the next turn holds the waiting messages', SOON);
  const next = readLeadTurn(lead.bootstrap);
  assert.notEqual(next.id, first.id);
  assert.deepEqual([next.state, lead.words()], ['owner', ['Also the signup page', 'And keep the old URL']]);
  await lead.end(['m4', 'm5']);
});

test('an automatic turn stays Agentrix\'s while the owner\'s message waits, and holds it once the turn takes it in', async t => {
  const lead = claudeLead(t);
  await lead.start();
  await lead.send('n1', `[Agentrix] Role run ${randomUUID()} has ended (completed). Read it with role_result and report to the owner.`, 'system');
  lead.reply(['n1']);
  await lead.send('m6', 'Stop the deploy');
  assert.deepEqual(readLeadTurn(lead.bootstrap), { ...readLeadTurn(lead.bootstrap), state: 'automatic', inputs: [] },
    'no role started now is handed the owner\'s waiting message');
  // Claude Code folds it into the running turn between tool rounds and says so on that turn's next reply.
  lead.fake.emit(lead.frame(['n1', 'm6'], { type: 'assistant', message: { id: randomUUID(), model: 'claude-test', content: [{ type: 'text', text: 'ok' }] } }));
  await waitFor(() => readLeadTurn(lead.bootstrap)?.state === 'owner', 'the folded message joins the turn', SOON);
  assert.deepEqual(lead.words(), ['Stop the deploy']);
  await lead.end(['n1', 'm6']);
});

test('no turn file outlives its session: a stop, a failure and a forget clear it, and a new start finds none', async t => {
  // A stopped CLI that answers the interrupt with no result: the stop is all the session hears of the turn.
  const lead = claudeLead(t, { interruptResult: false }), file = leadTurnFile(lead.bootstrap);
  const session = await lead.start();
  await lead.send('m1', 'First session words');
  const left = fs.readFileSync(file, 'utf8');
  await lead.router.stop('pane', session);
  assert.equal(fs.existsSync(file), false, 'a stop sends no turn end');
  await lead.start();
  await lead.send('m2', 'Second session words');
  lead.fake.fail(new Error('the CLI process ended'));
  await waitFor(() => lead.router.snapshot('pane')?.state === 'failed', 'the session fails', SOON);
  assert.equal(fs.existsSync(file), false, 'a failure sends no turn end');
  // What a crashed app run left beside the bootstrap is no turn of the next session.
  fs.writeFileSync(file, left, { mode: 0o600 });
  await lead.start();
  assert.equal(fs.existsSync(file), false);
  await lead.send('m3', 'Third session words');
  assert.ok(fs.existsSync(file));
  await lead.router.forget('pane');
  assert.equal(fs.existsSync(file), false);
});

test('a disconnected session ends its turn, and a new or removed bootstrap takes the turn file with it', t => {
  const record = { ownerInputs: new Map([['m', { text: 'words', images: [] }]]) };
  trackLeadTurn(record, { type: 'turn.started', payload: { origin: 'user', clientMessageId: 'm' } });
  assert.equal(trackLeadTurn(record, { type: 'session.state', payload: { state: 'disconnected', reason: null } }), true);
  assert.equal(record.leadTurn, null);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-turn-boot-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pane.json'), turn = leadTurnFile(file);
  const write = () => writeBootstrap({ file, eventServer: { name: 'pipe', address: 'pipe' }, projectId: 'pane', projectPath: directory, sessionKey: randomUUID() });
  for (const replace of [write, () => removeBootstrap(file)]) {
    fs.writeFileSync(turn, '{}', { mode: 0o600 });
    replace();
    assert.equal(fs.existsSync(turn), false);
  }
});
