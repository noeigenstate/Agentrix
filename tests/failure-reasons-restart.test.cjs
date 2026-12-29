// A message main refused is still there after a restart of the app, with its words, quote and reason: the real draft store of a page over main's real record on disk.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const quote = { who: '前端', excerpt: 'the plan' }, picture = 'data:image/png;base64,AAAA', WHY = '请先登录 Codex。', BACKEND = { seat: 'backend', name: '后端', running: [] };
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-returned-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'typed-drafts.json');
}
const onDisk = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
// The app as it starts, its card drawn and its conversation read, with no storage of a page before.
async function startApp(t, file) {
  const main = createTypedDrafts({ file, has: () => true, report: assert.fail });
  let answer;
  const nativeSession = { typedDrafts: () => (answer = Promise.resolve({ ok: true, value: structuredClone(main.all()) })), keepTyped: (...args) => main.keep(...structuredClone(args)) };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession } }) });
  const hooks = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const load = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), rooms = load('src/shared/room-types.ts');
  drafts.useHandoff('t1', null, null); await answer; drafts.placeTyped('t1', []);
  const app = { drafts, rooms, box: () => drafts.draftsOf('t1').box, unsent: () => drafts.draftsOf('t1').unsent };
  app.send = (draft, ways) => drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), ...draft }, ways);
  app.refuse = (draft, ways = [''], told = 'refused') => { const send = app.send(draft, ways); for (const way of ways) drafts.answerSend(send, way, told, WHY); return send; };
  return app;
}
const said = ({ text, quote: of, images, missing, nobody, why }) => [text, of, images.length, missing, nobody, Object.values(why ?? {})];

test('a refused message is in the list again after every restart with its words, quote and reason, and what the box held stays beside it', async t => {
  const file = folder(t), app = await startApp(t, file);
  app.refuse({ text: 'refused', quote, images: [picture] }); app.drafts.writeBox('t1', { text: 'typed', quote });
  for (let start = 0; start < 2; start++) {
    const next = await startApp(t, file);
    assert.deepEqual([next.unsent().map(said), next.box().text], [[['refused', quote, 0, 1, undefined, [WHY]]], 'typed']);
    assert.equal(next.drafts.isUnsure('t1', next.unsent()[0]), false);
  }
  assert.doesNotMatch(onDisk(file), /data:image/);
});

test('one taken back into the box comes back into the box with its reason, and changed by the owner it is theirs', async t => {
  const file = folder(t), app = await startApp(t, file);
  app.refuse({ text: 'refused' }); app.drafts.takeUnsent('t1', app.unsent()[0].id);
  const next = await startApp(t, file);
  assert.deepEqual([said(next.box()), next.unsent().length], [['refused', null, 0, undefined, undefined, [WHY]], 0]);
  next.drafts.writeBox('t1', { quote });
  assert.deepEqual(said((await startApp(t, file)).box()), ['refused', quote, 0, undefined, undefined, []]);
});

test('what was sent again is off the disk before it goes, and what was discarded, taken after all or may have arrived never comes back', async t => {
  const ways = {
    'sent again': app => { app.drafts.takeUnsent('t1', app.unsent()[0].id); const { box } = app.drafts.draftsOf('t1'); app.drafts.emptyBox('t1'); return () => app.drafts.sendOut('t1', 'rs1', box); },
    discarded: app => { app.drafts.takeUnsent('t1', app.unsent()[0].id); app.drafts.writeBox('t1', { text: '' }); },
    'taken after all': (app, send) => app.drafts.hearLead('t1', id => id === send.messageId ? 'taken' : null),
  };
  for (const [name, end] of Object.entries(ways)) {
    const file = folder(t), app = await startApp(t, file), send = app.refuse({ text: 'refused' });
    assert.match(onDisk(file), /refused/, name);
    const go = end(app, send);
    assert.equal(onDisk(file), '', name); go?.();
    const next = await startApp(t, file);
    assert.deepEqual([next.box().text, next.unsent()], ['', []], name);
  }
  const file = folder(t); (await startApp(t, file)).refuse({ text: 'in doubt' }, [''], 'unknown');
  const app = await startApp(t, file); app.drafts.setAside('t1', [{ ...app.drafts.blankDraft(), text: '!npm publish', why: { '': WHY } }]);
  assert.equal(onDisk(file), '');
});

test('one that some of its members may have got is not kept, one the room keeps for its member is left to it, and one it never had asks again whom it is for', async t => {
  const half = folder(t), first = await startApp(t, half), send = first.send({ text: 'half', targets: [{ ...BACKEND, seat: 'lead', lead: true }, BACKEND] }, ['', 'backend']);
  first.drafts.answerSend(send, '', 'refused', WHY); first.drafts.answerSend(send, 'backend', 'unknown');
  assert.equal(onDisk(half), '');
  const file = folder(t), app = await startApp(t, file), recorded = app.send({ text: 'recorded', targets: [BACKEND] }, ['backend']);
  app.rooms.hearWords('t1', recorded.roomId, [{ target: { seat: 'backend' }, runId: null, status: 'failed' }]);
  app.drafts.answerSend(recorded, 'backend', 'refused', WHY);
  assert.equal(onDisk(file), '');
  app.refuse({ text: 'for a member', targets: [BACKEND] }, ['backend']);
  const [draft, ...more] = (await startApp(t, file)).unsent();
  assert.deepEqual([said(draft), draft.targets, more], [['for a member', null, 0, undefined, true, [WHY]], [], []]);
});

test('the newest ten of a terminal are kept; a record of an earlier version is read as it was, and a damaged message takes no other with it', async t => {
  const file = folder(t), app = await startApp(t, file);
  for (let index = 0; index < 12; index++) app.refuse({ text: `refused ${index}` });
  assert.deepEqual((await startApp(t, file)).unsent().map(({ text }) => text), Array.from({ length: 10 }, (_, index) => `refused ${index + 2}`));
  const older = { text: 'older', quote: null, revision: 3, at: 1 }, good = { id: 'r1', text: 'good', quote: null, why: { '': WHY } };
  for (const [row, listed] of [[older, []], [{ ...older, returned: [{ id: 'r0', text: 1 }, good, null] }, ['good']], [{ ...older, returned: 'x' }, []]]) {
    fs.writeFileSync(file, JSON.stringify([['t1', row]]));
    const next = await startApp(t, file);
    assert.deepEqual([next.box().text, next.unsent().map(({ text }) => text)], ['older', listed]);
  }
});

test('a copy main hands back in a switch right after the start neither loses the kept message nor doubles it', async t => {
  for (const version of [0, 99]) for (const [undelivered, rooms] of [[true, false], [false, true], [false, false]]) {
    const file = folder(t); (await startApp(t, file)).refuse({ text: 'refused', quote });
    const app = await startApp(t, file), { id } = app.unsent()[0];
    app.drafts.restoreDrafts('t1', { version, text: '', images: [], undelivered: undelivered ? [{ clientMessageId: id, text: 'refused' }] : [],
      rooms: rooms ? [{ key: id.slice(0, 8), text: 'refused', quote, seats: [], withLead: true, images: [] }] : [] });
    assert.deepEqual(app.unsent().map(said), [['refused', quote, 0, undefined, undefined, [WHY]]]);
  }
});
