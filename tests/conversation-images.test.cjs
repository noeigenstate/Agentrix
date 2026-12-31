const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { ConversationLog, codexConversation, claudeConversation, setThumbnailer } = require('../electron/conversation.cjs');
const { ClaudeImageLine, IMAGE_LIMIT, IMAGE_OMITTED: RAW_OMITTED, readTranscriptChunk } = require('../electron/oversized-record.cjs');
const { omitted: IMAGE_OMITTED, unavailable: missing } = require('../electron/picture-values.json');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { settle } = require('./helpers/attach-box.cjs');
const { withNotes } = require('../src/shared/message-notes.ts');

const small = 'data:image/jpeg;base64,SMALL';
function png(width = 8, height = 8) {
  const bytes = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20); return bytes;
}
const at = '2026-10-30T08:00:00.000Z';
const item = (content, id = 'message') => ({ timestamp: at, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id, content } } });
const response = content => ({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content } });
const inline = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const nextChange = log => new Promise(resolve => { log.changed = resolve; });
function fixture(t) {
  const prefix = path.join(os.tmpdir(), 'agentrix-message-images-'), directory = fs.mkdtempSync(prefix);
  t.after(() => { setThumbnailer(() => null); assert.ok(path.resolve(directory).startsWith(prefix)); fs.rmSync(directory, { recursive: true, force: true }); });
  const file = path.join(directory, 'pasted 中文 #1.png');
  fs.writeFileSync(file, png());
  return { directory, file };
}

test('Codex local_image messages show bounded thumbnails, including messages with no text', async t => {
  const { file } = fixture(t), reads = [];
  setThumbnailer(value => { reads.push(value); return small; });
  for (const content of [[{ type: 'text', text: 'Look at this' }, { type: 'local_image', path: file }], [{ type: 'local_image', path: file }]]) {
    const log = new ConversationLog();
    codexConversation(log, item(content));
    assert.equal(log.list.length, 1);
    assert.deepEqual(log.list[0].images, [missing]);
    await nextChange(log);
    assert.deepEqual(log.list[0].images, [small]);
    assert.equal(log.list[0].text, content.length === 1 ? '' : 'Look at this');
    assert.ok(!JSON.stringify(log.list[0].images).includes(file), 'file paths are never passed as image sources');
  }
  assert.deepEqual(reads, [file], 'replays reuse the file thumbnail');
});

test('late thumbnails cannot resurrect a reset conversation or overwrite a replacement picture', async t => {
  const { file } = fixture(t), text = { type: 'text', text: 'Look' }, message = item([text, { type: 'local_image', path: file }]);
  setThumbnailer(async () => small);
  const reset = new ConversationLog(), replaced = new ConversationLog(), last = new ConversationLog();
  codexConversation(reset, message); reset.reset();
  codexConversation(replaced, message); codexConversation(replaced, response([text, inline('NEW')]));
  codexConversation(last, message); await nextChange(last);
  assert.deepEqual(reset.list, []);
  assert.deepEqual(replaced.list[0].images, ['data:image/png;base64,NEW']);
});

test('older Codex events and input_image response items retain inline and local attachments', async t => {
  const { file } = fixture(t);
  setThumbnailer(() => small, () => small);
  const records = [
    { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'Look', images: ['data:image/png;base64,' + png().toString('base64')], local_images: [file] } },
    { timestamp: at, type: 'event_msg', payload: { type: 'user_message', local_images: [{ path: file }] } },
    response([{ type: 'input_image', image_url: pathToFileURL(file).href }]),
    response([{ type: 'input_text', text: 'Look' }, { type: 'input_image', image_url: { url: 'data:image/png;base64,' + png().toString('base64') } }]),
  ];
  for (const [index, record] of records.entries()) {
    const log = new ConversationLog();
    codexConversation(log, record);
    if (record.type === 'response_item') codexConversation(log, item(record.payload.content));
    assert.equal(log.list.length, 1, String(index));
    await nextChange(log);
    assert.deepEqual(log.list[0].images, index === 0 ? [small, small] : [small]);
  }
});

test('missing, unreadable and oversized local images leave ordered tiles without retaining pixels', async t => {
  const { directory, file } = fixture(t), large = path.join(directory, 'large.png');
  fs.writeFileSync(large, ''); fs.truncateSync(large, 25 * 1024 * 1024 + 1);
  const reads = [];
  setThumbnailer(value => { reads.push(value); if (value === file) throw new Error('decode failed'); return small; });
  const log = new ConversationLog();
  codexConversation(log, item([file, path.join(directory, 'gone.png'), large, 'https://example.test/a.png'].map(value => ({ type: 'local_image', path: value }))));
  await nextChange(log);
  assert.deepEqual(log.list[0].images, [missing, missing, IMAGE_OMITTED, missing]);
  assert.deepEqual(reads, [file], 'large or missing files never reach the image decoder');
});

test('four-image and thumbnail-size limits include placeholders', async t => {
  const { directory } = fixture(t);
  const files = Array.from({ length: 8 }, (_, index) => {
    const file = path.join(directory, `pasted-${index}.png`);
    fs.writeFileSync(file, png());
    return file;
  });
  let reads = 0;
  setThumbnailer(() => { reads++; return 'data:image/png;base64,' + 'A'.repeat(IMAGE_LIMIT + 128); });
  const log = new ConversationLog();
  codexConversation(log, item(files.map(file => ({ type: 'local_image', path: file }))));
  await nextChange(log);
  assert.deepEqual(log.list[0].images, Array(4).fill(IMAGE_OMITTED));
  assert.equal(reads, 4);
});

test('Claude large and missing image data leave placeholders, and image-only prompts survive', () => {
  const log = new ConversationLog();
  claudeConversation(log, { type: 'user', uuid: 'images', timestamp: at, message: { content: [inline('A'.repeat(IMAGE_LIMIT + 1)), inline(null), inline('SMALL')] } });
  assert.equal(log.list[0].text, '');
  assert.deepEqual(log.list[0].images, [IMAGE_OMITTED, missing, 'data:image/png;base64,SMALL']);
});

test('Claude oversized parsing retains only a marker for discarded pixels across arbitrary chunk boundaries', () => {
  const pixels = 'A'.repeat(IMAGE_LIMIT + 1);
  const record = { type: 'user', uuid: 'large', timestamp: at, message: { content: [inline(pixels)] } };
  const bytes = Buffer.from(JSON.stringify(record)), line = new ClaudeImageLine(Buffer.alloc(0));
  for (let offset = 0; offset < bytes.length; offset += 65537) {
    line.add(bytes.subarray(offset, offset + 65537));
    assert.ok(line.size <= bytes.length + 64);
  }
  const parsed = line.record();
  assert.deepEqual(parsed.message.content[0].source.data, RAW_OMITTED);
  assert.ok(JSON.stringify(parsed).length < 512);
  const log = new ConversationLog(); claudeConversation(log, parsed);
  assert.deepEqual(log.list[0].images, [IMAGE_OMITTED]);
});

test('large Codex input_image and images records survive the real oversized-line reader with bounded pixels', async t => {
  fixture(t); setThumbnailer(() => null, () => small);
  for (const size of [1_200_000, IMAGE_LIMIT + 1]) {
    const pixels = png().toString('base64') + 'A'.repeat(size - png().toString('base64').length);
    const url = 'data:image/png;base64,' + pixels;
    const records = [
      response([{ type: 'input_text', text: 'Look' }, { type: 'input_image', image_url: url }]),
      { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'Look', images: [url, url] } },
      item([{ type: 'text', text: 'Look' }, inline(pixels)]),
    ];
    for (const record of records) for (const chunkSize of [65537, 16 * 1024 * 1024]) {
      const reader = { buffer: Buffer.alloc(0) }, log = new ConversationLog(), bytes = Buffer.from(JSON.stringify(record) + '\n');
      for (let offset = 0; offset < bytes.length; offset += chunkSize) readTranscriptChunk(reader, bytes.subarray(offset, offset + chunkSize), value => codexConversation(log, value));
      if (record.type === 'response_item') codexConversation(log, item(record.payload.content));
      if (size <= IMAGE_LIMIT) await nextChange(log);
      assert.equal(log.list.length, 1);
      assert.equal(log.list[0].text, 'Look');
      assert.deepEqual(log.list[0].images, Array(record.payload.images ? 2 : 1).fill(size > IMAGE_LIMIT ? IMAGE_OMITTED : small));
      assert.equal(reader.oversized, null); assert.equal(reader.buffer.length, 0);
    }
  }
});

test('mirrored Codex user records enrich one message while repeated sends remain separate', async t => {
  const { file } = fixture(t);
  setThumbnailer(() => small);
  const log = new ConversationLog(), event = { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'Look' } };
  codexConversation(log, event);
  const id = log.list[0].id;
  codexConversation(log, response([{ type: 'input_text', text: 'Look' }, { type: 'local_image', path: file }]));
  await nextChange(log);
  assert.equal(log.list.length, 1); assert.equal(log.list[0].id, id); assert.deepEqual(log.list[0].images, [small]);
  codexConversation(log, { type: 'turn_context', payload: { cwd: path.dirname(file) } });
  codexConversation(log, { ...event, timestamp: '2026-10-30T08:00:01.000Z' });
  assert.equal(log.list.length, 2, 'the same words in a later turn remain another prompt');
  codexConversation(log, { ...event, timestamp: '2026-10-30T08:00:02.000Z' });
  assert.equal(log.list.length, 3, 'the same source cannot acknowledge another user send');
});

test('text-only response mirrors add no user message, and image mirrors never discard additional pictures', () => {
  const log = new ConversationLog();
  codexConversation(log, { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'Look' } });
  codexConversation(log, response([{ type: 'input_text', text: 'Look' }]));
  assert.equal(log.list.length, 1);
  const pictures = new ConversationLog(), text = { type: 'input_text', text: 'Look' };
  codexConversation(pictures, item([text, inline('FIRST'), inline('SECOND')]));
  codexConversation(pictures, response([text, inline('FIRST')]));
  assert.equal(pictures.list.length, 1);
  assert.deepEqual(pictures.list[0].images, ['data:image/png;base64,FIRST', 'data:image/png;base64,SECOND']);
});

test('different encodings of the same user image pair by position, without creating a response bubble', () => {
  const log = new ConversationLog(), text = { type: 'input_text', text: 'Look' };
  codexConversation(log, item([text, inline('FIRST')]));
  codexConversation(log, response([text, inline('SECOND')]));
  assert.equal(log.list.length, 1);
  assert.deepEqual(log.list[0].images, ['data:image/png;base64,SECOND']);
});

test('real-shape Codex image wrappers are picture sources for one canonical user event in the same turn', async t => {
  const { file } = fixture(t);
  let localDecodes = 0, inlineDecodes = 0;
  setThumbnailer(() => { localDecodes++; return 'data:image/jpeg;base64,LOCAL'; }, () => { inlineDecodes++; return 'data:image/jpeg;base64,REENCODED'; });
  const log = new ConversationLog();
  const source = { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [
    { type: 'input_text', text: '<image name=[Image #1] path="synthetic-picture.png">' },
    { type: 'input_image', image_url: 'data:image/png;base64,' + png().toString('base64') },
    { type: 'input_text', text: '</image>' }, { type: 'input_text', text: 'Describe this' },
  ] } };
  codexConversation(log, source);
  assert.deepEqual(log.list, []); assert.equal(inlineDecodes, 0, 'unconfirmed sources do not decode or create bubbles');
  codexConversation(log, { type: 'turn_context', payload: { turn_id: 'turn-1' } });
  const canonical = item([{ type: 'local_image', path: file }, { type: 'text', text: 'Describe this' }], 'human-1');
  codexConversation(log, canonical);
  await nextChange(log);
  assert.equal(log.list.length, 1); assert.equal(log.list[0].id, 'u:human-1'); assert.equal(log.list[0].text, 'Describe this');
  assert.deepEqual(log.list[0].images, ['data:image/jpeg;base64,REENCODED']);
  assert.equal(inlineDecodes, 1); assert.equal(localDecodes, 0); assert.ok(!JSON.stringify(log.list).includes('<image'));
  codexConversation(log, { type: 'event_msg', payload: { type: 'task_complete' } });
  codexConversation(log, source);
  codexConversation(log, { type: 'turn_context', payload: { turn_id: 'turn-2' } });
  const next = item(canonical.payload.item.content, 'human-2'); codexConversation(log, next);
  await nextChange(log);
  assert.equal(log.list.length, 2, 'the same caption in another turn is a separate user message');
  assert.equal(inlineDecodes, 1, 'the second replay uses the hash cache');
});

test('injected view_image response items stay invisible and text-only logs retain no picture source', t => {
  const { file } = fixture(t), source = response([{ type: 'input_image', image_url: 'data:image/png;base64,' + png().toString('base64') }]);
  let calls = 0; setThumbnailer(() => { calls++; }, () => { calls++; });
  const log = new ConversationLog(); codexConversation(log, source);
  assert.deepEqual(log.list, []); assert.equal(log.codexPictures, undefined); assert.equal(calls, 0);
  const text = new ConversationLog(() => {}, 400, { pictures: false });
  codexConversation(text, item([{ type: 'local_image', path: file }, { type: 'text', text: 'Only the words' }]));
  claudeConversation(text, { type: 'user', uuid: 'claude', timestamp: at, message: { content: [{ type: 'text', text: 'More words' }, inline('AAAA')] } });
  assert.equal(calls, 0); assert.ok(text.list.every(entry => !entry.images)); assert.ok(!JSON.stringify(text).includes('base64'));
});

test('escaped image-like quotes in oversized user text never become pixel-string delimiters', () => {
  const record = response([{ type: 'input_text', text: 'Quoted "data:image/png;base64,AAA" and \\"data:image/png;base64,BBB"\n'.repeat(20000) }, { type: 'input_image', image_url: 'data:image/png;base64,' + png().toString('base64') }]);
  const bytes = Buffer.from(JSON.stringify(record) + '\n'), reader = { buffer: Buffer.alloc(0) }, parsed = [];
  for (let at = 0; at < bytes.length; at += 65537) readTranscriptChunk(reader, bytes.subarray(at, at + 65537), value => parsed.push(value));
  const [text, picture] = record.payload.content;
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].payload.content[1], picture);
  assert.ok(parsed[0].payload.content[0].text.startsWith(text.text.slice(0, 4000)));
  assert.ok(parsed[0].payload.content[0].text.endsWith('\n（内容过大，其余部分已省略）'));
});

test('the paste cache removes recorded paths without duplicating thumbnails or exceeding four pictures', () => {
  const Module = require('node:module'), ts = require('typescript');
  const filename = path.join(__dirname, '../src/features/reading/pasted-pictures.ts'), mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, filename);
  mod.exports.rememberPicture('/remote/pasted.png', small);
  assert.deepEqual(mod.exports.withPictures('Look /remote/pasted.png', [small]), { text: 'Look', images: [small] });
  assert.deepEqual(mod.exports.withPictures('/remote/pasted.png', Array(4).fill('data:image/png;base64,OTHER')), { text: '', images: Array(4).fill('data:image/png;base64,OTHER') });
});

test('image support never turns system, sidechain or tool records into user prompts', t => {
  const { file } = fixture(t), log = new ConversationLog();
  let reads = 0; setThumbnailer(() => { reads++; return small; });
  for (const metadata of [{ isMeta: true }, { isSidechain: true }, { origin: { kind: 'system' } }]) {
    const record = item([{ type: 'local_image', path: file }]);
    Object.assign(record.payload.item, metadata); codexConversation(log, record);
  }
  codexConversation(log, response([{ type: 'input_text', text: '# AGENTS.md instructions for a project' }, { type: 'local_image', path: file }]));
  assert.deepEqual(log.list, []); assert.equal(reads, 0);
});

test('image placeholders have readable labels and cannot open broken image popups', () => {
  const Module = require('node:module'), ts = require('typescript'), React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const filename = path.join(__dirname, '../src/features/reading/PendingPromptEntries.tsx'), mod = new Module(filename, module), opened = [];
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = mod.require.bind(mod);
  mod.require = name => name === '@phosphor-icons/react' ? { Image: () => null, X: () => null }
    : name === './Timeline' || name === './pasted-pictures' || name.endsWith('/UserAvatar') || name.endsWith('.css') ? {}
    : name === './Markdown' ? { Markdown: ({ text }) => text } : name === './AttachedFiles' ? { AttachedFiles: () => null }
    : name.endsWith('/file-popup') ? { showPopup: target => opened.push(target) } : name.endsWith('/shared/time') ? {}
    : name === './message-quote' ? require('../src/features/reading/message-quote.ts')
    : name.endsWith('/i18n') ? { t: (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) } : originalRequire(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  const images = [IMAGE_OMITTED, missing, small], element = mod.exports.UserImages({ images });
  const html = renderToStaticMarkup(React.createElement(mod.exports.UserImages, { images }));
  assert.match(html, /图片较大，未在此显示/); assert.match(html, /图片文件已不存在或无法读取/);
  assert.equal((html.match(/disabled=""/g) || []).length, 2);
  assert.equal((html.match(/<img /g) || []).length, 1);
  assert.ok(!html.includes('src="agentrix-image:'));
  for (const child of element.props.children[0]) child.props.children[0].props.onClick();
  assert.equal(opened.length, 1); assert.equal(opened[0].src, small);
});

test('non-image data fields with escaped quotes or over IMAGE_LIMIT stay intact and only image source.data is omitted', () => {
  const feedChunks = (record, chunkSize = 65_536) => {
    const bytes = Buffer.from(JSON.stringify(record) + '\n'), reader = { buffer: Buffer.alloc(0) }, out = [];
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      readTranscriptChunk(reader, bytes.subarray(offset, offset + chunkSize), value => out.push(value), ClaudeImageLine);
    }
    return out;
  };
  const escapedSmall = {
    type: 'user', uuid: 'u-esc-small', timestamp: at,
    payload: { data: 'hello "world" ' + 'a'.repeat(1_100_000) },
    message: { content: [{ type: 'text', text: 'important prompt' }] },
  };
  const escapedLarge = {
    type: 'user', uuid: 'u-esc-large', timestamp: at,
    payload: { data: 'a'.repeat(IMAGE_LIMIT + 100_000) + ' "end"' },
    message: { content: [{ type: 'text', text: 'keep' }] },
  };
  const topData = {
    type: 'assistant', uuid: 'a-data', timestamp: at,
    data: 'D'.repeat(IMAGE_LIMIT + 100_000),
    message: { content: [{ type: 'text', text: 'keep me' }] },
  };
  const docSource = {
    type: 'user', uuid: 'u-doc', timestamp: at,
    message: { content: [{ type: 'text', text: 'pdf' }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'P'.repeat(IMAGE_LIMIT + 100) } }] },
  };
  for (const record of [escapedSmall, escapedLarge, topData, docSource]) {
    const parsed = feedChunks(record);
    assert.equal(parsed.length, 1, record.uuid);
    assert.deepEqual(parsed[0], record, record.uuid);
  }
  const escapedImage = {
    type: 'user', uuid: 'u-img-esc', timestamp: at,
    message: { content: [{ type: 'text', text: 'pic' }, inline('A'.repeat(IMAGE_LIMIT + 10) + '"tail"')] },
  };
  const rawImage = Buffer.from(JSON.stringify(escapedImage) + '\n');
  const slashAt = rawImage.indexOf(Buffer.from('\\"tail'));
  const splitReader = { buffer: Buffer.alloc(0) }, splitOut = [];
  readTranscriptChunk(splitReader, rawImage.subarray(0, slashAt + 1), value => splitOut.push(value), ClaudeImageLine);
  readTranscriptChunk(splitReader, rawImage.subarray(slashAt + 1), value => splitOut.push(value), ClaudeImageLine);
  assert.equal(splitOut.length, 1);
  assert.deepEqual(splitOut[0].message.content[1].source.data, RAW_OMITTED);
  assert.equal(splitOut[0].message.content[0].text, 'pic');
});

// ── Picture files: the pictures past the fourth, which went as files ──
const attached = name => ({ name, size: 4, path: `C:\\p\\${name}` }), ATTACHED = 'src/features/reading/AttachedFiles.tsx';
const pageParts = { './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]), currentLanguage: () => 'zh' }, './Timeline': {}, './Markdown': {},
  '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) };

test('a sent message draws its picture files in the row of its pictures, after them, and every other file as a card below', () => {
  const React = require('react'), { renderToStaticMarkup } = require('react-dom/server');
  const { UserMessage } = rendererLoader(pageParts, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/reading/PendingPromptEntries.tsx');
  const text = withNotes('look', { clip: null, files: ['e.png', 'plan.pdf', 'f.JPG', 'g.svg'].map(attached) }, 1);
  const draw = more => renderToStaticMarkup(React.createElement(UserMessage, { text, images: [small, small], ...more })), opens = { projectId: 'p', onError() {} };
  const [row, cards] = draw(opens).split('<ul class="attached-files"');
  assert.deepEqual([...row.matchAll(/aria-label="放大 ([^"]+)"/g)].map(([, name]) => name), ['附加的图片 1', '附加的图片 2', 'e.png', 'f.JPG']);
  assert.equal(row.match(/class="reading-user-images/g).length, 1);
  assert.deepEqual([...cards.matchAll(/<b>([^<]+)/g)].map(([, name]) => name), ['plan.pdf', 'g.svg']);
  assert.match(draw({ ...opens, images: [] }), /reading-user-images is-even.*e\.png/s, 'also without any that went as a picture');
  assert.equal(draw({}).match(/attached-face/g).length, 4, 'where no project can read them they stay cards');
});

test('a picture file is read once it is near the view, holds its place until then, and one that cannot be shown becomes a card', async t => {
  const asked = [], lost = [], opened = [];
  let near, watching = 0, answer;
  stubGlobals(t, { window: { agentrix: { fileCard: (...args) => { asked.push(args); return new Promise((resolve, reject) => { answer = { resolve, reject }; }); } } },
    IntersectionObserver: class { constructor(tell) { near = isIntersecting => { if (watching) tell([{ isIntersecting }]); }; } observe() { watching = 1; } disconnect() { watching = 0; } } });
  const parts = { ...pageParts, './open-attached': { openAttached: (...args) => opened.push(args) } }, file = attached('e.png'), onError = () => {}, onLost = path => lost.push(path);
  const show = () => {
    const view = hookHarness(ATTACHED, parts, { useRef: () => ({ current: {} }) });
    const zoom = () => view.render('PictureFile', { file, projectId: 'p', onError, onLost }).result.props.children[0];
    return { zoom, close: () => view.dispose() };
  };
  const view = show();
  assert.equal(view.zoom().props['aria-busy'], true); near(false);
  assert.deepEqual(asked, []);
  near(true); near(true);
  assert.deepEqual([asked, view.zoom().props.children.props.className], [[['p', file.path]], 'reading-picture-waiting']);
  answer.resolve({ ok: true, value: { kind: 'image', path: file.path, picture: small } }); await settle();
  assert.deepEqual([view.zoom().props.children.props.src, view.zoom().props['aria-busy'], lost], [small, false, []]);
  view.zoom().props.onClick();
  assert.deepEqual(opened, [['p', file, onError]]);
  view.zoom().props.children.props.onError(); view.close();
  assert.deepEqual([lost, watching], [[file.path], 0]);
  for (const end of [() => answer.resolve({ ok: false, error: '找不到这张图片。' }), () => answer.reject(new Error('gone'))]) {
    const next = show(); next.zoom(); near(true); end(); await settle(); next.close();
  }
  assert.equal(lost.length, 3);
  const left = show(); left.zoom(); near(true); left.close(); answer.resolve({ ok: false, error: 'x' }); await settle();
  assert.equal(lost.length, 3, 'one that left the page tells nothing');

  const files = hookHarness(ATTACHED, parts), row = () => files.render('usePictureFiles', [file, attached('a.pdf'), attached('f.png')], { projectId: 'p', onError }).result;
  assert.deepEqual([row().count, row().others.map(({ name }) => name)], [2, ['a.pdf']]);
  row().thumbs[0].props.onLost(file.path);
  assert.deepEqual([row().count, row().others.map(({ name }) => name)], [1, ['e.png', 'a.pdf']]);
});

test('in a row with picture files a picture, and the place of one being read, have one size', () => {
  const css = readCss('src/features/reading/pending-prompts.css');
  assertRule(css, '.reading-user-images.is-even :is(img, .reading-picture-waiting)', { width: '160px', height: '100px' });
  assertRule(css, ':is(.reading-attachments .reading-user-images, .reading-user-images:has(~ :is(.attached-card, .attached-files))) .reading-picture-waiting',
    { 'max-width': '64px', 'max-height': '40px' });
});
