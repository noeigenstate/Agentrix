// How researchers discuss is changed by telling the lead alone: the team settings show nothing of it, and no save, restore or batch of theirs touches the saved choice.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { mergeDraft } = require('../src/features/agents/routing-seats.ts');

const reader = name => ({ enabled: true, name, model: 'sonnet', effort: 'medium', definition: { description: 'Read it.', access: 'read' } });
const team = { developer: { enabled: true, model: 'sonnet', effort: 'high' }, 'x-role-1': reader('甲'), 'x-role-2': reader('乙') };
// Its model has lost the depth since: main keeps the choice, and leaves the model out when a discussion starts.
const discussion = { count: 4, members: ['developer', 'x-role-1', 'x-role-2'], models: [{ model: 'claude-opus-5-5', effort: 'max' }] };
const MODELS = [{ model: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'high'] }];
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= () => null });

// The settings drawn over a real settings store, and the draft they and the team window share.
function settings(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-discussion-ui-'))), project = { id: 'p', name: 'Local', kind: 'local', path: path.join(root, 'project') };
  fs.mkdirSync(project.path);
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [project],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), getModels: () => MODELS, report: assert.fail });
  t.after(() => { store.close(); return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const info = () => store.seatsInfo('p'), sent = [];
  assert.equal(store.setRouting('project', 'p', { conductor: true, roles: team, discussion }, info().routing.digest).ok, true);
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' } }, window: { agentrix: { routingSeats: async () => info(), saveRouting: async (...args) => { sent.push(args[2]); return store.setRouting(...args); } } } });
  const load = rendererLoader({ 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': icons }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { useCatalog, useDraft } = load('src/features/agents/SeatsDialog.tsx'), { TeamBody } = load('src/features/agents/TeamSettings.tsx');
  // With one lead the settings take the project's one draft as well, which two positions stand for here (useSettingsState).
  const draft = () => {
    let held;
    const props = { info: { ...info(), positions: { researcher: 'research-lead', manager: 'orchestrator' } }, projectId: 'p', onClose() {}, onError: assert.fail, listsLater: true };
    renderToStaticMarkup(React.createElement(function Draft() { held = useDraft(useCatalog(props), props); return null; }));
    return held;
  };
  return { info, sent, draft, saved: () => info().config.discussion, edit: change => { const { config, setConfig } = draft(); setConfig(change(config)); },
    html: () => renderToStaticMarkup(React.createElement(TeamBody, { info: info(), projectId: 'p', onError: assert.fail, busy: [], end: {} })) };
}
const saveButton = html => /<button[^>]*data-column-save[^>]*>/.exec(html)?.[0];

test('the team settings end with 添加角色: no row tells how researchers discuss', t => {
  const html = settings(t).html();
  assert.match(html, /甲/); assert.match(html, /添加角色/);
  assert.doesNotMatch(html, /讨论|discussion/);
});

test('a researcher the choice names is switched off or removed like any other: 保存 is free, nothing is said of it, and the choice stays', async t => {
  const f = settings(t);
  f.edit(config => ({ ...config, roles: { ...config.roles, 'x-role-1': { ...config.roles['x-role-1'], enabled: false } } }));
  assert.doesNotMatch(saveButton(f.html()), /disabled/);
  await f.draft().save();
  assert.equal(f.info().roles.find(role => role.id === 'x-role-1').enabled, false);
  assert.deepEqual(f.saved(), discussion);
  f.edit(({ roles: { 'x-role-2': _gone, ...roles }, ...config }) => ({ ...config, roles }));
  const html = f.html();
  assert.doesNotMatch(saveButton(html), /disabled/); assert.doesNotMatch(html, /role="alert"/);
  await f.draft().save();
  assert.equal(f.info().roles.some(role => role.id === 'x-role-2'), false);
  assert.deepEqual(f.saved(), { ...discussion, members: ['developer', 'x-role-1'] }, 'main lets go of a member that is no more, and of nothing else');
});

test('恢复默认 leaves the choice alone, and a save never names it', async t => {
  const f = settings(t);
  f.draft().reset();
  await f.draft().save();
  assert.deepEqual(f.sent.map(config => 'discussion' in config), [false]);
  assert.deepEqual(f.saved(), { ...discussion, members: ['developer'] }, 'the own roles went with the restore');
  assert.equal(f.draft().canReset, false, 'the choice alone is nothing to restore');
});

test('a choice the lead changed meanwhile is no clash with unsaved edits, and is left to main', () => {
  const info = { roles: [], shippedOrder: [], defaults: {}, template: { roles: {} }, config: { roles: {} }, catalog: [], lead: 'orchestrator' };
  const merged = mergeDraft(info, { base: { roles: {}, discussion: { count: 4 } }, mine: { roles: {}, conductor: true, discussion: { count: 4 } }, theirs: { roles: {}, discussion: { count: 5 } } });
  assert.deepEqual([merged.config, merged.clashes, merged.taken], [{ roles: {}, conductor: true }, [], []]);
});
