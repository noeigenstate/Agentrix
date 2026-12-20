// The tutorial dims everything but the step's target. At every display scale the dimming ends where the target's ring begins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, pad = 6;
const element = () => ({ style: { setProperty: noop }, classList: { toggle: noop }, offsetHeight: 200 });

// The tour over one target, with each overlay's style as the page ends up with it: what React rendered, then what the tour wrote.
// With more than one thing to point at, `target` is the place of each by its selector; `pressNext` goes on to the second step.
function tour(t, target, { pressNext = false } = {}) {
  const shades = { current: Array.from({ length: 4 }, element) }, single = [];
  let view;
  stubGlobals(t, {
    window: { innerWidth: 1500, innerHeight: 942, addEventListener: noop, removeEventListener: noop },
    document: { querySelector: () => null, querySelectorAll: selector => target[selector] ? [{ getClientRects: () => [1], place: target[selector] }] : [] }, ResizeObserver: class { observe() {} disconnect() {} },
  }, () => view?.dispose());
  view = hookHarness('src/features/guide/GuideTour.tsx', {
    './i18n': { t: text => text }, './shortcuts': { shortcut: () => '' }, './platform': { isMac: false }, './cli-names': { cliNames: () => '' },
    './observeBounds': { observeBounds: (point, change) => { change(point()?.place ?? target); return noop; } },
  }, { useRef: initial => {
    if (Array.isArray(initial)) return shades;
    const ref = { current: initial === null ? element() : initial };
    if (initial === null) single.push(ref.current);
    return ref;
  } });
  const draw = () => elements(view.render('GuideTour', { projects: [], focusedId: null, withAdd: !pressNext, onClose: noop }).result);
  let drawn = draw(), from = 0;
  // Each render hands out new stand-in nodes; a step writes to those of the render that began it.
  if (pressNext) { from = single.length; drawn.find(node => node.type === 'button' && node.props.className.includes('primary')).props.onClick(); drawn = draw(); }
  const rendered = name => drawn.filter(node => String(node.props.className).split(' ').includes(name));
  const style = (nodes, written) => nodes.map((node, index) => ({ ...node.props.style, ...written[index].style }));
  return { shades: style(rendered('tour-shade'), shades.current), ring: style(rendered('tour-ring'), [single[from + 1]])[0], bubble: single[from].style };
}

// Where a box is drawn: laid out, its edges rounded to whole screen pixels, then moved and stretched by its transform.
function painted(style, scale) {
  const [left, top, width, height] = ['left', 'top', 'width', 'height'].map(key => parseFloat(style[key]));
  const snap = value => Math.round(value * scale) / scale;
  const [, dx = 0, dy = 0, sx = 1, sy = 1] = (/^translate3d\((.+?)px, (.+?)px, 0\)(?: scale\((.+?), (.+?)\))?$/.exec(style.transform ?? '') ?? []).map(value => value && Number.parseFloat(value));
  return [snap(left) + dx, snap(top) + dy, snap(left) + dx + (snap(left + width) - snap(left)) * sx, snap(top) + dy + (snap(top + height) - snap(top)) * sy];
}

test('下达指令 points at the message box: its bubble stands right above it, clear of the activity pane', t => {
  const place = (left, top, right, bottom) => ({ left, top, width: right - left, height: bottom - top });
  const { ring, bubble } = tour(t, { '.project-panel': place(290, 40, 1490, 930), '.project-panel .panel-terminal-area': place(290, 40, 1130, 930),
    '.project-panel .reading-composer': place(350, 840, 1070, 890) }, { pressNext: true });
  assert.deepEqual([ring.left, ring.top, ring.width, ring.height], ['344px', '834px', '732px', '62px']);
  const [, left, top] = /^translate3d\((.+?)px, (.+?)px, 0\)$/.exec(bubble.transform).map(Number);
  assert.ok(left >= 350 && left + 340 <= 1070, `within the box’s sides: ${left}`);
  assert.equal(top + 200 + 14, 834, 'its foot is 14 px over the ring');
});

for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
  test(`at ${scale * 100}% the four shades end on the ring's edges and cover the rest of the window`, t => {
    const target = { left: 12, top: 92, width: 732, height: 838 }, { shades, ring } = tour(t, target);
    const [left, top, right, bottom] = [target.left - pad, target.top - pad, target.left + target.width + pad, target.top + target.height + pad];
    const expected = [[0, 0, 1500, top], [0, top, left, bottom], [right, top, 1500, bottom], [0, bottom, 1500, 942]];
    assert.equal(shades.length, 4);
    for (const [box, edges] of [...shades.map((style, index) => [style, expected[index]]), [ring, [left, top, right, bottom]]]) {
      painted(box, scale).forEach((edge, side) => assert.ok(Math.abs(edge - edges[side]) <= .5 / scale + 1e-6, `edge ${side}: drawn at ${edge}, meant at ${edges[side]}`));
    }
  });
}
