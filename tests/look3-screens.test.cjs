// What the last look at every screen in a real window found unfinished: a dialog's own width that never applied, words under the file actions, a note of the
// file tree and of the Git panel in two styles, a squeezed branch icon, a path that lost its folder, and a run nobody knows shown as done.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const files = readCss('src/features/files/files.css'), git = readCss('src/features/git/git.css'), member = readCss('src/features/agents/member-window.css');
const noop = () => null, icons = new Proxy({}, { get: () => noop }), t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);

test('the remote files dialog has its own width whichever style sheet loads last, and its place keeps the folder shown', () => {
  assertRule(files, '.settings-dialog.remote-files-dialog', { width: 'min(760px, calc(100vw - 40px))' });
  assert.equal(files.rule('.remote-files-dialog')?.width, undefined, 'one class alone loses to .settings-dialog');
  assertRule(files, '.remote-files-crumbs > *', { 'min-width': '2em' });
  assert.ok(Number(files.rule('.remote-files-host')['flex-shrink']) > 1 && Number(files.rule('.remote-files-crumbs > :last-child')['flex-shrink']) < 1);
});

test('a selected remote file’s size and time are readable on its fill', () => {
  assertRule(files, '.remote-files-row.is-selected, .remote-files-row.is-selected:hover', { '--text-3': 'var(--text-2)' });
});

test('a remote folder and a remote file have one download control, an icon that says what it does; a file on its way turns it', async context => {
  const icon = name => Object.assign(() => null, { icon: name }), icons = new Proxy({}, { get: (_, name) => icon(name) });
  const entries = [{ name: 'src', path: 'src', kind: 'directory' }, { name: 'a.txt', path: 'a.txt', kind: 'file' }], asked = [];
  stubGlobals(context, { window: { agentrix: { listDirectory: async () => ({ ok: true, value: { entries, total: 2, nextOffset: null } }),
    downloadRemoteEntries: async (_id, paths) => { asked.push(['folder', ...paths]); return { ok: true, value: { cancelled: true } }; },
    downloadRemoteFile: (_id, path) => { asked.push(['file', path]); return new Promise(() => {}); } } } });
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': { fileIcon: noop, folderIcon: noop },
    './platform': { commandShortcut: key => key }, './i18n': { t, currentLanguage: () => 'en' }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') });
  context.after(() => view.dispose());
  const draw = () => elements(view.render('RemoteFilesDialog', { project: { id: 'p', path: '/srv', kind: 'ssh' }, onClose() {} }).result);
  const turns = async () => { for (let turn = 0; turn < 20; turn++) await null; };
  const button = name => { const row = draw().find(node => node.props.entry?.name === name); return elements(row.type(row.props)).find(node => /download/.test(node.props.className)).props; };
  draw(); await turns();
  for (const { name } of entries) {
    const { className, title, 'aria-label': label, children, onClick } = button(name);
    assert.deepEqual([className, title, label, children.type.icon], ['icon-button remote-files-download', `下载 ${name}`, `下载 ${name}`, 'DownloadSimple']);
    onClick({ stopPropagation() {} }); await turns();
  }
  assert.deepEqual(asked, [['folder', 'src'], ['file', 'a.txt']]);
  const busy = button('a.txt');
  assert.deepEqual([busy.disabled, busy.title, busy['aria-label'], busy.children.props.className], [true, '下载中… a.txt', '下载中… a.txt', 'loading-spinner']);
});

test('the remote files window keeps no empty strip under its list while there is nothing to tell', () => {
  const gap = files.rule('.remote-files-dialog .dialog-content').gap;
  assert.equal(files.rule('.remote-files-status')['min-height'], undefined);
  assertRule(files, '.remote-files-status:empty', { 'margin-top': `-${gap}` });
});

test('a remote file’s time is written in the interface’s language', async context => {
  let language = 'en', known;
  const answered = new Promise(resolve => { known = resolve; }), at = Date.UTC(2026, 11, 25, 12);
  stubGlobals(context, { window: { agentrix: { listDirectory: async () => ({ ok: true, value: { entries: [{ name: 'a', path: 'a', kind: 'file', mtimeMs: at }], total: 1, nextOffset: null } }) } } });
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': { fileIcon: noop, folderIcon: noop },
    './platform': { commandShortcut: key => key },
    './i18n': { t, currentLanguage: () => language }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') }, {}, () => known());
  context.after(() => view.dispose());
  const draw = () => elements(view.render('RemoteFilesDialog', { project: { id: 'p', path: '/srv', kind: 'ssh' }, onClose() {} }).result);
  draw(); await answered; for (let turn = 0; turn < 9; turn++) await null;
  const row = draw().find(node => node.props.entry), time = () => elements(row.type(row.props)).find(node => node.props.className === 'remote-files-time').props.children;
  const written = locale => new Date(at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' });
  assert.equal(time(), written('en-US'));
  language = 'zh'; assert.equal(time(), written('zh-CN'));
});

test('what stands for the whole file tree starts on the sidebar’s text line, clear of the file actions, as the Git panel’s notes do', async context => {
  const answers = [{ ok: true, value: { entries: [], nextOffset: null, total: 0 } }, { ok: false, error: 'gone' }];
  for (const [answer, name] of [[null, 'tree-placeholder tree-loading'], [answers[0], 'tree-placeholder'], [answers[1], 'tree-error']]) {
    stubGlobals(context, { window: { agentrix: { listDirectory: () => answer ? Promise.resolve(answer) : new Promise(() => {}) } } });
    const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': { folderIcon: noop }, './ExplorerFileActions': {},
      './entry-noise': { isCache: noop, isQuiet: noop },
      './tree-reveal.ts': {}, './GitPanel': {}, './git-status': {}, './useGitStatus': {}, './i18n': { t } });
    const props = { projectId: 'p', entry: { name: 'd', path: '', kind: 'directory' }, depth: -1, expanded: new Set(['']), revision: 0, enabled: true,
      selectedFile: null, selected: new Set(), decorations: new Map(), reveal: null };
    const draw = () => elements(view.render('TreeNode', props).result);
    draw(); for (let turn = 0; turn < 9; turn++) await null;
    const note = draw().find(node => node.props.className === name);
    assert.ok(note, name); assert.equal(note.props.style, undefined, `${name} takes its place from the style sheet`);
    view.dispose();
  }
  const root = '.file-tree > .tree-node > .tree-children > ', both = `${root}:is(.tree-placeholder, .tree-error)`;
  assertRule(files, both, { margin: '0', padding: '0 var(--space-2)' });
  assertRule(files, `${root}.tree-placeholder`, { color: git.rule('.git-empty').color });
  // Where the actions lie over the first row: three of 28px with 2px between them, and 4px of air.
  assert.partialDeepStrictEqual(files.rule(`${both}::before`, '@media (max-width: 1100px)'), { float: 'right', width: `${3 * 28 + 2 * 2 + 4}px` });
  assert.equal(files.rule(`${both}::before`), undefined, 'a wide sidebar keeps the actions beside the tabs');
});

test('beside a long file name the way back to the conversation stays on one line', () => {
  assertRule(files, '.file-tabs .terminal-tab', { 'flex-shrink': '0', 'white-space': 'nowrap' });
});

test('a long branch name is cut and leaves its icon whole', () => assertRule(git, '.git-branch > svg', { 'flex-shrink': '0' }));

test('a run neither main nor a record knows is named by where it was opened and claims no state', context => {
  const draw = (read, row) => {
    stubGlobals(context, { window: { agentrix: {} }, document: { addEventListener() {}, removeEventListener() {} } });
    const load = rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t, currentLanguage: () => 'zh' }, './useRunView.ts': { useRunView: () => read },
      './team-directory.ts': { directoryMembers: () => [], markSeen() {}, seatModel: noop, teamRoles: () => [], useDirectorySeats: noop }, './AgentBrandIcon': { brandIconOf: () => noop },
      './AgentCalls': { effortWord: noop, failureText: noop },
      './feed-parts': { replyFiles: () => [], useReadingPaths: () => ({}) }, './RoomTalk': { useRunTalk: () => [], wordsOf: () => ({}) },
      './useSeatNames.ts': { useTeam: () => ({}) } }, /^\.\.?\/(?!.*\.(?:css|mjs|cjs)$)/);
    const { MemberWindow } = load('src/features/agents/MemberWindow.tsx');
    return renderToStaticMarkup(React.createElement(MemberWindow, { project: { id: 'p', terminals: [] }, request: { projectId: 'p', seat: 'qa', runId: 'gone' }, onClose() {}, onMention() {} }));
  };
  const lost = draw({ view: null, loaded: true });
  assert.match(lost, /<h2 title="从对话里打开的这一次任务">从对话里打开的这一次任务<\/h2>/);
  assert.doesNotMatch(lost, /member-window-tag|member-window-sub/);
  assert.doesNotMatch(draw({ view: null, loaded: false }), /member-window-tag|从对话里打开/, 'being read, nothing is claimed yet');
  const view = { runId: 'gone', seat: 'qa', title: 'Check', state: 'done', steps: [], startedAt: null, endedAt: null };
  assert.match(draw({ view, loaded: true }), /<h2 title="Check">Check<\/h2>.*member-window-tag is-done.*member-window-sub/s);
  assertRule(member, '.member-window-title', { 'min-height': '24px' });
});

test('the card of a member that failed or waits for the owner says so in full lines, as a stuck or offline one does', () => {
  const directory = readCss('src/features/agents/team-directory.css');
  assertRule(directory, '.team-member:is(.is-awaiting, .is-failed) .team-member-preview', { 'white-space': 'normal', '-webkit-line-clamp': '4' });
});

test('a memory line keeps its icon, its words and its arrow on one line at every width', () => {
  const flow = readCss('src/features/reading/reading-flow.css');
  assertRule(flow, '.reading-memory .reading-tools-head', { 'flex-wrap': 'nowrap' });
  assertRule(flow, '.reading-tools-head > span', { 'min-width': '0', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
  for (const part of ['.reading-step-state', '.reading-tools-caret']) assertRule(flow, part, { flex: 'none' });
});

test('a report’s opening ends with its sentence, never at a semicolon or a colon; one too long to lead stays whole', () => {
  const { reportParts } = require('../src/features/room/report-units.ts');
  const long = 'the sign-in page, the settings page and the overview cards were each looked at in a real window';
  for (const words of [`Eight places are fixed; ${long}.`, `Review passed: ${long}.`, `八处已经全部改好；${'改'.repeat(40)}。`, `复查通过没有问题：${'改'.repeat(40)}。`]) {
    assert.deepEqual(reportParts(`${words} 还有。`), { lead: '', rest: `${words} 还有。` });
  }
  assert.deepEqual(reportParts('Eight are fixed; one is left. More.'), { lead: 'Eight are fixed; one is left.', rest: 'More.' });
  assert.deepEqual(reportParts('八处已改好；还剩一处。还有。'), { lead: '八处已改好；还剩一处。', rest: '还有。' });
});

const call = (id, item = {}) => ({ terminalId: 't1', number: 1, call: { agent: 'Codex', model: 'm' },
  item: { id, title: `Task ${id}`, state: 'running', startedAt: 1, endedAt: null, seat: 'qa', ...item } });
const failedCall = id => call(id, { state: 'done', endedAt: 2, failure: { reason: 'error', exitCode: 1 } });

test('a member’s last task is shown alone, also beside work in progress and when it has no run of its own; one still listed is chosen there', () => {
  const { windowLayout } = rendererLoader()('src/features/agents/member-window.ts'), live = call('dispatch:a'), newer = call('dispatch:c', { startedAt: 3 });
  for (const [last, runId] of [[failedCall('dispatch:b'), 'b'], [failedCall('helper'), null]]) {
    assert.deepEqual(windowLayout({ live: [live], kept: [], last }), { tasks: [], selected: last, pinned: true, list: false, runId });
  }
  const { selected, pinned, list } = windowLayout({ live: [live, newer], kept: [], last: live });
  assert.deepEqual([selected, pinned, list], [live, false, true]);
});

test('a failed member’s card and its menu ask for the failed task; another member’s opens what it is doing', () => {
  const { memberRequest } = rendererLoader({}, /^\.\.?\/(?!.*\.(?:css|mjs|cjs|json)$)/)('src/features/agents/team-directory.ts'), finished = failedCall('dispatch:b');
  const member = { seat: 'qa', status: 'failed', unread: true, active: [call('dispatch:a')], finished };
  assert.deepEqual(memberRequest('p', member, 'card'), { projectId: 'p', seat: 'qa', last: finished, trigger: 'card' });
  assert.deepEqual(memberRequest('p', { ...member, status: 'working', unread: false }, 'card'), { projectId: 'p', seat: 'qa', trigger: 'card' });
});

test('the add-project, SSH, rename and picture windows declare no width of their own, which the shared one always replaced', () => {
  const workspace = readCss('src/features/workspace/workspace.css'), picture = readCss('src/features/workspace/project-image.css');
  assertRule(readCss('src/features/settings/settings.css'), '.settings-dialog', { width: '510px' });
  for (const [css, name] of [[workspace, 'project-dialog'], [workspace, 'ssh-auth-dialog'], [files, 'file-edit-dialog'], [picture, 'project-image-dialog']]) {
    assert.equal(css.rule(`.${name}`)?.width, undefined, name);
  }
});
