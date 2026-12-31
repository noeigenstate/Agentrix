const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { parseDiff } = require('../electron/project-git.cjs');

const HEAD = 'diff --git a/a.txt b/a.txt\nindex 1111111..2222222 100644\n--- a/a.txt\n+++ b/a.txt\n';
const patch = lines => lines.length ? HEAD + lines.map(line => `@@ -${line} +${line} @@\n-old\n+new\n`).join('') : '';

// The view over a small page: the buttons it draws, by step, and where the focus is ('page' once its holder is gone or disabled).
async function view(t, lines) {
  const repo = { lines, confirm: true, applied: true }, calls = [], turns = async () => { for (let turn = 0; turn < 30; turn++) await null; };
  const body = { name: 'page' }, page = { body, activeElement: body, hasFocus: () => false }, nodes = new Map();
  const put = name => { if (!nodes.has(name)) nodes.set(name, { name, focus() { page.activeElement = this; } }); return nodes.get(name); };
  stubGlobals(t, { document: page, window: { agentrix: {
    gitDiff: async () => { await repo.hold; return { ok: true, value: parseDiff({ repository: true, output: patch(repo.lines) }) }; },
    gitStatus: async () => ({ ok: true, value: { files: [], truncated: false } }),
    confirmGitRevert: async () => ({ ok: true, value: repo.confirm }),
    gitApply: async (_id, text) => { calls.push(text); if (repo.applied) repo.lines = repo.left; return { ok: true, value: { applied: repo.applied } }; },
  } } }, () => h.dispose());
  // As in a browser, a layout effect runs once the page holds what was drawn.
  let last, drawn = [];
  const useLayoutEffect = (run, [pending]) => { if (pending !== last) { last = pending; drawn.push(run); } };
  const load = rendererLoader(), h = hookHarness('src/features/git/GitDiffView.tsx', { './git-diff': load('src/features/git/git-diff.ts'),
    './git-status': load('src/features/git/git-status.ts'), './i18n': { t: text => text }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, { useLayoutEffect });
  let buttons = new Map(), section;
  const root = { querySelector(selector) {
    const [, step, state] = /^\[data-step="([^"]+)"\]:(focus|enabled)$/.exec(selector), props = buttons.get(step);
    return props && (state === 'focus' ? page.activeElement === put(step) : !props.disabled) ? put(step) : null;
  } };
  const draw = () => {
    const tree = elements(h.render('GitDiffView', { projectId: 'p', filePath: 'a.txt', mode: 'worktree', onClose() {}, onOpenFile() {}, onError() {}, onChanged() {} }).result);
    const all = tree.flatMap(node => node.type.name === 'HunkView' ? elements(node.type(node.props)) : [node]);
    buttons = new Map(all.filter(node => node.props['data-step']).map(node => [node.props['data-step'], node.props]));
    section = tree[0].props;
    for (const [ref, node] of [[tree[0].props.ref, root], [tree.find(node => node.props.title === 'a.txt').props.ref, put('head')]]) if (ref) ref.current = node;
    for (const step of buttons.keys()) put(step).closest = () => step.endsWith(':all') ? null : put(`block ${step.split(':')[1]}`);
    if (buttons.get(page.activeElement.name)?.disabled) page.activeElement = body;
    for (const run of drawn.splice(0)) run();
  };
  draw(); await turns(); draw();
  // Enter on a step's button; `during` is looked at while the step is on its way.
  const press = async (step, left, during = () => {}) => {
    repo.left = left; const held = Promise.withResolvers(); repo.hold = held.promise;
    put(step).focus(); buttons.get(step).onClick(); draw(); await turns(); draw(); during();
    held.resolve(); await turns(); draw();
    return page.activeElement.name;
  };
  return { repo, calls, press, put, page, buttons: () => buttons, section: () => section };
}

test('after a block is kept or reverted the focus is on the same button of the block in its place, else the one before, else the file’s head', async t => {
  const v = await view(t, [1, 9, 20, 30]);
  assert.equal(await v.press('keep:1', [1, 20, 30]), 'keep:1');
  assert.equal(await v.press('revert:2', [1, 20]), 'revert:1', 'the last one: the one before');
  assert.equal(await v.press('revert:0', [20]), 'revert:0');
  assert.equal(await v.press('keep:0', []), 'head');
});

test('while a step is on its way its block holds the focus and no button can be pressed', async t => {
  const v = await view(t, [1, 9]);
  await v.press('keep:1', [1], () => {
    assert.equal(v.page.activeElement.name, 'block 1');
    assert.ok([...v.buttons().values()].every(button => button.disabled));
  });
  assert.equal(v.calls.length, 1);
});

test('a refused or failed step gives its own button the focus back', async t => {
  const v = await view(t, [1, 9]);
  v.repo.confirm = false; assert.equal(await v.press('revert:1', [1]), 'revert:1');
  v.repo.applied = false; assert.equal(await v.press('keep:1', [1]), 'keep:1');
});

test('the whole file’s step leaves the focus on the file’s head, and a focus moved meanwhile stays where it went', async t => {
  const v = await view(t, [1, 9, 20]);
  assert.equal(await v.press('keep:1', [1, 20], () => v.put('elsewhere').focus()), 'elsewhere');
  assert.equal(await v.press('keep:all', []), 'head');
});

test('Enter held down presses no further button, and Space does not scroll while a step is on its way', async t => {
  const v = await view(t, [1, 9]), on = tag => ({ closest: wanted => wanted === tag ? {} : null });
  const taken = (key, target, repeat = false) => { let stopped = false; v.section().onKeyDown({ key, target, repeat, preventDefault() { stopped = true; } }); return stopped; };
  assert.deepEqual([taken('Enter', on('button')), taken('Enter', on('button'), true), taken(' ', on('div'))], [false, true, false]);
  await v.press('keep:0', [9], () => assert.deepEqual([taken(' ', on('div')), taken(' ', on('button')), taken('Tab', on('div'), true)], [true, false, false]));
});
