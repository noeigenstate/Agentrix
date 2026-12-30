const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createAttachedFiles } = require('../electron/app/attached-files.cjs');

// The worker the app sends to servers, one request a line, with its temporary folder here. The end of the input is the end of the connection.
const pythonWorker = String.raw`
import json, os, runpy, sys, tempfile
source = runpy.run_path(sys.argv[1])
tempfile.tempdir = sys.argv[2]
if not hasattr(os, "getuid"): os.getuid = lambda: 0
channel = source["Channel"](1, lambda message: print(json.dumps(message), flush=True))
for line in sys.stdin: channel.dispatch(json.loads(line))
channel.close()
`;
const CHUNK = 256 * 1024, handed = Buffer.alloc(2 * CHUNK + 5, 'agentrix');

async function server(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-attached-ssh-'))), temp = path.join(folder, 'tmp'), local = path.join(folder, 'my report.pdf');
  fs.mkdirSync(temp); fs.writeFileSync(local, handed);
  const python = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-u', '-c', pythonWorker, path.join(__dirname, '../integration/remote-worker.py'), temp],
    { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }), closed = new Promise(resolve => python.once('close', resolve));
  const drop = async () => { python.stdin.end(); await closed; };
  t.after(async () => { await drop(); fs.rmSync(folder, { recursive: true, force: true }); });
  if (await new Promise(resolve => { python.once('spawn', () => resolve(false)); python.once('error', () => resolve(true)); })) return null;
  const lines = createInterface({ input: python.stdout })[Symbol.asyncIterator](), asked = [], shares = [], handlers = {};
  // As electron/remote-connection.cjs: an aborted request is refused here while the server still answers it. before: what happens as a request goes out.
  const link = { before: () => {}, last: Promise.resolve(), request(op, data, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('Remote request cancelled'));
    asked.push(op);
    if (link.closed) return Promise.reject(new Error('SSH 连接已断开，请重新连接。'));
    python.stdin.write(`${JSON.stringify({ op, ...data })}\n`);
    const answer = link.last = link.last.then(async () => JSON.parse((await lines.next()).value));
    link.before(op, data);
    return Promise.race([answer.then(({ ok, value, error }) => { if (!ok) throw new Error(error); return value; }),
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('Remote request cancelled'))))]);
  } };
  createAttachedFiles({ profile: path.join(folder, 'profile'), findProject: () => ({ kind: 'ssh' }), remoteFor: () => link, send: (_channel, { share }) => shares.push(share) })
    .register((channel, fn) => { handlers[channel] = fn; });
  const files = () => fs.readdirSync(temp, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
  const attach = (file = local, pasted) => handlers['agent:attachFile']('p', 'one', file, pasted), cancel = () => handlers['agent:cancelAttach']('one');
  return { folder, local, link, asked, shares, files, drop, attach, cancel };
}

test('a file goes to the server in parts, beside the attached pictures, with its progress', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, asked, shares, files } = far, sent = await attach();
  assert.deepEqual([sent.name, sent.size], ['my report.pdf', handed.length]);
  assert.match(path.basename(sent.path), /^\d{8}-\d{6}-[0-9a-f]{8}-my report\.pdf$/);
  assert.match(path.basename(path.dirname(sent.path)), /^agentrix-images-\d+$/);
  assert.deepEqual(fs.readFileSync(sent.path), handed);
  assert.deepEqual(asked, ['file-start', 'upload-chunk', 'upload-chunk', 'upload-chunk', 'upload-finish']);
  assert.deepEqual([shares.length, shares.at(-1)], [3, 1]);
  const empty = await attach('', { name: '空/..".txt', bytes: new ArrayBuffer(0) });
  assert.deepEqual([empty.name, empty.size, fs.statSync(empty.path).size], ['空/..".txt', 0, 0]);
  assert.deepEqual(files().sort(), [sent.path, empty.path].sort());
});

test('a folder, a file that is too large and a name with a way out are refused before anything is sent', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, asked, folder, files, link } = far, large = path.join(folder, 'large.iso');
  await assert.rejects(attach(folder), { message: 'SSH 项目不能附加文件夹，请压缩成一个文件再附加。' });
  fs.writeFileSync(large, ''); fs.truncateSync(large, 100 * 1024 * 1024 + 1);
  await assert.rejects(attach(large), { message: '文件太大（超过 100 MB），请压缩后再附加。' });
  assert.deepEqual(asked, []);
  // The server judges for itself too.
  for (const data of [{ name: '../a', size: 1 }, { name: '/etc/a', size: 1 }, { name: 'a\nb', size: 1 }, { name: 'a', size: -1 }, { name: 'a', size: 100 * 1024 * 1024 + 1 }, { name: 'a' }]) {
    await assert.rejects(link.request('file-start', data));
  }
  assert.deepEqual(files(), []);
});

test('a cancel at any step leaves nothing half sent on the server', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, cancel, link, files, asked } = far;
  for (const step of ['file-start', 'upload-chunk']) {
    link.before = op => { if (op === step) cancel(); };
    await assert.rejects(attach());
    await link.last;
    assert.deepEqual([asked.at(-1), files()], ['upload-cancel', []], step);
  }
  link.before = () => {};
  assert.equal((await attach()).size, handed.length, 'the next one goes as usual');
});

test('a broken connection is told as one, and the server clears the half file away', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, link, files, drop } = far;
  link.before = (op, { offset }) => { if (op === 'upload-chunk' && !offset) link.closed = true; };
  await assert.rejects(attach(), { message: 'SSH 连接已断开，请重新连接。' });
  assert.equal(files().length, 1);
  await drop();
  assert.deepEqual(files(), []);
});

test('a file that changes on its way is refused and not left on the server', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, link, files, local } = far;
  link.before = (op, { offset }) => { if (op === 'upload-chunk' && !offset) fs.truncateSync(local, CHUNK); };
  await assert.rejects(attach(), { message: '源文件已变化，请重试。' });
  await link.last;
  assert.deepEqual(files(), []);
});

test('an empty file written to as it goes is refused, not sent as empty', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, link, files, local } = far;
  fs.writeFileSync(local, '');
  link.before = op => { if (op === 'file-start') fs.writeFileSync(local, 'now it has words'); };
  await assert.rejects(attach(), { message: '源文件已变化，请重试。' });
  await link.last;
  assert.deepEqual(files(), []);
});

test('the server clears week-old pictures and half files away, and never an attached file: its age does not tell whether a message needs it', async t => {
  const far = await server(t); if (!far) return t.skip('Python missing');
  const { attach, files } = far, { path: first } = await attach(), then = new Date(Date.now() - 400 * 86_400_000);
  const put = name => { const file = path.join(path.dirname(first), name); fs.writeFileSync(file, 'x'); return file; };
  for (const file of [first, put('20250101-000000-0123abcd.png'), put('.agentrix-upload-left')]) fs.utimesSync(file, then, then);
  const fresh = put('20250101-000000-0123abce.png'), { path: second } = await attach();
  assert.deepEqual(files().sort(), [first, fresh, second].sort());
});
