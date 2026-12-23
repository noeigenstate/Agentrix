const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss } = require('./helpers/css-rules.cjs');

const css = readCss('src/features/reading/reading.css'), SCOPE = '@scope (.reading-assistant) to (.file-cards)';
const own = css.blocks.filter(({ context }) => context[0] === SCOPE), rule = selector => css.rule(selector, SCOPE);
const scaled = size => `calc(${size} * var(--reading-text))`;

test('a reply’s words are at most 52 Chinese characters wide on 24px lines; code, tables, formulas and drawings keep the whole column', () => {
  const words = '.reading-markdown > :is(p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote)';
  assert.deepEqual([rule(words)['max-width'], rule(words)['box-sizing']], [scaled('52 * var(--fs-body)'), 'border-box'], 'a callout’s padding is inside its measure');
  const narrowed = own.filter(({ properties }) => properties['max-width']).flatMap(({ selectors }) => selectors);
  assert.deepEqual(narrowed, [words, '.reading-plain', '.reading-owner-ask']);
  assert.deepEqual([rule('.reading-markdown')['--lh-body'], rule('.reading-markdown')['line-height']], ['var(--reading-line, 24px)', scaled('var(--lh-body)')]);
  const lines = ['.reading-view', '.focus-mode .reading-view'].map(view => css.rule(view)['--reading-line']);
  assert.deepEqual(lines, ['22px', '24px'], 'a card’s 13px words stand on closer lines than an expanded project’s 14px ones');
  assert.equal(css.rule('.reading-view')['--reading-max'], 'clamp(800px, 84%, 1200px)', 'the column itself is as wide as before');
});

test('a section of a reply stands 32px under what is before it and 8px over its words, less than a new round; a name in the words is 12px', () => {
  assert.equal(rule('.reading-markdown :is(h1, h2)').margin, 'var(--space-8) 0 var(--space-2)');
  assert.equal(css.rule('.reading-step.is-user:not(:first-child)')['margin-top'], 'var(--space-6)');
  assert.equal(css.rule('.reading-content').gap, '16px');
  assert.equal(rule('.reading-markdown :not(pre) > code:not(:where(h1, .reading-lead) *)')['font-size'], scaled('var(--fs-meta)'));
});

test('Markdown elsewhere keeps its own lines, gaps and sizes: your messages, a role’s report, a member’s window and a file’s card', () => {
  assert.equal(css.rule('.reading-markdown')['line-height'], undefined);
  assert.equal(css.rule('.reading-markdown h2').margin, 'var(--space-6) 0 var(--space-2)');
  assert.match(css.rule('.reading-markdown :not(pre) > code').font, / \.9em /);
  const read = file => fs.readFileSync(path.join(__dirname, '../src/features', file), 'utf8');
  for (const file of ['room/RoomReport.tsx', 'room/RoomTalk.tsx', 'room/RoomLive.tsx', 'agents/MemberWindow.tsx', 'reading/PendingPromptEntries.tsx']) {
    assert.doesNotMatch(read(file), /reading-assistant/, file);
  }
  assert.match(read('reading/FileCards.tsx'), /className=\{compact \? 'file-cards is-compact' : 'file-cards'\}/, 'a file’s preview stands inside the scope’s limit');
});
