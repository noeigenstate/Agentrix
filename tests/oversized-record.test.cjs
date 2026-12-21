const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { records } = require('../electron/session-files.cjs');
const { ClaudeImageLine, OversizedLine, IMAGE_LIMIT, IMAGE_OMITTED, readTranscriptChunk } = require('../electron/oversized-record.cjs');
const { CompletionHistory } = require('../electron/completion-history.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');

test('a generated picture record over 1 MB comes through without its pixels; other oversized records are skipped', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oversized-')), 'rollout.jsonl');
  const saved = 'C:\\Users\\me\\.codex\\generated_images\\t1\\exec-1.png';
  const picture = { timestamp: '2026-10-10T05:38:45.627Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: 't1', turn_id: 'r1', item: {
    type: 'Extension', kind: 'image_gen.generation', id: 'exec-1', status: 'completed', revisedPrompt: '一只柯基 "小狗"', result: 'A'.repeat(2_500_000), transparentBackground: false, failure: null, savedPath: saved } } };
  const other = { type: 'response_item', payload: { type: 'function_call_output', output: 'B'.repeat(1_500_000) } };
  const after = { type: 'event_msg', payload: { type: 'agent_message', message: 'done' } };
  fs.writeFileSync(file, [picture, other, after].map(item => JSON.stringify(item)).join('\n') + '\n');
  const read = [];
  for await (const record of records(file)) read.push(record);
  assert.equal(read.length, 2, 'the picture and the record after the skipped one');
  assert.deepEqual(read[0], { timestamp: picture.timestamp, type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'Extension', kind: 'image_gen.generation', id: 'exec-1', status: 'completed', revisedPrompt: '一只柯基 "小狗"', savedPath: saved } } });
  assert.deepEqual(read[1], after);
  const oneRead = [], reader = { buffer: Buffer.alloc(0) };
  readTranscriptChunk(reader, Buffer.from(JSON.stringify(picture) + '\n'), record => oneRead.push(record));
  assert.deepEqual(oneRead, [read[0]], 'generated pictures survive a complete oversized line in a single read too');
});

test('D3 oversized image metadata is taken from the completed item and never from nested objects', () => {
  const picture = { type: 'event_msg', payload: { type: 'item_completed', item: {
    origin: { id: 'nested', status: 'failed', savedPath: 'wrong.png' },
    type: 'imageGeneration', result: 'A'.repeat(2_300_000),
    id: 'image-1', status: 'completed', revisedPrompt: 'Use a small image', savedPath: 'saved.png',
  } } };
  const bytes = Buffer.from(JSON.stringify(picture) + '\n'), read = [], reader = { buffer: Buffer.alloc(0) };
  for (let offset = 0; offset < bytes.length; offset += 65_536) {
    readTranscriptChunk(reader, bytes.subarray(offset, offset + 65_536), record => read.push(record));
  }
  assert.deepEqual(read.map(record => record.payload.item), [{
    type: 'Extension', kind: 'image_gen.generation', id: 'image-1', status: 'completed', revisedPrompt: 'Use a small image', savedPath: 'saved.png',
  }]);
});

test('readTranscriptChunk resets oversized state before callback throws and propagates normal-line callback errors', () => {
  const boom = new Error('callback boom');
  const normalReader = { buffer: Buffer.alloc(0) }, normalSeen = [];
  assert.throws(() => readTranscriptChunk(normalReader, Buffer.from('{"ok":1}\n{"ok":2}\n'), record => {
    if (record.ok === 1) throw boom;
    normalSeen.push(record);
  }), boom);
  readTranscriptChunk(normalReader, Buffer.from('{bad json\n{"ok":3}\n'), record => normalSeen.push(record));
  assert.deepEqual(normalSeen, [{ ok: 2 }, { ok: 3 }]);

  const reader = { buffer: Buffer.alloc(0) };
  const big = Buffer.from(JSON.stringify({
    type: 'user', uuid: 'big',
    message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1_200_000) } }] },
  }) + '\n');
  let threw = false;
  for (let offset = 0; offset < big.length; offset += 65_536) {
    try {
      readTranscriptChunk(reader, big.subarray(offset, offset + 65_536), () => { throw boom; }, ClaudeImageLine);
    } catch (error) {
      assert.equal(error, boom);
      threw = true;
      break;
    }
  }
  assert.equal(threw, true);
  assert.equal(reader.oversized, null);
  assert.equal(reader.skipping, false);
  const after = [];
  readTranscriptChunk(reader, Buffer.from(JSON.stringify({ type: 'assistant', ok: 2 }) + '\n'), record => after.push(record), ClaudeImageLine);
  assert.deepEqual(after, [{ type: 'assistant', ok: 2 }]);
});

test('CompletionHistory propagates callback errors without marking history uncertain or losing queued lines', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversized-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, '{"n":1}\n{"n":2}\nnot-json\n{"n":3}\n');
  const handle = await fs.promises.open(file, 'r');
  t.after(() => handle.close());
  const boom = new Error('history callback boom');
  const history = new CompletionHistory(fs.statSync(file).size - 1), seen = [];
  await assert.rejects(() => history.read(handle, record => {
    if (record.n === 1) throw boom;
    seen.push(record.n);
  }), boom);
  assert.equal(history.uncertain, false);
  assert.equal(history.skipping, false);
  assert.equal(await history.read(handle, record => seen.push(record.n)), true);
  assert.deepEqual(seen, [2, 3]);
  assert.equal(history.uncertain, true);
});

test('oversized Claude and Codex user and assistant plain-text records keep a leading excerpt and omission notice', () => {
  const at = '2026-10-30T08:00:00.000Z', note = '\n（内容过大，其余部分已省略）';
  const feedChunks = (record, Line) => {
    const bytes = Buffer.from(JSON.stringify(record) + '\n'), reader = { buffer: Buffer.alloc(0) }, out = [];
    for (let offset = 0; offset < bytes.length; offset += 65_536) {
      readTranscriptChunk(reader, bytes.subarray(offset, offset + 65_536), value => out.push(value), Line);
    }
    return out;
  };
  const claudeRecords = [
    { type: 'assistant', uuid: 'a-big', timestamp: at, message: { content: [{ type: 'text', text: '开头回复 ' + 'A'.repeat(1_100_000) }] } },
    { type: 'user', uuid: 'u-str', timestamp: at, message: { content: '开头提问 ' + 'B'.repeat(1_100_000) } },
    { type: 'user', uuid: 'u-arr', timestamp: at, message: { content: [{ type: 'text', text: '段落 ' + '😀'.repeat(300_000) }] } },
    { type: 'assistant', uuid: 'a-huge', timestamp: at, message: { content: [{ type: 'text', text: '超大 ' + '中'.repeat(6_000_000) }] } },
  ];
  for (const record of claudeRecords) {
    const parsed = feedChunks(record, ClaudeImageLine);
    assert.equal(parsed.length, 1, record.uuid);
    const log = new ConversationLog();
    claudeConversation(log, parsed[0]);
    assert.equal(log.list.length, 1, record.uuid);
    assert.ok(log.list[0].text.endsWith(note), record.uuid);
    assert.ok(log.list[0].text.length > note.length && log.list[0].text.length < 20_000, record.uuid);
    assert.ok(!/[\uD800-\uDBFF]$/.test(log.list[0].text.slice(0, -note.length)), record.uuid);
  }
  const skippedClaude = feedChunks({ type: 'user', uuid: 'tr', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'X'.repeat(1_200_000) }] } }, ClaudeImageLine);
  assert.deepEqual(skippedClaude, []);

  const codexRecords = [
    ['assistant', { timestamp: at, type: 'event_msg', payload: { type: 'agent_message', message: '助手正文 ' + 'C'.repeat(1_100_000) } }],
    ['user', { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: '用户正文 ' + 'D'.repeat(1_100_000) } }],
    ['assistant', { timestamp: at, type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'AgentMessage', id: 'am-1', content: [{ type: 'text', text: '助手项 ' + 'E'.repeat(1_100_000) }] },
    } }],
    ['user', { timestamp: at, type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'UserMessage', id: 'um-1', content: [{ type: 'text', text: '用户项 ' + 'F'.repeat(1_100_000) }] },
    } }],
  ];
  for (const [role, record] of codexRecords) {
    const parsed = feedChunks(record);
    assert.equal(parsed.length, 1);
    const log = new ConversationLog();
    codexConversation(log, parsed[0]);
    assert.equal(log.list.length, 1);
    assert.equal(log.list[0].role, role);
    assert.ok(log.list[0].text.endsWith(note));
    assert.ok(log.list[0].text.length > note.length && log.list[0].text.length < 20_000);
  }
  const responseAssistant = feedChunks({
    timestamp: at, type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '回复 ' + 'G'.repeat(1_100_000) }] },
  });
  assert.equal(responseAssistant.length, 1);
  assert.ok(responseAssistant[0].payload.content[0].text.endsWith(note));
  const skippedCodex = feedChunks({ type: 'response_item', payload: { type: 'function_call_output', output: 'H'.repeat(1_200_000) } });
  assert.deepEqual(skippedCodex, []);
});

test('Codex oversized user images past 64 KiB and generated pictures with huge revisedPrompt survive', () => {
  const at = '2026-10-30T08:00:00.000Z';
  const feedChunks = record => {
    const bytes = Buffer.from(JSON.stringify(record) + '\n'), reader = { buffer: Buffer.alloc(0) }, out = [];
    for (let offset = 0; offset < bytes.length; offset += 65_536) {
      readTranscriptChunk(reader, bytes.subarray(offset, offset + 65_536), value => out.push(value));
    }
    return out;
  };
  for (const size of [1_200_000, IMAGE_LIMIT + 1]) {
    const url = 'data:image/png;base64,' + 'A'.repeat(size);
    const lateRole = {
      type: 'response_item', timestamp: at,
      payload: {
        type: 'message', padding: 'P'.repeat(70_000), role: 'user',
        content: [{ type: 'input_text', text: 'Look at this screenshot' }, { type: 'input_image', image_url: url }],
      },
    };
    assert.ok(Buffer.from(JSON.stringify(lateRole)).indexOf('"role":"user"') > 65_536);
    const parsed = feedChunks(lateRole);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].payload.role, 'user');
    assert.equal(parsed[0].payload.content[0].text, 'Look at this screenshot');
    assert.deepEqual(parsed[0].payload.content[1].image_url, size > IMAGE_LIMIT ? IMAGE_OMITTED : url);
  }
  const bigPrompt = '一只柯基 "小狗" ' + 'R'.repeat(1_100_000);
  const generated = {
    timestamp: at, type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'imageGeneration', id: 'img-1', status: 'completed',
        revisedPrompt: bigPrompt, savedPath: 'C:\\tmp\\gen.png', result: 'A'.repeat(1_200_000),
      },
    },
  };
  const parsedGen = feedChunks(generated);
  assert.equal(parsedGen.length, 1);
  assert.equal(parsedGen[0].payload.item.savedPath, 'C:\\tmp\\gen.png');
  assert.equal(parsedGen[0].payload.item.id, 'img-1');
  assert.ok(parsedGen[0].payload.item.revisedPrompt.startsWith('一只柯基 "小狗" '));
  assert.ok(parsedGen[0].payload.item.revisedPrompt.length < bigPrompt.length);
  assert.equal('result' in parsedGen[0].payload.item, false);
});

const NOTE = '\n（内容过大，其余部分已省略）';
const picture = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
function feed(record, Line) {
  const bytes = Buffer.from((typeof record === 'string' ? record : JSON.stringify(record)) + '\n'), reader = { buffer: Buffer.alloc(0) }, out = [];
  for (let offset = 0; offset < bytes.length; offset += 65_536) {
    readTranscriptChunk(reader, bytes.subarray(offset, offset + 65_536), value => out.push(value), Line);
  }
  return out;
}

// Work is counted, not timed: the bytes Buffer searches and copies, which a rescan per escape multiplies.
function bytesWorked(run) {
  const { concat } = Buffer, { indexOf } = Buffer.prototype;
  let bytes = 0;
  Buffer.concat = (list, length) => { const out = concat(list, length); bytes += out.length; return out; };
  Buffer.prototype.indexOf = function (...args) { bytes += this.length; return indexOf.apply(this, args); };
  try { return [run(), bytes]; } finally { Buffer.concat = concat; Buffer.prototype.indexOf = indexOf; }
}

test('escape-heavy oversized records are read in linear time', () => {
  const emoji = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: '@' } }).replace('"@"', `"${'\\uD83D\\uDE00'.repeat(400_000)}"`);
  const cases = [
    [{ type: 'assistant', message: { content: [{ type: 'text', text: '\\'.repeat(2_400_000) }] } }, ClaudeImageLine, '\\', r => r.message.content[0].text],
    [{ type: 'user', message: { content: '\n'.repeat(1_100_000) + 'x' } }, ClaudeImageLine, '\n', r => r.message.content],
    [emoji, undefined, '😀', r => r.payload.message],
  ];
  for (const [record, Line, unit, textOf] of cases) {
    const [read, bytes] = bytesWorked(() => feed(record, Line)), size = Buffer.byteLength(typeof record === 'string' ? record : JSON.stringify(record));
    assert.ok(bytes < 32 * size, `${unit} worked ${bytes} bytes for ${size}`);
    const text = textOf(read[0]);
    assert.ok(text.startsWith(unit.repeat(1000)) && text.endsWith(NOTE));
    assert.ok(Buffer.byteLength(text) <= 16 * 1024 + Buffer.byteLength(NOTE));
  }
});

test('only a complete picture source is a picture, whatever the order of its keys', () => {
  const pdf = { source: { data: 'P'.repeat(IMAGE_LIMIT + 100), media_type: 'application/pdf', type: 'base64' }, type: 'document' };
  const untyped = { type: 'image', source: { data: 'Z'.repeat(1_200_000) } };
  const meta = { type: 'assistant', meta: { source: { data: 'M'.repeat(1_200_000) } }, message: { content: [{ type: 'text', text: 'reply' }] } };
  for (const record of [{ type: 'user', message: { content: [pdf, untyped, { type: 'text', text: 'read' }] } }, meta]) {
    assert.deepEqual(feed(record, ClaudeImageLine), [record]);
  }
  const [long] = feed({ ...meta, message: { content: [{ type: 'text', text: 'T'.repeat(1_500_000) }] } }, ClaudeImageLine);
  assert.equal(long.meta.source.data, meta.meta.source.data);
  assert.ok(long.message.content[0].text.endsWith(NOTE));
  const late = { content: [{ source: { data: 'A'.repeat(IMAGE_LIMIT + 1), media_type: 'image/png', type: 'base64' }, type: 'image' }] };
  assert.deepEqual(feed({ message: late, type: 'user' }, ClaudeImageLine)[0].message.content[0].source.data, IMAGE_OMITTED);
});

test('a data URL outside a picture block stays whole and keeps its Codex message', () => {
  for (const size of [100, IMAGE_LIMIT + 10]) {
    const url = 'data:image/png;base64,' + 'A'.repeat(size);
    const [reply] = feed({ type: 'event_msg', payload: { type: 'agent_message', meta: { url }, message: 'M'.repeat(1_200_000) } });
    assert.equal(reply.payload.meta.url, url);
    assert.ok(reply.payload.message.endsWith(NOTE));
  }
});

test('result and revisedPrompt of an item that is not a generated picture stay whole', () => {
  const agent = { type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'AgentMessage', id: 'a1', result: 'R'.repeat(1_200_000), revisedPrompt: 'P'.repeat(20_000), content: [{ type: 'text', text: 'done' }],
  } } };
  assert.deepEqual(feed(agent), [agent]);
});

test('a block with a text key before a non-text type is not message text', () => {
  const claude = { type: 'assistant', message: { content: [{ text: 'N'.repeat(1_200_000), type: 'note' }, { type: 'text', text: 'short reply' }] } };
  const codex = { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [
    { text: 'N'.repeat(1_200_000), type: 'reasoning' }, { type: 'output_text', text: 'short reply' },
  ] } };
  assert.deepEqual(feed(claude, ClaudeImageLine), [claude]);
  assert.deepEqual(feed(codex), [codex]);
});

test('a record with an oversized picture and 1.5 MB of text omits the picture and cuts the text', () => {
  const text = '开头 ' + 'T'.repeat(1_500_000), url = 'data:image/png;base64,' + 'A'.repeat(IMAGE_LIMIT + 10);
  const [claude] = feed({ type: 'user', message: { content: [{ type: 'text', text }, picture('A'.repeat(IMAGE_LIMIT + 10))] } }, ClaudeImageLine);
  const [codex] = feed({ type: 'response_item', payload: { type: 'message', role: 'user', content: [
    { type: 'input_text', text }, { type: 'input_image', image_url: url },
  ] } });
  assert.deepEqual(claude.message.content[1].source.data, IMAGE_OMITTED);
  assert.deepEqual(codex.payload.content[1].image_url, IMAGE_OMITTED);
  for (const cut of [claude.message.content[0].text, codex.payload.content[0].text]) assert.ok(cut.startsWith('开头 TTT') && cut.endsWith(NOTE));

  const huge = Buffer.from(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'look' }, picture('A'.repeat(17 << 20))] } }));
  const line = new ClaudeImageLine(Buffer.alloc(0));
  for (let offset = 0; offset < huge.length; offset += 1 << 20) {
    line.add(huge.subarray(offset, offset + (1 << 20)));
    assert.ok(line.size <= (16 << 20) + (64 << 10));
  }
  assert.deepEqual(line.record().message.content, [{ type: 'text', text: 'look' }, picture(IMAGE_OMITTED)]);
});

const MiB = 1 << 20;
function readBeforeNext(text, Line) {
  const next = { type: 'assistant', uuid: 'next', message: { content: [{ type: 'text', text: 'after' }] } };
  const out = feed(`${text}\n${JSON.stringify(next)}`, Line);
  assert.deepEqual(out.at(-1), next);
  return out.slice(0, -1);
}

test('records over the 16 MiB limit are bounded without throwing and the next line is still read', () => {
  const text = 'T'.repeat(20 << 10), prompt = 'P'.repeat(50 << 10), uuid = 'U'.repeat(200);
  const [image] = readBeforeNext(JSON.stringify({ type: 'user', message: { content: [picture('A'.repeat(16 * MiB - 1000)), { type: 'text', text }] } }), ClaudeImageLine);
  assert.deepEqual(image.message.content, [picture(IMAGE_OMITTED), { type: 'text', text }]);
  const [long] = readBeforeNext(JSON.stringify({ type: 'user', message: { content: 'T'.repeat(16 * MiB - 100) }, uuid }), ClaudeImageLine);
  assert.ok(long.message.content.endsWith(NOTE)); assert.equal(long.uuid, uuid);
  const item = { type: 'imageGeneration', result: 'A'.repeat(16 * MiB - 1000), revisedPrompt: prompt, savedPath: 'gen.png' };
  const [made] = readBeforeNext(JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item } }));
  assert.equal(made.payload.item.revisedPrompt, prompt);
  const list = Array(Math.floor(15.5 * MiB / 1028)).fill('S'.repeat(1025));
  assert.deepEqual(readBeforeNext(JSON.stringify({ type: 'user', message: { content: 'x' }, list }), ClaudeImageLine)[0].list, list);
  assert.deepEqual(readBeforeNext(`{"${'K'.repeat(17 * MiB)}":1}`, ClaudeImageLine), []);
});

test('a record cut at any byte or full of stray syntax never throws', () => {
  const record = { type: 'user', uuid: '\u0000"q"\\', message: { content: [
    { type: 'text', text: 'é😀\uD800\\"' + 'x'.repeat(1100) }, { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(1100) },
  ] } };
  const bytes = Buffer.from(JSON.stringify(record));
  for (const Line of [ClaudeImageLine, OversizedLine]) {
    for (let end = 0; end <= bytes.length; end++) assert.doesNotThrow(() => new Line(bytes.subarray(0, end)).record());
  }
  for (const text of ['"', '\\', '}]]', '[{"a":"\\', `{"type":"user","message":{"content":"\\uZZ${'x'.repeat(2000)}"}}`]) {
    assert.equal(new ClaudeImageLine(Buffer.from(text)).record(), null);
  }
});

test('a picture past the record limit gives up its room, so the smaller fields after it stay whole', () => {
  const text = 'T'.repeat(100 << 10), meta = 'M'.repeat(120 << 10);
  const [read] = feed({ type: 'user', message: { content: [picture('A'.repeat(16 * MiB - 3)), { type: 'text', text }, { type: 'text', text: 'hello' }] }, meta }, ClaudeImageLine);
  assert.deepEqual(read.message.content, [picture(IMAGE_OMITTED), { type: 'text', text }, { type: 'text', text: 'hello' }]);
  assert.equal(read.meta, meta);
});

test('a data URL with escaped characters is still a picture', () => {
  for (const start of ['data:image\\/png;base64,', '\\u0064ata:image/png;base64,']) for (const size of [IMAGE_LIMIT + 10, 17 * MiB]) {
    const line = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'look', images: ['@'] } }).replace('"@"', `"${start}${'A'.repeat(size)}"`);
    assert.deepEqual(feed(line)[0].payload, { type: 'user_message', message: 'look', images: [IMAGE_OMITTED] });
  }
});

test('record strings shaped like a waiting string keep their own value', () => {
  const probe = new ClaudeImageLine(Buffer.from(JSON.stringify({ x: 'L'.repeat(2000) })));
  const mark = JSON.parse(Buffer.concat(probe.parts).toString()).x;
  const record = { type: 'assistant', meta: mark, list: ['L'.repeat(2000), mark], message: { content: [{ type: 'text', text: mark }] } };
  assert.deepEqual(new ClaudeImageLine(Buffer.from(JSON.stringify(record))).record(), record);
});
