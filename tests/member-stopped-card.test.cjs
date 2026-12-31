const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// Main lists a run that was stopped or failed as 'reviewing' until the lead has read it: it has ended, so its member's card counts it as no work.
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const info = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, current: {}, routing: { state: 'trusted' },
  roles: [role('lead', '总指挥'), role('qa', '测试'), role('developer', '开发')] };
const NOW = Date.now(), wait = { kind: 'resources', reason: 'memory', freePercent: 5 };
const stopped = { reason: 'killed', exitCode: 1, stoppedBy: 'owner' }, broken = { reason: 'error', exitCode: 2 };
const item = (id, patch = {}) => ({ id: `dispatch:${id}`, state: 'running', role: '执行', title: id, startedAt: NOW - 60_000, endedAt: null, viewable: true, hidden: false,
  seat: 'developer', seatSource: 'declared', expected: null, ...patch });
// Ended a minute ahead: an end is unread only when it came after the directory first saw the project.
const ended = (id, failure, patch = {}) => item(id, { state: 'reviewing', endedAt: NOW + 60_000, failure, ...patch });
const retired = { state: 'done', hidden: true };
const icons = new Proxy({}, { get: () => () => null });

let projects = 0;
function card(t, items) {
  const listen = { addEventListener() {}, removeEventListener() {} }, relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
  stubGlobals(t, { ...listen, window: { agentrix: {}, ...listen }, document: { documentElement: { dataset: {}, lang: '' }, ...listen } });
  const seats = rendererLoader({ '@phosphor-icons/react': icons }, relative)('src/features/agents/team-directory.ts');
  const load = rendererLoader({ '@phosphor-icons/react': icons, './team-directory.ts': { ...seats, useDirectorySeats: () => info } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const calls = [{ agent: 'Claude Code', provider: 'Anthropic', model: 'claude-sonnet-5-5', effort: 'high', fast: false, tasks: [], items }];
  const project = { id: `stopped-${++projects}`, name: 'p', terminals: [{ id: 't1', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls } }] };
  const html = renderToStaticMarkup(React.createElement(load('src/features/agents/TeamDirectory.tsx').TeamDirectory, { project, previewOpen: false, onShowRoom: async () => true }));
  const cards = html.split('<li ').slice(2), drawn = cards.find(part => part.includes('开发</b>')), find = pattern => drawn.match(pattern)?.[1] ?? null;
  return { status: find(/^class="team-member is-(\w+)/), count: find(/team-member-count[^>]*>([^<]*)</), line: find(/team-member-preview">([^<]*)</),
    label: find(/aria-label="([^"]*)"/), first: cards[0] === drawn };
}
const face = ({ status, count, line }) => [status, count, line];

test('right after a stop the card says what happened and is not at work, and says the same once the lead has read it', t => {
  for (const patch of [{}, retired]) {
    const shown = card(t, [ended('p1', stopped, patch)]);
    assert.deepEqual(face(shown), ['idle', null, '已停止 · p1']);
    assert.equal(shown.label, '开发，待命，已停止 · p1', 'no reply came');
  }
  assert.equal(card(t, [ended('p1', null, retired)]).line, '已交回：p1');
});

test('×N counts the runs at work alone, and one held for room stays held beside a stopped one', t => {
  const stop = ended('m1', stopped);
  assert.deepEqual(face(card(t, [stop, item('m2'), item('m3', { startedAt: NOW - 1000 })])), ['working', '×2', 'm3']);
  assert.deepEqual(face(card(t, [stop, item('m2')])), ['working', null, 'm2']);
  assert.deepEqual(face(card(t, [stop, item('m2', { waitingFor: wait })])).slice(0, 2), ['resources', null]);
  assert.equal(card(t, [stop, ended('m2', null, { ...retired, endedAt: NOW + 90_000 })]).line, '已交回：m2', 'the newest end speaks');
});

test('a failed run still marks its member red with its reason, alone or beside work it is not counted in, and sorts it first', t => {
  assert.deepEqual(face(card(t, [ended('f', broken)])), ['failed', null, '出错退出（代码 2） · f']);
  const beside = card(t, [ended('f', broken), item('a'), item('b')]);
  assert.deepEqual([...face(beside), beside.first], ['failed', '×2', '出错退出（代码 2） · f', true]);
  const later = { startedAt: NOW + 70_000 };
  assert.equal(card(t, [ended('f', broken), ended('g', null, { ...retired, ...later, endedAt: NOW + 80_000 }),
    ended('s', stopped, { ...later, endedAt: NOW + 90_000 })]).line, '已停止 · s', 'a failure left behind stays behind when a newer run is stopped');
});
