const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');

// A conversation opened again while the agent answers reads as the one that was never closed: every message is there, and each reply keeps its beginning.
const load = rendererLoader({ './feed-parts': {} }, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { applyEvents, emptyModel, fromSnapshot, itemsInOrder } = load('src/features/native-session/native-model.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { commandOf, messageText, planText } = load('src/features/native-session/native-words.ts');

function conversation() {
  const live = [], stream = createEventStream({ agent: 'codex', transport: 'codex-app-server', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => live.push(event), () => 1000);
  const item = (kind, content, status = 'completed', itemId = 'a') => stream.publish('item.upsert', { kind, status, content }, { itemId });
  return { live, stream, item,
    begin(id) { stream.turn(id); stream.publish('turn.started', { origin: 'user', clientMessageId: id }); item('user-message', { text: id, clientMessageId: id }, 'completed', id); },
    say: (channel, text) => stream.publish('item.delta', { channel, text }, { itemId: 'a' }),
    opened: () => fromSnapshot(stream.snapshot({})), whole: () => applyEvents(emptyModel(), live).model };
}

test('opened again during a second turn, the conversation shows the new question and its answer, and the message the ended turn began with', () => {
  const { stream, item, begin, opened } = conversation();
  begin('first'); item('agent-message', { text: 'one' }, 'completed', 'one'); stream.publish('turn.completed', { status: 'completed' });
  assert.equal(opened().opener, 'first');
  begin('second'); item('agent-message', { text: 'two' }, 'in-progress', 'two');
  const model = opened(), shown = ['first', 'one', 'second', 'two'];
  assert.deepEqual([itemsInOrder(model).map(({ id }) => id), nativeEntries(model).map(({ id }) => id), model.opener], [shown, shown, 'second']);
});

for (const [channel, kind, field, read] of [['text', 'agent-message', 'text', messageText], ['plan', 'plan', 'text', planText], ['output', 'command', 'output', item => commandOf(item).output]]) {
  test(`opened again during an answer, the ${channel} channel goes on after its beginning, once, until a whole text replaces it`, () => {
    const { live, item, begin, say, opened, whole } = conversation();
    begin('q');
    if (channel === 'output') item(kind, { command: 'npm test' }, 'running');
    say(channel, '中文 prefix ');
    let model = opened();
    const next = () => { model = applyEvents(model, live).model; return [model, whole(), opened()].map(({ items }) => read(items.a)); };
    assert.deepEqual(next(), Array(3).fill('中文 prefix '), 'the pieces the snapshot holds are not told again');
    say(channel, 'middle '); say(channel, 'tail');
    assert.deepEqual(next(), Array(3).fill('中文 prefix middle tail'));
    item(kind, { note: 'no words' }, 'running'); say(channel, '!');
    assert.deepEqual(next(), Array(3).fill('中文 prefix middle tail!'), 'an update without words keeps what was written');
    item(kind, { [field]: 'whole' }, 'running');
    assert.deepEqual(next(), Array(3).fill('whole'));
    say(channel, ' and on');
    assert.deepEqual(next(), Array(3).fill('whole and on'));
    item(kind, { [field]: 'final' });
    assert.deepEqual(next(), Array(3).fill('final'));
  });
}

test('a stream dropped before the conversation was opened again stays dropped when a late piece comes', () => {
  const { live, item, begin, say, opened } = conversation();
  begin('q'); say('text', 'half'); item('agent-message', { text: '', discarded: true }, 'interrupted');
  const model = opened();
  say('text', 'late');
  assert.deepEqual(nativeEntries(applyEvents(model, live).model).map(({ id }) => id), ['q']);
});
