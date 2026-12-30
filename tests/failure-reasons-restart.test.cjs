// A message main refused is still there after a restart of the app, whole: words, pictures, quote, recipients and reason: the real draft store of a page over main's real record on disk.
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
// What a page leaves for the one loaded after it.
function pageStorage() {
  const held = new Map();
  return { getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); }, setItem: (key, value) => { held.set(key, value); } };
}
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
// A page of the app over main's record. ask: how main answers for it; its card of a pane is drawn as the view of its session (card) or as the box of one not started (pane).
function loadPage(t, main, { sessionStorage, ask = () => Promise.resolve({ ok: true, value: structuredClone(main.all()) }) } = {}) {
  const nativeSession = { typedDrafts: () => ask(), keepTyped: async (...args) => { main.keep(...structuredClone(args)); return { ok: true, value: main.all?.(args[0]) }; } };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession } }) });
  const hooks = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const load = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), rooms = load('src/shared/room-types.ts'), { workspaceShown } = load('src/shared/workspace-gone.ts');
  const app = { drafts, rooms, load, box: () => drafts.draftsOf('t1').box, unsent: () => drafts.draftsOf('t1').unsent,
    card: () => drafts.useHandoff('t1', null, null), pane: () => { drafts.readPane('t1'); drafts.settlePane('t1'); return drafts.draftsOf('t1'); },
    shown: (...ids) => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]) };
  app.send = (draft, ways) => drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), ...draft }, ways);
  app.refuse = (draft, ways = [''], told = 'refused') => { const send = app.send(draft, ways); for (const way of ways) drafts.answerSend(send, way, told, WHY); return send; };
  return app;
}
const record = file => createTypedDrafts({ file, has: () => true, report: assert.fail });
// The app as it starts, its card drawn and its conversation read, with no storage of a page before.
async function startApp(t, file) {
  const app = loadPage(t, record(file));
  app.card(); await settle(); app.drafts.placeTyped('t1', []);
  return app;
}
const said = ({ text, quote: of, images, missing, nobody, why }) => [text, of, images.length, missing, nobody, Object.values(why ?? {})];

test('a refused message is in the list again after every restart with its words, quote and reason, and what the box held stays beside it', async t => {
  const file = folder(t), app = await startApp(t, file);
  app.refuse({ text: 'refused', quote, images: [picture] }); app.drafts.writeBox('t1', { text: 'typed', quote });
  for (let start = 0; start < 2; start++) {
    const next = await startApp(t, file);
    assert.deepEqual([next.unsent().map(said), next.box().text], [[['refused', quote, 1, undefined, undefined, [WHY]]], 'typed']);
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

test('what was sent again is off the disk before it goes, what was discarded or taken after all never comes back, and what may have arrived does with its warning', async t => {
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
  assert.doesNotMatch(onDisk(file), /npm publish/);
  const next = await startApp(t, file), [draft, ...more] = next.unsent();
  assert.deepEqual([draft.text, Object.keys(draft.doubt), next.drafts.mayHaveArrived(draft), more, next.box().text], ['in doubt', [''], true, [], '']);
});

test('one that some of its members may have got is kept with what is known of each, one the room keeps for its member is left to it, and one it never had is still for its member', async t => {
  const half = folder(t), first = await startApp(t, half), send = first.send({ text: 'half', targets: [{ ...BACKEND, seat: 'lead', lead: true }, BACKEND] }, ['', 'backend']);
  first.drafts.answerSend(send, '', 'refused', WHY); first.drafts.answerSend(send, 'backend', 'unknown');
  const [kept, ...others] = (await startApp(t, half)).unsent();
  assert.deepEqual([kept.text, kept.why, Object.keys(kept.doubt), others], ['half', { '': WHY }, ['backend'], []]);
  const file = folder(t), app = await startApp(t, file), recorded = app.send({ text: 'recorded', targets: [BACKEND] }, ['backend']);
  app.rooms.hearWords('t1', recorded.roomId, [{ target: { seat: 'backend' }, runId: null, status: 'failed' }]);
  app.drafts.answerSend(recorded, 'backend', 'refused', WHY);
  assert.equal(onDisk(file), '');
  app.refuse({ text: 'for a member', targets: [BACKEND] }, ['backend']);
  const [draft, ...more] = (await startApp(t, file)).unsent();
  assert.deepEqual([said(draft), draft.targets.map(({ seat, name }) => [seat, name]), more], [['for a member', null, 0, undefined, undefined, [WHY]], [['backend', '后端']], []]);
});

test('every refused message of a terminal is kept; a record of an earlier version is read as it was, and a damaged message takes no other with it', async t => {
  const file = folder(t), app = await startApp(t, file);
  for (let index = 0; index < 12; index++) app.refuse({ text: `refused ${index}` });
  assert.deepEqual((await startApp(t, file)).unsent().map(({ text }) => text), Array.from({ length: 12 }, (_, index) => `refused ${index}`));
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

const texts = drafts => drafts.map(({ text }) => text);
// A record with a refused message and words typed and not sent.
async function keptBefore(t) {
  const file = folder(t), app = await startApp(t, file);
  app.refuse({ text: 'refused', quote }); app.drafts.writeBox('t1', { text: 'typed', quote });
  return file;
}

test('the box of a pane not started shows the refused messages as an open card does, and the message sent from it leaves them on the disk and in the list', async t => {
  const file = await keptBefore(t), app = loadPage(t, record(file));
  app.pane(); await settle();
  assert.deepEqual(app.pane().unsent.map(said), [['refused', quote, 0, undefined, undefined, [WHY]]]);
  app.card(); app.send({ text: 'a new one' });
  assert.match(onDisk(file), /refused.*typed|typed.*refused/);
  app.drafts.placeTyped('t1', []);
  assert.deepEqual([texts(app.unsent()), app.box().text], [['refused'], 'typed']);
});

test('nothing main kept is overwritten before the page has it, whoever writes first; what was written meanwhile is kept beside it', async t => {
  const ways = { 'a message sent with no card drawn': app => { app.send({ text: 'new' }); }, 'words typed at once': app => { app.card(); app.drafts.writeBox('t1', { quote, text: 'new' }); },
    'a message refused at once': app => { app.card(); app.refuse({ text: 'new' }); } };
  for (const [name, write] of Object.entries(ways)) {
    const file = await keptBefore(t), before = onDisk(file), app = loadPage(t, record(file));
    write(app); assert.equal(onDisk(file), before, name);
    app.card(); await settle(); assert.notEqual(onDisk(file), before, name);
    for (const words of ['refused', 'typed', ...name.includes('no card') ? [] : ['new']]) assert.ok(onDisk(file).includes(`"${words}"`), `${name}: ${words}`);
    app.drafts.placeTyped('t1', []);
    const all = [...texts(app.unsent()), app.box().text].filter(Boolean).sort();
    assert.deepEqual(all, name.includes('no card') ? ['refused', 'typed'] : ['new', 'refused', 'typed'], name);
  }
});

test('an app ended before the kept words found their place has them again, with what was written beside them', async t => {
  const file = await keptBefore(t), app = loadPage(t, record(file));
  app.card(); await settle(); app.drafts.writeBox('t1', { quote, text: 'new' });
  for (let start = 0; start < 2; start++) {
    const next = await startApp(t, file);
    next.drafts.writeBox('t1', { targets: [] });
    assert.deepEqual([texts(next.unsent()).sort(), next.box().text], [['refused', 'typed'], 'new']);
  }
});

test('the page loaded again, once or twice, before or after main’s answer, still has all of it, each once', async t => {
  for (const early of [true, false]) {
    const file = await keptBefore(t), main = record(file), sessionStorage = pageStorage(), first = loadPage(t, main, { sessionStorage });
    first.card(); if (!early) await settle();
    first.drafts.writeBox('t1', { quote, text: 'new' });
    let page;
    for (let load = 0; load < 2; load++) { page = loadPage(t, main, { sessionStorage }); page.card(); page.drafts.writeBox('t1', { targets: [] }); await settle(); }
    page.drafts.placeTyped('t1', []);
    assert.deepEqual([texts(page.unsent()).sort(), page.box().text], [['refused', 'typed'], 'new'], early ? 'before' : 'after');
    assert.match(onDisk(file), /"refused"/);
  }
});

test('an answer of main’s that failed takes nothing off the disk, and the next card asks again', async t => {
  const file = await keptBefore(t), before = onDisk(file), main = record(file);
  let asks = 0;
  const app = loadPage(t, main, { ask: async () => asks++ ? { ok: true, value: structuredClone(main.all()) } : { ok: false, error: 'busy' } });
  app.card(); app.send({ text: 'new' }); await settle();
  assert.equal(onDisk(file), before);
  app.pane(); await settle();
  assert.deepEqual([asks, texts(app.unsent())], [2, ['refused']]);
});

test('a project removed takes its kept messages along, also before main answered, and they never come back', async t => {
  for (const early of [true, false]) {
    const file = await keptBefore(t), app = loadPage(t, record(file));
    app.shown('t1', 't2'); app.pane(); if (!early) await settle();
    app.shown('t2'); await settle();
    assert.deepEqual([onDisk(file), app.unsent(), app.box().text], ['', [], '']);
  }
});

test('a refused message the ended conversation showed as a card waits in the box of the pane after it, once', async t => {
  const file = folder(t), app = await startApp(t, file);
  app.drafts.keepCards('t1', 'rs1', [{ clientMessageId: 'm1', text: 'card' }], () => WHY);
  app.pane(); app.pane();
  assert.deepEqual(app.unsent().map(said), [['card', null, 0, undefined, undefined, [WHY]]]);
  app.drafts.keepCards('t1', 'rs2', [], () => '');
  assert.equal(app.unsent().length, 1);
});

// ── Pictures and recipients ──
const image = (letter, size = 8) => 'data:image/png;base64,' + letter.repeat(size), LEADER = { seat: 'lead', name: '总指挥', lead: true, running: [] };
const COPY = { ...BACKEND, seat: 'backend#2', name: '后端 #2', copy: { runId: 'run-2', of: 'backend', title: 'task' } };
const folderOf = file => path.join(path.dirname(file), 'typed-draft-pictures'), files = file => fs.existsSync(folderOf(file)) ? fs.readdirSync(folderOf(file)) : [];
const whom = ({ targets }) => targets.map(({ seat, name, lead, copy }) => [seat, name, !!lead, copy?.runId]);
const keptAs = (id, text, pictures, more) => ({ id, text, quote: null, why: { '': WHY }, pictures, ...more }), uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('a refused message comes back whole after every restart: its pictures, quote, the lead, a member and a chosen copy; taken back it is what it was', async t => {
  const file = folder(t), app = await startApp(t, file), targets = [LEADER, { ...BACKEND, seat: 'tester', name: '测试' }, COPY];
  app.refuse({ text: 'to all', quote, images: [image('A'), image('B')], targets }, ['', 'tester', 'run:run-2']); app.refuse({ images: [image('A')] });
  assert.equal(files(file).length, 2, 'the same picture is kept once');
  let next;
  for (let start = 0; start < 2; start++) {
    next = await startApp(t, file);
    const [all, alone] = next.unsent();
    assert.deepEqual([all.images, all.quote, all.missing, all.nobody, Object.keys(all.why)], [[image('A'), image('B')], quote, undefined, undefined, ['', 'tester', 'run:run-2']]);
    assert.deepEqual(whom(all), [['lead', '总指挥', true, undefined], ['tester', '测试', false, undefined], ['backend#2', '后端 #2', false, 'run-2']]);
    assert.deepEqual([alone.text, alone.images], ['', [image('A')]]);
  }
  next.drafts.takeUnsent('t1', next.unsent()[0].id);
  assert.deepEqual([next.box().text, next.box().images.length, whom(next.box()).length], ['to all', 2, 3]);
});

test('a member the team has no more is named after a restart and the message is for nobody until the owner chooses; one still there stays on it', async t => {
  const file = folder(t), app = await startApp(t, file), tester = { ...BACKEND, seat: 'tester', name: '测试' };
  app.refuse({ text: 'one', targets: [BACKEND] }, ['backend']); app.refuse({ text: 'two', targets: [tester, COPY] }, ['tester', 'run:run-2']);
  const team = [{ ...LEADER, model: 'm' }, { ...tester, model: 'm' }];
  for (let start = 0; start < 2; start++) {
    const next = await startApp(t, file);
    assert.equal(next.drafts.needsTeam(next.drafts.draftsOf('t1')), true); next.drafts.nameTargets('t1', team);
    const [one, two] = next.unsent();
    assert.deepEqual([one.gone, one.nobody, one.targets, two.gone, two.nobody, two.targets.map(({ seat, model }) => [seat, model])],
      [['后端'], true, [], ['后端 #2'], undefined, [['tester', 'm']]]);
    const { whomLost } = next.load('src/features/native-session/unsent-list.ts'), say = (text, { names } = {}) => text.replace('{names}', names);
    assert.deepEqual([whomLost(one, say), whomLost(two, say)], ['后端 已不在团队里，请重新选择收件人', '后端 #2 已不在团队里，不会收到这条消息']);
    if (!start) continue;
    next.drafts.takeUnsent('t1', one.id); next.drafts.writeBox('t1', { text: 'one more' });
    assert.deepEqual([next.box().nobody, next.box().gone], [true, ['后端']], 'other words choose nobody');
    next.drafts.writeBox('t1', { targets: [tester] });
    assert.deepEqual([next.box().nobody, next.box().gone], [undefined, undefined]);
  }
});

test('the pictures go from the disk once their message is taken out, sent again, or its terminal is closed or removed', async t => {
  const ways = { 'taken back and emptied': app => { app.drafts.takeUnsent('t1', app.unsent()[0].id); app.drafts.writeBox('t1', { images: [] }); }, 'out of the list': app => app.drafts.takeOut('t1', app.unsent()[0].id),
    'taken after all': (app, send) => app.drafts.hearLead('t1', id => id === send.messageId ? 'taken' : null), removed: app => app.shown('t2'), closed: (_app, _send, main) => main.keep('t1', null) };
  for (const [name, end] of Object.entries(ways)) {
    const file = folder(t), main = record(file), app = loadPage(t, main); app.shown('t1', 't2'); app.card(); await settle();
    const send = app.refuse({ text: 'refused', images: [picture] });
    assert.equal(files(file).length, 1, name);
    end(app, send, main);
    assert.deepEqual(files(file), [], name);
  }
  const file = folder(t); (await startApp(t, file)).refuse({ text: 'refused', images: [picture] });
  assert.deepEqual([createTypedDrafts({ file, has: () => false, report: assert.fail }).all().kept, files(file)], [[], []], 'gone before the start');
});

test('a picture crosses to main once, also over a reload, and is given again after it was out of what main has', async t => {
  const file = folder(t), main = record(file), given = [], sessionStorage = pageStorage();
  const spy = { ...main, keep: (id, typed) => { given.push((typed ? [typed, ...typed.returned ?? []] : []).flatMap(({ pictures = [] }) => pictures.map(({ data }) => !!data))); main.keep(id, typed); } };
  const app = loadPage(t, spy, { sessionStorage }); app.card(); await settle();
  app.refuse({ text: 'refused', images: [picture] }); app.refuse({ text: 'other' });
  assert.deepEqual([given.flat().filter(Boolean).length, given.at(-1)], [1, [false]]);
  const next = loadPage(t, spy, { sessionStorage }); next.card(); await settle(); given.length = 0;
  next.drafts.setAside('t1', [{ ...next.drafts.blankDraft(), text: 'third', kept: true }]);
  assert.deepEqual([given, files(file).length], [[[false]], 1]);
  const { id } = next.unsent()[0]; next.drafts.takeUnsent('t1', id);
  assert.deepEqual([files(file).length, given.at(-1)], [1, [false]], 'in the box it is the same picture');
  next.drafts.writeBox('t1', { images: [] }); assert.equal(files(file).length, 0);
  next.drafts.writeBox('t1', { images: [picture] });
  assert.deepEqual([(await startApp(t, file)).box().images, given.at(-1)], [[picture], [true]]);
});

test('past the limit the words stay and the message says its picture was not kept; one that goes makes room, and what is there is never pushed out', async t => {
  const file = folder(t), main = record(file), big = letter => image(letter, 9_999_000), keep = (id, list) => main.keep(id, list && { text: '', quote: null, revision: 1, returned: list });
  keep('t1', ['A', 'B', 'C'].map((letter, n) => keptAs(`r${n}`, letter, [{ name: uuid(n), data: big(letter) }])));
  keep('t2', [keptAs('r3', 'D', [{ name: uuid(3), data: big('D') }, { name: uuid(4), data: image('E') }])]);
  assert.deepEqual(files(file).sort(), [0, 1, 2, 4].map(uuid));
  const back = () => Object.fromEntries(record(file).all().kept.map(([id, { returned }]) => [id, returned.map(({ text, pictures = [], missing }) => [text, pictures.length, missing])]));
  assert.deepEqual(back(), { t1: [['A', 1, undefined], ['B', 1, undefined], ['C', 1, undefined]], t2: [['D', 1, 1]] });
  const { picturesLost } = (await startApp(t, file)).load('src/features/native-session/unsent-list.ts');
  assert.equal(picturesLost({ missing: 1 }, (text, { count }) => text.replace('{count}', count)), '原来的 1 张图片没有保留，请重新附图');
  keep('t1', null); keep('t2', [keptAs('r3', 'D', [{ name: uuid(3), data: big('D') }])]);
  assert.deepEqual([back(), files(file)], [{ t2: [['D', 1, undefined]] }, [uuid(3)]]);
});

test('an app ended between any two writes has the message of before or the new one, each with its pictures, and leaves no picture behind', async t => {
  const first = { text: '', quote: null, revision: 1, returned: [keptAs('old', 'old', [{ name: uuid(1), data: image('A') }])] };
  const second = { text: '', quote: null, revision: 2, returned: [keptAs('new', 'new', [{ name: uuid(2), data: image('B') }, { name: uuid(3), data: image('C') }])] }, seen = new Set();
  for (let step = 0; ; step++) {
    const file = folder(t); record(file).keep('t1', first);
    const main = record(file); main.all();
    // The app ends at this change of the disk: neither it nor any after it happens.
    const real = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, rmSync: fs.rmSync };
    let at = 0;
    for (const [name, run] of Object.entries(real)) fs[name] = (...args) => { if (at++ < step) return run(...args); if (name !== 'rmSync') throw new Error('ended'); };
    try { createTypedDrafts({ file, has: () => true, report() {} }).keep('t1', second); } finally { Object.assign(fs, real); }
    const [[, { returned: [message] }]] = record(file).all().kept;
    seen.add(message.text);
    assert.deepEqual([message.missing, message.pictures.map(({ data }) => data)], [undefined, message.text === 'old' ? [image('A')] : [image('B'), image('C')]], `step ${step}`);
    assert.equal(files(file).length, message.pictures.length, `step ${step}`);
    if (at <= step) break;
  }
  assert.deepEqual([...seen], ['old', 'new']);
});

test('a message kept by an earlier version loads as it was; one whose picture file is gone or damaged says so, and a name that is no picture’s reads and removes nothing', async t => {
  const file = folder(t), row = returned => fs.writeFileSync(file, JSON.stringify([['t1', { text: '', quote: null, revision: 1, at: 1, returned }]]));
  row([{ id: 'r1', text: 'older', quote, missing: 2, nobody: true, why: { backend: WHY } }]);
  assert.deepEqual((await startApp(t, file)).unsent().map(draft => [...said(draft), draft.targets, draft.gone]), [['older', quote, 0, 2, true, [WHY], [], undefined]]);
  fs.mkdirSync(folderOf(file), { recursive: true }); fs.writeFileSync(path.join(folderOf(file), uuid(1)), '\0\0');
  row([keptAs('r1', 'damaged', [{ name: uuid(1) }, { name: uuid(2) }]), keptAs('r2', 'elsewhere', [{ name: '../typed-drafts.json' }])]);
  assert.deepEqual((await startApp(t, file)).unsent().map(({ text, images, missing }) => [text, images, missing]), [['damaged', [], 2], ['elsewhere', [], 1]]);
  assert.ok(fs.existsSync(file));
});

const TESTER = { ...BACKEND, seat: 'tester', name: '测试' };
test('with team mode off, when main lists nobody, a kept message stays for its members under their names, over any number of starts; the team’s own word still settles it', async t => {
  const file = folder(t), app = await startApp(t, file);
  app.refuse({ text: 'one', targets: [BACKEND, COPY] }, ['backend', 'run:run-2']);
  let next;
  for (let start = 0; start < 3; start++) {
    next = await startApp(t, file); next.drafts.nameTargets('t1', []);
    const [one] = next.unsent();
    assert.deepEqual([one.gone, one.nobody, whom(one)], [undefined, undefined, [['backend', '后端', false, undefined], ['backend#2', '后端 #2', false, 'run-2']]], `start ${start}`);
  }
  assert.equal(next.drafts.needsTeam(next.drafts.draftsOf('t1')), true, 'still to be asked for once the mode is on');
  next.drafts.nameTargets('t1', [LEADER, { ...TESTER, model: 'm' }]);
  assert.deepEqual([next.unsent()[0].gone, next.unsent()[0].nobody], [['后端', '后端 #2'], true]);
});

test('the box comes back whole after every restart: pictures, quote and recipients, taken back or never sent, and never where it was sent', async t => {
  const targets = [LEADER, TESTER, COPY], people = [['lead', '总指挥', true, undefined], ['tester', '测试', false, undefined], ['backend#2', '后端 #2', false, 'run-2']];
  for (const back of [true, false]) {
    const file = folder(t), app = await startApp(t, file), draft = { text: 'to all', quote, images: [picture], targets };
    if (back) { app.refuse(draft, ['', 'tester', 'run:run-2']); app.drafts.takeUnsent('t1', app.unsent()[0].id); } else app.drafts.writeBox('t1', draft);
    let next;
    for (let start = 0; start < 2; start++) {
      next = await startApp(t, file); next.drafts.nameTargets('t1', []);
      const box = next.box();
      assert.deepEqual([said(box), box.images, whom(box), next.unsent().length], [['to all', quote, 1, undefined, undefined, back ? [WHY, WHY, WHY] : []], [picture], people, 0]);
    }
    next.drafts.nameTargets('t1', [LEADER, TESTER]);
    assert.deepEqual([next.box().gone, next.box().nobody, whom(next.box()).length], [['后端 #2'], undefined, 2]);
    next.drafts.emptyBox('t1');
    assert.deepEqual([onDisk(file), files(file)], ['', []], 'off the disk before it goes');
  }
  const file = folder(t); (await startApp(t, file)).drafts.writeBox('t1', { images: [picture] });
  assert.deepEqual((await startApp(t, file)).box().images, [picture], 'a picture alone is a message too');
});

test('a box kept with its pictures survives a page loaded again before the conversation was read, and words written meanwhile stand beside it whole', async t => {
  const file = folder(t); (await startApp(t, file)).drafts.writeBox('t1', { text: 'kept', quote, images: [picture], targets: [TESTER] });
  const main = record(file), sessionStorage = pageStorage(), first = loadPage(t, main, { sessionStorage });
  first.card(); await settle(); first.drafts.writeBox('t1', { quote, text: 'new' });
  const next = loadPage(t, main, { sessionStorage }); next.card(); await settle(); next.drafts.placeTyped('t1', []);
  for (const app of [next, await startApp(t, file)]) {
    const [kept, ...more] = app.unsent();
    assert.deepEqual([app.box().text, said(kept).slice(0, 5), whom(kept), more], ['new', ['kept', quote, 1, undefined, undefined], [['tester', '测试', false, undefined]], []]);
  }
});

test('a box whose recipients cannot be read is for nobody until the owner chooses, never for the lead', async t => {
  const file = folder(t); fs.writeFileSync(file, JSON.stringify([['t1', { text: 'words', quote: null, revision: 1, at: 1, targets: [{ seat: 1 }] }]]));
  const { text, targets, nobody } = (await startApp(t, file)).box();
  assert.deepEqual([text, targets, nobody], ['words', [], true]);
});

test('a picture main had no room for is offered again as soon as another one goes, from any terminal, and is there after a restart', async t => {
  const file = folder(t), main = record(file), app = loadPage(t, main), big = letter => image(letter, 9_999_000);
  app.card(); await settle();
  const listed = async () => (await startApp(t, file)).unsent().map(({ text, images, missing }) => [text, images.length, missing]);
  app.drafts.writeBox('t2', { images: [big('Z')] });
  for (const letter of ['A', 'B', 'C']) app.refuse({ text: letter, images: [big(letter)] });
  await settle();
  assert.deepEqual([await listed(), files(file).length], [[['A', 1, undefined], ['B', 1, undefined], ['C', 0, 1]], 3]);
  app.drafts.writeBox('t2', { images: [] }); await settle();
  assert.deepEqual([await listed(), files(file).length], [[['A', 1, undefined], ['B', 1, undefined], ['C', 1, undefined]], 3]);
});

test('only our own files leave the picture folder, and one that leads elsewhere is neither read, written nor cleared', async t => {
  const file = folder(t), left = `${uuid(1)}.${uuid(2)}.tmp`; fs.mkdirSync(folderOf(file), { recursive: true });
  for (const name of [uuid(1), left, 'notes.txt', `${uuid(1)}.png`]) fs.writeFileSync(path.join(folderOf(file), name), 'x');
  record(file).all();
  assert.deepEqual(files(file).sort(), [`${uuid(1)}.png`, 'notes.txt']);
  const linked = folder(t), elsewhere = path.join(path.dirname(linked), 'elsewhere'); fs.mkdirSync(elsewhere);
  for (const name of [uuid(1), left]) fs.writeFileSync(path.join(elsewhere, name), 'x');
  fs.symlinkSync(elsewhere, folderOf(linked), 'junction');
  const app = await startApp(t, linked); app.refuse({ text: 'refused', images: [picture] });
  assert.deepEqual((await startApp(t, linked)).unsent().map(({ text, images, missing }) => [text, images.length, missing]), [['refused', 0, 1]]);
  app.drafts.takeOut('t1', app.unsent()[0].id);
  assert.deepEqual(fs.readdirSync(elsewhere).sort(), [uuid(1), left].sort());
});
