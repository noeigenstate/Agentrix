const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
function host(t, broken = false) {
  let view;
  // Before the globals go back: the host's own cleanup uses them.
  t.after(() => view.dispose());
  const window = new EventTarget(), idle = [], errors = [], code = { loads: 0 };
  window.agentrix = { routingSeats: async () => ({ info: true }) };
  stubGlobals(t, { window, document: { activeElement: null }, HTMLElement: class {}, requestIdleCallback: callback => idle.push(callback), cancelIdleCallback: id => { idle[id - 1] = null; } });
  function SeatsDialog() {}
  const module = { __esModule: true, get SeatsDialog() { code.loads++; if (broken) throw new Error('chunk'); return SeatsDialog; } };
  view = hookHarness('src/features/agents/SeatsHost.tsx', { './SeatsDialog': module, './routing-command.ts': { OPEN_SEATS: 'open' }, './i18n': { t: text => text } });
  const draw = () => view.render('SeatsHost', { onError: message => errors.push(message) }).result;
  return { draw, idle, code, SeatsDialog, errors, view, dialog: () => draw().props.children[0].props.children,
    open: () => window.dispatchEvent(new CustomEvent('open', { detail: { projectId: 'p1' } })) };
}

test('the team dialog’s code is loaded ahead, once the start is over and the window is idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = host(t);
  assert.equal(h.draw(), null);
  t.mock.timers.tick(2999); await settle();
  assert.deepEqual([h.idle.length, h.code.loads], [0, 0], 'nothing during the start');
  t.mock.timers.tick(1); await settle();
  assert.deepEqual([h.idle.length, h.code.loads], [1, 0], 'only an idle moment loads it');
  h.idle[0](); await settle();
  assert.ok(h.code.loads > 0);
  assert.equal(h.draw(), null, 'and nothing shows');
});

test('the dialog is mounted from its loaded code, never behind a lazy fallback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = host(t);
  h.draw(); h.open(); await settle();
  assert.equal(h.dialog().type, h.SeatsDialog);
});

test('a load that fails still reaches the dialog’s mount, which tells it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = host(t, true);
  h.draw(); h.open(); await settle();
  assert.equal(h.dialog().type.$$typeof, Symbol.for('react.lazy'));
  assert.deepEqual(h.errors, []);
});

test('a host taken away before the idle moment loads nothing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = host(t);
  h.draw(); t.mock.timers.tick(3000); h.view.dispose();
  assert.deepEqual(h.idle, [null]);
});
