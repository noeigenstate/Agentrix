// A file changed or deleted elsewhere under unsaved text: the owner says which one stays, only the version asked about is replaced, and what goes can be put back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createInterface } = require('node:readline');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { createKeptFiles, localDisk, remoteDisk } = require('../electron/features/files/kept-files.cjs');
const { readProjectFile, saveProjectFile } = require('../electron/project-files.cjs');

const wait = setTimeout, running = new Set();
// Until done() holds: after each answer of the main process the view takes its own steps, and with none under way nothing more can change.
async function settle(done) {
  for (;;) {
    for (let turn = 0; turn < 60; turn++) { if (done()) return; await null; }
    assert.ok(running.size, 'nothing is under way and it still does not hold');
    await Promise.race(running);
  }
}

// A server's worker as its requests answer (integration/remote-worker.py), over a folder here.
function worker(root) {
  const project = { id: 'far', path: root }, at = name => path.join(root, name), sent = [];
  const revisionOf = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const refuse = error => { throw Object.assign(new Error(error.code === 'ENOENT' ? `[Errno 2] No such file or directory: '${error.path}'` : error.message), { remoteError: true }); };
  let part;
  const ops = {
    stat: ({ path: name }) => { const stat = fs.statSync(at(name)); return { size: stat.size, revision: revisionOf(stat), file: stat.isFile(), directory: stat.isDirectory() }; },
    read: ({ path: name, offset, length }) => fs.readFileSync(at(name)).subarray(offset, offset + length).toString('base64'),
    preview: ({ path: name, page }) => readProjectFile(project, name, page),
    'replace-start': ({ path: name, revision }) => {
      if (revision !== null && revisionOf(fs.statSync(at(name))) !== revision) throw new Error('changed');
      fs.mkdirSync(path.dirname(at(name)), { recursive: true }); part = { name, revision, data: [] }; return { id: 't' }; },
    'upload-chunk': ({ data }) => { part.data.push(Buffer.from(data, 'base64')); },
    'upload-finish': () => {
      if (part.revision !== null && revisionOf(fs.statSync(at(part.name))) !== part.revision) throw new Error('changed');
      fs.writeFileSync(at(part.name), Buffer.concat(part.data), { flag: part.revision === null ? 'wx' : 'w' }); },
    'upload-cancel': () => {},
    'save-file': ({ path: name, page, revision, data }) => saveProjectFile(project, name, page, revision, Buffer.from(data, 'base64').toString('utf8')),
  };
  // before and after stand for the connection: what they throw is no answer of the server.
  const remote = { sent, info: { root }, before() {}, after() {}, request: async (op, message) => {
    sent.push(op); remote.before(op);
    const value = await (async () => ops[op](message))().catch(refuse);
    remote.after(op); return value;
  } };
  return remote;
}

function host(t, { ssh = false, keepAccess } = {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-conflict-'))), root = path.join(folder, 'project'), handles = new Map();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true })); fs.mkdirSync(root);
  const project = { id: 'p', kind: ssh ? 'ssh' : 'local', path: root }, remote = worker(root);
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => project, remoteFor: () => remote, fileOperations: { keepAccess },
    previewResources: { open: () => ({ url: 'project-preview://x', previewId: 'x' }), close() {} }, app: { getPath: () => path.join(folder, 'data') } });
  const call = (name, ...args) => handles.get(`project:${name}`)('p', ...args), answer = name => (_id, ...args) => {
    const run = (async () => { try { return { ok: true, value: await call(name, ...args) }; } catch (error) { return { ok: false, error: error.message }; } })();
    running.add(run); return run.finally(() => running.delete(run)); };
  const data = path.join(folder, 'data/kept-files'), text = content => ({ content, encoding: 'utf-8', bom: 0, crlf: false });
  const revision = async name => (await call('file', name)).revision;
  return { call, answer, remote, revision, data,
    overwrite: async (name, content) => call('file-overwrite', name, await revision(name), text(content)),
    // The text of every version kept, whichever file it is of.
    stored: () => fs.readdirSync(data).map(name => fs.readFileSync(path.join(data, name), 'utf8')).sort(),
    // Puts back the version with this text, as the list offers it.
    async restore(name, content) {
      const wanted = createHash('sha256').update(content).digest('hex'), version = (await call('file-kept', name)).find(item => item.id === wanted);
      assert.ok(version, `${content} is offered`); return call('file-restore', name, await revision(name), version.id); },
    at: name => path.join(root, name),
    write: (name, text) => fs.writeFileSync(path.join(root, name), text), read: name => fs.readFileSync(path.join(root, name), 'utf8') };
}

// The real view over the real main-process handlers. `asked` is the question open now.
async function open(t, { ssh = false, autoSave = false, content = 'one\n', name = 'a.txt', onOverwrite } = {}) {
  const disk = host(t, { ssh }); disk.write(name, content);
  const confirms = [], errors = [], timers = new Map(); let id = 0, tree, guard, blur;
  const bridge = { editorDirty() {}, gitStatus: async () => ({ ok: false }), closePreview: async () => {}, copy: async () => ({ ok: true }),
    readFile: disk.answer('file'), fileState: disk.answer('file-state'), saveFile: disk.answer('save-file'), keepFileText: disk.answer('file-keep'), keptFile: disk.answer('file-kept'),
    restoreFile: disk.answer('file-restore'), overwriteFile: async (...args) => { onOverwrite?.(disk); return disk.answer('file-overwrite')(...args); },
    confirmEditorClose: async () => { confirms.push(true); return { ok: true, value: 'cancel' }; } };
  stubGlobals(t, { // The view's own waits stand still; the short ones between two tries to replace a file on Windows run.
    setTimeout: (run, ms) => { if (ms < 1000) return wait(run, ms); timers.set(++id, run); return id; }, clearTimeout: at => timers.delete(at), requestAnimationFrame() {},
    document: { visibilityState: 'visible', hasFocus: () => true, activeElement: null, body: {} },
    window: { agentrix: bridge, addEventListener: (type, run) => { if (type === 'blur') blur = run; }, removeEventListener() {} } }, () => ui.dispose());
  const ui = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './platform': { commandShortcut: key => key },
    './i18n': { t: text => text }, './CodeEditor': { CodeEditor() {}, findConflicts: () => [] }, './editor-commands': {}, 'react-dom': { flushSync(run) { run(); draw(); } } });
  const props = { projectId: 'p', filePath: name, autoSave, onClose() {}, onError: message => errors.push(message), onOpenLink() {}, registerGuard: value => { guard = value; } };
  const draw = () => { tree = elements(ui.render('FilePreview', props).result); return tree; };
  const box = () => draw().find(item => item.type === 'textarea')?.props, asked = () => draw().find(item => item.props.question)?.props;
  const press = label => draw().find(item => item.type === 'button' && [item.props.children, item.props['aria-label']].flat().includes(label)).props.onClick();
  const versions = () => draw().find(item => item.props.versions)?.props;
  const note = () => [draw().find(item => item.props.className?.startsWith('editor-message'))?.props.children].flat()[0];
  await settle(box);
  return { ...disk, disk, confirms, errors, box, asked, press, note, draw, versions,
    // Clicks the version that is `at` places from the newest.
    give: at => { const { versions: all, onRestore } = versions(); onRestore(all[at].id); }, name, blur: () => blur(), leave: () => guard(),
    key: () => box().onKeyDown({ ctrlKey: true, key: 's', preventDefault() {}, stopPropagation() {} }),
    type: value => { box().onChange({ target: { value } }); draw(); },
    // Answers the question once it is open.
    async say(choice) { await settle(asked); const { question } = asked(); asked().onAnswer(choice); return question; } };
}

for (const ssh of [false, true]) test(`${ssh ? 'on a server' : 'here'}: a save over a changed file asks, writes the owner's text only when told, and brings the other version back`, async t => {
  const view = await open(t, { ssh });
  view.type('mine\n'); view.write('a.txt', 'theirs\r\n'); view.key();
  assert.deepEqual(await view.say('cancel'), { state: 'changed', whole: true, again: false });
  await settle(() => !view.asked()); assert.deepEqual([view.read('a.txt'), view.box().value], ['theirs\r\n', 'mine\n'], 'cancelled: both stay');
  view.key(); await view.say('mine'); await settle(() => view.note() === '已保存');
  assert.deepEqual([view.read('a.txt'), view.box().value, view.box().disabled], ['mine\n', 'mine\n', false]);
  await settle(view.versions); assert.deepEqual(view.versions().versions.map(item => item.mine), [false]);
  view.give(0); await settle(() => view.box()?.value === 'theirs\n' && view.versions()?.versions[0].mine);
  assert.equal(view.read('a.txt'), 'theirs\r\n', 'byte for byte');
  assert.equal(view.versions().versions.length, 1, 'the version that is back in the file is not offered');
  view.give(0); await settle(() => view.box()?.value === 'mine\n');
  assert.deepEqual([view.read('a.txt'), view.confirms.length], ['mine\n', 0]);
});

for (const ssh of [false, true]) test(`${ssh ? 'on a server' : 'here'}: a deleted file is made again with its folder, or the text given up and still brought back`, async t => {
  const view = await open(t, { ssh });
  view.type('mine\n'); fs.rmSync(view.at('a.txt')); view.key();
  assert.equal((await view.say('disk')).state, 'missing');
  await settle(() => !view.box()); assert.equal(fs.existsSync(view.at('a.txt')), false);
  await settle(view.versions); view.give(0); await settle(() => view.box()?.value === 'mine\n'); assert.equal(view.read('a.txt'), 'mine\n');
  const text = { content: '\u4e2d\n', encoding: 'utf-8', bom: 3, crlf: true };
  await view.call('file-overwrite', 'deep/er/b.txt', null, text); assert.equal(view.read('deep/er/b.txt'), '\ufeff\u4e2d\r\n');
  assert.deepEqual(await view.call('file-overwrite', 'deep/er/b.txt', null, { ...text, content: 'other' }), { changed: true }, 'a file there by now is left alone');
});

test('a file that changes again while the owner chooses is not overwritten: the question comes again', async t => {
  let writes = 0;
  const view = await open(t, { onOverwrite: disk => { if (!writes++) disk.write('a.txt', 'third\n'); } });
  view.type('mine\n'); view.write('a.txt', 'second\n'); view.key(); await view.say('mine');
  await settle(() => view.asked()?.question.again); assert.equal(view.read('a.txt'), 'third\n');
  await view.say('mine'); await settle(() => view.note() === '已保存');
  assert.deepEqual([view.read('a.txt'), writes], ['mine\n', 2]);
  await settle(view.versions); view.give(0); await settle(() => view.box()?.value === 'third\n');
});

test('leaving and refreshing ask the same question, and an automatic save never answers it', async t => {
  const view = await open(t, { autoSave: true });
  view.type('mine\n'); view.write('a.txt', 'theirs\n'); view.blur(); await settle(() => /其他程序修改/.test(view.note()));
  assert.deepEqual([view.read('a.txt'), view.asked()], ['theirs\n', undefined]);
  let left; void view.leave().then(value => { left = value; }); await view.say('cancel'); await settle(() => left !== undefined);
  assert.deepEqual([left, view.box().value, view.confirms.length], [false, 'mine\n', 0]);
  view.press('刷新文件'); await view.say('disk'); await settle(() => view.box()?.value === 'theirs\n' && !view.box().readOnly);
  assert.equal(await view.leave(), true); assert.equal(view.read('a.txt'), 'theirs\n');
});

test('leaving at once after the file was deleted asks about that, not whether to save', async t => {
  const view = await open(t);
  view.type('mine\n'); fs.rmSync(view.at('a.txt')); const left = view.leave();
  assert.equal((await view.say('mine')).state, 'missing'); assert.equal(await left, true);
  assert.deepEqual([view.read('a.txt'), view.confirms.length], ['mine\n', 0]);
});

// One request a line, answered by the worker the app sends to servers.
const pythonWorker = String.raw`
import json, os, runpy, sys
worker = runpy.run_path(sys.argv[1])["Worker"](lambda _: None)
worker.root = os.path.realpath(sys.argv[2])
run = {"stat": lambda m: worker.metadata(m["path"]), "read": lambda m: worker.read(m["path"], m["offset"], m["length"], m["revision"]),
       "replace-start": lambda m: worker.start_replacement(m["path"], m["size"], m["revision"], m["mode"]), "upload-chunk": lambda m: worker.upload_chunk(m["transfer"], m["offset"], m["data"]),
       "upload-finish": lambda m: worker.finish_upload(m["transfer"]), "upload-cancel": lambda m: worker.cancel_upload(m["transfer"]), "preview": lambda m: worker.preview(m["path"], 0)}
for line in sys.stdin:
    message = json.loads(line)
    try: answer = {"value": run[message["op"]](message)}
    # In the words of a server, where Windows has its own numbers.
    except OSError as error: answer = {"error": "[Errno %s] %s" % (error.errno, error.strerror)}
    except Exception as error: answer = {"error": str(error)}
    print(json.dumps(answer), flush=True)
`;

// The real worker over a folder here, with versions kept beside it. cut: the request the connection drops at; from there on nothing is answered.
async function server(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-conflict-'))), root = path.join(folder, 'project'), at = name => path.join(root, name);
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  const python = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-u', '-c', pythonWorker, path.join(__dirname, '../integration/remote-worker.py'), root],
    { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }), closed = new Promise(resolve => python.once('close', resolve));
  t.after(async () => { python.stdin.end(); await closed; fs.rmSync(folder, { recursive: true, force: true }); });
  if (await new Promise(resolve => { python.once('spawn', () => resolve(false)); python.once('error', () => resolve(true)); })) return null;
  const lines = createInterface({ input: python.stdout })[Symbol.asyncIterator]();
  const link = { cut: null, request: async (op, message) => {
    if (link.cut === op) link.cut = 'all';
    if (link.cut === 'all') throw new Error('SSH 连接已断开，请重新连接。');
    python.stdin.write(`${JSON.stringify({ op, ...message })}\n`);
    const { value, error } = JSON.parse((await lines.next()).value); if (error) throw Object.assign(new Error(error), { remoteError: true }); return value; } };
  const kept = createKeptFiles({ folder: () => path.join(folder, 'kept') }), disk = remoteDisk(link, 'sub/a.txt'), text = { content: 'mine\n', encoding: 'utf-8', bom: 0, crlf: false };
  const restore = async at => kept.restore('k', disk, (await disk.look())?.revision ?? null, (await kept.offered('k', disk))[at].id);
  return { at, link, kept, disk, text, restore, file: at('sub/a.txt'), names: () => fs.readdirSync(at('sub')) };
}

test('the worker on the server takes the same steps: overwritten, restored byte for byte, refused when changed, made again', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { at, kept, disk, text, file, restore } = far;
  const theirs = Buffer.from('\ufeff中文\r\nmixed\n'); fs.writeFileSync(file, theirs);
  const asked = (await disk.look()).revision; assert.deepEqual(await kept.overwrite('k', disk, asked, text), {}); assert.equal(fs.readFileSync(file, 'utf8'), 'mine\n');
  assert.deepEqual(await kept.overwrite('k', disk, asked, { ...text, content: 'again\n' }), { changed: true });
  assert.deepEqual(await restore(0), {}); assert.deepEqual(fs.readFileSync(file), theirs);
  fs.rmSync(at('sub'), { recursive: true }); assert.deepEqual(await kept.overwrite('k', disk, `${asked}#0-1-0`, text), { changed: true }, 'gone by now: asked again');
  await kept.overwrite('k', disk, null, text); assert.equal(fs.readFileSync(file, 'utf8'), 'mine\n');
  assert.deepEqual(await kept.overwrite('k', disk, null, { ...text, content: 'again\n' }), { changed: true }, 'a file there by now is left alone');
  const bytes = Buffer.from([0, 255, 2]); fs.writeFileSync(file, bytes); await kept.overwrite('k', disk, (await disk.look()).revision, text);
  await restore(0); assert.deepEqual(fs.readFileSync(file), bytes, 'what is no text comes back too');
});

test('on a server a version over 1 MB comes back whole, a larger one than can be kept is refused before anything is written, and a drop leaves no empty or half file', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { link, kept, disk, text, file, restore, names } = far, long = 'long line\n'.repeat(150_000);
  fs.writeFileSync(file, long); await kept.overwrite('k', disk, (await disk.look()).revision, text);
  for (const cut of ['upload-chunk', 'upload-finish']) {
    link.cut = cut; const { revision } = await (async () => { link.cut = null; const there = await disk.look(); link.cut = cut; return there; })(), [{ id }] = await kept.offered('k', disk);
    await assert.rejects(kept.restore('k', disk, revision, id), cut === 'upload-finish' ? /不能确定/ : /已断开/);
    link.cut = null; assert.equal(fs.readFileSync(file, 'utf8'), 'mine\n');
  }
  await restore(0); assert.equal(fs.readFileSync(file, 'utf8'), long);
  fs.rmSync(file); const [{ id }] = await kept.offered('k', disk); link.cut = 'upload-finish';
  await assert.rejects(kept.restore('k', disk, null, id), /不能确定/); assert.equal(fs.existsSync(file), false);
  link.cut = null; await kept.restore('k', disk, null, id); assert.equal(fs.existsSync(file), true);
  fs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1, 'a')); await assert.rejects(kept.overwrite('k', disk, (await disk.look()).revision, text), /超过 4 MB/);
  assert.equal(fs.statSync(file).size, 4 * 1024 * 1024 + 1); assert.ok(names().includes('a.txt'));
});

for (const what of ['writes', 'deletes']) test(`another program ${what} the file while it is overwritten or restored: every version stays`, async t => {
  let meddle = null;
  const disk = host(t, { keepAccess: async () => { const run = meddle; meddle = null; run?.(); } }), other = () => what === 'writes' ? disk.write('a.txt', 'OTHER') : fs.rmSync(disk.at('a.txt'));
  disk.write('a.txt', 'THEIRS'); await disk.overwrite('a.txt', 'MINE');
  meddle = other; assert.deepEqual(await disk.restore('a.txt', 'THEIRS'), { changed: true });
  assert.deepEqual(disk.stored(), ['MINE', 'THEIRS']); disk.write('a.txt', 'OTHER');
  meddle = other; assert.deepEqual(await disk.overwrite('a.txt', 'MORE'), { changed: true });
  assert.deepEqual(disk.stored(), ['MINE', 'OTHER', 'THEIRS']); disk.write('a.txt', 'x');
  assert.deepEqual(await disk.restore('a.txt', 'THEIRS'), {}); assert.equal(disk.read('a.txt'), 'THEIRS');
});

test('the app dies between storing and replacing: after a restart the version is offered and comes back', async t => {
  const near = host(t); near.write('a.txt', 'THEIRS'); await near.overwrite('a.txt', 'MINE');
  const [{ id }] = await near.call('file-kept', 'a.txt'), key = 'p:a.txt', real = localDisk({ path: path.dirname(near.at('a.txt')) }, 'a.txt');
  const start = () => createKeptFiles({ folder: () => near.data }), { revision } = await real.look();
  await new Promise(reached => void start().restore(key, { ...real, replace: () => { reached(); return new Promise(() => {}); } }, revision, id));
  assert.deepEqual([near.read('a.txt'), near.stored()], ['MINE', ['MINE', 'THEIRS']]);
  const again = start(); assert.deepEqual((await again.offered(key, real)).map(item => item.id), [id], 'not the version the file holds');
  assert.deepEqual(await again.restore(key, real, revision, id), {}); assert.equal(near.read('a.txt'), 'THEIRS');
});

test('a version clicked while unsaved text meets a new conflict: the question first, then exactly that version', async t => {
  const view = await open(t, { content: 'PRECIOUS' });
  view.type('first'); view.write('a.txt', 'PRECIOUS 2'); view.key(); await view.say('mine'); await settle(view.versions);
  view.type('typed later'); view.write('a.txt', 'newer'); view.give(0);
  assert.equal((await view.say('mine')).state, 'changed'); await settle(() => view.box()?.value === 'PRECIOUS 2');
  await settle(() => view.versions()?.versions[0].mine); assert.deepEqual(view.versions().versions.map(item => item.mine), [true, false]);
  assert.deepEqual([view.read('a.txt'), view.stored()], ['PRECIOUS 2', ['PRECIOUS 2', 'newer', 'typed later']]);
});

test('a second conflict adds to the versions, the same bytes twice in a row are kept once, and each says whose text it is', async t => {
  const near = host(t), list = async () => (await near.call('file-kept', 'a.txt')).map(item => item.mine);
  near.write('a.txt', 'ONE'); await near.overwrite('a.txt', 'MINE'); near.write('a.txt', 'TWO'); await near.overwrite('a.txt', 'MINE 2');
  assert.deepEqual([near.stored(), await list()], [['ONE', 'TWO'], [false, false]]);
  near.write('a.txt', 'TWO'); await near.overwrite('a.txt', 'MINE 3'); assert.deepEqual(near.stored(), ['ONE', 'TWO']);
  await near.restore('a.txt', 'ONE'); assert.deepEqual([near.stored(), await list()], [['MINE 3', 'ONE', 'TWO'], [true, false]]);
  await near.restore('a.txt', 'TWO'); assert.deepEqual(await list(), [false, true], 'a version put back keeps its owner');
  await assert.rejects(near.call('file-restore', 'a.txt', await near.revision('a.txt'), '../a.txt'), /没有可以恢复/);
});

test('on a server the answer to a write is lost: equal is saved, and what cannot be told is never called unwritten', async t => {
  const far = host(t, { ssh: true }), { remote } = far, gone = () => { throw new Error('SSH 连接已断开，请重新连接。'); };
  far.write('a.txt', 'THEIRS'); remote.after = op => { if (op === 'upload-finish') { remote.after = () => {}; gone(); } };
  assert.equal((await far.overwrite('a.txt', 'MINE')).preview.content, 'MINE'); assert.deepEqual(far.stored(), ['THEIRS']);
  remote.after = op => { if (op === 'upload-finish') { remote.after = () => {}; far.write('a.txt', 'OTHER'); gone(); } };
  assert.deepEqual(await far.overwrite('a.txt', 'MORE'), { changed: true, unsure: true });
  const revision = await far.revision('a.txt'); remote.after = op => { if (op === 'upload-finish') { remote.before = gone; gone(); } };
  await assert.rejects(far.call('file-overwrite', 'a.txt', revision, { content: 'LAST', encoding: 'utf-8', bom: 0, crlf: false }),
    error => /不能确定/.test(error.message) && !/什么都没有写|没有保存/.test(error.message));
  assert.deepEqual((await far.call('file-kept', 'a.txt')).length, 3, 'offered while the server is away');
});

test('a file that already holds the text to be saved asks nothing: a save whose answer was lost is saved', async t => {
  const view = await open(t, { ssh: true }), drop = () => { throw new Error('SSH 连接已断开，请重新连接。'); };
  view.type('mine\n'); view.remote.after = op => { if (op === 'save-file') { view.remote.after = () => {}; drop(); } };
  view.key(); await settle(() => view.note() === '已保存'); assert.deepEqual([view.asked(), view.box().value, view.read('a.txt')], [undefined, 'mine\n', 'mine\n']);
});

test('two names that differ in capitals alone are two files where the folder says so', async t => {
  const near = host(t), folder = path.dirname(near.at('a.txt'));
  if (process.platform === 'win32') spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', folder, 'enable'], { windowsHide: true });
  near.write('A.txt', 'UPPER'); if (fs.existsSync(near.at('a.txt'))) return t.skip('no case-sensitive folder here');
  near.write('a.txt', 'lower'); await near.overwrite('A.txt', 'MINE');
  assert.deepEqual([await near.call('file-kept', 'a.txt'), (await near.call('file-kept', 'A.txt')).length], [[], 1]);
});

test('a folder link taken away: the file is made at the path it was opened under, not where the link led', async t => {
  const near = host(t), mine = { content: 'MINE', encoding: 'utf-8', bom: 0, crlf: false }; fs.mkdirSync(near.at('v1')); near.write('v1/a.txt', 'THEIRS'); fs.symlinkSync(near.at('v1'), near.at('cur'), 'junction');
  await near.call('file', 'cur/a.txt'); fs.rmSync(near.at('cur'));
  assert.equal((await near.call('file-overwrite', 'cur/a.txt', null, mine)).changed, undefined);
  assert.deepEqual([near.read('cur/a.txt'), near.read('v1/a.txt')], ['MINE', 'THEIRS']);
});

test('a disk without links, as Windows reports it for FAT32 and exFAT, gets the file by copy', async t => {
  const near = host(t); near.write('a.txt', 'THEIRS'); await near.call('file', 'a.txt'); fs.rmSync(near.at('a.txt'));
  t.mock.method(fs.promises, 'link', async () => { throw Object.assign(new Error('link'), { code: 'EISDIR' }); });
  await near.call('file-overwrite', 'a.txt', null, { content: 'MINE', encoding: 'utf-8', bom: 0, crlf: false }); assert.equal(near.read('a.txt'), 'MINE');
});

test('a version goes only when it is 30 days old, at the start too, and a copy being written stays', async t => {
  const near = host(t), DAY = 86_400_000; let time = 100 * DAY;
  near.write('a.txt', 'THEIRS'); fs.utimesSync(near.at('a.txt'), new Date(0), new Date(0));
  const kept = createKeptFiles({ folder: () => near.data, now: () => time }), text = { content: 'MINE', encoding: 'utf-8', bom: 0, crlf: false };
  const disk = name => localDisk({ path: path.dirname(near.at(name)) }, name), real = disk('a.txt'); near.write('b.txt', 'B'); fs.utimesSync(near.at('b.txt'), new Date(0), new Date(0));
  const both = await Promise.all(['a.txt', 'b.txt'].map(async name => kept.overwrite(name, disk(name), (await disk(name).look()).revision, text)));
  assert.deepEqual([both, near.stored()], [[{}, {}], ['B', 'THEIRS']], 'two at once');
  // Another file's clean-up runs while the copy is there and not yet named.
  const { revision } = await real.look(); const slow = { ...real, copy: async (...args) => {
    await real.copy(...args); fs.utimesSync(args[1], new Date(0), new Date(0)); await kept.clean(); } };
  await kept.overwrite('a.txt', slow, revision, { ...text, content: 'MORE' });
  assert.deepEqual(near.stored(), ['B', 'MINE', 'THEIRS']);
  time += 30 * DAY; await kept.clean(); assert.equal((await kept.offered('a.txt', real)).length, 2);
  time += 10; const [version] = [createHash('sha256').update('THEIRS').digest('hex')]; assert.deepEqual(await kept.offered('a.txt', real), []);
  await assert.rejects(kept.restore('a.txt', real, (await real.look()).revision, version), /没有可以恢复/);
  await kept.clean(); assert.deepEqual(near.stored(), []);
});

test('a file made again has the permissions it had', { skip: process.platform === 'win32' && 'POSIX modes' }, async t => {
  const near = host(t); near.write('run.sh', 'echo'); fs.chmodSync(near.at('run.sh'), 0o750); await near.call('file', 'run.sh'); fs.rmSync(near.at('run.sh'));
  await near.call('file-overwrite', 'run.sh', null, { content: 'mine', encoding: 'utf-8', bom: 0, crlf: false }); assert.equal(fs.statSync(near.at('run.sh')).mode & 0o777, 0o750);
  const far = await server(t); if (!far) return;
  fs.writeFileSync(far.file, 'x'); fs.chmodSync(far.file, 0o750); const { mode } = await far.link.request('preview', { path: 'sub/a.txt' }); fs.rmSync(far.file);
  await far.kept.overwrite('k', remoteDisk(far.link, 'sub/a.txt', mode), null, far.text); assert.equal(fs.statSync(far.file).mode & 0o777, 0o750);
});

test('one version is a button that gives it back; more are a list with the time and whose text each is', t => {
  stubGlobals(t, { document: { addEventListener() {}, removeEventListener() {} } }, () => ui.dispose());
  const given = [], one = { id: 'a', mine: true, at: 1 }, two = { id: 'b', mine: false, at: 2 };
  const ui = hookHarness('src/features/files/RestoreVersions.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './i18n': { t: text => text, currentLanguage: () => 'zh' }, './ExplorerFileActions': { moveInMenu() {} } });
  const buttons = versions => elements(ui.render('RestoreVersions', { versions, disabled: false, onRestore: id => given.push(id) }).result).filter(item => item.type === 'button');
  buttons([one])[0].props.onClick(); assert.deepEqual(given, ['a']);
  buttons([two, one])[0].props.onClick(); assert.deepEqual(given, ['a'], 'the list opens');
  const rows = buttons([two, one]).slice(1); assert.deepEqual(rows.map(row => elements(row.props.children)[0].props.children), ['磁盘上的版本', '我的内容']);
  rows[1].props.onClick(); assert.deepEqual([given, buttons([two, one]).length], [['a', 'a'], 1]);
});

test('a part of a longer file never takes the place of the whole one', async t => {
  const view = await open(t, { content: 'line\n'.repeat(60_000) });
  view.type('mine\n'); view.write('a.txt', 'theirs\n'); view.key();
  assert.equal((await view.say('mine')).whole, false); await settle(() => !view.asked());
  assert.deepEqual([view.read('a.txt'), view.box().value], ['theirs\n', 'mine\n']);
});

test('a refused overwrite leaves the file and the version kept before as they were', { skip: process.platform !== 'win32' && process.getuid?.() === 0 }, async t => {
  const near = host(t); near.write('a.txt', 'first'); await near.overwrite('a.txt', 'mine');
  fs.chmodSync(near.at('a.txt'), 0o444); await assert.rejects(near.overwrite('a.txt', 'again'), /只读/);
  fs.chmodSync(near.at('a.txt'), 0o644); assert.equal(near.read('a.txt'), 'mine');
  await near.restore('a.txt', 'first'); assert.equal(near.read('a.txt'), 'first');
});
