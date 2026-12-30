// What the page keeps as possibly sent, settled by main's word: a message of an earlier start that arrived, and one main still holds as the page is loaded again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, LEAD = '';
const settle = async () => { for (let step = 0; step < 20; step++) await Promise.resolve(); };
function page(t, held, { native = {}, receipts = {} } = {}) {
  const sessionStorage = { getItem: key => held.get(key) ?? null, setItem: (key, value) => { held.set(key, value); }, removeItem: key => { held.delete(key); } };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession: native } }) });
  const react = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const store = { resolveSwitch: () => null, useNativeEntry: () => ({ model: { receipts } }), takeHandoff: () => null };
  const load = rendererLoader({ react, './native-store.ts': store }, REAL), drafts = load('src/features/native-session/draft-handoff.ts');
  drafts.useHandoff('t1', null, null);
  return { drafts, reads: load('src/features/native-session/draft-reads.ts'), unsent: () => drafts.draftsOf('t1').unsent.map(draft => [draft.text, drafts.isUnsure('t1', draft)]) };
}

test('a message an earlier start left as possibly sent goes once main found it, wherever it is; another one, or words made of it, stay', async t => {
  const returned = ['found', 'taken back', 'changed', 'unknown'].map(id => ({ id, text: id, quote: null, doubt: { '': 'nobody can tell' } }));
  for (const box of ['taken back', 'changed']) {
    const receipts = {}, kept = [['t1', { text: '', quote: null, revision: 1, at: 1, talked: true, returned }]];
    const { drafts } = page(t, new Map(), { receipts, native: { typedDrafts: async () => ({ ok: true, value: { started: 1, kept } }), keepTyped: async () => ({ ok: true, value: [] }) } });
    await settle();
    drafts.takeUnsent('t1', box);
    if (box === 'changed') drafts.writeBox('t1', { text: 'other words' });
    drafts.hearLead('t1', () => null);
    assert.equal(drafts.draftsOf('t1').unsent.length, 3, 'without main’s word all stay');
    for (const id of ['found', box]) receipts[id] = 'consumed';
    drafts.hearLead('t1', () => null);
    const now = drafts.draftsOf('t1');
    assert.deepEqual([now.box.text, now.unsent.map(({ text }) => text)], box === 'changed' ? ['other words', ['taken back', 'unknown']] : ['', ['changed', 'unknown']]);
  }
});

const PICTURE = 'data:image/png;base64,AAAA';
// A possibly sent message in the box again, of an earlier start or of this one, and main's word that it arrived.
async function unsure(t, earlier) {
  const receipts = {}, returned = [{ id: 'm1', text: 'old words', quote: null, doubt: { '': 'nobody can tell' } }];
  const kept = [['t1', { text: '', quote: null, revision: 1, at: 1, talked: true, returned }]];
  const main = { typedDrafts: async () => ({ ok: true, value: { started: 1, kept } }), keepTyped: async () => ({ ok: true, value: [] }) };
  const { drafts, reads } = page(t, new Map(), { receipts, native: earlier ? main : {} });
  await settle();
  const sent = earlier ? null : drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'old words' }, [LEAD]);
  if (sent) drafts.hearLead('t1', id => id === sent.messageId ? 'unknown' : null);
  const { id } = drafts.draftsOf('t1').unsent[0];
  drafts.takeUnsent('t1', id);
  const read = (work, ended = () => {}) => reads.beginRead(id, { kind: 'pictures', name: 'p.png', lost: 'not read' }, work, ended);
  return { drafts, id, read, arrive() { receipts.m1 = 'consumed'; drafts.hearLead('t1', other => other === sent?.messageId ? 'taken' : null); } };
}

test('what is added to a possibly sent message, or is being read into it, makes it a message of its own that stays as the old words arrive', async t => {
  const never = () => new Promise(() => {}), added = {
    nothing: () => {},
    'a picture': ({ drafts }) => drafts.writeBox('t1', { images: [PICTURE] }),
    'a file': ({ drafts }) => drafts.writeBox('t1', { files: [{ name: 'a.txt', path: 'C:/x/a.txt', size: 1 }] }),
    'a video': ({ drafts }) => drafts.writeBox('t1', { clip: { name: 'v.mp4', poster: PICTURE, sheets: [PICTURE] } }),
    'a picture being read': ({ read }) => read(never),
    // The view gives a draft its send back once a mark put on it is taken off again.
    'a picture being read, a mark put on and taken off': ({ drafts, id, read }) => {
      const { from, why, targets } = drafts.draftsOf('t1').box;
      drafts.writeBox('t1', { targets: [{ seat: 'backend', name: 'backend' }] }); read(never);
      drafts.reviseDraft('t1', id, () => ({ targets, from, why }));
    },
  };
  for (const earlier of [true, false]) for (const [what, add] of Object.entries(added)) {
    const here = await unsure(t, earlier);
    add(here);
    const { from, why, doubt } = here.drafts.draftsOf('t1').box, own = what !== 'nothing';
    assert.equal(!from && !why && !doubt, own, what);
    here.arrive();
    const { box, unsent } = here.drafts.draftsOf('t1');
    assert.deepEqual([box.text, unsent.length], [own ? 'old words' : '', 0], `${what}, earlier start: ${earlier}`);
  }
});

test('a possibly sent message that waits for a picture added to it goes once with the picture, though the old words arrive meanwhile', async t => {
  for (const earlier of [true, false]) {
    const { drafts, id, read, arrive } = await unsure(t, earlier), sent = [];
    drafts.sendTurnsBy('t1', draft => { const { text, images } = drafts.takeOut('t1', draft); sent.push([text, images]); });
    let finish;
    read(() => new Promise(resolve => { finish = resolve; }), () => drafts.reviseDraft('t1', id, ({ images }) => ({ images: [...images, PICTURE] })));
    assert.equal(drafts.waitTurn('t1'), true);
    arrive();
    assert.deepEqual([drafts.draftsOf('t1').unsent.length, sent], [1, []]);
    finish(true); await settle(); arrive();
    assert.deepEqual([drafts.draftsOf('t1').unsent.length, sent], [0, [['old words', [PICTURE]]]]);
  }
});

test('a page loaded again during a switch offers no message main still holds, and goes by what becomes of it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const receipt = (clientMessageId, status) => ({ type: 'input.receipt', payload: { clientMessageId, status } });
  for (const move of [undefined, { agent: 'codex' }]) for (const [end, left] of [['consumed', []], ['rejected', [['waits', false]]], [null, [['waits', true]]]]) {
    const held = new Map(), first = page(t, held), box = { ...first.drafts.blankDraft(), text: 'waits' };
    const { messageId } = first.drafts.sendOut('t1', 'rs1', box, [LEAD], undefined, move);
    let main = { waiting: [messageId], events: [] };
    const next = page(t, held, { native: { snapshot: async () => ({ ok: true, value: main }) } });
    for (const session of ['rs1', 'rs2']) {
      next.drafts.keepCards('t1', session, []); await settle();
      assert.deepEqual(next.unsent(), [], `held, ${session}`);
    }
    // For a moment no session is there to answer for.
    const word = main; main = null;
    t.mock.timers.tick(1000); await settle();
    assert.deepEqual(next.unsent(), []);
    main = word; t.mock.timers.tick(1000); await settle();
    main = { events: end ? [receipt(messageId, end)] : [] };
    if (end) next.drafts.hearLead('t1', id => id === messageId ? end === 'consumed' ? 'taken' : 'refused' : null);
    t.mock.timers.tick(1000); await settle();
    assert.deepEqual(next.unsent(), left, String(end));
  }
});

test('a page loaded again shows a message as possibly sent at once where main has nothing of it, and after a while where main never answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [answer, looks] of [[{ ok: true, value: { events: [] } }, 0], [{ ok: true, value: null }, 5], [{ ok: false, error: 'gone' }, 5]]) {
    const held = new Map(), first = page(t, held);
    first.drafts.sendOut('t1', 'rs1', { ...first.drafts.blankDraft(), text: 'lost' }, [LEAD]);
    const next = page(t, held, { native: { snapshot: async () => answer } });
    next.drafts.keepCards('t1', 'rs1', []); await settle();
    for (let look = 0; look < looks; look++) { assert.deepEqual(next.unsent(), []); t.mock.timers.tick(1000); await settle(); }
    assert.deepEqual(next.unsent(), [['lost', true]]);
  }
});
