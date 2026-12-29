const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { readProjectFile, saveProjectFile } = require('../electron/project-files.cjs');

const root = { skip: process.platform !== 'win32' && process.getuid?.() === 0 && 'root may write everything' };

test('a read-only file is told as such when read, and a save it refuses says so in words', root, async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-read-only-')), file = path.join(folder, 'a.txt'), project = { path: folder };
  t.after(() => { fs.chmodSync(file, 0o644); fs.rmSync(folder, { recursive: true, force: true }); });
  fs.writeFileSync(file, 'text');
  assert.equal((await readProjectFile(project, 'a.txt')).readOnly, undefined);
  fs.chmodSync(file, 0o444);
  const read = await readProjectFile(project, 'a.txt'); assert.equal(read.readOnly, true);
  await assert.rejects(saveProjectFile(project, 'a.txt', 0, read.revision, 'mine'), error => /只读/.test(error.message) && !/EPERM|EACCES/.test(error.message));
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readdirSync(folder)], ['text', ['a.txt']]);
});

test('a server that refuses a write is told in words too', async () => {
  const handles = new Map(), remote = { request: async () => { throw new Error("[Errno 13] Permission denied: '/srv/a.txt'"); } };
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => ({ id: 'p', kind: 'ssh', path: '/srv' }), remoteFor: () => remote });
  await assert.rejects(handles.get('project:save-file')('p', 'a.txt', 0, 'r', 'mine'), error => /只读的，或没有写入权限/.test(error.message) && !/Errno/.test(error.message));
});

test('the editor of a read-only file says so before anything is typed, and takes no text', async t => {
  const value = { kind: 'text', content: 'text', readOnly: true, revision: 'r1', name: 'a.txt', path: 'a.txt', size: 4, modifiedAt: 1,
    page: { index: 0, count: 1, byteStart: 0, byteEnd: 4, bom: 0, encoding: 'utf-8' } };
  stubGlobals(t, { document: { hasFocus: () => false }, requestAnimationFrame() {}, window: { addEventListener() {}, removeEventListener() {}, agentrix: { editorDirty() {},
    readFile: async () => ({ ok: true, value }), closePreview: async () => {}, gitStatus: async () => ({ ok: false }) } } }, () => ui.dispose());
  const ui = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './platform': { commandShortcut: key => key },
    './i18n': { t: text => text }, './CodeEditor': { CodeEditor() {}, findConflicts: () => [] }, './editor-commands': {}, 'react-dom': { flushSync: run => run() } });
  const draw = () => elements(ui.render('FilePreview', { projectId: 'p', filePath: 'a.txt', autoSave: false, onClose() {}, onError() {}, onOpenLink() {}, registerGuard() {} }).result);
  draw(); for (let turn = 0; turn < 40; turn++) await null;
  const box = () => draw().find(item => item.type === 'textarea').props;
  assert.equal(box().readOnly, true); box().onChange({ target: { value: 'mine' } }); assert.equal(box().value, 'text');
  assert.match(draw().find(item => item.props.className === 'editor-message').props.children, /只读/);
});
