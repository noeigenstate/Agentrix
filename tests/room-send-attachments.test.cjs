// A message to a member with more than its way takes: what does not fit lies in files the message names, and nothing is refused for its size alone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createRoomLaunch, saveBesideRole, uploadToServer } = require('../electron/app/room-launch.cjs');
const { roomImages } = require('../electron/features/agents/dispatch-memory.cjs');
const { RunInbox, validText } = require('../electron/features/team/inbox.cjs');
const { teamAt } = require('../electron/features/team/team.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const dispatch = require('../integration/dispatch.cjs');

const runId = '9eaf2aae-3cb6-4149-b9c8-a071df424bd7', MB = 1024 * 1024, integrationDir = path.join(__dirname, '../integration');
const png = (bytes = 12) => { const data = Buffer.alloc(bytes); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data); return `data:image/png;base64,${data.toString('base64')}`; };
const roles = [{ id: 'lead', agent: 'codex' }, { id: 'docs', name: '文档', agent: 'codex', access: 'read' }, { id: 'review', name: '审查', agent: 'claude', access: 'read' }];
function setup({ kind = 'local', running = true, saveFile, cwd, ...more } = {}) {
  const f = { sent: [], launched: [], stored: [], files: [], uploads: [] };
  const room = { project: { id: 'p', kind }, terminalId: 't', segmentId: 's', roles, leadSeat: 'lead', conductor: true,
    runs: running ? [{ id: runId, seat: 'docs', agent: 'codex', state: 'running', cwd }] : [] };
  const api = createRoomSend({ scope: async () => room, record: async (_room, entry) => { f.stored.push(entry); return true; },
    intervene: async (...args) => { f.sent.push({ text: args[2], images: args[4], ids: args[5]?.imageIds }); return { status: 'delivered' }; },
    launch: async (_room, _role, options) => { f.launched.push(options); return { runId }; },
    uploadRemoteImages: async (_room, images) => { f.uploads.push(images.length); return { status: 'ok', imageIds: images.map(() => runId) }; },
    saveFile: saveFile ?? (async (_room, run, name, data) => { f.files.push({ run: run?.id, name, data }); return `/files/${name}`; }), ...more });
  f.send = (text, images = [], targets = [{ seat: 'docs' }]) => api.send('p', 't', { text, images, targets });
  return f;
}

test('a long message to a running role, here or on a server, lies in a file its inbox message names', async () => {
  for (const kind of ['local', 'ssh']) {
    const f = setup({ kind }), text = `开头${'长'.repeat(20_000)}结尾`;
    assert.equal((await f.send(text)).deliveries[0].status, 'delivered');
    const [{ name, data }] = f.files, [message] = f.sent;
    assert.ok(validText(message.text) && message.text.includes(`/files/${name}`) && /message_id=[\da-f-]{36}/.test(message.text), message.text);
    assert.ok(data.toString().includes(text));
    assert.equal(f.stored[0].blocks[0].text, text, 'the room shows the owner’s own words');
    await f.send('短');
    assert.equal(f.files.length, 1, 'what fits goes as before');
  }
});

test('the pictures an inbox has no room for go as files under their own number', async () => {
  const f = setup(), big = png(MB);
  assert.equal((await f.send('', [big, big, png(3 * MB)])).deliveries[0].status, 'delivered');
  assert.deepEqual([f.sent[0].images.length, f.files.map(({ name }) => name.replace(/^owner-[\da-f-]{36}-/, ''))], [1, ['picture-2.png', 'picture-3.png']]);
  assert.match(f.sent[0].text, /第 2 张图片：\/files\/owner-.*picture-2\.png\n第 3 张图片：/);
  assert.equal(f.files[1].data.length, 3 * MB);
  // Ten long paths beside eight pictures are over the inbox's length with the lines of the files alone.
  const both = setup();
  await both.send('路'.repeat(3700), Array(8).fill(png(MB)));
  assert.ok(validText(both.sent[0].text));
  assert.ok(both.files.some(({ name }) => name.endsWith('message.md')));
});

// A running role with its real inbox, in a repository made by hand so that no Git runs.
async function inboxOf(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-room-inbox-'))), git = path.join(cwd, '.git');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(git, name), { recursive: true });
  fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(git, 'config'), '[core]\n\tbare = false\n');
  const team = teamAt(git, cwd, true), inbox = new RunInbox(team, runId);
  team.register({ title: 'Task', role: 'build', agent: 'codex', model: 'test', cwd, allow: [] }, runId);
  await inbox.open();
  const queue = (text, ownerMessageId, images = []) => team.queueControl(runId, { id: randomUUID(), at: 1, text, room: { ownerMessageId, images } });
  return { cwd, inbox, queue, intervene: async (_terminal, _call, text, id, images) => { await queue(text, id, images); return { status: 'delivered' }; } };
}

test('a picture the inbox of a running role has no room left for goes as a file, and a text still fits after it', async t => {
  const { cwd, inbox, intervene } = await inboxOf(t), f = setup({ cwd, intervene }), picture = png(1.4 * MB | 0);
  for (const text of ['一', '二', '三']) assert.deepEqual((await f.send(text, [picture])).deliveries.map(({ status, reason }) => [status, reason]), [['delivered', undefined]]);
  assert.equal((await f.send('四')).deliveries[0].status, 'delivered');
  const taken = await inbox.take();
  assert.deepEqual(taken.map(({ text, room }) => [/：\n(.)/.exec(text)[1], room.images?.length ?? 0]), [['一', 1], ['二', 1], ['三', 0], ['四', 0]]);
  assert.deepEqual([f.files.length, f.files[0].data.length], [1, 1.4 * MB | 0]);
  assert.ok(taken[2].text.includes(`/files/${f.files[0].name}`));
});

test('an inbox another message fills after the check refuses as before, and nothing is sent twice', async t => {
  const { cwd, inbox, queue, intervene } = await inboxOf(t), picture = png(1.4 * MB | 0);
  let tries = 0;
  const f = setup({ cwd, intervene: async (...args) => { tries++; for (const id of [randomUUID(), randomUUID()]) await queue('别的', id, [picture]); return intervene(...args); } });
  assert.deepEqual((await f.send('看', [picture])).deliveries.map(({ status, reason }) => [status, reason]), [['failed', '工作者收件箱已满，请稍后再试。']]);
  assert.deepEqual([tries, f.files.length, (await inbox.take()).map(({ text }) => text)], [1, 0, ['别的', '别的']]);
});

test('a server role gets four pictures as pictures and the others as files, sent once for all members', async () => {
  const f = setup({ kind: 'ssh', running: false });
  const { deliveries } = await f.send('看', Array(8).fill(png()), [{ seat: 'docs' }, { seat: 'review' }]);
  assert.deepEqual(deliveries.map(({ status }) => status), ['started', 'started']);
  assert.deepEqual([f.uploads, f.files.length, f.launched.map(({ images }) => images.length)], [[4], 4, [4, 4]]);
  const large = setup({ kind: 'ssh' });
  await large.send('看', [png(5 * MB), png()]);
  assert.deepEqual([large.uploads, large.files.length], [[], 2], 'over the server’s 4 MB none goes as a picture');
});

test('what must be refused is refused before anything is kept, saved or sent', async () => {
  for (const kind of ['local', 'ssh']) {
    const f = setup({ kind });
    for (const [text, images, reason] of [['长'.repeat(262_145), [], /太长/], ['看', Array(9).fill(png()), /最多附 8 张/], ['  ', [], /消息是空的/]]) await assert.rejects(f.send(text, images), reason);
    assert.deepEqual([f.stored, f.files, f.sent, f.uploads], [[], [], [], []]);
  }
});

test('a file that cannot be saved sends nothing; with the server away the message waits', async () => {
  const lost = setup({ saveFile: async () => { throw new Error('文件上传中断，消息未发出，请重连后再试。'); } });
  assert.deepEqual((await lost.send('长'.repeat(5000))).deliveries.map(({ status, reason }) => [status, reason]), [['failed', '文件上传中断，消息未发出，请重连后再试。']]);
  const away = setup({ kind: 'ssh', running: false, saveFile: async () => uploadToServer({ connected: false }, 'message.md', Buffer.from('x')) });
  assert.equal((await away.send('长'.repeat(5000))).deliveries[0].status, 'waiting');
  assert.deepEqual([lost.sent, away.launched], [[], []]);
});

test('a role that starts here has the whole message in its brief, and what is over a brief beside it', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-room-files-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seen = [], cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  t.mock.method(dispatch, 'startDetached', async (args, { roleArtifacts }) => {
    seen.push({ brief: fs.readFileSync(args[args.indexOf('--brief') + 1], 'utf8'), images: await roomImages(roleArtifacts.folder), names: fs.readdirSync(roleArtifacts.folder), folder: roleArtifacts.folder });
  });
  const bootstrapFile = path.join(root, 'bootstrap.json');
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath: cwd, sessionKey: 'key' }), { mode: 0o600 });
  const room = { project: { id: 'p', path: cwd }, terminalId: 'pane', cwd, roles, runs: [], session: { bootstrapFile } };
  const launch = createRoomLaunch({ integrationDir, current: () => true, admit: async () => true, report: assert.fail, tempRoot: root });
  await launch(room, roles[1], { messageId: runId, text: '长'.repeat(50_000), images: Array(5).fill(png(2.9 * MB | 0)) });
  await launch(room, roles[1], { messageId: runId, text: '长'.repeat(200_000), images: [] });
  assert.ok(seen[0].brief.includes('长'.repeat(50_000)));
  assert.equal(seen[0].images.length, 3);
  assert.deepEqual(seen[0].names.filter(name => name.startsWith('owner-')), [`owner-${runId}-picture-4.png`, `owner-${runId}-picture-5.png`]);
  assert.ok(seen[1].brief.length < 2000 && seen[1].brief.includes(path.join(seen[1].folder, `owner-${runId}-message.md`)) && seen[1].brief.includes(`message_id=${runId}`));
});

test('a file for a running role lies beside its brief, or in a folder of its own where that is unknown', async t => {
  const artifacts = await createRoleArtifacts(), file = await saveBesideRole(integrationDir, { artifacts }, 'message.md', Buffer.from('全文'));
  const own = await saveBesideRole(integrationDir, {}, 'message.md', Buffer.from('全文'));
  t.after(() => { for (const folder of [artifacts.folder, path.dirname(own)]) fs.rmSync(folder, { recursive: true, force: true }); });
  assert.equal(file, path.join(artifacts.folder, 'message.md'));
  assert.deepEqual([fs.readFileSync(own, 'utf8'), fs.existsSync(path.join(path.dirname(own), '.agentrix-role-ended'))], ['全文', true]);
});

test('a file goes to the server in parts and is named by its path there; a broken transfer is cleared away', async () => {
  const asked = [], answers = { 'file-start': { id: 'f' }, 'image-start': { id: 'i' }, 'upload-chunk': true, 'upload-finish': { path: '/tmp/x' }, 'upload-cancel': true };
  const remote = { connected: true, request: async (op, data) => { asked.push([op, data]); if (answers[op] instanceof Error) throw answers[op]; return answers[op]; } };
  assert.equal(await uploadToServer(remote, 'message.md', Buffer.alloc(300 * 1024)), '/tmp/x');
  assert.deepEqual(asked.map(([op, { offset, size, name }]) => [op, offset ?? size ?? null, name ?? null]),
    [['file-start', 300 * 1024, 'message.md'], ['upload-chunk', 0, null], ['upload-chunk', 256 * 1024, null], ['upload-finish', null, null]]);
  await uploadToServer(remote, 'picture-5.jpg', Buffer.alloc(3));
  assert.deepEqual(asked[4], ['image-start', { extension: 'jpg', size: 3 }]);
  answers['upload-chunk'] = new Error('socket gone');
  await assert.rejects(uploadToServer(remote, 'message.md', Buffer.alloc(3)), /^Error: 文件上传中断/);
  assert.deepEqual(asked.at(-1), ['upload-cancel', { transfer: 'f' }]);
});
