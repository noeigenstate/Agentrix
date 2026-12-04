const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const seatsLib = require('../src/features/agents/routing-seats.ts');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');
const en = require('../electron/locales/en.json');
const team = require('./fixtures/team-seats.json');

// The dialog fixtures and harness follow tests/seats-ui.test.cjs, trimmed to the lead's model menu.
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'], GPT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const row = (model, label, family, rank, extra = {}) => ({ model, label, family, efforts: family === 'claude' ? CLAUDE_EFFORTS : GPT_EFFORTS,
  fast: true, rank, available: true, ...extra });
const catalog = [row('opus', 'Opus', 'claude', 3), row('sonnet', 'Sonnet', 'claude', 2), row('gpt-6.2-sol', 'GPT-6.2-Sol', 'codex', 3)];
const clone = value => JSON.parse(JSON.stringify(value));
const shipped = role => {
  const kind = roleKind(role.id, ['developer', 'frontend']);
  return { ...role, source: 'builtin', kind, enabled: true, fresh: false, defaultEnabled: true, defaultFresh: false, locked: roleLocks(kind, 'builtin') };
};
function seatsInfo(orchestrator) {
  const config = { roles: { orchestrator }, conductor: true };
  return { seats: team.seats, roles: team.roles.map(shipped), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude',
    leads: { claude: team.defaults.orchestrator, codex: team.defaults.developer }, fresh: [], defaults: clone(team.defaults),
    template: config, config, effective: { ...clone(team.defaults), orchestrator }, current: null, currentRoles: null,
    routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'at-open', actions: [] },
    catalog, installed: { claude: true, codex: true } };
}

function compile(file, hooks, stubs) {
  const filename = path.join(__dirname, '..', 'src/features/agents', file), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = name => {
    if (name === 'react') return { ...React, ...hooks };
    if (name === 'react-dom') return { createPortal: node => node, flushSync: fn => fn() };
    if (name === '../workspace/useProjectReorder') return compile('../workspace/useProjectReorder.ts', hooks, stubs);
    if (name === '../../shared/routing-role-icons.ts') return compile('../../shared/routing-role-icons.ts', hooks, stubs);
    if (name === '../../shared/motion') return { motionReduced: () => true, observeMotion: () => () => {} };
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: () => () => null });
    if (name === '../../shared/i18n') return { currentLanguage: () => 'en', t: (text, values = {}) => (en[text] ?? text).replace(/\{(\w+)\}/g, (m, key) => values[key] ?? m) };
    if (name === './routing-seats') return seatsLib;
    if (name === './role-definition') return require('../src/features/agents/role-definition.ts');
    if (['./RoleEditor', './RoutingReview'].includes(name)) return compile(name.slice(2) + '.tsx', hooks, stubs);
    if (name === '../../shared/agent-label.ts' || name === './AgentBrandIcon.ts' || name === '../native-session/native-bridge.ts'
      || name.endsWith('/seat-rules.mjs') || name.endsWith('/role-rules.mjs') || name.includes('/cli-adapters/')) return original(name);
    if (name === '../../shared/routing-command.ts') return { OPEN_SEATS: 'agentrix:open-seats', routingModelName: require('../src/shared/routing-command.ts').routingModelName,
      modelLabel: require('../src/shared/model-name.ts').modelLabel, aliasTarget: require('../src/shared/model-name.ts').aliasTarget,
      routingRoleName: text => en['席位 · ' + text] ?? en[text] ?? text, openSeats: () => {} };
    if (name === '../../shared/model-name') return require('../src/shared/model-name.ts');
    if (name === '../../shared/lead-routing-notices.ts') return require('../src/shared/lead-routing-notices.ts');
    if (name === '../../shared/fast-mode.ts') return require('../src/shared/fast-mode.ts');
    if (name === '../cli-screens/index.ts') return require('../src/features/cli-screens/index.ts');
    if (name.endsWith('.css')) return {};
    if (name in stubs) return stubs[name];
    return name.startsWith('.') ? {} : original(name);
  };
  const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions }).outputText, filename);
  return mod.exports;
}

function dialog(t, info, frame) {
  const slots = [], effects = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(callback, deps) {
      const index = cursor++, last = slots[index];
      if (last && deps.every((value, at) => Object.is(value, last.deps[at]))) return;
      effects.push(() => { last?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  globalThis.window = { agentrix: { onRouting: () => () => {}, routingSeats: async () => info, saveRouting: async () => ({ ok: true }) },
    innerWidth: 1280, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
  globalThis.document = { activeElement: null, elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} };
  const component = compile('SeatsDialog.tsx', hooks, {}).SeatsDialog;
  const props = { info, projectId: 'p1', terminalId: 't1', lead: frame, onClose() {}, onError() {} };
  const render = () => { cursor = 0; const tree = component(props); while (effects.length) effects.shift()(); return tree; };
  t.after(() => { for (const slot of slots) slot?.cleanup?.(); });
  return render;
}

const inline = new Set(['RoutingTabs', 'MenuHeader', 'DialogHeader', 'DialogToolbar', 'RoutingStatus', 'DialogStrip', 'ConversationChoices', 'TeamChart', 'PresetChoice', 'RetiredTag',
  'ModelPalette', 'DialogMenu', 'TeamCard', 'SeatPicker', 'PickerSettings', 'TeamModelOptions', 'RoleLibrary', 'RoleActions', 'RoutingReview',
  'RoleTextFields', 'RoleModel', 'RoleFast', 'FastTiers', 'ProviderMark', 'PathText']);
const childrenOf = node => inline.has(node.type?.name) ? node.type(node.props) : node.props.children;
function find(node, match) {
  if (Array.isArray(node)) { for (const child of node) { const found = find(child, match); if (found) return found; } return undefined; }
  if (!node || typeof node !== 'object' || !node.props) return undefined;
  return match(node) ? node : find(childrenOf(node), match);
}
const byAttr = (tree, attr, value) => find(tree, node => node.props[attr] === value);
const pick = { detail: 0, currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 168, bottom: 200 }), focus() {} } };
const openLead = render => {
  byAttr(render(), 'data-pick', 'orchestrator').props.onClick(pick);
  return find(render(), node => node.props['data-model-picker-menu']);
};

test('an unverified running Claude Code disables only Claude lead models; the other CLI stays choosable', t => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const frame = { sessionId: 'pty', agent: 'claude', agentVersion: '2.1.316' };
  const menu = openLead(dialog(t, seatsInfo({ model: 'opus', effort: 'high' }), frame));
  assert.equal(byAttr(menu, 'data-assign', 'sonnet').props.disabled, true, 'a Claude model would be switched on screen');
  assert.equal(byAttr(menu, 'data-assign', 'gpt-6.2-sol').props.disabled, false, 'a Codex lead is not a screen switch');
  assert.ok(!byAttr(menu, 'data-custom').props.disabled, 'a custom name is checked when it is used');

  const codex = openLead(dialog(t, seatsInfo({ model: 'gpt-6.2-sol', effort: 'high', fast: true }), frame));
  assert.equal(byAttr(codex, 'data-pop-effort', 'xhigh').props.disabled, false, 'the Codex seat’s effort is not a Claude screen switch');
  assert.equal(byAttr(codex, 'data-fast', 'orchestrator').props.disabled, false);
  assert.equal(byAttr(codex, 'data-assign', 'opus').props.disabled, true);
  // After hooks run in order: both dialogs unmount before the globals return.
  t.after(() => { globalThis.window = previous.window; globalThis.document = previous.document; });
});
