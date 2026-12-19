// The tutorial dims everything but the step's target. At every display scale the dimming ends where the target's ring begins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, pad = 6;
const element = () => ({ style: { setProperty: noop }, classList: { toggle: noop }, offsetHeight: 200 });

// The tour over one target, with each overlay's style as the page ends up with it: what React rendered, then what the tour wrote.
function tour(t, target) {
  const shades = { current: Array.from({ length: 4 }, element) }, single = [];
  let view;
  stubGlobals(t, {
    window: { innerWidth: 1500, innerHeight: 942, addEventListener: noop, removeEventListener: noop },
    document: { querySelector: () => null, querySelectorAll: () => [] }, ResizeObserver: class { observe() {} disconnect() {} },
  }, () => view?.dispose());
  view = hookHarness('src/features/guide/GuideTour.tsx', {
    './i18n': { t: text => text }, './shortcuts': { shortcut: () => '' }, './platform': { isMac: false }, './cli-names': { cliNames: () => '' },
    './observeBounds': { observeBounds: (_target, change) => { change(target); return noop; } },
  }, { useRef: initial => {
    if (Array.isArray(initial)) return shades;
    const ref = { current: initial === null ? element() : initial };
    if (initial === null) single.push(ref.current);
    return ref;
  } });
  const drawn = elements(view.render('GuideTour', { projects: [], focusedId: null, withAdd: true, onClose: noop }).result);
  const rendered = name => drawn.filter(node => String(node.props.className).split(' ').includes(name));
  const style = (nodes, written) => nodes.map((node, index) => ({ ...node.props.style, ...written[index].style }));
  return { shades: style(rendered('tour-shade'), shades.current), ring: style(rendered('tour-ring'), [single[1]])[0] };
}

// Where a box is drawn: laid out, its edges rounded to whole screen pixels, then moved and stretched by its transform.
function painted(style, scale) {
  const [left, top, width, height] = ['left', 'top', 'width', 'height'].map(key => parseFloat(style[key]));
  const snap = value => Math.round(value * scale) / scale;
  const [, dx = 0, dy = 0, sx = 1, sy = 1] = (/^translate3d\((.+?)px, (.+?)px, 0\)(?: scale\((.+?), (.+?)\))?$/.exec(style.transform ?? '') ?? []).map(value => value && Number.parseFloat(value));
  return [snap(left) + dx, snap(top) + dy, snap(left) + dx + (snap(left + width) - snap(left)) * sx, snap(top) + dy + (snap(top + height) - snap(top)) * sy];
}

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
