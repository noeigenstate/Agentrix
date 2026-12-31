// The roles a native lead starts in one turn are a batch: once listed, an end of a member waits in main (native-session/role-batches.cjs)
// at most COALESCE_MS for the ends that come with it, then the ends go as one notice in the lead's order, naming the members still
// running. Decisions, approvals, refusals and a member waiting to start wake the lead at once, but no end of a discussion's researcher
// does; restarts, a replaced or switching lead and a lost batch never lose a wake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { bindRoleConversation, isNoticeText, leadRunRegistry, leadTurnFile, roleEndText, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { COALESCE_MS, HOLD_MS, UNSEALED_MS } = require('../electron/features/native-session/role-batches.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createRoomObservations } = require('../electron/app/room-host.cjs');
const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { SILENCE_MS } = require('../electron/features/agents/member-stuck.cjs');

const AGENTS = ['claude', 'codex', 'agy'];
// What a run of a discussion keeps of it (discuss-tool.cjs); its first run's id stands for the discussion's.
const researcher = first => ({ route: { agent: 'claude', model: 'sonnet', effort: 'medium', discussion: { id: first, of: 3, question: 'Which store?' } } });
const AT_WORK = { admitted: true, started: {} };
const end = (id, fields) => ({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0, ...fields });

// A native lead whose host is the real one; `restart()` builds the host anew on the same notice journal, as an app restart does.
function nativeLead(t, agent, { kind = 'local' } = {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-batch-wake-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const projectPath = fs.mkdtempSync(path.join(folder, 'project-')), runtime = fs.mkdtempSync(path.join(folder, 'runtime-'));
  const project = { id: 'project', kind, path: projectPath }, sent = [], marked = new Set(), checks = new Set(), receipts = new Map();
  const s = { agent, terminalId: 'pane', nativeRuntimeSessionId: agent + '-runtime', nativeStructured: true, sessionKey: randomUUID(),
    bootstrapFile: path.join(runtime, 'pane.json') };
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: s.terminalId, projectPath, sessionKey: s.sessionKey }), { mode: 0o600 });
  const key = (id, notice) => `${id}:${notice.kind}:${notice.id}`;
  const state = { clock: 1000, phase: 'stable', status: 'consumed' };
  const deps = { sessions: new Map([[s.terminalId, s]]), randomUUID, report: assert.ifError, now: () => state.clock,
    routing: { seatsInfo: () => ({ conductor: true }) }, hasRoleNotice: (id, notice) => marked.has(key(id, notice)),
    markRoleNotice: (id, notice) => marked.add(key(id, notice)), readRoleReceipt: async (_cwd, id) => receipts.get(id) ?? null,
    everyRoleBatch: check => { checks.add(check); return () => checks.delete(check); },
    nativeSessions: { switchState: () => ({ phase: state.phase, fromAgent: state.phase === 'stable' ? null : 'codex' }),
      async send(_id, runtime, message, source) { sent.push({ ...message, runtime, source }); return { status: state.status }; } } };
  const host = () => Object.assign(deps, createNativeHost(deps));
  host();
  t.after(() => deps.discardRoleEnds(s.terminalId));
  const registry = leadRunRegistry(s.bootstrapFile, folder, new Map(), () => state.clock);
  return { s, project, deps, sent, state, receipts, folder,
    // The roles one turn of the lead started (role-tools.cjs start_role) while the router's turn file named it, listed as its batch
    // once the turn ended (router.cjs → host.cjs leadTurnEnded); `sealed: false` for a turn whose end never came, its file left on
    // disk with `running` (the end was lost before the router saw it) or cleared without it (the end reached no host).
    batch: async (ids, { sealed = true, running = false, discussion } = {}) => {
      const turn = randomUUID(), record = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
      writeLeadTurn(s.bootstrapFile, record);
      await registry.save(ids.map(id => ({ id, cwd: projectPath, calledAt: 1, batch: { id: turn }, ...(discussion?.includes(id) && researcher(discussion[0])) })));
      if (!running) writeLeadTurn(s.bootstrapFile, { ...record, leadTurn: null });
      if (sealed) await deps.leadTurnEnded({ terminalId: s.terminalId, bootstrapFile: s.bootstrapFile, kind }, turn);
      return { id: turn, ...(sealed && { members: ids }) };
    },
    // The run that carries researcher `id` of the discussion of `first` on, as room-launch.cjs lists it.
    carryOn: (id, first, origin = 'lead') => registry.save([{ id, cwd: projectPath, calledAt: 2, origin, ...researcher(first) }]),
    read: id => registry.save([{ id, cwd: projectPath, calledAt: 1, answerRead: true }]),
    // The lead's tools found the run's receipt lost (role-tools.cjs refreshGroup).
    lost: (id, batch) => registry.save([{ id, cwd: projectPath, calledAt: 1, batch, end: `lost: unknown run ${id}`, observedEndAt: 1, lost: true }]),
    ended: (id, fields, lead = s, release) => deps.roleEnded(lead, project, end(id, fields), release),
    restart: host,
    checks,
    async check() { for (const check of [...checks]) await check(); },
    texts: () => sent.map(message => message.text) };
}

const told = (...ends) => ends.map(([id, fields]) => roleEndText(end(id, fields))).join('\n\n');
const still = (names, stuck = {}) => `[Agentrix] Still running in this batch: ${names.map(id => stuck[id] ? `${id} (stuck: ${stuck[id]})` : id).join(', ')}.`
  + ' Their ends come in a later notice.';

test('each native lead hears a whole batch once, in the order it started it, whatever ended it; a lone role still wakes it alone', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b, c, alone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await h.batch([a, b, c]);
    await h.ended(c, { reason: 'killed', exitCode: null, stoppedBy: 'owner' });
    await h.ended(a, { reason: 'timeout', exitCode: null });
    assert.deepEqual(h.sent, [], `${agent}: no wake before the whole batch has ended`);
    await h.ended(b, { reason: 'killed', exitCode: null });
    assert.deepEqual(h.texts(), [told([a, { reason: 'timeout', exitCode: null }], [b, { reason: 'killed', exitCode: null }],
      [c, { reason: 'killed', exitCode: null, stoppedBy: 'owner' }])], `${agent}: one notice in the lead's order`);
    assert.equal(h.sent[0].source, 'system');
    // Each end replayed later (its outbox after a restart) is already told.
    for (const id of [a, b, c]) await h.ended(id);
    await h.ended(alone);
    assert.deepEqual(h.texts().slice(1), [told([alone])], `${agent}: a role started on its own wakes the lead on its own`);
  }
});

test('a decision, an approval or a refused operation wakes the lead at once with the ends so far; the rest of the batch still goes once', async t => {
  const urgent = {
    decision: { event: { needsDecision: true } },
    approval: { result: { seat: 'backend', answer: 'Done, one approval left.', needsDecision: null, needsApproval: [{ action: 'Publish', reason: 'Release' }] } },
    refusal: { event: { refused: [{ action: 'Write', target: 'secrets.json', reason: 'scope' }] } },
  };
  for (const [name, { event, result }] of Object.entries(urgent)) {
    const h = nativeLead(t, 'claude'), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    h.deps.readLeadHandback = async (_s, _project, id) => id === b ? result ?? null : null;
    await h.batch([a, b, c]);
    await h.ended(a);
    assert.equal(h.sent.length, 0);
    await h.ended(b, event);
    assert.equal(h.sent.length, 1, `${name}: the lead is woken at once`);
    assert.equal(h.sent[0].text, [roleEndText(end(a)), roleEndText(end(b, event), result)].join('\n\n'), `${name}: with the batch's ends so far`);
    await h.ended(c);
    assert.deepEqual(h.texts().slice(1), [told([c])], `${name}: the rest of the batch goes on its own wake`);
  }
});

test('an app restart loses no batch: the ends its outbox gives back wait again and the batch still wakes the lead once', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b] = [randomUUID(), randomUUID()];
    await h.batch([a, b]);
    await h.ended(a);
    h.restart();
    await h.ended(a);
    assert.equal(h.sent.length, 0, `${agent}: still waiting after the restart`);
    await h.ended(b);
    assert.deepEqual(h.texts(), [told([a], [b])], `${agent}: one wake with both`);
  }
});

test('an urgent handback includes its whole batch when the other receipts or the rejected notice are already waiting', async t => {
  for (const source of ['receipts', 'held', 'live', 'replay', 'late receipts']) {
    const h = nativeLead(t, 'codex'), ids = Array.from({ length: 4 }, randomUUID), [first, ...others] = ids;
    await h.batch(ids);
    if (source === 'receipts') {
      for (const id of ids) h.receipts.set(id, { ended: { agent: 'codex', reason: 'exit', exitCode: 0 } });
    } else h.state.status = 'queued';
    await h.ended(first, { needsDecision: true });
    if (source !== 'receipts') {
      assert.deepEqual(h.texts(), [told([first])]);
      h.deps.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId: h.sent[0].clientMessageId, status: 'rejected' } });
      h.state.status = 'consumed';
      if (source === 'held' || source === 'replay') h.state.phase = 'preparing';
      for (const id of others) {
        if (source === 'late receipts') h.receipts.set(id, { ended: { agent: 'codex', reason: 'exit', exitCode: 0 } });
        else await h.ended(id);
      }
      h.state.phase = 'stable';
      if (source === 'replay') await h.ended(first);
    }
    await h.deps.flushRoleEnds('pane');
    await h.deps.resumeRoleBatches(h.s, h.project);
    assert.deepEqual(h.texts().slice(source === 'receipts' ? 0 : 1), [told(...ids.map(id => [id]))], source);
  }
});

test('an end of its own that comes while its batch is already on the way to the lead is not told apart from it', async t => {
  for (const kind of ['batch', 'discussion']) {
    const h = nativeLead(t, 'claude'), ids = [randomUUID(), randomUUID(), randomUUID()], [a, b, c] = ids, released = [];
    await h.batch(ids, kind === 'discussion' ? { discussion: ids } : {});
    h.restart();
    for (const id of ids) h.receipts.set(id, { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
    // The first end finds the others in their receipts. Their own ends come while the notice reads its last handback.
    const reading = Promise.withResolvers(), go = Promise.withResolvers();
    let looks = 0;
    h.deps.readLeadHandback = async (_s, _project, id) => { if (id === c && ++looks === 2) { reading.resolve(); await go.promise; } return null; };
    const first = h.ended(c);
    await reading.promise;
    for (const id of [a, b]) await h.ended(id, {}, h.s, replay => released.push(replay));
    assert.deepEqual(h.sent, [], kind);
    go.resolve();
    await first;
    assert.deepEqual([h.texts(), released], [[told([a], [b], [c])], [true, true]], kind);
  }
});

test('ends held one by one and as the batch their receipts gave go out as the one batch', async t => {
  for (const kind of ['batch', 'discussion']) for (const early of [true, false]) {
    const h = nativeLead(t, 'claude'), ids = [randomUUID(), randomUUID(), randomUUID()];
    await h.batch(ids, kind === 'discussion' ? { discussion: ids } : {});
    h.restart();
    h.state.phase = 'preparing';
    for (const id of ids) h.receipts.set(id, { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
    const ends = async () => { for (const id of ids) await h.ended(id); };
    if (early) await ends();
    await h.deps.resumeRoleBatches(h.s, h.project);
    if (!early) await ends();
    h.state.phase = 'stable';
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual(h.texts(), [told(...ids.map(id => [id]))], `${kind}, ${early ? 'ends first' : 'receipts first'}`);
  }
});

test('a restarted batch keeps the interruption reason from a receipt settled without a provider', async t => {
  const h = nativeLead(t, 'codex'), id = randomUUID();
  await h.batch([id]);
  h.restart();
  const end = { reason: 'restart-interrupted', exitCode: 1 };
  h.receipts.set(id, { ended: { ...end, agent: null }, settled: true, exitCode: 1 });
  await h.deps.resumeRoleBatches(h.s, h.project);
  await h.deps.resumeRoleBatches(h.s, h.project);
  assert.deepEqual(h.texts(), [told([id, end])]);
});

test('a member cut off as the app closed reaches the lead as that, not as failed, with or without words of its own', () => {
  const id = randomUUID(), event = end(id, { reason: 'restart-interrupted', exitCode: 1, detail: '应用重启时中断' });
  const why = 'Reason: the app was closed while it worked.';
  for (const text of [roleEndText(event), roleEndText(event, { seat: 'qa', answer: 'Reading the log.' })]) {
    assert.ok(text.includes(why) && !text.includes('failed'), text);
    assert.ok(isNoticeText(text), text);
  }
  assert.match(roleEndText({ ...event, reason: 'error', detail: 'rate_limited' }), /Outcome: failed\. Reason: the provider refused/);
});

test('a lead restarted or switching while its batch runs is woken once, by its current session', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await h.batch([a, b]);
    await h.ended(a);
    const restarted = { ...h.s, nativeRuntimeSessionId: agent + '-restarted' };
    h.deps.sessions.set(h.s.terminalId, restarted);
    await h.ended(b, {}, restarted);
    assert.deepEqual(h.sent.map(message => [message.runtime, message.text]), [[agent + '-restarted', told([a], [b])]]);
    await h.batch([c, d]);
    await h.ended(c, {}, restarted);
    h.state.phase = 'staged';
    await h.ended(d, {}, restarted);
    assert.equal(h.sent.length, 1, `${agent}: the batch waits out the switch`);
    h.state.phase = 'stable';
    await h.deps.flushRoleEnds(h.s.terminalId);
    await h.deps.flushRoleEnds(h.s.terminalId);
    assert.deepEqual(h.texts().slice(1), [told([c], [d])], `${agent}: once the switch settles, once`);
  }
});

test('a first conversation binding during a handback read keeps the answer on that launch', async t => {
  const h = nativeLead(t, 'codex'), id = randomUUID(), read = Promise.withResolvers(), refused = [], released = [];
  h.deps.dispatchRefused = packet => refused.push(packet.code);
  h.deps.readLeadHandback = () => read.promise;
  const sending = h.ended(id, {}, h.s, replay => released.push(replay));
  h.s.roleDeliveryId = bindRoleConversation(h.s.bootstrapFile, h.s.agent, 'original').id;
  const result = { answer: 'Original answer' };
  read.resolve(result);
  await sending;
  await h.deps.resumeRoleBatches(h.s, h.project);
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual([h.texts(), refused, released], [[roleEndText(end(id), result)], [], [false]]);
});

test('a batch recovered from receipts keeps its conversation while the last result is being read', async t => {
  for (const same of [false, true]) {
    const h = nativeLead(t, 'codex'), ids = Array.from({ length: 4 }, randomUUID), refused = [];
    h.s.roleDeliveryId = bindRoleConversation(h.s.bootstrapFile, h.s.agent, 'original').id;
    const batch = { id: randomUUID(), members: ids }, registry = leadRunRegistry(h.s.bootstrapFile, h.folder, new Map(), h.deps.now);
    await registry.save(ids.map((id, index) => ({ id, cwd: h.project.path, calledAt: index + 1, batch })));
    for (const id of ids) h.receipts.set(id, { ended: { agent: 'codex', reason: 'exit', exitCode: 0 } });
    const reading = Promise.withResolvers(), resume = Promise.withResolvers();
    h.deps.dispatchRefused = packet => refused.push(packet);
    h.deps.readLeadHandback = async (s, _, id) => {
      if (s === h.s && id === ids.at(-1)) { reading.resolve(); await resume.promise; }
      return null;
    };
    const watch = h.deps.resumeRoleBatches(h.s, h.project);
    await reading.promise;
    const next = same ? { ...h.s } : nativeLead(t, 'codex').s;
    if (!same) {
      fs.writeFileSync(next.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: h.project.path, sessionKey: next.sessionKey }), { mode: 0o600 });
      next.roleDeliveryId = bindRoleConversation(next.bootstrapFile, next.agent, 'other').id;
    }
    h.deps.sessions.set('pane', next);
    resume.resolve();
    await watch;
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual(h.texts(), same ? [told(...ids.map(id => [id]))] : []);
    assert.deepEqual(refused, same ? [] : ids.map(id => ({ id, code: 'dispatch.conversation_changed' })));
    h.deps.sessions.set('pane', h.s);
    await h.deps.resumeRoleBatches(h.s, h.project);
    await h.deps.resumeRoleBatches(h.s, h.project);
    assert.deepEqual(h.texts(), [told(...ids.map(id => [id]))], 'receipt-only ends reach their original conversation once');
  }
});

test('a handback read spanning a complete switch follows the same conversation only, once', async t => {
  for (const same of [true, false]) {
    const h = nativeLead(t, 'codex'), id = randomUUID(), result = Promise.withResolvers();
    h.s.roleDeliveryId = randomUUID();
    h.deps.readLeadHandback = () => result.promise;
    const reading = h.ended(id);
    const next = { ...h.s, nativeRuntimeSessionId: 'next', roleDeliveryId: same ? h.s.roleDeliveryId : randomUUID() };
    h.deps.sessions.set('pane', next);
    result.resolve({ answer: 'Needs a decision.' });
    await reading;
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual(h.sent.map(message => message.runtime), same ? ['next'] : []);
  }
});

test('closing or replacing a pane during a handback read cannot re-create its wait or send the end to another conversation', async t => {
  for (const close of [true, false]) {
    const h = nativeLead(t, 'codex'), ids = Array.from({ length: 4 }, randomUUID), released = [], refused = [];
    h.s.roleDeliveryId = randomUUID();
    await h.batch(ids);
    const read = Promise.withResolvers();
    h.deps.dispatchRefused = packet => refused.push(packet.code);
    h.deps.readLeadHandback = () => read.promise;
    const sending = h.ended(ids[0], { needsDecision: true }, h.s, replay => released.push(replay));
    h.deps.sessions.delete('pane');
    if (close) h.deps.discardRoleEnds('pane');
    read.resolve({ answer: 'Old answer' });
    await sending;
    if (close) assert.deepEqual([h.checks.size, released], [0, [false]]);
    h.deps.sessions.set('pane', { ...(close ? nativeLead(t, 'codex').s : h.s), roleDeliveryId: randomUUID() });
    await h.check();
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual([h.sent, released, refused], [[], [false], close ? [] : ['dispatch.conversation_changed']]);
  }
});

test('a repeated end in a waiting batch releases both holds and tells the lead once', async t => {
  const h = nativeLead(t, 'codex'), ids = Array.from({ length: 4 }, randomUUID), released = [];
  await h.batch(ids);
  for (const n of [1, 2]) await h.ended(ids[0], {}, h.s, replay => released.push([n, replay]));
  await Promise.all(ids.slice(1).map(id => h.ended(id)));
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual([h.texts(), released], [[told(...ids.map(id => [id]))], [[1, false], [2, false]]]);
});

for (const started of [false, true]) test(`a role input rejected after ${started ? 'turn start' : 'queueing'} gets a fresh id and is recorded once taken`, async t => {
  for (const kind of ['local', 'ssh']) {
    const h = nativeLead(t, 'agy', { kind }), id = randomUUID(), key = { id, kind: 'finished' };
    if (kind === 'local') await h.batch([id]);
    h.state.status = 'queued';
    const receipt = (clientMessageId, status) => h.deps.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId, status } });
    await h.ended(id, { needsDecision: true });
    receipt(id, 'queued');
    if (started) {
      h.deps.roleInputEvent(h.s, { type: 'turn.started', turnId: 'wake', payload: { origin: 'automatic', clientMessageId: id } });
      receipt(id, 'delivered');
      await h.ended(id);
    }
    receipt(id, 'rejected');
    if (started) h.deps.roleInputEvent(h.s, { type: 'turn.completed', turnId: 'wake', payload: { status: 'failed' } });
    assert.equal(h.deps.hasRoleNotice('pane', key), false);
    if (kind === 'local') await h.ended(id);
    await h.deps.flushRoleEnds('pane');
    const retry = h.sent.at(-1).clientMessageId;
    receipt(id, 'rejected');
    receipt(retry, 'consumed');
    await h.ended(id);
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual([h.sent.length, retry !== id, h.deps.hasRoleNotice('pane', key)], [2, true, true]);
  }
});

test('a pane restart drops the old queue, but a replacement on the same launch still waits for its receipt', async t => {
  for (const restart of [false, true]) {
    const h = nativeLead(t, 'agy'), id = randomUUID(), { s, deps } = h;
    s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, 'thread').id;
    await leadRunRegistry(s.bootstrapFile, h.folder, new Map(), deps.now).save([{ id, cwd: h.project.path, calledAt: 1 }]);
    h.state.status = 'queued';
    await h.ended(id);
    const next = { ...s, nativeRuntimeSessionId: 'next', sessionKey: restart ? randomUUID() : s.sessionKey };
    fs.writeFileSync(next.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: h.project.path, sessionKey: next.sessionKey }), { mode: 0o600 });
    next.roleDeliveryId = bindRoleConversation(next.bootstrapFile, next.agent, 'thread').id;
    deps.sessions.set('pane', next);
    await deps.resumeRoleBatches(next, h.project);
    await Promise.all([h.ended(id, {}, next), deps.flushRoleEnds('pane')]);
    const marked = () => deps.hasRoleNotice('pane', { id, kind: 'finished' });
    const consumed = (lead, clientMessageId) => deps.roleInputEvent(lead, { type: 'input.receipt', payload: { clientMessageId, status: 'consumed' } });
    consumed(s, id);
    assert.equal(marked(), !restart);
    if (restart) consumed(next, h.sent.at(-1).clientMessageId);
    await h.ended(id, {}, next);
    assert.deepEqual([h.sent.map(message => message.runtime), marked()], [restart ? ['agy-runtime', 'next'] : ['agy-runtime'], true]);
  }
});

test('a pane restart replays a started ACP notice only before its write receipt', async t => {
  for (const stage of ['started', 'delivered', 'consumed', 'key change only', 'delivered before start']) {
    const h = nativeLead(t, 'agy'), { deps, s } = h, id = randomUUID(), releases = [];
    s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, 'thread').id;
    await leadRunRegistry(s.bootstrapFile, h.folder, new Map(), deps.now).save([{ id, cwd: h.project.path, calledAt: 1 }]);
    const receipt = status => deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: id, status } });
    h.state.status = 'queued';
    await h.ended(id, {}, s, replay => releases.push(replay));
    if (stage !== 'delivered before start') {
      deps.roleInputEvent(s, { type: 'turn.started', transport: 'agy-acp', turnId: 'wake', payload: { clientMessageId: id, origin: 'automatic' } });
    }
    const written = ['delivered', 'consumed', 'delivered before start'].includes(stage);
    if (written) receipt('delivered');
    if (stage === 'consumed') receipt('consumed');
    receipt('queued');
    const marked = () => deps.hasRoleNotice('pane', { id, kind: 'finished' });
    assert.equal(marked(), stage === 'consumed', stage);
    const next = { ...s, nativeRuntimeSessionId: 'next', sessionKey: randomUUID() };
    fs.writeFileSync(next.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: h.project.path, sessionKey: next.sessionKey }), { mode: 0o600 });
    deps.sessions.set('pane', next);
    if (stage !== 'key change only') deps.roleInputEvent(next, { type: 'session.state', payload: { state: 'starting' } });
    assert.equal(marked(), written, stage);
    next.roleDeliveryId = bindRoleConversation(next.bootstrapFile, next.agent, 'thread').id;
    h.state.status = 'consumed';
    await deps.resumeRoleBatches(next, h.project);
    await Promise.all([h.ended(id, {}, next), deps.flushRoleEnds('pane')]);
    assert.deepEqual(h.sent.map(message => message.runtime), stage === 'started' ? ['agy-runtime', 'next'] : ['agy-runtime'], stage);
    receipt('consumed');
    await deps.resumeRoleBatches(next, h.project);
    assert.deepEqual([marked(), releases], [true, [false]]);
  }
});

test('receipt-only starts stay together when the lead is disabled, refuses without an id or loses its queue before starting', async t => {
  for (const stage of ['disabled', 'refused', 'unknown', 'started']) {
    const h = nativeLead(t, 'claude'), { deps, s } = h, ids = Array.from({ length: 4 }, randomUUID);
    s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, 'original').id;
    const batch = { id: randomUUID(), members: ids };
    await leadRunRegistry(s.bootstrapFile, h.folder, new Map(), deps.now).save(ids.map((id, i) => ({ id, cwd: h.project.path, calledAt: i + 1, batch })));
    for (const id of ids) h.receipts.set(id, { settled: true, startFailed: { code: 'timeout' }, exitCode: 1 });
    h.restart();
    deps.routing.seatsInfo = () => ({ conductor: stage !== 'disabled' });
    h.state.status = stage === 'refused' ? 'rejected' : 'queued';
    await deps.resumeRoleBatches(s, h.project);
    assert.equal(h.sent.length, stage === 'disabled' ? 0 : 1, stage);
    const clientMessageId = h.sent[0]?.clientMessageId;
    if (stage === 'started') deps.roleInputEvent(s, { type: 'turn.started', turnId: 'wake', payload: { clientMessageId } });
    if (h.state.status === 'queued' && clientMessageId) deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId, status: 'unknown' } });
    deps.routing.seatsInfo = () => ({ conductor: true });
    h.state.status = 'consumed';
    for (let pass = 0; pass < 2; pass++) {
      await deps.resumeRoleBatches(s, h.project);
      await h.check();
      await deps.flushRoleEnds('pane');
    }
    const text = told(...ids.map(id => [id, { reason: 'unconfirmed', exitCode: 1 }]));
    assert.deepEqual([h.texts(), ids.every(id => deps.hasRoleNotice('pane', { id, kind: 'finished' })), deps.pendingRoleEnds('pane')],
      [['disabled', 'started'].includes(stage) ? [text] : [text, text], true, undefined], stage);
  }
});

test('enabling conductor mode joins normal ends with the earlier members of a live batch once', async t => {
  for (const [count, prior] of [[1, 0], [4, 0], [4, 1]]) {
    const h = nativeLead(t, 'codex'), { deps, s } = h, ids = Array.from({ length: count }, randomUUID);
    deps.nativeSessions.applyMode = async () => false;
    deps.adapterOf = () => ({ notes: { message: send => ({ send }) } });
    deps.routing.modeNote = () => 'mode changed';
    const save = conductor => {
      deps.routing.seatsInfo = () => ({ conductor });
      return deps.tellMode(s, h.project);
    };
    await h.batch(ids);
    if (prior) await h.ended(ids[0]);
    await save(false);
    for (const id of ids.slice(prior)) await h.ended(id);
    assert.deepEqual(h.texts(), ['mode changed']);
    await save(true);
    assert.equal(h.texts().at(-1), told(...ids.map(id => [id])));
    await save(true);
    assert.deepEqual(h.texts().filter(text => text !== 'mode changed'), [told(...ids.map(id => [id]))]);
  }
});

// Observe the watch started by the inbox's initial sweep, without starting a second one.
function localInbox(t, { deps, s, project, folder }, poll = false) {
  Object.assign(deps, { directory: folder, bindRoleConversation, AgentCalls }, createRoleNotices(deps), createDispatchIntake(deps));
  s.calls = poll ? deps.callsOf(s, project) : new AgentCalls({ local: false });
  t.after(() => { deps.disposeDispatchInbox(); s.calls.dispose(); });
  return async (lead, thread = 'same-thread') => {
    const ready = Promise.withResolvers(), watch = deps.resumeRoleBatches;
    deps.resumeRoleBatches = (...args) => watch(...args).then(ready.resolve, ready.reject);
    deps.sessions.set('pane', lead);
    deps.bindRoleDelivery(lead, project, thread);
    if (!lead.nativeSpec?.leadScopePending) await ready.promise;
    deps.resumeRoleBatches = watch;
  };
}

for (const held of [false, true]) test(`a polled end survives a switch ${held ? 'while held' : 'before polling'} and wakes only its original thread`, async t => {
  const h = nativeLead(t, 'codex'), { deps, folder, project, s } = h, id = randomUUID();
  Object.assign(deps, { broadcast() {}, scheduleState() {}, send() {} });
  const bind = localInbox(t, h, true), { calls } = s, { key, root } = bindRoleConversation(s.bootstrapFile, s.agent, 'same-thread');
  calls.now = deps.now;
  calls.dispatchAlive = () => false;
  calls.feeds.readDispatch = async () => {};
  const batch = { id: randomUUID(), members: [id] };
  await leadRunRegistry(s.bootstrapFile, folder, new Map(), deps.now).save([{ id, batch, cwd: project.path, calledAt: 1 }]);
  const box = new DispatchOutbox({ directory: path.join(root, 'events'), id, sessionKey: key, projectId: 'pane', recover: true });
  box.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', title: 'Task', role: '执行', cwd: project.path,
    worktree: project.path, requested: { model: 'opus', effort: 'high', fast: false }, source: 'dispatch', at: 1000 });
  await bind(s);
  const change = () => bind({ ...s, roleDeliveryId: undefined }, 'other');
  if (held) h.state.phase = 'preparing';
  else await change();
  h.receipts.set(id, { settled: true, endedAt: 1500, ended: { ...end(id), agent: 'claude' } });
  for (h.state.clock of [2000, 3200]) { calls.refresh(id); await calls.work; }
  if (held) { h.state.phase = 'stable'; await change(); }
  await deps.flushRoleEnds('pane');
  assert.deepEqual([calls.calls.get(id).done, h.sent], [true, []]);
  for (let i = 0; i < 513; i++) deps.markRoleNotice('pane', { id: randomUUID(), kind: 'finished' });
  deps.disposeDispatchInbox();
  calls.dispose();
  s.calls = new AgentCalls({ local: false });
  Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
  await bind(s);
  await deps.resumeRoleBatches(s, project);
  assert.deepEqual(h.texts(), [told([id])]);
});

for (const mode of ['current', 'old', 'changed files']) test(`an unverified batch member stays out of its sibling's notice until the room is readable (${mode})`, async t => {
  const h = nativeLead(t, 'codex'), { deps, folder, project, s } = h, checks = [];
  deps.runBatchCheck = (_, members) => { checks.push(members.map(member => member.id)); };
  h.restart();
  const bind = localInbox(t, h), origin = mode === 'old' ? 'old' : 'current';
  const { key, root } = bindRoleConversation(s.bootstrapFile, s.agent, 'same-thread'), directory = path.join(root, 'events');
  const ids = [randomUUID(), randomUUID()].sort(), [a, b] = ids, batch = { id: randomUUID(), members: ids };
  const model = { model: 'opus', effort: 'high', fast: false }, pending = [], refused = [];
  let available = false;
  const room = createRoomObservations({
    context: () => ({ project, session: s, terminalId: 'pane', segmentId: 'current' }),
    ownerRun: () => null, report: assert.ifError, feed: { async run() {} },
    async read(_, op, { observedRunId }) {
      if (op === 'room-records' && observedRunId === a) return available ? { segmentId: origin } : { available: false };
    },
  });
  const deliver = deps.roleEnded;
  Object.assign(deps, { broadcast() {}, roomHost: { ...room, isOwnerRun: () => false },
    roleEnded: (...args) => pending.push(deliver(...args)), dispatchRefused: packet => refused.push(packet) });
  await leadRunRegistry(s.bootstrapFile, folder, new Map(), deps.now).save(ids.map(id => ({ id, batch, cwd: project.path, calledAt: 1 })));
  for (const id of ids) {
    const box = new DispatchOutbox({ directory, id, sessionKey: key, projectId: 'pane', recover: true });
    box.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', title: 'Task', role: '执行',
      cwd: project.path, worktree: project.path, requested: model, source: 'dispatch', at: 1000 });
    const event = end(id, { ...model, endedAt: 1001, outputTokens: null, activeMs: null,
      ...(id === b && mode === 'changed files' ? { filesChangedCount: 1 } : { needsDecision: true }) });
    box.append(event);
    h.receipts.set(id, { settled: true, ended: { ...event, agent: 'claude' } });
  }
  await bind(s);
  await Promise.all(pending);
  const seq = () => JSON.parse(fs.readFileSync(path.join(directory, a, 'ack.json'), 'utf8')).seq;
  assert.deepEqual([seq(), h.texts(), checks], [1, [told([b])], []]);
  available = true;
  await s.calls.dispatchReplay();
  await Promise.all(pending);
  await s.calls.dispatchReplay();
  assert.deepEqual([seq(), h.texts(), refused], origin === 'current' ? [2, [told([b]), told([a])], []]
    : [2, [told([b])], [{ id: a, code: 'dispatch.conversation_changed' }]]);
  assert.deepEqual(checks, []);
});

test('a closed pane and /new retire both delivered and held batches even when the thread number returns', async t => {
  for (const close of [true, false]) for (const held of [true, false]) {
    const h = nativeLead(t, 'codex'), { deps, s, project, folder } = h;
    const ids = Array.from({ length: 4 }, randomUUID), batch = { id: randomUUID(), members: ids };
    const bind = localInbox(t, h);
    await bind(s);
    await leadRunRegistry(s.bootstrapFile, folder, new Map(), deps.now).save(ids.map((id, i) => ({ id, batch, cwd: project.path, calledAt: i + 1 })));
    if (held) h.state.phase = 'preparing';
    for (const id of ids) {
      h.receipts.set(id, { settled: true, ended: { ...end(id), agent: 'claude' } });
      await h.ended(id);
    }
    if (close) {
      deps.sessions.delete('pane');
      deps.forgetRoleNotices('pane');
      deps.discardRoleEnds('pane');
      deps.disposeDispatchInbox('pane');
    }
    h.state.phase = 'stable';
    const leadScope = close ? undefined : randomUUID(), file = path.join(fs.mkdtempSync(path.join(folder, 'runtime-')), 'pane.json');
    const next = { ...s, sessionKey: close ? randomUUID() : s.sessionKey, nativeSpec: { leadScope }, bootstrapFile: file, roleDeliveryId: undefined };
    fs.writeFileSync(file, JSON.stringify({ projectId: 'pane', projectPath: project.path, sessionKey: next.sessionKey, leadScope }), { mode: 0o600 });
    await bind(next);
    assert.deepEqual([next.roleDeliveryId === s.roleDeliveryId, h.texts()], [false, held ? [] : [told(...ids.map(id => [id]))]]);
  }
});

test('a 513th receipt cannot make a signed batch recoverable again after a restart', async t => {
  const h = nativeLead(t, 'codex'), { deps, s, folder, project } = h, bind = localInbox(t, h);
  await bind(s);
  const ids = Array.from({ length: 513 }, randomUUID), rows = [];
  for (let i = 0; i < ids.length; i += 4) {
    const batch = { id: randomUUID(), members: ids.slice(i, i + 4) };
    for (const id of batch.members) {
      rows.push({ id, batch, cwd: project.path, calledAt: rows.length + 1 });
      h.receipts.set(id, { settled: true, ended: { ...end(id), agent: 'claude' } });
    }
  }
  const restart = async () => {
    deps.disposeDispatchInbox('pane');
    Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
    await bind({ ...s, nativeRuntimeSessionId: randomUUID(), roleDeliveryId: undefined });
  };
  const runs = leadRunRegistry(s.bootstrapFile, folder, new Map(), deps.now);
  await runs.save(rows.slice(0, -1));
  await restart();
  await runs.save(rows.slice(-1));
  await restart();
  await restart();
  assert.deepEqual([h.sent.length, ...[ids[0], ids.at(-1)].map(id => h.texts().filter(text => text.includes(id)).length)], [129, 1, 1]);
});

test('a thread cannot be redirected by a stale history index and its signed batch survives journal rollover', async t => {
  const h = nativeLead(t, 'codex'), { deps, folder, s, project, receipts } = h, bind = localInbox(t, h);
  const ids = Array.from({ length: 4 }, randomUUID), batch = { id: randomUUID(), members: ids };
  await bind(s, 'first');
  const root = path.join(folder, 'role-delivery'), file = path.join(root, s.roleDeliveryId, 'runs.json');
  await leadRunRegistry(s.bootstrapFile, folder, new Map(), deps.now).save(ids.map((id, i) => ({ id, batch, cwd: project.path, calledAt: i + 1 })));
  for (const id of ids) {
    receipts.set(id, { settled: true, ended: { ...end(id), agent: 'claude' } });
    await h.ended(id);
  }
  const other = { ...s, roleDeliveryId: undefined };
  await bind(other, 'other');
  const active = path.join(root, 'active-pane.json'), data = JSON.parse(fs.readFileSync(active));
  data.history = { [s.roleDeliveryId]: other.roleDeliveryId };
  fs.writeFileSync(active, JSON.stringify(data), { mode: 0o600 });
  const mark = () => deps.markRoleNotice('pane', { id: randomUUID(), kind: 'finished' });
  for (let i = 0; i < 508; i++) mark();
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, '{', { mode: 0o600 });
  const opens = t.mock.method(fs, 'openSync');
  mark(); mark(); mark();
  assert.equal(opens.mock.calls.some(({ arguments: [name] }) => String(name).startsWith(root)), false);
  opens.mock.restore();
  fs.writeFileSync(file, original, { mode: 0o600 });
  Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
  const next = { ...s, roleDeliveryId: undefined };
  await bind(next, 'first');
  assert.deepEqual([next.roleDeliveryId, h.texts()], [s.roleDeliveryId, [told(...ids.map(id => [id]))]]);
});

test('an unreadable local binding waits for verification, and a refused live end stays refused on return', async t => {
  const h = nativeLead(t, 'codex'), { s, deps, project, folder } = h, bind = localInbox(t, h);
  await bind(s);
  const active = path.join(folder, 'role-delivery', 'active-pane.json'), original = fs.readFileSync(active);
  const id = randomUUID(), batch = { id: randomUUID(), members: [id] };
  await leadRunRegistry(s.bootstrapFile, folder, new Map(), deps.now).save([{ id, batch, cwd: project.path, calledAt: 1 }]);
  const next = { ...s, roleDeliveryId: undefined, nativeSpec: {} };
  for (const damage of ['absent', 'invalid', 'directory']) {
    if (damage === 'invalid') fs.writeFileSync(active, '{', { mode: 0o600 });
    else fs.unlinkSync(active);
    if (damage === 'directory') fs.mkdirSync(active, { mode: 0o700 });
    await bind(next);
    assert.equal(next.nativeSpec.leadScopePending, true);
  }
  fs.rmdirSync(active);
  fs.writeFileSync(active, original, { mode: 0o600 });
  await bind(next);
  await bind({ ...next, nativeSpec: {}, roleDeliveryId: undefined }, 'other');
  const refused = [];
  deps.dispatchRefused = event => refused.push(event.id);
  h.receipts.set(id, { settled: true, ended: { ...end(id), agent: 'claude' } });
  await h.ended(id, {}, next);
  for (let i = 0; i < 512; i++) deps.markRoleNotice('pane', { id: randomUUID(), kind: 'finished' });
  for (let i = 0; i < 2; i++) {
    deps.disposeDispatchInbox('pane');
    Object.assign(deps, createRoleNotices(deps), createNativeHost(deps));
    await bind(next);
    await deps.flushRoleEnds('pane');
  }
  assert.deepEqual([next.roleDeliveryId, refused, h.sent], [s.roleDeliveryId, [id], []]);
});

test('a late consumption before a local retry records every member and releases each hold once', async t => {
  for (const count of [1, 4]) for (const first of ['unknown', 'rejected']) {
    const h = nativeLead(t, 'codex'), { s, deps } = h, ids = Array.from({ length: count }, randomUUID), released = [];
    await h.batch(ids);
    const receipt = status => deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: h.sent[0].clientMessageId, status } });
    deps.nativeSessions.send = async (_, runtime, message) => {
      h.sent.push(message);
      receipt(first);
      return { status: 'queued', clientMessageId: message.clientMessageId };
    };
    for (const id of ids) await h.ended(id, {}, s, () => released.push(id));
    const replay = first === 'rejected' && count === 4 ? h.ended(ids[0]) : null;
    for (const status of ['delivered', 'unknown', 'consumed', 'consumed']) receipt(status);
    await replay;
    for (const id of ids) await h.ended(id);
    assert.deepEqual([h.sent.length, deps.pendingRoleEnds('pane'), released, ids.every(id => deps.hasRoleNotice('pane', { id, kind: 'finished' }))],
      [1, undefined, ids, true]);
  }
});

test('a rejected batch survives flushes with conductor mode off and wakes the lead once when it returns', async t => {
  const h = nativeLead(t, 'agy'), { deps, s } = h, ids = [randomUUID(), randomUUID()];
  await h.batch(ids);
  h.state.status = 'queued';
  for (const id of ids) await h.ended(id);
  const clientMessageId = h.sent[0].clientMessageId;
  deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId, status: 'rejected' } });
  deps.routing.seatsInfo = () => ({ conductor: false });
  await deps.flushRoleEnds('pane');
  await deps.resumeRoleBatches(s, h.project);
  assert.equal(h.sent.length, 1);
  deps.routing.seatsInfo = () => ({ conductor: true });
  h.state.status = 'consumed';
  await Promise.all([deps.flushRoleEnds('pane'), deps.resumeRoleBatches(s, h.project)]);
  await deps.flushRoleEnds('pane');
  const text = told([ids[0]], [ids[1]]);
  assert.deepEqual([h.texts(), h.sent.at(-1).clientMessageId !== clientMessageId, ids.every(id => deps.hasRoleNotice('pane', { id, kind: 'finished' }))],
    [[text, text], true, true]);
});

test('a crash before consumption replays a written notice only without a matching reply or after rejection', async t => {
  for (const stage of ['written', 'replay', 'other turn', 'answered', 'rejected']) {
    const h = nativeLead(t, 'agy'), { deps, s } = h, id = randomUUID();
    deps.directory = h.folder;
    s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, 'thread').id;
    h.state.status = 'queued';
    await h.ended(id);
    const receipt = status => deps.roleInputEvent(s, { type: 'input.receipt', payload: { clientMessageId: id, status } });
    deps.roleInputEvent(s, { type: 'turn.started', turnId: 'wake', transport: 'agy-acp', payload: { clientMessageId: id } });
    receipt('delivered');
    if (stage !== 'written') deps.roleInputEvent(s, { type: 'item.delta', turnId: stage === 'other turn' ? 'other' : 'wake',
      replay: stage === 'replay', payload: { channel: 'text', text: 'OK' } });
    if (stage === 'rejected') receipt('rejected');
    h.restart();
    h.state.status = 'consumed';
    await h.ended(id);
    await h.ended(id);
    assert.deepEqual([h.sent.length, deps.hasRoleNotice('pane', { id, kind: 'finished' })], [stage === 'answered' ? 1 : 2, true], stage);
  }
});

test('a replay racing a flush after rejection shares the new input id and ignores the old receipt', async t => {
  for (const first of ['replay', 'flush', 'flush while disabled']) {
    const h = nativeLead(t, 'agy'), id = randomUUID();
    await h.batch([id]);
    h.state.status = 'queued';
    const receipt = (clientMessageId, status) => h.deps.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId, status } });
    const replay = () => h.ended(id, { needsDecision: true }), flush = () => h.deps.flushRoleEnds('pane');
    await replay();
    receipt(id, 'rejected');
    if (first === 'flush while disabled') {
      h.deps.routing.seatsInfo = () => ({ conductor: false });
      await flush();
      assert.equal(h.sent.length, 1);
      h.deps.routing.seatsInfo = () => ({ conductor: true });
    }
    await Promise.all(first === 'replay' ? [replay(), flush()] : [flush(), replay()]);
    const retry = h.sent.at(-1).clientMessageId;
    receipt(id, 'rejected');
    receipt(retry, 'consumed');
    await replay();
    await flush();
    assert.deepEqual([h.sent.length, retry !== id, h.deps.hasRoleNotice('pane', { id, kind: 'finished' }), h.deps.pendingRoleEnds('pane')], [2, true, true, undefined]);
  }
});

test('overlapping mode changes tell the final mode once, keeping the interrupted turn', async t => {
  const h = nativeLead(t, 'codex'), done = Promise.withResolvers();
  let first = true;
  h.deps.nativeSessions.applyMode = async () => { const stopped = first; first = false; return stopped; };
  h.deps.adapterOf = () => ({ notes: { message: send => ({ send }) } });
  h.deps.routing.modeNote = (project, session, agent, stopped) => stopped ? 'continue' : 'changed';
  h.deps.nativeSessions.send = async (id, runtime, message) => { h.sent.push(message); done.resolve(); };
  for (let i = 0; i < 3; i++) h.deps.tellMode(h.s, h.project);
  await done.promise;
  assert.deepEqual(h.texts(), ['continue']);
});

test('a batch the run list no longer describes, or one never listed, lets its ends go one by one', async t => {
  const h = nativeLead(t, 'codex'), [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  assert.equal(h.sent.length, 0);
  for (const file of fs.readdirSync(path.dirname(h.s.bootstrapFile))) {
    if (file.startsWith('lead-runs-') && file.endsWith('.json')) fs.writeFileSync(path.join(path.dirname(h.s.bootstrapFile), file), '{}', { mode: 0o600 });
  }
  await h.check();
  assert.deepEqual(h.texts(), [told([a])], 'the held end goes on its own once the list is unreadable');
  await h.ended(b);
  assert.deepEqual(h.texts().slice(1), [told([b])]);
  await h.batch([c, d], { sealed: false });
  await h.ended(c);
  await h.check();
  assert.equal(h.sent.length, 2, 'an unlisted batch waits for its list while its starts may still settle');
  h.state.clock += 120_001;
  await h.check();
  assert.deepEqual(h.texts().slice(2), [told([c])], 'and lets its ends go one by one once that wait is over');
});

test('a batch whose turn end was lost while its turn file stays lets each end go alone once UNSEALED_MS passed, and never twice', async t => {
  assert.equal(UNSEALED_MS, HOLD_MS, 'no end waits longer for an unlisted batch than for a listed one');
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b] = [randomUUID(), randomUUID()];
    await h.batch([a, b], { sealed: false, running: true });
    assert.ok(fs.existsSync(leadTurnFile(h.s.bootstrapFile)), `${agent}: Agentrix still takes the turn for running`);
    await h.ended(a);
    h.state.clock += UNSEALED_MS - 1;
    await h.check();
    assert.deepEqual(h.sent, [], `${agent}: the end waits for its batch until then`);
    h.state.clock += 1;
    await h.check();
    assert.deepEqual(h.texts(), [told([a])], `${agent}: then it goes alone, by the single end's way`);
    await h.check();
    await h.ended(a);
    assert.equal(h.sent.length, 1, `${agent}: a later look or a replayed end tells it no second time`);
    await h.ended(b);
    h.state.clock += UNSEALED_MS;
    await h.check();
    assert.deepEqual(h.texts().slice(1), [told([b])], `${agent}: the next end of the batch waits anew, at most as long`);
    assert.equal(h.checks.size, 0);
  }
});

test('a result the lead read in the owner\'s turn is left out of the batch\'s notice; a member waiting to start, or ended unheard, wakes it', async t => {
  const h = nativeLead(t, 'claude'), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  await h.batch([a, b, c]);
  await h.ended(a);
  h.deps.roleInputEvent(h.s, { type: 'turn.started', payload: { origin: 'user', clientMessageId: 'owner-1' } });
  await h.read(a);
  await h.ended(b);
  await h.ended(c);
  assert.deepEqual(h.texts(), [told([b], [c])], 'only what the lead has not read');
  const [d, e, f] = [randomUUID(), randomUUID(), randomUUID()];
  await h.batch([d, e, f]);
  await h.ended(d);
  h.receipts.set(e, { waiting: { message: 'waiting for sandbox permissions' } });
  await h.check();
  assert.deepEqual(h.texts().slice(1), [told([d])], 'a member waiting to start wakes the lead with the ends so far');
  h.receipts.set(e, { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
  await h.ended(f);
  await h.check();
  assert.deepEqual(h.texts().slice(2), [told([e], [f])], 'an end the app never heard is read from its receipt');
  await h.ended(e);
  assert.equal(h.sent.length, 3, 'and its late end is not told again');
});

test('an SSH lead, whose run list stays on the server, is woken by each end as before', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' }), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  await h.ended(b);
  assert.deepEqual(h.texts(), [told([a]), told([b])]);
});

test('an SSH role still reaches its lead while a mode save is pending and after it takes effect', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' });
  h.deps.routing.seatsInfo = () => ({ conductor: false });
  h.s.remoteConnection = { appliedRouting: { conductor: true } };
  const before = randomUUID(), after = randomUUID();
  await h.ended(before, { needsDecision: true });
  h.s.remoteConnection.appliedRouting.conductor = false;
  await h.ended(after, { needsDecision: true });
  assert.deepEqual(h.sent.map(item => item.clientMessageId), [before, after]);
});

test('an SSH role held through a cancelled switch reaches the same conversation once without a local run list', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' }), id = randomUUID();
  delete h.s.bootstrapFile;
  h.state.phase = 'waiting-turn';
  await h.ended(id, { needsDecision: true });
  h.state.phase = 'stable';
  await h.deps.flushRoleEnds('pane');
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual(h.sent.map(item => item.clientMessageId), [id]);
  await h.ended(id);
  h.state.phase = 'waiting-turn';
  const late = randomUUID(), discarded = [];
  h.deps.dispatchRefused = value => discarded.push(value.id);
  await h.ended(late);
  h.state.phase = 'stable';
  h.deps.sessions.set('pane', { ...h.s, nativeSpec: { leadScope: randomUUID() } });
  await h.deps.flushRoleEnds('pane');
  assert.equal(h.sent.length, 1, 'a new conversation cannot inherit a previous role');
  assert.deepEqual(discarded, [late]);
});

test('an SSH lead keeps every held end across the local outbox limit and a refused delivery', async t => {
  const h = nativeLead(t, 'claude', { kind: 'ssh' }), ids = Array.from({ length: 129 }, () => randomUUID());
  h.state.phase = 'waiting-turn';
  for (const id of ids) await h.ended(id);
  h.state.phase = 'stable';
  h.state.status = 'rejected';
  await h.deps.flushRoleEnds('pane');
  h.state.status = 'consumed';
  h.sent.length = 0;
  await h.deps.flushRoleEnds('pane');
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual(h.sent.map(message => message.clientMessageId), ids);
});

test('an SSH overflow releases completion and replays every saved end once on the original connection', async t => {
  const h = nativeLead(t, 'codex', { kind: 'ssh' }), ids = Array.from({ length: 257 }, randomUUID), released = [];
  h.deps.directory = h.folder;
  h.s.sessionId = randomUUID();
  h.state.phase = 'preparing';
  for (const id of ids) await h.ended(id, {}, h.s, replay => released.push(replay));
  assert.deepEqual([h.deps.pendingRoleEnds('pane').size, released], [256, [true]]);
  h.state.phase = 'stable';
  await Promise.all([h.deps.flushRoleEnds('pane'), h.deps.flushRoleEnds('pane')]);
  h.restart();
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual([h.sent.map(m => m.clientMessageId).sort(), released.length], [ids.sort(), ids.length]);
});

test('an SSH retry survives host loss with its new input id and remains bound to the original session', async t => {
  for (const same of [true, false]) {
    const h = nativeLead(t, 'codex', { kind: 'ssh' }), id = randomUUID(), refused = [];
    h.deps.directory = h.folder;
    h.deps.dispatchRefused = r => refused.push(r.id);
    h.s.sessionId = randomUUID();
    h.state.status = 'queued';
    await h.ended(id);
    h.deps.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId: id, status: 'rejected' } });
    const retry = h.deps.pendingRoleEnds('pane').get(id).retry;
    h.restart();
    h.state.status = 'consumed';
    if (!same) h.s.sessionId = randomUUID();
    await h.deps.flushRoleEnds('pane');
    await h.deps.flushRoleEnds('pane');
    assert.deepEqual([h.sent.map(m => m.clientMessageId), refused], [same ? [id, retry] : [id], same ? [] : [id]]);
  }
});

test('an absent SSH pane releases memory and stops its watch while its saved end remains replayable', async t => {
  const h = nativeLead(t, 'codex', { kind: 'ssh' }), id = randomUUID(), released = [];
  h.deps.directory = h.folder;
  h.s.status = 'exited';
  await h.ended(id, {}, h.s, replay => released.push(replay));
  h.deps.sessions.delete('pane');
  h.state.clock += HOLD_MS;
  await h.check();
  assert.deepEqual([h.deps.pendingRoleEnds('pane')?.size, released, h.checks.size], [undefined, [true], 0]);
  h.deps.sessions.set('pane', { ...h.s, status: 'codex' });
  await h.deps.flushRoleEnds('pane');
  assert.deepEqual(h.texts(), [told([id])]);
});

test('an SSH end on an exited host immediately follows only its original reconnected session', async t => {
  for (const same of [true, false]) {
    const h = nativeLead(t, 'codex', { kind: 'ssh' }), id = randomUUID(), refused = [];
    h.deps.dispatchRefused = r => refused.push(r.id);
    Object.assign(h.s, { status: 'exited', sessionId: randomUUID() });
    h.deps.sessions.set('pane', { ...h.s, nativeRuntimeSessionId: 'new', status: 'codex', sessionId: same ? h.s.sessionId : randomUUID() });
    await h.deps.flushRoleEnds('pane');
    await h.ended(id);
    assert.deepEqual([h.sent.map(m => m.runtime), refused, h.deps.pendingRoleEnds('pane')], [same ? ['new'] : [], same ? [] : [id], undefined]);
  }
});

test('an SSH reconnect delivers both a role end and a system notice received during replacement startup', async t => {
  const { createRouter } = require('../electron/features/native-session/router.cjs');
  const { createEventStream } = require('../electron/features/native-session/events.cjs');
  const h = nativeLead(t, 'codex', { kind: 'ssh' }), id = randomUUID(), streams = [];
  delete h.s.bootstrapFile;
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit);
    streams.push(stream);
    return { start() {
      stream.publish('session.state', { state: 'starting', reason: null });
      stream.publish('session.state', { state: 'idle', reason: null });
    }, snapshot: stream.snapshot, close() {}, send(input) { h.sent.push(input); return { status: 'consumed' }; } };
  } };
  const router = createRouter({ codex: provider, claude: {}, settings: { get: () => ({}) }, reconnectOptions: { delays: [0] },
    resolveSpec: () => ({ owner: 'gui', kind: 'ssh', projectId: h.project.id, terminalId: 'pane', sessionKey: h.s.sessionKey }),
    settleLeadSwitch: h.deps.nativeRouterOptions(null, provider, provider).settleLeadSwitch,
    emit(event) {
      if (event.type !== 'session.state' || event.payload.state !== 'starting' || streams.length !== 2) return;
      const next = { ...h.s, nativeRuntimeSessionId: event.runtimeSessionId };
      h.deps.sessions.set('pane', next);
      void h.ended(id, { needsDecision: true }, next);
      void h.deps.deliverSystemNotice(next, h.project, { key: 'watch', text: 'check done' });
    } });
  t.after(() => router.close());
  h.deps.nativeSessions = router;
  await router.start('pane', { agent: 'codex' });
  streams[0].publish('session.state', { state: 'disconnected', reason: 'connection_lost' });
  await router.settled();
  assert.deepEqual(h.texts().sort(), [told([id, { needsDecision: true }]), 'check done'].sort());
});

test('a member the pane\'s own check finds stuck lets the held ends go at once, naming it; its own end comes later on its own', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  const calls = new AgentCalls({ local: true, now: () => h.state.clock, workerAlive: () => true });
  t.after(() => calls.dispose());
  const call = { id: `dispatch:${b}`, key: b, dispatch: true };
  calls.calls.set(call.id, call);
  h.s.calls = calls;
  const activity = { createdAt: 0, activity: { confirmedAt: 900, lastMessageAt: h.state.clock, commandRunning: false, workerPid: 4242 } };
  calls.observeDispatchActivity(call, activity, true);
  await h.check();
  assert.equal(h.sent.length, 0, 'a member still talking is not stuck');
  h.state.clock += SILENCE_MS;
  calls.observeDispatchActivity(call, activity, true);
  assert.equal(call.stuck?.reason, 'silent');
  await h.check();
  assert.deepEqual(h.texts(), [`${told([a])}\n\n${still([b], { [b]: 'silent' })}`]);
  call.done = true;
  await h.ended(b);
  assert.deepEqual(h.texts().slice(1), [told([b])]);
});

test('a listed end wakes the lead once COALESCE_MS passed, naming the members still running; the rest still go together, and a flush lets a wait go', async t => {
  const h = nativeLead(t, 'codex'), [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  assert.deepEqual([COALESCE_MS, HOLD_MS], [1500, 5 * 60_000]);
  await h.batch([a, b, c, d]);
  await h.ended(a);
  h.state.clock += COALESCE_MS - 1;
  await h.check();
  assert.equal(h.sent.length, 0);
  h.state.clock += 1;
  await h.check();
  assert.deepEqual(h.texts(), [`${told([a])}\n\n${still([b, c, d])}`]);
  await h.ended(b);
  await h.ended(c);
  assert.equal(h.sent.length, 1);
  await h.ended(d);
  assert.deepEqual(h.texts().slice(1), [told([b], [c], [d])], 'the later ends wait anew and go together');
  const [e, f] = [randomUUID(), randomUUID()];
  await h.batch([e, f]);
  await h.ended(e);
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.deepEqual(h.texts().slice(2), [`${told([e])}\n\n${still([f])}`]);
  assert.equal(h.checks.size, 0);
});

test('closing the pane clears its waits; a lead away while restarting loses nothing and is told once it is back', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()], released = [];
  await h.batch([a, b]);
  await h.ended(a, {}, h.s, replay => released.push(replay));
  assert.equal(h.checks.size, 1);
  h.deps.discardRoleEnds(h.s.terminalId);
  assert.equal(h.checks.size, 0, 'no check runs on for a closed pane');
  assert.deepEqual(released, [false]);
  const reopened = { ...h.s, nativeRuntimeSessionId: 'reopened' };
  h.deps.sessions.set(h.s.terminalId, reopened);
  await h.ended(b, {}, reopened);
  assert.deepEqual(h.sent, [], 'the reopened pane hears nothing of the closed one\'s wait');

  const g = nativeLead(t, 'codex'), [c, d] = [randomUUID(), randomUUID()];
  await g.batch([c, d]);
  await g.ended(c);
  g.deps.sessions.delete(g.s.terminalId);
  g.state.clock += HOLD_MS;
  await g.check();
  assert.deepEqual(g.sent, [], 'nothing goes while the pane has no session');
  const back = { ...g.s, nativeRuntimeSessionId: 'back' };
  g.deps.sessions.set(g.s.terminalId, back);
  await g.check();
  assert.deepEqual(g.sent.map(message => [message.runtime, message.text]), [['back', `${told([c])}\n\n${still([d])}`]]);
});

test('a held end of the previous conversation does not wake the lead\'s new conversation', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()];
  h.deps.readLeadHandback = async (s, _project, id) => s.nativeSpec?.leadScope ? null : { seat: 'backend', answer: `Answer of ${id}.` };
  await h.batch([a, b]);
  await h.ended(a);
  assert.equal(h.sent.length, 0);
  const leadScope = randomUUID(), saved = JSON.parse(fs.readFileSync(h.s.bootstrapFile, 'utf8'));
  fs.writeFileSync(h.s.bootstrapFile, JSON.stringify({ ...saved, leadScope }), { mode: 0o600 });
  h.s.nativeSpec = { leadScope };
  await h.check();
  await h.ended(b);
  assert.deepEqual(h.sent, [], 'neither the held end nor the batch\'s later one reaches the new conversation');
});

test('a long absence stops batch polling and releases its end for replay when the pane returns', async t => {
  const h = nativeLead(t, 'codex'), id = randomUUID(), released = [];
  await h.batch([id, randomUUID()]);
  await h.ended(id, {}, h.s, replay => released.push(replay));
  h.deps.sessions.delete('pane');
  await h.check();
  h.state.clock += HOLD_MS;
  await h.check();
  assert.deepEqual([h.checks.size, released, h.sent], [0, [true], []]);
  h.deps.sessions.set('pane', h.s);
  await h.deps.flushRoleEnds('pane');
  await h.ended(id);
  assert.equal(h.sent.length, 1);
});

test('a batch let go twice while the lead cannot take it is told once with both parts, and every hold is freed', async t => {
  const h = nativeLead(t, 'claude'), ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()], released = new Map();
  const [a, b, c, d, e] = ids, ended = id => h.ended(id, {}, h.s, replay => released.set(id, replay));
  await h.batch(ids);
  await ended(a);
  await ended(b);
  h.state.phase = 'staged';
  h.receipts.set(c, { waiting: { message: 'waiting for sandbox permissions' } });
  await h.check();
  h.state.phase = 'stable';
  h.receipts.delete(c);
  await ended(c);
  h.state.phase = 'staged';
  for (const id of [d, e]) h.receipts.set(id, { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } });
  await h.check();
  assert.equal(h.sent.length, 0, 'both parts wait out the switch');
  h.state.phase = 'stable';
  await h.deps.flushRoleEnds(h.s.terminalId);
  assert.deepEqual(h.texts(), [told([a], [b], [c], [d], [e])]);
  assert.deepEqual([a, b, c].map(id => released.get(id)), [false, false, false]);
});

test('an end of a listed batch wakes the lead once COALESCE_MS passed, and ends that come within it wake it together', async t => {
  for (const agent of AGENTS) {
    const h = nativeLead(t, agent), [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await h.batch([a, b, c]);
    await h.ended(a);
    assert.equal(h.checks.size, 1, `${agent}: one look while the end waits`);
    h.state.clock += COALESCE_MS;
    await h.check();
    assert.deepEqual(h.texts(), [`${told([a])}\n\n${still([b, c])}`], `${agent}: an idle role is told at once, the running ones named`);
    await h.ended(b);
    h.state.clock += COALESCE_MS - 1;
    await h.ended(c);
    assert.deepEqual(h.texts().slice(1), [told([b], [c])], `${agent}: two ends within the window wake the lead once`);
    assert.equal(h.checks.size, 0);
  }
});

test('in a batch of five, one early wake leaves the others to wake the lead once together', async t => {
  const h = nativeLead(t, 'codex'), ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()], [a, b, c, d, e] = ids;
  await h.batch(ids);
  await h.ended(a);
  await h.ended(b, { needsDecision: true });
  await h.ended(c);
  await h.ended(d);
  assert.equal(h.sent.length, 1);
  await h.ended(e);
  assert.deepEqual(h.texts(), [told([a], [b, { needsDecision: true }]), told([c], [d], [e])]);
});

test('a member that failed to start after it was starting, or was found lost, counts as ended; a receipt end the lead must act on goes at once', async t => {
  const h = nativeLead(t, 'claude'), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a);
  h.receipts.set(b, { settled: true, exitCode: 1, startFailed: { type: 'dispatch.start-failed', id: b, code: 'spawn', message: 'spawn failed' } });
  await h.check();
  assert.deepEqual(h.texts(), [told([a], [b, { reason: 'error', exitCode: 1 }])]);

  const [c, d] = [randomUUID(), randomUUID()], batch = await h.batch([c, d]);
  await h.ended(c);
  await h.lost(d, batch);
  await h.check();
  assert.deepEqual(h.texts().slice(1), [told([c])], 'a lost member is not waited for');

  const [e, f, g] = [randomUUID(), randomUUID(), randomUUID()];
  await h.batch([e, f, g]);
  await h.ended(e);
  h.receipts.set(f, { ended: { agent: 'claude', reason: 'exit', exitCode: 0, needsDecision: true } });
  await h.check();
  assert.deepEqual(h.texts().slice(2), [told([e], [f, { needsDecision: true }])], 'a decision read from a receipt wakes the lead at once');

  const [i, j] = [randomUUID(), randomUUID()];
  await h.batch([i, j]);
  h.receipts.set(j, { waiting: { message: 'waiting for sandbox permissions' } });
  await h.ended(i);
  assert.deepEqual(h.texts().slice(3), [told([i])], 'the first wait looks at once for a member waiting to start');
});

test('a batch of six or more is told whole; past the input limit each handback is cut to its share and points to role_result', async t => {
  const h = nativeLead(t, 'codex'), ids = Array.from({ length: 7 }, () => randomUUID()), answers = new Map();
  h.deps.readLeadHandback = async (_s, _project, id) => answers.has(id) ? { seat: 'backend', answer: answers.get(id) } : null;
  for (const id of ids) answers.set(id, `Answer of ${id}.`);
  await h.batch(ids);
  for (const id of ids) await h.ended(id);
  assert.deepEqual(h.texts(), [ids.map(id => roleEndText(end(id), { seat: 'backend', answer: answers.get(id) })).join('\n\n')]);

  const large = Array.from({ length: 6 }, () => randomUUID());
  answers.set(large[0], 'short answer');
  for (const id of large.slice(1)) answers.set(id, '结果'.repeat(100_000));
  await h.batch(large);
  for (const id of large) await h.ended(id);
  const text = h.texts()[1];
  assert.ok(Buffer.byteLength(text) <= 960 * 1024, `${Buffer.byteLength(text)} bytes`);
  assert.ok(text.includes(roleEndText(end(large[0]), { seat: 'backend', answer: 'short answer' })), 'a short handback stays whole');
  for (const id of large.slice(1)) {
    assert.ok(text.includes(`[Agentrix] backend (${id})`), id);
    assert.ok(text.includes(`其余用 role_result 读取（${id}）`), id);
  }
  const at = large.map(id => text.indexOf(`(${id})`));
  assert.deepEqual(at.toSorted((x, y) => x - y), at, 'in the lead\'s order');
});

// A discussion of three whose members are at work by their receipts.
async function discussing(t, { agent = 'claude', others = [], ...how } = {}) {
  const h = nativeLead(t, agent), ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of ids) h.receipts.set(id, AT_WORK);
  await h.batch([...others, ...ids], { ...how, discussion: ids });
  return Object.assign(h, { ids, async later(ms) { h.state.clock += ms; await h.check(); } });
}

test('a discussion wakes its lead once with every answer however far apart they end, also across a restart, a flush, a failure and a stop', async t => {
  for (const agent of AGENTS) {
    const h = await discussing(t, { agent }), [a, b, c] = h.ids;
    await h.ended(b, { reason: 'error', exitCode: 1 });
    await h.later(COALESCE_MS);
    await h.later(2 * HOLD_MS);
    h.deps.closeRoleDelivery();
    h.restart();
    await h.ended(b, { reason: 'error', exitCode: 1 });
    await h.later(2 * HOLD_MS);
    await h.deps.flushRoleEnds('pane');
    await h.ended(c, { reason: 'killed', exitCode: null, stoppedBy: 'owner' });
    await h.later(2 * HOLD_MS);
    assert.deepEqual(h.sent, [], `${agent}: a researcher at work is waited for`);
    await h.ended(a);
    assert.deepEqual(h.texts(), [told([a], [b, { reason: 'error', exitCode: 1 }], [c, { reason: 'killed', exitCode: null, stoppedBy: 'owner' }])]);
    assert.equal(h.checks.size, 0);
  }
});

test('a researcher that waits for the computer or never starts does not split a discussion; one that waits for a permission does', async t => {
  const h = await discussing(t), [a, b, c] = h.ids;
  h.receipts.set(b, { waiting: { kind: 'resources', message: 'waiting for Agentrix' } });
  await h.ended(a);
  await h.later(2 * HOLD_MS);
  await h.ended(c);
  await h.later(2 * HOLD_MS);
  assert.deepEqual(h.sent, []);
  h.receipts.set(b, { settled: true, exitCode: 1, startFailed: { type: 'dispatch.start-failed', id: b, code: 'spawn', message: 'spawn failed' } });
  await h.check();
  assert.deepEqual(h.texts(), [told([a], [b, { reason: 'error', exitCode: 1 }], [c])]);
  const g = await discussing(t);
  g.receipts.set(g.ids[1], { waiting: { kind: 'sandbox', message: 'waiting for sandbox permissions' } });
  await g.ended(g.ids[0]);
  assert.deepEqual(g.texts(), [told([g.ids[0]])]);
});

test('a researcher that ended with a question, an approval or a refusal waits for its discussion, whose one notice says who asked', async t => {
  const question = { needsDecision: [{ question: 'How do I read the source?', options: [], recommendation: 'Allow commands.' }] };
  const asks = { decision: [{ needsDecision: true }, question], approval: [{}, { needsApproval: [{ action: 'Run a command', reason: 'To read' }] }],
    refusal: [{ refused: [{ action: 'Bash', target: 'cat', reason: 'scope' }] }, {}] };
  for (const [name, [event, asked]] of Object.entries(asks)) for (const how of ['live', 'receipt', 'restart', 'unlisted']) {
    const h = await discussing(t, how === 'unlisted' ? { sealed: false, running: true } : {}), [a, b, c] = h.ids, label = `${name}, ${how}`;
    const { route } = researcher(a);
    h.deps.readLeadHandback = async (_s, _project, id) => ({ seat: 'architect', answer: `Words of ${id}.`, route, ...(id === b && asked) });
    if (how === 'receipt') {
      await h.ended(a);
      h.receipts.set(b, { ended: { agent: 'claude', reason: 'exit', exitCode: 0, ...event } });
    } else await h.ended(b, event);
    if (how === 'restart') {
      h.deps.closeRoleDelivery();
      h.restart();
      await h.ended(b, event);
    }
    await h.later(COALESCE_MS);
    await h.later(HOLD_MS);
    await h.deps.flushRoleEnds('pane');
    if (how !== 'receipt') await h.ended(a);
    assert.deepEqual(h.sent, [], label);
    await h.ended(c);
    assert.equal(h.sent.length, 1, label);
    const parts = h.texts()[0].split(/(?=\[Agentrix\] architect)/);
    assert.deepEqual(parts.map(part => h.ids.findIndex(id => part.includes(`Words of ${id}.`))), [0, 1, 2], label);
    assert.deepEqual(parts.map(part => part.includes('ended with a question')), [false, name !== 'refusal', false], label);
    if (name === 'decision') assert.ok(parts[1].includes('Decision: How do I read the source?'), label);
    assert.equal(h.checks.size, 0, label);
  }
});

test('a researcher that waits for a permission or is newly stuck lets a held question go with it at once', async t => {
  for (const waits of ['permission', 'stuck']) {
    const h = await discussing(t), [a, b] = h.ids;
    let stuck = null;
    h.deps.roleWaits = { confirmedStuck: (_pane, id) => id === b ? stuck : null };
    await h.ended(a, { needsDecision: true });
    assert.deepEqual(h.sent, [], waits);
    if (waits === 'stuck') stuck = { reason: 'silent' };
    else h.receipts.set(b, { waiting: { kind: 'sandbox', message: 'waiting for sandbox permissions' } });
    await h.check();
    assert.equal(h.sent.length, 1, waits);
    assert.ok(h.texts()[0].startsWith(told([a, { needsDecision: true }])), waits);
  }
});

test('a stuck researcher is told once and then waited for no longer', async t => {
  const g = nativeLead(t, 'codex'), ids = Array.from({ length: 4 }, randomUUID), [d, e, f, i] = ids;
  for (const id of ids) g.receipts.set(id, AT_WORK);
  g.deps.roleWaits = { confirmedStuck: (_pane, id) => id === e ? { reason: 'silent' } : null };
  await g.batch(ids, { discussion: ids });
  await g.ended(d);
  assert.deepEqual(g.texts(), [`${told([d])}\n\n${still([e, f, i], { [e]: 'silent' })}`]);
  await g.ended(f);
  g.state.clock += HOLD_MS;
  await g.check();
  assert.equal(g.sent.length, 1, 'the stuck one is no news twice');
  await g.ended(i);
  assert.deepEqual(g.texts().slice(1), [`${told([f], [i])}\n\n${still([e], { [e]: 'silent' })}`]);
  await g.ended(e);
  assert.deepEqual(g.texts().slice(2), [told([e])]);
});

test('a lost turn end or an unreadable receipt holds a discussion five minutes at most, and a researcher at work still does not split it', async t => {
  const h = await discussing(t, { sealed: false, running: true }), [a, b, c] = h.ids;
  await h.ended(a);
  await h.later(UNSEALED_MS);
  await h.ended(b);
  await h.later(UNSEALED_MS);
  assert.deepEqual(h.sent, []);
  await h.ended(c);
  assert.deepEqual(h.texts(), [told([a], [b], [c])]);
  const g = await discussing(t), [d, e, f] = g.ids;
  g.receipts.delete(e);
  await g.ended(d);
  await g.ended(f);
  await g.later(HOLD_MS - 1);
  assert.deepEqual(g.sent, []);
  await g.later(1);
  assert.deepEqual(g.texts(), [`${told([d], [f])}\n\n${still([e])}`]);
});

test('the run that carries a stopped researcher on belongs to its discussion, a run of the owner’s does not', async t => {
  const h = await discussing(t), [a, b, c] = h.ids, next = randomUUID(), owners = randomUUID();
  h.receipts.set(next, AT_WORK);
  await h.carryOn(next, a);
  await h.carryOn(owners, a, 'owner');
  await h.ended(a, { reason: 'killed', exitCode: null, stoppedBy: 'owner', carriedOn: { runId: next } });
  await h.ended(b);
  await h.ended(c);
  await h.later(HOLD_MS);
  assert.deepEqual(h.sent, []);
  await h.ended(next);
  assert.equal(h.sent.length, 1);
  for (const id of [...h.ids, next]) assert.ok(h.texts()[0].includes(`Role run ${id} has ended`), id);
});

test('a member started in the same turn as a discussion wakes the lead as before, and neither waits for the other', async t => {
  const dev = randomUUID(), h = await discussing(t, { others: [dev] });
  await h.ended(h.ids[0]);
  await h.ended(dev);
  assert.deepEqual(h.texts(), [told([dev])]);
  await h.later(HOLD_MS);
  await h.ended(h.ids[1]);
  await h.ended(h.ids[2]);
  assert.deepEqual(h.texts().slice(1), [told(...h.ids.map(id => [id]))]);
});
