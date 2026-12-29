const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');
const { reportParts } = require('../src/features/room/report-units.ts');
const { withQuote } = require('../src/features/reading/message-quote.ts');

test('a report whose opening holds part of a formula, or a reference defined elsewhere in it, is one text; any other keeps its opening', () => {
  for (const text of ['$$\nx^2+y^2=z^2\n$$\n\n证明如下。', '\\[\nF=ma\n\\]\n\nForce', '结论是 $$\nx\n$$\n完。', 'Details [reference][doc].\n\n[doc]: https://example.org/doc',
    'See [Doc].\n\n> [doc]: https://example.org/doc', '# 见 [说明][]\n\n正文。\n\n[说明]: docs/a.md', '[doc]: https://example.org/doc\n\nSee [it][doc].']) {
    assert.deepEqual(reportParts(text), { lead: '', rest: text });
  }
  for (const [lead, rest] of [['进程号是 `$$`。', '用 `echo $$` 看。'], ['$$a+b$$ 成立。', '另有 $$c$$。'], ['改了 [a] 一处。', '[doc]: https://example.org/doc'], ['花了 $$ 不少。', '完。']]) {
    assert.deepEqual(reportParts(`${lead}\n\n${rest}`), { lead, rest });
  }
});

const member = { kind: 'agent', role: 'role', seatId: 'tester', seatName: 'Tester', runId: 'r', agent: 'codex', modelVerified: false, model: null };
// What main records of the owner's message once a member answers it.
async function answered(text) {
  const owner = { id: 's:room:m1', roomId: 't', at: 5, segmentId: 's', speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text }], targets: [{ seat: 'tester' }],
    deliveries: [{ target: { seat: 'tester' }, status: 'delivered', runId: 'r' }] }, entries = [owner];
  const room = createRoomEntries({ load: async (_room, query) => query.owner ? [owner] : [], save: async () => true, publish: packet => entries.push(...packet.entries) });
  await room.message({ project: { id: 'p' }, terminalId: 't', segmentId: 's', provesTarget: async () => true },
    { id: 'answer', kind: 'owner-reply', at: 10, replyTo: owner.id, text: 'Looks good' }, member, { kind: 'owner' });
  return entries;
}

test('a reply keeps the owner’s own words of the message it answers: a long quotation before them is left out, and then they are cut', async () => {
  const said = async text => (await answered(text)).at(-1).replyTo.excerpt;
  assert.equal(await said(withQuote('word '.repeat(70), '检查这些数据', 'Lead')), '检查这些数据');
  assert.equal(await said('> a\r\n>\r\n> b\r\n\r\n第一行\r\n> 自己写的'), '第一行\r\n> 自己写的');
  assert.equal((await said(withQuote('a', '主'.repeat(300)))).length, 240);
  assert.equal(await said('> 只有这一行'), '> 只有这一行', 'a line written by hand is all the message says');
  assert.equal(await said('>=5 条'), '>=5 条');
});

test('the bubble sent from here stands where the quote of a member’s answer leads, as the room’s own copy does', async t => {
  const pushed = [];
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, getElementById: () => null },
    window: Object.assign(new EventTarget(), { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; }, members: async () => ({ ok: true, value: [] }),
      send: async (...args) => ({ ok: true, value: { messageId: args[2].messageId, deliveries: [{ target: { seat: 'tester' }, runId: 'r', status: 'delivered' }] } }) } } }) });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const load = rendererLoader({ react: hooks, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Markdown': { Markdown: ({ text }) => text },
    './ReplyQuote': { ReplyQuote: ({ asks }) => React.createElement('q', { 'data-ask': asks[0].id }) },
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(), lead: 'lead' }), useSeatNames: () => new Map() } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const { useRoomInserts } = load('src/features/room/RoomLive.tsx'), { sendToRoom } = load('src/features/reading/room-mentions.ts');
  const drawn = () => useRoomInserts('p', 't', () => {}).map(({ node }) => renderToStaticMarkup(node)).join('');
  const places = html => [...html.matchAll(/data-reading-entry="([^"]+)"/g)].map(([, id]) => id);
  drawn();
  const [owner, reply] = await answered('看下接口');
  pushed[0]({ projectId: 'p', terminalId: 't', entries: [owner, reply] });
  assert.ok(places(drawn()).includes('s:room:m1'), 'the room’s own copy');
  await sendToRoom({ projectId: 'p', terminalId: 't', messageId: 'm1', text: '看下接口', targets: [{ seat: 'tester', name: 'Tester', copies: [], running: [] }] });
  const html = drawn(), [, quoted] = /data-ask="([^"]+)"/.exec(html);
  assert.match(html, /reading-room-sent/);
  assert.equal(places(html).filter(id => id === quoted).length, 1);
});
