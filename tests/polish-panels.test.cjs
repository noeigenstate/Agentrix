// The finish of the panels: one waiting tag, one size for each kind of icon, 32px dialog buttons, one press answer, the shared radii, shadows and scrim,
// and a dialog that closes on its backdrop only for a press and a release there.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop });
const sheet = name => readCss(`src/features/${name}`);
const workspace = sheet('workspace/workspace.css'), files = sheet('files/files.css');

test('a card waiting on the owner carries the soft tag, with its dot, and no other state does', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: (_, name) => ({ [name]: () => null })[name] }), './native-store.ts': { useNativeValue: () => false, nativeTells: noop },
    './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: noop }, './ActivityPane': {}, './SubagentChip': {}, './voice-input': { useVoice: noop },
    './i18n': { t: text => text }, './time': { relativeTime: noop, relativeTimeChange: () => null }, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': {},
  });
  t.after(() => view.dispose());
  const badge = (patch, call) => {
    const pane = { id: 't', sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', prompts: [], needsInput: null, error: null,
      agentUsage: { calls: [{ agent: 'Codex', model: 'm', items: call ? [{ id: 'dispatch:qa', state: 'running', title: 'x', seat: 'qa', seatName: '测试', startedAt: 1, endedAt: null, ...call }] : [] }] } };
    const project = { id: 'p', name: 'p', path: '/p', kind: 'local', unread: 0, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete',
      lastCompletedAt: null, error: null, awaitingDecision: null, terminals: [pane], ...patch };
    const nodes = elements(view.render('ProjectPanel', { project, hidden: false, focused: false, index: 0, onFocus: noop }).result);
    return nodes.find(node => typeof node.props.className === 'string' && node.props.className.startsWith('status-badge'));
  };
  const decide = badge({ awaitingDecision: { id: 'm', at: 1, excerpt: '选哪个？' } }), awaiting = badge({}, { awaiting: 'owner' });
  for (const tag of [decide, awaiting]) assert.deepEqual(['is-decide', 'soft-tag'].filter(name => tag.props.className.split(' ').includes(name)), ['is-decide', 'soft-tag']);
  assert.deepEqual([decide.type, awaiting.type], ['button', 'span'], 'the call for the owner stays the way to its message');
  assert.ok(elements(decide.props.children).some(node => node.props.className === 'status-dot'));
  assert.doesNotMatch(badge({}).props.className, /soft-tag/);
  assertRule(workspace, '.status-badge.is-decide', { color: 'var(--warning)', height: 'var(--h-tag)', 'font-size': 'var(--fs-meta)', 'font-weight': 'var(--fw-regular)',
    background: 'color-mix(in srgb, var(--warning) var(--tag-mix), var(--bg-card))' });
  assert.equal(workspace.rule('.status-badge.is-decide')['box-shadow'], undefined, 'no ring');
});

test('a very narrow card keeps only the tag’s dot, and a hovered header does not swallow the branch tag', () => {
  assert.deepEqual(workspace.rule('.status-badge > span:not(.status-dot)', '@container (max-width: 300px)'), { display: 'none' });
  assertRule(workspace, '.app-shell:not(.focus-mode) .panel-header:hover .panel-name small', { background: 'var(--bg-selected)' });
});

// Every icon inside an icon button of a file, as [icon, size], read from its syntax tree.
function buttonIcons(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX), found = [];
  const attribute = (opening, name) => opening.attributes.properties.find(item => item.name?.text === name)?.initializer?.getText() ?? '';
  const visit = (node, inside) => {
    const opening = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null, name = opening?.tagName.getText();
    if (inside && opening && attribute(opening, 'size')) found.push([name, Number(attribute(opening, 'size').slice(1, -1))]);
    const button = name === 'IconButton' || name === 'button' && /\bicon-button\b/.test(attribute(opening, 'className'));
    ts.forEachChild(node, child => visit(child, inside || button));
  };
  visit(source, false);
  return found;
}

test('icons of one kind have one size: 16 in a 32px button, 20 for 更多, 12 for a row’s own ×, 14 to close a file tab', () => {
  const expected = {
    'features/workspace/AddProjectDialog.tsx': [['X', 12], ['X', 16]], 'features/workspace/ProjectImageDialog.tsx': [['X', 16]], 'features/workspace/ProjectPanel.tsx': [['DotsThree', 20]],
    'features/ssh/SSHAuthDialog.tsx': [['X', 16]], 'features/agents/StuckDialog.tsx': [['X', 16]],
    'features/files/ProjectExplorer.tsx': [['FolderOpen', 16], ['FilePlus', 16], ['ArrowClockwise', 16], ['DotsThree', 20]], 'features/files/ExplorerFileActions.tsx': [['X', 16], ['X', 12]],
    'features/files/RemoteFilesDialog.tsx': [['DownloadSimple', 15], ['X', 16], ['ArrowUp', 16], ['ArrowClockwise', 16]],
    'features/files/CodeEditor.tsx': [['ArrowUp', 16], ['ArrowDown', 16], ['X', 16]],
    'features/files/FilePreview.tsx': [['X', 14],
      ['MagnifyingGlassMinus', 16], ['MagnifyingGlassPlus', 16], ['ArrowClockwise', 16], ['Check', 16], ['Copy', 16], ['CaretLeft', 16], ['CaretRight', 16]],
    'features/git/GitDiffView.tsx': [['X', 14], ['ArrowClockwise', 16]], 'features/git/GitPanel.tsx': [['ArrowClockwise', 16]],
  };
  for (const [file, sizes] of Object.entries(expected)) assert.deepEqual(buttonIcons(file), sizes, file);
});

const dialogs = {
  add: { file: 'src/features/workspace/AddProjectDialog.tsx', name: 'AddProjectDialog', cancel: '取消' },
  image: { file: 'src/features/workspace/ProjectImageDialog.tsx', name: 'ProjectImageDialog', cancel: '取消', props: { project: { id: 'p', name: 'p' }, index: 0 } },
  ssh: { file: 'src/features/ssh/SSHAuthDialog.tsx', name: 'SSHAuthDialog', cancel: '取消连接', props: { request: { id: 'r', kind: 'secret', host: 'h', message: 'm' } } },
  remote: { file: 'src/features/files/RemoteFilesDialog.tsx', name: 'RemoteFilesDialog', props: { project: { id: 'r', path: '/srv', kind: 'ssh' } } },
};
function dialog(t, { file, name, props }) {
  let closed = 0;
  const never = () => new Promise(noop);
  const view = hookHarness(file, { '@phosphor-icons/react': icons, './i18n': { t: text => text, currentLanguage: () => 'zh' }, './file-icons': {}, './avatar-image': { AVATAR_TYPES: [] },
    './cli-names': { cliNames: () => '' }, './platform': { commandShortcut: key => key }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') });
  stubGlobals(t, { window: { agentrix: new Proxy({}, { get: (_, name) => name.startsWith('on') ? () => noop : never }) } }, () => view.dispose());
  const nodes = () => elements(view.render(name, { onClose: () => { closed++; }, onAdded: noop, onError: noop, ...props }).result);
  return { nodes, root: () => nodes().find(node => node.type === 'dialog').props, closed: () => closed };
}

test('the small dialogs end in standard 32px buttons, the way out included', t => {
  for (const { cancel, ...entry } of [dialogs.add, dialogs.image, dialogs.ssh]) {
    const button = dialog(t, entry).nodes().find(node => node.type === 'button' && node.props.children === cancel);
    assert.equal(button.props.className, 'button', entry.name);
  }
  const image = sheet('workspace/project-image.css');
  assert.deepEqual(image.blocks.filter(({ selector, properties }) => /\.button/.test(selector) && (properties.height || properties['min-height'])), []);
});

test('a dialog closes on its backdrop only for a press and a release there', t => {
  for (const entry of [dialogs.add, dialogs.image, dialogs.remote]) {
    const view = dialog(t, entry), box = {}, inside = {};
    const drag = (down, up) => {
      const at = target => ({ target, currentTarget: box, button: 0 });
      view.root().onMouseDown(at(down));
      // Let go outside the window, no mouseup reaches the page's elements; the click still goes to the dialog.
      if (up) view.root().onMouseUp(at(up));
      view.root().onClick(at(box));
    };
    drag(inside, null); drag(inside, box); drag(box, inside);
    assert.equal(view.closed(), 0, `${entry.name}: a drag over its edge leaves it open`);
    drag(box, box);
    assert.equal(view.closed(), 1, entry.name);
  }
});

test('controls take the shared radius, panels the panel one; pop-ups and the panel’s scrim the shared shadows and dim', () => {
  const control = { 'border-radius': 'var(--radius-control)' }, dash = sheet('dashboard/dashboard.css'), native = sheet('native-session/native-panel.css');
  const each = (css, selectors) => { for (const selector of selectors) assertRule(css, selector, control); };
  each(workspace, ['.project-kind-selector button', '.remote-project-fields input', '.recent-projects li', '.recent-open']);
  each(files, ['.remote-files-row', '.remote-files-tool', '.remote-files-download', '.preview-option', '.text-pagination input', '.editor-find input']);
  each(dash, ['details.data summary']); each(sheet('team-memory/team-memory.css'), ['.tm-fold', '.tm-form > :is(input, textarea)']);
  each(native, ['.native-panel-suggest button']); each(sheet('voice/voice-overlay.css'), ['.voice-hotwords']); each(sheet('agents/activity-pane.css'), ['.activity-call-rows li::before']);
  assertRule(dash, '.panel', { 'border-radius': 'var(--radius-panel)' });
  assertRule(dash, '.tip', { 'box-shadow': 'var(--shadow-pop)' });
  assertRule(native, '.native-panel', { 'box-shadow': 'var(--shadow-dialog)' }); assertRule(native, '.native-toast', { 'box-shadow': 'var(--shadow-pop)' });
  assertRule(native, '.native-panel-scrim', { background: 'var(--scrim)' });
  for (const css of [dash, native]) assert.deepEqual(css.blocks.filter(({ selector, properties }) => /data-theme="light"/.test(selector) && (properties['box-shadow'] || properties.background)), []);
});

test('a pressed row or tab only takes the selected fill; a small button sinks at once and is let go for --press-ms', () => {
  const git = sheet('git/git.css'), team = sheet('agents/team-directory.css'), memory = sheet('team-memory/team-memory.css'), activity = sheet('agents/activity-pane.css');
  const rows = [[files, '.explorer-tabs button:active:not([aria-pressed="true"])'], [files, '.tree-row:active'], [files, '.remote-files-row:active:not(:has(button:not(.remote-files-name):active))'],
    [workspace, '.recent-open:active:not(:disabled)'], [workspace, '.terminal-tab:active'], [git, 'button.git-file:active'], [git, '.git-commit-row:active:not([aria-expanded="true"])'],
    [git, '.git-change-group summary:active'], [team, '.team-config:active'], [memory, '.tm-fold:active'],
    [activity, '.activity-call-rows li:has(> .activity-call-open:active)::before']];
  for (const [css, selector] of rows) {
    assertRule(css, selector, { background: 'var(--bg-selected)' });
    assert.deepEqual([css.rule(selector).transform, css.rule(selector).scale], [undefined, undefined], selector);
  }
  // A member's row paints from a variable its other parts read too.
  assertRule(team, '.team-member .team-member-main:active', { '--row': 'var(--bg-selected)' });
  const buttons = [[files, ':is(.preview-option, .remote-files-tool, .remote-files-download, .tree-load-more, .conflict-actions button)'], [git, ':is(.git-hunk-action, .git-history-pages button)'], [workspace, '.status-button']];
  for (const [css, selector] of buttons) {
    assert.match(css.rule(selector).transition, /scale var\(--press-ms\) var\(--ease-out\)$/, selector);
    assert.deepEqual(css.rule(`${selector}:active:not(:disabled)`), { scale: '.97', 'transition-duration': '0s' }, selector);
    assert.equal(css.rule(`${selector}:hover`)['transition-duration'], '0s, 0s, var(--press-ms)', selector);
  }
  for (const css of [files, workspace, git, team, memory, activity]) assert.ok(!css.declarations.some(({ value }) => /--motion-press/.test(value)));
});
