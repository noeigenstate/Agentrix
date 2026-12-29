// The team window for someone who never saw the app: the first member turns conductor mode on, one word for saving, closing offers to save, and plain words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const team = require('./fixtures/team-seats.json');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) };
const settle = async () => { for (let turn = 0; turn < 30; turn++) await null; };
const wordsOf = node => Array.isArray(node) ? node.map(wordsOf).join('') : ['string', 'number'].includes(typeof node) ? String(node) : wordsOf(node?.props?.children ?? []);

// The dialog drawn without a DOM; every part keeps its own state while it shows. The team starts with the Orchestrator alone and the mode off.
function open(t, { reply = () => ({ ok: true, digest: 'two' }), config = { roles: {} }, memoryUnsaved = false } = {}) {
  const places = new Map(), saves = [], closed = [];
  let place, cursor, seen, effects, nodes, dirty;
  const slot = make => place.slots[cursor++] ??= make();
  const useEffect = (run, deps) => {
    const held = slot(() => ({}));
    if (deps && held.deps?.every((value, index) => Object.is(value, deps[index]))) return;
    held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); });
  };
  const useState = initial => {
    const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
  };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useState, useId: () => 'id', useRef: value => slot(() => ({ current: value })) };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (!node?.props) return;
    nodes.push(node);
    const key = `${where}/${node.type.name ?? String(node.type)}`;
    if (typeof node.type !== 'function') return visit(node.props.children, key);
    seen.add(key);
    if (!places.has(key)) places.set(key, { slots: [] });
    place = places.get(key); cursor = 0;
    visit(node.type(node.props), key);
  };
  const role = (item, source = 'builtin') => {
    const kind = roleKind(item.id, ['developer']), on = kind === 'lead';
    return { ...item, source, kind, enabled: on, fresh: false, defaultEnabled: on, defaultFresh: false, locked: roleLocks(kind, source) };
  };
  let info = { seats: team.seats, roles: team.roles.map(item => role(item)), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, fresh: [],
    defaults: team.defaults, template: { roles: {} }, config, effective: team.defaults, current: null, currentRoles: null, catalog: [], installed: { claude: true, codex: true }, issues: [],
    routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] } };
  const listen = { addEventListener() {}, removeEventListener() {} };
  const agentrix = { routingSeats: async () => info, onRouting: () => () => {}, saveRouting: async (...args) => {
    saves.push(args);
    const answer = reply(args);
    if (answer.ok) info = args[0] === 'template' ? { ...info, template: args[2] } : { ...info, config: args[2], routing: { ...info.routing, digest: answer.digest } };
    return answer;
  } };
  stubGlobals(t, { window: { agentrix, innerWidth: 1280, innerHeight: 900, ...listen },
    document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: () => null, ...listen } });
  const TeamMemoryTab = ({ onUnsaved }) => { hooks.useEffect(() => { onUnsaved(memoryUnsaved); }, []); return null; };
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, ...icons, './useProjectReorder': { useReorder: () => ({}) },
    './TeamMemoryTab': { TeamMemoryTab } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { SeatsDialog } = load('src/features/agents/SeatsDialog.tsx');
  const props = { info, projectId: 'p1', terminalId: 't1', onClose: () => closed.push(true), onError: assert.fail };
  const all = () => {
    do {
      dirty = false; seen = new Set(); effects = []; nodes = [];
      visit(React.createElement(SeatsDialog, props), '');
      for (const key of places.keys()) if (!seen.has(key)) places.delete(key);
      effects.forEach(run => run());
    } while (dirty);
    return nodes;
  };
  const find = (name, value) => all().find(node => value === undefined ? node.props[name] !== undefined : node.props[name] === value);
  const press = (name, value) => { find(name, value).props.onClick({ detail: 1, currentTarget: { closest: () => null } }); all(); };
  const member = (id, tab = 'library') => { press('data-routing-tab', 'library'); press('data-toggle-role', id); press('data-routing-tab', tab === 'library' ? 'team' : tab); };
  return { saves, closed, find, press, member, words: (name, value) => wordsOf(find(name, value)), mode: () => find('data-conductor').props['aria-pressed'],
    note: () => wordsOf(find('id', 'seats-mode-turned-on')), close: () => press('aria-label', '关闭'), text: () => wordsOf(all().filter(node => typeof node.type === 'string' && typeof node.props.children === 'string')),
    // Lets a save's answer arrive and the window draw what follows from it, as often as it takes.
    done: async () => { for (let turn = 0; turn < 4; turn++) { await settle(); all(); } } };
}

test('the first member turns conductor mode on in the same unsaved change, with one line at the switch', async t => {
  const h = open(t);
  assert.deepEqual([h.mode(), h.note()], [false, '']);
  h.member('qa');
  assert.deepEqual([h.mode(), h.note(), h.find('data-conductor').props['aria-describedby']], [true, '加了成员，已自动打开', 'seats-mode-turned-on']);
  assert.equal(h.saves.length, 0, 'nothing is saved by itself');
  h.press('data-save'); await h.done();
  assert.deepEqual([h.saves.length, h.saves[0][2].conductor, h.saves[0][2].roles.qa.enabled], [1, true, true]);
  assert.deepEqual([h.mode(), h.note()], [true, ''], 'once saved there is nothing left to say');
});

test('once the owner turned conductor mode off it stays off, whoever joins; a team that had members is left as it is', t => {
  const h = open(t);
  h.member('qa'); h.press('data-conductor');
  assert.deepEqual([h.mode(), h.note()], [false, '']);
  h.member('product');
  assert.equal(h.mode(), false);
  const other = open(t, { config: { roles: { qa: { enabled: true } } } });
  other.member('product');
  assert.equal(other.mode(), false, 'not the first member');
});

test('restoring the defaults takes the mode back with the first member', t => {
  const h = open(t);
  h.member('qa'); h.press('data-reset');
  assert.deepEqual([h.mode(), h.note(), h.find('data-save').props.disabled], [false, '', true]);
});

test('the window is called 团队与模型, the button always reads 保存, and the lead is read-only only in conductor mode', t => {
  const h = open(t), duty = () => h.words('className', 'seats-side-duty');
  assert.equal(h.words('id', 'seats-title'), '团队与模型');
  assert.doesNotMatch(duty(), /只看不改/);
  for (const scope of ['template', 'project']) { h.press('data-scope', scope); assert.equal(h.words('data-save'), '保存'); }
  h.press('data-conductor');
  assert.match(duty(), /^只看不改/);
});

test('closing with changes offers to save and close, to discard and to go on; saving closes once every scope is written', async t => {
  const h = open(t);
  h.member('qa'); h.press('data-scope', 'template'); h.member('product');
  h.close();
  assert.deepEqual(['data-save-close', 'data-discard', 'data-keep'].map(name => h.words(name)), ['保存并关闭', '放弃修改', '继续编辑']);
  h.press('data-keep');
  assert.deepEqual([h.find('data-save-close'), h.closed.length], [undefined, 0]);
  h.close(); h.press('data-save-close'); await h.done();
  assert.deepEqual([h.saves.map(([scope]) => scope), h.closed.length], [['template', 'project'], 1]);
});

test('a failed save keeps the window open with the reason and the changes, and is tried once', async t => {
  const h = open(t, { reply: () => ({ ok: false, message: '磁盘已满' }) });
  h.member('qa'); h.close(); h.press('data-save-close'); await h.done();
  assert.deepEqual([h.saves.length, h.closed.length], [1, 0]);
  assert.match(h.text(), /没有保存：磁盘已满/);
  assert.deepEqual([h.mode(), h.find('data-save').props.disabled], [true, false]);
});

test('text begun in team memory is never lost to save and close: the question sends the owner there', t => {
  const h = open(t, { memoryUnsaved: true });
  h.member('qa'); h.close();
  assert.equal(h.find('data-save-close'), undefined);
  assert.match(h.words('role', 'alertdialog'), /请先到「团队记忆」里保存/);
});

test('a member that ended without a result shows its last words as plain text', t => {
  stubGlobals(t, { window: { agentrix: {} }, document: { documentElement: { dataset: {}, lang: '' } } });
  const load = rendererLoader(icons, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { failureText } = load('src/features/agents/AgentCalls.tsx');
  const said = detail => failureText({ reason: 'no-result', detail }).replace('没交回结果 · 最后说：', '');
  assert.equal(said('### 第 6 项检查 / 在**两种**宽度下看过 `a.ts`。 / - 最后：运行 [测试](x.md)'), '第 6 项检查 在两种宽度下看过 a.ts。 最后：运行 测试');
  assert.equal(said('``` / 改了 src/**/*.ts 和 __init__.py，2 * 3 / ---'), '改了 src/**/*.ts 和 __init__.py，2 * 3', 'paths and sums keep their characters');
  assert.equal(failureText({ reason: 'error', detail: '磁盘 / 已满。' }), '出错退出 · 磁盘 / 已满。', 'main’s own words stay as they are');
  assert.equal(said('### / ---'), '没交回结果', 'marks alone are no words');
});

test('the usage panel names the channel only for an agent that is not in its native mode', t => {
  stubGlobals(t, { window: { agentrix: {} }, document: { documentElement: { dataset: {}, lang: '' } } });
  const load = rendererLoader({}, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { AgentSection } = load('src/features/agents/ApiUsage.tsx');
  const usage = { agents: { claude: { next: { path: 'native' }, connection: { kind: 'subscription' }, limits: null } } };
  const html = sessionId => renderToStaticMarkup(React.createElement(AgentSection, { agent: 'claude', usage, terminal: { id: 't', agent: 'claude', cliActive: true, sessionId, prompts: [] } }));
  assert.doesNotMatch(html(null), /通道|原生模式/);
  assert.match(html('old'), /<dt>通道<\/dt><dd><span>需用原生模式恢复<\/span>/);
});
