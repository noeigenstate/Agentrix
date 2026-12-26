// What a block added to a reply costs: Chromium asks every :has() standing on a box around it again, and where one of those rules reaches down the page, the style
// of every message is weighed again. With a long conversation that was most of the window's work while a reply was written. The boxes carry classes instead.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// Everything a conversation stands in, from the page down to the box its messages are put in
// (App.tsx, ProjectPanel.tsx, ProjectTerminals.tsx, NativeSessionView.tsx, LeadStart.tsx).
const HOLDERS = ['html', ':root', 'body', '#root', '.app-shell', '.focus-mode', '.workspace-layout', '.main-workspace', '.grid-area', '.agentrix', '.project-slot',
  '.project-panel', '.panel-terminal-area', '.terminal-grid', '.terminal-slot', '.terminal-split', '.terminal-split-body', '.reading-view', '.reading-scroll-area',
  '.reading-scroll', '.reading-content', '.conversation-feed'];
// Asked only while a notice stands, of a page that holds the team dialog.
const LEFT = ['src/features/agents/seats-dialog.css: body:has(.seats-overlay) .notice-toast'];

const PARTS = /::?([\w-]+)\(|\)|(\[[^\]]*\]|:root|[.#]?[\w-]+)|::?[\w-]+|\s*[\s>+~,]\s*/g;
// For each :has(): the names on the compound it stands on, and on each compound around it when it stands in an :is(), :where() or :not().
function carriers(selector) {
  const found = [], stack = [{ on: [] }];
  let skipped = 0;
  for (const [part, pseudo, name] of selector.matchAll(PARTS)) {
    const frame = stack.at(-1);
    if (skipped) skipped += pseudo ? 1 : part === ')' ? -1 : 0;
    else if (pseudo === 'has') { found.push(stack.map(({ on }) => on)); stack.forEach(each => { each.held = true; }); skipped = 1; }
    else if (['is', 'where', 'not'].includes(pseudo)) stack.push({ on: [], all: [], pseudo, held: false });
    else if (pseudo) skipped = 1;
    else if (part === ')') { stack.pop(); if (frame.pseudo !== 'not' && !frame.held) stack.at(-1).on.push(...frame.all); }
    else if (name) { frame.on.push(name); frame.all?.push(name); }
    else if (/[\s>+~,]/.test(part)) frame.on = [];
  }
  return found;
}
// One that names nothing is tried on every box, those around the conversation too.
const onHolder = selector => carriers(selector).some(chain => !chain.flat().length || chain.flat().some(name => HOLDERS.includes(name)));

test('the guard finds a :has() on a box around the conversation, also inside :not() and :is(), and leaves the others', () => {
  const held = ['body:has(.x) .y', '.app-shell.a:has(.b:hover) .c', '.workspace-layout:not(:has(> .x))', '.a:not(.b) .project-panel:not(.c):has(.d) .e',
    ':is(.x, .reading-scroll:has(.y)) + .z', ':has(.x) .y', ':root[data-a]:has(.x)', ':is(.a, .app-shell):has(.x)'];
  const free = ['.a code::highlight(b)', '.titlebar:is(:hover, :has(:focus-visible))', '.app-shell .row:has(> a)', '.project-panel > .panel-header:not(:has(button:active))',
    '.x:has(.reading-view)', 'li:has(> input)', '.app-shell .y > :is(p:not(:has(> .x)), :is(ul, ol):not(:has(table)))',
    ':is(.app-shell.a, .titlebar:has(.b) ~ .workspace-layout) .c', '.terminal-split-tools:has(:focus-visible)'];
  assert.deepEqual([...held, ...free].filter(onHolder), held);
});

test('no style sheet puts :has() on a box around the conversation', () => {
  const root = path.join(__dirname, '..');
  const sheets = fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter(name => name.endsWith('.css')).map(name => `src/${name.replaceAll('\\', '/')}`);
  assert.ok(sheets.includes('src/features/workspace/workspace.css'));
  const found = sheets.flatMap(file => readCss(file).blocks.flatMap(({ selectors }) => selectors)
    .filter(selector => !selector.startsWith('@') && onHolder(selector)).map(selector => `${file}: ${selector.replace(/\s+/g, ' ')}`));
  assert.deepEqual([...new Set(found)], LEFT);
});

// The card over fakes: its classes with these panes, and `known` native sessions.
function card(t, terminals, known = [], focused = true) {
  const none = () => null, all = new Map(known.map(id => [id, {}]));
  stubGlobals(t, { window: { agentrix: {} }, document: { addEventListener: none, removeEventListener: none } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => none }), './native-store.ts': { useNativeValue: select => select(all), nativeShown: entry => !!entry, nativeTells: () => false },
    './ProjectTerminals': { ProjectTerminals: none }, './active-terminal': { useActiveTerminal: none }, './ActivityPane': { ActivityPane: none }, './SubagentChip': { SubagentChip: none },
    './voice-input': { useVoice: () => null }, './i18n': { t: text => text }, './time': {}, './shortcuts': { shortcut: none }, './ProjectImageDialog': {}, './IconButton': { IconButton: none },
  });
  t.after(() => view.dispose());
  const project = { id: 'p', name: 'P', path: '/p', kind: 'local', status: 'shell', terminals, lastCompletedAt: null };
  return view.render('ProjectPanel', { project, index: 0, hidden: false, focused, activityOpen: true, onFocus: none }).result.props.className.split(/\s+/);
}

test('the card says whether a conversation shows in it: a pane without a terminal, but the owner’s own only with a session', t => {
  const reads = (terminals, ...how) => card(t, terminals, ...how).includes('has-reading');
  assert.equal(reads([{ id: 'a', status: 'stopped' }]), true, 'the start of one');
  assert.equal(reads([{ id: 'a', status: 'stopped' }], [], false), true, 'under an open file it keeps its place');
  assert.equal(reads([{ id: 'a', status: 'shell', sessionId: 's' }]), false, 'a terminal');
  assert.equal(reads([{ id: 'a', status: 'stopped', ownerShell: true }]), false, 'the owner’s own, not opened');
  assert.equal(reads([{ id: 'a', status: 'stopped', ownerShell: true }], ['a']), true);
  assert.equal(reads([{ id: 'a', status: 'shell', sessionId: 's' }, { id: 'b', status: 'stopped' }]), true, 'beside a terminal');
});

test('the classes carry what the :has() rules did', () => {
  const workspace = readCss('src/features/workspace/workspace.css'), bench = readCss('src/shared/styles/workbench.css'), side = '.app-shell.has-sidebar .project-panel';
  assertRule(workspace, `${side} .panel-header :is(.panel-index, .panel-name)`, { display: 'none' });
  assertRule(workspace, `${side}.has-reading:not(.has-activity) .panel-terminal-area`, { 'margin-top': 'calc(-1 * var(--pane-top))' });
  assertRule(workspace, '.project-panel.has-menu', { 'z-index': '20' });
  assertRule(workspace, '.project-slot > .project-panel[data-focus-flight]', { position: 'fixed', 'z-index': '50' });
  assertRule(bench, ':is(.app-shell.has-sidebar, .frame-warmup) > .workspace-layout::before', { 'box-shadow': 'var(--lift)' });
  assertRule(readCss('src/features/resources/system-load-notice.css'), '.system-load-notice:has(~ .notice-toast, ~ .settings-dialog > .notice-toast)', { visibility: 'hidden' });
  // That last one asks only what comes after the notice.
  const app = fs.readFileSync(path.join(__dirname, '../src/App.tsx'), 'utf8'), at = part => app.lastIndexOf(part);
  for (const later of ['{filePopup}', '{seatsHost}', '{!settingsOpen && errorToast}', '<SettingsDialog notice={errorToast}']) assert.ok(at(later) > at('{loadNotice}'), later);
});
