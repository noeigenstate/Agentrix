const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { createSecretCleaner } = require('../electron/features/claude-sdk/session.cjs');
const { clean, claudeText } = require('../electron/conversation-record.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');

const LINE = '\n（内容过大，其余部分已省略）', MESSAGE = 262144 - LINE.length;
const long = length => 'a'.repeat(length - 7) + 'THE-END';

function feed(clean, capture) {
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, ...extra }), clean, capture);
  let count = 0;
  const say = (type, content, extra) => {
    normalize({ type, uuid: `m${++count}`, message: { id: `m${count}`, content }, ...extra });
    return events.at(-1).payload.content;
  };
  const part = event => normalize({ type: 'stream_event', event });
  function stream(id, pieces) {
    part({ type: 'message_start', message: { id } });
    part({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    for (const text of pieces) part({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    part({ type: 'content_block_stop', index: 0 });
  }
  const streamed = () => events.filter(event => event.type === 'item.delta').map(event => event.payload.text).join('');
  const finals = () => events.filter(event => event.type === 'item.upsert').map(event => [event.itemId, event.payload.content.text]);
  return { events, normalize, say, stream, streamed, finals };
}
const pieces = text => text.match(/[^]{1,50000}/g);
const same = (actual, expected, message) => assert.ok(actual === expected, `${message}: ${actual?.length} characters, not ${expected.length}`);

test('a message and an answer are whole up to 262,144 characters, live and reopened; a longer one ends with the line', () => {
  for (const isReplay of [false, true]) {
    for (const type of ['user', 'assistant']) {
      const said = text => feed().say(type, [{ type: 'text', text }], { isReplay }).text, name = `${type}, reopened ${isReplay}`;
      same(said(long(MESSAGE)), long(MESSAGE), name);
      same(said(long(MESSAGE + 1)), long(MESSAGE + 1).slice(0, MESSAGE) + LINE, `${name}, one more`);
    }
  }
});

test('a streamed answer is matched to its block at every length, and its line comes once', () => {
  for (const capture of [undefined, () => {}]) {
    for (const length of [100000, MESSAGE, MESSAGE + 1, MESSAGE + 120000]) {
      const f = feed(undefined, capture), body = long(length);
      f.stream('s', pieces(body));
      f.normalize({ type: 'assistant', uuid: 'final', message: { id: 's', content: [{ type: 'text', text: body }] } });
      const shown = length > MESSAGE ? body.slice(0, MESSAGE) + LINE : body;
      same(f.streamed(), shown, `streamed ${length}`);
      assert.deepEqual(f.finals().map(([id]) => id), ['s:0'], 'one item, not two');
      same(f.finals()[0][1], shown, `final ${length}`);
    }
  }
});

test('a secret across the cut leaves no half of itself or of its mark', () => {
  const secret = 'sk-ant-fake-long-message-0123456789', body = 'a'.repeat(MESSAGE - 4) + secret + 'z'.repeat(100);
  const f = feed(createSecretCleaner(new Set([secret]))), shown = 'a'.repeat(MESSAGE - 4) + LINE;
  same(f.say('user', body, { isReplay: true }).text, shown, 'message');
  f.stream('s', [body.slice(0, MESSAGE + 6), body.slice(MESSAGE + 6)]);
  same(f.streamed(), shown, 'streamed');
  f.normalize({ type: 'assistant', uuid: 'final', message: { id: 's', content: [{ type: 'text', text: body }] } });
  same(f.finals().at(-1)[1], shown, 'answer');
  assert.equal(f.finals().at(-1)[0], 's:0');
});

test('a tool output keeps its limit and says where it is cut', () => {
  const output = content => {
    const f = feed();
    f.say('assistant', [{ type: 'tool_use', id: 't', name: 'Read', input: {} }]);
    return f.say('user', [{ type: 'tool_result', tool_use_id: 't', content }]).output;
  };
  same(output(long(60000)), long(60000), 'at the limit');
  const cut = long(60001).slice(0, 60000) + LINE;
  same(output(long(60001)), cut, 'words');
  same(output([{ type: 'text', text: long(60001) }]), cut, 'blocks');
  same(output({ value: long(60001) }), JSON.stringify({ value: long(60001) }).slice(0, 60000) + LINE, 'data');
  same(feed().say('system', '', { subtype: 'local_command_output', content: long(60001) }).text, cut, 'a command of the CLI');
});

test('the stream holds long messages within its 4 MB, the newest whole', () => {
  const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {});
  const normalize = createNormalizer((type, payload, extra) => stream.publish(type, payload, extra));
  const body = '正'.repeat(MESSAGE);
  for (let i = 0; i < 6; i++) normalize({ type: 'assistant', uuid: `u${i}`, message: { id: `m${i}`, content: [{ type: 'text', text: body }] } });
  const { events } = stream.snapshot();
  assert.deepEqual(events.map(event => event.itemId), ['m1:0', 'm2:0', 'm3:0', 'm4:0', 'm5:0']);
  assert.ok(events.every(event => event.payload.content.text === body));
  assert.ok(Buffer.byteLength(JSON.stringify(events)) <= 4 * 1024 * 1024);
});

test('terminal history keeps its own limit, with no line', () => {
  const content = long(60001), kept = content.slice(0, 60000);
  same(clean(content), kept, 'clean');
  for (const type of ['user', 'assistant']) same(claudeText({ type, message: { content } }), kept, type);
});
