// A role whose Claude Code may run background tasks (Settings, off by default): one process per conversation, and nothing of it left after its close.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

async function role(t, cli) {
  const fake = fakeSdk({ auto: false, cli, preflightSource: 'none', source: 'none', tokenSource: 'claude.ai' }), { query } = fake.sdk, events = [], stopped = [], seats = [], beside = [], waits = [];
  const timers = { setTimeout: (run, ms) => { waits.push(ms); return setTimeout(run, ms); }, clearTimeout };
  fake.sdk.query = input => (beside.push(fake.alive().length), Object.assign(query(input), {
    stopTask: async id => {
      if (fake.closes.includes(input)) throw new Error('Query closed before response received');
      stopped.push(id);
      fake.emit({ type: 'system', subtype: 'task_notification', task_id: id, run_id: 'job', status: 'stopped' });
    },
    setModel: async model => { seats.push(model); }, applyFlagSettings: async () => {} }));
  const session = createClaudeSession({ owner: 'dispatch', kind: 'local', cwd: os.tmpdir(), worktree: os.tmpdir(), allow: [], runtimeSessionId: 'r', runId: 'run', model: 'A',
    env: { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'agx-no-claude') } }, event => events.push(event), { loadSdk: async () => fake.sdk,
    timers, resolveExecutable: async () => process.execPath, credentials: { read: () => null }, audit() {}, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(async () => { await fake.kill(); await session.close(); });
  const turns = () => events.filter(event => event.type === 'turn.completed').length;
  const turn = async (text, task) => {
    const before = turns();
    await session.send({ clientMessageId: text, text, images: [] });
    await waitFor(() => fake.inputs.at(-1)?.uuid === text, `${text} is read`);
    if (task) fake.emit({ type: 'system', subtype: 'task_started', task_id: task, run_id: 'job' });
    fake.emit({ type: 'result', uuid: `${text} result`, user_message_uuid: text, subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
    await waitFor(() => turns() > before && session.snapshot().state === 'idle', `the turn ${text} ends`);
  };
  await session.start();
  return { fake, session, stopped, seats, turn, beside, waits };
}

test('a role’s background task keeps its Claude Code: a further turn and a new model reach the same one, and the close stops the task first', async t => {
  const f = await role(t);
  await f.turn('one', 'task');
  assert.deepEqual([f.session.activity().count, f.fake.closes.length], [1, 0], 'the turn’s end leaves the process to its task');
  await f.turn('two');
  await f.session.applyRouting({ model: 'B', effort: 'high', fast: false });
  await f.turn('three');
  assert.deepEqual([f.fake.calls.length, f.seats, f.stopped], [1, ['B'], []]);
  await f.session.close();
  assert.deepEqual([f.stopped, f.fake.closes.length], [['task'], 1]);
});

test('a role without background tasks still ends its Claude Code with each turn, and the next one waits until that has exited', async t => {
  const f = await role(t, 'stays');
  await f.turn('one');
  assert.deepEqual([f.fake.closes.length, f.fake.alive().length], [1, 1]);
  const next = f.turn('two');
  await waitFor(() => f.waits.includes(10_000), 'the next turn waits for the exit');
  await f.fake.kill();
  await next;
  assert.deepEqual([f.fake.calls.length, f.fake.alive().length, f.beside], [2, 1, [0, 0]], 'no second process beside the first');
});
