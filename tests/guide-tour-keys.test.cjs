// The tutorial by keyboard: each step begins on its main button, Tab goes round the bubble and the step's target, Escape leaves and the focus goes back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, flat = nodes => nodes.flatMap(node => [node, ...flat(node.children)]);
const ZH_TEAM = '打开一个项目后，在左栏 Agent 页签里点「团队与模型」，为总指挥和每个角色选 CLI 和模型，{agents} 可以混用。';

// `on` is what each selector of the tour finds; the page keeps the one focus, as a browser does.
function tour(t, { on = {}, withAdd = false, isMac = false } = {}) {
  const page = { body: {}, listeners: {}, closed: 0 };
  const node = (name, { children = [], stop = true, top = 0, xterm = false, list = false } = {}) => ({ name, children, tabIndex: stop ? 0 : -1, style: { setProperty: noop }, classList: { toggle: noop },
    matches: () => stop, checkVisibility: () => true, getClientRects: () => [1], getAttribute: () => null, getBoundingClientRect: () => ({ top, bottom: top + 20 }),
    closest: selector => xterm && selector.includes('.xterm') || list && selector.includes('textarea[aria-controls]') ? {} : null,
    contains(other) { return flat([this]).includes(other); }, querySelectorAll: () => flat(children).filter(item => item.tabIndex === 0), focus() { document.activeElement = this; } });
  const opener = node('opener'), skip = node('skip'), main = node('main'), found = on(node);
  const refs = [node('bubble', { children: [skip, main], stop: false }), node('ring'), main];
  let view;
  stubGlobals(t, {
    window: { innerWidth: 1500, innerHeight: 942, addEventListener: (type, run) => { page.listeners[type] = run; }, removeEventListener: noop },
    document: { body: page.body, activeElement: opener, querySelector: () => null, querySelectorAll: selector => found[selector] ? [found[selector]] : [], getElementById: () => null },
    ResizeObserver: class { observe() {} disconnect() {} },
  }, () => view.dispose());
  let nulls = 0;
  const React = require('react'), kept = new Map();
  view = hookHarness('src/features/guide/GuideTour.tsx', {
    './i18n': { t: text => text }, './shortcuts': { shortcut: () => '' }, './platform': { isMac }, './cli-names': { cliNames: () => '' },
    './observeBounds': { observeBounds: (point, change) => { change(point() ? { left: 0, top: 0, width: 100, height: 20 } : null); return noop; } },
  }, { useRef: initial => {
    // The refs of the bubble, its ring and its main button, in the order they are declared; the rest are kept by their place in a render.
    if (initial === null) return { current: refs[nulls++ % refs.length] };
    const key = Array.isArray(initial) ? 'shades' : 'step';
    if (!kept.has(key)) kept.set(key, React.createRef()).get(key).current = initial;
    return kept.get(key);
  } });
  const draw = () => elements(view.render('GuideTour', { projects: [], focusedId: null, withAdd, onClose: () => { page.closed++; } }).result);
  let drawn = draw();
  const button = name => drawn.find(item => item.type === 'button' && item.props.className.includes(name));
  const press = (key, more = {}) => {
    let stopped = false;
    page.listeners.keydown({ key, target: document.activeElement, preventDefault: () => { stopped = true; }, stopPropagation: noop, ...more });
    return stopped;
  };
  return { found, press, page, view, next: () => { button('primary').props.onClick(); drawn = draw(); }, focused: () => document.activeElement.name ?? 'body', blur: () => { document.activeElement = page.body; },
    words: () => drawn.filter(item => item.type === 'p').map(item => item.props.children) };
}
const add = node => ({ '.empty-workspace .button.primary': node('add') });

test('the first step begins on its main button; Tab goes round the bubble and the highlighted button, and Enter reaches both', t => {
  const at = tour(t, { on: add, withAdd: true });
  assert.equal(at.focused(), 'main');
  const seen = ['', '', ''].map(() => { assert.ok(at.press('Tab')); return at.focused(); });
  assert.deepEqual(seen, ['add', 'skip', 'main']);
  assert.equal(at.press('Enter'), false, 'the main button gets Enter');
  at.press('Tab'); assert.equal(at.press('Enter'), false, 'so does the highlighted one');
  at.press('Tab', { shiftKey: true }); assert.equal(at.focused(), 'main');
  at.blur(); assert.ok(at.press('Enter'), 'the blocked window gets none');
  at.press('Tab'); assert.equal(at.focused(), 'main', 'and Tab comes back from it');
});

test('Escape leaves, and the focus goes back to where it was unless it moved on', t => {
  const at = tour(t, { on: add, withAdd: true });
  assert.ok(at.press('Escape')); assert.equal(at.page.closed, 1);
  at.blur(); at.view.dispose(); assert.equal(at.focused(), 'opener');
  const typing = tour(t, { on: add, withAdd: true });
  typing.found['.empty-workspace .button.primary'].focus(); typing.view.dispose();
  assert.equal(typing.focused(), 'add');
});

test('inside the target Tab is the page’s own; it turns at the first and last control in sight, and a terminal or an open list keeps it', t => {
  const at = tour(t, { on: node => ({ '.project-panel .panel-terminal-area': node('area', { stop: false, children: [node('unseen', { top: -50 }), node('link'), node('box'), node('send'),
    node('terminal', { xterm: true }), node('listing', { list: true })] }) }) });
  const [, link, box, , terminal, listing] = at.found['.project-panel .panel-terminal-area'].children;
  assert.equal(at.focused(), 'main');
  at.press('Tab'); assert.equal(at.focused(), 'link');
  assert.equal(at.press('Tab'), false);
  box.focus(); assert.equal(at.press('Tab', { shiftKey: true }), false);
  link.focus(); assert.ok(at.press('Tab', { shiftKey: true })); assert.equal(at.focused(), 'main');
  for (const own of [terminal, listing]) { own.focus(); assert.equal(at.press('Tab'), false); assert.equal(at.focused(), own.name); }
});

test('a step that comes while the user types in its target leaves the cursor there; any other begins on the main button', t => {
  const at = tour(t, { on: node => { const box = node('box'); return { '.project-panel .reading-composer': node('composer', { stop: false, children: [box] }), box }; } });
  at.found.box.focus(); at.next(); assert.equal(at.focused(), 'box');
  at.next(); assert.equal(at.focused(), 'main');
});

test('Team & models says where to find it while no project is open, and points at it when one is', t => {
  const steps = on => { const at = tour(t, { on }); for (let step = 0; step < 3; step++) at.next(); return at.words()[0]; };
  assert.equal(steps(() => ({})), ZH_TEAM);
  assert.match(steps(node => ({ '.team-config': node('team') })), /^在这里给总指挥/);
});

test('the last step names no settings category that is gone, on macOS too', t => {
  for (const isMac of [false, true]) {
    const at = tour(t, { on: () => ({}), isMac });
    for (let step = 0; step < 4; step++) at.next();
    assert.match(at.words()[0], /设置（外观、快捷键、/); assert.doesNotMatch(at.words()[0], /提醒/);
  }
});
