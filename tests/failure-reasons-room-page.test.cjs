// Whoever sends a message to members sees what became of it with each one, why, and what to do next: the room's part of the page. The rooms, the bubbles and the
// drafts are the real stores of one window; main is a fake bridge.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]), REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const member = (seat, name) => ({ seat, name, model: 'm', agent: 'codex', running: [], lastRunId: null, billing: 'codex' });
const TEAM = [member('lead', '总指挥'), member('backend', '后端'), member('docs', '文档')], [, BACKEND, DOCS] = TEAM, LEAD = { ...TEAM[0], lead: true };
const WHY = '电脑内存不足，角色会在有空闲后自动启动，不用重发。', LOST = '服务器没有及时回应。', copy = runId => ({ ...BACKEND, copy: { runId, of: 'backend', title: runId } });
const flush = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
const word = (target, status, more) => ({ target, runId: null, status, ...more });
const entryOf = (id, deliveries, more) => ({ id, conversation: 'A', roomId: 't1', segmentId: 's', turnId: null, at: 1, speaker: { kind: 'owner' }, deliveries, targets: deliveries.map(({ target }) => target),
  blocks: [{ kind: 'text', text: '请核对' }], ...more });

// A window as it is loaded. entries: what main's room holds; storage: the page's own, which a reload keeps.
async function open(t, { entries = [], storage = new Map() } = {}) {
  let push, state, clicks = [];
  const calls = { sent: [], withdrawn: [], again: [] }, answers = { send: () => [] };
  const room = { onEntries: listener => { push = listener; return () => {}; }, entries: async () => ({ ok: true, value: { entries, conversation: 'A' } }), members: async () => ({ ok: true, value: TEAM }),
    send: async (_project, _terminal, input) => { calls.sent.push(input); return { ok: true, value: { messageId: input.messageId, deliveries: await answers.send(input) } }; },
    withdraw: async (...args) => { calls.withdrawn.push(args.at(-1)); return { ok: true }; } };
  const sessionStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage, agentrix: { room, onState: listener => { state = listener; return () => {}; } } }) });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useCallback: run => run, useState: value => [value, () => {}], useRef: current => ({ current }),
    useSyncExternalStore: (subscribe, read) => { subscribe(() => {}); return read(); } };
  const runtime = require('react/jsx-runtime');
  const jsx = make => (type, props, ...rest) => { if (props?.onClick) clicks.push([props.children, props.onClick]); return make(type, props, ...rest); };
  const load = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './i18n': { t: fill, currentLanguage: () => 'zh' }, './platform': {}, './Markdown': { Markdown: ({ text }) => text }, './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) },
    './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null }, './native-bridge.ts': { nativeBridge: () => undefined },
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(TEAM.map(({ seat, name }) => [seat, { name, custom: true }])), lead: 'lead' }) } }, REAL);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { RoomLiveSource } = load('src/features/room/RoomLive.tsx'), mentions = load('src/features/reading/room-mentions.ts');
  drafts.useHandoff('t1', null, null); drafts.keepCards('t1', 'rs1', []);
  const draw = () => {
    let drawn = []; clicks = [];
    const { rooms, alone } = drafts.draftsOf('t1');
    RoomLiveSource({ projectId: 'p1', terminalId: 't1', onError() {}, onInserts: list => { drawn = list; }, resend: { recorded: rooms, alone,
      send: (id, _message, failed, owed) => calls.again.push([id, owed(TEAM).map(({ seat, copy: of }) => of?.runId ?? seat)]) } });
    return drawn.map(({ node }) => renderToStaticMarkup(node)).join('\n');
  };
  draw(); await flush();
  const offered = label => { draw(); return clicks.filter(([words]) => words === label).map(([, click]) => click); };
  return { drafts, mentions, calls, answers, draw, storage, offered, text: () => draw().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    push: (id, deliveries, more) => push({ projectId: 'p1', terminalId: 't1', conversation: 'A', entries: [entryOf(id, deliveries, more)] }),
    // What main's workspace says of a run: what it waits for, or null once it is at work.
    run: (id, waitingFor, failure) => state({ projects: [{ terminals: [{ agentUsage: { calls: [{ items: [{ id: `dispatch:${id}`, waitingFor, failure }] }] } }] }] }),
    // The owner's message to these, as the box sends it; the lead's own answer is the caller's to give.
    async send(targets, deliveries) {
      const roles = targets.filter(target => !target.lead), withLead = roles.length < targets.length; answers.send = () => deliveries;
      const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets }, targets.map(drafts.wayOf));
      const answer = await mentions.sendToRoom({ projectId: 'p1', terminalId: 't1', messageId: sent.roomId, text: '请核对', targets: roles, withLead, lead: withLead ? sent.messageId : undefined });
      return { sent, answer };
    } };
}
const waiting = word({ seat: 'backend' }, 'waiting', { reason: 'SSH 连接已断开' });

test('a message the lead refuses keeps the member’s bubble, receipt and 撤回, at once, told later or after a reload; taken after all, it is the lead’s again', async t => {
  for (const late of [false, true]) {
    const view = await open(t), { drafts } = view, { sent } = await view.send([LEAD, BACKEND], [waiting]);
    assert.equal(view.text(), '', 'the lead’s own bubble draws it');
    if (late) { drafts.answerSend(sent, drafts.LEAD, 'taken'); drafts.hearLead('t1', () => 'refused', () => WHY); } else drafts.answerSend(sent, drafts.LEAD, 'refused', WHY);
    assert.match(view.text(), /^@后端 请核对 等后端上线：SSH 连接已断开 撤回$/);
    const next = await open(t, { storage: view.storage, entries: [entryOf(sent.roomId, [waiting], { withLead: true })] });
    assert.match(next.text(), /^@后端 请核对 等后端上线：SSH 连接已断开 撤回$/, 'after a reload');
    next.offered('撤回')[0](); assert.deepEqual(next.calls.withdrawn, [{ seat: 'backend' }]);
    next.drafts.hearLead('t1', () => 'taken'); assert.equal(next.text(), '');
  }
});

test('a refused draft main gives back after a switch says why, a doubtful one why nobody can tell, and one for nobody known too; a reason has its bound', async t => {
  const { drafts } = await open(t), long = '长'.repeat(3000);
  const refuse = (targets, told, reason, more) => { const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: reason, ...more, targets }, targets.map(drafts.wayOf));
    for (const target of targets) drafts.answerSend(sent, drafts.wayOf(target), told, reason); };
  refuse([BACKEND], 'refused', 'a'); refuse([BACKEND], 'unknown', 'b'); refuse([LEAD, DOCS], 'refused', 'c'); refuse([DOCS], 'refused', long, { text: 'long' }); refuse([copy('r2')], 'refused', 'd');
  drafts.bringBack({ terminalId: 't1', messageId: 'm1', text: 'e', quote: null, missing: 0, refused: [{ person: 'run:gone', member: null, reason: 'e' }] });
  const plain = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'f' }); drafts.answerSend(plain, drafts.LEAD, 'refused', 'f');
  const given = structuredClone({ version: 1, ...drafts.carriable(drafts.forMain('t1', drafts.draftsOf('t1'), [])) });
  assert.deepEqual(given.rooms.map(({ why }) => why && Object.entries(why).map(([way, reason]) => [way, reason.length])),
    [[['backend', 1]], [['backend', 1]], [['', 1], ['docs', 1]], [['docs', 2000]], [['run:r2', 1]], [['run:gone', 1]]]);
  const next = await open(t); next.drafts.restoreDrafts('t1', given);
  const said = Object.fromEntries(next.drafts.draftsOf('t1').unsent.map(({ text, why, doubt }) => [text, [why, doubt]]));
  assert.deepEqual(said, { a: [{ backend: 'a' }, undefined], b: [{}, { backend: 'b' }], c: [{ '': 'c', docs: 'c' }, undefined], long: [{ docs: long.slice(0, 2000) }, undefined],
    d: [{ 'run:r2': 'd' }, undefined], e: [{ 'run:gone': 'e' }, undefined], f: [{ '': 'f' }, undefined] });
});

test('a reason that comes with the refusal takes the place of why nobody could tell, and a doubt is never kept as a refusal', async t => {
  const { drafts } = await open(t), sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'x', targets: [BACKEND] }, ['backend']), first = () => { const [{ why, doubt }] = drafts.draftsOf('t1').unsent; return [why, doubt]; };
  drafts.answerSend(sent, 'backend', 'unknown'); assert.deepEqual(first(), [{}, undefined]);
  drafts.answerSend(sent, 'backend', 'unknown', LOST); assert.deepEqual(first(), [{}, { backend: LOST }]);
  drafts.answerSend(sent, 'backend', 'refused', '满了。'); assert.deepEqual(first(), [{ backend: '满了。' }, undefined]);
});

test('two copies of one seat have a receipt, a 撤回 and a 重新发送 each by its run, and one nobody knows has its word too', async t => {
  const view = await open(t), wait = runId => word({ runId }, 'waiting');
  const { answer } = await view.send([copy('r1'), copy('r2')], [word({ runId: 'r1' }, 'delivered', { runId: 'r1' }), wait('r2')]);
  assert.deepEqual(answer.deliveries.map(({ copy: of, status }) => [of.runId, status]), [['r1', 'delivered'], ['r2', 'waiting']]);
  view.offered('撤回给后端的留言')[0](); await flush();
  assert.deepEqual([view.calls.withdrawn, view.mentions.roomSent('t1')[0].deliveries.map(({ status }) => status)], [[{ runId: 'r2' }], ['delivered', 'withdrawn']]);
  view.push('m1', [word({ runId: 'r1' }, 'delivered'), word({ runId: 'r2' }, 'failed', { reason: 'x' })]);
  view.offered('重新发送')[0](); assert.deepEqual(view.calls.again, [['m1', ['r2']]]);
  const nobody = await view.send([{ ...member('', '某人'), copy: { runId: 'who', of: '', title: '' } }], [word({ runId: 'who' }, 'failed', { reason: '找不到。' })]);
  assert.deepEqual(nobody.answer.deliveries.map(({ copy: of, name, status, reason }) => [of.runId, name, status, reason]), [['who', '某人', 'failed', '找不到。']]);
  view.push(nobody.sent.roomId, [word({ runId: 'who' }, 'failed', { reason: '找不到。' })]); assert.equal(view.text().match(/找不到。/g).length, 1);
});

test('送达状态未知 says why where main does, on the bubble and the recorded message, with no 重新发送', async t => {
  const view = await open(t);
  await view.send([BACKEND, DOCS], [word({ seat: 'backend' }, 'unknown', { reason: LOST }), word({ seat: 'docs' }, 'unknown')]);
  assert.match(view.text(), /后端 送达状态未知：服务器没有及时回应。；文档 送达状态未知$/);
  view.push('m1', [word({ seat: 'backend' }, 'unknown', { reason: LOST })]);
  assert.match(view.text(), /送达状态未知：服务器没有及时回应。/); assert.deepEqual(view.offered('重新发送'), []);
});

test('a member held for memory or CPU is a calm waiting line by either way main tells it, and 已启动 once it works', async t => {
  const started = more => word({ seat: 'backend' }, 'started', { runId: 'r1', ...more }), held = { kind: 'resources', reason: 'memory', freePercent: 8 };
  const speaker = { kind: 'agent', role: 'role', seatId: 'backend', runId: 'r1' };
  for (const recorded of [false, true]) for (const [more, line] of [[{ reason: WHY }, `等待启动：${WHY}`], [{}, '等待系统资源（内存剩余 8%）']]) {
    const view = await open(t), put = () => recorded ? view.push('m1', [started(more)]) : view.send([BACKEND], [started(more)]);
    await put(); view.draw(); if (!more.reason) view.run('r1', held);
    assert.ok(view.text().endsWith(line), view.text()); assert.match(view.draw(), /<small role="status">/); assert.doesNotMatch(view.draw(), /重新发送|role="alert"/);
    assert.deepEqual(view.drafts.draftsOf('t1').unsent, []);
    view.run('r1', null); assert.match(view.text(), /请核对 已启动$/);
    // Long over: the workspace has no word of the run any more, but the room has its report.
    const later = await open(t, { entries: [entryOf('m2', [started({ reason: WHY })]), { ...entryOf('h', []), deliveries: undefined, speaker, blocks: [{ kind: 'text', text: '好了' }] }] });
    assert.match(later.text(), /请核对 已启动/);
  }
});

test('a member over while it was still held reads neither as started nor as starting by itself, on the bubble and the recorded message', async t => {
  const started = word({ seat: 'backend' }, 'started', { runId: 'r1', reason: WHY }), held = { kind: 'resources', reason: 'memory', freePercent: 8 };
  for (const recorded of [false, true]) {
    const view = await open(t);
    if (recorded) view.push('m1', [started]); else await view.send([BACKEND], [started]);
    view.draw(); view.run('r1', held); assert.match(view.text(), /等待启动/);
    for (let push = 0; push < 2; push++) { view.run('r1', null, { reason: 'killed' }); assert.match(view.text(), /请核对 送达状态未知$/); }
  }
  // The app started again: main's word on it is the first the window hears.
  const later = await open(t, { entries: [entryOf('m1', [word({ seat: 'backend' }, 'failed', { runId: 'r1', reason: '没有启动，请再发一次。' })])] });
  assert.match(later.text(), /未送达：没有启动，请再发一次。 重新发送$/);
  later.offered('重新发送')[0](); assert.deepEqual(later.calls.again, [['m1', ['backend']]]);
});

test('a refusal that comes after 已排队 changes the bubble and offers 重新发送 once', async t => {
  const view = await open(t), { sent } = await view.send([BACKEND], [word({ seat: 'backend' }, 'queued', { runId: 'r1' })]), refused = [word({ seat: 'backend' }, 'failed', { runId: 'r1', reason: '角色结束前未收到消息，请再发一次。' })];
  view.drafts.answerSend(sent, 'backend', 'queued'); assert.match(view.text(), /已排队$/);
  view.push(sent.roomId, refused); view.push(sent.roomId, refused);
  assert.match(view.text(), /^@后端 请核对 未送达：角色结束前未收到消息/); assert.doesNotMatch(view.text(), /已排队/);
  const [again, ...more] = view.offered('重新发送'); again();
  assert.deepEqual([more, view.calls.again, view.drafts.draftsOf('t1').unsent], [[], [[sent.roomId, ['backend']]], []]);
  view.drafts.standFor('t1', sent.roomId, ['backend']); assert.deepEqual(view.offered('重新发送'), []);
});

test('a member taken off the team while the message is written is named as its mark goes', async t => {
  let reads = [TEAM, TEAM.slice(0, 1)], targets = []; const errors = [], input = { current: { selectionStart: 2, selectionEnd: 2, focus() {}, setSelectionRange() {} } };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { room: { send() {}, members: async () => ({ ok: true, value: reads.length > 1 ? reads.shift() : reads[0] }) } } }) });
  const harness = hookHarness('src/features/reading/useMentions.ts', { './i18n': { t: fill }, './mention-tokens': require('../src/features/reading/mention-tokens.ts') }); t.after(() => harness.dispose());
  const draw = () => harness.render('useMentions', { projectId: 'p13', terminalId: 't13', draft: '@后', input, disabled: false, edit() {}, onError: message => errors.push(message), targets, onTargets: list => { targets = list; },
    holdTargets: () => ({ draft: 'box', held: () => true, mark: change => { targets = [...change(targets)]; } }) }).result;
  draw(); await flush(); draw(); await flush();
  window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p13', action: 'add', seat: 'backend' } })); await flush();
  assert.deepEqual([targets, errors], [[], ['后端 已从团队移除或停用，已取消 @。']]);
});
