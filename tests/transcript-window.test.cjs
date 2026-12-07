const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { HISTORY_WINDOW, LIVE_READ_LIMIT, transcriptWindow, codexMetadata } = require('../electron/transcript-window.cjs');
const { TranscriptTail } = require('../electron/agent-actions.cjs');
const { records, sessionMeta } = require('../electron/session-files.cjs');

const line = value => JSON.stringify(value) + '\n';
const sizedLine = (n, size) => {
  const empty = line({ n, data: '' });
  return line({ n, data: 'x'.repeat(size - Buffer.byteLength(empty)) });
};
// The seek lands on valid JSON embedded in a cut, invalid line. It must not even be parsed.
const largeFile = (prefix, label = 'tail') => {
  const cut = line({ n: 'cut' }), rows = [];
  let remaining = HISTORY_WINDOW - Buffer.byteLength(cut);
  for (let index = 0; remaining; index++) {
    const size = Math.min(65536, remaining);
    rows.push(sizedLine(`${label}:${index}`, size)); remaining -= size;
  }
  return { text: prefix + 'old partial line ' + cut + rows.join(''), ids: rows.map((_, index) => `${label}:${index}`) };
};

test('the history window uses bytes and preserves files at or below 8 MiB', () => {
  for (const size of [0, 1, HISTORY_WINDOW]) assert.deepEqual(transcriptWindow(size), { offset: 0, skipping: false });
  assert.deepEqual(transcriptWindow(HISTORY_WINDOW + 123), { offset: 123, skipping: true });
});

test('scope recovery reads at most 1 MiB and rejects missing, oversized, malformed and mismatched first records', async () => {
  for (const text of ['', '{broken}\n', line({ type: 'event_msg', payload: { model_provider: 'openai' } }),
    line({ type: 'session_meta', payload: { id: 'other', model_provider: 'openai' } }),
    line({ type: 'session_meta', payload: { id: 'thread', padding: 'x'.repeat(1024 * 1024), model_provider: 'openai' } })]) {
    let requested = 0;
    const file = { async read(buffer, offset, length, position) {
      requested += length; assert.equal(position, 0);
      const source = Buffer.from(text), bytesRead = Math.min(length, source.length);
      source.copy(buffer, offset, 0, bytesRead); return { bytesRead };
    } };
    assert.equal(await codexMetadata(file, 'thread'), null);
    assert.equal(requested, 1024 * 1024);
  }
});

test('session records opt into the same window while sessionMeta still reads the first record', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-record-window-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'rollout.jsonl'), meta = { id: randomUUID(), cwd: folder, source: 'cli' };
  const data = largeFile(line({ type: 'session_meta', payload: meta }));
  await fs.writeFile(file, data.text);
  const seen = [];
  for await (const record of records(file, { historyWindow: true })) seen.push(record.n);
  assert.deepEqual(seen, data.ids);
  assert.deepEqual(await sessionMeta(file), meta);
});
