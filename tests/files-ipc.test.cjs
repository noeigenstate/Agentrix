const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');

const FILES = ['README.md', 'c++.cpp'];
const LINKS = [['README.md:1', 'README.md'], ['README.md:1-2', 'README.md'], ['README.md:1:2-2:3', 'README.md'], ['c++.cpp:1', 'c++.cpp'], ['c++.cpp:1-2', 'c++.cpp']];

function links(project, remote) {
  const handles = new Map(), opened = [];
  registerFilesIpc({ handle: (name, run) => handles.set(name, run), listen() {}, findProject: () => project, remoteFor: () => remote,
    previewResources: {}, shell: {}, openOutside: async target => { opened.push(target); } });
  return { opened, open: target => handles.get('project:open-link')('p', target) };
}

async function localLinks(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-files-ipc-')), root = path.join(folder, 'project');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(root);
  for (const name of FILES) await fs.writeFile(path.join(root, name), 'fixture');
  await fs.writeFile(path.join(folder, 'outside.md'), 'private');
  return links({ id: 'p', kind: 'local', path: root });
}

const remoteLinks = () => links({ id: 'p', kind: 'ssh', path: '/srv/app' }, { ready: Promise.resolve(), info: { root: '/srv/app' },
  request: async (_name, { path: file }) => {
    if (!FILES.includes(file)) throw new Error('[Errno 2] No such file');
    return { directory: false };
  } });

for (const [kind, create] of [['local', localLinks], ['SSH', remoteLinks]]) test(`a ${kind} link to a top-level file opens with a line, a range and a + in its name`, async t => {
  const { open, opened } = await create(t);
  for (const [target, file] of LINKS) assert.deepEqual(await open(target), { kind: 'file', path: file }, target);
  for (const target of ['javascript:1', 'javascript:1-2', 'data:1:2-3:4', 'vscode://a:3', 'web+app:run', '../outside.md:1-2']) await assert.rejects(open(target), target);
  assert.deepEqual(opened, [], 'nothing opens outside');
  assert.deepEqual(await open('https://example.com/a:1-2'), { kind: 'external' });
  assert.deepEqual(opened, ['https://example.com/a:1-2']);
});
