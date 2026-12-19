const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');

function renderer(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(console, 'error', () => {});
  const window = new EventEmitter(), actions = [];
  window.webContents = new EventEmitter();
  window.isDestroyed = () => false;
  window.reload = () => actions.push('reload');
  window.quitting = false;
  registerWindowLifecycle({
    window, getSettings: () => ({}), isQuitting: () => window.quitting,
    showRendererFailure: () => actions.push('failure'),
  });
  const crash = () => window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  return { window, actions, crash };
}

test('a failed update restores the renderer even when quitting outlasts the reload delay', t => {
  const { window, actions, crash } = renderer(t);
  window.quitting = true;
  crash();
  crash();
  t.mock.timers.tick(250);
  assert.deepEqual(actions, []);
  window.quitting = false; // The install controller received status "error".
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload']);
});

test('a quick install error keeps the normal reload delay and a real quit cancels recovery', t => {
  const { window, actions, crash } = renderer(t);
  window.quitting = true;
  crash();
  window.quitting = false;
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload']);
  crash();
  window.quitting = true;
  t.mock.timers.tick(500);
  window.emit('closed');
  window.quitting = false;
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload']);
});

test('a cancelled quit preserves the crash limit and reports failure only once', t => {
  const { window, actions, crash } = renderer(t);
  for (const delay of [250, 500, 1000]) {
    crash();
    t.mock.timers.tick(delay);
  }
  window.quitting = true;
  crash();
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload', 'reload', 'reload']);
  window.quitting = false;
  t.mock.timers.tick(250);
  assert.equal(actions[3], 'failure');
  crash();
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload', 'reload', 'reload', 'failure']);
});
