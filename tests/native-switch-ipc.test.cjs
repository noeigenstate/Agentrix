const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async check => { for (let i = 0; i < 100; i++) { if (check()) return; await tick(); } throw new Error('switch did not settle'); };
async function fixture(t, delayedReceipt = false) {
  let release, bridge, preparing = false;
  const pending = new Promise(resolve => { release = resolve; });
  let releaseReceipt;
  const receipt = new Promise(resolve => { releaseReceipt = resolve; });
  const source = { identity: {}, path: 'terminal', spec: { owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'main-runtime', providerSessionId: 'same-provider', agent: 'claude' } };
  const claude = { facts: () => [], usage: { summary: () => ({}) }, create(spec, emit) {
    const stream = createEventStream(spec, emit);
    return { resume() { stream.provider('same-provider'); stream.publish('session.state', { state: 'idle', reason: null }); },
      async prepareResume() { preparing = true; await pending; }, snapshot: () => ({ ...stream.snapshot(), state: 'idle' }), close() {} };
  } };
  const settings = { get: () => ({ claudePath: 'api-only' }) };
  const router = createRouter({ claude, settings, terminalSessions: () => [source], observeTerminal: () => ({ state: 'idle', background: { known: false, count: null } }),
    resolveSpec() {}, activateNative() {}, emit() {} }); t.after(() => { release(); return router.close(); });
  const handlers = new Map(); registerIpc({ handle: (name, fn) => handlers.set(name, fn), router, settings, claude });
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld(_name, value) { bridge = value.nativeSession; } }, ipcRenderer: { invoke: async (channel, ...args) => {
      try {
        const value = await handlers.get(channel)(...args);
        if (delayedReceipt && args[3]?.handoff?.draft.version === 1) await receipt;
        return { ok: true, value };
      } catch (error) { return { ok: false, error: error.message }; }
    } },
  });
  router.reconcile(); await tick();
  const choice = router.switchState('t');
  const answer = await bridge.answer('t', 't', choice.requestId, { switch: { changeId: choice.changeId, requestId: choice.requestId, action: 'now' } });
  assert.equal(answer.ok, true); assert.equal(answer.value.accepted, true); await tick();
  const offer = (version, text) => bridge.answer('t', 't', `handoff-${choice.changeId}`, { handoff: { changeId: choice.changeId,
    draft: { version, text, images: [], undelivered: [] } } });
  return { bridge, router, choice, offer, release, releaseReceipt, preparing: () => preparing };
}
