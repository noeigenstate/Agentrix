// A background task whose end was never seen refuses /new only until the owner has pressed Stop.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const ASK_AGAIN = { message: '后台任务还在运行。再新建一次对话，就会停止它并开始新对话。' };
const PRESS_STOP = { message: '后台任务还在运行，请先按停止，再开始新对话。' }, WAIT = { message: '请等待当前任务结束后再开始新对话。' };
const unused = { facts: () => [], usage: { summary: () => ({}) } };

function open(t, agent, create) {
  const clock = { now: 1000 };
  const router = createRouter({ now: () => clock.now, claude: unused, [agent]: { ...unused, create }, settings: { get: () => ({}) }, emit() {},
    resolveSpec: id => ({ agent, owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, cwd: os.tmpdir(), model: 'A', env: {} }) });
  t.after(() => router.close());
  const sid = () => router.snapshot('pane').runtimeSessionId;
  return { clock, router, sid, stop: options => router.interrupt('pane', sid(), options), renew: () => router.newConversation('pane', sid()),
    send: text => router.send('pane', sid(), { clientMessageId: text, text, images: [] }, 'owner') };
}

// A scripted conversation: a message begins a turn, and what a turn starts in the background is never seen to end.
async function scripted(t, agent) {
  const processes = [];
  const f = open(t, agent, (spec, emit) => {
    const api = createEventStream(spec, emit), row = { alive: false, count: 0, stops: [] };
    let state = 'starting';
    const say = value => { state = value; api.publish('session.state', { state, reason: null }); };
    Object.assign(row, {
      item(itemId, kind, status) { api.publish('item.upsert', { kind, status, content: { command: 'serve', text: '' } }, { itemId }); },
      start(id) { row.item(id, 'command', 'in-progress'); row.count++; row.item(id, 'command', 'completed'); },
      end(status = 'completed') { api.publish('turn.completed', { status }); api.turn(null); say('idle'); }, say });
    const start = async () => { row.alive = true; processes.push(row); api.provider(`c${processes.length}`); say('idle'); return { providerSessionId: `c${processes.length}` }; };
    return { start, resume: start, prepareResume() {}, activity: () => ({ known: true, count: row.count }),
      snapshot: () => ({ ...api.snapshot(), state, requests: [] }),
      async interrupt(options) { row.stops.push(options); },
      async send({ clientMessageId }) {
        say('running'); api.turn(clientMessageId); api.publish('turn.started', { origin: 'user', clientMessageId });
        return { clientMessageId, status: 'consumed' };
      },
      async close() { row.alive = false; say('stopped'); } };
  });
  await f.router.start('pane', { agent });
  return Object.assign(f, { processes, now: () => processes.at(-1) });
}

for (const agent of ['claude', 'codex', 'agy']) {
  test(`${agent}: /new names Stop while background work runs, and after Stop ends that process and goes on in a new one`, async t => {
    const f = await scripted(t, agent), first = f.sid();
    await f.send('one'); f.now().start('job');
    await assert.rejects(f.renew(), WAIT, 'a turn is waited for');
    f.now().end();
    await assert.rejects(f.renew(), ASK_AGAIN);
    await f.stop({ keepQueue: true });
    await assert.rejects(f.renew(), ASK_AGAIN, 'a message sent at once is no Stop, and a repeat at once is a held key');
    await f.stop();
    assert.equal(f.processes[0].stops.length, 2, 'a stop with no turn running reaches the runtime');
    const { runtimeSessionId } = await f.renew();
    assert.notEqual(runtimeSessionId, first);
    assert.deepEqual(f.processes.map(row => row.alive), [false, true]);
    assert.equal((await f.send('two')).status, 'consumed');
  });

  test(`${agent}: a Stop covers the turn it met and later turns that start nothing, not work started after it`, async t => {
    const f = await scripted(t, agent);
    await f.send('one'); f.now().item('job', 'command', 'in-progress');
    await f.stop();
    f.now().count++; f.now().item('job', 'command', 'completed');
    await assert.rejects(f.renew(), WAIT, 'the stopped turn has not ended yet');
    f.now().end('interrupted');
    await f.send('two'); f.now().item('words', 'agent-message', 'in-progress'); f.now().end();
    await f.send('three'); f.now().start('later'); f.now().end();
    await assert.rejects(f.renew(), ASK_AGAIN);
    await f.stop();
    await f.send('four'); f.now().item('words-2', 'agent-message', 'in-progress'); f.now().end();
    await f.renew();
    assert.deepEqual(f.processes.map(row => row.alive), [false, true]);
  });
}

test('asking again after the refusal ends the background work; a turn in between asks anew', async t => {
  const f = await scripted(t, 'agy');
  await f.send('one'); f.now().start('job'); f.now().end();
  await assert.rejects(f.renew(), ASK_AGAIN);
  f.clock.now += 999; await assert.rejects(f.renew(), ASK_AGAIN);
  await f.send('two'); f.now().end(); f.clock.now += 5000;
  await assert.rejects(f.renew(), ASK_AGAIN);
  f.clock.now += 1000; await f.renew();
  assert.deepEqual(f.processes.map(row => row.alive), [false, true]);
});

test('background work that asks the owner names Stop too', async t => {
  const f = await scripted(t, 'claude');
  await f.send('one'); f.now().start('job'); f.now().end(); f.now().say('waiting');
  await assert.rejects(f.renew(), PRESS_STOP);
});

test('claude: a background task that never confirms its stop does not hold /new once the owner pressed Stop', async t => {
  const fake = fakeSdk({ auto: false, uniqueSessions: true }), { query } = fake.sdk;
  fake.sdk.query = input => Object.assign(query(input), { stopTask: async () => { throw new Error('unconfirmed'); } });
  const f = open(t, 'claude', (spec, emit) => createClaudeSession(spec, emit, { loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath, credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }));
  await f.router.start('pane', { agent: 'claude' });
  await f.send('one');
  await waitFor(() => fake.inputs.length, 'the message is read');
  fake.emit({ type: 'system', subtype: 'task_started', task_id: 'task', run_id: 'job' });
  fake.emit({ type: 'result', uuid: 'result', user_message_uuid: 'one', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await waitFor(() => f.router.snapshot('pane').events.some(event => event.type === 'turn.completed'), 'the turn ends');
  await assert.rejects(f.renew(), ASK_AGAIN);
  await f.stop();
  await f.renew();
  assert.deepEqual([fake.closes.length, fake.closes[0] === fake.calls[0]], [1, true]);
  assert.equal((await f.send('two')).status, 'queued');
  assert.deepEqual([fake.calls.length, fake.closes.length], [2, 1]);
});
