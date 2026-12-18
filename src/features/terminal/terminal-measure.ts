import type { Terminal } from '@xterm/xterm';

// xterm 6.0's width cache of the DOM renderer (兼容模式): a letter it has not drawn before is measured by writing it into a hidden span and
// reading the span's width, a layout of the window each time.
type WidthCache = { _flat?: unknown; _container?: unknown; _measureElements?: unknown; _measure(letter: string, variant: number): number };
const REPEAT = 32, UNSET = -9999, FIRST = 32, LAST = 126;
const patched = new WeakSet<object>();

// The first prompt of a shell is some 40 letters never drawn before, and their 40 layouts held the frame that drew it for 20 to
// 30 ms. Once a printable ASCII letter measures wider than nothing (a terminal on screen), the others are measured with it in one layout,
// each in its own copy of the same span, as xterm measures them. Off screen a letter measures 0 and nothing else is measured, as before.
// A blank screen measures only the space: the letters wait for the first text, not the frame that opens the terminal.
// Like the other adapters of the pinned renderer, a changed xterm is left untouched.
export function measureLettersTogether(terminal: Terminal) {
  const cache = (terminal as unknown as { _core?: { _renderService?: { _renderer?: { value?: { _widthCache?: WidthCache } } } } })
    ._core?._renderService?._renderer?.value?._widthCache;
  const prototype = cache && Object.getPrototypeOf(cache) as WidthCache;
  const measure = prototype?._measure;
  if (!prototype || typeof measure !== 'function' || !(cache._flat instanceof Float32Array) || !(cache._container instanceof HTMLElement)
    || !Array.isArray(cache._measureElements) || patched.has(prototype)) return;
  patched.add(prototype);
  prototype._measure = function (this: WidthCache, letter, variant) {
    const width = measure.call(this, letter, variant), code = letter.charCodeAt(0);
    if (width > 0 && variant === 0 && letter.length === 1 && code > FIRST && code <= LAST) measurePrintable(this);
    return width;
  };
}

function measurePrintable(cache: WidthCache) {
  const flat = cache._flat, container = cache._container, regular = (cache._measureElements as unknown[])[0];
  if (!(flat instanceof Float32Array) || !(container instanceof HTMLElement) || !(regular instanceof HTMLElement)) return;
  const codes: number[] = [];
  for (let code = FIRST; code <= LAST; code++) if (flat[code] === UNSET) codes.push(code);
  if (!codes.length) return;
  const spans = codes.map(code => {
    const span = regular.cloneNode(false) as HTMLElement;
    span.textContent = String.fromCharCode(code).repeat(REPEAT);
    return span;
  });
  container.append(...spans);
  // Every read after the first finds the layout done.
  spans.forEach((span, index) => { const width = span.offsetWidth / REPEAT; if (width > 0) flat[codes[index]] = width; });
  for (const span of spans) span.remove();
}
