const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { createAttachmentPruner } = require('../electron/app/images.cjs');
const { createAttachedFiles, safeName } = require('../electron/app/attached-files.cjs');
const { translate } = require('../electron/i18n.cjs');
const { withFiles } = require('../src/shared/message-files.ts');
const { openBox, own, pictureReader, settle } = require('./helpers/attach-box.cjs');

const MB = 1024 * 1024, DAY = 86_400_000;
const bytesOf = text => new TextEncoder().encode(text).buffer;
// The page's bridge, the preload and main's side over a profile here. A File is a plain object, whose path only webUtils (Electron) tells.
function app(t, { kind = 'local', remote = () => assert.fail('no server is asked'), waiting = () => '' } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-attached-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const profile = path.join(folder, 'profile'), handlers = new Map(), heard = new Map(), calls = [];
  fs.mkdirSync(profile);
  const attached = createAttachedFiles({ profile, findProject: () => ({ kind }), remoteFor: remote, waiting, translate: (...args) => translate('zh', ...args), send: (channel, data) => heard.get(channel)?.({}, data) });
  attached.register((channel, fn) => handlers.set(channel, fn));
  let bridge;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
    webUtils: { getPathForFile(file) { if (!file.isFile) throw new TypeError('not a File'); return file.onDisk ?? ''; } },
    ipcRenderer: { on: (channel, fn) => heard.set(channel, fn), removeListener: channel => heard.delete(channel), send() {}, invoke: async (channel, ...args) => {
      calls.push(channel);
      if (!handlers.has(channel)) return { ok: true, value: null };
      try { return { ok: true, value: await handlers.get(channel)(...args) }; } catch (error) { return { ok: false, error: error.message }; }
    } },
  });
  const page = rendererLoader({ './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) } })('src/features/native-session/attached-files.ts');
  const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { agentrix: bridge } });
  t.after(() => { if (before) Object.defineProperty(globalThis, 'window', before); else delete globalThis.window; });
  const put = (name, text) => { const file = path.join(folder, name); fs.writeFileSync(file, text); return file; };
  return { folder, profile, attached, bridge, calls, heard, put, take: page.takeFiles, MAX_FILES: page.MAX_FILES, kept: path.join(profile, 'attachments', 'files') };
}
const dropped = (file, size = 0) => ({ isFile: true, name: path.basename(file), size, onDisk: file });
const pasted = (name, text, size = text.length) => ({ isFile: true, name, size, arrayBuffer: async () => bytesOf(text) });

test('a local file or folder is named where it is and never copied', async t => {
  const { take, put, folder, kept } = app(t), file = put('报告 [1].pdf', 'four');
  const { files, error } = await take('p', [dropped(file, 4), dropped(folder)], 10);
  assert.equal(error, null);
  assert.deepEqual(files, [{ name: '报告 [1].pdf', size: 4, path: file }, { name: path.basename(folder), size: null, path: folder, folder: true }]);
  assert.equal(fs.existsSync(kept), false);
});

test('a pasted file without a path is saved in the profile under a safe name of its own', async t => {
  const { take, kept } = app(t);
  const { files, error } = await take('p', [pasted('../../e"v\n?.txt', 'one'), pasted('../../e"v\n?.txt', ''), pasted('CON', 'x')], 10);
  assert.equal(error, null);
  assert.deepEqual(files.map(({ name, size }) => [name, size]), [['../../e"v\n?.txt', 3], ['../../e"v\n?.txt', 0], ['CON', 1]]);
  for (const { path: file } of files) assert.equal(path.dirname(file), kept);
  assert.equal(new Set(files.map(file => file.path)).size, 3);
  assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'one');
  assert.equal(safeName('..\\a/b:c*.tar.gz'), '.._a_b_c_.tar.gz');
  assert.equal(safeName('...'), 'file');
  const long = safeName(`${'长'.repeat(300)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 120 && /^长+\.pdf$/.test(long));
});

test('each file left out is named with its reason, and takes no place of one that can go', async t => {
  const { take, put, folder, MAX_FILES } = app(t), good = put('good.txt', 'x');
  assert.equal(MAX_FILES, 10);
  const unread = { ...pasted('locked.txt', ''), arrayBuffer: () => Promise.reject(new Error('NotReadable')) };
  const gone = dropped(path.join(folder, 'gone.txt')), other = put('other.txt', 'y');
  const { files, error } = await take('p', [gone, pasted('huge.iso', '', 101 * MB), unread, dropped(good), dropped(other)], 1);
  assert.deepEqual(files.map(file => file.path), [good]);
  assert.deepEqual(error.split('\n'), ['没有附加：gone.txt。找不到这个文件。', '没有附加：huge.iso。文件太大（超过 100 MB），请压缩后再附加。', '没有附加：locked.txt。无法读取这个文件。',
    '没有附加：other.txt。最多附加 10 个文件，请先移除一个。']);
  assert.equal((await take('p', [gone], 1)).error, '没有附加：gone.txt。找不到这个文件。');
  assert.equal((await take('p', [dropped(good), dropped(good)], 1)).error, '没有附加：第 2 个文件。最多附加 10 个文件，请先移除一个。', 'one name for both tells neither');
});

test('the page cannot name a path itself: only the File the owner handed over tells one', async t => {
  const { bridge, put, kept } = app(t), secret = put('secret.txt', 'x');
  for (const [file, given] of [[{ path: secret, onDisk: secret }], [secret], [null], [{ onDisk: secret }, { name: secret }], [{ onDisk: secret }, { name: 'a', bytes: secret }]]) {
    assert.deepEqual(await bridge.attachFile('p', 'id', file, given), { ok: false, error: '无法读取这个文件。' });
  }
  assert.equal((await bridge.attachFile('p', '../id', dropped(secret))).ok, false);
  const saved = await bridge.attachFile('p', 'id', null, { name: secret, bytes: bytesOf('mine') });
  assert.equal(path.dirname(saved.value.path), kept);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'x', 'a pasted file never lands on another');
});

test('a saved file a message names stays: unsent words hold it, and a sent message starts its month again', async t => {
  let waiting = '';
  const { take, attached, profile, kept } = app(t, { waiting: () => waiting }), old = new Date(Date.now() - 40 * DAY);
  const { files } = await take('p', ['draft', 'held', 'waiting', 'sent', 'forgotten'].map(name => pasted(`${name}.txt`, name)), 10);
  for (const file of files) fs.utimesSync(file.path, old, old);
  const [draft, held, queued, sent, forgotten] = files.map(file => file.path);
  fs.writeFileSync(path.join(profile, 'typed-drafts.json'), JSON.stringify([['p', { text: `see ${draft}` }]]));
  fs.writeFileSync(path.join(profile, 'held-messages.json'), JSON.stringify([{ message: { text: JSON.stringify(held) } }]));
  waiting = `look ${queued}`;
  const told = [];
  attached.hearInput((...args) => told.push(args))({ id: 's' }, { text: `read ${sent}` }, 'owner');
  assert.deepEqual(told, [[{ id: 's' }, { text: `read ${sent}` }, 'owner']]);
  // The first save of an app looks at once; the one after it is a new start of the app.
  const again = createAttachedFiles({ profile, findProject: () => ({ kind: 'local' }), waiting: () => waiting }), handlers = {};
  again.register((channel, fn) => { handlers[channel] = fn; });
  const fresh = await handlers['agent:attachFile']('p', 'x', '', { name: 'new.txt', bytes: bytesOf('new') });
  await waitFor(() => !fs.existsSync(forgotten), 'the forgotten file is cleared away');
  assert.deepEqual(fs.readdirSync(kept).sort(), [draft, held, queued, sent, fresh.path].map(file => path.basename(file)).sort());
});

test('a clean-up that cannot tell what is still named deletes nothing', async t => {
  const { take, kept } = app(t), { files: [file] } = await take('p', [pasted('a.txt', 'a')], 10), old = new Date(Date.now() - 40 * DAY);
  fs.utimesSync(file.path, old, old);
  await createAttachmentPruner({ namedIn: async () => { throw new Error('EBUSY'); } })(kept, '');
  assert.deepEqual(fs.readdirSync(kept), [path.basename(file.path)]);
});

test('the page hears the share of all files, and a cancel stops the one on its way and attaches none', async t => {
  let sent = 0, stop = null;
  const remote = { request: async (op, _data, { signal } = {}) => {
    if (op === 'file-start') return { id: 't' };
    if (op === 'upload-finish') return { path: '/tmp/a' };
    if (op === 'upload-chunk') { sent++; stop?.(); await null; signal.throwIfAborted(); }
  } };
  const { take, put, calls, heard } = app(t, { kind: 'ssh', remote: () => remote }), files = ['a.bin', 'b.bin'].map(name => dropped(put(name, Buffer.alloc(MB)), MB));
  const shares = [], all = await take('p', files, 10, { onProgress: share => shares.push(share) });
  assert.deepEqual([all.files.length, all.error, sent, shares.at(-1)], [2, null, 8, 1]);
  assert.ok(shares.length >= 8 && shares.every((share, at) => share > 0 && share <= 1 && share >= (shares[at - 1] ?? 0)));
  const leaving = new AbortController();
  stop = () => leaving.abort();
  assert.deepEqual(await take('p', files, 10, { signal: leaving.signal }), { files: [], error: null });
  assert.deepEqual([sent, calls.filter(channel => channel === 'agent:attachFile').length, calls.at(-1)], [9, 3, 'agent:cancelAttach']);
  assert.equal(heard.has('attached-file:progress'), false, 'nothing listens on');
  assert.deepEqual(await take('p', files, 10, { signal: leaving.signal }), { files: [], error: null }, 'cancelled before it began');
  assert.equal(sent, 9);
});

const ageBy = (file, days) => { const then = new Date(Date.now() - days * DAY); fs.utimesSync(file, then, then); };
// The next start of the app, whose first saved file looks through the older ones: what is left once the look has ended.
async function sweepAgain(profile) {
  const handlers = {};
  const attached = createAttachedFiles({ profile, findProject: () => ({ kind: 'local' }) });
  attached.register((channel, fn) => { handlers[channel] = fn; });
  await handlers['agent:attachFile']('p', 'x', '', { name: 'new.txt', bytes: bytesOf('new') });
  await attached.swept();
}

test('a message waiting for a member holds its file, also one set aside, and one sent to a member starts its month again', async t => {
  const { take, attached, profile } = app(t), mail = path.join(profile, 'room-pending');
  const { files } = await take('p', ['waiting', 'aside', 'sent', 'forgotten'].map(name => pasted(`${name}.txt`, name)), 10);
  const [waiting, aside, sent, forgotten] = files.map(file => file.path);
  for (const { path: file } of files) ageBy(file, 40);
  fs.mkdirSync(mail);
  const row = file => JSON.stringify({ entry: { blocks: [{ kind: 'text', text: `read ${file}` }] } });
  fs.writeFileSync(path.join(mail, 'a.json'), row(waiting));
  fs.writeFileSync(path.join(mail, 'b.json.1.corrupt'), row(aside));
  fs.writeFileSync(path.join(mail, 'revoked-1'), 'no JSON and no words');
  const send = attached.hearRoom(async (...args) => args), payload = { text: `look ${sent}`, targets: [{ seat: 'developer' }] };
  assert.deepEqual(await send('project', 'pane', payload), ['project', 'pane', payload]);
  assert.deepEqual(await send('project', 'pane'), ['project', 'pane', undefined], 'what is no message is the room\'s to refuse');
  await sweepAgain(profile);
  assert.deepEqual([waiting, aside, sent, forgotten].map(file => fs.existsSync(file)), [true, true, true, false]);
});

test('a record of named files that is damaged or cannot be read keeps every file', async t => {
  for (const [name, text] of [['room-pending/a.json', '{"entry":'], ['typed-drafts.json', ''], ['typed-drafts.json.1.corrupt', '[["p",'], ['held-messages.json', null], ['room-pending', 'no folder']]) {
    const { take, profile } = app(t), { files: [file] } = await take('p', [pasted('a.txt', 'a')], 10), record = path.join(profile, name);
    ageBy(file.path, 40);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    if (text === null) fs.mkdirSync(record); else fs.writeFileSync(record, text);
    await sweepAgain(profile);
    assert.equal(fs.existsSync(file.path), true, name);
  }
});

test('a clean-up never goes through a folder that leads elsewhere', async t => {
  const { folder, profile, kept } = app(t), docs = path.join(folder, 'docs'), thesis = path.join(docs, 'thesis.docx');
  fs.mkdirSync(docs); fs.mkdirSync(path.dirname(kept));
  fs.writeFileSync(thesis, 'mine'); ageBy(thesis, 40);
  fs.symlinkSync(docs, kept, 'junction');
  await sweepAgain(profile);
  assert.equal(fs.existsSync(thesis), true);
});

test('a file the disk has no room for leaves no part of itself', async t => {
  const { take, kept } = app(t), real = fs.promises.writeFile;
  t.after(() => { fs.promises.writeFile = real; });
  fs.promises.writeFile = async (file, data, options) => { await real(file, data.subarray(0, 3), options); throw new Error('ENOSPC'); };
  assert.equal((await take('p', [pasted('a.txt', '0123456789')], 10)).files.length, 0);
  assert.deepEqual(fs.readdirSync(kept), []);
});

// The native sessions' native:send and the room's send, as main wraps them: what went out, and what the owner is told where one is refused.
function senders(t, options) {
  const given = app(t, options), went = [], handlers = {};
  given.attached.hearSends({ register: handle => { for (const name of ['native:send', 'native:stop']) handle(name, (...args) => { went.push([name, ...args]); return 'sent'; }); } })
    .register((channel, fn) => { handlers[channel] = fn; });
  const room = given.attached.hearRoom((...args) => { went.push(['room', ...args]); return 'sent'; });
  return { ...given, went, handlers, toLead: text => handlers['native:send']('p', 'rs', 'id', text), toMember: text => room('project', 'p', { text }) };
}

test('a message whose attached file is gone is refused by name before it goes out, to the lead and to a member', async t => {
  const { put, take, went, toLead, toMember, handlers } = senders(t), notes = put('notes.txt', 'hello'), other = put('other.txt', 'x');
  const { files } = await take('p', [dropped(notes, 5), dropped(other, 1)], 10), text = withFiles('read the notes', files);
  assert.equal(await toLead(text), 'sent');
  fs.rmSync(notes);
  for (const send of [toLead, toMember]) await assert.rejects(async () => send(text), { message: '找不到附加的文件：notes.txt。消息没有发出，请移除或重新附加后再发。' });
  assert.deepEqual(went, [['native:send', 'p', 'rs', 'id', text]]);
  assert.equal(handlers['native:stop']('p'), 'sent', 'the other requests are as they were');
});

test('what may only be out of reach, is a folder, or is no attachment is sent', async t => {
  const { folder, put, toLead } = senders(t), gone = path.join(folder, 'gone.txt'), file = at => ({ name: 'a.txt', size: 1, path: at });
  assert.equal(await toLead(withFiles('', [file(path.join(folder, 'offline', 'a.txt'))])), 'sent', 'its folder cannot be read');
  assert.equal(await toLead(withFiles('', [file(path.join(put('plain', 'x'), 'a.txt'))])), 'sent');
  assert.equal(await toLead(withFiles('', [{ name: 'gone.txt', size: null, path: gone, folder: true }])), 'sent');
  assert.equal(await toLead(withFiles(withFiles('typed', [file(gone)]), [])), 'sent', 'a note the owner typed is words');
  assert.equal(await toLead(undefined), 'sent', 'what is no message is the session\'s to refuse');
  const server = senders(t, { kind: 'ssh' });
  assert.equal(await server.toLead(withFiles('', [file(gone)])), 'sent', 'a path on a server is not looked for here');
});

test('a message never overtakes one whose files are looked at, and none waits long for a folder that does not answer', async t => {
  const { put, went, toLead } = senders(t), real = fs.promises.lstat, there = withFiles('first', [{ name: 'a', size: 1, path: put('a', 'x') }]);
  t.after(() => { fs.promises.lstat = real; });
  await Promise.all([toLead(there), toLead('second')]);
  assert.deepEqual(went.map(args => args[4]), [there, 'second']);
  fs.promises.lstat = () => new Promise(() => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = toLead(there);
  await Promise.resolve();
  t.mock.timers.tick(2000);
  assert.equal(await slow, 'sent');
  t.mock.timers.reset();
});

test('above the box a picture that goes as a file stands among the pictures: counted, removed and told about there, and no chip', async t => {
  pictureReader(t);
  const view = openBox(t, 'af-pictures'), of = name => ({ name, size: 4, path: `C:\\${name}` }), png = of('e.png'), pdf = of('a.pdf');
  const row = () => view.find((_, type) => type?.name === 'UserImages'), said = () => JSON.stringify(view.find(({ className }) => className === 'reading-attachments')?.children ?? null);
  view.pick(view.file('application/pdf', 'a.pdf'), view.file('image/bmp', 'e.png')); await settle();
  view.takes[0].resolve({ files: [pdf, png], error: null }); await settle();
  assert.deepEqual([row().images, row().children.map(({ props }) => props.file), view.fileChips().files], [[], [png], [pdf]]);
  view.paste(view.file('image/png', 'one.png')); await settle();
  assert.deepEqual(row().images, [own]);
  assert.match(said(), /已附加 2 张图片/);
  row().children[0].props.onError('找不到这张图片。');
  assert.deepEqual(view.alerts(), ['找不到这张图片。']);
  row().children[0].props.onRemove();
  assert.deepEqual([row().children, view.fileChips().files], [false, [pdf]]);
  assert.match(said(), /已附加 1 张图片/);
});

// The question which files of a message brought back are gone, over a conversation of two pages and a room.
function goneAsk(t, { kind = 'local', texts = [], older = [], room = [] } = {}) {
  const given = app(t, { kind }), pages = [], handlers = {};
  const item = text => ({ type: 'item.upsert', payload: { kind: 'user-message', content: { text } } });
  const nativeSessions = { snapshot: () => ({ runtimeSessionId: 'rs', events: texts.map(item), hasEarlier: older.length > 0, historyCursor: 'mem:9' }),
    historyPage: async (...args) => { pages.push(args); return { events: older.map(item), hasEarlier: false, historyCursor: null }; } };
  const entries = async () => ({ entries: room.map(([speaker, text]) => ({ speaker: { kind: speaker }, blocks: [{ kind: 'text', text }] })) });
  const nothing = () => {}, known = { nativeSessions, roomHost: { entries }, findProject: id => { if (id !== 'p') throw new Error('项目不存在。'); return { id: 'project', kind }; },
    createIpcAdapter: () => ({ handle: (channel, fn) => { handlers[channel] = fn; }, listen: nothing }), sessions: new Map(), store: { projects: [], settings: {} } };
  const { registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
  registerApplicationIpc(new Proxy(known, { get: (host, key) =>
    key in host ? host[key] : ['rooms', 'typedDrafts', 'registerMemoryIpc', 'waitStuckRole', 'process'].includes(key) ? undefined : nothing }));
  return { ...given, pages, ask: (paths, id = 'p') => handlers['agent:goneFiles'](id, paths) };
}
const named = file => ({ name: path.basename(file), size: 1, path: file });

test('main says which files of the conversation’s own messages are gone, on every page and in the room, and nothing of any other path', async t => {
  const at = name => path.join(os.tmpdir(), `agx-gone-${process.pid}-${name}`), [a, b, c, other, reply] = ['a', 'b', 'c', 'other', 'reply'].map(at);
  const noted = `${withFiles('late', [named(b)])}\n\n你不在场时的对话\n开发 对 测试：hi`;
  const view = goneAsk(t, { texts: [`see ${other}`, noted], older: [withFiles('first', [named(a)])], room: [['owner', withFiles('', [named(c)])], ['agent', withFiles('', [named(reply)])]] });
  assert.deepEqual(await view.ask([b]), [b]); assert.equal(view.pages.length, 0, 'found on the newest page');
  assert.deepEqual(await view.ask([a, b, c, other, reply]), [a, b, c], 'a path only spoken of, or named by a member, is no attachment of the owner’s');
  assert.deepEqual(view.pages[0].slice(0, 2), ['p', 'rs']);
  fs.writeFileSync(a, 'x'); t.after(() => fs.rmSync(a, { force: true }));
  assert.deepEqual(await view.ask([a]), []);
  for (const paths of [undefined, 'a', [1], Array(11).fill(a)]) await assert.rejects(view.ask(paths), { message: '无法读取这个文件。' });
  await assert.rejects(view.ask([a], 'elsewhere'), { message: '项目不存在。' });
});

test('of an SSH project, an offline folder or a folder itself nothing is said to be missing', async t => {
  const gone = path.join(os.tmpdir(), `agx-gone-${process.pid}`), offline = path.join(gone, 'away', 'a.txt');
  assert.deepEqual(await goneAsk(t, { kind: 'ssh', texts: [withFiles('', [named(gone)])] }).ask([gone]), []);
  assert.deepEqual(await goneAsk(t, { texts: [withFiles('', [named(offline), { ...named(gone), size: null, folder: true }])] }).ask([offline, gone]), []);
});

test('the page asks main by the terminal and the paths', async t => {
  const { bridge, calls } = app(t);
  assert.equal((await bridge.nativeSession.goneFiles('p', ['a'])).ok, true); assert.deepEqual(calls, ['agent:goneFiles']);
});
