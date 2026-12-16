const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ciWatchEndText, isNoticeText, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { readRoomTimeline } = require('../electron/features/memory/room-timeline.cjs');

const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
const exit = id => ({ id, reason: 'exit', exitCode: 0 });
const handback = (id, seat, extra = {}) => roleEndText(exit(id), { seat, answer: '**修好了。**\n\n结论说明。\n- 第一条', ...extra });
const legacy = id => roleEndText(exit(id));
const running = ids => `[Agentrix] Still running in this batch: ${ids.join(', ')}. Their ends come in a later notice.`;
const check = '[Agentrix] Auto-check (npm test, 1234ms): exit 0\n✔ 12 tests pass';
// What Claude Code records for a long paste: the typed text inside its paste block.
const pasted = text => `\n\n<pasted_content id="9f5e">\n${text}\n</pasted_content id="9f5e">\n`;
const asked = handback(a, 'backend', { needsDecision: [{ question: '用哪种方案？', options: [{ label: 'A', effect: '快' }], recommendation: 'A' }],
  needsApproval: [{ action: '删除旧表', reason: '迁移需要' }] });

// Every shape a native or terminal lead is woken with (native-session/host.cjs endsText joins its parts with a blank line).
const notices = {
  single: handback(a, 'backend'),
  nested: handback(a, 'developer/frontend'),
  noSeat: roleEndText({ id: a, reason: 'killed', stoppedBy: 'owner' }, { answer: '停在一半。' }),
  failed: roleEndText({ id: a, reason: 'no-result' }, { seat: 'qa', answer: '没交回。' }),
  decisions: asked,
  batch: [handback(a, 'backend'), handback(b, 'frontend')].join('\n\n'),
  batchRunning: [handback(a, 'backend'), handback(b, 'frontend'), running([c])].join('\n\n'),
  batchStuck: [handback(a, 'backend'), running([`${b} (stuck: no output for 5 min)`, c])].join('\n\n'),
  batchChecked: [asked, handback(b, 'frontend'), check].join('\n\n'),
  legacyFirst: [legacy(a), handback(b, 'backend')].join('\n\n'),
  legacyRunning: [legacy(a), running([b])].join('\n\n'),
  legacyChecked: [legacy(a), '[Agentrix] Auto-check (npm test, 30001ms): exit none (stopped)\nStopped after 30 s.'].join('\n\n'),
  cut: roleEndText(exit(a), { seat: 'backend', answer: '很长的结论。'.repeat(200) }, 300),
  crlf: handback(a, 'backend').replace(/\n/g, '\r\n'),
  tagged: `[Agentrix notice ${randomUUID()}] ${handback(a, 'backend')}`,
  pasted: pasted([handback(a, 'backend'), check].join('\n\n')),
};
// The owner's own words, mentioning notices or quoting one inside a sentence.
const owner = {
  mention: `我看到 [Agentrix] backend (${a}) · handed back 这条了，为什么还没合并？`,
  prose: '[Agentrix] backend 修好了吗？',
  sameLine: `[Agentrix] backend (${a}) · handed back 然后呢`,
  outcome: `[Agentrix] backend (${a}) · done\n好了`,
  spacedSeat: `[Agentrix] backend team (${a}) · handed back\n好了`,
  badId: '[Agentrix] backend (r1) · handed back\n好了',
  runningAlone: running([a]),
  checkAlone: check,
  legacyThenProse: `${legacy(a)}\n\n这条为什么又来了？`,
  quoted: `这两条为什么又来了？${handback(a, 'backend')}`,
};

test('a handback notice in each shape it is sent reads as Agentrix’s, and owner words naming one never do', () => {
  for (const [name, text] of Object.entries(notices)) assert.equal(isNoticeText(text), true, name);
  for (const [name, text] of Object.entries(owner)) assert.equal(isNoticeText(text), false, name);
  assert.equal(isNoticeText(ciWatchEndText({ commit: '9a50ac576d1', state: 'completed', passed: 1 })), true, 'the CI notice still reads as before');
});

function replayRouter(t, agent, texts) {
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit, () => 200);
    let state = 'stopped';
    return {
      async resume() {
        stream.provider('restarted');
        stream.turn('replay-turn');
        texts.forEach((text, index) => stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text } },
          { itemId: `r:${index}`, replay: true }));
        stream.turn(null);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: 'restarted' };
      },
      snapshot: () => ({ ...stream.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const api = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({ saved: false }) } };
  const providers = agent === 'claude' ? { claude: { ...api, ...provider } } : { [agent]: provider, claude: api };
  const router = createRouter({ ...providers, settings: { get: () => ({ claudePath: 'api-then-terminal' }) },
    resolveSpec: (terminalId, kind) => ({ owner: 'gui', projectId: 'p', terminalId, cwd: '/fake', agent: kind, providerSessionId: 'restarted' }),
    emit() {} });
  t.after(() => router.close());
  return router;
}

test('replayed history of each CLI keeps handback notices as the system’s and owner words as the owner’s', async t => {
  const texts = [...Object.values(notices), ...Object.values(owner)];
  const expected = texts.map((_, index) => index < Object.keys(notices).length);
  for (const agent of ['claude', 'codex', 'agy']) {
    const router = replayRouter(t, agent, texts);
    await router.start('t', { agent, resume: true });
    const users = router.snapshot('t').events.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
    assert.deepEqual(users.map(event => event.payload.content.internal === true), expected, agent);
  }
});

// One end of each outcome a handback notice can state (dispatch-events.cjs roleOutcome).
const outcomes = [exit(a), { id: a, reason: 'no-result' }, ...['lead', 'owner', 'connection', undefined].map(stoppedBy => ({ id: a, reason: 'killed', stoppedBy })),
  { id: a, reason: 'error' }];

test('stored handback notices without a sender read back as the system’s, tagged or not; owner rows and prose stay visible', () => {
  using db = openMemoryDb(':memory:');
  const insert = db.prepare(`INSERT INTO timeline (id,kind,speaker_kind,speaker_agent,provider_session_id,body,provenance,occurred_at,recorded_at,
    metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const rows = [['single', 'session_input', 'unknown', notices.single], ['nested', 'session_input', 'unknown', notices.nested],
    ['replica', 'session_input', 'unknown', handback(a, 'developer#2')],
    ['longReplica', 'session_input', 'unknown', handback(a, 'a'.repeat(32) + '/' + 'b'.repeat(24) + '#4')],
    ['batch', 'system_notice', 'system', notices.batchChecked], ['pasted', 'session_input', 'unknown', notices.pasted],
    ['asked', 'owner_ask', 'owner', notices.single], ['mention', 'session_input', 'unknown', owner.mention],
    ['quoted', 'session_input', 'unknown', `请看看：${pasted(notices.single)}`], ['badId', 'session_input', 'unknown', owner.badId],
    ['tagged', 'session_input', 'unknown', notices.tagged], ['taggedPasted', 'session_input', 'unknown', pasted(notices.tagged)],
    ['crlf', 'session_input', 'unknown', notices.crlf], ['askedTagged', 'owner_ask', 'owner', notices.tagged],
    ['sameLine', 'session_input', 'unknown', owner.sameLine], ['outcome', 'session_input', 'unknown', owner.outcome],
    ['spacedSeat', 'session_input', 'unknown', owner.spacedSeat],
    ...outcomes.map((event, index) => [`ended${index}`, 'session_input', 'unknown', roleEndText(event, { seat: 'qa', answer: '结论。' })])];
  rows.forEach(([id, kind, speaker, body], index) => insert.run(id, kind, speaker, 'claude', 'thread', body, 'transcript_backfill', 1000 + index,
    1000 + index, JSON.stringify({ terminalId: 'pane' })));
  const segment = { providerSessionId: 'thread', agent: 'claude', runIds: [], startedAt: 0, endedAt: 9999 };
  const { rows: read } = readRoomTimeline(db, { segment, terminalId: 'pane', limit: 50 });
  assert.deepEqual(Object.fromEntries(read.map(row => [row.id, row.is_internal])),
    { single: 1, nested: 1, replica: 1, longReplica: 1, batch: 1, pasted: 1, asked: 0, mention: 0, quoted: 0, badId: 0, tagged: 1, taggedPasted: 1, crlf: 1,
      askedTagged: 0, sameLine: 0, outcome: 0, spacedSeat: 0, ...Object.fromEntries(outcomes.map((_, index) => [`ended${index}`, 1])) });
});
