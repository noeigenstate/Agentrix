// Small faults found by the second half of a review of the screens at 1024, 1440 and 2560 px.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop });

test('a dialog that scrolls keeps its buttons in view, on an opaque ground of the dialog’s colour', () => {
  const settings = readCss('src/features/settings/settings.css'), card = settings.rule('.settings-dialog').background;
  assertRule(settings, '.dialog-footer', { position: 'sticky', bottom: '0', background: card, margin: '24px -24px -24px', padding: '0 24px 24px' });
  assertRule(settings, '.dialog-footer::before', { position: 'absolute', 'z-index': '-1', inset: '-16px 0 100%', background: 'inherit' }, 'behind the buttons’ focus ring');
  assert.equal(settings.rule('.dialog-content').padding, '24px', 'the ground reaches the dialog’s edges');
  assert.equal(settings.rule('.settings-dialog')['scroll-padding-bottom'], '80px', 'a focused field stops clear of the buttons');
});

function appMenu(t, props) {
  const button = { focus: noop, getBoundingClientRect: () => ({ left: 8 }), closest: () => ({ getBoundingClientRect: () => ({ bottom: 40 }) }) };
  stubGlobals(t, { window: { agentrix: {} }, document: { addEventListener: noop, removeEventListener: noop }, addEventListener: noop, removeEventListener: noop }, () => view.dispose());
  const view = hookHarness('src/features/titlebar/AppMenu.tsx', { '@phosphor-icons/react': icons, 'react-dom': { createPortal: node => node },
    './shortcuts': { shortcut: action => `key:${action}` }, './BrandMark': { BrandMark: noop }, './i18n': { t: text => text } });
  const render = () => elements(view.render('AppMenu', props).result);
  const trigger = render().find(node => node.props['aria-haspopup'] === 'menu');
  trigger.props.ref.current = button;
  trigger.props.onClick();
  return () => render().filter(node => node.props.label);
}

test('the app menu offers the project search with its shortcut on the overview, and leaves it out in an open project', t => {
  let searched = 0;
  const items = appMenu(t, { canReturn: false, onSearch: () => { searched++; } }), entry = items().find(node => node.props.label === '搜索项目');
  assert.equal(entry.props.keys, 'key:search');
  entry.props.onSelect();
  assert.deepEqual([searched, items().length], [1, 0], 'it opens the search once and closes the menu');
});

test('in an open project, where the shortcut does nothing, the menu has no search', t => {
  const labels = appMenu(t, { canReturn: true })().map(node => node.props.label);
  assert.ok(labels.includes('返回项目') && !labels.includes('搜索项目'));
});

test('the menu’s search shows the search box', t => {
  const AppMenu = () => null, frames = [];
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop });
  const app = appView(t, { './AppMenu': { AppMenu }, './ProjectPath': { ProjectPath: noop }, './ColumnQuestions': { ColumnQuestions: noop },
    './native-store.ts': { useNativeValue: select => select(new Map()) }, './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: null, focus: noop }) } });
  const box = nodes => nodes.find(node => node.props.className === 'search-input');
  const before = app.render();
  assert.equal(box(before), undefined);
  before.find(node => node.type === AppMenu).props.onSearch();
  assert.ok(box(app.render()));
  assert.equal(frames.length, 1, 'and takes the focus in the next frame');
});

test('a server project that lost its connection offers to reconnect, a local one to restart', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons, './native-store.ts': { useNativeValue: () => false, nativeTells: noop },
    './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: noop }, './ActivityPane': {}, './SubagentChip': {}, './voice-input': { useVoice: noop },
    './i18n': { t: text => text }, './time': { relativeTime: noop, relativeTimeChange: () => null }, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': {} });
  t.after(() => view.dispose());
  const words = kind => {
    const project = { id: 'p', name: 'p', path: '/p', kind, ssh: { host: 'build-box' }, status: 'exited', lastCompletedAt: null, error: null, awaitingDecision: null,
      terminals: [{ id: 't', sessionId: 's', status: 'exited', prompts: [] }] };
    const button = elements(view.render('ProjectPanel', { project, hidden: false, focused: true, index: 0, onFocus: noop }).result)
      .find(node => node.props.className === 'text-button panel-action');
    return [button.props['aria-label'], elements(button.props.children).at(-1).props.children];
  };
  assert.deepEqual(words('ssh'), ['重新连接 SSH', '重新连接 SSH']);
  assert.deepEqual(words('local'), ['重新启动', '重启']);
});

test('a server’s name may take all free room but asks for no more than a branch tag', () => {
  const workspace = readCss('src/features/workspace/workspace.css'), tag = workspace.rule('.panel-name small');
  assert.deepEqual(workspace.rule('.panel-name .ssh-project-label'), { width: tag['max-width'], 'max-width': 'max-content' });
  assert.equal(workspace.rule('.ssh-project-label'), undefined, 'no other limit');
});

test('keyboard focus is drawn inside the title bar’s buttons and a dialog’s icon buttons', () => {
  const styles = readCss('src/shared/styles/styles.css');
  for (const at of ['.titlebar button', '.window-actions button', 'dialog .icon-button', '[role="dialog"] .icon-button', '[role="dialog"] .seats-btn.is-icon']) {
    assertRule(styles, `${at}:focus-visible`, { 'outline-offset': '-2px' });
  }
  assert.equal(styles.rule('.home-nav :is(button):focus-visible'), undefined, 'the pages’ buttons follow the same rule');
});
