// A notice is put into words where it is shown, in the language of that moment, also one kept from before the language changed; and the notice on the
// roles' account names who starts them, in that one's conversation alone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const en = require('../electron/locales/en.json');

const UNSURE = '上次投递中断，无法确认是否送达。', ONE_LEAD = '角色现在和总指挥使用同一账号和权限运行，可以联网；提交和推送仍由总指挥负责。';
const MANAGER = '角色现在和工程经理使用同一账号和权限运行，可以联网；提交和推送仍由工程经理负责。';

function page(t) {
  stubGlobals(t, { document: { documentElement: { lang: '' } } });
  const load = rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Markdown': { Markdown: ({ text }) => text } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  return { load, speak: load('src/shared/i18n.ts').applyLanguage };
}

test('why a message is unsent reads in the language of the moment, whichever it was kept in', t => {
  const { load, speak } = page(t), { keptReason, returnedWords, refusalReason } = load('src/features/native-session/native-words.ts');
  const said = kept => ['zh', 'en', 'zh'].map(language => { speak(language); return returnedWords(kept, 'Codex'); });
  for (const kept of [UNSURE, en[UNSURE]]) assert.deepEqual(said(kept), [UNSURE, en[UNSURE], UNSURE]);
  for (const language of ['zh', 'en']) {
    speak(language);
    const login = '请先登录 Codex。', closed = '会话已关闭';
    assert.deepEqual(said(keptReason('codex_auth_required')), [login, en[login], login]);
    speak(language);
    assert.deepEqual(said(refusalReason({ ok: true, value: { status: 'rejected', reason: 'closed' } })), [closed, en[closed], closed]);
  }
  speak('zh');
  assert.deepEqual([keptReason('brand_new_code'), returnedWords('', 'Codex'), returnedWords('満了 by the tool', 'Codex')], ['', null, '満了 by the tool']);
});

test('main hands the page a doubt as it is written, for the page to put into words', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-language-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const drafts = createTypedDrafts({ file: path.join(folder, 'typed-drafts.json'), has: () => true, report: assert.fail });
  assert.equal(drafts.giveBack({ terminalId: 't1', unsure: true, message: { clientMessageId: 'm1', text: 'hello' } }), true);
  assert.deepEqual(drafts.all(undefined, text => en[text]).kept[0][1].returned[0].doubt, { '': UNSURE });
});

test('the notice over a card is in the language of the moment', t => {
  const { load, speak } = page(t), { NativeToast } = load('src/features/native-session/NativeToast.tsx');
  const shown = language => { speak(language); return renderToStaticMarkup(createElement(NativeToast, { text: ONE_LEAD, onDismiss() {} })); };
  assert.ok(shown('zh').includes(ONE_LEAD));
  assert.ok(shown('en').includes(en[ONE_LEAD]));
});

// The real main.cjs over stand-ins that do nothing, so no process, file or window is touched: what it tells the page, and what it hears of the page.
async function mainWith(t, store) {
  const nothing = new Proxy(function () {}, { get: (_, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? () => [][Symbol.iterator]() : nothing,
    apply: () => nothing, construct: () => nothing });
  const over = (own) => new Proxy(own, { get: (target, key) => key in target ? target[key] : nothing });
  const heard = {}, ready = Promise.withResolvers();
  let state;
  const parts = {
    electron: over({ app: over({ isPackaged: false, getPath: () => os.tmpdir(), whenReady: async () => {} }) }),
    './features/terminal-events/role-notices.cjs': over({ createRoleNotices: () => ({ warmRoleNotices() {} }) }),
    './app/platform-startup.cjs': over({ prepareShellIntegration: () => ({ ready: Promise.resolve() }) }),
    './app/public-state.cjs': over({ createPublicState: () => over({ publicState: () => ({}) }), createStateBroadcaster: options => { state = options.publicState; return nothing; } }),
    './state.cjs': over({ WorkspaceStore: function () { return over(store); } }),
    './app/window-host.cjs': over({ createTranslator: () => text => text }),
    './app/window-startup.cjs': over({ startFailed: (_, error) => ready.reject(error) }),
    './shared/ipc.cjs': over({ createIpcAdapter: () => ({ handle() {}, listen: (channel, run) => { heard[channel] = run; if (channel.endsWith('notice-shown')) ready.resolve(); } }) }),
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const profile = process.env.AGENTRIX_DATA_DIR;
  process.env.AGENTRIX_DATA_DIR = os.tmpdir();
  t.after(() => { if (profile === undefined) delete process.env.AGENTRIX_DATA_DIR; else process.env.AGENTRIX_DATA_DIR = profile; });
  loadWithStubs(path.resolve(__dirname, '../electron/main.cjs'), (name, load) => parts[name] ?? (/^(node:)?path$|positions\.mjs$/.test(name) ? load(name) : nothing));
  await ready.promise;
  return { notice: () => state().rolePermissionsNotice, shown: terminalId => heard['app:role-permissions-notice-shown'](terminalId) };
}

test('the account notice names who starts the roles, in the manager’s or the one lead’s conversation alone', async t => {
  const project = { id: 'p1', kind: 'local' }, acknowledged = [];
  const store = { projects: [project], pendingRolePermissionsNotice: { projectId: 'p1', terminalId: 'p1' }, acknowledgeRolePermissionsNotice: id => acknowledged.push(id) };
  const main = await mainWith(t, store);
  assert.deepEqual(main.notice(), { projectId: 'p1', terminalId: 'p1', message: ONE_LEAD });
  project.positions = { researcher: 'p1', manager: 't2' };
  assert.deepEqual(main.notice(), { projectId: 'p1', terminalId: 't2', message: MANAGER }, 'queued by the Researcher’s pane, shown in the manager’s');
  main.shown('p1'); assert.deepEqual(acknowledged, [], 'the Researcher’s pane shows none');
  main.shown('t2'); assert.deepEqual(acknowledged, ['p1'], 'let go by the pane it was kept for');
  store.pendingRolePermissionsNotice = null;
  assert.equal(main.notice(), null);
  main.shown('t2'); assert.equal(acknowledged.length, 1);
});

test('a receipt reads in the language of the moment, also one an earlier version saved in English, with names in it or not', t => {
  const { load, speak } = page(t), { DeliveryNotes } = load('src/features/reading/PendingPromptEntries.tsx');
  const shown = reason => ['zh', 'en', 'zh'].map(language => {
    speak(language);
    return /<small>(.*?)<\/small>/.exec(renderToStaticMarkup(createElement(DeliveryNotes, { deliveries: [{ name: 'QA', status: 'failed', reason }] })))[1];
  });
  const plain = '这里已经换成新的对话，消息没有发出。', named = 'Ada正在改同样的文件。', english = 'Ada is changing the same files.';
  for (const kept of [plain, en[plain]]) assert.deepEqual(shown(kept), [`未送达：${plain}`, `Not delivered: ${en[plain]}`, `未送达：${plain}`]);
  for (const kept of [named, english]) assert.deepEqual(shown(kept), [`未送达：${named}`, `Not delivered: ${english}`, `未送达：${named}`]);
  assert.deepEqual(shown('満了 by the tool'), ['未送达：満了 by the tool', 'Not delivered: 満了 by the tool', '未送达：満了 by the tool'], 'words that are not the app’s stay');
});

test('what could not be attached reads in the language of the moment, a line for each', t => {
  const { load, speak } = page(t), { savedWords: inWords } = load('src/shared/source-sentence.ts'), savedWords = words => inWords(words, load('src/shared/i18n.ts').t);
  const chinese = '没有附加：a.txt。无法读取这个文件。\n视频“b.mp4”没有读完，请重新附加。';
  speak('en');
  const english = savedWords(chinese);
  assert.equal(english, `Not attached: a.txt. ${en['无法读取这个文件。']}\nThe video “b.mp4” was not fully read. Attach it again.`);
  assert.equal(savedWords(english), english);
  speak('zh');
  assert.deepEqual([savedWords(english), savedWords(chinese)], [chinese, chinese]);
});
