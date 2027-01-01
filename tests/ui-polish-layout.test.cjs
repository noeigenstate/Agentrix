// Layout and states of the workbench: the card's 更多 menu inside the window, the sidebar's tabs, the file tree's first read and empty states,
// the start screen's failure, and the search box and file footer in a narrow window.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const noop = () => null, icons = new Proxy({}, { get: () => noop });
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };
// 150% scale in an 820px window: the page is 547 CSS px wide.
const WIDE = 820 / 1.5, HIGH = 600;

function card(t) {
  stubGlobals(t, { window: { agentrix: {}, innerWidth: WIDE, innerHeight: HIGH }, document: { addEventListener: noop, removeEventListener: noop } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': icons, './native-store.ts': { useNativeValue: select => select(new Map()) }, './ProjectTerminals': { ProjectTerminals: noop },
    './terminal-visibility.ts': require('../src/features/terminal/terminal-visibility.ts'), './active-terminal': { useActiveTerminal: noop },
    './ActivityPane': { ActivityPane: noop }, './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: () => ({}) }, './i18n': { t: fill },
    './time': { relativeTime: () => '', relativeTimeChange: () => null }, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  });
  stubGlobals(t, {}, () => view.dispose());
  return { view, ...view.load('src/features/workspace/ProjectPanel.tsx') };
}

test('at 150% in an 820px window with four cards a row, each card’s menu opens to the side with room, 8px inside the window, over its button only where more room is', t => {
  const { menuPlacement } = card(t), room = { left: 0, top: 40, right: WIDE, bottom: HIGH }, menu = { width: 224, height: 260 }, column = (WIDE - 60) / 4;
  const button = (index, top) => ({ left: 12 + index * (column + 12) + column - 40, right: 12 + index * (column + 12) + column - 8, top, bottom: top + 32 });
  const row = [0, 1, 2, 3].map(index => menuPlacement(button(index, 56), menu, room));
  assert.deepEqual(row.map(place => [place.fromLeft, place.up, place.left >= 8 && place.left + menu.width <= WIDE - 8]),
    [[true, false, true], [false, false, true], [false, false, true], [false, false, true]], 'only the first column’s opens to the right');
  const low = menuPlacement(button(3, 467), menu, room);
  assert.deepEqual([low.up, low.top >= 48, low.top + menu.height <= 463], [true, true, true], 'the bottom row’s opens upwards, under the title bar');
  const short = menuPlacement(button(1, 150), menu, { ...room, bottom: 300 });
  assert.deepEqual([short.up, short.maxHeight, short.top + short.maxHeight], [false, 106, 292], 'no side has room: the larger one, scrolling inside');
});

test('the open menu is placed by its own ref, from its button and the grid’s room within the window', t => {
  const { view, placeMenu } = card(t), terminal = { id: 't', sessionId: 's', status: 'shell' };
  const props = { project: { id: 'p', name: 'P', path: '/p', kind: 'local', status: 'shell', terminals: [terminal], lastCompletedAt: null }, index: 0, hidden: false,
    focused: false, fontSize: 13, activityOpen: false, onFocus: noop, onAction: async () => {}, onError: noop, onOpenLink: noop, onRevealProject: noop };
  elements(view.render('ProjectPanel', props).result).find(node => node.props.label === 'P 的更多操作').props.onClick();
  const opened = view.render('ProjectPanel', props).result;
  assert.equal(elements(opened).find(node => node.props.role === 'menu').props.ref, placeMenu);
  assert.match(opened.props.className, /(^| )has-menu( |$)/, 'the card says its menu is open, which lifts it over the next row');
  const style = {}, box = rect => ({ getBoundingClientRect: () => rect });
  placeMenu({ parentElement: box({ left: 102, right: 134, top: 56, bottom: 88 }), closest: () => box({ left: 0, right: 900, top: 40, bottom: 900 }), offsetWidth: 224, offsetHeight: 600, style });
  assert.deepEqual(style, { left: '0px', top: '36px', right: 'auto', maxHeight: '500px', overflowY: 'auto', transformOrigin: 'left top' });
  assertRule(readCss('src/shared/styles/styles.css'), '.panel-menu', { 'max-width': 'calc(100vw - 16px)' }, 'never wider than the window less its edges');
});

test('the sidebar’s open tab has the selected fill and strong words, no bar; the hover fill is the pointer’s alone', () => {
  const sheet = readCss('src/features/files/files.css');
  assertRule(sheet, '.explorer-tabs button:hover', { background: 'var(--bg-hover)' });
  assert.deepEqual(sheet.rule('.explorer-tabs button:is(:hover, [aria-pressed="true"])'), { color: 'var(--text-1)' });
  const open = '.explorer-tabs button[aria-pressed="true"]', at = selector => sheet.blocks.findIndex(block => block.selector === selector);
  assertRule(sheet, open, { background: 'var(--bg-selected)', 'font-weight': 'var(--fw-strong)' });
  assert.ok(at(open) > at('.explorer-tabs button:hover'), 'under the pointer the open tab keeps its own fill');
  assert.deepEqual(sheet.blocks.filter(({ selector }) => /^\.explorer-tabs.*::/.test(selector)), []);
  assertRule(sheet, '.explorer-tabs button', { padding: '0 var(--space-2)' });
  assert.equal(sheet.rule('.focus-sidebar')['--bg-sidebar'], undefined, 'the sidebar keeps its own layer');
});

function tree(t) {
  let answer, pending, reads = 0;
  const offsets = [];
  stubGlobals(t, { window: { agentrix: { listDirectory: (_project, _path, offset) => (pending = new Promise(resolve => { reads++; offsets.push(offset); answer = resolve; })) } } });
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './ExplorerFileActions': {},
    './entry-noise': { isCache: entry => entry.name === '__pycache__', isQuiet: () => false }, './tree-reveal.ts': { useTreeReveal: noop },
    './GitPanel': {}, './git-status': {}, './useGitStatus': {}, './i18n': { t: fill } });
  t.after(() => view.dispose());
  const props = { projectId: 'p', entry: { name: 'p', path: '', kind: 'directory' }, depth: -1, expanded: new Set(), revision: 0, enabled: true, selectedFile: null,
    hideNoise: true, selected: new Set(), decorations: new Map(), reveal: null, onToggle: noop, onSelect: noop, choose: noop, contextMenu: noop, onRevealed: noop, onListingChanged: noop };
  const draw = (patch = {}) => {
    const nodes = elements(view.render('TreeNode', { ...props, ...patch }).result);
    return { rows: nodes.filter(node => node.type.name === 'TreeNode').length, more: nodes.some(node => node.props.className === 'tree-load-more'),
      notes: nodes.filter(node => /^tree-placeholder/.test(node.props.className))
        .map(node => [node.props.className, [].concat(node.props.children).filter(part => typeof part === 'string').join('')]) };
  };
  // The folder awaited the read first, so it has taken the answer in once the test's own wait for it ends.
  const read = async (entries, nextOffset = null) => { answer({ ok: true, value: { entries, nextOffset, total: entries.length } }); await pending; };
  const loadMore = () => elements(view.render('TreeNode', props).result).find(node => node.props.className === 'tree-load-more').props.onClick();
  return { draw, read, reads: () => reads, offsets, loadMore };
}
const cache = { name: '__pycache__', path: '__pycache__', kind: 'directory' }, src = { name: 'src', path: 'src', kind: 'directory' };
const file = index => ({ name: `f${index}`, path: `f${index}`, kind: 'file' });

test('loading more reads on from the last page’s end, ten pages in ten reads; a refresh reads the pages shown from the start again', async t => {
  const { draw, read, reads, offsets, loadMore } = tree(t);
  draw(); await read([file(0)], 1);
  for (let page = 1; page < 10; page++) { loadMore(); draw(); await read([file(page)], page < 9 ? page + 1 : null); }
  assert.deepEqual([draw(), reads(), offsets], [{ rows: 10, more: false, notes: [] }, 10, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]], 'each page once, merged in order');
  draw({ revision: 1 });
  for (let page = 0; page < 10; page++) await read([file(page)], page < 9 ? page + 1 : null);
  assert.deepEqual([draw({ revision: 1 }).rows, offsets.slice(10)], [10, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]]);
});

test('the project’s first read is one loading row; a read again keeps the tree', async t => {
  const { draw, read, reads } = tree(t);
  assert.deepEqual(draw(), { rows: 0, more: false, notes: [['tree-placeholder tree-loading', '正在读取目录…']] });
  await read([src]);
  assert.deepEqual([draw({ revision: 1 }), reads()], [{ rows: 1, more: false, notes: [] }, 2], 'read again while the tree stays');
});

test('a folder read to its end says empty, or that its caches are hidden when only they are in it; with a page still to load it says neither', async t => {
  for (const [entries, nextOffset, hideNoise, expected] of [[[], null, true, [['tree-placeholder', '空文件夹']]], [[cache], null, true, [['tree-placeholder', '缓存和临时文件已隐藏']]],
    [[cache], null, false, []], [[cache], 200, true, []]]) {
    await t.test(`${entries.length} entries, next ${nextOffset}, hide ${hideNoise}`, async t => {
      const { draw, read } = tree(t);
      draw({ hideNoise }); await read(entries, nextOffset);
      assert.deepEqual(draw({ hideNoise }).notes, expected);
      assert.equal(draw({ hideNoise }).more, nextOffset !== null);
    });
  }
});

test('a first read of the workspace that fails stays on the start screen past a passing message’s 10 s, until a workspace arrives', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let push;
  const failure = Promise.resolve({ ok: false, error: '工作区配置无法读取（EACCES）' });
  const app = appView(t, { bridge: { onState(fn) { push = fn; return noop; }, getState: () => failure } });
  const screen = () => { const nodes = app.render(), root = nodes.find(node => /startup-message/.test(node.props.className));
    return root && [root.props.className, root.props.role, ...nodes.filter(node => ['h1', 'p'].includes(node.type)).map(node => node.props.children)]; };
  assert.deepEqual(screen(), ['startup-message', 'status', '正在打开工作区…']);
  await failure;
  const failed = ['startup-message is-failed', 'alert', '工作区没能打开', '工作区配置无法读取（EACCES）'];
  assert.deepEqual(screen(), failed);
  t.mock.timers.tick(10_000);
  assert.deepEqual(screen(), failed, 'no passing message’s timer takes it back to “opening”');
  push({ projects: [app.project], settings: {} });
  assert.equal(screen(), undefined, 'gone once the workspace is here');
});

test('narrow, the search box in use drops its key cap and the file footer its standing note, keeping its facts and the unsaved warning 12px apart', () => {
  const styles = readCss('src/shared/styles/styles.css'), files = readCss('src/features/files/files.css');
  assertRule(styles, '.search-input', { container: 'search-input / inline-size' });
  assert.deepEqual(styles.rule('.search-input:focus-within kbd', '@container search-input (width < 260px)'), { display: 'none' });
  assertRule(files, '.file-preview-footer', { 'flex-wrap': 'wrap', 'column-gap': '12px', height: '28px', overflow: 'hidden', padding: '0 16px' });
  assertRule(files, '.file-preview-footer:has(> .is-dirty)', { 'flex-wrap': 'nowrap' });
});

test('the transfer bar scales a full-width fill from its left end, keeping the read-out value and the unknown share’s style', t => {
  let push;
  stubGlobals(t, { window: { agentrix: { listDirectory: () => new Promise(noop), onFileProgress: fn => { push = fn; return noop; } } } });
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './i18n': { t: fill },
    './platform': { commandShortcut: noop }, './remote-files-state': require('../src/features/files/remote-files-state.ts') });
  t.after(() => view.dispose());
  const bar = progress => {
    push({ projectId: 'p', text: '正在上传', ...progress });
    const shown = elements(view.render('RemoteFilesDialog', { project: { id: 'p', name: 'P', path: '/p', kind: 'ssh' }, onClose: noop }).result).find(node => node.type.name === 'TransferProgress');
    const track = elements(shown.type(shown.props)).find(node => node.props.role === 'progressbar');
    return [track.props['aria-valuenow'], track.props.children.props.className, track.props.children.props.style];
  };
  view.render('RemoteFilesDialog', { project: { id: 'p', name: 'P', path: '/p', kind: 'ssh' }, onClose: noop });
  assert.deepEqual(bar({ totalBytes: 200, transferredBytes: 50 }), [25, undefined, { transform: 'scaleX(0.25)' }]);
  assert.deepEqual(bar({}), [undefined, 'is-indeterminate', undefined]);
  const sheet = readCss('src/features/files/files.css');
  assertRule(sheet, '.remote-files-progress-track > span', { width: '100%', 'transform-origin': 'left center', transition: 'transform var(--motion-fast)' });
  assertRule(sheet, '.remote-files-progress-track > span.is-indeterminate', { width: '30%' });
});

test('in the overview a shortcut never acts on a card the search hides or a removed one: it asks to pick a project first', async t => {
  let keydown, focusin, expand;
  const calls = [], neighbors = [], expanded = new Promise(resolve => { expand = resolve; });
  const projects = [{ id: 'a', name: 'Alpha', path: '/a', terminals: [] }, { id: 'b', name: 'Beta', path: '/b', terminals: [] }];
  stubGlobals(t, { requestAnimationFrame: noop });
  const app = appView(t, { project: projects[0],
    dom: { addEventListener: (type, listener) => { if (type === 'keydown') keydown = listener; if (type === 'focusin') focusin = listener; } },
    bridge: { onState(fn) { fn({ projects, settings: {} }); return noop; }, removeProject: async (...args) => { calls.push(['remove', ...args]); return { ok: true }; },
      addTerminal: async id => { calls.push(['split', id]); return { ok: true }; } },
    './app-commands': { handleAppShortcut: (_document, event, run) => run(event.action) },
    './grid-navigation': { gridColumns: () => 1, gridNeighbor: (ids, current) => { neighbors.push([ids, current]); return null; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: null, focus: id => { calls.push(['expand', id]); expand(); } }) },
  });
  const press = action => { keydown({ action }); return app.render().find(node => node.props?.role === 'alert' && /error-toast/.test(node.props.className)); };
  focusin({ target: { closest: () => ({ dataset: { projectId: 'b' } }) } });
  press('search');
  app.render().find(node => node.props?.['aria-label'] === '搜索项目').props.onChange({ target: { value: 'alpha' } });
  app.render();
  for (const [action, word] of [['removeProject', '移除'], ['newTerminal', '分屏']]) {
    assert.equal(elements(press(action)).find(node => node.type === 'span').props.children, `先点一下要${word}的项目，再按 {key}。`, action);
  }
  press('maximize'); press('nextProject');
  assert.deepEqual([calls, neighbors], [[], [[['a'], undefined]]], 'nothing done to Beta; the next card starts from the ones shown');
  app.render().find(node => node.props?.['aria-label'] === '搜索项目').props.onChange({ target: { value: '' } });
  app.render(); press('removeProject'); press('maximize');
  await expanded;
  assert.deepEqual(calls, [['remove', 'b'], ['expand', 'b']], 'shown again, it is the target once more; hidden, it was never expanded');
});

async function drawnPage(t, body, sheets, viewport) {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1.5 });
  await page.setContent(`<!doctype html><html lang="zh" data-motion="off"><head><meta charset="utf-8"></head><body>${body}</body></html>`);
  for (const sheet of ['shared/styles/themes.css', 'shared/styles/styles.css', ...sheets, 'shared/styles/typography.css']) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  return page;
}

test('drawn at 150% in an 820px window: sixteen cards in four columns each open their whole menu inside the window', browserTest, async t => {
  const { menuPlacement, placeMenu } = card(t), slot = '<div class="project-slot"><article class="project-panel"><header class="panel-header"><span class="panel-index">01</span>'
    + '<button class="panel-name"><span>项目</span></button><div class="panel-menu-anchor"><button class="icon-button"></button></div></header></article></div>';
  const page = await drawnPage(t, `<div class="app-shell"><div class="titlebar"></div><div class="workspace-layout"><main class="main-workspace"><div class="grid-area">
    <div class="agentrix" style="--columns:4;--rows:4">${slot.repeat(16)}</div></div></main></div></div>`, ['features/workspace/workspace.css'], { width: Math.round(WIDE), height: 700 });
  const drawn = await page.evaluate(`window.menuPlacement = ${menuPlacement}; window.placeMenu = ${placeMenu}; [...document.querySelectorAll('.panel-menu-anchor')].map(anchor => {
    anchor.insertAdjacentHTML('beforeend', '<div class="dropdown panel-menu">' + '<button>进入会话</button>'.repeat(6) + '<div class="menu-divider"></div><button>移除项目</button></div>');
    const menu = anchor.lastChild, panel = anchor.closest('.project-panel'); panel.classList.add('has-menu'); placeMenu(menu);
    const at = menu.getBoundingClientRect(), hit = (x, y) => !!document.elementFromPoint(x, y)?.closest('.panel-menu');
    const whole = at.left >= 8 && at.right <= innerWidth - 8 && at.top >= 48 && at.bottom <= innerHeight - 8 && hit(at.left + 8, at.top + 8) && hit(at.right - 8, at.bottom - 8);
    menu.remove(); panel.classList.remove('has-menu'); return whole; })`);
  assert.deepEqual(drawn, Array(16).fill(true));
});

test('drawn at 150%: the narrow footer keeps its facts and the unsaved warning and drops its note; the narrow search box in use drops its key cap', browserTest, async t => {
  const footer = right => `<div style="position:relative;height:60px"><div class="file-preview"><div class="file-preview-footer"><span>12.4 KB · UTF-8 · Markdown</span>${right}</div></div></div>`;
  const page = await drawnPage(t, `${footer('<span>查看与编辑文件时，对话里的任务继续运行</span>')}${footer('<span class="is-dirty">正在预览未保存的修改</span>')}
    <div class="search-input"><input><kbd>Ctrl+Shift+F</kbd></div>`, ['features/files/files.css'], { width: 800, height: 400 });
  // Seen: on the footer's one line, 12px or more from its right edge and from the facts.
  const look = width => page.evaluate(width => [...document.querySelectorAll('.file-preview')].map(preview => {
    preview.parentElement.style.width = `${width}px`;
    const bar = preview.firstChild, [facts, right] = [...bar.children].map(node => node.getBoundingClientRect()), box = bar.getBoundingClientRect();
    return [facts.width > 0 && facts.bottom <= box.bottom, right.width > 0 && right.top < box.bottom && right.right <= box.right - 12 && right.left - facts.right >= 12];
  }), width);
  assert.deepEqual(await look(640), [[true, true], [true, true]]);
  assert.deepEqual(await look(240), [[true, false], [true, true]]);
  const cap = width => page.evaluate(width => {
    document.querySelector('.search-input').style.width = `${width}px`; return getComputedStyle(document.querySelector('kbd')).display !== 'none'; }, width);
  await page.locator('.search-input input').focus();
  assert.deepEqual([await cap(240), await cap(320)], [false, true]);
  await page.locator('.search-input input').blur();
  assert.equal(await cap(240), true, 'not in use, the key cap stays');
});

test('a permissions notice from main shows once and closes; a new one shows over the closed one', t => {
  let push; const acks = [];
  const state = notice => ({ projects: [{ id: 'p', name: 'P', terminals: [] }], settings: {}, rolePermissionsNotice: notice });
  const first = { projectId: 'p', terminalId: 't', message: '权限 A' };
  const app = appView(t, { bridge: { onState(fn) { push = fn; fn(state(first)); return noop; }, acknowledgeRolePermissionsNotice: id => acks.push(id) } });
  const notice = () => app.render().find(node => 'roleNotice' in node.props).props.roleNotice;
  notice().onShown();
  assert.deepEqual([notice().message, notice().onShown, acks], ['权限 A', undefined, ['t']], 'shown and acknowledged once');
  notice().dismiss();
  assert.equal(notice(), undefined, 'closed while main still carries it');
  push(state({ ...first, message: '权限 B' }));
  assert.deepEqual([notice().message, typeof notice().onShown], ['权限 B', 'function'], 'a new notice shows over the closed one');
  notice().dismiss();
  assert.deepEqual([notice(), acks], [undefined, ['t', 't']], 'closing a fresh one acknowledges it');
});

test('at start-up a pushed value is never overwritten by the slower answer to the first ask; an answer with no push is taken', async t => {
  const installed = { installed: true }, agents = id => ({ id, claude: installed, codex: installed, agy: installed });
  const channels = {
    agents: { on: 'onAgents', ask: 'getAgents', fresh: agents('pushed'), stale: agents('stale'), read: nodes => nodes.find(node => 'installations' in node.props).props.installations?.id, shown: 'pushed' },
    updates: { on: 'onUpdateState', ask: 'getUpdateState', fresh: { status: 'ready' }, stale: { status: 'idle' }, read: nodes => nodes.find(node => 'updateReady' in node.props).props.updateReady, shown: true },
    fullScreen: { on: 'onFullScreen', ask: 'isFullScreen', fresh: true, stale: false, read: nodes => /is-fullscreen/.test(nodes.find(node => /app-shell/.test(node.props.className)).props.className), shown: true },
    sshAuth: { on: 'onSSHAuth', ask: 'getSSHAuth', fresh: [{ id: 'pushed' }], stale: [{ id: 'stale' }], read: nodes => nodes.find(node => node.props.request)?.props.request.id, shown: 'pushed' },
  };
  for (const quiet of ['fullScreen', 'agents']) await t.test(`${quiet} answered without a push`, async t => {
    const listeners = {}, answers = {}, bridge = {};
    for (const [name, channel] of Object.entries(channels)) {
      bridge[channel.on] = fn => { listeners[name] = fn; return noop; };
      bridge[channel.ask] = () => new Promise(resolve => { answers[name] = resolve; });
    }
    const app = appView(t, { bridge, './SSHAuthDialog': { SSHAuthDialog: noop } });
    const pushed = Object.entries(channels).filter(([name]) => name !== quiet);
    for (const [name, channel] of pushed) listeners[name](channel.fresh);
    for (const [name, channel] of pushed) answers[name]({ ok: true, value: channel.stale });
    answers[quiet]({ ok: true, value: channels[quiet].fresh });
    // The quiet answer went in last on a chain as long as the others': once it shows, the stale answers have been heard too.
    for (let turn = 0; turn < 50 && channels[quiet].read(app.render()) !== channels[quiet].shown; turn++) await Promise.resolve();
    const nodes = app.render();
    assert.deepEqual(Object.values(channels).map(channel => channel.read(nodes)), Object.values(channels).map(channel => channel.shown));
  });
});

test('useVoice(select) hands back only the part it reads of the same voice state', () => {
  const { useVoice } = require('./helpers/hook-harness.cjs').rendererLoader({ react: { useSyncExternalStore: (_subscribe, get) => get() },
    './voice-audio': { MicrophoneCapture: class {} }, './voice-context': {}, './i18n': { t: fill }, './platform': {}, './shortcuts': {} })('src/features/voice/voice-input.ts');
  const whole = useVoice();
  assert.deepEqual([useVoice(voice => voice.draft), useVoice(voice => voice.recording), useVoice(voice => voice) === whole], ['', null, true]);
});

// Hooks kept per rendered instance, so a split's handoff wrapper keeps its memo between the card's renders.
function keyedHooks() {
  const instances = new Map(); let current;
  const slot = make => { const index = current.cursor++; if (!(index in current.slots)) current.slots[index] = make(); return current.slots[index]; };
  const same = (a, b) => a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hooks = { ...require('react'), useState: initial => [slot(() => ({ value: typeof initial === 'function' ? initial() : initial })).value, noop],
    useRef: initial => slot(() => ({ current: initial })), useEffect: () => { current.cursor++; }, useSyncExternalStore: (_subscribe, get) => get(),
    useMemo: (factory, deps) => { const memo = slot(() => ({})); if (!memo.deps || !same(deps, memo.deps)) Object.assign(memo, { value: factory(), deps }); return memo.value; } };
  const render = (key, Component, props) => { current = instances.get(key) ?? { slots: [] }; instances.set(key, current); current.cursor = 0; return Component(props); };
  return { hooks, render };
}

test('splits count columns by width band; a split keeps its drawn view while the card renders with nothing new for it, and links go to the latest callback', () => {
  const run = keyedHooks(), Pane = () => null, opened = [], handoff = { locked: false, offer: null, incoming: null };
  const { ProjectTerminals, columnCap } = require('./helpers/hook-harness.cjs').rendererLoader({ react: run.hooks, '@phosphor-icons/react': icons, './i18n': { t: fill },
    './draft-handoff.ts': { useHandoff: () => handoff }, './native-store.ts': { useNativeValue: select => select(new Map()), nativeShown: () => false, ensureNativeSession: noop },
    './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) }, './LeadStart': {}, './TerminalPane': { TerminalPane: Pane }, './NativePathNote': { NativePathNote: noop },
    './NativeToast': { NativeToast: noop }, './NativeSessionView': {} }, /terminal-visibility/)('src/features/terminal/ProjectTerminals.tsx');
  assert.deepEqual([0, 599, 600, 1149, 1150, 4000].map(columnCap), [1, 1, 2, 2, 3, 3]);
  const project = { id: 'p', name: 'P', kind: 'ssh', terminals: [{ id: 't', title: 'T', sessionId: 's', status: 'shell' }] };
  const props = { project, focused: true, fontSize: 13, activeId: 't', setActiveId: noop, onExpand: noop, onAction: async () => {}, onError: noop };
  const view = patch => {
    const split = elements(run.render('grid', ProjectTerminals, { ...props, onOpenLink: noop, ...patch })).find(node => node.type.name === 'WithHandoff');
    return run.render('split', split.type, split.props).props.children;
  };
  const first = view();
  assert.equal(view({ onOpenLink: (...args) => opened.push(args) }), first, 'a new callback from the card keeps the view');
  elements(first).find(node => node.type === Pane).props.onOpenLink('t', 'https://example.test');
  assert.deepEqual(opened, [['p', 'https://example.test']], 'the kept view opens links through the latest callback');
  assert.notEqual(view({ fontSize: 14 }), first, 'a value the view reads draws it again');
});

const answered = async () => { for (let turn = 0; turn < 20; turn++) await null; };

test('a remote folder read again keeps its list until the answer is in; another folder starts empty', async t => {
  const answers = [];
  stubGlobals(t, { window: { agentrix: { listDirectory: () => new Promise(resolve => answers.push(resolve)) } } }, () => view.dispose());
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './i18n': { t: fill },
    './platform': { commandShortcut: noop }, './remote-files-state': require('../src/features/files/remote-files-state.ts') });
  const draw = () => elements(view.render('RemoteFilesDialog', { project: { id: 'p', name: 'P', path: '/p', kind: 'ssh' }, onClose: noop }).result);
  const rows = () => draw().filter(node => node.type.name === 'Row');
  draw(); answers[0]({ ok: true, value: { entries: [{ name: 'src', path: 'src', kind: 'directory' }], nextOffset: null, total: 1 } }); await answered();
  draw().find(node => node.props['aria-label'] === '刷新项目目录').props.onClick();
  assert.deepEqual([rows().length, answers.length], [1, 2]);
  rows()[0].props.open('src');
  assert.deepEqual([rows().length, answers.length], [0, 3]);
});

test('a recent project removed from the list goes at once and is back, with the reason, when that fails; the one being added shows it in its row', async t => {
  const list = [{ name: 'A', path: '/a', exists: true, lastOpenedAt: 0 }, { name: 'B', path: '/b', exists: true, lastOpenedAt: 0 }], jsx = require('react/jsx-runtime');
  const forgets = [], adds = [];
  stubGlobals(t, { window: { agentrix: { getSSHInfo: async () => ({ ok: false }), getRecentProjects: async () => ({ ok: true, value: list }),
    forgetRecentProject: () => new Promise(resolve => forgets.push(resolve)), addRecentProject: () => new Promise(resolve => adds.push(resolve)) } } }, () => view.dispose());
  // RecentList is drawn where it stands, on the dialog's own hooks.
  const drawn = make => (type, props, key) => typeof type === 'function' && type.name === 'RecentList' ? type(props) : make(type, props, key);
  const view = hookHarness('src/features/workspace/AddProjectDialog.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) },
    '@phosphor-icons/react': icons, './i18n': { t: fill, currentLanguage: () => 'zh' }, './cli-names': { cliNames: () => '' }, './held-turns.ts': { showModalHeld: () => noop } });
  const draw = () => elements(view.render('AddProjectDialog', { onClose: noop, onAdded: noop, onError: noop }).result);
  const open = () => draw().filter(node => node.props.className === 'recent-open');
  draw(); await answered();
  draw().find(node => node.props['aria-label'] === '从最近列表删除 A').props.onClick();
  assert.equal(open().length, 1);
  forgets[0]({ ok: false, error: '写不进去' }); await answered();
  assert.deepEqual([open().length, draw().find(node => node.props.className === 'form-error').props.children], [2, '写不进去']);
  open()[1].props.onClick();
  assert.deepEqual(open().map(node => [node.props['aria-busy'], node.props.disabled]), [[false, true], [true, true]]);
  adds[0]({ ok: false, error: '不行' }); await answered();
  assert.deepEqual(open().map(node => [node.props['aria-busy'], node.props.disabled]), [[false, false], [false, false]]);
});
