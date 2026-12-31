// The members of the team dialog stand in a table: one line each with icon, role, model with its depth, duty and ⋯. The lead's entry above is no row of it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const team = require('./fixtures/team-seats.json');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const load = rendererLoader({
  '@phosphor-icons/react': new Proxy({}, { get: () => () => React.createElement('svg') }), 'react-dom': { createPortal: node => node, flushSync: run => run() },
  './TeamMemoryTab': { TeamMemoryTab: () => null },
}, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);

const LONG = { id: 'x-long', name: '负责跨端发布与回滚演练的工程师', duty: '发布前逐项核对三个系统的安装包、签名和回滚步骤，把结果写成一页清单' };
function dialog(language, conductor = true) {
  load('src/shared/i18n.ts').applyLanguage(language);
  const shipped = role => ({ ...role, source: 'builtin', kind: role.id === 'orchestrator' ? 'lead' : 'member', enabled: true, defaultEnabled: true, locked: [] });
  const config = { conductor, roles: { [LONG.id]: { from: 'developer', name: LONG.name, enabled: true, definition: { description: LONG.duty, access: 'scoped' } } } };
  const info = { seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [],
    defaults: team.defaults, template: { roles: {} }, config, effective: team.defaults, current: null, currentRoles: null, leadPending: null, catalog: [],
    routing: { layer: 'file', state: 'trusted', remote: false, path: 'routing.json', digest: 'd', actions: [] }, installed: { claude: true, codex: true } };
  const { SeatsDialog } = load('src/features/agents/SeatsDialog.tsx');
  return renderToStaticMarkup(React.createElement(SeatsDialog, { info, projectId: 'p', terminalId: 't', onClose() {} }));
}
const rowOf = (html, id) => html.split('data-role-slot="').find(part => part.startsWith(`${id}"`));

test('each member is one row of role, model with depth, duty and ⋯ under the column heads, and the lead’s entry is none', () => {
  for (const [language, heads, more] of [['zh', ['角色', '模型', '职责'], '设计师：角色操作'], ['en', ['Role', 'Model', 'Duty'], 'Designer: role actions']]) {
    const html = dialog(language), row = rowOf(html, 'designer');
    assert.match(html, new RegExp(`class="seats-columns" aria-hidden="true">${heads.map(head => `<span>${head}</span>`).join('')}</div>`));
    const parts = ['seats-role-icon', 'seats-tile-name', 'seats-gem-name', 'seats-gem-summary', 'seats-member-duty', 'data-role-more="designer"'].map(part => row.indexOf(part));
    assert.ok(parts.every((at, index) => at > (parts[index - 1] ?? -1)), parts.join());
    assert.match(row, new RegExp(`aria-label="${more}"`));
    const lead = html.slice(html.indexOf('data-seat="orchestrator"'), html.indexOf('data-conductor'));
    assert.doesNotMatch(lead, /seats-member-duty|data-role-more/);
  }
});

test('a long name and a long duty stand whole in their tooltips, and the row’s button is described by its duty', () => {
  const row = rowOf(dialog('zh'), LONG.id);
  assert.ok(row.includes(`<b title="${LONG.name}">`));
  assert.ok(row.includes(`id="seats-duty-${LONG.id}" title="${LONG.duty}">${LONG.duty}</span>`));
  assert.ok(row.includes(`aria-describedby="seats-duty-${LONG.id}"`));
});

test('the role and the model keep their columns, the duty takes what is left and goes first', () => {
  const css = readCss('src/features/agents/seats-dialog.css'), group = '.seats-team-group';
  assertRule(css, group, { '--member-columns': '20px 184px 220px minmax(0, 1fr)' });
  for (const line of ['.seats-columns', '.seats-team-grid .seats-tile']) assertRule(css, line, { 'grid-template-columns': 'var(--member-columns)' });
  assertRule(css, '.seats-member-duty', { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
  const narrow = '@media (width < 860px) and (height < 860px), (width >= 860px) and (width < 960px)';
  assert.equal(css.rule('.seats-member-duty', narrow).display, 'none');
  assertRule(css, '.seats-tile', { 'min-height': '56px' }, 'the lead’s entry stays as it is');
});

test('a press on ⋯ lifts no row', () => {
  const { ROLE_CARDS } = load('src/features/agents/SeatsList.tsx'), row = rowOf(dialog('zh'), 'designer');
  assert.ok(row.indexOf('</article>') < row.indexOf('data-role-more'), 'it stands beside the card, not in it');
  assert.equal(ROLE_CARDS.item({ closest: () => null }), null);
});
