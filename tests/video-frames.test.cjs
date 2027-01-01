const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { differs, frameSize, frameTimes, perSheet, sheetLayout, timeLabel } = require('../src/features/native-session/video-plan.ts');

const root = path.resolve(__dirname, '..');
const { isVideo, readVideo, VIDEO_ACCEPT } = rendererLoader({}, /video-|shared\//)('src/features/native-session/video-frames.ts');

test('a short clip has about a frame a second and a long one what four sheets hold, evenly', () => {
  assert.deepEqual(frameTimes(4), [.5, 1.5, 2.5, 3.5]);
  assert.deepEqual(frameTimes(.4), [.2]);
  const long = frameTimes(3600);
  assert.deepEqual([long.length, long[0], long.at(-1)], [36, 50, 3550]);
  assert.deepEqual([0, 7.9, 65, 3725].map(timeLabel), ['0:00', '0:07', '1:05', '1:02:05']);
});

const SHAPES = [[1920, 1080], [1080, 1920], [640, 640], [1024, 768], [3000, 60], [60, 3000]];
test('up to 16 frames go four to a sheet, more go nine, and a full sheet is about 1536 on its long side either way', () => {
  assert.deepEqual([3, 16, 17, 36].map(perSheet), [4, 4, 9, 9]);
  for (const [width, height] of SHAPES) for (const total of [16, 36]) {
    const count = perSheet(total), size = frameSize(width, height, total), full = sheetLayout(size, count), rows = new Set(full.places.map(({ y }) => y));
    assert.ok(Math.abs(Math.max(full.width, full.height) - 1536) <= 6, `${width}x${height}: ${full.width}x${full.height}`);
    assert.deepEqual([full.frame, rows.size ** 2], [size, count]);
  }
  assert.deepEqual([16, 36].map(total => frameSize(1920, 1080, total).width), [762, 506]);
});

test('a sheet with fewer frames is at most a fifth empty, no longer than a full one, and holds every frame and its time', () => {
  for (const [width, height] of SHAPES) for (const total of [16, 36]) for (let count = 1; count <= perSheet(total); count++) {
    const { frame, places, ...sheet } = sheetLayout(frameSize(width, height, total), count), name = `${width}x${height}, ${count} of ${total}`;
    const across = new Set(places.map(({ x }) => x)).size, down = new Set(places.map(({ y }) => y)).size;
    assert.ok(count / (across * down) >= .8 && Math.max(sheet.width, sheet.height) <= 1542, name);
    assert.ok(places.every(({ x, y }) => x >= 0 && x + frame.width <= sheet.width && y >= 28 && y + frame.height <= sheet.height), name);
    assert.ok(across === 1 || places[1].label - places[0].label >= 78, `the time fits its cell: ${name}`);
  }
  for (const [width, height] of [[1920, 1080], [1080, 1920]]) assert.deepEqual(sheetLayout(frameSize(width, height, 16), 3).frame, frameSize(width, height, 16));
});

test('one or two frames fill their sheet, enlarged no further than a cell of four', () => {
  const drawn = (width, height, count) => { const { frame, places, ...sheet } = sheetLayout(frameSize(width, height, count), count); return [frame.width, Math.max(sheet.width, sheet.height)]; };
  assert.deepEqual([drawn(1920, 1080, 1), drawn(1920, 1080, 2), drawn(1080, 1920, 1), drawn(1080, 1920, 2)], [[1530, 1536], [1305, 1536], [845, 1536], [762, 1536]]);
  assert.deepEqual([drawn(1000, 500, 1)[0], drawn(320, 180, 1)[0]], [1000, 762]);
});

test('noise is the same picture and one changed spot is another', () => {
  const still = new Uint8Array(400).fill(100), noisy = still.map((value, at) => value + at % 9), typed = still.slice(); typed[77] = 140;
  assert.deepEqual([differs(still, noisy), differs(still, typed)], [false, true]);
});

test('videos are known by type or name, and TypeScript that Windows calls a video is not one', () => {
  assert.ok(isVideo({ type: 'video/mp4', name: 'a' }) && isVideo({ type: '', name: 'A.MOV' }));
  assert.ok(!isVideo({ type: 'video/vnd.dlna.mpeg-tts', name: 'app.ts' }) && !isVideo({ type: 'image/png', name: 'a.png' }));
  assert.match(VIDEO_ACCEPT, /^video\/\*,\.mp4,.*\.webm/);
});

const NOTHING = { urls: 0, listeners: 0, source: false }, clip = { name: 'clip.webm', type: 'video/webm', size: 9 };
// A page whose video answers each step as `script` says; it records what is still held when the read ends.
function page(t, { metadata = 'loadedmetadata', duration = 3, width = 320, height = 180, seeked = () => true, changes = false } = {}) {
  const held = { ...NOTHING };
  class Video extends EventTarget {
    HAVE_CURRENT_DATA = 2; readyState = 4; duration = duration; videoWidth = width; videoHeight = height; at = 0;
    set src(_url) { held.source = true; if (metadata) queueMicrotask(() => this.dispatchEvent(new Event(metadata))); }
    get currentTime() { return this.at; }
    set currentTime(time) { this.at = Math.min(time, 3); if (seeked(time)) queueMicrotask(() => this.dispatchEvent(new Event('seeked'))); }
    addEventListener(name, run, options) { held.listeners++; options.signal.addEventListener('abort', () => held.listeners--); super.addEventListener(name, run, options); }
    captureStream() { return { getTracks: () => [] }; }
    removeAttribute() { held.source = false; } load() {}
  }
  let glances = 0;
  const paint = { drawImage() {}, fillRect() {}, fillText() {}, getImageData: () => ({ data: new Uint8ClampedArray(4).fill(changes ? glances++ % 2 * 200 : 0) }) };
  const canvas = () => ({ width: 0, height: 0, getContext: () => paint, toBlob: done => done(new Blob(['x'])) });
  const globals = {
    document: { createElement: name => name === 'video' ? new Video() : canvas() },
    FileReader: class { readAsDataURL() { this.result = 'data:image/jpeg;base64,eA=='; this.onload(); } },
  };
  t.mock.method(URL, 'createObjectURL', () => { held.urls++; return 'blob:x'; }); t.mock.method(URL, 'revokeObjectURL', () => { held.urls--; });
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
  }
  return held;
}
test('a still recording of unknown length becomes one frame with its found length', async t => {
  const held = page(t, { duration: Infinity }), shares = [];
  const read = await readVideo(clip, { path: 'C:/clip.webm', onProgress: share => shares.push(share) });
  assert.deepEqual({ ...read, poster: !!read.poster, sheets: read.sheets.length },
    { name: 'clip.webm', path: 'C:/clip.webm', seconds: 3, width: 320, height: 180, poster: true, sheets: 1, said: null, quiet: 'no-audio' });
  assert.deepEqual([held, shares.at(-1), shares.toSorted((a, b) => a - b)], [NOTHING, 1, shares]);
});

test('the frames that differ, not the length, choose four or nine to a sheet', async t => {
  for (const [duration, changes, sheets] of [[36, false, 1], [5, true, 2], [16, true, 4], [17, true, 2], [90, true, 4]]) {
    const held = page(t, { duration, changes });
    assert.equal((await readVideo(clip)).sheets.length, sheets, `${duration} s`); assert.deepEqual(held, NOTHING); t.mock.restoreAll();
  }
});

test('what cannot be read is refused in words with everything let go', async t => {
  const empty = /时长是零|no length/;
  for (const [script, words] of [[{ metadata: 'error' }, /codec|编码/], [{ width: 0 }, /只有声音|only sound/], [{ duration: 0 }, empty], [{ duration: NaN }, empty]]) {
    const held = page(t, script);
    await assert.rejects(readVideo(clip, {}), words); assert.deepEqual(held, NOTHING); t.mock.restoreAll();
  }
});

test('a seek that never answers ends after its wait, and an abort ends it at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked = Promise.withResolvers(), held = page(t, { seeked: time => time < 1 || asked.resolve() });
  const stuck = assert.rejects(readVideo(clip, {}), /codec|编码/);
  await asked.promise; t.mock.timers.tick(20_000); await stuck; assert.deepEqual(held, NOTHING);
  asked = Promise.withResolvers(); held = page(t, { seeked: () => asked.resolve() });
  const stop = new AbortController(), stopped = assert.rejects(readVideo(clip, { signal: stop.signal }), { name: 'AbortError' });
  await asked.promise; stop.abort(); await stopped; assert.deepEqual(held, NOTHING);
  await assert.rejects(readVideo(clip, { signal: stop.signal }), { name: 'AbortError' }); assert.deepEqual(held, NOTHING);
});

// ---- real decoding ------------------------------------------------------------------------------------------------------------
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The reader bundled into a page with the app's own content policy.
async function harness(dir) {
  const at = name => JSON.stringify(path.join(root, 'src/features/native-session', name).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.ts'), `import { readVideo } from ${at('video-frames.ts')}; import { hearVideo } from ${at('video-speech.ts')};
    Object.assign(window, { readVideo, hearVideo });`);
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', build: { outDir: 'out', lib: { entry: 'entry.ts', formats: ['iife'], name: 'harness', fileName: () => 'h.js' } } });
  const policy = /<meta http-equiv="Content-Security-Policy"[^>]*>/.exec(fs.readFileSync(path.join(root, 'index.html'), 'utf8'))[0];
  const server = http.createServer((request, response) => {
    const script = request.url === '/h.js';
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    response.end(script ? fs.readFileSync(path.join(dir, 'out/h.js')) : `<!doctype html><meta charset="utf-8">${policy}<script src="/h.js"></script>`);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => { server.closeAllConnections(); server.close(); } };
}

// Records a clip with a new colour each second and, when asked, a tone.
const record = async ({ type, width, height, seconds, sound, still }) => {
  if (!MediaRecorder.isTypeSupported(type)) return false;
  const canvas = Object.assign(document.createElement('canvas'), { width, height }), paint = canvas.getContext('2d'), started = performance.now();
  const draw = () => {
    const second = still ? 0 : Math.floor((performance.now() - started) / 1000);
    paint.fillStyle = `hsl(${second * 67} 80% 45%)`; paint.fillRect(0, 0, width, height);
    paint.fillStyle = '#fff'; paint.font = `${height / 6}px sans-serif`; paint.fillText(`clip ${second}`, width / 10, height / 2);
  };
  draw(); const timer = setInterval(draw, 40), stream = canvas.captureStream(25), context = sound && new AudioContext();
  if (sound) { const tone = context.createOscillator(), out = context.createMediaStreamDestination(); tone.connect(out); tone.start(); stream.addTrack(out.stream.getAudioTracks()[0]); }
  const parts = [], recorder = new MediaRecorder(stream, { mimeType: type });
  recorder.ondataavailable = event => parts.push(event.data);
  recorder.start(); await new Promise(done => setTimeout(done, seconds * 1000));
  await new Promise(done => { recorder.onstop = done; recorder.stop(); }); clearInterval(timer);
  if (context) await context.close();
  window.file = new File(parts, 'clip', { type: type.split(';')[0] });
  return true;
};
// Ten minutes of stereo sound, as a WAV file.
const longSound = () => {
  const rate = 48000, size = rate * 600 * 4, head = new DataView(new ArrayBuffer(44)), text = [0x52494646, 0, 0x57415645, 0x666d7420];
  const minute = new Int16Array(rate * 60 * 2).map((_, at) => Math.sin(at / 40) * 9000);
  text.forEach((word, at) => head.setUint32(at * 4, word)); head.setUint32(4, 36 + size, true); head.setUint32(16, 16, true);
  head.setUint16(20, 1, true); head.setUint16(22, 2, true); head.setUint32(24, rate, true); head.setUint32(28, rate * 4, true); head.setUint16(32, 4, true); head.setUint16(34, 16, true);
  head.setUint32(36, 0x64617461); head.setUint32(40, size, true);
  window.file = new File([head, ...Array(10).fill(minute)], 'long.wav');
};
// Reads it; the longest gap between drawn frames tells how smooth the page stayed.
const measure = async soundOnly => {
  const pieces = [];
  window.agentrix = { getVoiceState: async () => ({ ok: true, value: { ready: true } }), transcribe: async wav => { pieces.push(wav.byteLength); return { ok: true, value: 'tone' }; } };
  let gap = 0, last = performance.now(), watching = true;
  const watch = now => { gap = Math.max(gap, now - last); last = now; if (watching) requestAnimationFrame(watch); }; requestAnimationFrame(watch);
  const from = performance.now(), clip = await (soundOnly ? window.hearVideo(window.file, 600, true) : window.readVideo(window.file, {})).catch(error => ({ error: error.message }));
  const took = Math.round(performance.now() - from); watching = false;
  const sizes = await Promise.all((clip.sheets ?? []).map(async url => { const image = new Image(); image.src = url; await image.decode(); return [image.width, image.height]; }));
  return { ...clip, sizes, pieces: pieces.length, bytes: window.file.size, took, gap: Math.round(gap) };
};
// The seconds whose picture at 'seeked' is not yet the one that stands there a moment later.
const lateFrames = async seconds => {
  const video = Object.assign(document.createElement('video'), { muted: true, preload: 'auto' });
  const paint = Object.assign(document.createElement('canvas'), { width: 8, height: 8 }).getContext('2d', { willReadFrequently: true });
  const when = (name, ask) => new Promise(done => { video.addEventListener(name, done, { once: true }); ask(); });
  const colour = () => { paint.drawImage(video, 0, 0, 8, 8); return [...paint.getImageData(7, 7, 1, 1).data]; };
  await when('loadedmetadata', () => { video.src = URL.createObjectURL(window.file); });
  const late = [];
  for (let at = .5; at < seconds; at++) {
    await when('seeked', () => { video.currentTime = at; });
    const now = colour();
    for (let drawn = 0; drawn < 10; drawn++) await new Promise(requestAnimationFrame);
    if (colour().some((value, channel) => Math.abs(value - now[channel]) > 8)) late.push(at);
  }
  return late;
};

// In Actions the runner's browser; on a developer's machine an Electron window of its own, only under the GUI lock.
async function openPage(dir) {
  const { chromium, _electron } = require('playwright-core');
  if (githubActions(process.env)) {
    const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
    return { page: await browser.newPage(), memory: null, close: () => browser.close() };
  }
  fs.writeFileSync(path.join(dir, 'main.cjs'), `const { app, BrowserWindow } = require('electron'); app.setPath('userData', ${JSON.stringify(path.join(dir, 'profile'))});
    app.whenReady().then(() => new BrowserWindow({ width: 500, height: 300, webPreferences: { backgroundThrottling: false } }).loadURL('about:blank'));`);
  const env = { ...process.env, AGENTRIX_DATA_DIR: path.join(dir, 'profile') }; delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ executablePath: require('electron'), args: [path.join(dir, 'main.cjs')], env });
  const memory = () => app.evaluate(({ app }) => Math.round(app.getAppMetrics().find(({ type }) => type === 'Tab').memory.workingSetSize / 1024));
  return { page: await app.firstWindow(), memory, close: () => app.close() };
}

test('Chromium reads clips it recorded itself, with sound and without, standing and lying', { skip: !githubActions(process.env) ? !process.env.AGENTRIX_GUI_LOCK && 'Runs in GitHub Actions or under the GUI lock.' : !browserPath && 'No browser here.', timeout: 120000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-frames-')), { url, close: closeServer } = await harness(dir), { page, memory, close } = await openPage(dir);
  t.after(async () => { await close(); closeServer(); await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  await page.goto(url);
  const read = async (name, soundOnly = false) => {
    const reading = page.evaluate(measure, soundOnly), tabMB = [];
    let done = false; void reading.finally(() => { done = true; }).catch(() => {});
    // Each answer comes from the other process. Without one to ask, a loop here would keep everything else from running, the end of the read included.
    while (memory && !done) tabMB.push(await memory());
    const result = await reading;
    const { took, gap, pieces, bytes } = result;
    t.diagnostic(JSON.stringify({ name, took, gap, pieces, bytes, sheets: result.sheets?.map(sheet => sheet.length), tabMB: memory && [tabMB[0], Math.max(...tabMB), await memory()] }));
    return result;
  };
  await page.evaluate(record, { type: 'video/webm;codecs=vp8,opus', width: 1920, height: 1080, seconds: 11, sound: true });
  const lying = await read('lying');
  assert.ok(Math.abs(lying.seconds - 11) < 1.5, 'the length of a recording is found');
  assert.deepEqual([lying.sizes[0], lying.sizes.length, lying.quiet, lying.pieces], [[1536, 926], 3, 'none', 1]);
  assert.deepEqual(await page.evaluate(lateFrames, 10), [], 'a frame is the right one as soon as its seek ends');
  await page.evaluate(record, { type: 'video/webm;codecs=vp9', width: 720, height: 1280, seconds: 4 });
  const standing = await read('standing');
  assert.deepEqual([standing.sizes.length, standing.quiet], [1, 'no-audio']);
  // A recorder short of time changes the picture between two frames of a still clip: such a recording is made again.
  const stills = [];
  do {
    await page.evaluate(record, { type: 'video/webm;codecs=vp8', width: 640, height: 360, seconds: 3, still: true });
    stills.push(JSON.stringify((await read('still')).sizes));
  } while (stills.at(-1) !== '[[768,463]]' && stills.length < 4);
  assert.equal(stills.at(-1), '[[768,463]]', `a still clip is one frame: ${stills.join(' ')}`);
  const mp4 = await page.evaluate(record, { type: 'video/mp4;codecs=avc1.42E01F', width: 640, height: 360, seconds: 3 });
  if (mp4) assert.equal((await read('mp4')).sizes.length, 1);
  await page.evaluate(longSound);
  const long = await read('long', true);
  assert.deepEqual([long.quiet, long.pieces >= 28 && long.pieces <= 38], ['none', true]);
  await page.evaluate(() => { window.file = new File(['not a video'], 'x.mp4', { type: 'video/mp4' }); });
  assert.match((await read('broken')).error, /codec|编码/);
});
