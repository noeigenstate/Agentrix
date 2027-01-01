// Small faults found by a review of the screens at 1024, 1440 and 2560 px.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { isCache, isQuiet } = require('../src/features/files/entry-noise.ts');

test('a narrow table has less space beside its words, so four columns fit a 1024 px window', () => {
  const reading = readCss('src/features/reading/reading.css'), cells = '.reading-markdown :is(th, td)';
  assertRule(reading, cells, { padding: 'var(--space-2) var(--space-3)', 'min-width': 'calc(8em + 24px)' });
  assert.deepEqual(reading.rule(cells, '@container (max-width: 640px)'), { 'min-width': 'calc(8em + 16px)', 'padding-inline': 'var(--space-2)' });
});

test('the side column is 344 px wide from 1440 px of window up and 300 px in every narrower one', () => {
  const files = readCss('src/features/files/files.css'), widths = files.blocks.filter(({ selector, properties }) => selector === '.focus-sidebar' && properties.width);
  assertRule(files, '.focus-sidebar', { flex: 'none' });
  assert.deepEqual(widths.map(({ context, properties }) => [context, properties.width]), [[[], '344px'], [['@media (width < 1440px)'], '300px']]);
});

test('a note under a call wraps, and one line of it is as high as before', () => {
  const pane = readCss('src/features/agents/activity-pane.css');
  assertRule(pane, '.activity-call-rows li.activity-call-note', { height: 'auto', padding: 'var(--space-1) 0' });
  assertRule(pane, '.activity-call-rows li.activity-call-note p', { 'line-height': '16px', 'white-space': 'normal', 'overflow-wrap': 'anywhere' });
});

test('the number on the selected team tab reads at 4.5:1 or more', () => {
  const theme = readCss('src/shared/styles/themes.css'), value = name => theme.declarations.find(({ property }) => property === name).value;
  const light = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
    .reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
  const ink = readCss('src/features/agents/seats-dialog.css').rule('.seats-tabs [aria-selected="true"] > .seats-tab-count')?.color;
  assert.equal(ink, 'var(--text-2)');
  assert.ok((light(value('--text-2')) + .05) / (light(value('--bg-selected')) + .05) >= 4.5);
});

test('.git is dimmed as folder or file, and stays when caches are hidden', () => {
  for (const kind of ['directory', 'file']) {
    assert.equal(isQuiet({ name: '.git', kind }), true);
    assert.equal(isCache({ name: '.git', kind }), false);
  }
  assert.equal(isQuiet({ name: '.github', kind: 'directory' }), false);
  assert.equal(isQuiet({ name: '.gitignore', kind: 'file' }), false);
});
