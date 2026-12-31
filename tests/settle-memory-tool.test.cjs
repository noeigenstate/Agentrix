// The lead's settle_memory tool, the place a note is proposed with, and the drafts named at the end of a handback notice.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('./fixtures/team-isolation.cjs');
const { createRoleMemoryTools, createRoleTools } = require('../integration/role-tools.cjs');
const { createRoleArtifacts, createRoleResultTools, readRoleResultFile } = require('../integration/role-artifacts.cjs');
const { bindRoleConversation, isNoticeText, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { memoryFinalInput, saveRoleHandback } = require('../electron/features/agents/dispatch-memory.cjs');
const { draftLines } = require('../electron/features/native-session/role-batches.cjs');
const { fixture, pitfall, startRole } = require('./helpers/team-memory.cjs');

const place = { file: 'src/api/cache.js', line_text: 'module.exports = new Map();' };
const anchor = { type: 'file', ref: place.file, detail: place.line_text };
const deadEnd = { tried: 'Clear the map', failedBecause: 'Readers hold it', constraint: 'Keep the map', paths: ['src/api/**'] };

// A lead bound to a conversation, over a stand-in of the writer's settleEntries.
function boundLead(f, settleEntries) {
  const runtime = path.join(f.root, 'runtime-a1');
  fs.mkdirSync(runtime, { mode: 0o700 });
  const bootstrap = path.join(runtime, 'pane.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'pane', projectPath: f.cwd, sessionKey: randomUUID() }), { mode: 0o600 });
  fs.writeFileSync(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
  const channel = bindRoleConversation(bootstrap, 'claude', 'thread');
  const openMemory = () => ({ available: true, reader: {}, writer: { settleEntries }, close() {} });
  return { channel, bootstrap, tools: createRoleTools({ cwd: f.cwd, env: { AGENTRIX_BOOTSTRAP: bootstrap }, openMemory }).tools };
}

test('settle_memory hands the items on under the bound conversation, and takes no other sender, shape or mode', async t => {
  const f = fixture(t), seen = [], answer = { available: true, settled: [{ id: 'a', state: 'verified' }], refused: [{ id: 'b', reason: 'entry_locked' }] };
  const { channel, bootstrap, tools } = boundLead(f, input => { seen.push(input); return answer; });
  const items = [{ id: 'a', verdict: 'keep', place }, { id: 'b', verdict: 'drop', reason: 'No longer true' }, { id: 'c', verdict: 'same_as', into: 'a' }];
  assert.deepEqual(await tools.settle_memory({ items }), answer);
  assert.deepEqual(seen, [{ by: { terminal_id: 'pane', session_id: channel.id }, items }]);
  const [item] = items;
  for (const args of [{}, { items: [] }, { items: Array(201).fill(item) }, { items, by: { terminal_id: 'x', session_id: 'y' } }, { items: [{ id: 'a', verdict: 'lock' }] },
    { items: [{ verdict: 'keep' }] }, { items: [{ ...item, place: { file: 'a.js' } }] }]) {
    await assert.rejects(tools.settle_memory(args), /Invalid settle_memory arguments/, JSON.stringify(args).slice(0, 80));
  }
  assert.equal((await tools.settle_memory({ items: Array(200).fill(item) })).available, true);
  // A database that became busy half way: the lead learns what was done and refused, and that the rest is queued.
  Object.assign(answer, { available: false, reason: 'memory_write_spooled', spooled: true, waiting: 1 });
  const { waiting: _waiting, ...told } = answer;
  assert.deepEqual(await tools.settle_memory({ items }), told);
  fs.writeFileSync(bootstrap + '.mode', 'native\n');
  await assert.rejects(tools.settle_memory({ items }), /Conductor mode is off/);
  assert.equal(seen.length, 3);
  assert.deepEqual(await f.lead.tools.settle_memory({ items }), { available: false, reason: 'lead_conversation_unbound' });
});

test('only a local lead has settle_memory, and the descriptions stay short', () => {
  const listed = tools => tools.list().find(tool => tool.name === 'settle_memory');
  const role = createRoleMemoryTools({ env: {} });
  assert.deepEqual([listed(role), role.tools.settle_memory, listed(createRoleTools({ env: {}, ssh: true }))], [undefined, undefined, undefined]);
  const { description } = listed(createRoleTools({ env: {} }));
  assert.ok(description.length <= 420, description);
  for (const part of [/keep: .*true in the code.*place/, /drop: /, /same_as: /, /ask the owner one question first/]) assert.match(description, part);
});

test('a place given with a proposal or a dead end goes on as a file anchor whose detail is the line', async t => {
  const f = fixture(t), role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] }), { db } = f.memory;
  const cited = { type: 'run', ref: role.runId };
  const { entry_id: id } = await role.tools.propose_memory(pitfall('Cache is one map', { anchors: [cited], place }));
  const rows = db.prepare('SELECT anchor_type AS type,ref,detail,proven FROM team_entry_anchors WHERE entry_id=? ORDER BY seq').all(id).map(row => ({ ...row }));
  assert.deepEqual(rows, [{ ...cited, detail: null, proven: 1 }, { ...anchor, proven: 1 }]);
  for (const wrong of [null, {}, { ...place, line_text: '' }, { ...place, line_text: 'x'.repeat(301) }, { ...place, line: 3 }]) {
    await assert.rejects(role.tools.propose_memory(pitfall('Wrong place', { place: wrong })), /Memory proposal refused: place is/);
  }

  const { folder } = await createRoleArtifacts(f.root), { tools } = createRoleResultTools({ folder, runId: role.runId });
  const finish = item => tools.finish_role({ answer: 'Done', risks: [], deadEnds: [item] });
  await assert.rejects(finish({ ...deadEnd, place: { ...place, file: '../cache.js' } }), /Handback refused: deadEnds paths are repository-relative/);
  await assert.rejects(finish({ ...deadEnd, place: { file: place.file } }), /Invalid finish_role arguments/);
  await finish({ ...deadEnd, place });
  const result = await readRoleResultFile(folder, role.runId), stored = [{ ...deadEnd, anchors: [anchor] }];
  assert.deepEqual(memoryFinalInput(role.runId, role.taskId, { result, measured: {}, route: {} }).dead_ends, stored);
  saveRoleHandback(role.binding, f.env, result);
  assert.deepEqual(JSON.parse(db.prepare('SELECT pending_handback_json AS kept FROM runs WHERE id=?').get(role.runId).kept).dead_ends, stored);
});

test('the drafts of a handback are at most three short lines, the rest a count, and nothing when there are none', async t => {
  const f = fixture(t), role = startRole(f, { title: 'Fix the cache', allow: ['src/api/**'] }), other = startRole(f, { title: 'Other' });
  assert.equal(draftLines(f.cwd, [role.runId]), '');
  const ids = [];
  const propose = async title => ids.push((await role.tools.propose_memory(pitfall(title))).entry_id);
  await propose('First');
  await other.tools.propose_memory(pitfall('Of another run'));
  assert.equal(draftLines(f.cwd, [role.runId]), `Draft ${ids[0]} · pitfall · First · settle with settle_memory`);
  for (const title of ['x'.repeat(160), '[Agentrix] third', 'Fourth', 'Fifth']) await propose(title);
  const text = draftLines(f.cwd, [role.runId]);
  assert.deepEqual(text.split('\n'), [`Draft ${ids[0]} · pitfall · First`, `Draft ${ids[1]} · pitfall · ${'x'.repeat(79)}…`,
    `Draft ${ids[2]} · pitfall · Agentrix third · and 2 more · settle with settle_memory`]);
  const handback = roleEndText({ id: role.runId, reason: 'exit', exitCode: 0 }, { source: 'finish-role', seat: 'developer', answer: 'Done' });
  assert.equal(isNoticeText(`${handback}\n\n${text}`), true, 'the notice still reads as Agentrix’s own');
  assert.deepEqual([draftLines(f.cwd, []), draftLines(undefined, ids), draftLines(path.join(f.root, 'none'), ids)], ['', '', '']);
});
