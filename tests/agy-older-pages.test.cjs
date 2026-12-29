'use strict';
// The older part of a long Antigravity conversation, read as the window reads it: the router's snapshot, then page after page to the first message.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable, Writable } = require('node:stream');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createPlaces, createOlderPages, readSaved } = require('../electron/features/agy-acp/older-pages.cjs');
const { nativePolicy } = require('../electron/features/agy-acp/adapter.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { temporary, recordEvents } = require('./helpers/agy-runtime.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387', START = Date.parse('2026-12-01T08:00:00Z');
const LOST = '（这里有内容的保存记录缺失或已损坏，无法显示）', EARLIER = '（更早的消息没有读取；完整内容仍保存在服务器的对话记录里）';
const PICTURE = { type: 'image', mimeType: 'image/png', data: 'AQID' };
const text = value => ({ type: 'text', text: value });

// One turn as ACP tells it and as agy's log keeps it. `steps`: how many commands run before the reply.
let calls = 0;
function turnOf({ ask, reply, steps = 1, picture = false }, at) {
  const ids = Array.from({ length: steps }, () => `call_${++calls}`), created_at = new Date(at).toISOString();
  const command = index => `echo ${reply} ${index}`, step_index = at;
  return {
    asked: [...(ask ? [text(ask)] : []), ...(picture ? [PICTURE] : [])].map(content => ({ sessionUpdate: 'user_message_chunk', content })),
    told: [...ids.flatMap((toolCallId, index) => [
      { sessionUpdate: 'tool_call', toolCallId, name: 'run_command', rawInput: { CommandLine: command(index) }, status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: `out ${index}` },
    ]), ...(reply ? [reply.slice(0, 3), reply.slice(3)] : []).map(piece => ({ sessionUpdate: 'agent_message_chunk', content: text(piece) }))],
    rows: [{ type: 'USER_INPUT', created_at, content: `<USER_REQUEST>\n${ask}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>` },
      ...(steps ? [{ type: 'PLANNER_RESPONSE', created_at, step_index, tool_calls: ids.map((_, index) => ({ name: 'run_command', args: { CommandLine: JSON.stringify(command(index)) } })) }] : []),
      ...ids.map((_, index) => ({ type: 'GENERIC', created_at, step_index: step_index + 1 + index, status: 'DONE', content: `out ${index}` })),
      ...(reply ? [{ type: 'PLANNER_RESPONSE', created_at, content: reply }] : [])],
    shown: [ask, ...ids.map((_, index) => command(index)), ...(reply ? [reply] : [])],
  };
}
const talk = (count, change = () => ({})) => Array.from({ length: count }, (_, index) => ({ ask: `question ${index}`, reply: `answer ${index}`, ...change(index) }));

// A window on a scripted agy. `before`: the turns of a conversation that is reopened; `log`: its saved rows changed first.
async function open(t, { before, log = rows => rows, prompts = [] } = {}) {
  const dir = await temporary(t), folder = path.join(dir, 'antigravity-cli', 'brain', SESSION, '.system_generated', 'logs'), file = path.join(folder, 'transcript_full.jsonl');
  fs.mkdirSync(folder, { recursive: true });
  const past = (before ?? []).map((turn, index) => turnOf(turn, START + index * 60000));
  const save = rows => fs.appendFileSync(file, rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row)) + '\n').join(''));
  if (before) save(log(past.flatMap(({ rows }) => rows)));
  const child = Object.assign(new EventEmitter(), { pid: 1000, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
  const say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const update = value => say({ method: 'session/update', params: { sessionId: SESSION, update: value } });
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const { id, method } of bytes.toString().trim().split('\n').map(JSON.parse)) {
      if (method === 'initialize') say({ id, result: { protocolVersion: 1 } });
      else if (method === 'session/new') say({ id, result: { sessionId: SESSION, configOptions: [] } });
      else if (method === 'session/load') {
        for (const { asked, told } of past) [...asked, ...told].forEach(update);
        say({ id, result: { configOptions: [] } });
      } else if (method === 'session/prompt') {
        const turn = prompts.shift();
        if (turn.refused) { say({ id, error: { code: -32603, message: 'refused' } }); continue; }
        const { told, rows } = turnOf(turn, START + 1e9 + prompts.length);
        save(rows);
        told.forEach(update);
        say({ id, result: { stopReason: 'end_turn', usage: { outputTokens: 3 } } });
      }
    }
    done();
  } });
  const events = recordEvents(), agy = createAgyRuntime({ resolveExecutable: () => 'agy', spawnProcess: () => child, stopChild: async () => {} });
  const router = createRouter({ agy, claude: {}, settings: { get: () => ({}) }, emit: events.emit, resolveSpec: terminalId => ({ terminalId, owner: 'gui', agent: 'agy',
    projectId: 'project', cwd: dir, geminiDir: dir, permissions: 'full', providerSessionId: before ? SESSION : null }) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('pane', { agent: 'agy', ...(before && { resume: true }) });
  let sent = 0;
  const send = async (words, images) => {
    const end = events.wait(event => event.type === 'turn.completed');
    await router.send('pane', runtimeSessionId, { clientMessageId: `m${++sent}`, text: words, ...(images && { images }) }, 'owner');
    await end;
  };
  const pages = async (cursor, limit = 20) => {
    const found = [];
    for (let asks = 0; cursor; asks++) {
      assert.ok(asks < 1000, 'the pages end');
      const page = await router.historyPage('pane', runtimeSessionId, { cursor, limit });
      found.unshift(...page.events);
      cursor = page.historyCursor;
    }
    return found;
  };
  return { file, router, events, send, pages, snapshot: () => router.snapshot('pane') };
}
const items = events => events.filter(event => event.type === 'item.upsert' && event.payload.kind !== 'reasoning-summary');
const wordsOf = ({ payload: { content } }) => content.command ?? content.text;
const everything = async pane => { const now = pane.snapshot(); return [...items(await pane.pages(now.historyCursor)), ...items(now.events)]; };
const shownBy = turns => turns.flatMap(turn => turnOf(turn, START).shown);
function whole(found, turns) {
  assert.deepEqual(found.map(wordsOf), shownBy(turns));
  assert.equal(new Set(found.map(({ itemId }) => itemId)).size, found.length, 'no item comes twice');
}

test('a reopened conversation past the limit is read back to its first message, and opening it reads none of the older part', { timeout: 30000 }, async t => {
  const turns = talk(500, index => ({ ...(index % 7 === 3 && { ask: 'go on' }), ...(index === 5 && { ask: '', picture: true }), ...(index === 6 && { picture: true }) }));
  const reads = t.mock.method(fs, 'createReadStream', fs.createReadStream);
  const pane = await open(t, { before: turns }), full = () => reads.mock.calls.filter(({ arguments: [file] }) => file === pane.file).length;
  const opening = full(), told = pane.events.all.length;
  const found = await everything(pane);
  whole(found, turns);
  assert.equal(full(), opening + 1, 'the pages share one read');
  assert.deepEqual([found[0].occurredAtMs, found[3].occurredAtMs], [START, START + 60000]);
  const pictured = found.filter(event => event.payload.content.imagesOmitted);
  assert.deepEqual(pictured.map(event => event.payload.content), [{ text: '', images: [], imagesOmitted: true }, { text: 'question 6', images: [], imagesOmitted: true }]);
  assert.deepEqual(found[1].payload, { kind: 'command', status: 'completed', content: { ...found[1].payload.content, tool: 'run_command', output: 'out 0', command: 'echo answer 0 0' } });
  assert.ok(found.every(event => event.replay));
  assert.equal(pane.events.all.length, told, 'older messages are no news');
});

test('a long live session keeps its older part, across a message agy refused, equal messages and one very long turn', { timeout: 30000 }, async t => {
  const turns = [...talk(150), { refused: true, ask: 'go on', steps: 0 }, { ask: 'go on', reply: 'first' }, { ask: 'go on', reply: 'long', steps: 1300 }, { ask: 'after', reply: 'done' }];
  const pane = await open(t, { prompts: turns.map(turn => ({ ...turn })) });
  let early;
  for (const [index, { ask }] of turns.entries()) {
    await pane.send(ask, index === 2 ? ['data:image/png;base64,AQID'] : undefined);
    if (index === 40) early = pane.snapshot(); // The tail alone: its cursor leads to what the stream still holds.
  }
  const kept = turns.filter(turn => !turn.refused), found = await everything(pane);
  whole(found, kept);
  assert.equal(found.find(event => wordsOf(event) === 'question 2').payload.content.imagesOmitted, true);
  // A window that opened before anything was dropped has these messages under the names it was told live.
  const again = items(await pane.pages(early.historyCursor)), live = new Map(items(early.events).map(event => [event.itemId, event]));
  for (const event of items(pane.events.all)) if (event.sequence > early.lastSequence) live.set(event.itemId, event);
  whole([...again.filter(event => !live.has(event.itemId)), ...live.values()], turns);
});

test('a conversation reopened and carried on has no gap where the two parts meet', { timeout: 30000 }, async t => {
  const before = talk(300), later = talk(200, index => ({ ask: `new ${index}`, reply: `said ${index}`, steps: 3 }));
  const pane = await open(t, { before, prompts: later.map(turn => ({ ...turn })) });
  for (const { ask } of later) await pane.send(ask);
  whole(await everything(pane), [...before, ...later]);
});

test('a deleted log says that the older part is missing, and a damaged one gives everything else', { timeout: 30000 }, async t => {
  const turns = talk(500), pane = await open(t, { before: turns }), { events, historyCursor } = pane.snapshot();
  await fs.promises.rm(pane.file);
  const left = [...await pane.pages(historyCursor), ...items(events)].map(wordsOf);
  assert.deepEqual(left, [LOST, ...shownBy(turns).slice(1 - left.length)]);
  // Row 41 is the question of turn 10 and row 47 the reply of turn 11; the last row is one agy is still writing.
  const damaged = await open(t, { before: turns, log: rows => [...rows.map((row, index) => index === 40 || index === 47 ? JSON.stringify(row).slice(0, 30) : row), '{"type":"PLAN'] });
  const words = (await everything(damaged)).map(wordsOf), expected = shownBy(turns);
  expected.splice(expected.indexOf('question 10'), 1, LOST);
  expected.splice(expected.indexOf('answer 11'), 1, LOST);
  assert.deepEqual(words, expected);
  const cut = await open(t, { before: turns, log: rows => rows.slice(400) });
  assert.deepEqual((await everything(cut)).map(wordsOf), [LOST, ...shownBy(turns).slice(300)]);
});

test('a conversation that fits whole offers nothing older, reopened or live', async t => {
  const reopened = await open(t, { before: talk(5) }), live = await open(t, { prompts: talk(5) });
  for (const { ask } of talk(5)) await live.send(ask);
  for (const pane of [reopened, live]) {
    assert.deepEqual([pane.snapshot().hasEarlier, pane.snapshot().historyCursor], [false, null]);
    whole(await everything(pane), talk(5));
  }
});

test('over SSH the older part is what the server sent of the log, and what came before it is told as left out', async () => {
  const rows = talk(6).flatMap((turn, index) => turnOf(turn, START + index * 60000).rows).map(row => JSON.stringify(row));
  const sent = ['of a row"}', ...rows.slice(8)].join('\n') + '\n', channel = { request: async () => ({ data: Buffer.from(sent).toString('base64'), tail: true }) };
  const { serverTranscript } = nativePolicy.ownerContext({ child: { channel } }, { notes: { startup: () => ({}) } }), places = createPlaces();
  for (const [index, turn] of talk(6).entries()) for (const [step, words] of turnOf(turn, START).shown.entries())
    places.heard(`${index}.${step}`, { kind: ['user-message', 'command', 'agent-message'][step], content: step === 1 ? { tool: 'run_command' } : { text: words } });
  const pages = createOlderPages(() => serverTranscript(SESSION, readSaved), places);
  const { events, nextCursor } = await pages.page({ cursor: pages.cursor({ evicted: true, items: [{ itemId: 'unknown' }, { itemId: '4.0' }] }) });
  pages.clear();
  assert.deepEqual([events.map(({ payload: { content } }) => content.command ?? content.text), nextCursor], [[EARLIER, ...shownBy(talk(4)).slice(6)], null]);
  assert.equal(events.at(-1).itemId, '3.2');
  const none = createOlderPages(async () => null, places);
  assert.equal((await none.page({ cursor: 'held:4.0' })).events[0].payload.content.text, LOST);
  none.clear();
  assert.deepEqual((await readSaved(Readable.from(['null\n', '{"type":"USER_INPUT"}\n']), false)).items.map(({ kind, text: words }) => [kind, words]), [['lost', undefined], ['user-message', '']]);
});
