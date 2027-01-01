// The ways into the column of the project on screen: a changed file and the Git tab (src/features/files/column-ways.ts).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { explorerView } = require('./helpers/explorer-view.cjs');
const { changeMode, offerWays, showChange, showGit } = require('../src/features/files/column-ways.ts');

const file = (path, more) => ({ path, index: '.', worktree: '.', untracked: false, conflict: false, ...more });

test('a changed file opens as its row in the Git tab does, and one without changes as the file', () => {
  const files = [file('a', { worktree: 'M', index: 'M' }), file('b', { index: 'A' }), file('c', { untracked: true }), file('d', { conflict: true, worktree: 'U' })];
  assert.deepEqual(['a', 'b', 'c', 'd', 'gone'].map(path => changeMode({ files }, path)), ['worktree', 'staged', 'untracked', 'file', 'file']);
  assert.equal(changeMode(null, 'a'), 'file', 'not read yet');
});

test('only the sidebar on screen takes them, and one taken back takes none', () => {
  const taken = [], ways = name => ({ change: path => taken.push([name, path]), git: () => taken.push([name]) });
  const first = offerWays('p', ways('old')), second = offerWays('p', ways('new'));
  first(); showChange('p', 'a'); showGit('p'); showChange('q', 'a');
  second(); second(); showChange('p', 'b'); showGit('p');
  assert.deepEqual(taken, [['new', 'a'], ['new']]);
});

test('the open sidebar shows its Git tab and opens the file by the newest way given', t => {
  const { render } = explorerView(t), opened = [], draw = name => render({ onSelectFile: path => opened.push([name, path]) });
  draw('first'); draw('second');
  showGit('p'); assert.equal(draw('second').find(node => node.props['aria-label'] === 'Git 历史').props['aria-pressed'], true);
  showChange('p', 'src/a.ts'); assert.deepEqual(opened, [['second', 'src/a.ts']]);
  const focused = [], tab = draw('second').find(node => node.props['aria-label'] === 'Git 历史');
  (tab.props.ref ?? tab.ref).current = { focus: () => focused.push('git') };
  showGit('p'); assert.deepEqual(focused, ['git'], 'the button that asked is hidden with its tab');
});
