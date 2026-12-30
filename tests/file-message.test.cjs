// Files that go with a message: the order of the notes in its text, the draft that holds them, the box that takes them and the cards of the sent message.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { clip, folder, openBox, own, picture, pictureReader, settle, startApp } = require('./helpers/attach-box.cjs');
const { validHandoff } = require('../electron/features/native-session/validate.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const { together, apart } = require('../src/features/native-session/draft-clip.ts');
const { withNotes, splitNotes, apartNotes, excerptShown, excerptWords } = require('../src/shared/message-notes.ts');
const { withQuote, ownWords, splitQuote } = require('../src/features/reading/message-quote.ts');

globalThis.document.getElementById ??= () => null;
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['qa', { name: '测试', custom: false }]]), conductor: true, lead: 'lead' };
const parts = { '@phosphor-icons/react': icons, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names },
  './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) } }, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, load = rendererLoader(parts, REAL);
before(() => load('src/shared/i18n.ts').applyLanguage('zh'));
const draw = (type, props) => renderToStaticMarkup(React.createElement(type, props));

const file = (name, more) => ({ name, size: 1536, path: `C:\\docs\\${name}`, ...more }), pdf = file('report.pdf'), src = { name: 'src', size: null, path: 'C:\\docs\\src', folder: true };

test('quote, words, video and files stand in one order and come apart the same for every reader', () => {
  const words = withQuote('旧话', '看看这个', '前端'), sent = withNotes(words, { clip: clip(), files: [pdf, src] }, 2), images = [own, ...clip().sheets];
  assert.ok(sent.indexOf('旧话') < sent.indexOf('看看这个') && sent.indexOf('看看这个') < sent.indexOf('[Video "') && sent.indexOf('[Video "') < sent.indexOf('[Attached files.'));
  const parts = apartNotes(sent, images);
  assert.deepEqual([parts.text, parts.images, parts.sheets, parts.files, parts.video.name], [words, [own], clip().sheets, [pdf, src], 'demo.mp4']);
  assert.deepEqual([ownWords(sent), splitQuote(splitNotes(sent).text).rest], ['看看这个', '看看这个']);
  assert.deepEqual(splitNotes('只有字'), { text: '只有字', video: null, files: [] });
  const draft = { text: 'look', images: [own], clip: clip({ poster: clip().sheets[0] }), files: [pdf] };
  assert.deepEqual(apart(together(draft)), draft);
  assert.deepEqual(apart({ ...together(draft), images: [own], missing: 0 }), { text: 'look', images: [own], clip: null, files: [pdf], missing: 2 }, 'a lost video costs no file');
});

test('the list of earlier conversations names them by their words, or by what was attached, never by the note', async t => {
  const titles = [withNotes('看看', { clip: null, files: [pdf] }, 1), withNotes('', { clip: null, files: [pdf] }, 1), withNotes('', { clip: clip(), files: [] }, 1), null];
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession: { history: async () => ({ ok: true, value: { nextCursor: null,
    sessions: titles.map((title, id) => ({ id: `${id}`, title: title?.replace(/\s+/g, ' ').slice(0, 60) ?? null, at: null })) } }) } } }),
    ResizeObserver: class { observe() {} disconnect() {} } }, () => view.dispose());
  const view = hookHarness('src/features/native-session/EarlierConversations.tsx', { ...parts, './i18n': { t: text => text, currentLanguage: () => 'zh' }, './useComposerActions.ts': {}, './time': load('src/shared/time.ts'),
    './panel-keys.ts': { showPanel: () => () => {}, escapeFrom: () => 'view' } });
  const rows = () => elements(view.render('EarlierConversations', { agent: 'claude', terminalId: 't', sessionId: 's', onOpen() {}, onClose() {} }).result)
    .filter(({ props }) => props.className === 'earlier-row').map(({ props }) => elements(props.children)[0].props);
  rows(); await settle();
  assert.deepEqual(rows().map(({ title, children }) => [title, children]), ['看看', '附加的文件', '一段视频', '未命名对话'].map(words => [words, words]));
});

test('an excerpt cut anywhere, its breaks kept or flattened, shows none of the notes', () => {
  for (const given of [null, clip()]) {
    const sent = withNotes('看看', { clip: given, files: [pdf] }, 1);
    for (let end = 2; end <= sent.length; end++) assert.equal(excerptWords(sent.slice(0, end)).trimEnd(), '看看', `cut at ${end}`);
  }
  assert.equal(excerptWords(withNotes('看看', { clip: null, files: [pdf] }, 1).replace(/\s+/g, ' ')), '看看');
  assert.equal(excerptWords('看 [A] 和 [At 这两个'), '看 [A] 和 [At 这两个');
  // As main gives the title of an earlier conversation: on one line, cut to 200.
  const title = (words, given) => excerptShown(withNotes(words, given, 1).replace(/\s+/g, ' ').slice(0, 200), text => text), files = [pdf, src];
  assert.deepEqual([title('看看', { clip: clip(), files }), title('', { clip: null, files }), title('', { clip: clip(), files }), excerptShown('', text => text)], ['看看', '附加的文件', '一段视频', '']);
});

test('the files of the box and of a refused message are there after a restart and a reload, by their paths; a damaged one keeps the words', async t => {
  const { file: record } = folder(t), app = await startApp(t, record), storage = app.storage;
  app.page.setAside('t1', [{ ...app.page.blankDraft(), text: 'refused', files: [src], why: { '': 'busy' } }]);
  app.page.writeBox('t1', { files: [pdf] });
  assert.ok(fs.readFileSync(record, 'utf8').includes(JSON.stringify(pdf.path)), 'the clean-up finds the path there');
  for (const next of [await startApp(t, record, storage), await startApp(t, record)])
    assert.deepEqual([next.box().files, next.unsent()[0].files], [[pdf], [src]]);
  fs.writeFileSync(record, JSON.stringify([['t1', { text: 'words', quote: null, revision: 1, at: 1, files: [{ name: 'x' }] }]]));
  const { box } = await startApp(t, record);
  assert.deepEqual([box().text, box().files, box().nobody], ['words', [], true]);
});

test('main takes the files with its copy of the drafts across a switch and gives them back', () => {
  drafts.writeBox('f-main', { files: [pdf, src] });
  const copy = drafts.carriable(drafts.forMain('f-main', drafts.draftsOf('f-main'), [])), answer = draft => ({ handoff: { changeId: 1, draft: { version: 1, ...draft } } });
  assert.equal(validHandoff(answer(copy)), true);
  for (const wrong of [[{ ...pdf, extra: 1 }], [{ ...pdf, size: -1 }], [{ ...pdf, path: '' }], Array(11).fill(pdf)])
    assert.equal(validHandoff(answer({ ...copy, rooms: copy.rooms.map(room => ({ ...room, files: wrong })) })), false);
  drafts.restoreDrafts('f-new', structuredClone({ version: 1, ...copy }));
  assert.deepEqual(drafts.draftsOf('f-new').box.files, [pdf, src]);
});

test('pictures, a video and any files attached at once go each their way and out in one message', async t => {
  pictureReader(t);
  for (const [index, way] of ['pick', 'drop', 'paste'].entries()) {
    const view = openBox(t, `f-all-${index}`);
    view[way](view.file('image/png', 'a.png'), view.file('application/pdf', 'report.pdf'), view.file('video/mp4', 'demo.mp4'), view.file('', 'src')); await settle();
    const [{ files, options }] = view.takes;
    assert.deepEqual([files.map(({ name }) => name), view.reads.map(read => read.file.name)], [['report.pdf', 'src'], ['demo.mp4']]);
    options.onProgress(.42);
    assert.match(view.chips(), /正在添加 2 个文件.*42/s);
    view.takes[0].resolve({ files: [pdf, src], error: null }); view.reads[0].resolve(clip()); await settle(); view.type('look'); await view.enter();
    assert.deepEqual(view.sends, [together({ text: 'look', images: [own], clip: clip(), files: [pdf, src] })]);
    assert.equal(view.chips(), 'null');
  }
});

test('files alone are a message; one still being added is waited for, and the reason of one left out keeps the message', async t => {
  const view = openBox(t, 'f-alone');
  view.pick(view.file('', 'report.pdf')); await settle(); view.takes[0].resolve({ files: [pdf], error: null }); await settle(); await view.enter();
  assert.deepEqual(view.sends, [{ text: withNotes('', { clip: null, files: [pdf] }, 1), images: undefined }]);
  view.type('look'); view.drop(view.file('', 'big.iso')); await settle(); await view.enter();
  assert.deepEqual([view.sends.length, view.rows()], [1, [['look', '正在添加文件，完成后自动发送。']]]);
  view.takes[1].resolve({ files: [src], error: '没有附加：big.iso。太大。' }); await settle();
  assert.deepEqual([view.sends.length, view.rows()], [1, [['look', '1 个文件', '没有附加：big.iso。太大。']]]);
  assert.deepEqual(drafts.draftsOf('f-alone').unsent[0].files, [src]);
});

test('files attached while others are on their way wait for them and count them; stopping one leaves the rest, and a file can be taken off', async t => {
  const view = openBox(t, 'f-more');
  view.pick(view.file('', 'a')); view.pick(view.file('', 'b')); await settle();
  assert.equal(view.takes.length, 1);
  view.takes[0].resolve({ files: [pdf], error: null }); await settle();
  assert.equal(view.takes[1].room, 9);
  view.fileChips().onStop(view.fileChips().adding[0]); await settle();
  assert.deepEqual([view.takes[1].options.signal.aborted, view.fileChips().files, view.alerts()], [true, [pdf], []]);
  view.fileChips().onRemove(pdf); view.all();
  assert.deepEqual(view.fileChips().files, []);
});

test('a picture no agent takes as one goes as a file: GIF, SVG, BMP, HEIC, one over 5 MB and a fifth, also while four are being read', async t => {
  pictureReader(t);
  const view = openBox(t, 'f-pictures'), names = ['a.gif', 'b.svg', 'c.bmp', 'd.heic'], large = { ...view.file('image/png', 'large.png'), size: 5 * 1024 * 1024 + 1 };
  const [gif, svg, bmp, heic] = ['gif', 'svg+xml', 'bmp', 'heic'].map((type, at) => view.file(`image/${type}`, names[at])), png = at => view.file('image/png', `${at}.png`);
  view.pick(gif, svg, png(1), bmp, heic, large); await settle();
  assert.deepEqual([view.takes[0].files.map(({ name }) => name), view.alerts()], [[...names, 'large.png'], []]);
  view.takes[0].resolve({ files: [pdf], error: null }); await settle();
  view.pick(png(2), png(3)); view.drop(png(4), png(5)); view.type('look'); await view.enter(); view.takes[1].resolve({ files: [src], error: null }); await settle();
  assert.deepEqual([view.takes.slice(1).map(({ files }) => files.map(({ name }) => name)), view.sends.length], [[['5.png']], 1]);
  assert.equal(view.sends[0].text, withNotes('look', { clip: null, files: [pdf, src] }, 2), 'the message waits for the file and names it');
  view.pick(gif); await settle(); view.takes[2].resolve({ files: [], error: '最多附加 10 个文件，请先移除一个。' }); await settle(); view.all();
  assert.deepEqual(view.alerts(), ['最多附加 10 个文件，请先移除一个。'], 'where that is not possible either, it says why');
});

test('a video that cannot be read is offered as a plain file, and goes as one by the owner’s click only', async t => {
  const view = openBox(t, 'f-offer'), film = view.file('video/mp4', 'old.mkv');
  view.type('look'); view.pick(film); await settle(); view.reads[0].reject(new Error('读不了。')); await settle();
  assert.equal(view.takes.length, 0); assert.match(view.seen(), /old\.mkv.*作为文件附加/s);
  view.chip().onAttach(); await settle();
  assert.deepEqual([view.takes[0].files, view.alerts(), view.seen()], [[film], [], 'null']);
  view.pick(view.file('video/mp4', 'b.mkv')); await settle(); view.reads[1].reject(new Error('读不了。')); await settle();
  view.chip().onDismiss(); view.all();
  assert.deepEqual([view.seen(), view.alerts()], ['null', []]);
});

test('copied files go in although the system names them in words too; a picture of copied words does not', async t => {
  const view = openBox(t, 'f-words');
  view.paste('report.pdf', view.file('', 'report.pdf')); await settle();
  assert.equal(view.takes.length, 1);
  view.paste('a table', view.file('image/png', 'image.png')); await settle();
  assert.deepEqual(drafts.draftsOf('f-words').box.images, []);
});

test('a sent message shows a card for each file, in the feed, the room and an answer’s quote, and never the note', () => {
  const { UserMessage } = load('src/features/reading/PendingPromptEntries.tsx'), text = withNotes('看看这个', { clip: null, files: [pdf, src] }, 1), alone = withNotes('', { clip: null, files: [pdf] }, 1);
  const html = draw(UserMessage, { text, projectId: 'p', onError() {} });
  assert.match(html, /看看这个.*打开 report\.pdf.*data-icon="File".*report\.pdf.*1\.5 KB.*打开 src.*Folder.*文件夹/s);
  assert.doesNotMatch(html, /Attached files|&quot;path/);
  assert.match(draw(UserMessage, { text }), /disabled=""/, 'where no project can open it, it is no button');
  const { ReplyQuote } = load('src/features/reading/ReplyQuote.tsx'), ask = said => ({ id: 'q', at: 1, role: 'user', text: said, inserted: false });
  assert.match(draw(ReplyQuote, { asks: [ask(alone)], projectId: 'p' }), /report\.pdf/);
  assert.match(draw(ReplyQuote, { asks: [ask(withNotes('', { clip: null, files: [pdf, src] }, 1))], projectId: 'p' }), /2 个文件/);
  const live = load('src/features/room/room-live.ts'), { RoomLiveItem } = load('src/features/room/RoomLive.tsx');
  const say = (speaker, said, more) => { const [item] = live.liveItems([{ id: 's:room:m', roomId: 't', segmentId: 's', turnId: null, at: 1, speaker, provenance: 'runtime_event',
    blocks: [{ kind: 'text', text: said }], ...more }]); return draw(RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }); };
  assert.match(say({ kind: 'owner' }, text), /看看这个.*attached-face.*report\.pdf/s);
  const role = { kind: 'agent', role: 'role', seatId: 'qa', seatName: 'qa', agent: 'claude', model: null, modelVerified: false, runId: 'r' };
  assert.match(say(role, '好了。', { replyTo: { entryId: 'm', excerpt: alone.slice(0, 60) } }), /附加的文件.*好了。/s);
});

test('a card opens the popup inside the project, the preview of a page outside it, else the file manager; a refusal is told', async t => {
  const popups = [], shown = () => popups.at(-1);
  const { openAttached } = rendererLoader({ ...parts, './file-popup': { showPopup: target => popups.push(target) } }, REAL)('src/features/reading/open-attached.ts');
  const refused = { ok: false, error: '不在项目里。' }, calls = [], errors = [];
  let reveal = { ok: true };
  stubGlobals(t, { window: { agentrix: { openLink: async (_, path) => path.includes('inside') ? { ok: true, value: { kind: path.endsWith('.pdf') ? 'file' : 'directory', path: 'inside' } } : refused,
    fileCard: async (_, path) => ({ ok: true, value: { kind: 'markdown', path, outside: true } }), revealPath: async (_, path) => { calls.push(path); return reveal; } } } });
  const open = target => openAttached('p', target, error => errors.push(error));
  await open(file('inside.pdf')); assert.deepEqual(shown(), { kind: 'file', projectId: 'p', path: 'inside' });
  await open({ ...src, path: 'C:\\inside' }); assert.equal(shown().kind, 'folder');
  await open(file('notes.md')); assert.deepEqual(shown(), { kind: 'document', projectId: 'p', path: 'C:\\docs\\notes.md' });
  await open(pdf); reveal = refused; await open(src);
  assert.deepEqual([calls, errors], [[pdf.path, src.path], ['不在项目里。']]);
});
