const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
require('./fixtures/team-isolation.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRoomRoleHandler, createRoomRoleTools, openRoomRoleServer, callRoomRole } = require('../integration/role-tools.cjs');
const { projectTeam, standaloneTeam, openDispatchRoom } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { workerInput, run } = require('../integration/dispatch.cjs');
const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { createRoleArtifacts, writeRoleRoomBinding, readRoleRoomBinding } = require('../integration/role-artifacts.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { dispatchFrame, validDispatch, verifyDispatchFrame, roomMessageOf, dispatchDirectory, dispatchKeyId } = require('../electron/features/agents/dispatch-events.cjs');
const { ROLE_MCP_TOOLS } = require('../electron/features/cli-adapters/workers.cjs');
const { openDispatchMemory, recordRoomMessage } = require('../electron/features/agents/dispatch-memory.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');

async function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-room-'));
  const close = [];
  t.after(async () => {
    for (const dispose of close) await dispose();
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  initMemoryTestGit(cwd);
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
  } }, routing: () => ({ seatsInfo: () => ({ lead: 'lead', conductor: true, roles: [{ id: 'dev', name: 'Developer', enabled: true }], effective: { dev: { model: 'gpt-test' } } }) }),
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
  assert.deepEqual(entries.find(entry => entry.id === messageId && entry.deliveries)?.deliveries, deliveries);
  assert.deepEqual(entries.find(entry => entry.replyTo)?.replyTo, { entryId: messageId, excerpt: 'How far did you get?' });
  assert.equal(saved.find(row => row.metadata.roomEvent?.kind === 'owner-reply').body, '');
  assert.deepEqual(notices, []);
  const note = host.claimNote(project.id, terminalId);
  assert.match(note.text, /How far did you get\?[\s\S]+The build passed\./);
  note.restore();
  assert.equal(host.claimNote(project.id, terminalId).text, note.text);
});
const { createRoomPeers } = require('../electron/app/room-peers.cjs');
test('a local question can wait for cold startup after authentication while ordinary replies keep their deadlines', async t => {
  const timeouts = t.mock.method(require('node:net').Socket.prototype, 'setTimeout');
  const server = await openRoomRoleServer(() => {
    const sockets = timeouts.mock.calls.map(call => call.this);
    return { client: sockets.find(s => s.remotePort === server.binding.port).timeout,
      server: sockets.find(s => s.localPort === server.binding.port).timeout };
  });
  t.after(() => server.close());
  const reply = await callRoomRole(server.binding, 'reply_role', {});
  timeouts.mock.resetCalls();
  const ask = await callRoomRole(server.binding, 'ask_role', {});
  assert.ok(reply.client > 0 && reply.server > 0);
  assert.equal(ask.server, 0);
  assert.ok(ask.client > 30000, 'the client can wait through the dispatch startup deadline');
});

test('room role socket stays writable after reading a request and enforces token, size and framing rules', async t => {
  const net = require('node:net');
  const asyncIter = t.mock.method(net.Socket.prototype, Symbol.asyncIterator);
  const timeouts = t.mock.method(net.Socket.prototype, 'setTimeout');
  const calls = [];
  let serverState = null;
  const server = await openRoomRoleServer(async (name, args) => {
    const socket = timeouts.mock.calls.map(call => call.this).find(s => s.localPort === server.binding.port);
    serverState = { destroyed: socket.destroyed, writable: socket.writable, dataListeners: socket.listenerCount('data') };
    calls.push({ name, args });
    return { ok: true, echoed: name, text: args.text };
  });
  t.after(() => server.close());

  const reply = await callRoomRole(server.binding, 'reply_owner', { text: '已回执' });
  assert.deepEqual(reply, { ok: true, echoed: 'reply_owner', text: '已回执' });
  assert.deepEqual(serverState, { destroyed: false, writable: true, dataListeners: 0 });
  assert.equal(asyncIter.mock.callCount(), 0);
  assert.equal(calls.length, 1);

  await assert.rejects(
    callRoomRole({ port: server.binding.port, token: randomUUID() }, 'reply_owner', { text: 'wrong token' }),
    /^Error: room_unavailable$/,
  );
  await assert.rejects(
    callRoomRole(server.binding, 'reply_owner', { text: 'x'.repeat(16385) }),
    /^Error: room_delivery_unavailable$/,
  );
  const badJson = await new Promise((resolve, reject) => {
    const client = net.connect(server.binding.port, '127.0.0.1');
    let body = '';
    client.setEncoding('utf8');
    client.on('data', chunk => { body += chunk; });
    client.on('error', reject);
    client.on('close', () => resolve(body));
    client.end('{invalid');
  });
  assert.deepEqual(JSON.parse(badJson), { error: 'room_delivery_unavailable' });
  assert.equal(calls.length, 1);
});

test('local peer questions enforce origin, read-only, one level, three exchanges per task and five wakes per turn', async () => {
  const caller = randomUUID(), taskId = randomUUID(), calls = [], records = [], charges = [];
  const roles = ['dev', 'review', 'docs', 'qa', 'design', 'backend', 'security'].map(id => ({ id, name: id, access: 'all' }));
  const room = { project: { kind: 'local' }, session: { activitySnapshot: { turnId: 'first' } }, roles, runs: [{ id: caller, seat: 'dev', taskId, state: 'running' }] };
  let origin = 'peer';
  const options = { scope: () => room, bindings: () => [{ id: caller, origin }], current: () => true,
    async readBudget(_room, keys) {
      const matching = name => charges.filter(row => row.keys[name] === keys[name]).map(row => row.id);
      return { pair: matching('pair'), round: matching('round') };
    },
    charge: (_room, id, keys) => charges.push({ id, keys }), recordAsk: (_room, event) => records.push(event),
    launch(_room, _role, request) {
      assert.ok(charges.some(row => row.id === request.peerAsk.id), 'the ask is charged before the worker starts');
      calls.push(request);
      return { runId: randomUUID() };
    } };
  let peers = createRoomPeers(options);
  const ask = to => peers('p', 't', caller, { to, question: '需要哪项检查？' });
  assert.equal((await ask('review')).reason, 'wake_origin_contact_lead');
  origin = 'owner';
  roles[1].presence = { state: 'offline', reason: 'no_model' };
  assert.equal((await ask('review')).offlineReason, 'no_model');
  delete roles[1].presence;
  for (let i = 0; i < 3; i++) assert.equal((await ask('review')).woke, true);
  assert.equal((await ask('review')).reason, 'pair_limit_contact_lead');
  origin = 'lead';
  for (const seat of ['docs', 'qa']) assert.equal((await ask(seat)).woke, true);
  peers = createRoomPeers(options);
  assert.equal((await ask('design')).reason, 'round_limit_contact_lead');
  room.session.activitySnapshot.turnId = 'second';
  assert.equal((await ask('design')).woke, true);
  assert.equal((await ask('review')).reason, 'pair_limit_contact_lead');
  assert.equal(records.length, 6);
  assert.ok(records.every((event, i) => event.woke === true && event.from.runId === caller && event.id === calls[i].peerAsk.id && calls[i].readOnly));
  room.project.kind = 'ssh';
  assert.equal((await ask('security')).woke, true);
  origin = 'peer';
  assert.equal((await ask('backend')).reason, 'wake_origin_contact_lead');
});

test('closing the inbox or stopping a role rejects reply_owner, reply_role and ask_role while a live open role can always answer', async t => {
  const { team, role } = await fixture(t);
  const dev = await role('dev'), reviewer = await role('reviewer');
  const ownerMessageId = randomUUID();
  await team.queueControl(dev.runId, { id: randomUUID(), at: Date.now(), text: 'Owner question', room: { ownerMessageId } });
  for (const control of await dev.inbox.take()) dev.handler.observe(control);
  const asked = await reviewer.handler.invoke('ask_role', { to: 'dev', question: 'Peer question' });
  assert.equal(asked.ok, true);
  for (const control of await dev.inbox.take()) dev.handler.observe(control);

  // Alive and unstopped: all room replies succeed and forged message IDs are still refused.
  assert.deepEqual(await dev.handler.invoke('reply_owner', { message_id: ownerMessageId, text: 'Live owner answer' }), { ok: true });
  assert.deepEqual(dev.events.at(-1).replyTo, ownerMessageId);
  assert.deepEqual(await dev.handler.invoke('reply_role', { message_id: asked.message_id, text: 'Live peer answer' }), { ok: true });
  const [peerReply] = await reviewer.inbox.take();
  assert.match(peerReply.text, /Live peer answer/);
  await assert.rejects(dev.handler.invoke('reply_owner', { message_id: randomUUID(), text: 'forged' }), /room_message_not_received/);

  // Closing the inbox rejects new incoming messages as well as late replies from the closing role.
  await dev.inbox.close();
  await assert.rejects(
    team.queueControl(dev.runId, { id: randomUUID(), at: Date.now(), text: 'Too late', room: { ownerMessageId: randomUUID() } }),
    error => error.code === 'worker_unavailable' && error.closing === true,
  );
  assert.deepEqual(await reviewer.handler.invoke('ask_role', { to: 'dev', question: 'After close' }), { ok: false, reason: 'not_running' });
  await assert.rejects(dev.handler.invoke('ask_role', { to: 'reviewer', question: 'Cannot open new ask while closing' }), /^Error: room_unavailable$/);
  await assert.rejects(dev.handler.invoke('reply_owner', { message_id: ownerMessageId, text: 'After close' }), /^Error: room_unavailable$/);
  await assert.rejects(dev.handler.invoke('reply_role', { message_id: asked.message_id, text: 'After close' }), /^Error: room_unavailable$/);

  // stop --no-resume marks the board closing immediately and rejects replies before the worker exits.
  const stopped = await role('qa');
  const stoppedOwnerMsg = randomUUID();
  await team.queueControl(stopped.runId, { id: randomUUID(), at: Date.now(), text: 'Question', room: { ownerMessageId: stoppedOwnerMsg } });
  for (const control of await stopped.inbox.take()) stopped.handler.observe(control);
  await team.queueControl(stopped.runId, { id: randomUUID(), type: 'stop', noResume: true, at: Date.now() });
  await assert.rejects(stopped.handler.invoke('reply_owner', { message_id: stoppedOwnerMsg, text: 'After stop' }), /^Error: room_unavailable$/);
});

test('RunInbox.take re-evaluates its close predicate under the team lock and closing stays monotonic', async t => {
  const { team, role } = await fixture(t);
  const first = await role('dev');
  let allowClose = true;
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const lockTask = team.locked(async () => { held.resolve(); await release.promise; });
  await held.promise;
  const pending = first.inbox.take(() => allowClose);
  // While take waits for the team lock, another turn becomes active and flips the predicate to false.
  allowClose = false;
  release.resolve();
  await lockTask;
  assert.deepEqual(await pending, []);
  assert.equal(team.live().find(entry => entry.id === first.runId)?.closing ?? false, false);
  await team.queueControl(first.runId, { id: randomUUID(), at: Date.now(), text: 'Accepted while open' });
  assert.equal((await first.inbox.take()).length, 1);

  allowClose = true;
  assert.deepEqual(await first.inbox.take(() => allowClose), []);
  assert.equal(team.live().find(entry => entry.id === first.runId)?.closing, true);
  assert.equal(first.inbox.reopen, undefined);
});

test('SSH roles enable AGENTRIX_ROOM_PEER_ASK and admitAsk, lazily connecting purpose: room on first ask_role', async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-peer-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'non-git'), brief = path.join(dir, 'brief.md'), out = path.join(dir, 'out.md');
  const runtimeDir = path.join(dir, 'runtime'), outboxDir = path.join(runtimeDir, 'dispatch');
  fs.mkdirSync(cwd, { mode: 0o700 }); fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(brief, 'Peer ask task.', { mode: 0o600 });

  const registrations = [], asks = [];
  const control = createDispatchControl({
    resolveRun: req => {
      registrations.push(req);
      return { run: { runId: req.runId, projectId: req.projectId, cwd: req.cwd, agent: req.agent, allow: req.allow, readOnly: req.readOnly, roomOnly: req.purpose === 'room' } };
    },
  });
  t.after(() => control.close());
  control.onRequest('room.ask', (boundRun, args) => {
    asks.push({ runId: boundRun.runId, roomOnly: boundRun.roomOnly, args });
    return { ok: true, message_id: randomUUID(), runId: randomUUID(), seat: args.to, woke: true };
  });
  const { address } = await control.listen();
  const bootstrap = path.join(runtimeDir, 'bootstrap.json');
  fs.writeFileSync(bootstrap, JSON.stringify({
    pipeName: 'agx-ssh-peer-unused', controlAddress: address, controlCapability: 'cap',
    sessionKey: 'peer-key', projectId: 'pane', leadScope: 'scope',
  }), { mode: 0o600 });

  const team = standaloneTeam(cwd, cwd, true);
  t.after(() => fs.rmSync(team.directory, { recursive: true, force: true }));
  const askerId = randomUUID(), askMessageId = randomUUID();
  team.register({ cwd, agent: 'codex', model: 'gpt-6.1-sol', title: 'Asker', role: '执行', allow: [], seat: 'dev' }, askerId);
  const askerInbox = new RunInbox(team, askerId);
  await askerInbox.open();
  await askerInbox.readyRoom(dispatchKeyId([dir, 'pane', 'scope'].join('\0')), 'dev');

  const artifacts = await createRoleArtifacts(dir);
  const peerAsk = { id: askMessageId, runId: askerId, seat: 'dev', taskId: randomUUID() };
  const env = { ...dispatchEnvironment(), AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_STANDALONE_TEAM_ROOT: cwd,
    AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_ROOM_PEER_ASK: JSON.stringify(peerAsk),
    SYNTHETIC_CODEX_MODE: 'hold', CODEX_HOME: path.join(dir, 'codex-home') };
  const codexStandIn = path.resolve(__dirname, 'fixtures/codex-app-server.cjs');

  let roomError = null, roomVerified = false, roleRunId = null;
  const code = await run(['codex', '--role', 'investigate', '--read-only', '--seat', 'reviewer', '--title', 'Woken Peer',
    '--model', 'gpt-6.1-sol', '--effort', 'high', '--cwd', cwd, '--brief', brief, '--out', out], {
    env, stdout: null, roleArtifacts: artifacts,
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [codexStandIn, ...args] }),
    onEvent: event => {
      if (event.type !== 'dispatch.started' || roomVerified) return;
      roomVerified = true; roleRunId = event.id;
      void (async () => {
        assert.equal(registrations.length, 0);
        const binding = await readRoleRoomBinding(artifacts.folder, event.id);
        assert.deepEqual(await callRoomRole(binding, 'reply_role', { message_id: askMessageId, text: 'SSH peer answer' }), { ok: true });
        const [delivered] = await askerInbox.take();
        assert.match(delivered.text, /reviewer 回答你.*SSH peer answer/s);
        assert.equal((await callRoomRole(binding, 'ask_role', { to: 'qa', question: 'Ready?' })).woke, true);
        assert.equal((await callRoomRole(binding, 'ask_role', { to: 'docs', question: 'Checked?' })).woke, true);
        assert.equal(registrations.length, 1);
        assert.equal(registrations[0].purpose, 'room');
        assert.equal(asks.length, 2);
        assert.equal(asks[0].roomOnly, true);
      })().catch(error => { roomError = error; }).finally(() =>
        team.queueControl(event.id, { id: randomUUID(), type: 'stop', noResume: true, at: Date.now() }).catch(() => {}));
    },
  });
  assert.equal(roomError, null, roomError?.stack);
  assert.ok(roomVerified && roleRunId);
  assert.equal(code, 1);
  const frames = new DispatchOutbox({ directory: dispatchDirectory(bootstrap), id: roleRunId, projectId: 'pane', sessionKey: 'peer-key' }).pending();
  assert.ok(frames.some(frame => frame.type === 'room-message' && frame.kind === 'role-reply' && frame.replyTo === askMessageId && verifyDispatchFrame(frame, 'peer-key')));
  const room = await openDispatchRoom({ env, bootstrap: { projectId: 'pane', leadScope: 'scope' }, team, runId: randomUUID(), seat: 'qa',
    remote: true, createHandler: createRoomRoleHandler, client: async () => ({ connected: true, request: async (_m, a) => ({ ok: true, woke: true, seat: a.to }) }),
    earlyInputs: [], saveBinding: async () => {}, emit: () => true });
  room.close();
});
