const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const hunk = header => ({ header, oldStart: 1, newStart: 1, patch: `${header}\n`, lines: [{ type: '-', text: 'old' }, { type: '+', text: 'new' }] });
const diff = { text: true, binary: false, added: 2, removed: 2, patch: 'whole', hunks: [hunk('@@ -1 +1 @@'), hunk('@@ -9 +9 @@')] };

// Every button the view draws, its hunks' bars included, by class name.
function buttons(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) buttons(child, found); return found; }
  if (!node || typeof node !== 'object') return found;
  if (typeof node.type === 'function' && node.type.name === 'HunkView') return buttons(node.type(node.props), found);
  if (node.type === 'button') found.push(node.props.className);
  return buttons(node.props?.children, found);
}

async function view(t, mode) {
  const answer = Promise.resolve({ ok: true, value: diff });
  stubGlobals(t, { window: { agentrix: { gitDiff: () => answer } } });
  const icons = new Proxy({}, { get: () => () => null });
  const h = hookHarness('src/features/git/GitDiffView.tsx', { './i18n': { t: text => text }, '@phosphor-icons/react': icons });
  t.after(() => h.dispose());
  const props = { projectId: 'p', filePath: 'src/a.ts', mode, onClose() {}, onOpenFile() {}, onError() {}, onChanged() {} };
  h.render('GitDiffView', props);
  await answer;
  return buttons(h.render('GitDiffView', props).result);
}

test('a staged change offers no 还原, per hunk or for the whole file; the working tree keeps both', async t => {
  const staged = await view(t, 'staged');
  assert.equal(staged.filter(name => name.includes('git-revert')).length, 0, 'reversing a staged patch would rewrite the working tree');
  assert.equal(staged.filter(name => name.includes('git-keep')).length, 2, 'each staged hunk can still be unstaged');
  const worktree = await view(t, 'worktree');
  assert.equal(worktree.filter(name => name.includes('git-revert')).length, 3, 'two hunks and 全部还原');
});
