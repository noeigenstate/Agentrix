const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readProjectFile, saveProjectFile, TEXT_PAGE_BYTES: P } = require('../electron/project-files.cjs');

// Page 0 ends inside "中" (one byte before the page end), so its boundary moves over a character; the file uses CRLF.
const original = 'line\r\n' + 'a'.repeat(P - 7) + '中文' + 'b'.repeat(P) + '\r\nTAIL';
// Bad revisions, each built on the last save's file revision {r}, its range {s}-{e} and the file size {z}.
const refused = ['{r}#{s}-{z1}-1', '{r}#7-{e}-1', '{r}#10-5-1', '{r}#1-2-3', '{r}#{s}-{e}-1\n', '{r}#-1-{e}-1', '{r}#{s}-{e}'];
const fill = (template, r, page, size) => template.replace('{r}', r).replace('{s}', page.byteStart).replace('{e}', page.byteEnd).replace('{z1}', size + 1);

// The same steps on either host: drafts typed one on top of the other, each sent with the revision the last save answered.
const steps = [
  text => text.slice(40),
  text => text + '尾巴',
  text => '插入🙂中文'.repeat(30) + text,
  text => text + 'Y',
  text => text.replace('a', ''),
];

async function nodeRun(directory) {
  const project = { path: directory }, file = path.join(directory, 'big.txt'), out = { saves: [], refused: [] }, drafts = [];
  await fs.writeFile(file, original);
  let page = await readProjectFile(project, 'big.txt', 0), draft = page.content.replace(/\r\n/g, '\n'), answer = page;
  const rest = original.slice(page.content.length);
  for (const step of steps) {
    drafts.push(draft = step(draft));
    answer = await saveProjectFile(project, 'big.txt', 0, answer.revision, draft);
    out.saves.push({ content: answer.content, byteStart: answer.page.byteStart, byteEnd: answer.page.byteEnd, file: (await fs.readFile(file)).toString('base64') });
  }
  const before = await fs.readFile(file), plain = answer.revision.split('#')[0];
  for (const template of refused) {
    out.refused.push(await saveProjectFile(project, 'big.txt', 0, fill(template, plain, answer.page, before.length), 'x').then(() => 'saved', error => error.message));
  }
  assert.deepEqual(await fs.readFile(file), before, 'a refused save leaves the file as it was');
  // An old client's plain revision saves the fixed page as before.
  page = await readProjectFile(project, 'big.txt', 1);
  answer = await saveProjectFile(project, 'big.txt', 1, page.revision.split('#')[0], page.content.replace(/\r\n/g, '\n').replace('b', 'B'));
  out.plain = { content: answer.content, byteStart: answer.page.byteStart, byteEnd: answer.page.byteEnd, file: (await fs.readFile(file)).toString('base64') };
  await fs.writeFile(file, 'external');
  out.external = await saveProjectFile(project, 'big.txt', 1, answer.revision, 'x').then(() => 'saved', error => error.message);
  out.afterExternal = await fs.readFile(file, 'utf8');
  return { out, drafts, rest };
}

const pythonRun = String.raw`
import base64, json, os, runpy, sys
worker_module = runpy.run_path(sys.argv[1])
spec = json.loads(sys.stdin.read())
root = os.path.realpath(sys.argv[2])
worker = worker_module["Worker"](lambda _: None)
worker.root = root
name = os.path.join(root, "big.txt")
read = lambda: open(name, "rb").read()
open(name, "wb").write(spec["original"].encode("utf-8"))
out = {"saves": [], "refused": []}
encode = lambda text: base64.b64encode(text.encode("utf-8")).decode("ascii")
def save(index, revision, text):
    try: return worker.save_file("big.txt", index, revision, encode(text))
    except ValueError as error: return str(error)
answer = worker.preview("big.txt", 0)
for draft in spec["drafts"]:
    answer = save(0, answer["revision"], draft)
    out["saves"].append({"content": answer["content"], "byteStart": answer["page"]["byteStart"], "byteEnd": answer["page"]["byteEnd"], "file": base64.b64encode(read()).decode("ascii")})
before, plain = read(), answer["revision"].split("#")[0]
for template in spec["refused"]:
    filled = template.replace("{r}", plain).replace("{s}", str(answer["page"]["byteStart"])).replace("{e}", str(answer["page"]["byteEnd"])).replace("{z1}", str(len(before) + 1))
    result = save(0, filled, "x")
    out["refused"].append(result if isinstance(result, str) else "saved")
assert read() == before
page = worker.preview("big.txt", 1)
answer = save(1, page["revision"].split("#")[0], page["content"].replace("\r\n", "\n").replace("b", "B", 1))
out["plain"] = {"content": answer["content"], "byteStart": answer["page"]["byteStart"], "byteEnd": answer["page"]["byteEnd"], "file": base64.b64encode(read()).decode("ascii")}
open(name, "wb").write(b"external")
result = save(1, answer["revision"], "x")
out["external"], out["afterExternal"] = result if isinstance(result, str) else "saved", read().decode("utf-8")
print(json.dumps(out))
`;

test('SSH saves lock the written range like local saves: same bytes, same answers, same refusals', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-files-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { out: local, drafts, rest } = await nodeRun(directory);
  const bytes = text => Buffer.from(text.replace(/\r?\n/g, '\r\n'));
  local.saves.forEach((save, index) => assert.deepEqual(Buffer.from(save.file, 'base64'), Buffer.concat([bytes(drafts[index]), Buffer.from(rest)])));
  assert.deepEqual(local.refused, ['请重新读取文件后编辑。', '请重新读取文件后编辑。', '请重新读取文件后编辑。',
    '文件已被其他程序修改，请选择保留哪一份。', '文件已被其他程序修改，请选择保留哪一份。',
    '文件已被其他程序修改，请选择保留哪一份。', '文件已被其他程序修改，请选择保留哪一份。']);
  assert.match(local.external, /其他程序修改/);
  assert.equal(local.afterExternal, 'external');

  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', pythonRun, path.join(__dirname, '../integration/remote-worker.py'), directory],
    { input: JSON.stringify({ original, drafts, refused }), encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout), local);
});

// Two edits on either host: emptying then refilling the last of three pages, and U+FEFF typed at the start of a file
// without a BOM, saved twice. Each save answers its page number and count, the file bytes, or the error.
const threePages = 'a'.repeat(P) + 'b'.repeat(P) + 'c'.repeat(100);
const editRuns = [
  { original: threePages, index: 2, drafts: ['', 'new end', ''] },
  { original: 'plain start\n', index: 0, drafts: ['﻿plain start\n', '﻿plain start\nmore\n', 'no mark\n'] },
];

async function nodeEdits(directory) {
  const project = { path: directory }, file = path.join(directory, 'big.txt'), runs = [];
  for (const run of editRuns) {
    await fs.writeFile(file, run.original);
    let revision = (await readProjectFile(project, 'big.txt', run.index)).revision, index = run.index;
    const answers = [];
    for (const draft of run.drafts) {
      const answer = await saveProjectFile(project, 'big.txt', index, revision, draft).catch(error => error.message);
      if (typeof answer === 'string') { answers.push(answer); break; }
      ({ revision, page: { index } } = answer);
      answers.push({ content: answer.content, index, count: answer.page.count, file: (await fs.readFile(file)).toString('base64') });
    }
    runs.push(answers);
  }
  return runs;
}

const pythonEdits = String.raw`
import base64, json, os, runpy, sys
worker = runpy.run_path(sys.argv[1])["Worker"](lambda _: None)
worker.root = os.path.realpath(sys.argv[2])
name = os.path.join(worker.root, "big.txt")
runs = []
for run in json.loads(sys.stdin.read()):
    open(name, "wb").write(run["original"].encode("utf-8"))
    index = run["index"]
    revision, answers = worker.preview("big.txt", index)["revision"], []
    for draft in run["drafts"]:
        try: answer = worker.save_file("big.txt", index, revision, base64.b64encode(draft.encode("utf-8")).decode("ascii"))
        except ValueError as error: answers.append(str(error)); break
        revision, index = answer["revision"], answer["page"]["index"]
        answers.append({"content": answer["content"], "index": index, "count": answer["page"]["count"], "file": base64.b64encode(open(name, "rb").read()).decode("ascii")})
    runs.append(answers)
print(json.dumps(runs))
`;

test('emptying the last page keeps its page number, and a BOM typed at the start saves again, local and SSH alike', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-files-edits-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const local = await nodeEdits(directory), b64 = text => Buffer.from(text).toString('base64');
  const twoPages = threePages.slice(0, 2 * P);
  assert.deepEqual(local[0], [
    { content: '', index: 2, count: 3, file: b64(twoPages) },
    { content: 'new end', index: 2, count: 3, file: b64(twoPages + 'new end') },
    { content: '', index: 2, count: 3, file: b64(twoPages) },
  ]);
  assert.deepEqual(local[1], [
    { content: '﻿plain start\n', index: 0, count: 1, file: b64('﻿plain start\n') },
    { content: '﻿plain start\nmore\n', index: 0, count: 1, file: b64('﻿plain start\nmore\n') },
    { content: 'no mark\n', index: 0, count: 1, file: b64('no mark\n') },
  ]);
  // A fresh read after emptying the last page shows the last page that has text.
  await fs.writeFile(path.join(directory, 'big.txt'), twoPages);
  assert.equal((await readProjectFile({ path: directory }, 'big.txt', 2)).page.index, 1);

  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', pythonEdits, path.join(__dirname, '../integration/remote-worker.py'), directory],
    { input: JSON.stringify(editRuns), encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout), local);
});

// The add-project dialog, transpiled with its hooks stubbed: each useState takes the next queued value, effects are collected to run by hand.
function addProjectDialog(states = []) {
  const React = require('react'), Module = require('node:module'), ts = require('typescript'), fsSync = require('node:fs');
  const effects = [], hooks = { ...React, useState: initial => [states.length ? states.shift() : initial, () => {}], useRef: current => ({ current }), useEffect: fn => { effects.push(fn); } };
  const filename = path.join(__dirname, '../src/features/workspace/AddProjectDialog.tsx'), mod = new Module(filename, module);
  mod.require = name => name === 'react' ? hooks : name === '@phosphor-icons/react' ? new Proxy({}, { get: () => () => null })
    : name.startsWith('.') ? { t: text => text, currentLanguage: () => 'zh', cliNames: () => '' } : require(name);
  mod._compile(ts.transpileModule(fsSync.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText, filename);
  return { AddProjectDialog: mod.exports.AddProjectDialog, effects, states };
}

test('the add-project dialog stays open on Escape while adding, and its recent list survives a failed or late load', async () => {
  let closed = 0, prevented = 0;
  const cancel = { preventDefault: () => { prevented++; } };
  const busy = addProjectDialog(['local', null, '', '', '', true]).AddProjectDialog({ onClose: () => { closed++; }, onAdded() {}, onError() {} });
  busy.props.onCancel(cancel);
  assert.deepEqual([closed, prevented], [0, 1], 'Escape while busy neither closes nor lets the dialog close itself');
  const harness = addProjectDialog(), idle = harness.AddProjectDialog({ onClose: () => { closed++; }, onAdded() {}, onError() {} });
  idle.props.onCancel(cancel);
  assert.equal(closed, 1);

  const list = idle.props.children.props.children[2].props.children[1];
  // The list awaits its load before this test does, so a settled load has been handled once the test resumes.
  const errors = [], run = load => { harness.effects.length = 0; list.type({ ...list.props, load: () => load, onError: message => errors.push(message) }); return harness.effects[0](); };
  const failed = Promise.reject(new Error('IPC gone'));
  run(failed); await failed.catch(() => {});
  assert.match(errors[0] ?? '', /IPC gone/, 'a rejected load is reported, not left unhandled');
  let finish;
  const late = new Promise((_, reject) => { finish = reject; }), cleanup = run(late);
  cleanup(); finish(new Error('late')); await late.catch(() => {});
  assert.equal(errors.length, 1, 'a load that ends after unmount reports nothing');
});

const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const noop = () => {}, icons = new Proxy({}, { get: () => noop });
const fillIn = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);

// The remote files dialog on stub hooks, with `agentrix` standing in for main. `until` waits for the state changes that make its test true.
function remoteFiles(t, agentrix, props = {}) {
  let wake, changes = 0;
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': { fileIcon: noop, folderIcon: noop },
    './i18n': { t: fillIn }, './platform': { commandShortcut: key => `Ctrl+${key}` }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') },
  {}, () => { changes++; wake?.(); });
  stubGlobals(t, { window: { agentrix } }, () => view.dispose());
  const until = async predicate => { while (!predicate()) await new Promise(resolve => { wake = resolve; }); };
  return { render: () => elements(view.render('RemoteFilesDialog', { project: { id: 'r', path: '/srv', kind: 'ssh' }, onClose: noop, ...props }).result),
    until, changes: () => changes, view };
}

test('a file’s own download is one transfer at a time, and Escape leaves the dialog open while one runs', async t => {
  const calls = [], entries = ['a.txt', 'b.txt'].map(name => ({ name, path: name, kind: 'file' }));
  let finish, closed = 0, prevented = 0;
  const { render, until } = remoteFiles(t, {
    listDirectory: async () => ({ ok: true, value: { path: '', total: 2, nextOffset: null, entries } }),
    downloadRemoteFile: (_id, path) => { calls.push(path); return new Promise(resolve => { finish = resolve; }); },
    pasteEntries: async () => { calls.push('paste'); return { ok: true, value: { status: 'done', pasted: [] } }; },
  }, { onClose: () => { closed++; } });
  await until(() => render().some(node => node.props.entry));
  const dialog = () => render().find(node => node.type === 'dialog'), escape = () => dialog().props.onCancel({ preventDefault: () => { prevented++; } });
  const download = path => { const row = render().find(node => node.props.entry?.path === path); return elements(row.type(row.props)).find(node => node.props.className === 'icon-button remote-files-download'); };
  download('a.txt').props.onClick({ stopPropagation: noop });
  assert.equal(download('b.txt').props.disabled, true, 'another row’s download waits while one runs');
  download('b.txt').props.onClick({ stopPropagation: noop });
  dialog().props.onKeyDown({ key: 'v', ctrlKey: true, target: { tagName: 'DIV' }, preventDefault: noop, stopPropagation: noop });
  assert.deepEqual(calls, ['a.txt'], 'a second download and a paste are turned away');
  escape();
  assert.deepEqual([prevented, closed], [1, 0], 'Escape while it runs neither closes nor lets the dialog close itself');
  finish({ ok: true, value: { savedTo: '<home>/a.txt', bytes: 1 } }); await until(() => !render().find(node => node.props.pick).props.working);
  escape();
  assert.deepEqual([prevented, closed], [1, 1]);
});

test('a folder read that answers after the dialog closed writes nothing', async t => {
  let answer, read;
  const { render, changes, view } = remoteFiles(t, { listDirectory: () => (read = new Promise(resolve => { answer = resolve; })) });
  render(); view.dispose();
  const before = changes();
  answer({ ok: true, value: { path: '', total: 0, nextOffset: null, entries: [] } }); await read;
  assert.equal(changes(), before);
});

// A small card's one box is handed the pane its own start added: how earlier starts there went and the reason asked past are that pane's.
test('a box handed another pane takes that pane’s exits and reason, not those of the pane it left', async t => {
  const starts = require('../src/features/terminal/lead-starts.ts'), now = Date.now();
  starts.noteLeadStarted('a', now - 1000); starts.leadKeepsExiting('a', now); starts.noteLeadStarted('a', now - 1000);
  const view = hookHarness('src/features/terminal/LeadStart.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fillIn }, './cli-names': { cliNames: () => '' },
    './voice-input': { dictateInto: () => () => {} }, './VoiceButton': { VoiceButton: () => null },
    './native-bridge.ts': { nativeBridge: () => null }, './native-store.ts': { refreshNativeSession: noop }, './RoomHistory': { RoomHistory: noop },
    './feed-parts': { TimelineStep: noop, UserMessage: noop }, './UserAvatar': { UserAvatar: noop }, './useFittingHint': { useFittingHint: () => '', fullHintProps: () => ({}) } });
  const seats = Promise.resolve({ lead: 'orchestrator', leadAgent: null, effective: { orchestrator: { model: 'opus' } } });
  stubGlobals(t, { window: { agentrix: { routingSeats: () => seats, onRouting: () => noop, getState: () => new Promise(noop) } } }, () => {
    view.dispose(); for (const id of ['a', 'b', 'c']) starts.forgetLeadStarts(id);
  });
  const props = { terminalId: 'a', projectId: 'p', agents: { claude: { installed: true } }, armed: false, split: true, error: null,
    onAction: promise => promise, onNewTerminal: noop };
  const parts = (patch = {}) => elements(view.render('LeadStart', Object.assign(props, patch)).result);
  const alert = patch => parts(patch).find(node => node.props.role === 'alert')?.props.children;
  parts(); await seats;
  assert.match(alert() ?? '', /连续两次一启动就退出了/);
  assert.equal(alert({ terminalId: 'b' }), undefined, 'the pane handed over has not kept exiting');
  parts({ error: 'rpc_timeout' }).find(node => node.type === 'button' && node.props.children === '重试').props.onClick();
  assert.equal(alert({ terminalId: 'c' }), '等待超时', 'the reason asked past in the pane left is told again in the next');
});
