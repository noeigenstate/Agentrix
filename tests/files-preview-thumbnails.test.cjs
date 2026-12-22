const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PictureThumbnails, dimensions, FILE_LIMIT } = require('../electron/features/files/picture-thumbnail.cjs');
const { createDecoder } = require('../electron/features/files/picture-thumbnail-decoder.cjs');
const { createFileCards } = require('../electron/features/files/file-cards.cjs');
const values = require('../electron/picture-values.json');
const image = width => { const bytes = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(width, 20); return bytes; };
function jpeg(width, height, segments = 2) {
  const metadata = Buffer.alloc(65537); metadata[0] = 255; metadata[1] = 226; metadata.writeUInt16BE(65535, 2);
  const frame = Buffer.from([255, 192, 0, 17, 8, 0, 0, 0, 0, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0]);
  frame.writeUInt16BE(height, 5); frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([255, 216]), ...Array(segments).fill(metadata), frame, Buffer.from([255, 217])]);
}

function watchReads(t, record) {
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args), read = handle.read.bind(handle);
    handle.read = (buffer, offset, length, position) => {
      record(length, position);
      return read(buffer, offset, length, position);
    };
    return handle;
  });
}

test('concurrent thumbnails use asynchronous reads, await decoding and cache a version only once', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-async-thumbnail-')), file = path.join(root, 'image.png');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  fs.writeFileSync(file, image(8));
  for (const method of ['openSync', 'readSync', 'statSync', 'fstatSync']) t.mock.method(fs, method, () => { throw new Error('blocking read'); });
  const value = 'data:image/png;base64,ASYNC';
  let calls = 0;
  const thumbnails = new PictureThumbnails(async () => { calls++; return value; });
  const results = await Promise.all([thumbnails.file(file), thumbnails.file(file)]);
  assert.deepEqual(results, [value, value]);
  assert.deepEqual([calls, thumbnails.bytes], [1, value.length]);
});

test('the decoder sends bytes to a sandbox and releases the renderer after a burst', async t => {
  const { EventEmitter } = require('node:events'), Module = require('node:module'), load = Module._load;
  const ipcRenderer = new EventEmitter(), url = (type, text) => `data:${type};base64,${Buffer.from(text).toString('base64')}`;
  // The sandboxed renderer's own decoder and canvas; its nativeImage encoders crash the process, so none is offered.
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'electron' ? { ipcRenderer } : load.call(this, name, ...args);
  });
  const page = { createImageBitmap: async blob => {
    const size = dimensions(Buffer.from(await blob.arrayBuffer()));
    if (!size) throw new Error('not a picture');
    return { width: size[0], height: size[1] };
  }, OffscreenCanvas: class {
    constructor(width, height) { this.size = `${width}x${height}`; }
    getContext() { return { fillRect() {}, drawImage() {} }; }
    async convertToBlob({ type }) { return new Blob([this.size], { type }); }
  } };
  for (const [name, value] of Object.entries(page)) {
    const had = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => { if (had) Object.defineProperty(globalThis, name, had); else delete globalThis[name]; });
  }
  require('../electron/features/files/picture-thumbnail-preload.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let views = 0, closed = 0;
  class WebContentsView {
    constructor({ webPreferences }) {
      assert.ok(webPreferences.sandbox && webPreferences.contextIsolation && !webPreferences.nodeIntegration);
      views++; this.webContents = this;
    }
    async loadURL(url) { assert.equal(url, 'about:blank'); }
    postMessage(channel, input, ports) { ipcRenderer.emit(channel, { ports }, input); }
    isDestroyed() { return false; }
    close() { closed++; }
  }
  class MessageChannelMain {
    port1 = Object.assign(new EventEmitter(), { start() {}, close() {} });
    port2 = { postMessage: data => this.port1.emit('message', { data }) };
  }
  const render = createDecoder({ WebContentsView, MessageChannelMain });
  const asUrl = width => 'data:image/png;base64,' + image(width).toString('base64');
  assert.deepEqual(await Promise.all([render(image(8)), render(image(1280)), render(asUrl(1280)), render(asUrl(8)), render(Buffer.from('junk'))]),
    [url('image/png', '8x8'), url('image/jpeg', '640x640'), url('image/jpeg', '640x640'), null, null]);
  t.mock.timers.tick(10000);
  assert.deepEqual([views, closed], [1, 1]);
});

function fakeDecoderElectron() {
  const { EventEmitter } = require('node:events');
  const fake = { views: [], hang: false };
  // As in Electron, a crashed renderer leaves its WebContents alive; only close() destroys it.
  fake.WebContentsView = class extends EventEmitter {
    constructor() { super(); this.webContents = this; this.dead = false; this.closed = 0; fake.views.push(this); }
    async loadURL() {}
    postMessage(channel, input, [port]) { if (fake.hang) fake.hung?.(); else port.postMessage(`ok:${fake.views.indexOf(this)}`); }
    isDestroyed() { return this.dead; }
    close() { this.closed++; this.dead = true; this.emit('destroyed'); }
    crash() { this.emit('render-process-gone'); }
  };
  fake.MessageChannelMain = class {
    port1 = Object.assign(new EventEmitter(), { start() {}, close() {} });
    port2 = { postMessage: data => this.port1.emit('message', { data }) };
  };
  return fake;
}

test('a decoder renderer that crashes is closed once, dropped at once and the request retried on a new one', async () => {
  const fake = fakeDecoderElectron(), render = createDecoder(fake);
  assert.equal(await render(image(8)), 'ok:0');
  fake.views[0].crash();
  assert.equal(await render(image(8)), 'ok:1');
  fake.hang = true;
  const hung = new Promise(resolve => { fake.hung = resolve; });
  const waiting = render(image(8));
  await hung;
  fake.hang = false; fake.views[1].crash();
  assert.equal(await waiting, 'ok:2');
  assert.deepEqual(fake.views.map(view => view.closed), [1, 1, 0]);
});

test('after before-quit queued and new decodes return null without creating a renderer', async () => {
  const { EventEmitter } = require('node:events');
  const fake = fakeDecoderElectron(), app = new EventEmitter(), render = createDecoder({ ...fake, app });
  assert.equal(await render(image(8)), 'ok:0');
  const queued = render(image(8));
  app.emit('before-quit');
  assert.deepEqual([await queued, await render(image(8))], [null, null]);
  assert.deepEqual([fake.views.length, fake.views[0].dead], [1, true]);
});

test('local thumbnails are version-cached and dimensions and 25 MB limit are checked before decoding', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-thumbnail-'), root = fs.mkdtempSync(prefix), file = path.join(root, 'image.png');
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  let calls = 0;
  const thumbnails = new PictureThumbnails(() => { calls++; return `data:image/png;base64,VERSION${calls}`; });
  // Each version gets its own modification time: two quick writes can share one on a coarse or fast file system, and the
  // cache (path, size and times) cannot tell such twins apart.
  let version = 0;
  const write = content => { fs.writeFileSync(file, content); const at = new Date(Date.now() - 60000 + ++version * 1000); fs.utimesSync(file, at, at); };
  write(image(8));
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION1');
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION1'); assert.equal(calls, 1);
  write(Buffer.concat([image(16), Buffer.alloc(1)]));
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION2'); assert.equal(calls, 2);
  write(image(20000)); assert.equal(await thumbnails.file(file), values.omitted); assert.equal(calls, 2);
  write('not an image'); assert.equal(await thumbnails.file(file), values.unavailable); assert.equal(calls, 2);
  fs.truncateSync(file, FILE_LIMIT + 1); assert.equal(await thumbnails.file(file), values.omitted); assert.equal(calls, 2);
});

test('recent equal-stat rewrites revalidate the full file and keep cache accounting bounded', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-thumbnail-race-'), root = fs.mkdtempSync(prefix), file = path.join(root, 'image.png');
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  const at = new Date();
  const write = byte => { fs.writeFileSync(file, Buffer.concat([image(8), Buffer.alloc(130000, byte)])); fs.utimesSync(file, at, at); };
  write(0);
  const initial = fs.statSync(file);
  const stat = fs.promises.stat;
  let now = initial.mtimeMs + 100;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(fs.promises, 'stat', async (name, options) => {
    const value = await stat(name, options);
    return name === file ? { isFile: () => value.isFile(), size: value.size, mtimeMs: value.mtimeMs, ctimeMs: initial.ctimeMs } : value;
  });
  let calls = 0;
  const thumbnails = new PictureThumbnails(() => `data:image/png;base64,VERSION${++calls}`);
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION1');
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION1');
  assert.equal(calls, 1, 'unchanged content does not require another decode');
  for (const byte of [1, 2]) {
    write(byte);
    const current = await fs.promises.stat(file);
    assert.deepEqual([current.size, current.mtimeMs, current.ctimeMs], [initial.size, initial.mtimeMs, initial.ctimeMs]);
    assert.equal(await thumbnails.file(file), `data:image/png;base64,VERSION${byte + 1}`);
  }
  now += 60000; write(3);
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION4', 'an entry racy when cached remains verified');
  assert.equal(thumbnails.cache.size, 1);
  assert.equal(thumbnails.bytes, 'data:image/png;base64,VERSION4'.length);
});

test('a recent large picture is checked by its ends only, and a missing tail is still caught', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-thumbnail-large-'), root = fs.mkdtempSync(prefix), file = path.join(root, 'image.png');
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(file, Buffer.concat([image(8), Buffer.alloc(8 * 1024 * 1024, 1)]));
  const now = fs.statSync(file).mtimeMs + 100;
  t.mock.method(Date, 'now', () => now);
  let bytes = 0;
  watchReads(t, length => { bytes += length; });
  let calls = 0;
  const thumbnails = new PictureThumbnails(() => {
    // The writer finishes the tail while the first version decodes.
    if (++calls === 1) { const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, Buffer.from([9]), 0, 1, 8 * 1024 * 1024 + 20); fs.closeSync(fd); }
    return `data:image/png;base64,VERSION${calls}`;
  });
  assert.equal(await thumbnails.file(file), values.unavailable);
  assert.equal(thumbnails.cache.size, 0);
  bytes = 0;
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION2');
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION2');
  assert.ok(bytes <= 5 * 128 * 1024, `bounded reads, got ${bytes}`);
});

test('older equal-stat thumbnails trust stat without rehashing', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-thumbnail-old-'), root = fs.mkdtempSync(prefix), file = path.join(root, 'image.png');
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  const at = new Date(Date.now() - 60000);
  const write = width => { fs.writeFileSync(file, image(width)); fs.utimesSync(file, at, at); };
  write(8);
  const initial = fs.statSync(file);
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (name, options) => {
    const value = await stat(name, options);
    return name === file ? { isFile: () => value.isFile(), size: value.size, mtimeMs: value.mtimeMs, ctimeMs: initial.ctimeMs } : value;
  });
  let reads = 0, calls = 0;
  watchReads(t, () => { reads++; });
  const thumbnails = new PictureThumbnails(() => `data:image/png;base64,VERSION${++calls}`);
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION1');
  write(16);
  reads = 0;
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION1');
  assert.equal(reads, 0);
  assert.equal(calls, 1);
});

test('a recent file changed during decoding is not cached under the wrong hash', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-thumbnail-change-'), root = fs.mkdtempSync(prefix), file = path.join(root, 'image.png');
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(file, image(8));
  const now = fs.statSync(file).mtimeMs + 100;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const thumbnails = new PictureThumbnails(() => {
    if (++calls === 1) fs.writeFileSync(file, image(16));
    return `data:image/png;base64,VERSION${calls}`;
  });
  assert.equal(await thumbnails.file(file), values.unavailable);
  assert.equal(thumbnails.cache.size, 0);
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,VERSION2');
});

test('data thumbnails use bounded hash keys and cache bytes and entries stay bounded', async () => {
  let calls = 0;
  const thumbnails = new PictureThumbnails(() => null, () => { calls++; return 'data:image/png;base64,' + 'A'.repeat(300000); });
  const first = 'data:image/png;base64,' + image(8).toString('base64');
  await thumbnails.data(first); await thumbnails.data(first); assert.equal(calls, 1);
  assert.ok([...thumbnails.cache.keys()].every(key => key.length < 100));
  for (let index = 0; index < 100; index++) await thumbnails.data('data:image/png;base64,' + Buffer.concat([image(8), Buffer.from(String(index))]).toString('base64'));
  assert.ok(thumbnails.cache.size <= 64); assert.ok(thumbnails.bytes <= 16 * 1024 * 1024);
});

test('UNC thumbnail paths never reach stat or the image decoder', async t => {
  let calls = 0;
  t.mock.method(fs.promises, 'stat', async () => { calls++; throw new Error('network stat'); });
  const thumbnails = new PictureThumbnails(() => { calls++; });
  for (const file of ['\\\\host\\share\\x.png', '\\\\?\\UNC\\host\\share\\x.png', '\\\\.\\host\\x.png', 'file://host/share/x.png']) assert.equal(await thumbnails.file(file), values.unavailable);
  assert.equal(calls, 0);
});

test('JPEG thumbnails find SOF after 64 KiB with bounded segment reads, including file cards', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-jpeg-'), root = fs.mkdtempSync(prefix), file = path.join(root, 'phone.jpg');
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  const reads = [];
  watchReads(t, (length, position) => reads.push({ length, position }));
  let decodes = 0;
  const shrink = async () => { decodes++; return 'data:image/jpeg;base64,THUMBNAIL'; }, thumbnails = new PictureThumbnails(shrink);
  fs.writeFileSync(file, jpeg(1200, 800));
  const old = new Date(Date.now() - 60000); fs.utimesSync(file, old, old);
  assert.equal(await thumbnails.file(file), 'data:image/jpeg;base64,THUMBNAIL');
  assert.equal(await thumbnails.file(file), 'data:image/jpeg;base64,THUMBNAIL'); assert.equal(decodes, 1);
  assert.ok(reads.some(value => value.position > 64 * 1024), 'SOF is read past the initial header');
  assert.ok(reads.every(value => value.length <= 64 * 1024));
  assert.ok(reads.reduce((sum, value) => sum + value.length, 0) < 66 * 1024, 'metadata payloads are skipped');
  const card = createFileCards({ previews: {}, capture: async () => null, shrink });
  assert.equal((await card({ id: 'p', path: root }, file)).picture, 'data:image/jpeg;base64,THUMBNAIL'); assert.equal(decodes, 2);
  fs.writeFileSync(file, jpeg(8000, 8000)); assert.equal(await thumbnails.file(file), values.omitted); assert.equal(decodes, 2);
  reads.length = 0;
  fs.writeFileSync(file, jpeg(1200, 800, 65)); assert.equal(await thumbnails.file(file), values.unavailable); assert.equal(decodes, 2);
  assert.ok(reads.every(value => value.position + value.length <= 4 * 1024 * 1024));
  assert.ok(reads.reduce((sum, value) => sum + value.length, 0) < 66 * 1024, 'the scan cap does not read megabytes of metadata');
});

test('only an explicit project root permits thumbnails on its own UNC share', { skip: process.platform !== 'win32' }, async t => {
  const root = '\\\\preview.invalid\\share\\app', file = path.join(root, 'image.png');
  let stats = 0;
  t.mock.method(fs.promises, 'stat', async () => { stats++; return { isFile: () => true, size: 24, mtimeMs: 1, ctimeMs: 1 }; });
  t.mock.method(fs.promises, 'open', async () => ({
    async read(buffer, offset, length, position) { return { bytesRead: image(8).copy(buffer, offset, position, position + length) }; },
    async close() {},
  }));
  const thumbnails = new PictureThumbnails(() => 'data:image/png;base64,SHARE');
  assert.equal(await thumbnails.file(file), values.unavailable); assert.equal(stats, 0);
  assert.equal(await thumbnails.file(file, { projectRoot: root }), 'data:image/png;base64,SHARE'); assert.equal(stats, 1);
  assert.equal(await thumbnails.file('\\\\elsewhere.invalid\\share\\image.png', { projectRoot: root }), values.unavailable); assert.equal(stats, 1);
});

test('recent cache miss and equal-stat rewrite avoid duplicate header opens and pre-decode fileHash', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-thumb-hash-')), file = path.join(root, 'image.png');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const at = new Date();
  const write = byte => { fs.writeFileSync(file, Buffer.concat([image(8), Buffer.alloc(100, byte)])); fs.utimesSync(file, at, at); };
  write(1);
  const initial = fs.statSync(file), stat = fs.promises.stat, open = fs.promises.open;
  t.mock.method(Date, 'now', () => initial.mtimeMs + 100);
  t.mock.method(fs.promises, 'stat', async (name, options) => {
    const value = await stat(name, options);
    return name === file ? { isFile: () => value.isFile(), size: value.size, mtimeMs: value.mtimeMs, ctimeMs: initial.ctimeMs } : value;
  });
  let opens = 0;
  t.mock.method(fs.promises, 'open', async (...args) => { opens++; return open(...args); });
  let calls = 0;
  const thumbnails = new PictureThumbnails(() => `data:image/png;base64,V${++calls}`);
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,V1');
  assert.equal(opens, 2, 'single inspect+hash open before decode and one verification open after');
  opens = 0; write(2);
  assert.equal(await thumbnails.file(file), 'data:image/png;base64,V2');
  assert.equal(opens, 2, 'cache mismatch reuses probed header and hash without a duplicate pre-decode hash');
});

test('a slow large file does not block data thumbnails or small files, while large files obey the byte budget', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-thumb-budget-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const [bigA, bigB, small] = ['big-a.png', 'big-b.png', 'small.png'].map(name => path.join(root, name));
  const old = new Date(Date.now() - 60000), padded = Buffer.concat([image(8), Buffer.alloc(64 * 1024)]);
  for (const file of [bigA, bigB]) { fs.writeFileSync(file, padded); fs.utimesSync(file, old, old); }
  fs.writeFileSync(small, image(8)); fs.utimesSync(small, old, old);
  const sizes = new Map([[bigA, 20 * 1024 * 1024], [bigB, 20 * 1024 * 1024], [small, 24]]);
  const realStat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (name, options) => {
    const value = await realStat(name, options);
    return sizes.has(name) ? { ...value, isFile: () => true, size: sizes.get(name), mtimeMs: old.getTime(), ctimeMs: old.getTime() } : value;
  });
  const startedA = Promise.withResolvers(), releaseA = Promise.withResolvers(), startedB = Promise.withResolvers();
  let bStarted = false;
  const thumbnails = new PictureThumbnails(async file => {
    if (file === bigA) { startedA.resolve(); await releaseA.promise; return 'data:image/png;base64,BIGA'; }
    if (file === bigB) { bStarted = true; startedB.resolve(); return 'data:image/png;base64,BIGB'; }
    return 'data:image/png;base64,SMALL';
  }, () => 'data:image/png;base64,DATA');
  const bigAPromise = thumbnails.file(bigA);
  await startedA.promise;
  const bigBPromise = thumbnails.file(bigB);
  const dataUrl = 'data:image/png;base64,' + image(8).toString('base64');
  assert.equal(await thumbnails.data(dataUrl), 'data:image/png;base64,DATA');
  assert.equal(await thumbnails.file(small), 'data:image/png;base64,SMALL');
  assert.equal(bStarted, false, 'second 20 MiB decode waits for the 32 MiB byte budget');
  releaseA.resolve();
  await startedB.promise;
  assert.deepEqual(await Promise.all([bigAPromise, bigBPromise]), ['data:image/png;base64,BIGA', 'data:image/png;base64,BIGB']);
});
