// The question before the app quits, or restarts for “Update now”, names how many messages wait. It is asked for no other reason than before.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { translate } = require('../electron/i18n.cjs');

const t = (text, values) => translate('zh', text, values), RUNNING = '运行中的任务会被结束。若要让任务继续，请最小化窗口或关闭到系统托盘。';
const KEPT = '2 条消息还没送达，会作为未发送留在对话里，下次打开可以取回或再发。', LOST = '2 条消息还没送达，也没能保存到磁盘，退出后会丢失。';

function quit({ live = 1, response = 1, waiting, close = () => true } = {}) {
  const f = { asked: [], released: 0, quits: 0, quitting: [] }, sessions = new Map(live ? [['p', { terminalId: 'p', status: 'running' }]] : []);
  f.guards = createCloseGuards({ app: { quit: () => { f.quits++; } }, t, sessions, findProject() {}, allowEditorClose: async () => true, setQuitting: value => f.quitting.push(value),
    getWindow: () => close() ? null : { isDestroyed: () => false, once(name, run) { if (name === 'close') f.veto = run; }, off() {},
      close: () => f.veto({ defaultPrevented: true }), webContents: { once() {}, off() {} } },
    dialog: { showMessageBox: async (_window, { detail }) => { f.asked.push(detail.split('\n')); return { response }; } },
    ...(waiting && { leaveWaiting: () => ({ ...waiting, release: () => { f.released++; } }) }) });
  return f;
}

test('the quit question names how many messages wait, and says so when they could not be saved', async () => {
  for (const [waiting, lines] of [[{ count: 2, saved: true }, [KEPT]], [{ count: 2, saved: false }, [LOST]], [{ count: 0, saved: true }, []], [undefined, []]]) {
    const f = quit({ waiting });
    assert.equal(await f.guards.requestQuit(), true);
    assert.deepEqual([f.asked, f.released, f.quits], [[[...lines, RUNNING]], 0, 1]);
  }
});

test('waiting messages alone ask nothing, and an app that stays has them as before', async () => {
  const silent = quit({ live: 0, waiting: { count: 2, saved: true } });
  assert.deepEqual([await silent.guards.requestQuit(), silent.asked, silent.quits], [true, [], 1]);
  for (const stays of [{ response: 0 }, { close: () => false }]) {
    const f = quit({ ...stays, waiting: { count: 2, saved: true } });
    assert.deepEqual([await f.guards.requestQuit(), f.released, f.quits], [false, 1, 0]);
  }
});

test('“Update now” names them in its question, asks nothing for them alone, and tells the hold that the owner asked', async () => {
  for (const live of [0, 1]) {
    const handlers = new Map(), asked = [], held = [];
    registerUpdatesIpc({ handle: (name, run) => handlers.set(name, run), updateManager: { assertCanInstall() {}, install: async ready => { ready(); } },
      getWindow() {}, t, allowEditorClose: async () => true,
      liveTerminalCount: () => live, waitingCount: () => 2, holdTurns: options => { held.push(options); return () => {}; },
      dialog: { showMessageBox: async (_window, { detail }) => { asked.push(detail.split('\n')[0]); return { response: 1 }; } } });
    assert.equal(await handlers.get('updates:install')(), true);
    assert.deepEqual([asked, held], [live ? [KEPT] : [], [{ asked: true }]]);
  }
});
