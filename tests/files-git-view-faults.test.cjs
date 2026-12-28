// Faults an owner met in the open file, the changes view and the file tree.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const { hookHarness, rendererLoader } = require(path.join(ROOT, 'tests/helpers/hook-harness.cjs'));
const { elements, stubGlobals } = require(path.join(ROOT, 'tests/helpers/renderer-fixtures.cjs'));
const { parseDiff } = require(path.join(ROOT, 'electron/project-git.cjs'));

const noop = () => {}, icons = new Proxy({}, { get: () => noop }), words = { t: text => text };
const settle = async () => { for (let turn = 0; turn < 40; turn++) await null; };
const entry = name => ({ name, path: name, kind: 'file' });
// A page in front with timers run by hand.
function front(t, agentrix, dispose) {
  const timers = new Map(), page = { focused: true }; let id = 0;
  stubGlobals(t, { setTimeout: (run, ms) => { timers.set(++id, { run, ms }); return id; }, clearTimeout: at => timers.delete(at), requestAnimationFrame: noop,
    document: { visibilityState: 'visible', hasFocus: () => page.focused, activeElement: null, body: {} }, window: { agentrix, addEventListener: noop, removeEventListener: noop } }, dispose);
  return { page, timers, async tick() { const due = [...timers]; timers.clear(); for (const [, timer] of due) timer.run(); await settle(); } };
}

test('the Git marks beside the text stay through an automatic save until the new ones are read, and go with the change', async t => {
  let revision = 1, hold, patch = { repository: true, hunks: [{ id: 1 }] };
  const file = content => ({ ok: true, value: { kind: 'text', content, revision: `r${revision++}`, name: 'a', path: 'a', size: content.length,
    page: { index: 0, count: 1, byteStart: 0, byteEnd: content.length, bom: 0, encoding: 'utf-8' } } });
  const page = front(t, { editorDirty: noop, closePreview: async () => {}, terminalFocus: noop, fileTreeFocus: noop, fileState: async () => ({ ok: false }),
    readFile: async () => file('one'), saveFile: async (...args) => file(args[4]),
    gitStatus: async () => { await hold; return { ok: true, value: { repository: true, files: [] } }; }, gitDiff: async () => ({ ok: true, value: patch }) }, () => view.dispose());
  const view = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': icons, './platform': { commandShortcut: key => key }, './i18n': words,
    './CodeEditor': { CodeEditor() {}, findConflicts: () => [] }, './editor-commands': {}, 'react-dom': { flushSync: run => run() } });
  const props = { projectId: 'p', filePath: 'a', autoSave: true, onClose: noop, onError: noop, onOpenLink: noop, registerGuard: noop };
  const draw = () => elements(view.render('FilePreview', props).result), marks = () => draw().find(node => node.type.name === 'CodeEditor')?.props.diff ?? null;
  for (let turn = 0; turn < 3; turn++) { draw(); await settle(); }
  assert.equal(marks(), patch);
  let release; hold = new Promise(resolve => { release = resolve; });
  const before = patch; patch = { repository: true, hunks: [{ id: 2 }] };
  draw().find(node => node.type === 'textarea').props.onChange({ target: { value: 'two' } }); draw();
  await page.tick(); draw(); await settle();
  assert.equal(marks(), before, 'the marks do not blink while Git is read');
  release(); await settle();
  assert.equal(marks(), patch);
});

test('an open change follows the file as others write it, not behind other windows, during a step or when nothing changed', async t => {
  const output = text => `diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+${text}\n`;
  let text = 'first', reads = 0, fail = false, answer;
  const page = front(t, { gitStatus: async () => ({ ok: true, value: { files: [] } }), confirmGitRevert: () => new Promise(resolve => { answer = resolve; }),
    gitDiff: async (_id, _file, { untracked }) => {
      reads++;
      return fail ? { ok: false, error: 'busy' } : { ok: true, value: parseDiff({ repository: true, output: untracked || !text ? '' : output(text) }) };
    } }, () => view.dispose());
  const load = rendererLoader();
  const view = hookHarness('src/features/git/GitDiffView.tsx', { '@phosphor-icons/react': icons, './i18n': words,
    './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') });
  const props = { projectId: 'p', filePath: 'a.ts', mode: 'worktree', onClose: noop, onOpenFile: noop, onError: noop, onChanged: noop };
  const draw = () => elements(view.render('GitDiffView', props).result), hunk = () => draw().find(node => node.type.name === 'HunkView')?.props, shown = () => hunk()?.hunk.lines.at(-1).text;
  draw(); await settle(); draw(); await page.tick(); assert.equal(shown(), 'first');
  const kept = hunk().hunk; await page.tick(); assert.equal(hunk().hunk, kept, 'nothing is drawn anew for the same change');
  text = 'second'; await page.tick(); assert.equal(shown(), 'second');
  fail = true; await page.tick(); assert.equal(shown(), 'second', 'a read that fails keeps the change');
  fail = false; text = 'third'; hunk().onRevert(); draw(); await page.tick(); assert.equal(shown(), 'second', 'the hunk asked about stays while its question is open');
  answer({ ok: true, value: false }); await settle(); draw(); await page.tick(); assert.equal(shown(), 'third');
  page.page.focused = false; const before = reads; await page.tick(); await page.tick(); assert.equal(reads, before); assert.equal(page.timers.size, 0);
});

test('a status read that fails keeps the Git panel, its history page and its open commit, and says so beside them until one succeeds', async t => {
  const jsx = require('react/jsx-runtime'), drawn = make => (type, props, key) => typeof type === 'function' && type.name !== 'CommitDetails' ? type(props) : make(type, props, key);
  let fail = true, revision = 0;
  const commit = offset => ({ hash: String(offset).padStart(40, '0'), parents: [], subject: `from ${offset}`, refs: '', author: 'a', date: '2026-01-05T00:00:00Z' });
  stubGlobals(t, { window: { agentrix: { gitHistory: async (_id, offset) => ({ ok: true, value: { commits: [commit(offset)], nextOffset: offset ? null : 40 } }),
    gitStatus: async () => fail ? { ok: false, error: 'busy' } : { ok: true, value: { repository: true, branch: 'main', head: 'h', ahead: null, total: 0, files: [] } } } } },
  () => { panel.dispose(); hook.dispose(); });
  const hook = hookHarness('src/features/git/useGitStatus.ts');
  const panel = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './git-status': rendererLoader()('src/features/git/git-status.ts'), './i18n': { ...words, currentLanguage: () => 'zh' } });
  const status = () => hook.render('useGitStatus', 'p', true, 0).result;
  const draw = () => elements(panel.render('GitPanel', { projectId: 'p', ...status(), revision, onRefresh: noop, onOpen: noop }).result);
  const read = async () => { status().refresh(); await settle(); draw(); await settle(); };
  const shown = () => { const nodes = draw(); return [nodes.filter(node => node.props.className === 'git-error').map(node => node.props.children),
    nodes.find(node => node.type?.name === 'CommitDetails')?.props.commit.subject]; };
  draw(); await settle();
  assert.deepEqual([shown(), draw().some(node => node.props.className === 'git-empty')], [[['busy'], undefined], false], 'the first read of all fills the panel with its failure');
  fail = false; await read(); draw(); await settle();
  draw().find(node => node.type === 'button' && node.props.children === '下一页').props.onClick(); draw(); await settle();
  draw().find(node => node.props.className === 'git-commit-row').props.onClick();
  assert.deepEqual(shown(), [[], 'from 40']);
  const before = status().status;
  fail = true; await read(); assert.deepEqual(shown(), [['busy'], 'from 40']);
  fail = false; await read(); assert.deepEqual(shown(), [[], 'from 40'], 'the same status read again takes the failure away');
  assert.equal(status().status, before, 'and nothing is worked out anew');
});

test('words dictated into a terminal take the focus back there only while it is where the dictation left it', async t => {
  const field = name => ({ name, focus() { page.activeElement = this; } }), box = field('terminal'), other = field('other'), mic = field('mic'), body = field('body');
  const events = new Map(), pasted = [], page = { body, activeElement: null, querySelector: at => at.includes('xterm') ? box : null, addEventListener: (name, run) => events.set(name, run) };
  let heard, subscribed = false, devices = [{ kind: 'audioinput' }];
  stubGlobals(t, { CSS: { escape: value => value }, document: page, navigator: { mediaDevices: { addEventListener: noop, enumerateDevices: async () => devices } },
    window: { agentrix: { onVoiceState: noop, getVoiceState: async () => ({ ok: true, value: { ready: true } }), warmVoice: noop,
      transcribe: () => new Promise(resolve => { heard = () => resolve({ ok: true, value: 'words' }); }), pasteTerminal: async (_id, text) => { pasted.push(text); return { ok: true }; } } } });
  const voice = rendererLoader({ react: { useSyncExternalStore: (subscribe, get) => { if (!subscribed) { subscribed = true; subscribe(noop); } return get(); } },
    './voice-audio': { MicrophoneCapture: class { async open() {} async close() {} startRecording() {} async stopRecording() { return new ArrayBuffer(0); } } },
    './voice-context': { voiceContext: () => ({}) }, './i18n': words, './platform': {}, './shortcuts': {} })('src/features/voice/voice-input.ts');
  voice.useVoice(); await settle();
  const press = () => voice.toggleDictation('t', 's', assert.fail), enter = () => events.get('keydown')({ key: 'Enter', preventDefault: noop, stopPropagation: noop });
  // from: where the focus is as it starts. Each later step moves it, or not, before the words are in.
  const dictate = async (from, { looking, talking, end = enter, waiting } = {}) => {
    page.activeElement = from; const asked = press(); looking?.focus(); await asked; talking?.focus();
    void end(); await settle(); waiting?.focus(); heard(); await settle();
    return page.activeElement.name;
  };
  assert.equal(await dictate(mic, { looking: other }), 'other', 'moved on while the microphone is looked for');
  assert.equal(await dictate(mic), 'terminal');
  assert.equal(await dictate(mic, { waiting: other }), 'other', 'moved on while the words are recognized');
  assert.equal(await dictate(box, { talking: other }), 'other', 'moved on while talking');
  assert.equal(await dictate(box, { talking: mic, end: press }), 'terminal', 'the button that ends it is no move');
  assert.equal(await dictate(mic, { talking: body }), 'terminal', 'a menu item that started it is gone from the page');
  assert.equal(pasted.length, 6);
});

test('the changes view offers 打开文件 only while the file is on disk', async t => {
  const head = 'diff --git a/a.ts b/a.ts\n', gone = `${head}deleted file mode 100644\nindex 1111111..0000000\n--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`;
  const edited = `${head}index 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n`;
  const binary = `${head}deleted file mode 100644\nBinary files a/a.ts and /dev/null differ\n`;
  const disk = { state: 'missing' };
  let output = gone;
  const page = front(t, { gitStatus: async () => ({ ok: true, value: { files: [] } }),
    gitDiff: async (_id, _file, { untracked }) => ({ ok: true, value: parseDiff({ repository: true, output: untracked ? '' : output }) }),
    gitApply: async () => { output = ''; return { ok: true, value: { applied: true } }; },
    fileState: async () => ({ ok: true, value: { state: disk.state, remote: false } }) }, () => views.forEach(view => view.dispose()));
  const load = rendererLoader(), views = [];
  const open = async mode => {
    const view = hookHarness('src/features/git/GitDiffView.tsx', { '@phosphor-icons/react': icons, './i18n': words,
      './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') });
    views.push(view);
    const props = { projectId: 'p', filePath: 'a.ts', mode, onClose: noop, onOpenFile() {}, onError: noop, onChanged: noop };
    const draw = () => elements(view.render('GitDiffView', props).result); draw(); await settle();
    return { draw, offers: () => draw().filter(node => node.type === 'button' && node.props.onClick === props.onOpenFile).length };
  };
  const deleted = await open('worktree'); assert.equal(deleted.offers(), 0);
  deleted.draw().find(node => node.type.name === 'HunkView').props.onKeep(); await settle(); deleted.draw(); await settle();
  assert.equal(deleted.offers(), 0, 'its deletion kept, nothing is left to show and the file is still gone');
  output = binary; assert.equal((await open('worktree')).offers(), 0, 'nor under the words for a binary file');
  output = edited; const staged = await open('staged'); assert.equal(staged.offers(), 0, 'staged as edited, deleted since');
  disk.state = 'same'; staged.draw(); await page.tick(); assert.equal(staged.offers(), 1, 'offered again once the file is back');
  disk.state = 'unknown'; assert.equal((await open('staged')).offers(), 1, 'a disk that cannot be asked takes nothing away');
});

test('Ctrl+C in the file tree copies its files, also while words are selected elsewhere', async t => {
  const copied = [];
  stubGlobals(t, { document: { activeElement: null, addEventListener: noop, removeEventListener: noop }, window: { getSelection: () => 'words of a reply', agentrix: {
    onFileProgress: () => noop, getFileProgress: async () => ({ ok: true, value: null }), fileTreeFocus: noop, copy: async text => { copied.push(text); return { ok: true }; },
    copyEntries: async (_id, paths) => { copied.push(paths); return { ok: true, value: { count: 1 } }; } } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ExplorerFileActions.tsx', { '@phosphor-icons/react': icons, 'react-dom': { createPortal: node => node }, './i18n': words,
    './platform': { commandShortcut: key => key }, './held-turns.ts': { showModalHeld: noop } });
  const files = () => view.render('useExplorerFileActions', { id: 'p', name: 'P', kind: 'local' }, noop, noop, noop, noop).result;
  files().tree.current = { querySelectorAll: () => [], contains: () => false, focus: noop };
  files().choose(entry('a.txt'), {});
  files().onKeyDown({ key: 'c', ctrlKey: true, preventDefault: noop, stopPropagation: noop }); await settle();
  assert.deepEqual(copied, [['a.txt']]);
});

// A folder in which a file was added at the front since its first page was read.
const pages = offset => ({ ok: true, value: offset ? { entries: ['b', 'c'].map(entry), nextOffset: null, total: 3 } : { entries: ['a', 'b'].map(entry), nextOffset: 2, total: 4 } });
test('loading more of a folder that grew meanwhile lists no file twice, in the tree and in the remote files', async t => {
  stubGlobals(t, { document: { activeElement: null }, window: { agentrix: { fileTreeFocus: noop, listDirectory: async (_id, _path, offset) => pages(offset) } } },
    () => { tree.dispose(); remote.dispose(); });
  const tree = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': { fileIcon: noop }, './entry-noise': { isCache: noop, isQuiet: noop },
    './ExplorerFileActions': {}, './tree-reveal.ts': {}, './GitPanel': {}, './git-status': {}, './useGitStatus': {}, './i18n': words });
  const props = { projectId: 'p', entry: { name: 'p', path: '', kind: 'directory' }, depth: -1, expanded: new Set(), revision: 0, enabled: true, selected: new Set(), decorations: new Map(),
    reveal: null, onListingChanged: noop, tabStop: null, setTabStop: noop };
  const remote = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': {},
    './i18n': { ...words, currentLanguage: () => 'zh' }, './platform': { commandShortcut: noop },
    './held-turns.ts': { showModalHeld: noop }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') });
  for (const [draw, key] of [[() => elements(tree.render('TreeNode', props).result), 'TreeNode'],
    [() => elements(remote.render('RemoteFilesDialog', { project: { id: 'r', path: '/srv', kind: 'ssh' }, onClose: noop }).result), 'Row']]) {
    draw(); await settle();
    draw().find(node => node.props.className === 'tree-load-more').props.onClick(); draw(); await settle();
    assert.deepEqual(draw().filter(node => node.type.name === key).map(node => node.props.entry.path), ['a', 'b', 'c'], key);
  }
});

test('an open folder renamed in the tree stays open, with the folders open in it', t => {
  let renamed, props = { project: { id: 'p', name: 'P', path: '/p', kind: 'local' }, expandedPaths: ['', 'src', 'src/ui', 'srcs'] };
  const told = [];
  stubGlobals(t, { window: { agentrix: { fileTreeFocus: noop } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './entry-noise': {},
    './i18n': words, './tree-reveal.ts': { useTreeReveal: noop }, './GitPanel': {},
    './ExplorerFileActions': { useExplorerFileActions: (_project, changed, _select, _removed, rename) => { renamed = (...paths) => { rename(...paths); changed(''); }; return {}; } },
    './explorer-poll.ts': { foregroundPoll: () => ({ restart: noop, dispose: noop }) },
    './git-status': { gitDecorations: () => new Map() }, './useGitStatus': { useGitStatus: () => ({ refresh: noop }) } });
  props = { ...props, onExpandedChange: paths => { props.expandedPaths = paths; }, onPathRenamed: (...paths) => told.push(paths) };
  view.render('ProjectExplorer', props);
  renamed('src', 'source');
  assert.deepEqual([props.expandedPaths, told], [['', 'source', 'source/ui', 'srcs'], [['src', 'source']]]);
});
