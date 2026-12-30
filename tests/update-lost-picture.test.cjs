// An unsent message that lacks a picture and the automatic update: the page's real drafts over main's real record, looked at by the real last look before an install.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { laterRestartBlocker } = require('../electron/app/application-ipc.cjs');
const { createAutoInstall } = require('../electron/features/updates/auto-install.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const quote = { who: '前端', excerpt: 'the plan' }, BACKEND = { seat: 'backend', name: '后端', running: [] }, WHY = '请先登录 Codex。';
const big = letter => 'data:image/png;base64,' + letter.repeat(9_999_000);
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lost-picture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'typed-drafts.json');
}
function pageStorage() {
  const held = new Map();
  return { getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); }, setItem: (key, value) => { held.set(key, value); } };
}
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const startMain = file => createTypedDrafts({ file, has: () => true, report: assert.fail });
// A page over main's record, its card drawn and its conversation read; blocker: what an update would wait for now.
async function loadPage(t, file, main, sessionStorage = pageStorage()) {
  const nativeSession = { typedDrafts: async () => ({ ok: true, value: structuredClone(main.all()) }),
    keepTyped: async (id, typed) => { main.keep(id, structuredClone(typed)); return { ok: true, value: main.all(id) }; } };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession } }) });
  const hooks = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const drafts = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null } },
    /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/native-session/draft-handoff.ts');
  drafts.useHandoff('t1', null, null); await settle(); drafts.placeTyped('t1', []); await settle();
  const box = () => drafts.draftsOf('t1').box;
  const executeJavaScript = async code => code.includes('sessionStorage') ? ['t1', 't2'].map(id => sessionStorage.getItem(`agentrix:drafts:${id}`))
    : { open: false, dictating: false, words: [box().text].filter(Boolean) };
  const host = { endingNotes: async () => [], openRoles: async () => 0, store: { projects: [{ id: 't1', terminals: [{ id: 't2' }] }], settings: {} }, typedDrafts: main, draftsFile: file,
    nativeSessions: { draftPanes: () => ['t1'] }, window: { webContents: { executeJavaScript } }, report: assert.fail };
  return { drafts, box, unsent: () => drafts.draftsOf('t1').unsent, blocker: () => laterRestartBlocker(host) };
}
const said = ({ text, quote: of, targets, images, missing }) => [text, of, targets.map(({ seat }) => seat), images.length, missing];
const LACKS = ['words', quote, ['backend'], 0, 1];
// The other terminal's pictures leave no room for that of this one.
async function fullPage(t, file, main, storage) {
  const page = await loadPage(t, file, main, storage);
  page.drafts.writeBox('t2', { images: ['A', 'B', 'C'].map(big) });
  page.drafts.writeBox('t1', { text: 'words', quote, targets: [BACKEND], images: [big('D')] }); await settle();
  return page;
}

test('a picture only the page has holds the update and is named; gone after a restart it holds nothing, and each update brings the box back as it was', async t => {
  const file = folder(t), page = await fullPage(t, file, startMain(file));
  assert.deepEqual([page.box().images.length, await page.blocker()], [1, 'picture']);
  for (let start = 0; start < 3; start++) {
    const next = await loadPage(t, file, startMain(file));
    assert.deepEqual([said(next.box()), next.unsent().length, await next.blocker()], [LACKS, 0, null], `start ${start}`);
  }
});

test('a saved picture that another program removed or emptied holds the update while the page still has it, and nothing after a restart', async t => {
  for (const harm of [name => fs.rmSync(name), name => fs.truncateSync(name)]) {
    const file = folder(t), page = await loadPage(t, file, startMain(file)), pictures = path.join(path.dirname(file), 'typed-draft-pictures');
    page.drafts.writeBox('t1', { text: 'words', images: ['data:image/png;base64,AAAA'] }); await settle();
    assert.equal(await page.blocker(), null);
    for (const name of fs.readdirSync(pictures)) harm(path.join(pictures, name));
    assert.deepEqual([page.box().images.length, await page.blocker()], [1, 'picture']);
    assert.equal(await (await loadPage(t, file, startMain(file))).blocker(), null);
  }
});

test('a refused message in the list that lacks a picture is as whole after an update, and holds none', async t => {
  const file = folder(t), page = await loadPage(t, file, startMain(file));
  const send = page.drafts.sendOut('t1', 'rs1', { ...page.drafts.blankDraft(), text: 'words', quote, targets: [BACKEND], missing: 1 }, ['backend']);
  page.drafts.answerSend(send, 'backend', 'refused', WHY); await settle();
  assert.equal(await page.blocker(), null);
  const next = await loadPage(t, file, startMain(file));
  assert.deepEqual([next.unsent().map(said), next.unsent()[0].why, next.box().text, await next.blocker()], [[LACKS], { backend: WHY }, '', null]);
});

test('a picture lost with a page loaded again holds the update no more, with that page’s copy or without', async t => {
  for (const copy of [true, false]) {
    const file = folder(t), main = startMain(file), storage = pageStorage(), page = await fullPage(t, file, main, storage);
    assert.equal(await page.blocker(), 'picture');
    const next = await loadPage(t, file, main, copy ? storage : pageStorage());
    assert.deepEqual([said(next.box()), main.unheld(), await next.blocker()], [LACKS, false, null], `copy ${copy}`);
  }
});

test('the update’s state says that a picture holds it', async t => {
  const told = Promise.withResolvers(), state = { status: 'ready', version: '1.1.0', currentVersion: '1.0.0' };
  createAutoInstall({ file: folder(t), updateManager: { getState: () => state, setAuto: told.resolve, setAutoFailed() {} }, enabled: () => true, blocker: () => null, laterBlocker: () => 'picture',
    setTimer: () => null, clearTimer() {} });
  assert.deepEqual(await told.promise, { waitingFor: 'picture' });
});
