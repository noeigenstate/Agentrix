const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
let options, outcome;
before(async () => { ({ options, outcome } = await import('../scripts/ui-acceptance.mjs')); });

test('a release can inspect all changed views or a named subset in order', () => {
  assert.deepEqual(options([]).names, ['mentions', 'directory', 'member-window', 'member-stop', 'stuck', 'memory', 'results', 'routing', 'picture-mention', 'receipts', 'native-notice', 'wake', 'narrow-report', 'other-windows', 'reading-width']);
  const exe = 'packaged app';
  assert.deepEqual(options(['--executable', exe, 'stuck', 'mentions', 'stuck']), { executable: exe, names: ['stuck', 'mentions'] });
  assert.throws(() => options(['toString']), /未知界面/);
  assert.throws(() => options(['--executable']));
});

test('the conversation column is 800px up to a panel of about 950px, then 84% of it up to 1200px, inside the panel margins', async () => {
  const { columnWidth } = await import('../scripts/ui-acceptance-views.mjs');
  assert.deepEqual([800, 900, 1200, 1600, 2560].map(panel => Math.round(columnWidth(panel, 38))), [712, 800, 1008, 1200, 1200]);
});

test('missing evidence and failed setup cannot approve a view', () => {
  const row = { screenshot: 'view.png', checks: [{ pass: true }] };
  assert.equal(outcome(row), '通过');
  assert.equal(outcome({ ...row, screenshot: null }), '未验');
  assert.equal(outcome({ ...row, checks: [] }), '未验');
  assert.equal(outcome({ ...row, error: 'dialog did not open' }), '未验');
  assert.equal(outcome({ ...row, checks: [...row.checks, { pass: false }] }), '失败');
});

async function roomFixture(t) {
  const { installFixture } = await import('./fixtures/ui-acceptance.mjs');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-room-view-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const workspace = { projects: [{ id: 'room', path: folder, terminals: [{ id: 'pane' }] }] };
  let data;
  await installFixture({ evaluate: async (_install, fixture) => { data = fixture; } }, { evaluate: async () => ({ value: workspace }) }, 'room');
  return data;
}

test('a room progress link opens the same running call and record as its stuck member', async t => {
  const data = await roomFixture(t);
  const member = data.roomMembers.find(member => member.stuck?.reason === 'silent');
  const runId = member.running[0].runId;
  const item = data.workspace.projects[0].terminals[0].agentUsage.calls[0].items.find(item => item.id === 'dispatch:' + runId);
  const record = data.runs.find(run => run.runId === runId);
  assert.equal(item.stuck.runId, runId);
  assert.equal(record.state, 'running');
  assert.ok(record.steps[0].said);
  assert.deepEqual(data.runs.find(run => run.runId === 'reviewer').steps, []);
});

test('recorded messages to roles keep their words and carry each role\'s receipt, failed only when none arrived', async t => {
  const { receipts } = await import('./fixtures/ui-acceptance.mjs');
  const data = await roomFixture(t);
  const owned = data.entries.filter(entry => entry.speaker.kind === 'owner');
  assert.deepEqual(owned.map(entry => entry.blocks[0].text), receipts.map(sent => sent.text));
  assert.deepEqual(owned.map(entry => entry.deliveries.map(item => item.status)), [['delivered', 'started'], ['delivered', 'failed'], ['failed'], ['waiting'], ['queued']]);
  assert.deepEqual(owned.map(entry => entry.delivery ?? null), [null, null, 'failed', null, null]);
  assert.ok(owned.every(entry => entry.deliveries.every(item => item.status !== 'failed' || item.reason)));
});
