const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
require('./fixtures/team-isolation.cjs');
const { createRoomRoleHandler, createRoomRoleTools, openRoomRoleServer, callRoomRole } = require('../integration/role-tools.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { workerInput } = require('../integration/dispatch.cjs');
const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { createRoleArtifacts, writeRoleRoomBinding } = require('../integration/role-artifacts.cjs');
const { dispatchFrame, validDispatch, verifyDispatchFrame, roomMessageOf } = require('../electron/features/agents/dispatch-events.cjs');
const { ROLE_MCP_TOOLS } = require('../electron/features/cli-adapters/workers.cjs');
const { openDispatchMemory, recordRoomMessage } = require('../electron/features/agents/dispatch-memory.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');

async function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-room-'));
  const close = [];
  t.after(() => {
    for (const dispose of close) dispose();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  execFileSync('git', ['init', '-q'], { cwd });
  const common = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' }).trim();
  assert.equal(fs.realpathSync.native(common), fs.realpathSync.native(path.join(cwd, '.git')));
  const team = projectTeam(cwd, true);
  const group = 'a'.repeat(64);
  async function role(seat, room = group, ready = true) {
    const runId = randomUUID();
    team.register({ cwd, agent: 'codex', model: 'gpt-test', title: seat, role: '执行', allow: [] }, runId);
    const inbox = new RunInbox(team, runId);
    await inbox.open();
    if (ready) await inbox.readyRoom(room, seat);
    const events = [], records = [];
    const handler = createRoomRoleHandler({ team, runId, group: room, seat, seats: ['dev', 'reviewer', 'idle', 'other', 'starting'],
      emit: event => events.push(event), record: event => records.push(event) });
    return { runId, seat, inbox, handler, events, records };
  }
  return { cwd, team, group, role, close };
}

test('role MCP advertises the three room tools and keeps planner tools out', async t => {
  const { role } = await fixture(t);
  const { handler } = await role('dev');
  const server = await openRoomRoleServer(handler.invoke);
  t.after(server.close);
  const tools = createRoomRoleTools((name, args) => callRoomRole(server.binding, name, args));
  const names = tools.list().map(tool => tool.name);
  assert.deepEqual(names, ['reply_owner', 'ask_role', 'reply_role']);
  assert.ok(names.every(name => ROLE_MCP_TOOLS.includes(name)));
  assert.equal(tools.tools.start_role, undefined);
  assert.deepEqual(await tools.tools.ask_role({ to: 'dev', question: 'hello' }), { ok: false, reason: 'self' });
  await assert.rejects(async () => tools.tools.ask_role({ to: 'dev', question: 'hello', from: 'reviewer' }), /Invalid/);
});

test('the SSH role MCP process can call room tools and leaves the signed frame pending', async t => {
  const { cwd, team, role, group, close } = await fixture(t);
  const { runId, seat, inbox } = await role('dev');
  const outbox = new DispatchOutbox({ directory: path.join(cwd, 'dispatch'), id: runId, projectId: 'pane', sessionKey: 'fixture-key' });
  const handler = createRoomRoleHandler({ team, runId, group, seat, emit: event => outbox.append(event) });
  const messageId = randomUUID();
  await team.queueControl(runId, { id: randomUUID(), at: Date.now(), text: 'Question', room: { ownerMessageId: messageId } });
  for (const control of await inbox.take()) handler.observe(control);
  const server = await openRoomRoleServer(handler.invoke);
  close.push(server.close);
  const { folder } = await createRoleArtifacts(cwd);
  await writeRoleRoomBinding(folder, server.binding);
  const child = spawn(process.execPath, [require.resolve('../integration/dispatch.cjs'), 'mcp-role', runId, folder], {
    cwd, env: { ...process.env, AGENTRIX_REMOTE_ROLE_TOOLS: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'reply_owner', arguments: { message_id: messageId, text: 'Answer' } } }) + '\n');
  assert.deepEqual(await closed, [0, null], stderr);
  const result = JSON.parse(stdout).result;
  assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
  const [frame] = outbox.pending();
  assert.equal(verifyDispatchFrame(frame, 'fixture-key'), true);
  assert.equal(validDispatch(frame), true);
  assert.equal(roomMessageOf(frame).replyTo, messageId);
});

test('role lookup only delivers to a running colleague in the same pane', async t => {
  const { group, role } = await fixture(t);
  const sender = await role('dev'), target = await role('reviewer'), other = await role('other', 'b'.repeat(64));
  const starting = await role('starting', group, false);
  const ask = to => sender.handler.invoke('ask_role', { to, question: '这个检查跑完了吗？' });
  for (const to of ['dev', sender.runId]) assert.deepEqual(await ask(to), { ok: false, reason: 'self' });
  for (const to of ['idle', other.runId, starting.runId]) assert.deepEqual(await ask(to), { ok: false, reason: 'not_running' });
  assert.deepEqual(await ask('typo'), { ok: false, reason: 'unknown_role' });
  await assert.rejects(sender.handler.invoke('reply_owner', { message_id: randomUUID(), text: 'forged' }), /message/);
  const result = await ask('reviewer');
  assert.equal(result.ok, true);
  assert.equal(sender.records.length, 1);
  const [control] = await target.inbox.take();
  assert.equal(control.id, result.message_id);
  assert.match(control.text, new RegExp(`^\\[Agentrix\\] dev 问你（message_id=${result.message_id}）：\\n`));
  assert.match(control.text, /reply_role.*继续手上的工作/);
  assert.deepEqual(await other.inbox.take(), []);
  const [event] = sender.events;
  assert.deepEqual(event, { type: 'room-message', id: result.message_id, runId: sender.runId, at: event.at,
    kind: 'role-ask', from: { runId: sender.runId, seat: 'dev' }, to: { runId: target.runId, seat: 'reviewer' },
    replyTo: null, text: '这个检查跑完了吗？' });
  target.handler.observe(control);
  await assert.rejects(target.handler.invoke('reply_owner', { message_id: control.id, text: 'wrong addressee' }), /message/);
  assert.deepEqual(await target.handler.invoke('reply_role', { message_id: control.id, text: '已经跑完' }), { ok: true });
  const [reply] = await sender.inbox.take();
  assert.match(reply.text, /reviewer 回答你/);
  assert.equal(target.events[0].replyTo, result.message_id);
  assert.equal(reply.id, target.events[0].id);
  const input = { type: 'item.upsert', itemId: 'provider-input', payload: { kind: 'user-message', content: { clientMessageId: reply.id } } };
  assert.deepEqual(workerInput(input, new Map([[reply.id, reply.text]]), [], null, new Set([reply.id])),
    { entryId: 'u:provider-input', inputId: reply.id, origin: 'planner', ownerMessageIds: [] });
  await target.inbox.close();
  assert.deepEqual(await ask(target.runId), { ok: false, reason: 'not_running' });
  assert.equal(sender.events.length, 1);
});

test('an owner reply binds to the received message and survives a failed memory attempt via the event', async t => {
  const { team, group, role } = await fixture(t);
  const { runId, seat, inbox } = await role('dev');
  const calls = [];
  const handler = createRoomRoleHandler({ team, runId, group, seat, emit: event => calls.push(event),
    record: () => { calls.push('record'); throw new Error('locked'); } });
  const messageId = randomUUID();
  handler.observe({ id: randomUUID(), text: `[Agentrix] 主人 @你（message_id=${messageId}）：\n问题` });
  await assert.rejects(handler.invoke('reply_owner', { message_id: messageId, text: 'forged' }), /message_not_received/);
  await team.queueControl(runId, { id: randomUUID(), at: Date.now(), text: '问题', room: { ownerMessageId: messageId } });
  for (const control of await inbox.take()) handler.observe(control);
  assert.deepEqual(await handler.invoke('reply_owner', { message_id: messageId, text: '答复' }), { ok: true });
  const [attempt, event] = calls;
  assert.equal(attempt, 'record');
  assert.deepEqual(event.to, { kind: 'owner' });
  assert.equal(event.replyTo, messageId);
  const frame = dispatchFrame(event, { projectId: 'pane', sessionKey: 'fixture-key', seq: 2 });
  assert.equal(frame.id, runId);
  assert.equal(validDispatch(frame), true);
  assert.equal(verifyDispatchFrame(frame, 'fixture-key'), true);
  assert.deepEqual(roomMessageOf(frame), event);
  assert.equal(verifyDispatchFrame({ ...frame, messageId: randomUUID() }, 'fixture-key'), false);
  assert.equal(validDispatch({ ...frame, from: { ...frame.from, runId: randomUUID() } }), false);
});

test('local room memory links the authenticated role, deduplicates, and buffers unavailable writes', async t => {
  const { cwd, role, close } = await fixture(t);
  const { runId, seat } = await role('dev');
  const memory = openDispatchMemory(cwd, { dispatch: true });
  close.push(() => memory.close());
  assert.equal(memory.available, true, memory.reason);
  memory.writer.createRun({ run_id: runId, seat, agent: 'codex', title: 'Room fixture', requested_model: 'gpt-test', cwd, allow: [] });
  const event = { type: 'room-message', id: randomUUID(), at: Date.now(), runId, kind: 'owner-reply',
    from: { runId, seat }, to: { kind: 'owner' }, replyTo: randomUUID(), text: 'answer' };
  const speaker = { agent: 'codex', model: 'gpt-test' };
  assert.equal(recordRoomMessage(memory, event, speaker).inserted, true);
  assert.equal(recordRoomMessage(memory, event, speaker).inserted, false);
  const record = memory.db.prepare('SELECT speaker_kind, speaker_seat, run_id, provenance, body FROM timeline WHERE id=?').get('room:' + event.id);
  assert.deepEqual({ ...record }, { speaker_kind: 'role', speaker_seat: seat, run_id: runId, provenance: 'finish_role', body: 'answer' });
  const next = { ...event, id: randomUUID() };
  const result = recordRoomMessage({ ...memory, writer: memory.deferWrites() }, next, speaker);
  assert.equal(result.spooled, true);
  const pending = JSON.parse(fs.readFileSync(result.file, 'utf8'));
  assert.equal(pending.payload.args[0].id, 'room:' + next.id);
});

test('a new role can reply with its admitted initial question and signs the queued memory proof', async t => {
  const { team, group, role, cwd } = await fixture(t);
  const { runId, seat } = await role('reviewer');
  const ownerMessageId = randomUUID();
  const outbox = new DispatchOutbox({ directory: path.join(cwd, 'dispatch'), id: runId, projectId: 'pane', sessionKey: 'fixture-key' });
  const handler = createRoomRoleHandler({ team, runId, group, seat, ownerMessageId, emit: event => outbox.append(event),
    record: () => ({ spooled: true }) });
  await assert.rejects(handler.invoke('reply_role', { message_id: ownerMessageId, text: 'wrong recipient' }), /message_not_received/);
  assert.deepEqual(await handler.invoke('reply_owner', { message_id: ownerMessageId, text: 'Answer' }), { ok: true });
  const [frame] = outbox.pending();
  assert.equal(verifyDispatchFrame(frame, 'fixture-key'), true);
  assert.equal(roomMessageOf(frame).replyTo, ownerMessageId);
  assert.equal(roomMessageOf(frame).recorded, true);
});

test('a running role answers the owner through the inbox and signed outbox, with a quote and a note for the next lead turn', async t => {
  const { team, group, role, cwd } = await fixture(t);
  const { runId, seat, inbox } = await role('dev');
  const project = { id: 'project', path: cwd }, terminalId = 'room-pane';
  const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: 'Lead', agent: 'codex', model: 'gpt-test' };
  const call = { key: runId, dispatch: true, seat, title: 'Work', sourceAgent: 'codex', model: 'gpt-test', startedAt: 100 };
  const session = { terminalId, agent: 'codex', calls: { calls: new Map([[runId, call]]) } };
  const context = () => ({ project, terminalId, cwd, session, lead, segmentIds: ['conversation'], segmentId: 'conversation' });
  const entries = [], notices = [], saved = [];
  const outbox = new DispatchOutbox({ directory: path.join(cwd, 'dispatch'), id: runId, projectId: terminalId, sessionKey: 'fixture-key' });
  const handler = createRoomRoleHandler({ team, runId, group, seat, emit: event => outbox.append(event), record: () => ({ spooled: true }) });
  const host = createRoomHost({ history: { context }, memory: { async openProjectMemory(_project, method, data) {
    if (method === 'write') saved.push(...data.entries);
    return { available: true };
  } }, routing: () => ({ seatsInfo: () => ({ lead: 'lead', roles: [{ id: 'dev', name: 'Developer', enabled: true }], effective: { dev: { model: 'gpt-test' } } }) }),
  async intervene(_pane, _call, text, ownerMessageId, images) {
    await team.queueControl(runId, { id: randomUUID(), at: Date.now(), text, room: { ownerMessageId, images } });
    return { status: 'queued' };
  },
  send: (_channel, event) => entries.push(...event.entries), notify: (_room, id) => notices.push(id), report: assert.fail });
  const images = ['data:image/png;base64,aW1hZ2U='];
  const { messageId, deliveries } = await host.send(project.id, terminalId, { text: 'How far did you get?', images, targets: [{ seat }] });
  assert.equal(deliveries[0].status, 'queued');
  const [control] = await inbox.take();
  assert.deepEqual(control.room.images, images);
  assert.equal(saved[0].metadata.imageCount, 1);
  handler.observe(control);
  await handler.invoke('reply_owner', { message_id: messageId, text: 'The build passed.' });
  const [frame] = outbox.pending();
  assert.equal(verifyDispatchFrame(frame, 'fixture-key'), true);
  assert.equal(await host.message(project, session, roomMessageOf(frame)), true);
  assert.deepEqual(entries[1].replyTo, { entryId: messageId, excerpt: 'How far did you get?' });
  assert.equal(saved.find(row => row.metadata.roomEvent?.kind === 'owner-reply').body, '');
  assert.deepEqual(notices, [messageId]);
  const note = host.claimNote(project.id, terminalId);
  assert.match(note.text, /How far did you get\?[\s\S]+The build passed\./);
  note.restore();
  assert.equal(host.takeNote(project.id, terminalId), note.text);
});
