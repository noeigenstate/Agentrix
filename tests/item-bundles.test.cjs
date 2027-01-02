const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createItemBundles } = require('../electron/features/native-session/item-bundles.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');

const piece = (text, itemId = 'a', more = {}) => ({ type: 'item.delta', itemId, turnId: 'turn', replay: false, payload: { channel: 'text', index: 0, text }, ...more });
const told = events => events.map(({ type, itemId, payload }) => type === 'item.delta' ? `${itemId}:${payload.text}` : payload.state || type);

test('the pieces of one item travel once a second as one, in order, and no later piece puts that second off', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [], { emit } = createItemBundles(event => sent.push(event));
  for (let at = 0; at < 2000; at += 40) { emit({ ...piece(at + ' '), sequence: at }); t.mock.timers.tick(40); }
  assert.deepEqual(sent.map(event => event.sequence), [0, 1000]);
  assert.equal(sent.map(event => event.payload.text).join(''), Array.from({ length: 50 }, (_, n) => n * 40 + ' ').join(''));
});

test('a piece of another item, channel, part or turn, a replayed one and a full bundle never join', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [], { emit, flush } = createItemBundles(event => sent.push(event));
  const long = 'x'.repeat(262143);
  const given = [piece('1'), piece('2', 'b'), piece('3', 'b', { payload: { channel: 'output', text: '3' } }), piece('4', 'b', { payload: { channel: 'output', text: '4', index: 1 } }),
    piece('5', 'b', { turnId: 'next' }), piece('6', 'b', { turnId: 'next', replay: true }), piece(long), piece('78')];
  for (const event of given) emit(event);
  flush();
  assert.deepEqual(sent, given);
});

test('text the helper cannot take yet stays held, in order, and the timer raises nothing in the main process', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = []; let full = true;
  const { emit } = createItemBundles(event => { if (full) throw new Error('control_frame_limit'); sent.push(event); });
  emit(piece('one '));
  t.mock.timers.tick(1000);
  assert.throws(() => emit({ type: 'usage.updated', payload: {} }), /control_frame_limit/);
  full = false;
  emit(piece('two'));
  t.mock.timers.tick(1000);
  assert.deepEqual(told(sent), ['a:one two']);
});

async function worker() {
  let handler, control, emit;
  const prompted = Promise.withResolvers(), closing = Promise.withResolvers(), closed = Promise.withResolvers();
  const events = [], state = value => emit({ type: 'session.state', payload: { state: value } });
  const claude = { apiState: () => ({ status: 'ready' }), route: () => ({ billing: 'subscription' }), create(_spec, publish) {
    emit = publish;
    return { start() { state('idle'); }, send() { emit({ type: 'turn.started', payload: {} }); state('running'); prompted.resolve(); return { status: 'queued' }; },
      close() { closing.resolve(); return closed.promise; } };
  } };
  registerClaudeWorker({ control: { onRequest(_name, value) { handler = value; } }, claude, env: () => ({ PATH: '' }) });
  const result = handler({ runId: 'role', projectId: 'p', cwd: '/synthetic' }, { prompt: 'Work' },
    { supportsFinish: true, emit: event => events.push(event), onControl(value) { control = value; return () => {}; } });
  await prompted.promise;
  events.length = 0;
  return { result, state, emit, control: value => control(value), told: () => told(events), closed: async () => { await closing.promise; closed.resolve(); } };
}

test('a role holds its text back until any other event, which comes after it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await worker();
  f.emit(piece('Looking ')); f.emit(piece('now'));
  assert.deepEqual(f.told(), []);
  f.emit({ type: 'item.upsert', itemId: 'tool', payload: {} });
  f.emit(piece('Found it', 'b'));
  f.emit({ type: 'turn.completed', payload: { status: 'completed' } }); f.state('idle');
  assert.deepEqual(f.told(), ['a:Looking now', 'item.upsert', 'b:Found it', 'turn.completed', 'idle']);
  assert.deepEqual(await f.control({ type: 'finish' }), { status: 'delivered' });
  await f.closed(); await f.result;
});

test('a role stopped, left by its helper or whose process dies sends its partial text at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const type of ['stop', 'disconnect']) {
    const f = await worker();
    f.emit(piece('Half a sen'));
    const stopping = f.control({ type });
    assert.deepEqual(f.told(), ['a:Half a sen'], type + ' before the program has closed');
    f.emit(piece('tence'));
    await f.closed(); await stopping; await f.result;
    assert.deepEqual(f.told(), ['a:Half a sen', 'a:tence'], type);
  }
  const f = await worker();
  f.emit(piece('Half a sen')); f.state('failed');
  assert.deepEqual(f.told(), ['a:Half a sen', 'failed']);
  await f.closed();
  assert.equal((await f.result).status, 'failed');
});
