// Pictures, a video and files in the box of a pane whose conversation has not begun: they go with the first message, or on with the words into the conversation that
// opens. The box is the real one over the real drafts, and so is the conversation that takes the pane over (attach-box.cjs); main and the readers are fakes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { clip, openBox, own, pageStorage, pictureReader, settle } = require('./helpers/attach-box.cjs');
const { withNotes } = require('../src/shared/message-notes.ts');

const none = () => null, ok = value => ({ ok: true, value }), REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, SRC = 'src/features/';
const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) }, words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '') };
const store = { './native-store.ts': { refreshNativeSession: async () => true, resolveSwitch: none, useNativeEntry: none, takeHandoff: none } };
const file = (type, name) => ({ type, name, size: 4 }), PNG = file('image/png', 'a.png'), MP4 = file('video/mp4', 'demo.mp4'), PDF = file('application/pdf', 'a.pdf');
const PDF_TAKEN = { name: 'a.pdf', size: 4, path: 'C:\\a.pdf' };
const real = file => require(`../${file}`), page = () => rendererLoader({ './i18n': words, ...store, ...icons }, REAL);

// load: the modules of the window, the page's own ones for one loaded anew. disk: what main keeps over a restart. started: what main was asked to start; answer: main's answer to the newest start.
async function pane(t, terminalId, { load = real, sessionStorage, disk, terminals = [{ id: terminalId, sessionId: null, status: 'stopped' }], ...given } = {}) {
  const started = [], reads = [], takes = [], view = { started, reads, takes, expanded: 0 };
  const nativeSession = { resume: id => { started.push(id); return new Promise(resolve => { view.answer = resolve; }); },
    ...(disk && { typedDrafts: async () => ok({ started: Date.now(), kept: [...disk].map(([id, typed]) => [id, { at: 1, talked: false, ...structuredClone(typed) }]) }),
      keepTyped: async (id, typed) => { if (typed) disk.set(id, structuredClone(typed)); else disk.delete(id); return ok([]); } }) };
  stubGlobals(t, { document: { activeElement: null }, window: Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession, getFilePath: ({ name }) => `C:\\${name}`, onRouting: () => none,
    routingSeats: async () => ({ lead: 'l', effective: { l: { model: 'opus' } } }), getState: async () => ok({ projects: [{ id: 'p1', terminals }] }), addTerminal: async () => ok(`${terminalId}-split`) } }) },
  () => view.close());
  const drafts = view.drafts = load(`${SRC}native-session/draft-handoff.ts`), first = view.first = load('src/shared/first-message.ts');
  const reader = list => (...args) => new Promise((resolve, reject) => { list.push({ args, resolve, reject }); });
  const harness = hookHarness(`${SRC}terminal/LeadStart.tsx`, { ...store, ...icons, './i18n': words, './draft-handoff.ts': drafts, './first-message.ts': first,
    './draft-reads.ts': load(`${SRC}native-session/draft-reads.ts`), './unsent-list.ts': load(`${SRC}native-session/unsent-list.ts`), './lead-starts.ts': load(`${SRC}terminal/lead-starts.ts`),
    './native-pictures.ts': page()(`${SRC}native-session/native-pictures.ts`), './attached-files': { MAX_FILES: 10, takeFiles: reader(takes) },
    './video-frames.ts': { isVideo: ({ type }) => type.startsWith('video/'), readVideo: reader(reads) },
    './cli-names': { cliNames: none }, './UserAvatar': {}, './RoomHistory': {}, './voice-input': { dictateInto: () => none }, './VoiceButton': {},
    './useFittingHint': { fullHintProps: () => ({}), useFittingHint: none }, './feed-parts': { memberLabel: none, markedWords: text => text, missedWords: none, withQuote: (_, text) => text,
      localFilePath: async () => null, pastedPicture: page()(`${SRC}reading/image-input.ts`).pastedPicture, UserMessage: 'user-message', UserImages: 'user-images' } });
  const props = { terminalId, projectId: 'p1', agents: { claude: { installed: true } }, armed: false, split: true, onAction: async result => (await result).value, onNewTerminal() {},
    onExpand: () => { view.expanded++; }, ...given };
  let open = true;
  const all = () => elements(harness.render('LeadStart', props).result), find = test => all().find(node => test(node.props, node.type))?.props, box = () => find((_, type) => type === 'textarea');
  const run = async () => { for (let round = 0; round < 3; round++) { all(); await settle(); } return view; };
  Object.assign(view, { all, find, box, run, props, close: () => { if (open) harness.dispose(); open = false; },
    pick: async (...files) => { find(({ type }) => type === 'file').onChange({ target: { files, value: 'x' } }); await run(); },
    drop: async (...files) => { find(({ onDrop }) => onDrop).onDrop({ preventDefault() {}, dataTransfer: { types: ['Files'], files } }); await run(); },
    paste: async (...files) => { box().onPaste({ preventDefault() {}, clipboardData: { getData: () => '', items: files.map(each => ({ kind: 'file', type: each.type, getAsFile: () => each })) } }); await run(); },
    type: value => { box().onChange({ target: { value } }); all(); }, enter: async () => { box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await run(); },
    sent: () => find((_, type) => type === 'user-message'), chips: () => find((_, type) => type?.name === 'FileChips'), back: () => all().filter(({ props: { children } }) => children === '取回'),
    texts: () => all().flatMap(({ props: { children } }) => children).filter(child => typeof child === 'string').join('|'),
    kept: (id = props.terminalId) => { const { text, images, clip: film, files } = drafts.draftsOf(id).box; return [text, images.length, film?.name, files.map(({ name }) => name)]; } });
  return run();
}
const EMPTY = ['', 0, undefined, []], WHOLE = ['look', 1, 'demo.mp4', ['a.pdf']];
// The box with words, a picture, a video and a file, all read.
async function filled(t, id, given) {
  pictureReader(t);
  const view = await pane(t, id, given);
  view.type('look'); await view.paste(PNG); await view.drop(MP4); await view.pick(PDF);
  view.reads[0].resolve(clip()); view.takes[0].resolve({ files: [PDF_TAKEN], error: null });
  return view.run();
}
const message = withNotes('look', { clip: clip(), files: [PDF_TAKEN] }, 2);

test('a small card’s box takes a pasted picture, a dropped video and a picked file, starts nothing and never expands; clearing the words leaves them', async t => {
  const view = await filled(t, 'sa-take');
  assert.deepEqual([view.kept(), view.chips().files, view.started, view.expanded, view.takes[0].args[0]], [WHOLE, [PDF_TAKEN], [], 0, 'sa-take']);
  view.type('');
  assert.deepEqual([view.kept(), view.box().value], [['', 1, 'demo.mp4', ['a.pdf']], '']);
  view.chips().onRemove(PDF_TAKEN);
  assert.deepEqual(view.kept(), ['', 1, 'demo.mp4', []]);
});

test('sent, all of it shows as the message, starts the CLI once, and the conversation that opens sends it whole and once', async t => {
  const view = await filled(t, 'sa-send'); await view.enter(); await view.enter();
  assert.deepEqual([view.started, view.kept(), view.sent().text, view.sent().images.length, view.back().length], [['sa-send'], EMPTY, message, 3, 0]);
  view.close();
  const talk = openBox(t, 'sa-send'); talk.all(); await settle(); talk.reopen(); await settle();
  assert.deepEqual([talk.sends.map(({ text, images }) => [text, images.length]), talk.rows()], [[[message, 3]], []]);
});

test('pictures alone are a message, and one sent before the installed CLIs are known goes once they are', async t => {
  pictureReader(t);
  const view = await pane(t, 'sa-known', { agents: null }); await view.paste(PNG); await view.enter();
  assert.deepEqual([view.sent().images, view.started], [[own], []]);
  view.props.agents = { claude: { installed: true } }; await view.run();
  assert.deepEqual([view.sent().images, view.started], [[own], ['sa-known']]);
});

test('a message sent while its file is still read starts the CLI and goes when that is done; one whose read fails is not sent and says why', async t => {
  for (const error of [null, '没有附加：a.pdf。太大。']) {
    const id = error ? 'sa-failed' : 'sa-reading', view = await pane(t, id);
    view.type('look'); await view.pick(PDF); await view.enter();
    assert.deepEqual([view.started, view.back().length, view.texts().includes('正在添加文件，完成后自动发送。')], [[id], 1, true]);
    view.close(); const talk = openBox(t, id); talk.all(); await settle();
    assert.deepEqual(talk.sends, []);
    view.takes[0].resolve({ files: error ? [] : [PDF_TAKEN], error }); await settle();
    assert.deepEqual([talk.sends.map(({ text }) => text), talk.rows()], error ? [[], [['look', error]]] : [[withNotes('look', { clip: null, files: [PDF_TAKEN] }, 1)], []]);
  }
});

test('a start that fails brings it back whole: into the empty box, or into the list where the owner wrote something since', async t => {
  for (const typed of ['', 'since']) {
    const view = await filled(t, `sa-back${typed}`); await view.enter(); if (typed) view.type(typed);
    view.answer({ ok: false, error: '启动失败。' }); await view.run();
    assert.match(view.texts(), /启动失败。/);
    assert.deepEqual([view.kept(), view.back().length, view.sent()], [typed ? ['since', 0, undefined, []] : WHOLE, typed ? 1 : 0, undefined]);
    if (typed) { view.back()[0].props.onClick(); assert.deepEqual([view.kept(), view.drafts.draftsOf(view.props.terminalId).unsent.map(({ text }) => text)], [WHOLE, ['since']]); }
  }
});

test('what is attached and not sent goes on in the conversation that opens, also in the split a small card’s start added, where its reading ends', async t => {
  const id = 'sa-split', view = await pane(t, id, { terminals: [{ id, sessionId: 's1', status: 'shell' }] });
  view.type('go'); await view.enter();
  view.type('next'); await view.pick(PDF); view.close();
  view.takes[0].resolve({ files: [PDF_TAKEN], error: null }); await settle();
  assert.deepEqual([view.kept(`${id}-split`), view.kept(id), view.expanded], [['next', 0, undefined, ['a.pdf']], EMPTY, 0]);
});

test('a message sent with a file goes along to the split its start adds, and comes back to the card’s box when that start fails', async t => {
  const id = 'sa-moved', view = await filled(t, id, { terminals: [{ id, sessionId: 's1', status: 'shell' }] }); await view.enter();
  assert.deepEqual([view.started, view.sent().text, view.drafts.draftsOf(id).unsent.length], [[`${id}-split`], message, 0]);
  view.answer({ ok: false, error: '启动失败。' }); await view.run();
  assert.deepEqual([view.kept(), view.drafts.draftsOf(`${id}-split`).unsent.length], [WHOLE, 0]);
});

test('a reload brings back what the box held; a message whose CLI was still starting waits in the list and is never sent by itself', async t => {
  const sessionStorage = pageStorage(), view = await filled(t, 't1', { load: page(), sessionStorage });
  const next = await pane(t, 't1', { load: page(), sessionStorage });
  assert.deepEqual([next.kept(), next.box().value, next.chips().files.length], [WHOLE, 'look', 1]);
  await next.enter();
  const last = await pane(t, 't1', { load: page(), sessionStorage });
  assert.deepEqual([last.started, last.kept(), last.back().length, last.sent()], [[], EMPTY, 1, undefined]);
  assert.match(last.texts(), /上次中断时这条消息还没有发出。请取回后再发。/);
  last.back()[0].props.onClick(); assert.deepEqual(last.kept(), WHOLE);
});

test('what was still read as the page ended is said in the list, and once taken back beside the box, until something is attached again', async t => {
  const sessionStorage = pageStorage(), view = await pane(t, 't1', { load: page(), sessionStorage }), lost = '“a.pdf”没有添加完，请重新附加。';
  view.type('look'); await view.pick(PDF);
  const next = await pane(t, 't1', { load: page(), sessionStorage });
  assert.deepEqual([next.kept(), next.back().length, next.texts().includes(lost)], [EMPTY, 1, true]);
  next.back()[0].props.onClick(); await next.run();
  assert.deepEqual([next.box().value, next.back().length, next.find(({ role }) => role === 'alert').children], ['look', 0, lost]);
  await next.pick(PDF); assert.equal(next.find(({ role }) => role === 'alert'), undefined);
});

test('a CLI that cannot start keeps the attachments in the box and sends nothing', async t => {
  const view = await filled(t, 'sa-none', { agents: { claude: { installed: false } } }); await view.enter();
  assert.deepEqual([view.kept(), view.started, view.sent()], [WHOLE, [], undefined]);
});

const RESTART = /上次中断时这条消息还没有发出。请取回后再发。/, UNSURE = '送达状态未知，重发可能重复';
test('words alone sent while the CLI starts are in the same pane’s list after a reload or a restart, and are never sent by themselves', async t => {
  for (const kept of [{ sessionStorage: pageStorage() }, { disk: new Map() }]) {
    const view = await pane(t, 't1', { load: page(), ...kept }); view.type(' hello '); await view.enter();
    assert.deepEqual([view.started, view.sent().text, view.kept(), view.back().length], [['t1'], 'hello', EMPTY, 0], 'a start shows as it did');
    for (let round = 0; round < 2; round++) {
      const next = await pane(t, 't1', { load: page(), ...kept });
      assert.deepEqual([next.started, next.sent(), next.kept(), next.drafts.draftsOf('t1').unsent.map(({ text, stands }) => [text, stands])], [[], undefined, EMPTY, [['hello', 'restart']]]);
      assert.match(next.texts(), RESTART);
      if (!round) continue;
      next.back()[0].props.onClick(); assert.deepEqual([next.kept(), next.back().length], [['hello', 0, undefined, []], 0]);
    }
  }
});

test('words alone that a conversation took, or that came back to the box, leave no copy in the list; those of a split are the split’s', async t => {
  for (const [end, box, there] of [['taken', '', []], ['failed', 'hello', []], ['moved', '', ['hello']]]) {
    const sessionStorage = pageStorage(), id = there.length ? 't1-split' : 't1', terminals = [{ id: 't1', sessionId: there.length ? 's1' : null, status: there.length ? 'shell' : 'stopped' }];
    const view = await pane(t, 't1', { load: page(), sessionStorage, terminals }); view.type('hello'); await view.enter();
    if (end === 'taken') assert.equal(view.first.takeFirstMessage('t1').text, 'hello');
    if (end === 'failed') { view.answer({ ok: false, error: '启动失败。' }); await view.run(); }
    const { drafts } = await pane(t, 't1', { load: page(), sessionStorage }), unsentOf = pane => drafts.readPane(pane).unsent.map(({ text }) => text);
    assert.deepEqual([drafts.draftsOf('t1').box.text, unsentOf(id), there.length ? unsentOf('t1') : []], [box, there, []], end);
  }
});

test('one that may have been delivered says so in the box once taken back, also when its start fails or the page reloads, until it is emptied', async t => {
  for (const files of [[], [PDF_TAKEN]]) {
    const sessionStorage = pageStorage(), view = await pane(t, 't1', { load: page(), sessionStorage }), { drafts } = view, warns = each => each.texts().includes(UNSURE);
    drafts.writeBox('t1', { text: 'maybe', files }); const draft = drafts.draftsOf('t1').box; drafts.emptyBox('t1');
    drafts.answerSend(drafts.sendOut('t1', 'before', draft), drafts.LEAD, 'unknown'); await view.run();
    view.back()[0].props.onClick(); await view.run();
    assert.deepEqual([view.box().value, view.back().length, warns(view)], ['maybe', 0, true]);
    await view.enter(); assert.deepEqual([view.started, view.box().value, warns(view)], [['t1'], '', false]);
    const next = await pane(t, 't1', { load: page(), sessionStorage }); assert.deepEqual([next.back().length, warns(next)], [1, true]);
    next.back()[0].props.onClick(); await next.enter(); next.answer({ ok: false, error: '启动失败。' }); await next.run();
    assert.deepEqual([next.box().value, warns(next)], ['maybe', true]);
    next.type(''); assert.equal(warns(next), false);
  }
});

test('one an earlier start left in doubt warns in the box too, and sent again it is on the disk until it goes', async t => {
  const disk = new Map([['t1', { text: '', quote: null, revision: 1, returned: [{ id: 'm1', text: 'maybe', quote: null, doubt: { '': 'nobody can tell' } }] }]]);
  const view = await pane(t, 't1', { load: page(), disk }); view.back()[0].props.onClick(); await view.run();
  assert.ok(view.texts().includes(UNSURE));
  await view.enter();
  assert.deepEqual([view.started, disk.get('t1').returned.map(({ id, text, stands }) => [id, text, stands])], [['t1'], [['m1', 'maybe', 'restart']]]);
  // The same of one this window sent before: that nobody knows of it keeps no message off the disk that the owner sent again.
  const { drafts } = view, send = drafts.sendOut('t2', 'before', { ...drafts.blankDraft(), text: 'again' });
  drafts.answerSend(send, drafts.LEAD, 'unknown'); drafts.takeInPane('t2', drafts.draftsOf('t2').unsent[0].id, (_, text) => text); drafts.sendFirst('t2', 't2', false);
  assert.deepEqual(disk.get('t2').returned.map(({ text, stands }) => [text, stands]), [['again', 'restart']]);
});

const disk = t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-start-')), file = path.join(directory, 'typed-drafts.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Main's real record, read anew at every start; page: what a window over it is given.
  return () => {
    const main = createTypedDrafts({ file, has: () => true, report: assert.fail });
    return { main, disk: { [Symbol.iterator]: () => main.all().kept[Symbol.iterator](), set: main.keep, delete: id => main.keep(id, null) } };
  };
};
const doubted = (drafts, id = 't1', more = {}) => {
  const send = drafts.sendOut(id, 'before', { ...drafts.blankDraft(), text: 'maybe', ...more });
  drafts.answerSend(send, drafts.LEAD, 'unknown');
  return send;
};

test('an older entry taken back leaves the first message to go with the start, also before the installed CLIs are known', async t => {
  for (const known of [true, false]) for (const file of [true, false]) {
    const id = `sa-older-${known}-${file}`, view = await pane(t, id, known ? {} : { agents: null }), { drafts } = view;
    drafts.setAside(id, [{ ...drafts.blankDraft(), text: 'older' }]);
    if (file) drafts.writeBox(id, { text: 'first', files: [PDF_TAKEN] }); else { doubted(drafts, id, { text: 'first' }); drafts.takeInPane(id, drafts.draftsOf(id).unsent[1].id, (_, text) => text); }
    await view.run(); await view.enter();
    view.back()[0].props.onClick(); await view.run();
    assert.deepEqual([view.box().value, view.back().length, !!view.sent()], ['older', 0, true]);
    view.props.agents = { claude: { installed: true } }; await view.run();
    assert.deepEqual(view.started, [id]);
    view.close(); const talk = openBox(t, id); talk.all(); await settle();
    assert.deepEqual([talk.sends.map(({ text }) => text.split('\n')[0]), talk.rows(), drafts.draftsOf(id).box.text], [['first'], [], 'older']);
  }
});

test('one that may have been delivered warns after a quit too: in the list, in the box, and sent again while the CLI starts; changed or emptied it does not', async t => {
  for (const how of ['listed', 'in the box', 'sent again']) for (const earlier of [false, true]) {
    const start = disk(t), first = start();
    if (earlier) first.main.giveBack({ terminalId: 't1', unsure: true, message: { clientMessageId: 'm1', text: 'maybe' } });
    const view = await pane(t, 't1', { load: page(), ...first }), sent = earlier ? { messageId: 'm1' } : doubted(view.drafts); await view.run();
    if (how !== 'listed') { view.back()[0].props.onClick(); await view.run(); }
    if (how === 'sent again') await view.enter();
    for (let round = 0; round < 2; round++) {
      const again = start(), next = await pane(t, 't1', { load: page(), ...again }), { box, unsent } = next.drafts.draftsOf('t1'), all = [box, ...unsent].filter(({ text }) => text);
      assert.deepEqual([next.started, next.sent(), all.map(({ id, text }) => [id, text]), box.text], [[], undefined, [[sent.messageId, 'maybe']], how === 'in the box' ? 'maybe' : ''], how);
      assert.ok(next.drafts.mayHaveArrived(all[0]), how);
      if (how === 'in the box') assert.ok(next.texts().includes(UNSURE));
      assert.deepEqual(again.main.unsure('t1'), [sent.messageId], 'main looks for it in the saved conversation');
      if (!round) continue;
      if (how !== 'in the box') { next.back()[0].props.onClick(); await next.run(); assert.ok(next.texts().includes(UNSURE)); }
      next.type('other words');
      window.dispatchEvent(new Event('pagehide'));
      const last = start(), changed = await pane(t, 't1', { load: page(), ...last });
      assert.deepEqual([changed.box().value, changed.texts().includes(UNSURE), last.main.unsure('t1')], ['other words', false, []]);
    }
  }
});
