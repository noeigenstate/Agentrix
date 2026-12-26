// The agent's to-do list beside the working line: what the session model keeps of it, who is told when it changes, and the line with its list.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { applyEvents, emptyModel, fromSnapshot } = require('../src/features/native-session/native-model.ts');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const NOW = 1_000_000;
const event = (sequence, type, payload, extra = {}) => ({ schemaVersion: 1, eventId: `e${sequence}`, sequence, connectionEpoch: 'e', provider: 'codex', transport: 'codex-app-server',
  projectId: 'p', terminalId: 't1', runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: 'turn1', itemId: null,
  receivedAtMs: NOW, occurredAtMs: null, replay: false, type, payload, ...extra });
const list = (...statuses) => ({ explanation: null, steps: statuses.map((status, index) => ({ step: `Step ${index + 1}`, status })) });
const fold = (model, ...events) => applyEvents(model, events).model;

test('the list is the running turn’s: a later one replaces it, and the turn’s end, a stop, the next turn or an empty list takes it away', () => {
  const running = fold(emptyModel(), event(1, 'turn.started', {}), event(2, 'plan.updated', list('in-progress', 'pending')));
  const after = (type, payload) => fold(running, event(3, type, payload)).tasks;
  assert.deepEqual(running.tasks, { round: 'turn1', steps: list('in-progress', 'pending').steps });
  assert.deepEqual(after('plan.updated', list('completed', 'in-progress')).steps.map(step => step.status), ['completed', 'in-progress']);
  for (const [type, payload] of [['turn.completed', { status: 'interrupted' }], ['session.state', { state: 'stopped' }], ['turn.started', {}], ['plan.updated', list()]]) {
    assert.equal(after(type, payload), null, type);
  }
  const odd = [{ step: 'A', status: 'odd' }, { step: ' ' }, null, { status: 'completed' }];
  assert.deepEqual(after('plan.updated', { steps: odd }).steps, [{ step: 'A', status: 'pending' }], 'no words, no step; an unknown state is not begun');
  assert.equal(after('plan.updated', { entries: [] }), null);
  assert.equal(fold(emptyModel(), event(1, 'plan.updated', list('pending'))).tasks, null, 'one that belongs to no running turn is not shown');
});

test('a reload reads the list from the snapshot, and none of a turn that is over', () => {
  const events = [event(1, 'turn.started', {}), event(5, 'plan.updated', list('completed', 'in-progress'))];
  assert.equal(fromSnapshot({ lastSequence: 5, events }).tasks.steps.length, 2);
  assert.equal(fromSnapshot({ lastSequence: 6, events: [...events, event(6, 'turn.completed', { status: 'completed' })] }).tasks, null);
});

// The real store with one running session; told counts what the session's view and the line hear.
async function session(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const frames = new Map(), told = { view: 0, line: 0 };
  let asked = 0, emit, reader = null, sequence = 1, held = { runtimeSessionId: 'rs1', lastSequence: 1, events: [event(1, 'turn.started', {})] };
  stubGlobals(t, { document: { hidden: false }, requestAnimationFrame: run => { frames.set(++asked, run); return asked; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: held }) } } } }, () => store.disposeNativeStore());
  const watch = (name, subscribe, read) => { let last = read(); subscribe(() => { if (read() !== last) { last = read(); told[name]++; } }); };
  const react = { useSyncExternalStore: (subscribe, read) => { if (reader) watch(reader, subscribe, read); return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  store.ensureNativeSession('t1'); await settle();
  reader = 'view'; store.useNativeEntry('t1'); reader = 'line'; store.useNativeTasks('t1'); reader = null;
  return { store, told, frames, tasks: () => store.useNativeTasks('t1'), send: (type, payload, extra) => emit(event(++sequence, type, payload, { receivedAtMs: Date.now(), ...extra })),
    snapshot: value => { held = value; },
    pass: ms => t.mock.timers.tick(ms), draw: async () => { const due = [...frames.values()]; frames.clear(); for (const run of due) run(0); await settle(); } };
}

test('a list that changes alone draws only its line; the conversation hears of it with its next news, with nothing lost', async t => {
  const w = await session(t);
  for (const statuses of [['in-progress', 'pending'], ['completed', 'in-progress'], ['completed', 'completed']]) { w.send('plan.updated', list(...statuses)); await w.draw(); }
  assert.deepEqual([w.told, w.frames.size], [{ view: 0, line: 3 }, 0]);
  w.send('item.delta', { channel: 'text', text: 'hi' }, { itemId: 'a1' }); await w.draw();
  assert.deepEqual([w.told, w.store.useNativeEntry('t1').model.items.a1.deltas.text], [{ view: 1, line: 3 }, 'hi'], 'words draw the conversation and not the line');
  w.send('turn.completed', { status: 'completed' }); await w.draw();
  assert.deepEqual([w.tasks(), w.told.line], [null, 4]);
});

test('a turn that only ticks its list off is not told as silent: the working line hears of it before it would say so', async t => {
  const w = await session(t);
  w.pass(50_000); w.send('plan.updated', list('in-progress')); await w.draw();
  w.pass(9_000); await w.draw(); assert.equal(w.told.view, 0);
  w.pass(1_000); await w.draw(); assert.equal(w.told.view, 1);
  assert.equal(w.store.useNativeEntry('t1').model.round.lastActivityAt, NOW + 50_000);
});

test('a new conversation in the same terminal has none of the old one’s list', async t => {
  const w = await session(t);
  w.send('plan.updated', list('in-progress')); await w.draw(); assert.ok(w.tasks());
  w.snapshot({ runtimeSessionId: 'rs2', lastSequence: 1, events: [event(1, 'session.state', { state: 'idle' }, { runtimeSessionId: 'rs2' })] });
  await w.store.refreshNativeSession('t1');
  assert.equal(w.tasks(), null);
});

// The line over a list the test changes, on real hooks.
let terminals = 0;
function line(t, tasks) {
  const listeners = [], terminalId = `line${++terminals}`, now = { tasks };
  stubGlobals(t, { document: { addEventListener: (type, run) => listeners.push(run), removeEventListener: (type, run) => listeners.splice(listeners.indexOf(run), 1) } });
  const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  const file = 'src/features/native-session/TaskLine.tsx', props = { terminalId, sessionId: 'rs1', children: 'working' };
  const harness = hookHarness(file, { '@phosphor-icons/react': new Proxy({}, { get: (_, name) => name }), './i18n': { t: fill },
    './native-store.ts': { useNativeTasks: () => now.tasks } });
  t.after(() => harness.dispose());
  const tree = () => harness.render('TaskLine', props).result, all = () => elements(tree());
  const find = type => all().find(node => node.type === type);
  return { now, listeners, tree, button: () => find('button'), steps: () => all().filter(node => node.type === 'li').map(node => node.props['data-status']), open: () => !!find('ul'),
    click: () => find('button').props.onClick(),
    // The line mounted once more beside the one drawn: its hooks begin anew.
    remounted: () => elements(harness.load(file).TaskLine(props)).some(node => node.type === 'ul'), key: key => {
      const seen = { stopped: false }; tree().props.onKeyDown({ key, stopPropagation() { seen.stopped = true; }, preventDefault() {} }); return seen.stopped; } };
}
const tasks = (round, ...statuses) => ({ round, steps: list(...statuses).steps });
const words = node => elements(node).flatMap(each => [each.props.children].flat(Infinity)).filter(child => typeof child === 'string' || typeof child === 'number').join('');

test('without a list the working line stands alone; with one it says how many are done and the step in hand, else the next one', t => {
  const w = line(t, null);
  assert.deepEqual([w.button(), words(w.tree())], [undefined, 'working']);
  const said = { '2/5 · Step 3': ['completed', 'completed', 'in-progress', 'pending', 'pending'], '1/2 · 接下来：Step 2': ['completed', 'pending'], '1/1 · 全部完成': ['completed'] };
  for (const [line, statuses] of Object.entries(said)) {
    w.now.tasks = tasks('a', ...statuses);
    assert.equal(w.button().props['aria-label'], `任务清单 ${line}`);
    assert.deepEqual([w.button().type, w.button().props.type, w.button().props['aria-expanded'], w.open()], ['button', 'button', false, false]);
  }
});

test('the button opens the short list and closes it; Esc in it closes only it, a press elsewhere closes it, and Esc without it is left alone', t => {
  const w = line(t, tasks('a', 'completed', 'in-progress', 'pending'));
  assert.equal(w.key('Escape'), false);
  w.click(); assert.deepEqual([w.steps(), w.button().props['aria-expanded']], [['completed', 'in-progress', 'pending'], true]);
  assert.deepEqual([w.key('a'), w.open(), w.key('Escape'), w.open()], [false, true, true, false]);
  w.click(); assert.equal(w.open(), true); w.listeners.forEach(run => run({ target: null }));
  assert.deepEqual([w.open(), w.listeners.length], [false, 0]);
  w.click(); w.click(); assert.equal(w.open(), false);
});

test('an open list stays open as its steps move on and when the line changes places, and closes by itself when all is done or the turn ends', t => {
  const w = line(t, tasks('a', 'in-progress', 'pending'));
  w.click(); w.now.tasks = tasks('a', 'completed', 'in-progress'); assert.equal(w.open(), true);
  assert.equal(w.remounted(), true);
  w.now.tasks = tasks('a', 'completed', 'completed'); assert.deepEqual([w.open(), !!w.button()], [false, true]);
  w.now.tasks = tasks('a', 'in-progress'); w.click(); w.click(); w.click(); assert.equal(w.open(), true);
  w.now.tasks = null; assert.equal(w.button(), undefined);
  w.now.tasks = tasks('b', 'in-progress'); assert.equal(w.open(), false, 'the next turn’s list starts closed');
});

test('neither the line nor its list takes room: the row is as high as the working line, and the list lies over the conversation', () => {
  const css = readCss('src/features/native-session/task-line.css');
  assertRule(css, '.task-row', { display: 'flex', position: 'relative', 'align-items': 'baseline' });
  assertRule(css, '.task-row > .reading-status > span', { flex: '1 1 0', 'min-width': '0' }, 'a long step is cut before the time would wrap');
  assertRule(css, '.task-line', { 'line-height': 'inherit', padding: '0' });
  assertRule(css, '.task-list', { position: 'absolute', 'overflow-y': 'auto' });
  assert.ok(css.rule('.task-line::after').inset, 'the press area is larger than the words');
  assert.ok(css.rule('.task-line:focus-visible').outline);
});
