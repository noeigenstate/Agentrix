// How often the usage card asks main while quota changes come in: in view, behind another project, in a hidden or minimized window, and on the return.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 10; round++) await Promise.resolve(); };

// The card of an opened project, on a fake clock and page. change(): main reports a quota change.
async function opened(t, hidden = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  const marks = new Set(), w = { reads: 0 };
  const page = Object.assign(new EventTarget(), { visibilityState: hidden ? 'hidden' : 'visible', documentElement: { hasAttribute: name => marks.has(name) } });
  let revision = 0;
  stubGlobals(t, { document: page, window: {} }, () => view.dispose());
  const view = hookHarness('src/features/agents/ApiUsage.tsx', { './i18n': { t: text => text }, './native-store.ts': { useUsageRevision: () => revision },
    './native-bridge.ts': { nativeBridge: () => bridge }, './native-billing-link.ts': {}, './Metric': {}, './cli-updates.ts': {} });
  const bridge = { usage: async () => { w.reads++; return { ok: true, value: { agents: {} } }; } };
  const render = () => view.render('ApiUsage', { terminal: { id: 't', prompts: [] }, projectId: 'p' });
  const event = () => page.dispatchEvent(new Event('visibilitychange'));
  Object.assign(w, { event, close: () => view.dispose(), pass: async ms => { t.mock.timers.tick(ms); await settle(); }, change() { revision++; render(); },
    hide(on) { page.visibilityState = on ? 'hidden' : 'visible'; event(); }, minimize(on) { if (on) marks.add('data-unseen'); else marks.delete('data-unseen'); event(); },
    async changes(count) { for (let index = 0; index < count; index++) { w.change(); await w.pass(1000); } } });
  render(); await w.pass(0);
  return w;
}

test('in view, 50 quota changes a second apart are read as they come', async t => {
  const w = await opened(t);
  assert.equal(w.reads, 1, 'read as it opens');
  await w.pass(1000); w.reads = 0; await w.changes(50);
  assert.equal(w.reads, 50);
});

test('covered by another project the card is taken off the page: the read that waited goes with it', async t => {
  const w = await opened(t);
  w.reads = 0; w.change(); w.close(); await w.pass(120_000);
  assert.equal(w.reads, 0);
});

for (const [name, away] of [['hidden', 'hide'], ['minimized', 'minimize']]) test(`a ${name} window reads none of 60 quota changes, nor the one that waited, and once on return`, async t => {
  const w = await opened(t);
  w.reads = 0; w.change(); w[away](true);
  await w.changes(60); assert.equal(w.reads, 0);
  w.change(); w[away](false); w.event(); await settle();
  assert.equal(w.reads, 1, 'also when the page tells of the return twice');
  await w.pass(59_999); assert.equal(w.reads, 1, 'no read that waited comes after it');
  await w.pass(1); assert.equal(w.reads, 2, 'the minute starts again with the return');
});

test('away for less than a second, a change waiting for its second is read by the return alone', async t => {
  const w = await opened(t);
  w.reads = 0; w.change(); w.hide(true); w.change(); await w.pass(300); w.hide(false); await w.pass(5000);
  assert.equal(w.reads, 1);
});

test('a card opened in a hidden window reads first when the window is seen', async t => {
  const w = await opened(t, true);
  await w.changes(3); assert.equal(w.reads, 0);
  w.hide(false); await w.pass(1000); assert.equal(w.reads, 1);
});
