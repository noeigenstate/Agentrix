const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };

// A page with one open project: its card, its message box and the buttons that lead to the team window.
function page(t, { focused = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = new EventTarget(), watchers = new Set();
  class HTMLElement {
    constructor(name) { this.name = name; this.here = true; this.classList = { contains: word => word === 'is-focused' && focused }; }
    focus() { if (this.here) document.activeElement = this; }
    querySelectorAll(selector) { return selector.includes('.reading-composer textarea') ? [box].filter(item => item.here) : []; }
  }
  const body = new HTMLElement('body'), card = new HTMLElement('card'), box = new HTMLElement('box');
  let entries = [];
  const document = { body, activeElement: body, querySelector: selector => selector === '[data-project-id="p1"]' && card.here ? card : null,
    querySelectorAll: selector => selector.includes('.team-config') ? entries : [] };
  class MutationObserver {
    constructor(run) { this.run = run; }
    observe() { watchers.add(this); }
    disconnect() { watchers.delete(this); }
  }
  window.agentrix = { routingSeats: async () => ({ info: true }) };
  let view;
  t.after(() => view.dispose());
  stubGlobals(t, { window, document, HTMLElement, MutationObserver, CSS: { escape: text => text } });
  view = hookHarness('src/features/agents/SeatsHost.tsx', { './SeatsDialog': { SeatsDialog() {} }, './routing-command.ts': { OPEN_SEATS: 'open' }, './i18n': { t: text => text } });
  const draw = () => view.render('SeatsHost', { onError: assert.fail }).result;
  draw();
  return {
    box, card, watchers, window, button: name => new HTMLElement(name), at: () => document.activeElement.name,
    // The page is drawn anew with these entries: a removed element that had the focus leaves it on the page itself.
    redraw(next, gone = []) {
      for (const item of [...entries, ...gone]) if (!next.includes(item)) { item.here = false; if (document.activeElement === item) document.activeElement = body; }
      entries = next;
      for (const watcher of [...watchers]) watcher.run();
    },
    async open() {
      window.dispatchEvent(new CustomEvent('open', { detail: { projectId: 'p1' } })); await settle();
      const { onClose } = draw().props.children[0].props.children.props;
      document.activeElement = new HTMLElement('window');
      return onClose;
    },
  };
}

test('a save that redrew the 团队与模型 button gives the focus to the one that stands there now', async t => {
  const h = page(t), old = h.button('old'), now = h.button('now');
  h.redraw([old]); old.focus();
  const close = await h.open();
  h.redraw([now]); close();
  assert.equal(h.at(), 'now');
});

test('the button still there takes the focus back itself', async t => {
  const h = page(t), old = h.button('old');
  h.redraw([h.button('other'), old]); old.focus();
  (await h.open())();
  assert.equal(h.at(), 'old');
});

test('a button redrawn just after the window closed hands the focus on; a key or a press of the owner ends that', async t => {
  const h = page(t), old = h.button('old'), next = h.button('next');
  h.redraw([old]); old.focus();
  (await h.open())();
  assert.equal(h.at(), 'old');
  h.redraw([next]);
  assert.equal(h.at(), 'next', 'saved and closed at once');
  h.window.dispatchEvent(new Event('pointerdown'));
  h.redraw([h.button('later')]);
  assert.equal(h.at(), 'body', 'the owner chose where to be');
  assert.equal(h.watchers.size, 0);
});

test('the watch for a redrawn button ends on its own', async t => {
  const h = page(t);
  h.box.focus(); (await h.open())();
  assert.equal(h.watchers.size, 1);
  t.mock.timers.tick(3000);
  assert.equal(h.watchers.size, 0);
});

test('without a team button the focus goes to the project’s message box, else to its card; another project’s button never takes it', async t => {
  const h = page(t, { focused: false }), old = h.button('old');
  h.redraw([old]); old.focus();
  let close = await h.open();
  h.redraw([h.button('of another project')]); close();
  assert.equal(h.at(), 'box');
  close = await h.open();
  h.box.here = false; close();
  assert.equal(h.at(), 'card');
});
