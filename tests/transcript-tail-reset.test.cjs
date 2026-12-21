const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { TranscriptTail } = require('../electron/transcript-tail.cjs');
const { HISTORY_WINDOW, LIVE_READ_LIMIT, transcriptWindow } = require('../electron/transcript-window.cjs');
const { ClaudeImageLine, OversizedLine } = require('../electron/oversized-record.cjs');
const { records } = require('../electron/session-files.cjs');

const row = value => JSON.stringify(value) + '\n';

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function exactBoundaryFixture() {
  const prefix = row({ n: 'prefix', pad: 'P'.repeat(200) });
  const boundary = row({ n: 'at-exact-boundary', pad: 'B'.repeat(200) });
  const rows = [];
  let remaining = HISTORY_WINDOW - Buffer.byteLength(boundary);
  for (let i = 0; remaining > 0; i++) {
    const empty = row({ n: `tail:${i}`, pad: '' });
    const target = Math.min(65536, remaining);
    const padLen = Math.max(0, target - Buffer.byteLength(empty));
    const entry = row({ n: `tail:${i}`, pad: 'T'.repeat(padLen) });
    if (Buffer.byteLength(entry) <= remaining) {
      rows.push(entry);
      remaining -= Buffer.byteLength(entry);
    } else {
      const exactEmpty = row({ n: `tail:${i}`, p: '' });
      rows.push(row({ n: `tail:${i}`, p: 'T'.repeat(remaining - Buffer.byteLength(exactEmpty)) }));
      remaining = 0;
    }
  }
  return {
    text: prefix + boundary + rows.join(''),
    prefixLen: Buffer.byteLength(prefix),
    expectedIds: ['at-exact-boundary', ...rows.map((_, i) => `tail:${i}`)],
  };
}

test('onReset throw during truncation keeps prior state out of loading and recovers on next read', async t => {
  const dir = await tempDir(t, 'agentrix-tail-reset-');
  const file = path.join(dir, 'session.jsonl');
  const first = row({ n: 1, pad: 'A'.repeat(120) });
  await fs.writeFile(file, first);

  const history = [];
  let loading = false;
  let failReset = false;
  let resets = 0;
  const tail = new TranscriptTail(file, {
    onHistory: ready => { loading = !ready; history.push(ready); },
    onReset: async () => {
      if (failReset) throw new Error('unavailable');
      resets++;
    },
  });

  const seen1 = [];
  assert.equal(await tail.read(r => seen1.push(r.n)), true);
  assert.deepEqual(seen1, [1]);
  assert.equal(loading, false);
  assert.equal(tail.historyPending, false);
  assert.deepEqual(history, [false, true]);
  const savedOffset = tail.offset;
  const savedSize = tail.fileSize;
  const savedIdentity = tail.fileIdentity;

  // Truncate file while onReset throws (e.g. containment validation failure).
  failReset = true;
  await fs.writeFile(file, row({ n: 2 }));
  await assert.rejects(() => tail.read(() => {}), /unavailable/);

  assert.equal(loading, false, 'failed onReset must not leave caller in loading state');
  assert.equal(tail.historyPending, false);
  assert.equal(tail.offset, savedOffset);
  assert.equal(tail.fileSize, savedSize);
  assert.equal(tail.fileIdentity, savedIdentity);
  assert.deepEqual(history, [false, true]);
  assert.equal(resets, 1);

  // Once onReset succeeds again, the pending truncation is still detected and read cleanly.
  failReset = false;
  const seen2 = [];
  assert.equal(await tail.read(r => seen2.push(r.n)), true);
  assert.deepEqual(seen2, [2]);
  assert.equal(loading, false);
  assert.equal(tail.historyPending, false);
  assert.deepEqual(history, [false, true, false, true]);
  assert.equal(resets, 2);
});

test('read returns explicit boolean true while workHistory is still catching up and false when missing', async t => {
  const dir = await tempDir(t, 'agentrix-tail-wh-');
  const missingTail = new TranscriptTail(path.join(dir, 'absent.jsonl'));
  assert.equal(await missingTail.read(() => {}), false);
  assert.equal(missingTail.missing, true);

  const file = path.join(dir, 'large.jsonl');
  const entry = row({ type: 'system', pad: 'x'.repeat(1000) });
  const totalBytes = HISTORY_WINDOW + LIVE_READ_LIMIT + 1.5 * 1024 * 1024;
  const count = Math.ceil(totalBytes / Buffer.byteLength(entry));
  await fs.writeFile(file, entry.repeat(count));

  let workSeen = 0;
  let tailSeen = 0;
  const tail = new TranscriptTail(file, { onWorkRecord: () => { workSeen++; } });

  const ret1 = await tail.read(() => { tailSeen++; });
  assert.equal(ret1, true, 'first read during workHistory catch-up must return boolean true');
  assert.equal(tail.historyPending, true);
  assert.ok(workSeen > 0);
  assert.equal(tailSeen, 0);

  const ret2 = await tail.read(() => { tailSeen++; });
  assert.equal(ret2, true);
  assert.equal(tail.historyPending, false);
  assert.ok(tailSeen > 0);
});

test('same-inode in-place truncate and rewrite to larger or same-header content triggers reset', async t => {
  const dir = await tempDir(t, 'agentrix-tail-rewrite-');
  const file = path.join(dir, 't.jsonl');
  const oldContent = row({ n: 1, pad: 'A'.repeat(200) }) + row({ n: 2, pad: 'B'.repeat(200) });
  await fs.writeFile(file, oldContent);

  let resets = 0;
  const tail = new TranscriptTail(file, { onReset: () => { resets++; } });
  const seen1 = [];
  assert.equal(await tail.read(r => seen1.push(r.n)), true);
  assert.deepEqual(seen1, [1, 2]);
  assert.equal(resets, 1);

  // Normal append must not trigger an extra reset.
  await fs.appendFile(file, row({ n: 3, pad: 'C'.repeat(40) }));
  const appended = [];
  assert.equal(await tail.read(r => appended.push(r.n)), true);
  assert.deepEqual(appended, [3]);
  assert.equal(resets, 1);

  // In-place truncate(0) + larger rewrite preserving inode (434B+ -> larger).
  const stat1 = await fs.stat(file, { bigint: true });
  const newContent = row({ n: 100, pad: 'X'.repeat(180) })
    + row({ n: 101, pad: 'Y'.repeat(180) })
    + row({ n: 102, pad: 'Z'.repeat(180) });
  const fh1 = await fs.open(file, 'r+');
  try {
    await fh1.truncate(0);
    await fh1.write(newContent, 0, 'utf8');
  } finally {
    await fh1.close();
  }
  const stat2 = await fs.stat(file, { bigint: true });
  assert.equal(stat1.dev, stat2.dev);
  assert.equal(stat1.ino, stat2.ino);
  assert.ok(stat2.size > stat1.size);

  const seen2 = [];
  assert.equal(await tail.read(r => seen2.push(r.n)), true);
  assert.equal(resets, 2);
  assert.deepEqual(seen2, [100, 101, 102]);

  // Same >256B first line (e.g. identical header), but rewritten body to larger size on same inode.
  const sharedHeader = row({ type: 'session_meta', pad: 'H'.repeat(300) });
  const bodyA = sharedHeader + row({ n: 201, pad: 'M'.repeat(200) });
  const bodyB = sharedHeader + row({ n: 301, pad: 'N'.repeat(160) }) + row({ n: 302, pad: 'Q'.repeat(160) });
  const fh2 = await fs.open(file, 'r+');
  try {
    await fh2.truncate(0);
    await fh2.write(bodyA, 0, 'utf8');
  } finally {
    await fh2.close();
  }
  const seenA = [];
  assert.equal(await tail.read(r => seenA.push(r.n ?? r.type)), true);
  assert.deepEqual(seenA, ['session_meta', 201]);
  const resetsBeforeBodyB = resets;

  const fh3 = await fs.open(file, 'r+');
  try {
    await fh3.truncate(0);
    await fh3.write(bodyB, 0, 'utf8');
  } finally {
    await fh3.close();
  }
  const seenB = [];
  assert.equal(await tail.read(r => seenB.push(r.n ?? r.type)), true);
  assert.equal(resets, resetsBeforeBodyB + 1);
  assert.deepEqual(seenB, ['session_meta', 301, 302]);
});

test('window starting immediately after a newline keeps the boundary record in TranscriptTail and session records', async t => {
  const dir = await tempDir(t, 'agentrix-tail-boundary-');
  const file = path.join(dir, 'exact.jsonl');
  const fixture = exactBoundaryFixture();
  assert.equal(transcriptWindow(Buffer.byteLength(fixture.text)).offset, fixture.prefixLen);
  assert.equal(fixture.text.charCodeAt(fixture.prefixLen - 1), 10);
  await fs.writeFile(file, fixture.text);

  const workSeen = [];
  const tailSeen = [];
  const tail = new TranscriptTail(file, { onWorkRecord: r => workSeen.push(r.n) });
  assert.equal(await tail.read(r => tailSeen.push(r.n)), true);
  assert.deepEqual(workSeen, ['prefix']);
  assert.equal(tailSeen.length, fixture.expectedIds.length);
  assert.equal(tailSeen[0], 'at-exact-boundary');
  assert.deepEqual(tailSeen, fixture.expectedIds);

  const streamSeen = [];
  for await (const record of records(file, { historyWindow: true })) streamSeen.push(record.n);
  assert.equal(streamSeen.length, fixture.expectedIds.length);
  assert.equal(streamSeen[0], 'at-exact-boundary');
  assert.deepEqual(streamSeen, fixture.expectedIds);

  // When offset-1 is NOT a newline, the cut line at offset is still discarded in both readers.
  const midFile = path.join(dir, 'midline.jsonl');
  const midText = 'partial-prefix ' + fixture.text.slice(fixture.prefixLen);
  await fs.writeFile(midFile, midText);
  const midTailSeen = [];
  assert.equal(await new TranscriptTail(midFile).read(r => midTailSeen.push(r.n)), true);
  assert.deepEqual(midTailSeen, fixture.expectedIds.slice(1));

  const midStreamSeen = [];
  for await (const record of records(midFile, { historyWindow: true })) midStreamSeen.push(record.n);
  assert.deepEqual(midStreamSeen, fixture.expectedIds.slice(1));
});

test('TranscriptTail supports oversizedLine option for Codex image_url records while keeping ClaudeImageLine default', async t => {
  const dir = await tempDir(t, 'agentrix-tail-parser-');
  const file = path.join(dir, 'rollout.jsonl');
  const codexImg = row({
    type: 'response_item',
    timestamp: new Date(1000).toISOString(),
    payload: {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'check image' },
        { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(1_200_000) },
      ],
    },
  });
  await fs.writeFile(file, codexImg);

  const defaultTail = new TranscriptTail(file);
  assert.equal(defaultTail.oversizedLine, ClaudeImageLine);

  const codexTail = new TranscriptTail(file, { oversizedLine: OversizedLine });
  const seen = [];
  assert.equal(await codexTail.read(r => seen.push(r)), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].payload.content[0].text, 'check image');
  assert.equal(seen[0].payload.content[1].type, 'input_image');

  let customConstructed = 0;
  class CustomLine {
    constructor() { customConstructed++; }
    add() {}
    record() { return { custom: true }; }
  }
  const customSeen = [];
  const customTail = new TranscriptTail(file, { oversizedLine: CustomLine });
  assert.equal(await customTail.read(r => customSeen.push(r)), true);
  assert.equal(customConstructed, 1);
  assert.deepEqual(customSeen, [{ custom: true }]);
});
