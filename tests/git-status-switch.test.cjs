const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const status = branch => ({ ok: true, value: { repository: true, branch, files: [] } });
const settled = async () => { for (let turn = 0; turn < 10; turn++) await null; };

function fixture(t) {
  const asked = [];
  stubGlobals(t, { window: { agentrix: { gitStatus: projectId => new Promise(resolve => asked.push({ projectId, resolve })) } } }, () => harness.dispose());
  const harness = hookHarness('src/features/git/useGitStatus.ts');
  return { asked, draw: (projectId, revision = 0, enabled = true) => harness.render('useGitStatus', projectId, enabled, revision) };
}

test('opening asks for the status once, and each new revision once more', async t => {
  const { asked, draw } = fixture(t);
  draw('a');
  asked[0].resolve(status('main')); await settled();
  assert.equal(draw('a').result.status.branch, 'main');
  assert.equal(asked.length, 1);
  draw('a', 1); asked[1].resolve(status('next')); await settled();
  assert.equal(draw('a', 1).result.status.branch, 'next');
  assert.equal(asked.length, 2);
});

test('a switched project never shows the last one’s status or error, and an answer that comes late changes nothing', async t => {
  const { asked, draw } = fixture(t);
  draw('a'); asked[0].resolve(status('of-a')); await settled();
  draw('a', 1);
  const { result, renders } = draw('b', 2);
  assert.deepEqual(renders.map(render => render.status), renders.map(() => null), 'not in any render, the first included');
  assert.equal(result.loading, true);
  assert.deepEqual(asked.map(ask => ask.projectId), ['a', 'a', 'b']);
  asked[1].resolve(status('late-a')); await settled();
  assert.deepEqual([draw('b', 2).result.status, draw('b', 2).result.loading], [null, true]);
  asked[2].resolve(status('of-b')); await settled();
  assert.equal(draw('b', 2).result.status.branch, 'of-b');
  draw('c', 2); asked[3].resolve({ ok: false, error: 'broken' }); await settled();
  assert.equal(draw('c', 2).result.error, 'broken');
  assert.ok(draw('d', 2).renders.every(render => render.error === ''));
  assert.equal(draw('d', 2, false).result.loading, false, 'a read given up leaves no spinner');
});

// The Git panel, its history pages (40 commits each, three of them) answered by hand.
function historyPanel(t) {
  const asked = [], jsx = require('react/jsx-runtime'), drawn = make => (type, props, key) => typeof type === 'function' ? type(props) : make(type, props, key);
  stubGlobals(t, { window: { agentrix: { gitHistory: (_id, offset) => new Promise((resolve, reject) => asked.push({ offset, resolve, reject })) } } }, () => harness.dispose());
  const harness = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: drawn(jsx.jsx), jsxs: drawn(jsx.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: (_, name) => () => name === 'SpinnerGap' ? jsx.jsx('i', { className: 'turning' }) : null }),
    './git-status': rendererLoader()('src/features/git/git-status.ts'), './i18n': { currentLanguage: () => 'zh', t: text => text } });
  let props = { projectId: 'p', status: { repository: true, branch: 'main', head: 'h', ahead: null, total: 0, files: [] }, error: '', loading: false, revision: 0 };
  const draw = patch => elements(harness.render('GitPanel', props = { ...props, ...patch }).result);
  const commit = offset => ({ hash: String(offset).padStart(40, '0'), parents: [], subject: `from ${offset}`, refs: '', author: 'a', date: '2026-01-05T00:00:00Z' });
  return {
    asked, draw, offsets: () => asked.map(ask => ask.offset),
    async answer(at) { const { offset, resolve } = asked[at]; resolve({ ok: true, value: { commits: [commit(offset)], nextOffset: offset < 80 ? offset + 40 : null } }); await settled(); draw(); },
    // The commits on screen and whether a read is shown as on its way.
    shown() { const nodes = draw(); return [nodes.find(node => node.type === 'strong' && /^from/.test(node.props.title))?.props.title, nodes.some(node => node.props.className === 'turning')]; },
    async turn(label) { draw().find(node => node.type === 'button' && node.props.children === label).props.onClick(); draw(); await settled(); },
  };
}

test('the next history page is read ahead, so turning to it, and back, shows it at once', async t => {
  const h = historyPanel(t);
  h.draw(); await h.answer(0);
  assert.deepEqual(h.offsets(), [0, 40]);
  await h.answer(1); await h.turn('下一页');
  assert.deepEqual([h.shown(), h.offsets()], [['from 40', false], [0, 40, 80]]);
  await h.turn('上一页');
  assert.deepEqual([h.shown(), h.asked.length], [['from 0', false], 3], 'a page read before is not asked for again');
});

test('turned to before it is in, a history page leaves the last one on screen, marked as reading, and is asked for once', async t => {
  const h = historyPanel(t);
  h.draw(); await h.answer(0); await h.turn('下一页');
  assert.deepEqual([h.shown(), h.offsets()], [['from 0', true], [0, 40]]);
  await h.answer(1);
  assert.deepEqual(h.shown(), ['from 40', false]);
});

test('a refresh reads the history again behind the page shown; a page that failed ahead is asked for again', async t => {
  const h = historyPanel(t);
  h.draw(); await h.answer(0); await h.answer(1);
  h.draw({ revision: 1 });
  assert.deepEqual([h.shown(), h.offsets()], [['from 0', true], [0, 40, 0]]);
  await h.answer(2);
  assert.deepEqual([h.shown(), h.offsets()], [['from 0', false], [0, 40, 0, 40]], 'nothing read before the refresh is kept');
  h.asked[3].reject(new Error('timeout')); await settled(); await h.turn('下一页');
  assert.deepEqual([h.shown(), h.offsets().slice(4)], [['from 0', true], [40]]);
});

test('a Git panel behind another tab reads nothing ahead until it shows', async t => {
  const h = historyPanel(t);
  h.draw({ hidden: true }); await h.answer(0);
  assert.deepEqual(h.offsets(), [0]);
  h.draw({ hidden: false });
  assert.deepEqual(h.offsets(), [0, 40]);
});
