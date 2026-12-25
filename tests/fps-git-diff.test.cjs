// The changes view costs no frames for a fade nobody asked for: the pointer crosses hunk after hunk while a diff is scrolled or read.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const git = readCss('src/features/git/git.css');

test('the buttons of a hunk take and lose their ground at once as the pointer enters and leaves it', () => {
  const { transition } = git.rule(':is(.git-hunk-action, .git-history-pages button)');
  assert.deepEqual(transition.split(', ').map(part => part.split(' ')[0]), ['background-color', 'color', 'scale'], 'the three times below are for these');
  assertRule(git, '.git-hunk .git-hunk-action', { 'transition-duration': '0s, 0s, var(--press-ms)' });
});

test('the pointer in a hunk still brings its buttons forward, and a press still answers', () => {
  assertRule(git, '.git-hunk:is(:hover, :focus-within) .git-hunk-action', { background: 'var(--bg-card)', color: 'var(--text-1)' });
  assertRule(git, ':is(.git-hunk-action, .git-history-pages button):active:not(:disabled)', { scale: '.97', 'transition-duration': '0s' });
});

test('the words that changed inside a line keep their marks', () => {
  const { wordMarks } = require('../src/features/git/word-marks.ts');
  const marks = wordMarks([{ type: '-', text: 'const size = 1;' }, { type: '+', text: 'const size = 2;' }], 2);
  assert.deepEqual([...marks], [[0, [[13, 14]]], [1, [[13, 14]]]]);
  for (const kind of ['removed', 'added']) assert.ok(git.rule(`.git-line-${kind} .git-word`).background, kind);
});
