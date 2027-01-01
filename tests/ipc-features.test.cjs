const { test } = require('node:test');
const assert = require('node:assert/strict');

function handlers() {
  const handles = new Map(), listeners = new Map();
  return { handles, listeners, handle: (name, fn) => handles.set(name, fn), listen: (name, fn) => listeners.set(name, fn) };
}

test('voice registrar delegates the original arguments and results', async () => {
  const h = handlers(), calls = [];
  const voiceManager = Object.fromEntries(['getState', 'prepare', 'warm', 'transcribe'].map(name => [name, (...args) => { calls.push([name, ...args]); return name; }]));
  require('../electron/features/voice/ipc.cjs').registerVoiceIpc({ ...h, voiceManager });
  for (const [channel, method] of [['state', 'getState'], ['prepare', 'prepare'], ['warm', 'warm'], ['transcribe', 'transcribe']]) {
    assert.equal(await h.handles.get(`voice:${channel}`)('audio'), method);
  }
  assert.deepEqual(calls, [['getState'], ['prepare'], ['warm'], ['transcribe', 'audio']]);
});

test('updates latch precedes editor confirmation and resets on cancellation and errors', async () => {
  const h = handlers(), calls = [];
  let resolveEditor, quitting = false, response = 0, fail = false;
  const controller = require('../electron/features/updates/ipc.cjs').registerUpdatesIpc({ ...h,
    updateManager: {
      assertCanInstall() {},
      install(beforeQuit) {
        beforeQuit();
        calls.push('install');
        if (fail) throw new Error('install failed');
      },
    },
    allowEditorClose: () => new Promise(resolve => { calls.push('editor'); resolveEditor = resolve; }),
    liveTerminalCount: () => 1, getWindow: () => 'window', t: text => text,
    dialog: { showMessageBox: async window => { assert.equal(window, 'window'); calls.push('terminals'); return { response }; } },
    setQuitting: value => { quitting = value; },
  });
  const install = h.handles.get('updates:install');
  let first = install(); assert.equal(await install(), false); resolveEditor(false); assert.equal(await first, false);
  first = install(); resolveEditor(true); assert.equal(await first, false);
  response = 1; fail = true; first = install(); resolveEditor(true); await assert.rejects(first, /install failed/); assert.equal(quitting, false);
  fail = false; first = install(); resolveEditor(true); assert.equal(await first, true); assert.equal(quitting, true);
  assert.equal(await install(), false);
  controller.onStateChange({ status: 'error' }); assert.equal(quitting, false);
  first = install(); resolveEditor(false); assert.equal(await first, false);
  assert.deepEqual(calls, ['editor', 'editor', 'terminals', 'editor', 'terminals', 'install', 'editor', 'terminals', 'install', 'editor']);
});

test('the About page opens only the named project pages', () => {
  const h = handlers(), opened = [];
  require('../electron/features/updates/ipc.cjs').registerUpdatesIpc({ ...h, updateManager: {}, openExternal: url => opened.push(url) });
  const open = h.handles.get('updates:open-page');
  open('releases'); open('repository');
  assert.deepEqual(opened, ['https://github.com/noeigenstate/Agentrix/releases', 'https://github.com/noeigenstate/Agentrix/']);
  assert.throws(() => open('https://example.com'), /未知/);
  assert.throws(() => open('toString'), /未知/);
  assert.equal(opened.length, 2);
});

test('git registrar preserves detached labels, option coercion and editor cancellation', async () => {
  const h = handlers(), calls = [];
  require('../electron/features/git/ipc.cjs').registerGitIpc({ ...h, findProject: id => ({ id }),
    projectGit: { read: async (project, action, options) => { calls.push([project.id, action, options]); return { repository: true, detached: true, head: '1234567890' }; } },
    setBranch: (id, label) => calls.push([id, label]), affectsEditor: () => true, allowEditorClose: async () => false,
  });
  await h.handles.get('project:git-status')('p');
  assert.deepEqual(calls.at(-1), ['p', 'HEAD 12345678']);
  await h.handles.get('project:git-diff')('p', 'a', { staged: 1, untracked: true });
  assert.deepEqual(calls.at(-1), ['p', 'diff', { path: 'a', staged: false, untracked: true }]);
  const count = calls.length;
  assert.deepEqual(await h.handles.get('project:git-apply')('p', 'patch', { path: 'a' }), { applied: false });
  assert.equal(calls.length, count);
});

test('the question before a revert says when it deletes the file, and Cancel is its default', async () => {
  const h = handlers(), asked = [];
  require('../electron/features/git/ipc.cjs').registerGitIpc({ ...h, findProject: id => ({ id }), projectGit: {}, affectsEditor: () => false,
    getWindow: () => null, dialog: { showMessageBox: async (_window, box) => { asked.push(box); return { response: asked.length - 1 }; } }, t: (text, values) => text.replace('{name}', values?.name) });
  const ask = h.handles.get('project:git-confirm-revert');
  assert.deepEqual([await ask('p', 'src/a.ts', 1, true), await ask('p', 'src/a.ts', 1, true)], [false, true]);
  assert.equal(asked[0].message, '还原会从磁盘删除“src/a.ts”，要删除吗？');
  assert.deepEqual([asked[0].buttons, asked[0].defaultId, asked[0].cancelId], [['取消', '删除这个文件'], 0, 0]);
  await ask('p', 'src/a.ts', 1, false);
  assert.equal(asked[2].message, '还原“src/a.ts”的这处更改？');
});

test('git runtime shares branch labels and broadcasts only actual label changes', () => {
  const calls = []; let broadcasts = 0;
  const runtime = require('../electron/features/git/runtime.cjs').createGitRuntime({ getProjects: () => [{ id: 'p' }],
    broadcast: () => { broadcasts++; },
    execFile: (_file, args, options, done) => { calls.push([args, options]); done(null, args.includes('symbolic-ref') ? '' : 'abcdef012345\n'); },
  });
  runtime.captureBranch({ id: 'p', path: '/p' });
  assert.equal(runtime.getBranch('p'), 'HEAD abcdef01'); assert.equal(broadcasts, 1);
  runtime.setBranch('p', 'HEAD abcdef01'); runtime.setBranch('gone', 'main'); assert.equal(broadcasts, 1);
  runtime.captureBranch({ id: 'p', kind: 'ssh' }); assert.equal(calls.length, 2);
  runtime.remoteBranch('gone', 'remote'); assert.equal(runtime.getBranch('gone'), undefined); assert.equal(broadcasts, 1);
  runtime.remoteBranch('p', 'remote'); runtime.remoteBranch('p', 'remote'); assert.equal(broadcasts, 2);
  runtime.remoteBranch('p', 'r'.repeat(150)); assert.equal(runtime.getBranch('p'), 'r'.repeat(120)); assert.equal(broadcasts, 3);
  runtime.forgetBranch('p'); assert.equal(runtime.getBranch('p'), undefined);
});

test('editor guard shares one pending close, validates replies and times out after 60 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = handlers(), sent = []; let shown = 0, seq = 0, window = { isDestroyed: () => false };
  const guard = require('../electron/features/files/editor-guard.cjs').createEditorGuard({ getWindow: () => window,
    showWindow: () => { shown++; }, send: (...args) => sent.push(args), randomUUID: () => String(++seq), t: text => text,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
  });
  guard.registerEditorIpc(h);
  assert.equal(await guard.allowEditorClose(), true);
  h.listeners.get('editor:dirty')(true, 'p', 'folder/file');
  assert.equal(guard.affectsEditor('p', ['folder']), true); assert.equal(guard.affectsEditor('other', ['folder']), false);
  assert.equal(guard.affectsEditor('p', ['folder/', './folder///', './folder/./file', 'folder//file']), true);
  assert.equal(guard.affectsEditor('p', ['', '.', './']), false);
  const first = guard.allowEditorClose(); assert.equal(guard.allowEditorClose(), first); assert.equal(shown, 1);
  h.listeners.get('editor:close-result')('wrong', true);
  t.mock.timers.tick(59999); assert.equal(guard.allowEditorClose(), first);
  t.mock.timers.tick(1); assert.equal(await first, false);
  const second = guard.allowEditorClose(); h.listeners.get('editor:close-result')('2', 'true'); assert.equal(await second, false);
  const third = guard.allowEditorClose(); h.listeners.get('editor:close-result')('3', true); assert.equal(await third, true);
  assert.equal(await h.handles.get('editor:confirm-close')('name'), 'discard');
  assert.deepEqual(sent, [['editor:request-close', '1'], ['editor:request-close', '2'], ['editor:request-close', '3']]);
  window = null; assert.equal(await guard.allowEditorClose(), true);
  h.listeners.get('editor:dirty')(false); assert.equal(guard.getEditorFile(), null);
});

test('files registrar serializes saves, bounds UTF-8 content and keeps preview tokens', async () => {
  const h = handlers(), requests = []; let finish;
  const controller = require('../electron/features/files/ipc.cjs').registerFilesIpc({ ...h,
    findProject: id => ({ id: 'p', kind: 'ssh' }), remoteFor: () => ({ request: (name, args) => { requests.push([name, args]); return new Promise(resolve => { finish = resolve; }); } }),
    previewResources: { open: (...args) => ({ token: args.slice(1) }) }, send: () => {},
  });
  const save = h.handles.get('project:save-file');
  await assert.rejects(save('p', 'a', 0, 'rev', '中'.repeat(1400000)), /4 MB/); assert.equal(requests.length, 0);
  const first = save('terminal', 'a', 2, 'rev', '中文');
  await assert.rejects(save('p', 'a', 2, 'rev', 'second'), /正在保存/);
  await assert.rejects(save('p', './a', 2, 'rev', 'alias'), /正在保存/);
  await assert.rejects(save('p', 'a/', 2, 'rev', 'trailing'), /正在保存/);
  await assert.rejects(save('p', './', 2, 'rev', 'empty'), /无效的项目文件路径/);
  assert.deepEqual(requests[0], ['save-file', { path: 'a', page: 2, revision: 'rev', data: Buffer.from('中文').toString('base64') }]);
  finish({ kind: 'markdown' }); assert.deepEqual(await first, { kind: 'markdown', token: ['a', 'markdown'] });
  const nested = save('p', 'dir/a', 2, 'rev', 'nested');
  await assert.rejects(save('p', './dir//./a/', 2, 'rev', 'nested alias'), /正在保存/);
  finish({ kind: 'text' }); assert.deepEqual(await nested, { kind: 'text' });
  const retry = save('p', 'a', 2, 'rev', 'retry'); finish({ kind: 'text' }); assert.deepEqual(await retry, { kind: 'text' });
  const progress = { text: 'copy' }; controller.setProgress(progress); assert.equal(h.handles.get('files:progress')(), progress);
});

test('file path copying reserves before remote readiness and shares clipboard supersession', async () => {
  const h = handlers(), clipboardWrites = new (require('../electron/clipboard-writes.cjs').ClipboardWrites)();
  let ready, text = '';
  const remote = { ready: new Promise(resolve => { ready = resolve; }), info: { root: '/remote' } };
  require('../electron/features/files/ipc.cjs').registerFilesIpc({ ...h, clipboardWrites, clipboard: { writeText: value => { text = value; } },
    findProject: () => ({ id: 'p', kind: 'ssh' }), remoteFor: () => remote,
  });
  const copy = h.handles.get('project:copy-paths')('p', ['a'], 'absolute');
  await clipboardWrites.commit(clipboardWrites.reserve(), () => { text = 'newer'; });
  ready(); assert.deepEqual(await copy, { count: 0, superseded: true }); assert.equal(text, 'newer');
});

test('open file location shows a local item selected in its folder, opens the root itself, and refuses SSH and outside paths', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-reveal-'));
  t.after(async () => { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  fs.mkdirSync(path.join(root, 'docs')); fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'a');
  const h = handlers(), shown = [], opened = [];
  let project = { id: 'p', kind: 'local', path: root };
  require('../electron/features/files/ipc.cjs').registerFilesIpc({ ...h, findProject: () => project,
    shell: { showItemInFolder: target => shown.push(target) }, openOutside: async target => { opened.push(target); } });
  const reveal = h.handles.get('project:reveal-entry');
  await reveal('p', 'docs/a.md'); await reveal('p', 'docs'); await reveal('p', '');
  // The native realpath, as the handler's: it also spells out a short 8.3 temp folder (C:\Users\RUNNER~1 on CI).
  assert.deepEqual(shown, [fs.realpathSync.native(path.join(root, 'docs', 'a.md')), fs.realpathSync.native(path.join(root, 'docs'))]);
  assert.deepEqual(opened, [root]);
  await assert.rejects(reveal('p', '../outside'), /无效|之外|ENOENT/);
  project = { id: 'p', kind: 'ssh', path: '/srv' };
  await assert.rejects(reveal('p', 'a'), /本机没有它的位置/);
});

test('remote file links validate the root and try line-suffix removal in order', async () => {
  const h = handlers(), paths = [];
  require('../electron/features/files/ipc.cjs').registerFilesIpc({ ...h, findProject: () => ({ kind: 'ssh' }),
    remoteFor: () => ({ ready: Promise.resolve(), info: { root: '/remote' }, request: async (_name, args) => {
      paths.push(args.path); if (args.path.includes(':')) throw new Error('not found'); return { directory: false };
    } }),
  });
  const open = h.handles.get('project:open-link');
  assert.deepEqual(await open('p', 'a:10:2'), { kind: 'file', path: 'a' }); assert.deepEqual(paths, ['a:10:2', 'a']);
  await assert.rejects(open('p', '../outside'), /项目目录之外/);
  await assert.rejects(open('p', 'javascript:bad'), /只支持网页链接/);
});

test('a folder link of a local project names the folder by its place in the project, as over SSH, and opens no file manager', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { pathToFileURL } = require('node:url');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-folder-link-')), root = path.join(directory, 'project'), docs = path.join(root, 'docs', '中文 dir');
  t.after(async () => { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  fs.mkdirSync(docs, { recursive: true }); fs.mkdirSync(path.join(directory, 'outside')); fs.writeFileSync(path.join(root, 'a.md'), 'a');
  fs.symlinkSync(docs, path.join(root, 'linked'), 'junction'); fs.symlinkSync(path.join(directory, 'outside'), path.join(root, 'escape'), 'junction');
  const h = handlers(), opened = [];
  require('../electron/features/files/ipc.cjs').registerFilesIpc({ ...h, findProject: () => ({ id: 'p', kind: 'local', path: root }),
    openOutside: async target => { opened.push(target); } });
  const open = h.handles.get('project:open-link');
  for (const target of ['docs/中文 dir', './docs/中文 dir/', docs, pathToFileURL(docs).href, 'linked']) assert.deepEqual(await open('p', target), { kind: 'directory', path: 'docs/中文 dir' }, target);
  for (const target of ['.', root]) assert.deepEqual(await open('p', target), { kind: 'directory', path: '' }, target);
  assert.deepEqual(await open('p', 'a.md'), { kind: 'file', path: 'a.md' });
  for (const target of ['../outside', path.join(directory, 'outside')]) await assert.rejects(open('p', target), /无效的项目文件路径/, target);
  await assert.rejects(open('p', 'escape'), /项目目录之外/);
  assert.deepEqual(opened, []);
  assert.deepEqual(await open('p', 'www.example.com/a'), { kind: 'external' });
  assert.deepEqual(opened, ['https://www.example.com/a']);
});

test('reading path reveal selects existing files, opens folders, permits outside results and reports errors without opening files', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { pathToFileURL } = require('node:url');
  const prefix = path.join(os.tmpdir(), 'agentrix-reading-reveal-'), directory = fs.mkdtempSync(prefix);
  t.after(async () => { assert.ok(path.resolve(directory).startsWith(prefix)); await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const root = path.join(directory, 'project'), file = path.join(root, 'docs', '中文 file.md'), outside = path.join(directory, 'outside.png');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'file'); fs.writeFileSync(outside, 'image');
  const h = handlers(), shown = [], opened = [];
  let project = { id: 'p', kind: 'local', path: root }, openError = '';
  require('../electron/features/files/ipc.cjs').registerFilesIpc({ ...h, findProject: () => project,
    shell: { showItemInFolder: target => shown.push(target) },
    openOutside: async target => { opened.push(target); if (openError) throw new Error(openError); },
    remoteFor: () => { throw new Error('must not contact SSH'); },
  });
  const reveal = h.handles.get('project:reveal-path');
  await reveal('p', '["docs/中文 file.md:142:3"]。');
  await reveal('p', pathToFileURL(file).href);
  await reveal('p', '(../outside.png:2)');
  await reveal('p', file.replaceAll(path.sep, path.sep === '/' ? '\\' : '/'));
  await reveal('p', 'docs'); await reveal('p', '.');
  assert.deepEqual(shown, [file, file, outside, file]);
  assert.deepEqual(opened, [path.dirname(file), root], 'only directories are opened');
  for (const target of ['missing.txt:1:2', 'docs/absent', 'docs/中文 file.md/child']) await assert.rejects(reveal('p', target), /未找到此路径/);
  for (const target of [undefined, null, {}, [], 42, '', ' ', 'x'.repeat(4097), 'bad\0path', 'line\nfile', 'javascript:alert(1)', 'https://example.com/a.txt', 'powershell:bad']) await assert.rejects(reveal('p', target), /无效/);
  for (const id of [undefined, null, {}, 42, '', 'x'.repeat(257), 'bad\0id']) await assert.rejects(reveal(id, 'docs'), /无效的项目/);
  assert.equal(shown.length, 4); assert.equal(opened.length, 2);
  openError = 'file manager failed';
  await assert.rejects(reveal('p', 'docs'), /file manager failed/);
  project = { id: 'p', kind: 'ssh', path: '/remote' };
  const before = [shown.length, opened.length];
  for (const target of ['/remote/result.png', 'docs/report.md', 'C:\\local\\report.md', file]) await assert.rejects(reveal('p', target), /本机没有它的位置/);
  assert.deepEqual([shown.length, opened.length], before, 'remote output never resolves against this computer');
});

test('SSH registrar starts absent or exited projects and preserves configuration and error order', () => {
  const h = handlers(), calls = []; let session;
  require('../electron/features/ssh/ipc.cjs').registerSshIpc({ ...h,
    getSSHInfo: () => ({ configExists: true, configFile: '/config' }), sshAuth: { getPending: () => ['pending'], answer: (...args) => args },
    addSSH: input => { calls.push(input); return { project: { id: 'p' }, added: false }; },
    hasSession: () => !!session, getSession: () => session, startTerminal: id => { calls.push(['start', id]); throw new Error('connect'); },
    setStartupError: (...args) => calls.push(['error', ...args]), broadcast: () => calls.push('broadcast'),
  });
  assert.equal(h.handles.get('workspace:add-ssh')({ host: 'host' }), 'p');
  assert.deepEqual(calls, [{ host: 'host', configFile: '/config' }, ['start', 'p'], ['error', 'p', 'connect'], 'broadcast']);
  session = { status: 'shell' }; calls.length = 0; h.handles.get('workspace:add-ssh')({ host: 'host' }); assert.equal(calls.length, 2);
  session.status = 'exited'; calls.length = 0; h.handles.get('workspace:add-ssh')({}); assert.equal(calls.length, 4);
  assert.deepEqual(h.handles.get('ssh:auth-answer')('id', 'answer'), ['id', 'answer']);
});

test('SSH askpass helper stays lazy, uses short paths once and retains fallback cleanup', () => {
  const path = require('node:path'), calls = [];
  const runtime = require('../electron/features/ssh/runtime.cjs').createSshRuntime({ platform: 'win32', integrationDir: '/integration', tempDirectory: () => '/temp',
    fs: { mkdtempSync: prefix => { calls.push(['temp', prefix]); return '/temp/agentrix-ssh-123'; },
      copyFileSync: (...args) => calls.push(['copy', ...args]), rmSync: (...args) => calls.push(['remove', ...args]), rmdirSync: filename => calls.push(['rmdir', filename]) },
    execFileSync: (...args) => { calls.push(['exec', ...args]); throw new Error('short path unavailable'); },
  });
  assert.equal(calls.length, 0);
  const helper = path.join('/temp/agentrix-ssh-123', 'ssh-askpass.exe');
  assert.equal(runtime.prepareAskpass(), helper); assert.equal(runtime.prepareAskpass(), helper); assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].slice(0, 3), ['exec', helper, ['--short-path', helper]]);
  runtime.cleanupAskpass(); assert.deepEqual(calls.at(-1), ['rmdir', '/temp/agentrix-ssh-123']);
});

test('workspace settings delegate updates before broadcast, restore and live voice selection', () => {
  const h = handlers(), calls = []; let settings = { language: 'zh', voiceModel: 'first' };
  require('../electron/features/workspace/ipc.cjs').registerWorkspaceIpc({ ...h, getSettings: () => settings,
    updateStoreSettings: patch => { calls.push('settings'); settings = { ...settings, ...patch }; }, broadcast: () => calls.push('broadcast'),
    clearRestorePlans: () => calls.push('restore'), chooseVoiceModel: model => calls.push(['voice', model]),
  });
  const update = h.handles.get('workspace:settings');
  for (const value of [null, 'bad', []]) assert.throws(() => update(value), /无效的设置/);
  update({ language: 'en', restoreSessions: false, voiceModel: 'second' });
  assert.deepEqual(calls, ['settings', 'broadcast', 'restore', ['voice', 'second']]);
  calls.length = 0; update({}); assert.deepEqual(calls, ['settings', 'broadcast', ['voice', 'second']]);
});

test('workspace removal asks the editor last and preserves cleanup order', async () => {
  const h = handlers(), calls = []; let allow = false;
  require('../electron/features/workspace/ipc.cjs').registerWorkspaceIpc({ ...h, getEditorFile: () => ({ id: 'p' }),
    allowEditorClose: async () => { calls.push('editor'); return allow; }, confirmTerminalClose: async (...args) => { calls.push(args.slice(0, 3)); return true; },
    findProject: id => ({ id }), disposeProjectTerminals: project => calls.push(['terminals', project.id]), closeProjectPreviews: id => calls.push(['previews', id]),
    removeProject: id => calls.push(['remove', id]), forgetBranch: id => calls.push(['branch', id]), broadcast: () => calls.push('broadcast'),
  });
  const remove = h.handles.get('workspace:remove'); assert.equal(await remove('p'), false); assert.deepEqual(calls, [['p', '移除', true], 'editor']);
  allow = true; calls.length = 0; assert.equal(await remove('p'), true);
  // Once, after the confirmation: words may have been typed while it stood open, and a removal taken back must not have let them go.
  assert.deepEqual(calls, [['p', '移除', true], 'editor', ['terminals', 'p'], ['previews', 'p'], ['remove', 'p'], ['branch', 'p'], 'broadcast']);
});

function terminalAddition({ running = true, terminals = [], fail = false } = {}) {
  const h = handlers(), calls = [], project = { id: 'p', terminals: [...terminals] };
  require('../electron/features/terminal/ipc.cjs').registerTerminalIpc({ ...h,
    findProject: () => project, hasSession: () => running,
    addTerminal: id => { assert.equal(id, 'p'); project.terminals.push({ id: 'new' }); calls.push('add'); return 'new'; },
    startTerminal: id => { calls.push(['start', id]); if (fail) throw new Error('start failed'); },
    removeTerminal: id => { calls.push(['remove', id]); project.terminals = project.terminals.filter(terminal => terminal.id !== id); },
    broadcast: () => calls.push('broadcast'),
  });
  return { add: h.handles.get('terminal:add'), calls, project };
}

test('terminal add starts the new terminal when start is omitted or true', () => {
  for (const args of [[], [undefined], [true]]) {
    const h = terminalAddition();
    assert.equal(h.add('p', ...args), 'new');
    assert.deepEqual(h.project.terminals, [{ id: 'new' }]);
    assert.deepEqual(h.calls, ['add', ['start', 'new']]);
  }
});

test('terminal add rejects invalid start flags before mutations, PTY starts or broadcasts', () => {
  for (const options of [{}, { running: false }, { running: false, terminals: [{ id: 'existing' }] }]) {
    for (const start of [null, 0, 1, NaN, '', 'true', 'false', {}, [], { start: false }]) {
      const h = terminalAddition(options), before = structuredClone(h.project);
      assert.throws(() => h.add('p', start), /无效的终端启动选项/);
      assert.deepEqual(h.project, before);
      assert.deepEqual(h.calls, [], 'invalid input must not add/remove records, start a PTY or broadcast');
    }
  }
});

test('terminal reservation returns and broadcasts the new record without starting a PTY', () => {
  for (const options of [{}, { running: false, terminals: [{ id: 'existing' }] }]) {
    const h = terminalAddition(options);
    assert.equal(h.add('p', false), 'new');
    assert.deepEqual(h.project.terminals, [...(options.terminals ?? []), { id: 'new' }]);
    assert.deepEqual(h.calls, ['add', 'broadcast']);
  }
});

test('terminal add reuses a primary placeholder with no running session, starting only when requested', () => {
  for (const start of [undefined, true, false]) {
    const h = terminalAddition({ running: false });
    assert.equal(h.add('p', start), 'p');
    assert.deepEqual(h.project.terminals, []);
    assert.deepEqual(h.calls, start !== false ? [['start', 'p']] : ['broadcast']);
  }
});

test('terminal add rolls back a failed new start and never removes the primary placeholder on failure', () => {
  for (const running of [true, false]) {
    const h = terminalAddition({ running, fail: true });
    assert.throws(() => h.add('p'), /start failed/);
    assert.deepEqual(h.project.terminals, []);
    assert.deepEqual(h.calls, running ? ['add', ['start', 'new'], ['remove', 'new']] : [['start', 'p']]);
  }
});

test('terminal attach returns an empty PTY snapshot for native hosts without invoking PTY methods', () => {
  const h = handlers();
  let session = { nativeStructured: true, sessionId: 'native-host' };
  require('../electron/features/terminal/ipc.cjs').registerTerminalIpc({ ...h,
    findProject: () => ({ id: 'p' }), getSession: () => session,
  });
  const attach = h.handles.get('terminal:attach');
  assert.deepEqual(attach('t'), { sessionId: null, seq: 0, data: '' });
  session = { nativeStructured: true, flush() { throw new Error('not a PTY'); },
    get approval() { throw new Error('no PTY capability for native hosts'); } };
  assert.deepEqual(attach('t'), { sessionId: null, seq: 0, data: '' });
});

test('window IPC toggles and reports fullscreen and reads the live window', () => {
  const h = handlers(), calls = []; let fullscreen = false, maximized = false;
  let window = { isFullScreen: () => fullscreen, setFullScreen: value => { fullscreen = value; calls.push(value); },
    isMaximized: () => maximized, maximize: () => { maximized = true; }, unmaximize: () => { maximized = false; } };
  require('../electron/app/window-ipc.cjs').registerWindowIpc({ ...h, getWindow: () => window, requestQuit: () => 'quit' });
  h.listeners.get('window:maximize')(); assert.equal(maximized, true); h.listeners.get('window:maximize')(); assert.equal(maximized, false);
  assert.equal(h.handles.get('window:is-fullscreen')(), false);
  h.listeners.get('window:fullscreen')(); assert.equal(fullscreen, true); assert.equal(h.handles.get('window:is-fullscreen')(), true);
  h.listeners.get('window:fullscreen')(); assert.equal(fullscreen, false); assert.equal(h.handles.get('window:is-fullscreen')(), false);
  assert.deepEqual(calls, [true, false]);
  window = { isFullScreen: () => true, setFullScreen: value => calls.push(value), minimize: () => calls.push('new window') };
  h.listeners.get('window:minimize')(); assert.equal(calls.at(-1), 'new window');
  assert.equal(h.handles.get('window:is-fullscreen')(), true);
  h.listeners.get('window:fullscreen')(); assert.equal(calls.at(-1), false);
  assert.equal(h.handles.get('app:quit')(), 'quit');
});

test('新建终端并分屏 asks for a terminal of the owner’s own; a pane the orchestrator starts in and the first pane do not', () => {
  for (const [args, ownerShell] of [[[], true], [[true], true], [[false], false]]) {
    const h = handlers(), options = [];
    require('../electron/features/terminal/ipc.cjs').registerTerminalIpc({ ...h, findProject: () => ({ id: 'p', terminals: [{ id: 'p' }] }), hasSession: () => true,
      addTerminal: (id, option) => { options.push(option); return 'new'; }, startTerminal() {}, removeTerminal() {}, broadcast() {} });
    assert.equal(h.handles.get('terminal:add')('p', ...args), 'new');
    assert.deepEqual(options, [{ ownerShell }], JSON.stringify(args));
  }
  const h = handlers(), options = [];
  require('../electron/features/terminal/ipc.cjs').registerTerminalIpc({ ...h, findProject: () => ({ id: 'p', terminals: [] }), hasSession: () => false,
    addTerminal: (_id, option) => { options.push(option); return 'new'; }, startTerminal() {}, removeTerminal() {}, broadcast() {} });
  assert.equal(h.handles.get('terminal:add')('p', true), 'p'); assert.deepEqual(options, [], 'the project’s first pane is its conversation pane');
});

test('terminal registrar flushes before attach, paste, sync and resize, validates resize through preload, and changes focus ownership', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = handlers(), calls = []; let active = null, fileTree = 'p';
  const size = { cols: 90, rows: 22 }, sizes = [{ at: 0, ...size }];
  const session = { status: 'shell', sessionId: 'session', seq: 0, size, chunks: ['data'], bytes: 4, trimmed: 0, sizes,
    flush: () => { calls.push('flush'); session.seq++; }, terminal: { resize: (...args) => calls.push(args) },
    gate: new (require('../electron/terminal-input.cjs').InputGate)(data => calls.push(data)) };
  require('../electron/features/terminal/ipc.cjs').registerTerminalIpc({ ...h, findProject: () => ({ id: 'p' }), getSession: id => id === 't' ? session : undefined,
    hasSession: id => id === 't', getActiveTerminal: () => active, setActiveTerminal: id => { active = id; }, setActiveFileTree: id => { fileTree = id; },
    send: (...args) => calls.push(args),
  });
  const view = { sessionId: 'session', viewId: 'view' };
  assert.deepEqual(h.handles.get('terminal:attach')('t', view), { sessionId: 'session', seq: 1, data: 'data', sizes, ...size, first: true }); assert.equal(calls[0], 'flush');
  assert.deepEqual(h.handles.get('terminal:attach')('missing'), { sessionId: null, seq: 0, data: '' });
  const paste = h.handles.get('terminal:paste'); assert.throws(() => paste('t', 'text', 'stale'), /终端已变化/);
  session.status = 'starting'; assert.throws(() => paste('t', 'text', 'session'), /终端已变化/);
  session.status = 'shell'; assert.throws(() => paste('t', 'x'.repeat(1024 * 1024 + 1), 'session'), /文字太长，终端一次最多能接收 1048576 个字符/);
  assert.throws(() => paste('t', 7, 'session'), /无效的文字/);
  const given = [assert.rejects(paste('t', 'text', 'session'), /终端已变化/)];
  assert.deepEqual(calls, ['flush', 'flush', ['terminal:paste', { id: 't', sessionId: 'session', text: 'text', lineBreak: null, replyView: 'view', pasteId: 1 }]]);
  given.push(assert.rejects(paste('t', 'a\nb', 'session'), /终端已变化/)); assert.equal(calls.at(-1)[1].lineBreak, null, 'a CLI typed in the shell is untracked, so a line break is pasted as it is');
  const count = calls.length;
  let resize, sync, hold, failed; const told = [], listeners = {};
  require('./helpers/load-with-stubs.cjs').loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_, api) => { resize = api.resizeTerminal; sync = api.syncTerminal; hold = api.holdTerminal; api.onTerminalSize(size => told.push(size)); } },
    ipcRenderer: { invoke: async (channel, ...args) => failed || { ok: true, value: await h.handles.get(channel)(...args) }, on: (channel, listener) => { listeners[channel] = listener; } },
  });
  for (const [cols, rows] of [[1, 2], [501, 2], [2, 251], [2.5, 10]]) assert.equal(await resize('t', cols, rows), false);
  for (const stale of ['old', '', null, 1]) assert.equal(await resize('t', 118, 31, stale), false);
  assert.equal(await resize('missing', 118, 31, 'session'), false); assert.equal(await sync('t', 'old'), false);
  assert.equal(await sync('t', 'session', 'view:1', 'text'), false, 'no such paste');
  const held = hold('t', view, 'view:1'); assert.equal(await hold('t', view, 'view:1'), false, 'its number is in use');
  for (const [other, number] of [[{ ...view, viewId: 'other' }, 'x'], [{ ...view, sessionId: 'old' }, 'x'], [view, 1], [view, '']]) assert.equal(await hold('t', other, number), false);
  session.status = 'exited'; assert.equal(await hold('t', view, 'view:2'), false); assert.equal(await sync('t', 'session'), false);
  assert.deepEqual([calls.length, session.size], [count, size]);
  session.status = 'shell';
  assert.deepEqual(await Promise.all([resize('t', 118, 31, 'session'), resize('t', 500, 250), sync('t', 'session')]), [true, true, true]);
  const sized = (seq, cols, rows) => ({ id: 't', sessionId: 'session', seq, cols, rows }), last = sized(session.seq - 1, 500, 250);
  const events = [['terminal:size', sized(session.seq - 3, 118, 31)], ['terminal:size', last]];
  assert.deepEqual([calls.slice(count), session.size], [['flush', [118, 31], events[0], 'flush', [500, 250], events[1], 'flush'], { cols: 500, rows: 250 }]);
  listeners['terminal:size']({}, last); assert.deepEqual(told, [last]);
  await assert.rejects(async () => sync('t', 'session', 'view:1', 7), /无效的文字/);
  assert.equal(await sync('t', 'session', 'view:1', 'text'), true);
  const write = (pasteId, text) => h.listeners.get('terminal:write')('t', text, undefined, 'session', pasteId);
  // Behind the two dictated before it, whose view gives them up.
  assert.deepEqual([write('view:1', 'text'), calls.at(-1), write(1, ''), write(2, ''), await held], [true, 'flush', true, true, true]);
  assert.deepEqual([calls.at(-1), write('view:1', 'text')], ['text', false], 'a text is written once');
  await Promise.all(given);
  failed = { ok: false, error: 'resize failed' };
  await assert.rejects(resize('t', 118, 31, 'session'), /resize failed/); await assert.rejects(sync('t', 'session'), /resize failed/);
  h.listeners.get('terminal:focus')('t', true); assert.equal(active, 't'); assert.equal(fileTree, null);
  h.listeners.get('terminal:focus')('other', false); assert.equal(active, 't'); h.listeners.get('terminal:focus')('t', false); assert.equal(active, null);
});
