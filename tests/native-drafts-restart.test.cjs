// The words typed in the message box, across a restart of the app: the real draft store of a page over main's real record of them on disk (electron/app/typed-drafts.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const picture = 'data:image/png;base64,AAAA', quote = { who: '前端', excerpt: 'the plan' }, NOW = 1_700_000_000_000;
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-typed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'typed-drafts.json');
}
const onDisk = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
function pageStorage() {
  const held = new Map();
  return { getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); }, setItem: (key, value) => { held.set(key, value); } };
}
// The app as it starts: main's record read from the disk anew, and a page whose card of the terminal was drawn. read: its conversation was, with these messages.
// cards: the conversation view was drawn before the room was read; heard: the page's listeners to the room's words.
async function startApp(t, file, { id = 't1', sessionStorage = pageStorage(), has = () => true, messages = [], read = true, receipts, room, cards = true } = {}) {
  const errors = [], main = createTypedDrafts({ file, has, report: error => errors.push(error) });
  let closed, answer, push;
  const nativeSession = { typedDrafts: () => (answer = Promise.resolve({ ok: true, value: structuredClone(main.all()) })),
    keepTyped: (...args) => main.keep(...structuredClone(args)), onDraftsClosed: listener => { closed = listener; } };
  const window = Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession,
    room: { onEntries: listener => { push = listener; return () => {}; }, entries: async () => ({ ok: true, value: { entries: room, conversation: 'A' } }) } } });
  const heard = new Set(), listen = window.addEventListener.bind(window);
  window.addEventListener = (type, listener, ...more) => { if (type === 'agentrix:room-told') heard.add(listener); listen(type, listener, ...more); };
  stubGlobals(t, { window });
  const hooks = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}],
    useMemo: make => make(), useSyncExternalStore: (_, now) => now() };
  const load = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => receipts && { model: { receipts } }, takeHandoff: () => null } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { workspaceShown } = load('src/shared/workspace-gone.ts');
  // The room is read as the card is drawn (before main's answer) or by a later push.
  const drawCards = () => drafts.keepCards(id, 'rs1', []);
  const readRoom = async entries => { room = entries; load('src/features/room/useRoomLive.ts').useRoomLive('p1', id); await settle(); };
  if (room) { if (cards) drawCards(); await readRoom(room); }
  drafts.useHandoff(id, null, null);
  await answer;
  const place = (said = messages) => drafts.placeTyped(id, said);
  if (read) place();
  return { main, drafts, errors, place, drawCards, readRoom, heard, told: (...entries) => push({ projectId: 'p1', terminalId: id, conversation: 'A', entries }),
    team: (...seats) => drafts.nameTargets(id, seats.map(seat => ({ seat, name: seat, running: [], lastRunId: null }))), close: terminalId => closed(terminalId), leave: () => window.dispatchEvent(new Event('pagehide')), box: () => drafts.draftsOf(id).box,
    shown: (...ids) => workspaceShown([{ id: 'p1', terminals: ids.map(each => ({ id: each })) }]) };
}
const settle = async () => { for (let step = 0; step < 20; step++) await Promise.resolve(); };
const send = ({ drafts }) => { const { box } = drafts.draftsOf('t1'); drafts.emptyBox('t1'); return drafts.sendOut('t1', 'rs1', box); };

test('after a restart of the app the box has its words, quote, pictures and members back, and no message set aside', async t => {
  const file = folder(t), { drafts } = await startApp(t, file);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  drafts.setAside('t1', [{ ...drafts.blankDraft(), text: 'unsent' }]);
  drafts.writeBox('t1', { quote, images: [picture] });
  drafts.writeBox('t1', { text: 'half a sentence' });
  assert.doesNotMatch(onDisk(file), /half/, 'no key writes');
  t.mock.timers.tick(400);
  for (let start = 0; start < 2; start++) {
    const next = await startApp(t, file), { text, quote: back, images, targets, missing, nobody } = next.box();
    assert.deepEqual([text, back, images, targets, missing, nobody], ['half a sentence', quote, [picture], [], undefined, undefined]);
    assert.equal(next.drafts.draftsOf('t1').unsent.length, 0);
  }
  assert.doesNotMatch(onDisk(file), /unsent|data:image/);
  (await startApp(t, file)).drafts.writeBox('t1', { targets: [{ seat: 'backend', name: '后端' }] });
  const { targets, nobody } = (await startApp(t, file)).box();
  assert.deepEqual([targets.map(({ seat, name }) => [seat, name]), nobody], [[['backend', '后端']], undefined], 'words for a member never go to the lead by themselves');
});

test('words sent, deleted or of a terminal that is gone are not there after a restart', async t => {
  const ways = {
    sent: send, deleted: ({ drafts }) => drafts.writeBox('t1', { text: '' }), 'split closed': ({ shown }) => shown('t2'), 'main terminal closed': ({ close }) => close('t1'),
    'gone before the start': async ({ file }) => (await startApp(t, file, { id: 't2', has: id => id === 't2' })).shown('t2'),
  };
  for (const [name, end] of Object.entries(ways)) {
    const file = folder(t), app = await startApp(t, file);
    app.shown('t1', 't2'); app.drafts.writeBox('t1', { text: 'words' }); app.leave();
    assert.match(onDisk(file), /words/);
    await end({ file, ...app });
    assert.equal(onDisk(file), '', name);
    assert.equal((await startApp(t, file)).box().text, '', name);
  }
});

test('closing the main terminal takes its words, also ones typed at that moment, and nothing of its sends comes to the conversation after it', async t => {
  const file = folder(t), app = await startApp(t, file), sent = [], removed = [];
  let closeInMain;
  registerAppTerminal({ registerTerminalIpc: ({ removeTerminal }) => { closeInMain = removeTerminal; }, store: { removeTerminal: id => removed.push(id) }, fs, handoffFile: () => `${file}.handoff`,
    sessions: new Map(), nativeSpecs: new Map(), restorePlans: new Map(), startupErrors: new Map(), typedDrafts: app.main, send: (...args) => sent.push(args) }, { handle() {}, listen() {} });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  app.shown('t1'); app.drafts.writeBox('t1', { text: 'on its way' });
  const sending = send(app);
  app.drafts.writeBox('t1', { quote, text: 'words' }); app.drafts.writeBox('t1', { text: 'words more' });
  closeInMain('t1');
  assert.deepEqual([removed, sent, onDisk(file)], [['t1'], [['drafts:closed', 't1']], '']);
  app.close(sent[0][1]); t.mock.timers.tick(5000); app.leave(); app.drafts.answerSend(sending, '', 'refused', 'gone');
  assert.deepEqual([app.box().text, app.box().quote, app.drafts.draftsOf('t1').unsent.length, onDisk(file)], ['', null, 0, '']);
  app.drafts.writeBox('t1', { text: 'the next conversation' }); app.leave();
  assert.match(onDisk(file), /the next conversation/);
});

test('kept words the conversation has as sent since are dropped, whenever it says so; others stay, and what the owner wrote meanwhile keeps its place', async t => {
  const keep = typed => {
    const file = folder(t);
    t.mock.timers.enable({ apis: ['Date'], now: NOW }); createTypedDrafts({ file, has: () => true, report: assert.fail }).keep('t1', { quote: null, revision: 1, ...typed }); t.mock.timers.reset();
    return file;
  };
  const after = NOW + 5, open = (file, options) => startApp(t, file, options);
  for (const [typed, message, text] of [
    [{ text: ' go on \n' }, { text: 'go on', at: after }, ''], [{ text: 'go on' }, { text: 'go on', at: NOW - 1 }, 'go on'], [{ text: 'go on' }, { text: 'go on then', at: after }, 'go on'],
    [{ text: 'go on', nobody: true }, { text: '@总指挥 @后端 go on', at: after }, ''], [{ text: 'go on' }, { text: '@总指挥 go on', at: after }, 'go on']]) {
    const file = keep(typed), app = await open(file, { messages: [message] });
    assert.deepEqual([app.box().text, onDisk(file) !== ''], [text, text !== '']);
  }
  // Replayed without their times, messages have the time of this start.
  const now = Date.now();
  for (const [texts, text] of [[['first', 'go on'], ''], [['go on', 'something else'], 'go on']]) {
    const app = await open(keep({ text: 'go on' }), { messages: texts.map(each => ({ text: each, at: now })) });
    assert.equal(app.box().text, text);
  }
  const file = keep({ text: 'go on' }), late = await open(file);
  assert.equal(late.box().text, 'go on');
  late.place([{ text: 'go on', at: after }]);
  assert.deepEqual([late.box().text, onDisk(file)], ['', ''], 'its message was read only later');
  const changed = await open(keep({ text: 'go on' }));
  changed.drafts.writeBox('t1', { text: 'go on and on' }); changed.place([{ text: 'go on', at: after }]);
  assert.equal(changed.box().text, 'go on and on');
  const wrote = await open(keep({ text: 'go on' }), { read: false });
  wrote.drafts.writeBox('t1', { text: 'new' }); wrote.place();
  assert.deepEqual([wrote.box().text, wrote.drafts.draftsOf('t1').unsent.map(({ text }) => text)], ['new', ['go on']]);
});

test('after a restart an older copy never takes the place of newer words', async t => {
  const file = folder(t), sessionStorage = pageStorage(), first = await startApp(t, file, { sessionStorage }), copy = (version, text) => ({ version, text, images: [], undelivered: [] });
  first.drafts.writeBox('t1', { text: 'older' }); first.leave();
  const older = folder(t); fs.copyFileSync(file, older);
  first.drafts.writeBox('t1', { text: 'newer' }); first.leave();
  assert.equal((await startApp(t, older, { sessionStorage })).box().text, 'newer', 'the page’s own copy goes first');
  for (const read of [true, false]) for (const [version, text] of [[1, 'newer'], [99, 'main’s']]) {
    const again = folder(t); fs.copyFileSync(file, again);
    const app = await startApp(t, again, { read });
    app.drafts.restoreDrafts('t1', copy(version, 'main’s')); app.place();
    assert.deepEqual([app.box().text, app.drafts.draftsOf('t1').unsent.length], [text, 0]);
  }
  const app = await startApp(t, file); app.drafts.writeBox('t1', { text: 'typed since' }); app.drafts.restoreDrafts('t1', copy(99, 'main’s'));
  assert.equal(app.box().text, 'typed since');
  app.drafts.writeBox('t1', { text: 'x'.repeat(100_001) }); app.leave();
  assert.equal((await startApp(t, file)).box().text, '', 'words too long to keep leave no older ones');
});

test('a record that cannot be read or written stops nothing and leaves no older words, and it keeps 20 terminals', async t => {
  for (const broken of ['{', '{}', '[["t1"],["t1",{"text":1}],null]']) {
    const file = folder(t); fs.writeFileSync(file, broken);
    const app = await startApp(t, file);
    assert.equal(app.box().text, '');
    app.drafts.writeBox('t1', { text: 'words' }); app.leave();
    assert.equal((await startApp(t, file)).box().text, 'words');
  }
  const file = folder(t), app = await startApp(t, file), rename = fs.renameSync;
  app.drafts.writeBox('t1', { text: 'words' }); app.leave();
  fs.renameSync = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  try { app.drafts.writeBox('t1', { text: 'more words' }); app.leave(); } finally { fs.renameSync = rename; }
  assert.deepEqual([app.box().text, onDisk(file), app.errors.length], ['more words', '', 1]);
  for (let index = 0; index <= 20; index++) app.drafts.writeBox(`n${index}`, { text: `words ${index}` });
  app.leave();
  const texts = [];
  for (const id of ['n0', 'n1', 'n20']) texts.push((await startApp(t, file, { id })).box().text);
  assert.deepEqual(texts, ['', 'words 1', 'words 20']);
});

// A main process of its own that keeps words, takes them off and "sends" them, as the page's calls come, until it is killed with no chance to finish.
const WRITER = `const fs = require('node:fs'), [, module, file, wire] = process.argv, { createTypedDrafts } = require(module);
const record = createTypedDrafts({ file, has: () => true, report: error => { throw error; } });
for (let n = 1; ; n++) {
  record.keep('t1', { text: 'message ' + n, quote: null, revision: n }); fs.appendFileSync(wire, 'kept ' + n + '\\n');
  record.keep('t1', null); fs.appendFileSync(wire, 'sent ' + n + '\\n');
}`;
test('an app killed at any moment has no sent words back, and loses only what it was writing then', async t => {
  const runs = await Promise.all(Array.from({ length: 12 }, async (_, run) => {
    const file = folder(t), wire = `${file}.wire`, child = spawn(process.execPath, ['-e', WRITER, require.resolve('../electron/app/typed-drafts.cjs'), file, wire], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = ''; child.stderr.on('data', data => { said += data; });
    const ended = new Promise(resolve => child.once('exit', resolve));
    while (!onDisk(wire).includes('sent 3\n') && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, run * 7));
    child.kill('SIGKILL'); await ended;
    const last = onDisk(wire).trim().split('\n').at(-1), errors = [], found = createTypedDrafts({ file, has: () => true, report: error => errors.push(error) }).all().kept;
    return { said, last, errors, text: found[0]?.[1].text ?? null };
  }));
  for (const { said, last, errors, text } of runs) {
    const [state, number] = last.split(' ');
    assert.deepEqual([said, errors], ['', []]);
    // Killed between two lines of the wire, the record is at most one step ahead of it, never behind.
    assert.ok((state === 'sent' ? [null, `message ${+number + 1}`] : [`message ${number}`, null]).includes(text), `${last}: ${text}`);
  }
});

test('words in doubt in the box go at a start once the lead’s conversation has them, before or after they are in place, and stay for a member who may lack them', async t => {
  const lead = { seat: 'lead', name: 'lead', lead: true }, backend = { seat: 'backend', name: '后端' };
  for (const members of [false, true]) {
    const file = folder(t), app = await startApp(t, file), ways = members ? ['', 'backend'] : [''];
    const sent = app.drafts.sendOut('t1', 'rs1', { ...app.drafts.blankDraft(), text: 'maybe', targets: members ? [lead, backend] : [] }, ways);
    for (const way of ways) app.drafts.answerSend(sent, way, 'unknown');
    app.drafts.takeUnsent('t1', app.drafts.draftsOf('t1').unsent[0].id);
    const next = createTypedDrafts({ file, has: () => true, report: assert.fail }), [[, back]] = next.all().kept;
    assert.deepEqual([back.id, Object.keys(back.doubt), Object.values(back.doubt).every(Boolean), next.stands('t1')], [sent.messageId, ways, true, false]);
    // The message as main itself kept it is the same one: it is shown once.
    assert.equal(next.giveBack({ terminalId: 't1', unsure: true, message: { clientMessageId: sent.messageId, text: 'maybe' } }), true);
    assert.equal(next.all().kept[0][1].returned, undefined);
    for (const read of [true, false]) {
      const copy = folder(t); fs.copyFileSync(file, copy);
      const receipts = { [sent.messageId]: 'consumed' }, page = await startApp(t, copy, { read, receipts });
      page.drafts.hearLead('t1', () => null); page.place();
      assert.deepEqual([page.box().text, page.box().doubt && Object.keys(page.box().doubt), page.box().targets.map(({ seat }) => seat)], members ? ['maybe', ['backend'], ['backend']] : ['', undefined, []]);
    }
    next.arrived('t1', sent.messageId);
    assert.deepEqual([next.unsure('t1'), next.all().kept.map(([, { text, doubt }]) => [text, Object.keys(doubt)])], [[], members ? [['maybe', ['backend']]] : []]);
  }
});

test('a doubt main and the page both keep is one message, and one that cannot be read is still a doubt', async t => {
  const file = folder(t), app = await startApp(t, file), sent = app.drafts.sendOut('t1', 'rs1', { ...app.drafts.blankDraft(), text: 'maybe', quote });
  app.drafts.answerSend(sent, '', 'unknown');
  const main = createTypedDrafts({ file, has: () => true, report: assert.fail });
  assert.equal(main.stands('t1'), false);
  assert.equal(main.giveBack({ terminalId: 't1', unsure: true, message: { clientMessageId: sent.messageId, text: 'maybe' } }), true);
  assert.deepEqual([main.stands('t1'), main.all().kept[0][1].returned.map(({ id, quote: of, doubt }) => [id, of, !!doubt['']])], [true, [[sent.messageId, quote, true]]]);
  await startApp(t, file).then(next => next.drafts.writeBox('t1', { text: 'typed' }));
  const damaged = JSON.parse(onDisk(file)); damaged[0][1].returned[0].doubt = 1; fs.writeFileSync(file, JSON.stringify(damaged));
  assert.ok(createTypedDrafts({ file, has: () => true, report: assert.fail }).all().kept[0][1].returned[0].doubt['']);
});

test('one that does not wait is taken back and those that wait still go; those behind one that waits stay', async t => {
  const { drafts } = await startApp(t, folder(t)), waits = () => drafts.draftsOf('t1').unsent.map(({ text, waits: turn, stands }) => [text, !!turn, stands]);
  drafts.setAside('t1', [{ ...drafts.blankDraft(), id: 'older', text: 'older' }, ...['one', 'two'].map(id => ({ ...drafts.blankDraft(), id, text: id, waits: [] }))]);
  drafts.takeUnsent('t1', 'older'); assert.deepEqual(waits(), [['one', true, undefined], ['two', true, undefined]]);
  drafts.takeUnsent('t1', 'one'); assert.deepEqual(waits(), [['two', false, 'before'], ['older', false, undefined]]);
});

// Main's record of a message in its room: each member's word, with why.
const said = (id, words) => ({ id, conversation: 'A', roomId: 't1', segmentId: 's1', turnId: null, at: 1, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: 'maybe' }],
  deliveries: Object.entries(words).map(([seat, status]) => ({ target: seat.startsWith('run:') ? { runId: seat.slice(4) } : { seat }, runId: null, status, ...(status === 'failed' && { reason: 'was stopped' }) })) });
const member = seat => ({ seat, name: seat }), LEADER = { seat: 'lead', name: 'lead', lead: true }, COPY = { seat: 'backend#2', name: 'backend #2', copy: { runId: 'two', of: 'backend', title: 'x' } };
// A message in doubt for all of these, as a quit leaves it on the disk; boxed: it was in the box again.
async function doubted(t, targets, boxed) {
  const file = folder(t), app = await startApp(t, file), ways = targets.map(app.drafts.wayOf), sent = app.drafts.sendOut('t1', 'rs1', { ...app.drafts.blankDraft(), text: 'maybe', quote, targets }, ways);
  for (const way of ways) app.drafts.answerSend(sent, way, 'unknown');
  if (boxed) app.drafts.takeUnsent('t1', app.drafts.draftsOf('t1').unsent[0].id);
  return { file, sent };
}
const listed = ({ drafts }) => { const { box, unsent } = drafts.draftsOf('t1');
  return [...box.text ? [box] : [], ...unsent].map(({ text, quote: of, targets, why = {}, doubt = {} }) => [text, of, targets.map(drafts.wayOf), why, Object.keys(doubt)]); };

test('after a restart the room settles each member’s doubt by itself, in the list and in the box, whichever is read first, and what is settled stays so at the next start', async t => {
  const targets = [member('backend'), member('frontend'), COPY];
  for (const boxed of [false, true]) for (const early of [true, false]) {
    const { file, sent } = await doubted(t, targets, boxed), words = said(sent.roomId, { backend: 'delivered', frontend: 'failed', 'run:two': 'unknown' });
    const app = await startApp(t, file, { room: early ? [words] : [] }), name = `boxed: ${boxed}, early: ${early}`;
    if (!early) { assert.deepEqual(listed(app), [['maybe', quote, ['backend', 'frontend', 'run:two'], {}, ['backend', 'frontend', 'run:two']]], name); app.told(words); app.told(words); }
    const left = [['maybe', quote, ['frontend', 'run:two'], { frontend: 'was stopped' }, ['run:two']]];
    assert.deepEqual([listed(app), app.drafts.mayHaveArrived([app.box(), ...app.drafts.draftsOf('t1').unsent].find(({ text }) => text))], [left, true], name);
    // The room itself offers who refused it, so only the doubt is kept on; it is settled at any later start.
    const next = await startApp(t, file, { room: [] });
    assert.deepEqual(listed(next), [['maybe', quote, ['run:two'], {}, ['run:two']]], name);
    next.told(said(sent.roomId, { 'run:two': 'delivered' }));
    assert.deepEqual([listed(next), onDisk(file)], [[], ''], name);
  }
});

test('the room settles a doubt whichever view reads it first, before or after the drafts are in place, with no conversation view yet, over a restart and a reload', async t => {
  for (const boxed of [false, true]) for (const reload of [false, true]) for (const early of [true, false]) {
    const { file, sent } = await doubted(t, [member('backend'), member('frontend')], boxed), sessionStorage = pageStorage(), name = `boxed: ${boxed}, reload: ${reload}, early: ${early}`;
    if (reload) await startApp(t, file, { sessionStorage });
    const words = [said(sent.roomId, { backend: 'delivered', frontend: 'failed' })], app = await startApp(t, file, { sessionStorage, cards: false, ...(early && { room: words }) });
    if (!early) { assert.deepEqual(listed(app)[0][4], ['backend', 'frontend'], name); await app.readRoom(words); }
    await settle();
    const left = [['maybe', quote, ['frontend'], { frontend: 'was stopped' }, []]];
    assert.deepEqual(listed(app), left, name);
    app.drawCards(); app.drawCards(); app.told(...words);
    assert.deepEqual([listed(app), app.heard.size], [left, 1], name);
  }
});

test('two unsent entries of one message are each settled by the room, in the box or listed, over a restart and a reload, before or after the box is in place', async t => {
  for (const place of ['first in the box', 'second in the box', 'both listed']) for (const reload of ['none', 'placed', 'unplaced']) for (const [one, other] of [['backend', 'frontend'], ['frontend', 'backend']]) {
    const file = folder(t), first = await startApp(t, file, { room: [] }), { drafts } = first, sessionStorage = pageStorage(), name = [place, reload, one].join();
    const { roomId } = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'maybe', quote, targets: [member('backend'), member('frontend')] }, ['backend', 'frontend']);
    const take = () => drafts.takeUnsent('t1', drafts.draftsOf('t1').unsent.at(-1).id);
    first.told(said(roomId, { backend: 'unknown' })); take(); first.told(said(roomId, { frontend: 'unknown' }));
    if (place === 'both listed') drafts.setAside('t1', [{ ...drafts.blankDraft(), text: 'another' }]);
    if (place !== 'first in the box') take();
    if (reload !== 'none') await startApp(t, file, { sessionStorage, read: reload === 'placed' });
    const app = await startApp(t, file, { sessionStorage }), ways = () => listed(app).filter(([text]) => text === 'maybe').map(([, , to, , doubt]) => [to, doubt]);
    assert.deepEqual(ways().sort(), [[['backend'], ['backend']], [['frontend'], ['frontend']]], name);
    await app.readRoom([said(roomId, { [one]: 'delivered', [other]: 'unknown' })]);
    assert.deepEqual(ways(), [[[other], [other]]], name);
    app.told(said(roomId, { [other]: 'delivered' })); assert.deepEqual(ways(), [], name);
  }
});

test('of a message to the lead and a member each is settled by its own record, in either order, over a reload too', async t => {
  for (const leadFirst of [true, false]) for (const boxed of [false, true]) {
    const { file, sent } = await doubted(t, [LEADER, member('backend')], boxed), receipts = {}, sessionStorage = pageStorage();
    await startApp(t, file, { room: [], sessionStorage });
    const app = await startApp(t, file, { room: [], receipts, sessionStorage });
    const lead = () => { receipts[sent.messageId] = 'consumed'; app.drafts.hearLead('t1', () => null); }, room = () => app.told(said(sent.roomId, { backend: 'delivered' }));
    (leadFirst ? lead : room)();
    assert.deepEqual(listed(app), [['maybe', quote, [leadFirst ? 'backend' : ''], {}, [leadFirst ? 'backend' : '']]]);
    (leadFirst ? room : lead)();
    assert.deepEqual([listed(app), onDisk(file)], [[], '']);
  }
});

test('a doubt nobody can settle stays with its warning: of beta.11 and beta.12, with a room id that cannot be read, or of a message the room does not know; the owner’s own changes make it theirs', async t => {
  for (const change of [row => { delete row.room; }, row => { row.room = 1; }, () => {}]) {
    const { file, sent } = await doubted(t, [member('backend')]), rows = JSON.parse(onDisk(file));
    assert.equal(rows[0][1].returned[0].room, sent.roomId);
    change(rows[0][1].returned[0]); fs.writeFileSync(file, JSON.stringify(rows));
    for (let start = 0; start < 2; start++) assert.deepEqual(listed(await startApp(t, file, { room: [said('another', { backend: 'delivered' })] })), [['maybe', quote, ['backend'], {}, ['backend']]]);
  }
  const { file, sent } = await doubted(t, [member('backend')], true), app = await startApp(t, file, { room: [] });
  assert.deepEqual([...app.drafts.draftsOf('t1').rooms], [[sent.roomId, ['backend']]], 'the room offers no second way to send it');
  app.drafts.writeBox('t1', { text: 'other words' }); app.told(said(sent.roomId, { backend: 'delivered' }));
  assert.deepEqual(listed(app), [['other words', quote, ['backend'], {}, []]]);
  assert.equal(JSON.parse(onDisk(file))[0][1].room, undefined);
});

test('a member in doubt the team has no more stays named and off the message, and one that is left alone in it leaves it for nobody, never for the lead', async t => {
  for (const [first, left] of [['backend', [[], ['gone'], true]], ['gone', [['backend'], undefined, undefined]]]) for (const again of [false, true]) {
    const { file, sent } = await doubted(t, [member('backend'), member('gone')]);
    let app = await startApp(t, file, { room: [] }); app.team('lead', 'backend');
    if (again) { app = await startApp(t, file, { room: [] }); app.team('lead', 'backend'); }
    app.told(said(sent.roomId, { [first]: 'delivered' }));
    const [{ targets, gone, nobody }] = app.drafts.draftsOf('t1').unsent;
    assert.deepEqual([targets.map(({ seat }) => seat), gone, nobody], left);
    app.told(said(sent.roomId, { backend: 'delivered', gone: 'delivered' }));
    assert.deepEqual([listed(app), onDisk(file)], [[], '']);
  }
});

test('any number of messages in doubt leaves room for one main gives back', t => {
  const main = createTypedDrafts({ file: folder(t), has: () => true, report: assert.fail }), row = id => ({ id, text: id, quote: null });
  main.keep('t1', { text: '', quote: null, revision: 1, returned: Array.from({ length: 12 }, (_, index) => ({ ...row(`m${index}`), doubt: { [index % 2 ? '' : 'backend']: 'why' } })) });
  assert.equal(main.giveBack({ terminalId: 't1', message: { clientMessageId: 'back', text: 'back' } }), true);
  assert.deepEqual([main.all().kept[0][1].returned.length, main.stands('t1')], [13, true]);
});
