const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');

test('an open question or permission request is published while it holds the round, and the card waits for the owner', async t => {
  const { projectState } = await import('../src/shared/project-state.ts');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-question-card-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(folder, 'workspace.json')), { project } = store.add(folder);
  const session = { cliActive: true, status: 'codex', agent: 'claude', codexActivity: 'working', nativeStructured: true, actions: new ActionLog(), promptQueue: new PromptQueue() };
  const { publicState } = createPublicState({ store, app: { getVersion: () => 'test' }, sessions: new Map([[project.id, session]]),
    startupErrors: new Map(), t: value => value, localShell: () => ({ kind: 'bash' }), dispatchedOnly: calls => calls, getBranch: () => '' });
  const at = patch => {
    Object.assign(session, patch);
    const view = publicState().projects[0];
    return [view.terminals[0].needsInput, projectState(view).kind];
  };
  assert.deepEqual(at({ nativeState: 'running' }), [null, 'working']);
  assert.deepEqual(at({ nativeState: 'waiting' }), ['', 'decide']);
  assert.deepEqual(at({ nativeState: 'running' }), [null, 'working'], 'an answer takes it back');
  assert.equal(at({ nativeState: 'waiting', cliActive: false, status: 'exited' })[0], null, 'an ended conversation asks nothing');
});
