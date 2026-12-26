const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const team = { names: new Map([['backend', { name: '后端', custom: false }]]), conductor: true, lead: 'lead' };
const icons = new Proxy({}, { get: () => () => null });
const load = rendererLoader({ '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => text }, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
const live = load('src/features/room/room-live.ts'), history = load('src/features/room/room-entries.ts');

const at = minute => 1_800_000_000_000 + minute * 60_000;
const agent = (role, runId = null) => ({ kind: 'agent', role, seatId: role === 'lead' ? 'lead' : 'backend', seatName: null, agent: 'codex', model: null, modelVerified: false, runId });
const entry = (key, minute, block) => ({ id: `s:room:${key}`, roomId: 't', segmentId: 's', turnId: null, at: at(minute), speaker: agent(block.kind === 'dispatch' ? 'lead' : 'role', 'r'),
  provenance: 'runtime_event', blocks: [block] });
const dispatch = (state, endedAt = null) => entry('dispatch:r', 1, { kind: 'dispatch', runId: 'r', seat: 'backend', title: '任务', state, readOnly: false, startedAt: at(1), endedAt });
const handback = entry('handback:r', 9, { kind: 'handback', runId: 'r', summary: '好了。', changedFiles: 0, checks: { passed: 0, failed: 0 }, needsDecision: 0 });

test('a run that ended with nothing handed back stands at its end, not at its start', () => {
  assert.equal(live.liveItems([dispatch('failed', at(9))])[0].at, at(9));
  assert.equal(live.liveItems([dispatch('running')])[0].at, at(1));
});

test('a run whose report the live room tells is not told as ended a second time by its older dispatch in the history', () => {
  const group = { segment: { id: 's', agent: 'codex', speaker: agent('lead') }, entries: [dispatch('done', at(9))], switchAfter: null, active: true };
  const parts = held => history.roomParts(history.withLive([group], new Map(held.map(item => [item.id, item])))).map(part => part.key);
  assert.deepEqual(parts([handback]), []);
  assert.deepEqual(parts([{ ...handback, id: 's:room:handback:x', blocks: [{ ...handback.blocks[0], runId: 'x' }] }]), ['s:run:r'], 'another run’s report leaves it');
});

test('a task’s short name never cuts a character in half', () => {
  const { RoomTalkMessage } = load('src/features/room/RoomTalk.tsx');
  const message = { key: 'k', at: null, speaker: agent('role', 'a'), to: agent('role', 'b'), text: '好', speakerTask: '一二三四五六七八九十一🎨图标', toTask: null, mentionsOwner: false };
  assert.match(renderToStaticMarkup(React.createElement(RoomTalkMessage, { message, projectId: 'p' })), /一二三四五六七八九十一🎨…/);
});

test('a report that begins with a line of wide spaces keeps its words whole after the opening', () => {
  const { reportParts } = load('src/features/room/report-units.ts');
  assert.deepEqual(reportParts('　\n按钮做完了。\n\n- 第一条'), { lead: '按钮做完了。', rest: '- 第一条' });
});
