// The finer look of the files and Git views: colour on marks alone, the words that changed inside a line, the tree's guides and the open file's tab.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { changedWords, wordMarks } = require('../src/features/git/word-marks.ts');

const git = readCss('src/features/git/git.css'), files = readCss('src/features/files/files.css'), tokens = readCss('src/shared/styles/themes.css').rule(':root');
const icons = new Proxy({}, { get: () => () => null }), t = text => text, noop = () => {};
const cut = (text, spans) => spans.map(([from, to]) => text.slice(from, to));
const marked = (before, after) => { const found = changedWords(before, after); return found && [cut(before, found[0]), cut(after, found[1])]; };

test('only the words that changed in a line are marked, each on its own side', () => {
  assert.deepEqual(marked('a.filter(file => file.path)', 'a.filter(item => item.path)'), [['file', 'file'], ['item', 'item']]);
  assert.deepEqual(marked('count(type)', 'count(type: string)'), [[], [': string']], 'words come in; the space between them is marked with them');
  assert.deepEqual(marked('  return 名字甲;', '    return 名字乙;'), [['  ', '甲'], ['    ', '乙']]);
});

test('no marks where they say nothing: the same line, two unlike lines, a very long line', () => {
  assert.equal(changedWords('same', 'same'), null);
  assert.equal(changedWords('const a = 1;', 'throw new Error(message)'), null);
  assert.ok(changedWords('x '.repeat(199) + 'a', 'x '.repeat(199) + 'b'));
  assert.equal(changedWords('x '.repeat(200) + 'a', 'x '.repeat(200) + 'b'), null);
});

test('removed lines are paired in order with the added ones after them, within the lines drawn', () => {
  const line = (type, text) => ({ type, text });
  const lines = [line(' ', 'top'), line('-', 'let a = 1;\r'), line('-', 'let b = 1;'), line('\\', ''), line('+', 'let a = 2;\r'), line(' ', 'mid'), line('+', 'let c = 1;')];
  assert.deepEqual([...wordMarks(lines, 99)], [[1, [[8, 9]]], [4, [[8, 9]]]], 'the line with no partner has none');
  assert.deepEqual([...wordMarks(lines, 4)], [], 'its partner is not drawn yet');
});

test('a page of 2000 changed lines is marked with bounded work, at the worst length and mix', () => {
  const side = (type, word) => Array.from({ length: 1000 }, (_, at) => ({ type, text: Array.from({ length: 30 }, (_, n) => `${word(n)}${at}`).join('+') }));
  const lines = [...side('-', n => n % 2 ? 'k' : 'a'), ...side('+', n => n % 2 ? 'k' : 'b')];
  const start = process.cpuUsage(), marks = wordMarks(lines, 2000), { user } = process.cpuUsage(start);
  assert.equal(marks.size, 2000);
  assert.ok(user < 2_000_000, `${user / 1000} ms`);
});

test('a changed line draws its words marked and its text whole, and a press keeps the rows it has', async context => {
  const { parseDiff } = require('../electron/project-git.cjs'), load = rendererLoader();
  const output = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-let old = 1;\n+let new = 1;\n', answer = Promise.resolve({ ok: true, value: parseDiff({ repository: true, output }) });
  stubGlobals(context, { window: { agentrix: { gitDiff: () => answer, gitApply: () => new Promise(noop) } } });
  const view = hookHarness('src/features/git/GitDiffView.tsx', { './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts'),
    './i18n': { t }, '@phosphor-icons/react': icons });
  context.after(() => view.dispose());
  const props = { projectId: 'p', filePath: 'a.txt', mode: 'worktree', onClose: noop, onOpenFile: noop, onError: noop, onChanged: noop };
  const hunk = () => { const node = elements(view.render('GitDiffView', props).result).find(node => node.type.name === 'HunkView'); return elements(node.type(node.props)); };
  view.render('GitDiffView', props); for (let turn = 0; turn < 20; turn++) await null;
  const rows = nodes => nodes.find(node => node.props.className === 'git-hunk-lines').props.children, first = hunk();
  assert.deepEqual(first.filter(node => node.type === 'pre').map(node => elements(node.props.children).map(word => [word.props.className, word.props.children])), [[['git-word', 'old']], [['git-word', 'new']]]);
  assert.deepEqual(first.filter(node => node.type === 'pre').map(node => node.props.children.map(part => part.props?.children ?? part).join('')), ['let old = 1;', 'let new = 1;']);
  first.find(node => node.props.className === 'git-hunk-action git-keep').props.onClick();
  const pressed = hunk();
  assert.equal(pressed.find(node => node.props.className === 'git-hunk-action git-keep').props['aria-busy'], true);
  assert.equal(rows(pressed), rows(first));
});

test('a changed file shows its name, then its folder; its accessible name and tooltip hold the whole path, and only its letter has a colour', context => {
  const jsx = require('react/jsx-runtime'), drawn = make => (type, props) => typeof type === 'function' ? type(props) : make(type, props);
  stubGlobals(context, { window: { agentrix: { gitHistory: () => new Promise(noop) } } });
  const view = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) }, '@phosphor-icons/react': icons,
    './git-status': rendererLoader()('src/features/git/git-status.ts'), './i18n': { currentLanguage: () => 'zh', t } });
  context.after(() => view.dispose());
  const change = path => ({ path, index: '.', worktree: 'M', originalPath: null, conflict: false, untracked: false }), paths = ['src/a/app.ts', 'README.md', 'src/new/'];
  const status = { repository: true, branch: 'main', head: 'a', ahead: null, total: 3, files: paths.map(change) };
  const nodes = elements(view.render('GitPanel', { projectId: 'p', status, error: '', loading: false, revision: 0 }).result), text = name => nodes.filter(node => node.props.className === name).map(node => node.props.children);
  assert.deepEqual([text('git-file-name'), text('git-file-dir')], [['app.ts', 'README.md', 'new/'], ['src/a', 'src']]);
  const rows = nodes.filter(node => /^git-file\b(?!-)/.test(node.props.className) && node.type === 'button');
  assert.deepEqual(rows.map(row => [row.props['aria-label'], row.props.title, row.props.className.trim()]), paths.map(path => [`已修改 ${path}`, `${path} · 已修改`, 'git-file']));
  assertRule(git, '.git-file', { color: 'var(--text-1)' }); assertRule(git, '.git-file-dir', { color: 'var(--text-3)', 'text-overflow': 'ellipsis' });
  assert.ok(![...git.blocks, ...files.blocks].some(({ selector }) => /data-git-tone/.test(selector)), 'no name in the tree takes its mark’s colour');
});

// WCAG contrast of an ink over see-through fills laid on a surface.
const channels = value => Array.isArray(value) ? value : value.startsWith('#') ? [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16)) : value.match(/[\d.]+/g).map(Number);
const over = (fill, base) => { const [r, g, b, a] = channels(fill); return [r, g, b].map((v, at) => v * a + base[at] * (1 - a)); };
const luminance = rgb => rgb.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, at) => sum + v * [0.2126, 0.7152, 0.0722][at], 0);
const contrast = (ink, ground) => { const [x, y] = [luminance(channels(ink)), luminance(ground)].sort((a, b) => b - a); return (x + 0.05) / (y + 0.05); };

test('code and numbers are 4.5:1 or more on the fainter bands and the deeper words', () => {
  for (const kind of ['removed', 'added']) {
    const band = over(git.rule(`.git-line-${kind}`).background, channels(tokens['--bg-card']));
    assert.ok(contrast(git.rule(`.git-line-${kind} > span`).color, band) >= 4.5, `${kind} numbers`);
    assert.ok(contrast(tokens['--text-1'], over(git.rule(`.git-line-${kind} .git-word`).background, band)) >= 4.5, `${kind} words`);
    assert.match(git.rule(`.git-line-${kind}`)['border-left-color'], /^var\(--(danger|success)\)$/);
  }
});

// A colour as the sheets write it: its own value or a token's.
const paint = (value, set) => value.startsWith('var(') ? paint(set[value.slice(4, -1)], set) : value;
const seen = (value, ground, share, set) => over(`rgb(${[...channels(paint(value, set)), share]})`, channels(ground));
function reads(ink, ground, least, what) { const found = contrast(ink, channels(ground)); assert.ok(found >= least, `${what}: ${found.toFixed(2)}`); }

test('a hunk’s button that waits reads as it did when it had a frame, and under the pointer its fill is not the bar’s', () => {
  const button = git.rule('.git-hunk-action'), off = { ...button, ...git.rule('.git-hunk-action:disabled') };
  const near = git.rule('.git-hunk:is(:hover, :focus-within) .git-hunk-action'), own = git.rule('.git-hunk .git-hunk-action:hover:not(:disabled)');
  const bar = paint(git.rule('.git-hunk-bar').background, tokens), fill = paint(near.background, tokens);
  reads(seen(off.color, bar, off.opacity, tokens), bar, 4.4, 'waiting');
  reads(fill, bar, 1.05, 'the fill on the bar'); reads(paint(own.background, tokens), fill, 1.1, 'the button’s own hover on that fill');
});

test('the quiet words of a pressed file, commit and group are 4.5:1 or more, with the press’s own dimming', () => {
  const commit = '.git-commit-row:active:not([aria-expanded="true"])';
  const rows = [['button.git-file:active', '.git-file-dir'], [commit, '.git-commit-copy small', `${commit} .git-commit-copy`], ['.git-change-group summary:active', '.git-change-group summary span']];
  for (const [row, words, holder = row] of rows) {
    // styles.css dims what is pressed to .72 unless its rule says more.
    const pressed = git.rule(row), quiet = git.rule(holder)?.['--text-3'], set = quiet ? { ...tokens, '--text-3': paint(quiet, tokens) } : tokens;
    const [ink, ground] = [git.rule(words).color, pressed.background].map(value => seen(value, tokens['--bg-sidebar'], pressed.opacity ?? .72, set));
    reads(ink, ground, 4.5, words);
  }
});

test('Git’s letters, counts and signs are 4.5:1 or more by the tokens alone', () => {
  for (const mark of ['added', 'modified', 'deleted', 'conflict', 'renamed']) for (const ground of ['--bg-sidebar', '--bg-hover', '--bg-selected', '--bg-input'])
    reads(paint(git.rule(`.git-${mark}`).color, tokens), tokens[ground], 4.5, `${mark} on ${ground}`);
  for (const kind of ['removed', 'added']) {
    const sign = git.rule(`.git-hunk-lines .git-line-${kind} > span:nth-child(3)`), band = git.rule(`.git-line-${kind}`);
    reads(paint(sign.color, tokens), over(band.background, channels(tokens['--bg-card'])), 4.5, `the ${kind} sign`);
  }
});

test('a hunk’s buttons are plain words at rest and clear under the pointer, with the keyboard, on a touch screen and while busy', () => {
  const clear = { background: 'var(--bg-card)', color: 'var(--text-1)', 'border-color': 'var(--hairline)' };
  assertRule(git, '.git-hunk-action', { background: 'transparent', color: 'var(--text-2)' });
  for (const selector of ['.git-hunk:is(:hover, :focus-within) .git-hunk-action', '.git-hunk-action[aria-busy="true"]']) assertRule(git, selector, clear);
  assert.partialDeepStrictEqual(git.rule('.git-hunk-action', '@media (hover: none)'), clear);
});

test('every open folder’s guide stands under the middle of its chevron, and the notes in a folder start where its names do', async context => {
  let answer; stubGlobals(context, { window: { agentrix: { listDirectory: () => new Promise(resolve => { answer = resolve; }) } } });
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': { folderIcon: noop }, './ExplorerFileActions': {}, './entry-noise': { isCache: noop, isQuiet: noop },
    './tree-reveal.ts': {}, './GitPanel': {}, './git-status': {}, './useGitStatus': {}, './i18n': { t } });
  context.after(() => view.dispose());
  const props = { projectId: 'p', entry: { name: 'd', path: 'd', kind: 'directory' }, depth: 9, expanded: new Set(['d']), revision: 0, enabled: true, selectedFile: null, selected: new Set(), decorations: new Map(), reveal: null };
  const draw = () => elements(view.render('TreeNode', props).result), named = name => draw().find(node => node.props.className === name).props.style;
  draw(); answer({ ok: true, value: { entries: [], nextOffset: null, total: 0 } }); for (let turn = 0; turn < 9; turn++) await null;
  const row = draw().find(node => node.props.role === 'treeitem').props.style.paddingLeft;
  // A chevron is 12px, an icon 16px and the gaps 6px; one level is 14px.
  assert.equal(named('tree-children')['--tree-guide'], `${row + 6}px`);
  assert.equal(named('tree-placeholder').paddingLeft, row + 14 + 12 + 6 + 16 + 6);
  assertRule(files, '.tree-node .tree-node > .tree-children::before', { left: 'var(--tree-guide)', width: '1px', 'pointer-events': 'none' });
});

test('the open tab, the way back under the pointer and an unsaved file each look their own', () => {
  assertRule(files, '.selected-file-tab', { 'margin-bottom': '-1px', background: 'var(--bg-app)' });
  assertRule(files, '.file-tabs .terminal-tab', { height: 'var(--h-control)', 'border-radius': 'var(--radius-control)' });
  // Its width and the margin that takes it back leave the tab as wide as a saved file's: 8px + one more 8px gap.
  assertRule(files, '.file-tab-dirty', { width: 'var(--space-2)', 'margin-right': 'calc(-1 * var(--space-4))', background: 'var(--warning)' });
});

test('what stands at the right end of the Git panel’s rows ends on one line, and a file’s name starts under its group’s name', () => {
  const px = value => value === '0' ? 0 : value.startsWith('calc(-1') ? -px(value.match(/var\([^)]*\)/)[0]) : parseFloat(paint(value, tokens)), sum = value => [...value.matchAll(/var\((--space-\d+)\)/g)].reduce((all, [, name]) => all + parseFloat(tokens[name]), 0);
  const button = git.rule('.git-toolbar .icon-button'), room = (parseFloat(tokens['--h-control']) - 16) / 2;
  assert.equal(px(git.rule('.git-toolbar, .git-branch').padding) + px(button['margin-right']) + room, 8, 'the refresh icon');
  for (const [row, side] of [['.git-commit-row', 1], ['.git-file', 1], ['.git-change-group summary', 1]]) assert.equal(px(git.rule(row).padding.split(' ')[side]), 8, row);
  // The group's name comes after its padding, the 5px chevron with 4px and 3px beside it, and the gap.
  assertRule(git, '.git-change-group summary::before', { width: '5px', margin: '0 var(--space-1) 0 calc(var(--space-1) * .75)' });
  assert.equal(sum(git.rule('.git-change-group .git-file')['padding-left']), 8 + 3 + 5 + 4 + 8);
});

test('the keyboard’s ring lies inside a Git row, and a group answers the pointer as the rows under it do', () => {
  for (const row of ['.git-file', '.git-commit-row', '.git-hunk-action', '.git-change-group summary']) assertRule(git, `${row}:focus-visible`, { outline: '2px solid var(--focus-ring)', 'outline-offset': '-2px' });
  assertRule(git, '.git-change-group summary', { transition: 'background-color var(--hover-ms) ease' }); assertRule(git, '.git-change-group summary:hover', { 'transition-duration': '0s' });
});

test('a file’s path, its diff and its footer start on one line, 16px in, and the icons at the right end there too', () => {
  const sides = value => { const parts = value.split(' ').map(part => parseFloat(paint(part, tokens))); return { right: parts[1], left: parts[3] ?? parts[1] }; };
  assert.deepEqual(sides(files.rule('.file-preview-footer').padding), { right: 16, left: 16 }); assert.deepEqual(sides(git.rule('.git-diff-body').padding), { right: 16, left: 16 });
  // An icon button's own 8px of room stands between its icon and the bar's end.
  assert.deepEqual(sides(files.rule('.file-preview-toolbar').padding), { right: 8, left: 16 }); assert.equal(sides(files.rule('.editor-find').padding).right, 8);
});

test('the two sides of a conflict are the tokens’ own hues, told apart from the page and from each other, and code on them is 4.5:1 or more', () => {
  const page = channels(tokens['--bg-card']);
  const band = name => { const [, token, share] = /^rgb\(from var\((--[\w-]+)\) r g b \/ ([\d.]+)\)$/.exec(files.rule(name).background); return over([...channels(tokens[token]), Number(share)], page); };
  for (const side of ['current', 'incoming']) {
    const text = band(`.conflict-${side}`), marker = band(`.conflict-marker.${side}`);
    for (const ground of [text, marker]) assert.ok(contrast(tokens['--text-1'], ground) >= 4.5, side);
    assert.ok(contrast(text, page) >= 1.1 && contrast(marker, text) >= 1.15, `${side}: ${contrast(text, page)} ${contrast(marker, text)}`);
  }
  assert.deepEqual(['added', 'modified'].map(kind => files.rule(`.editor-gutter .git-${kind}::before`).background), ['var(--success)', 'var(--warning)'], 'the gutter’s bars have the letters’ colours');
});

test('what a file view fills is another grey than the workbench’s page, and a task shows its box alone', () => {
  const markdown = readCss('src/features/files/markdown.css'), page = channels(paint(tokens['--bg-card'], tokens));
  for (const [css, name] of [[markdown, '.markdown-body pre'], [markdown, '.markdown-body th'], [files, '.editor-message'], [git, '.git-diff-note']])
    assert.ok(contrast(paint(css.rule(name).background, tokens), page) >= 1.08, name);
  assertRule(markdown, '.markdown-body li:has(> input[type="checkbox"])', { 'list-style': 'none' });
});
