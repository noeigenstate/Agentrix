const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, settled = async () => { await null; await null; await null; await null; };
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function Content() {}
const pick = module => module.View, loaded = { View: Content };

// The module on real effects: `redrawn` counts what it told its views, `idle` holds the idle moments asked for.
function harness(t, overrides = {}) {
  const idle = [], told = { count: 0 };
  let view;
  stubGlobals(t, { requestIdleCallback: run => idle.push(run) }, () => view.dispose());
  view = hookHarness('src/shared/ready-view.tsx', { '@phosphor-icons/react': { SpinnerGap: noop }, './held-turns.ts': { showModalHeld: noop }, './i18n': words, ...overrides },
    { useSyncExternalStore: (subscribe, snapshot) => { subscribe(() => told.count++); return snapshot(); }, lazy: () => assert.fail('React.lazy suspends on its first render') });
  const module = view.load('src/shared/ready-view.tsx');
  return { idle, told, module, draw: (View, props = {}) => { module.Drawn = View; return view.render('Drawn', props).result; } };
}
const deep = node => elements(node).flatMap(part => typeof part.type === 'function' && part.type !== Content && part.type !== noop ? deep(part.type(part.props)) : [part]);
const button = (node, label) => deep(node).find(part => part.type === 'button' && part.props.children === label);

test('a view whose code is in is drawn on its first render; one still loading shows a notice and is told the moment its code arrives', async t => {
  const h = harness(t), code = deferred(), View = h.module.readyView(() => code.promise, pick);
  assert.ok(deep(h.draw(View)).some(part => part.props.role === 'status'));
  code.resolve(loaded); await settled();
  assert.equal(h.told.count, 1);
  const first = h.draw(View, { path: 'a.ts' });
  assert.equal(first.type, Content);
  assert.deepEqual(first.props, { path: 'a.ts' });
});

test('a load that fails says why and can be tried again or closed', async t => {
  const h = harness(t), closed = [], answers = [Promise.reject(new Error('no such chunk')), Promise.resolve(loaded)];
  const View = h.module.readyView(() => answers.shift(), pick, { place: 'page', close: props => closed.push(props.id) });
  h.draw(View, { id: 7 }); await settled();
  const failed = h.draw(View, { id: 7 });
  assert.ok(deep(failed).some(part => part.type === 'p' && part.props.children === '读取失败：no such chunk'));
  button(failed, '关闭').props.onClick();
  assert.deepEqual(closed, [7]);
  button(failed, '重试').props.onClick(); await settled();
  assert.equal(h.draw(View).type, Content);
});

test('a chunk that could not be fetched is asked for at another address, since the window fails every later import of the same one', async t => {
  const address = 'agentrix://app/assets/View-1.js', refused = () => Promise.reject(new TypeError(`Failed to fetch dynamically imported module: ${address}`));
  let reads = 0;
  const h = harness(t, { [`${address}?retry=1`]: { get View() { throw new TypeError(`Failed to fetch dynamically imported module: ${address}?retry=1`); } }, [`${address}?retry=2`]: loaded });
  const View = h.module.readyView(() => { reads++; return refused(); }, pick);
  h.draw(View); await settled();
  button(h.draw(View), '重试').props.onClick(); await settled();
  button(h.draw(View), '重试').props.onClick(); await settled();
  assert.equal(h.draw(View).type, Content);
  assert.equal(reads, 1);
});

test('views load ahead only once started, one in each idle moment, and one that failed is loaded again when it opens', async t => {
  const h = harness(t), reads = [];
  const answers = { a: [Promise.reject(new Error('gone')), Promise.resolve(loaded)], b: [Promise.resolve(loaded)] };
  const view = name => h.module.readyView(() => { reads.push(name); return answers[name].shift(); }, pick);
  const A = view('a'); view('b');
  assert.equal(h.idle.length, 0);
  h.module.loadViewsAhead();
  assert.deepEqual([h.idle.length, reads], [1, []]);
  h.idle.shift()(); await settled();
  assert.deepEqual([h.idle.length, reads], [1, ['a']]);
  h.idle.shift()(); await settled();
  assert.deepEqual([h.idle.length, reads], [0, ['a', 'b']]);
  assert.ok(!deep(h.draw(A)).some(part => part.props.role === 'alert'), 'the old failure is not shown'); await settled();
  assert.equal(h.draw(A).type, Content);
});

test('the window loads its views ahead only after its start, and a file, a change and a popup are ready views', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const views = [], popup = { kind: 'file', projectId: 'p', path: 'c.ts' };
  let ahead = 0;
  const readyView = () => { const View = () => {}; views.push(View); return View; };
  const h = appView(t, { './ready-view': { readyView, loadViewsAhead: () => ahead++ }, './file-popup': { usePopup: () => popup } });
  const [file, over, change] = views, shown = () => h.render().map(node => node.type);
  assert.equal(ahead, 0);
  t.mock.timers.tick(10_000);
  assert.equal(ahead, 1);
  const explorer = () => elements(h.render().find(node => node.type === h.AgentSidebar).props.children({})).find(node => node.type === h.ProjectExplorer).props;
  assert.ok(shown().includes(over));
  return explorer().onSelectFile('a.ts').then(() => {
    assert.ok(shown().includes(file));
    return explorer().onOpenChange('a.ts', 'staged');
  }).then(() => assert.ok(shown().includes(change) && !shown().includes(file)));
});
