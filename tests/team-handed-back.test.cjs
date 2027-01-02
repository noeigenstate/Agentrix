// A task handed back and not looked at yet, in the right column: its line in the left cards' words, its place, and a row that stays as tall as it was.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, icons = new Proxy({}, { get: (_, name) => () => React.createElement('svg', { 'data-icon': name }) });
const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} } }, relative);
const { memberPeople, teamWork } = load('src/features/agents/team-work.ts'), { directoryMembers } = load('src/features/agents/team-directory.ts');
const { TeamWorkList } = load('src/features/agents/TeamWork.tsx');

const roles = [['developer', '开发'], ['qa', '测试'], ['designer', '设计师']].map(([id, name]) => ({ id, name, source: 'custom', enabled: true }));
const row = (seat, more) => ({ terminalId: 'a', number: 1, call: { model: 'opus' },
  item: { id: `dispatch:${seat}:${more?.state}`, seat, title: `任务 ${seat}`, state: 'running', startedAt: 1, endedAt: null, ...more } });
const ended = (seat, more) => row(seat, { state: 'done', endedAt: 5, ...more });
const work = ({ active = [], finished = [], unread = true, team = roles }) =>
  teamWork(memberPeople(directoryMembers({ roles: team, active, finished, t, unread: () => unread }), { split: false, t }));
const html = people => renderToStaticMarkup(React.createElement(TeamWorkList, { work: people, onShow() {}, language: 'zh' }));
const said = people => people.map(({ id, handed }) => [id, handed]);

test('an unread handback has the words of its card on the left; read, and with a new task begun, it has none', () => {
  const finished = [ended('designer'), ended('qa', { openStep: true }), ended('developer', { failure: { reason: 'killed' } })];
  assert.deepEqual(said(work({ finished }).standby), [['developer', '已停止 · 任务 developer'], ['designer', '已交回：任务 designer']]);
  assert.deepEqual(work({ finished }).pressing.map(({ id, task }) => [id, task]), [['qa', '已交回，有一步等确认 · 任务 qa']], 'it waits for the owner');
  assert.deepEqual(said(work({ finished, unread: false }).standby), [['developer', null], ['qa', null], ['designer', null]], 'the same places: nobody moves as one is read');
  const [busy] = work({ finished, active: [row('designer')] }).working;
  assert.deepEqual([busy.task, busy.handed, busy.unread], ['任务 designer', null, true]);
});

test('who waits for the owner still stands first among the pressing; an unread failure stands there until it is read', () => {
  const people = { finished: [ended('developer', { failure: { reason: 'error' } })], active: [row('designer', { awaiting: 'x' })] };
  assert.deepEqual(work(people).pressing.map(({ id }) => id), ['designer', 'developer']);
  assert.deepEqual(work({ ...people, unread: false }).standby.map(({ id }) => id), ['developer', 'qa']);
});

test('while others work, one with an unread handback stands under the line of names, also one offline or off the team', () => {
  const team = roles.map(one => one.id === 'qa' ? { ...one, presence: { state: 'offline', reason: 'no_lead' } } : one);
  const busy = html(work({ team, active: [row('developer')], finished: [ended('qa'), ended('x-own', { seatName: '外援' })] }));
  assert.match(busy, /<b>待命<\/b><span class="team-fold-count">2<\/span><span class="team-fold-names">设计师<\/span>.*?data-person="temporary:x-own".*?已交回：任务 x-own/s);
  assert.match(busy, /<b>离线<\/b>.*?data-person="qa".*?已交回：任务 qa/s); assert.doesNotMatch(busy, /data-person="designer"/);
  const read = html(work({ active: [row('developer')], finished: [ended('qa')], unread: false }));
  assert.match(read, /team-fold-names">测试、设计师</); assert.doesNotMatch(read, /data-person="qa"|已交回|is-unread/);
});

test('the line stands on the name’s own, cut at its end and whole in the tooltip, in the greys there are', () => {
  const rest = html(work({ finished: [ended('qa')] }));
  assert.match(rest, /class="team-person is-unread"[^>]*title="[^"]*已交回：任务 qa"/);
  assert.match(rest, /<span class="team-person-line">(?:(?!<\/button>).)*?<span class="team-person-handed">已交回：任务 qa<\/span><\/span><\/button>/, 'on no line of its own');
  const css = readCss('src/features/agents/team-work.css');
  assertRule(css, '.team-person-handed', { 'min-width': '0', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap', color: 'var(--text-1)' });
  const unread = css.declarations.filter(({ selector }) => selector.includes('is-unread'));
  assert.ok(unread.length); assert.ok(unread.every(({ property, value }) => property === 'font-weight' || value === 'var(--text-1)'), 'no new colour, and no row taller');
});
