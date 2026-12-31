const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { jumpToMessage } = require('../src/shared/message-jump.ts');

// A conversation `height` high in a view 200 high that follows its end, in a card drawn at half its size as it opens. A glide has not moved yet when the
// page is laid out next: scrollIntoView only starts it, and any scroll of the view's own takes its place, as in the browser.
function page(t, height = 1000) {
  const handlers = {}, frames = [], box = { top: 0, height, glide: null };
  let resize;
  const end = () => Math.max(0, box.height - 200), clamp = top => Math.max(0, Math.min(top, end()));
  const node = { offsetHeight: 200, clientHeight: 200, get scrollHeight() { return Math.max(200, box.height); }, get scrollTop() { return box.top; },
    scrollTo({ top }) { box.top = clamp(top); box.glide = null; }, getBoundingClientRect: () => ({ top: 0, height: 100 }),
    addEventListener(name, run) { handlers[name] = run; }, removeEventListener() {} };
  const message = (place, tall) => ({ getBoundingClientRect: () => ({ top: (place - box.top) / 2, height: tall / 2 }),
    dispatchEvent(event) { handlers[event.type]({ target: this }); }, scrollIntoView() { box.glide = clamp(place + tall / 2 - 100); } });
  const harness = hookHarness('src/features/reading/useStickToBottom.ts'), container = { current: node }, content = { current: { querySelectorAll: () => [] } };
  t.after(() => harness.dispose());
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: id => { frames[id - 1] = () => {}; },
    ResizeObserver: class { constructor(run) { resize = run; } observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} }, document: { documentElement: { dataset: {} }, addEventListener() {}, removeEventListener() {} } });
  const frame = () => { for (const run of frames.splice(0)) run(); };
  return { box, frame, end, jump: (place, tall = 40) => jumpToMessage(message(place, tall)), scroll: () => handlers.scroll(),
    render: () => harness.render('useStickToBottom', container, content, [{ id: 'a' }], 's').result,
    grow: by => { box.height += by; resize(); },
    glide: () => { if (box.glide === null || box.glide === box.top) return; box.top = box.glide; handlers.scroll(); frame(); handlers.scrollend(); } };
}

test('a card that is still opening lays out more after the jump and before the glide moves: the view goes to the message all the same', t => {
  const p = page(t);
  p.render(); p.jump(300);
  p.grow(29); p.scroll(); p.frame(); p.grow(56); p.glide();
  assert.deepEqual([p.box.top, p.render().stuck], [220, false], 'on the message, with the way to the end offered');
  p.grow(400); p.frame();
  assert.equal(p.box.top, 220, 'a reply below leaves the reader there');
});

test('a jump that leaves the view at its end goes on following it: to a message by the end', t => {
  const p = page(t);
  p.render(); p.jump(850); p.glide(); p.grow(300); p.frame();
  assert.deepEqual([p.box.top, p.render().stuck], [p.end(), true]);
});

test('a jump in a conversation that fits its view, where nothing can move, goes on following too', t => {
  const p = page(t, 150);
  p.render(); p.jump(0); p.glide(); p.grow(300); p.frame();
  assert.deepEqual([p.box.top, p.render().stuck], [250, true]);
});
