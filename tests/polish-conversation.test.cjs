const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// What Markdown.tsx imports and marking a table never uses.
const purifier = { addHook() {}, setConfig() {}, sanitize: html => html };
const markdown = Object.fromEntries(['dompurify', './markdown-escape', './PathText', './reading-paths', './owner-mention.ts', './code-paint.ts', './markdown-diagram.ts', './reply-lead.ts',
  './useLongMarkdown', './i18n'].map(name => [name, { DOCUMENTS: {}, replyPainter: () => ({}), __esModule: true, default: () => purifier }]));

const reading = readCss('src/features/reading/reading.css'), flow = readCss('src/features/reading/reading-flow.css');

test('of short columns alone the longest wraps before the table scrolls; beside a long one, or with nothing long enough, every short one stays whole', t => {
  stubGlobals(t, { window: {}, document: {}, MutationObserver: class { observe() {} } });
  const { markTables } = rendererLoader(markdown)('src/features/reading/Markdown.tsx');
  const kept = rows => {
    const made = rows.map((words, index) => {
      const row = { closest: () => row };
      row.cells = words.map(text => ({ tagName: index ? 'TD' : 'TH', textContent: text, childNodes: [], names: [], closest: () => row }));
      for (const cell of row.cells) cell.classList = { add: name => cell.names.push(name) };
      return row;
    });
    const table = { rows: made, querySelectorAll: () => [], lastElementChild: null };
    markTables({ querySelectorAll: () => [table], lastElementChild: table });
    return made[0].cells.map(cell => cell.names.includes('is-short'));
  };
  assert.deepEqual(kept([['文件', '说明'], ['a.ts', '写入前先核对一次数据']]), [true, false]);
  assert.deepEqual(kept([['文件', '说明'], ['a.ts', '先核对']]), [true, true]);
  assert.deepEqual(kept([['文件', '状态', '说明'], ['a.ts', '写入前先核对一次数据', '这一列的话比十二个字长得多，会自己换行']]), [true, true, false]);
  assert.deepEqual(kept([['文件', '日期'], ['a.ts', '2026-11-04 12:30']]), [true, true], 'a date is no phrase to break');
});

test('a small card gives its width to the words: 14px at each side, its scrollbar 4px off the edge', () => {
  assert.deepEqual(reading.rule('.reading-view', '@container (max-width: 320px)'), { '--reading-left': 'var(--space-2)', '--reading-right': 'var(--space-2)' });
  assertRule(reading, '.reading-scroll', { margin: '0 var(--reading-rim)' });
  assert.equal(reading.rule('.focus-mode .reading-view')['--reading-rim'], '0px');
});

// Such a selector is weighed again for every block a reply grows by.
test('what a growing reply adds is matched by classes the components set', () => {
  assertRule(flow, '.reading-step.is-user::before', { display: 'none' });
  assertRule(reading, '.reading-markdown ul > li.is-task::before', { display: 'none' });
  for (const file of ['reading/reading-flow.css', 'reading/result-card.css', 'room/room-report.css', 'native-session/native-panel.css'])
    assert.doesNotMatch(fs.readFileSync(`src/features/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''), /:has\(/, file);
});

test('the working line’s time stands after a quiet dot, which is not read out', () => {
  assertRule(reading, '.reading-status.is-working > span + small', { 'margin-left': '-4px' });
  assertRule(reading, '.reading-status.is-working > span + small::before', { content: "'· ' / ''" });
});
