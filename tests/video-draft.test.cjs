// A video in the message box: read, sent, refused, kept over a reload, a restart and a switch. The view runs on real hooks and the real drafts; the reader and main's bridge are fakes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { clip, folder, openBox, own, pageStorage, picture, pictureReader, settle, startApp } = require('./helpers/attach-box.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { keepWith, tellOf } = require('../src/features/native-session/draft-keep.ts');
const { validHandoff } = require('../electron/features/native-session/validate.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const { together, apart } = require('../src/features/native-session/draft-clip.ts');
const { whyUnsent } = require('../src/features/native-session/unsent-list.ts');
const { workspaceShown } = require('../src/shared/workspace-gone.ts');
const { withVideo, splitVideo } = require('../src/shared/message-video.ts');

test('a draft goes into a message with the sheets after its pictures and comes out of it whole; a video that lost a picture is counted, never taken for pictures', () => {
  const draft = { text: 'look', images: [own], clip: clip() }, sent = together(draft);
  assert.deepEqual(sent, { text: withVideo('look', clip(), 2), images: [own, ...clip().sheets] });
  assert.deepEqual(apart(sent), { ...draft, clip: clip({ poster: picture('S1') }), files: [] }, 'a message keeps no cover: the first sheet stands for it');
  assert.deepEqual(apart({ ...sent, images: sent.images.slice(0, 2) }), { text: 'look', images: [own], clip: null, files: [], missing: 2 });
  assert.deepEqual(apart({ ...sent, images: [own], missing: 2 }), { text: 'look', images: [], clip: null, files: [], missing: 3 });
  assert.deepEqual(apart({ text: 'plain', images: [own] }), { text: 'plain', images: [own], clip: null, files: [] });
});

test('the video of the box and of a refused message is there after a restart and a reload, its pictures as files of their own', async t => {
  const { file, pictures } = folder(t), storage = pageStorage(), app = await startApp(t, file, storage);
  const refused = clip({ name: 'old.webm', poster: picture('C9'), sheets: [picture('S9')], said: null, quiet: 'no-audio' });
  app.page.setAside('t1', [{ ...app.page.blankDraft(), text: 'refused', clip: refused, why: { '': 'busy' } }]);
  app.page.writeBox('t1', { text: 'look', images: [own], clip: clip() });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /data:image/);
  for (const next of [await startApp(t, file, storage), await startApp(t, file), await startApp(t, file)]) {
    assert.deepEqual([next.box().text, next.box().images, next.box().clip, next.box().missing], ['look', [own], clip(), undefined]);
    assert.deepEqual([next.unsent()[0].text, next.unsent()[0].clip], ['refused', refused]);
  }
  const sheet = fs.readdirSync(pictures).find(name => fs.readFileSync(path.join(pictures, name), 'utf8') === picture('S2'));
  fs.rmSync(path.join(pictures, sheet));
  const lacks = await startApp(t, file);
  assert.deepEqual([lacks.box().clip, lacks.box().images, lacks.box().missing], [null, [own], 2], 'one lost picture loses the video, and the draft says so');
  lacks.page.writeBox('t1', { clip: clip() });
  assert.equal(lacks.box().missing, undefined, 'a video attached makes up for it');
  lacks.page.emptyBox('t1');
  assert.deepEqual(fs.readdirSync(pictures).length, 2, 'sent, its files go; the refused message keeps its own');
});

test('a record damaged in its video keeps the words, for nobody until the owner chooses', async t => {
  const { file } = folder(t);
  fs.writeFileSync(file, JSON.stringify([['t1', { text: 'words', quote: null, revision: 1, at: 1, clip: { name: 'x', pictures: [{ name: '../../evil' }] } }]]));
  const { box } = await startApp(t, file);
  assert.deepEqual([box().text, box().clip, box().nobody], ['words', null, true]);
});

test('a reload while a video is read leaves a draft that says it was not read; a closed terminal ends the read', async t => {
  const { file } = folder(t), storage = pageStorage(), app = await startApp(t, file, storage), id = app.page.holdBox('t1');
  let signal;
  app.reads.beginRead(id, { kind: 'video', name: 'demo.mp4', lost: 'not read whole' }, given => { signal = given; return new Promise(() => {}); }, () => {});
  assert.equal(app.page.isBlank(app.box()), false, 'the box is not empty while it reads one');
  app.page.reviseDraft('t1', id, () => ({}));
  const again = await startApp(t, file, storage);
  assert.deepEqual([again.box().unread, again.box().notRead, again.main.attaching()], ['not read whole', 1, 0]);
  assert.doesNotMatch(storage.getItem('agentrix:drafts:t1'), /"reading"/, 'nothing is read now, so nothing holds an update');
  assert.deepEqual([(await startApp(t, file)).box().unread, (await startApp(t, file)).box().notRead], ['not read whole', 1], 'and a restart after it still says so');
  app.page.useHandoff('t1', null, null); app.reads.dropReads(id);
  assert.equal(signal.aborted, true);
});

test('main takes the video with its copy of the drafts across a switch and gives it back whole; one too large is counted as missing', () => {
  drafts.setAside('v-main', [{ ...drafts.blankDraft(), text: 'waits', clip: clip() }]); drafts.writeBox('v-main', { text: 'look', images: [own], clip: clip() });
  const offer = drafts.forMain('v-main', drafts.draftsOf('v-main'), []), answer = draft => ({ handoff: { changeId: 1, draft: { version: 1, ...draft } } }), copy = drafts.carriable(offer);
  assert.equal(validHandoff(answer(copy)), true);
  for (const wrong of [{ sheets: ['file:///x'] }, { sheets: Array(5).fill(own) }, { quiet: 'other' }, { extra: 1 }, { seconds: 'long' }])
    assert.equal(validHandoff(answer({ ...copy, rooms: copy.rooms.map(room => ({ ...room, clip: { ...clip(), ...wrong } })) })), false);
  drafts.restoreDrafts('v-new', structuredClone({ version: 1, ...copy }));
  const { box, unsent } = drafts.draftsOf('v-new');
  assert.deepEqual([box.text, box.images, box.clip, unsent[0].text, unsent[0].clip], ['look', [own], clip(), 'waits', clip()]);
  drafts.setAside('v-note', [{ ...drafts.blankDraft(), text: 'cut', notRead: 2, stands: 'left' }]);
  const noted = drafts.carriable(drafts.forMain('v-note', drafts.draftsOf('v-note'), []));
  assert.equal(validHandoff(answer(noted)), true);
  drafts.restoreDrafts('v-noted', structuredClone({ version: 1, ...noted }));
  assert.deepEqual(drafts.draftsOf('v-noted').unsent.map(({ text, notRead, stands }) => [text, notRead, stands]), [['cut', 2, 'left']], 'what it lacks and why it stands go with it');
  const big = `data:image/jpeg;base64,${'A'.repeat(9 << 20)}`;
  drafts.writeBox('v-main', { clip: clip({ sheets: [big, big, big, big] }) });
  const [room] = drafts.carriable(drafts.forMain('v-main', drafts.draftsOf('v-main'), [])).rooms;
  assert.deepEqual([room.text, room.images, room.clip, room.missingImages], ['look', [own], undefined, 4]);
});

test('a video picked, dropped or pasted joins the draft beside its pictures and goes out with them, its sheets last and the note under the words', async t => {
  pictureReader(t);
  for (const [index, way] of ['pick', 'drop', 'paste'].entries()) {
    const view = openBox(t, `v-way-${index}`);
    view.type('look'); view.pick(view.file('image/png', 'a.png')); await settle();
    view[way](view.file('video/mp4', 'demo.mp4')); await settle();
    const [{ options }] = view.reads;
    assert.equal(options.path, 'C:\\videos\\demo.mp4');
    options.onProgress(.42);
    assert.match(view.seen(), /demo\.mp4.*正在读取视频 42%/s);
    view.reads[0].resolve(clip()); await settle();
    assert.match(view.seen(), /C0.*demo\.mp4.*0:42 · 已听写说话内容/s);
    await view.enter();
    assert.deepEqual(view.sends, [together({ text: 'look', images: [own], clip: clip() })]);
    assert.deepEqual([view.box().value, view.chip().clip], ['', null]);
  }
});

test('sent while it is read, the message waits for its video, is drawn with it, and goes by itself, also when the card was closed and opened meanwhile', async t => {
  const view = openBox(t, 'v-wait');
  view.type('look'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); await view.enter();
  assert.deepEqual([view.sends.length, view.box().value, view.chip().reading, view.rows()], [0, '', undefined, [['look', '正在读取视频，读完后自动发送。']]]);
  view.type('typed since'); view.reopen();
  assert.deepEqual(view.rows(), [['look', '正在读取视频，读完后自动发送。']]);
  view.reads[0].resolve(clip()); await settle();
  assert.deepEqual([view.sends, view.rows(), view.box().value], [[together({ text: 'look', images: [], clip: clip() })], [], 'typed since']);
});

// The page of the view told to a real record of main's, and the start of the app after it.
async function recorded(t, id) {
  const { file } = folder(t), main = createTypedDrafts({ file, has: () => true, report: assert.fail }), native = window.agentrix.nativeSession;
  native.keepTyped = async (...args) => { main.keep(...structuredClone(args)); return { ok: true, value: main.all(args[0]) }; };
  keepWith(native); tellOf(id);
  // The drafts are the file's, so nothing of the test before stays in the terminal.
  for (const draft of drafts.draftsOf(id).unsent) drafts.takeOut(id, draft.id);
  drafts.emptyBox(id);
  return { main: () => main.all(id), start: options => startApp(t, file, undefined, options) };
}
test('a message that waits for its video, those behind it and one held after a failed read are there after a quit, and none goes by itself', async t => {
  const view = openBox(t, 't1'), app = await recorded(t, 't1');
  view.type('first'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle();
  assert.equal(drafts.draftsOf('t1').box.text, 'first');
  await view.enter(); view.type('second'); await view.enter(); view.type('in the box');
  view.pick(view.file('', 'a.pdf'), view.file('', 'b.pdf')); await settle();
  let next = await app.start();
  assert.deepEqual([next.unsent().map(({ text }) => text), next.box().text], [['first', 'second'], 'in the box']);
  assert.deepEqual([next.unsent().map(({ notRead }) => notRead), next.box().notRead, next.unsent().some(({ waits }) => waits)], [[1, undefined], 2, false]);
  view.takes[0].resolve({ files: [], error: null }); view.lock(); view.reads[0].reject(new Error('cannot read')); await settle();
  next = await app.start();
  assert.deepEqual([next.unsent().map(({ text, notRead }) => [text, notRead]), next.box().notRead], [[['first', undefined], ['second', undefined]], undefined], 'gone when the read ends');
  assert.deepEqual(next.unsent().map(({ unread, stands }) => [unread, stands]), [['没有附加：demo.mp4。cannot read', undefined], [undefined, 'before']], 'why each stands is on the disk');
});

test('what was not read as the app ended is said at every start until the owner attaches again, clears or sends it, also where nothing else is in the draft', async t => {
  const view = openBox(t, 't1'), app = await recorded(t, 't1'), read = () => view.pick(view.file('video/mp4', 'demo.mp4'));
  view.type('look'); read(); await settle(); await view.enter(); view.type('second'); await view.enter(); read(); await settle();
  let next;
  const lost = '视频“demo.mp4”没有读完，请重新附加。';
  for (let start = 0; start < 3; start++) {
    next = await app.start();
    assert.deepEqual(next.unsent().map(({ text, notRead, unread, stands }) => [text, notRead, unread, stands]),
      [['look', 1, lost, 'restart'], ['second', undefined, undefined, 'restart']]);
    assert.deepEqual([next.box().text, next.box().notRead, next.box().unread, next.main.attaching()], ['', 1, lost, 0]);
  }
  next.page.writeBox('t1', { text: 'a' }); next.page.writeBox('t1', { text: '' });
  assert.deepEqual([next.box().notRead, next.box().unread], [undefined, undefined], 'cleared');
  next.page.takeUnsent('t1', next.unsent()[0].id); next.page.writeBox('t1', { clip: clip() });
  assert.deepEqual([next.box().notRead, next.box().stands], [undefined, undefined], 'attached again');
  const sent = next.page.sendOut('t1', 's', { ...next.box(), notRead: 1 }); next.page.answerSend(sent, '', 'refused', 'busy');
  assert.equal(next.unsent().at(-1).notRead, undefined, 'sent');
});

test('a pane without a conversation lists a draft of the box that lost an attachment, with its words and why', async t => {
  const view = openBox(t, 't1'), app = await recorded(t, 't1');
  view.type('words in the box'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle();
  assert.equal(drafts.draftsOf('t1').box.text, 'words in the box');
  const { page, unsent, main } = await app.start({ placed: false });
  page.readPane('t1'); page.settlePane('t1');
  assert.deepEqual([unsent().map(({ text, notRead }) => [text, notRead]), main.attaching()], [[['words in the box', 1]], 0]);
  assert.match(whyUnsent(unsent()[0], { t: text => text, wayOf: drafts.wayOf }), /视频“demo\.mp4”没有读完/);
});

test('all of 60 messages that wait are there after a quit, the one with a video first', async t => {
  const view = openBox(t, 't1'), app = await recorded(t, 't1');
  view.type('m1'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); await view.enter();
  for (let index = 2; index <= 60; index++) drafts.setAside('t1', [{ ...drafts.blankDraft(), text: `m${index}`, kept: true, files: [{ name: 'a', size: 1, path: `C:\\${index}` }] }]);
  const next = await app.start();
  assert.deepEqual(next.unsent().map(({ text, files }) => [text, files[0]?.path]), Array.from({ length: 60 }, (_, index) => [`m${index + 1}`, index ? `C:\\${index + 1}` : undefined]));
  assert.equal(next.unsent()[0].notRead, 1);
});

test('messages go in their order, also where the first one had a video that failed before it was sent', async t => {
  const view = openBox(t, 'v-order');
  view.type('one'); view.pick(view.file('application/pdf', 'a.pdf')); view.pick(view.file('video/mp4', 'demo.mp4')); await settle();
  view.reads[0].reject(new Error('cannot read')); await settle(); view.all(); await view.enter(); view.type('two'); await view.enter();
  view.takes[0].resolve({ files: [{ name: 'a.pdf', size: 4, path: 'C:\\a.pdf' }], error: null }); await settle();
  assert.deepEqual(view.sends.map(({ text }) => text.split('\n')[0]), ['one', 'two']);
});

test('where a waiting message cannot go, those behind it are held with a note, and those before it still go', async t => {
  const view = openBox(t, 'v-hold'), note = '前一条消息没有发出，这条也没有发送。请取回后再发。', read = () => view.pick(view.file('video/mp4', 'demo.mp4'));
  view.type('one'); read(); await settle(); await view.enter(); view.type('two'); read(); await settle(); await view.enter(); view.type('three'); await view.enter();
  view.reads[1].reject(new Error('cannot read')); await settle();
  assert.deepEqual(view.rows(), [['one', '正在读取视频，读完后自动发送。'], ['two', '没有附加：demo.mp4。cannot read'], ['three', note]]);
  view.reads[0].resolve(clip()); await settle();
  assert.deepEqual([view.sends.map(({ text }) => splitVideo(text).text), view.rows().map(([text]) => text)], [['one'], ['two', 'three']]);
  view.find(({ children }) => children === '取回').onClick(); view.type('four'); await view.enter();
  assert.deepEqual([view.sends.length, view.rows().map(([text]) => text)], [2, ['three']], 'the owner sends each');
});

test('a message taken back after the card was opened anew is the owner’s: what goes is what they send then, once, and those that were behind it are held', async t => {
  const view = openBox(t, 'v-back');
  view.type('delete it'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); await view.enter();
  view.reopen(); view.type('second'); await view.enter();
  assert.equal(view.sends.length, 0, 'none overtakes the one that waits');
  view.find(({ children }) => children === '取回').onClick(); await settle(); view.all();
  assert.deepEqual([view.sends.length, view.rows(), view.box().value], [0, [['second', '前一条消息没有发出，这条也没有发送。请取回后再发。']], 'delete it']);
  view.type('keep it'); await view.enter(); view.type('third'); await view.enter();
  view.reads[0].resolve(clip()); await settle();
  assert.deepEqual([view.sends.map(({ text }) => splitVideo(text).text), view.rows().map(([text]) => text), view.box().value], [['keep it', 'third'], ['second'], '']);
});

test('a message that waits for a picture still waits when the card is opened anew; a closed terminal sends none of its messages', async t => {
  const readers = [];
  stubGlobals(t, { FileReader: class { readAsDataURL() { readers.push(this); this.result = own; } } });
  const view = openBox(t, 'v-picture');
  view.type('look'); view.pick(view.file('image/png', 'a.png')); await settle(); await view.enter(); view.reopen(); view.type('second'); await view.enter();
  assert.deepEqual([view.sends.length, view.rows()], [0, [['look', '正在读取图片，读完后自动发送。'], ['second', '等前一条消息发出后自动发送。']]]);
  readers[0].onload(); await settle();
  assert.deepEqual(view.sends.map(({ text, images }) => [text, images]), [['look', [own]], ['second', undefined]]);
  view.type('look'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); await view.enter(); view.type('behind'); await view.enter();
  workspaceShown([{ id: 'p1', terminals: [{ id: 'v-picture' }] }]); workspaceShown([]); await settle();
  assert.deepEqual([view.reads[0].options.signal.aborted, view.sends.length], [true, 2]);
});

test('a message of another conversation does not go by itself any more', async t => {
  const view = openBox(t, 'v-left');
  view.type('look'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); await view.enter();
  window.dispatchEvent(new CustomEvent('agentrix:conversation-left', { detail: { terminalId: 'v-left' } }));
  view.reads[0].resolve(clip()); await settle();
  assert.deepEqual([view.sends.length, drafts.draftsOf('v-left').unsent.map(({ text, clip: film }) => [text, !!film])], [0, [['look', true]]]);
  assert.deepEqual(view.rows(), [['look', '1 个视频', '对话已经换了新的，这条消息没有发送。请取回后再发。']]);
});

test('a message to a member that is given back has its video where its pictures are there, else a line that names it', () => {
  const sent = together({ text: 'look', images: [own], clip: clip() }), member = { seat: 'qa', name: '测试' };
  const back = (id, more) => { drafts.bringBack({ terminalId: id, messageId: 'm', text: sent.text, quote: null, missing: 0, refused: [{ person: 'qa', member, reason: 'busy' }], ...more }); return drafts.draftsOf(id).unsent[0]; };
  const whole = back('v-room-1', { images: sent.images });
  assert.deepEqual([whole.text, whole.images, whole.clip, whole.missing, whole.unread], ['look', [own], clip({ poster: picture('S1') }), undefined, undefined]);
  const lost = back('v-room-2', { missing: 3, unread: 'the video is gone' });
  assert.deepEqual([lost.text, lost.clip, lost.missing, lost.unread], ['look', null, 3, 'the video is gone']);
});

test('a box locked by a switch as the read ends keeps the message with its video for the owner', async t => {
  const view = openBox(t, 'v-lock');
  view.type('look'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); await view.enter();
  view.lock(); view.reads[0].resolve(clip()); await settle();
  assert.deepEqual([view.sends.length, view.rows()], [0, [['look', '1 个视频', '附件已经读完，但现在不能发送。请取回后再发。']]]);
  assert.deepEqual(drafts.draftsOf('v-lock').unsent[0].clip, clip());
});

test('a video that cannot be read says why and leaves the words and pictures; one the owner stops leaves without a word', async t => {
  pictureReader(t);
  const view = openBox(t, 'v-fail');
  view.type('look'); view.drop(view.file('image/png', 'a.png'), view.file('video/mp4', 'bad.mp4')); await settle();
  view.reads[0].reject(new Error('读不了。')); await settle();
  assert.deepEqual([view.alerts(), view.box().value, drafts.draftsOf('v-fail').box.images, view.chip().clip], [['没有附加：bad.mp4。读不了。'], 'look', [own], null]);
  view.pick(view.file('video/mp4', 'demo.mp4')); await settle();
  assert.deepEqual(view.alerts(), [], 'attaching again clears it');
  view.chip().onStop(); await settle();
  assert.deepEqual([view.reads[1].options.signal.aborted, view.alerts(), view.seen(), view.box().value], [true, [], 'null', 'look']);
});

test('a second video is refused with a sentence and the first one stays, attached or still being read; of several the first is taken', async t => {
  const view = openBox(t, 'v-two'), one = '一条消息只能附一个视频，请先移除已附的视频。';
  view.pick(view.file('video/mp4', 'a.mp4'), view.file('video/mp4', 'b.mp4')); await settle();
  assert.deepEqual([view.reads.map(({ file }) => file.name), view.alerts()], [['a.mp4'], ['一条消息只能附一个视频，这次只附加了“a.mp4”。']]);
  view.drop(view.file('video/mp4', 'c.mp4')); await settle();
  assert.deepEqual([view.reads.length, view.alerts()], [1, [one]]);
  view.reads[0].resolve(clip()); await settle(); view.drop(view.file('video/mp4', 'c.mp4')); await settle();
  assert.deepEqual([view.reads.length, view.alerts(), view.chip().clip], [1, [one], clip()]);
  view.chip().onRemove(); view.all();
  assert.equal(view.chip().clip, null);
});

test('the note of an SSH project, or of one nobody can name, holds no local path', async t => {
  for (const kind of ['ssh', 'unknown']) {
    const view = openBox(t, `v-ssh-${kind}`, { kind });
    view.pick(view.file('video/mp4', 'demo.mp4')); await settle();
    assert.equal(view.reads[0].options.path, null);
  }
});

test('a message main refuses, as an agent that takes no pictures does, waits whole with its video and goes again the same', async t => {
  let answer = { ok: false, error: '这个 CLI 收不了图片。' };
  const view = openBox(t, 'v-refused', { refuse: () => answer });
  view.type('look'); view.pick(view.file('video/mp4', 'demo.mp4')); await settle(); view.reads[0].resolve(clip()); await settle(); await view.enter();
  const [refused] = drafts.draftsOf('v-refused').unsent;
  assert.deepEqual([refused.text, refused.clip, view.rows()[0][1]], ['look', clip(), '1 个视频']);
  assert.match(view.rows()[0].join(), /收不了图片/);
  answer = null; view.find(({ children }) => children === '取回').onClick(); view.all();
  assert.deepEqual(view.chip().clip, clip());
  await view.enter();
  assert.deepEqual(view.sends[1], view.sends[0]);
});

test('a failed round with a video is sent again message by message as it was, and ↑ offers the words without the note', async t => {
  const film = together({ text: 'look', images: [own], clip: clip() }), view = openBox(t, 'v-retry', { asked: [film], failed: true });
  assert.deepEqual(view.history(), ['look']);
  const after = view.find((_, type) => type.name === 'Provider').value.afterResult;
  elements(after).find(node => node.type.name === 'ResultActions').props.onRetry(); await settle();
  assert.deepEqual(view.sends, [film]);
  assert.equal(splitVideo(view.sends[0].text).video.first, 2);
});
