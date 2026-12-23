const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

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
