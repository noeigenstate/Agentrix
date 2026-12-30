// The labels in the Git panel's history follow a fetch, a push and a new tag, with the page and the open commit kept.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always',
  '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-C', cwd, ...args], { env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const refs = async dir => (await new ProjectGit().read({ id: 'p', kind: 'local', path: dir }, 'status')).refs;
const settled = async () => { for (let turn = 0; turn < 20; turn++) await null; };

test('the status marks every ref added, moved or removed, in a worktree and a submodule too, and nothing else', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-refs-')), [dir, tree, root] = ['repo', 'tree', 'root'].map(name => path.join(base, name));
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const folder of [dir, root]) { fs.mkdirSync(folder); git(folder, 'init', '-q', '-b', 'main'); git(folder, 'commit', '-q', '--allow-empty', '-m', 'one'); }
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'two'); git(dir, 'worktree', 'add', '-q', '-b', 'side', tree);
  git(root, 'submodule', '--quiet', 'add', dir, 'sub');
  const sub = path.join(root, 'sub');
  for (const [at, ...step] of [[dir, 'tag', 'v1'], [dir, 'branch', 'deep/er/name'], [dir, 'branch', '-f', 'deep/er/name', 'HEAD~1'], [dir, 'pack-refs', '--all'],
    [dir, 'tag', '-d', 'v1'], [tree, 'tag', 'v2'], [sub, 'tag', 'v3']]) {
    const before = await refs(at);
    assert.match(before, /^[a-f\d]+$/);
    fs.writeFileSync(path.join(at, 'note.txt'), step.join(' '));
    assert.equal(await refs(at), before, 'a changed file is no changed ref');
    git(at, ...step);
    assert.notEqual(await refs(at), before, step.join(' '));
  }
  assert.equal(await refs(tree), await refs(dir), 'a worktree shares its repository’s refs');
});

test('a poll that finds only another mark, or an end to a merge, is not taken for the same status', async t => {
  let value = { repository: true, files: [], refs: 'a', underWay: 'merge' };
  stubGlobals(t, { window: { agentrix: { gitStatus: async () => ({ ok: true, value }) } } }, () => hook.dispose());
  const hook = hookHarness('src/features/git/useGitStatus.ts'), draw = revision => hook.render('useGitStatus', 'p', true, revision).result.status;
  const read = async revision => { draw(revision); await settled(); return draw(revision); };
  await read(0);
  value = { ...value, refs: 'b' }; assert.equal((await read(1)).refs, 'b');
  value = { ...value, underWay: null }; assert.equal((await read(2)).underWay, null);
});

// The panel on the second page of its history with that page's commit open. fail: the reads after that do not succeed.
async function openPanel(t) {
  const asked = [], state = { fail: false, refs: '' }, jsx = require('react/jsx-runtime');
  const drawn = make => (type, props, key) => typeof type === 'function' && type.name !== 'CommitDetails' ? type(props) : make(type, props, key);
  const commit = offset => ({ hash: String(offset).padStart(40, '0'), parents: [], subject: `from ${offset}`, refs: state.refs, author: 'a', date: '2026-01-05T00:00:00Z' });
  stubGlobals(t, { window: { agentrix: { gitHistory: async (_id, offset) => {
    asked.push(offset);
    return state.fail ? { ok: false, error: 'busy' } : { ok: true, value: { commits: [commit(offset)], nextOffset: offset ? null : 40 } };
  } } } }, () => panel.dispose());
  const panel = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './git-status': rendererLoader()('src/features/git/git-status.ts'),
    './i18n': { currentLanguage: () => 'zh', t: text => text } });
  let status = { repository: true, branch: 'main', head: 'h', upstream: null, ahead: null, behind: null, refs: 'a', total: 0, files: [] };
  const draw = () => elements(panel.render('GitPanel', { projectId: 'p', status, error: '', loading: false, revision: 0 }).result);
  const poll = async patch => { asked.length = 0; status = { ...status, ...patch }; for (let turn = 0; turn < 3; turn++) { draw(); await settled(); } return [...asked]; };
  const shown = () => { const nodes = draw(), of = name => nodes.find(node => node.props.className === name)?.props.children;
    return { open: nodes.find(node => node.type?.name === 'CommitDetails')?.props.commit.subject, refs: of('git-refs'), error: of('git-error') }; };
  await poll({});
  draw().find(node => node.type === 'button' && node.props.children === '下一页').props.onClick(); await poll({});
  draw().find(node => node.props.className === 'git-commit-row').props.onClick();
  return { state, poll, shown };
}

test('the open page is read again once when upstream, ahead, behind or the refs change, and its commit stays open', async t => {
  const { state, poll, shown } = await openPanel(t);
  assert.deepEqual(await poll({ files: [], total: 1 }), [], 'a changed file asks for no history');
  for (const patch of [{ upstream: 'origin/main', ahead: 1, behind: 0 }, { ahead: 0 }, { behind: 2 }, { refs: 'b' }]) {
    state.refs = JSON.stringify(patch);
    assert.deepEqual(await poll(patch), [40], state.refs);
    assert.deepEqual(shown(), { open: 'from 40', refs: state.refs, error: undefined });
  }
});

test('a page that cannot be read again stays on screen with the failure beside it, until a read succeeds', async t => {
  const { state, poll, shown } = await openPanel(t);
  state.fail = true; await poll({ refs: 'b' });
  assert.deepEqual([shown().open, shown().error], ['from 40', 'busy']);
  state.fail = false; await poll({ refs: 'c' });
  assert.deepEqual([shown().open, shown().error], ['from 40', undefined]);
});
