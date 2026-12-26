import { useSyncExternalStore } from 'react';
import { Terminal, type IDisposable } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { terminalFontFamily } from './terminal-font';
import { terminalOptions, terminalTheme } from './terminal-theme';
import { keepDomSelectionCleared, keepPausedScroll } from './terminal-selection';
import { measureLettersTogether } from './terminal-measure';
import { onRoom, onShownChange } from './terminal-shown.ts';

// Which renderer draws the terminals. The GPU renderer (WebGL) draws text from a glyph atlas: a working agent
// redraws its screen ten times a second, and with the DOM renderer every redraw is rows of HTML to lay out
// again, which on a slow processor took most of the window's time. "dom" is the compatible renderer, for a
// graphics driver that draws the GPU one wrongly.
type TerminalRenderer = 'gpu' | 'dom';
let current: TerminalRenderer = 'gpu';
const listeners = new Set<() => void>();
export function setTerminalRenderer(value: TerminalRenderer) { if (value === current) return; current = value; listeners.forEach(listener => listener()); }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useTerminalRenderer() { return useSyncExternalStore(subscribe, () => current); }
export const terminalRenderer = () => current;

// Chromium keeps at most 16 WebGL contexts in a window and drops the oldest beyond that. Twelve terminals draw
// on the GPU; any more draw with the DOM renderer, so no visible terminal loses its context to another.
const GPU_LIMIT = 12;
let active = 0;
// Terminals over the limit, in the order they asked: each takes a place another one leaves. A turn later, so a switch to the DOM renderer, which
// releases them all at once, starts none.
const waiting = new Set<() => void>();
const placeLeft = () => queueMicrotask(() => {
  const [next] = waiting;
  if (next && active < GPU_LIMIT) { waiting.delete(next); next(); }
});
// The weight chosen for terminal text (Settings, 400 by default). The GPU renderer draws it 50 lighter; see below.
const chosenWeight = new WeakMap<Terminal, number>(), drawnOnGpu = new WeakSet<Terminal>();
const weightFor = (terminal: Terminal) => (chosenWeight.get(terminal) ?? 400) - (drawnOnGpu.has(terminal) ? 50 : 0);
export function setTerminalWeight(terminal: Terminal, weight: number) {
  chosenWeight.set(terminal, weight);
  terminal.options.fontWeight = weightFor(terminal);
}

// The GPU renderer draws a background rectangle for each run of cells whose background field is not zero. Dim,
// italic and underline-style text keep flags in that field too, so such text with the default background got a
// rectangle in the palette's background colour at full opacity; over the window's transparent background that is
// black, and Codex's dim lines showed on black bars. A rectangle for the default background (and not inverse)
// is given no width, so the glass shows through as it does with the DOM renderer. The addon version is pinned;
// if its internals change, this does nothing.
const INVERSE = 0x4000000, COLOR_MODE = 0x3000000;
type Rectangles = { _updateRectangle: (vertices: { attributes: Float32Array }, offset: number, fg: number, bg: number, ...rest: number[]) => void };
let clearDefaultBackground = false;
function keepDefaultBackgroundClear(addon: WebglAddon) {
  if (clearDefaultBackground) return;
  const rectangles = (addon as unknown as { _renderer?: { _rectangleRenderer?: { value?: Rectangles } } })._renderer?._rectangleRenderer?.value;
  const prototype = rectangles && Object.getPrototypeOf(rectangles) as Rectangles;
  const update = prototype?._updateRectangle;
  if (!prototype || typeof update !== 'function') return;
  clearDefaultBackground = true;
  prototype._updateRectangle = function (this: Rectangles, vertices, offset, fg, bg, ...rest) {
    update.call(this, vertices, offset, fg, bg, ...rest);
    if (!(fg & INVERSE) && !(bg & COLOR_MODE)) vertices.attributes[offset + 2] = 0;
  };
}

type OpenEvents = { _core?: { onWillOpen?: (listener: () => void) => IDisposable } };
// Runs ready as open() starts, before it settles on a renderer (at once when the terminal is already open). Unopened, xterm never
// builds the DOM renderer when ready sets one.
function beforeOpen(terminal: Terminal, ready: () => void) {
  if (terminal.element) { ready(); return; }
  const once = (terminal as unknown as OpenEvents)._core?.onWillOpen?.(() => { once?.dispose(); ready(); });
}

// Runs started once the terminal is open: right after open() returns (a microtask), when xterm has its render service, viewport
// and whichever renderer it settled on.
function whenOpen(terminal: Terminal, started: () => void) { beforeOpen(terminal, () => queueMicrotask(started)); }

// The guards on the DOM renderer, for the one open() built or the one a released GPU renderer leaves.
function keepDomRendererGuards(terminal: Terminal) { keepDomSelectionCleared(terminal); measureLettersTogether(terminal); }

// Text on its way to the GPU renderer has that renderer's weight, also while a hidden terminal waits without one: showing it changes no font.
function drawOnGpu(terminal: Terminal, gpu: boolean) {
  if (gpu) drawnOnGpu.add(terminal); else drawnOnGpu.delete(terminal);
  terminal.options.fontWeight = weightFor(terminal);
}

// A disposed renderer leaves its context, with the canvas and textures in it, to the garbage collector. Until that comes the memory stays taken and the
// context counts towards Chromium's 16, which took one from a terminal on screen once enough others had closed. Losing it on purpose frees it at once.
type Context = { getExtension?: (name: 'WEBGL_lose_context') => { loseContext(): void } | null };
function endContext(addon: WebglAddon) {
  try { (addon as unknown as { _renderer?: { _gl?: Context } })._renderer?._gl?.getExtension?.('WEBGL_lose_context')?.loseContext(); } catch { /* Already lost. */ }
}

// Draws a terminal on the GPU until released. A lost context (a driver reset, the machine waking from sleep)
// returns the terminal to the DOM renderer and calls lost, which may try again. Returns null when the GPU
// renderer is not available (no WebGL); the terminal then keeps the DOM renderer. Set
// before open(), the GPU renderer is the one open() starts with; WebGL that fails to start there calls failed,
// and open() builds the DOM renderer instead. Released to rest, the terminal keeps the GPU weight for its next showing.
function attachGpuRenderer(terminal: Terminal, lost: () => void, failed: () => void): ((rest?: boolean) => void) | null {
  const addon = new WebglAddon();
  active++;
  // WebGL rasterizes glyphs over the transparent background, where their antialiased edges add up to visibly heavier
  // strokes than the DOM renderer draws at the same weight. A slightly lighter weight of the variable terminal font
  // makes the two look alike; the DOM renderer gets its own weight back when the GPU one is released.
  drawOnGpu(terminal, true);
  let released = false;
  const release = (rest = false) => {
    if (released) return; released = true; active--; placeLeft();
    try { addon.dispose(); } catch { /* Already gone with its terminal. */ }
    endContext(addon);
    try { drawOnGpu(terminal, rest); keepDomRendererGuards(terminal); } catch { /* Disposed. */ }
  };
  addon.onContextLoss(() => { release(); lost(); });
  // Loaded here rather than through xterm's own wait for open(), so a WebGL that fails to start is caught here and not reported as an error.
  const load = () => {
    if (released) return false;
    try { terminal.loadAddon(addon); } catch { release(); return false; }
    keepDefaultBackgroundClear(addon); return true;
  };
  if (terminal.element) return load() ? release : null;
  beforeOpen(terminal, () => { if (!released && !load()) failed(); });
  return release;
}

// The GPU renderer of one terminal, switched on or off as the setting changes. A lost context is tried again a
// few times, a moment later; one that had held for a while (KEPT_MS) counts from the first again, as each wake of the machine from sleep loses it: a window
// open for days ended with every terminal on the slower DOM renderer. Create it and set it before terminal.open(): open() then starts on the renderer
// chosen, and answers the terminal owes the shell never wait behind a renderer switch. The scrollbar guard sits
// in xterm's viewport, which both renderers share.
// Only a terminal with room holds a GPU context, some 14 to 47 MB each (a large one at 200%): one opened hidden (roomAtOpen) starts without, one hidden gives its own back
// after REST_MS, so going back and forth between projects makes none anew, and one shown again has it before xterm draws it and before its pane is
// fitted: the DOM renderer's cells have another width. For the same reason a terminal covered or scrolled away keeps its context: it can still be fitted.
const KEPT_MS = 60_000, REST_MS = 120_000;
export function gpuRenderer(terminal: Terminal, roomAtOpen = true) {
  let gpu: ((rest?: boolean) => void) | null = null, wanted = false, shown = roomAtOpen, retries = 0, timer = 0, resting = 0, since = 0;
  // Without WebGL, or with one lost over and over, the DOM renderer stays until the setting is chosen again.
  const giveUp = () => { gpu = null; wanted = false; };
  const attach = () => {
    timer = 0;
    if (!wanted || !shown || gpu) return;
    if (active >= GPU_LIMIT) { waiting.add(attach); drawOnGpu(terminal, false); return; }
    since = Date.now();
    gpu = attachGpuRenderer(terminal, () => {
      gpu = null;
      if (Date.now() - since >= KEPT_MS) retries = 0;
      if (wanted && retries++ < 3) timer = window.setTimeout(attach, 2000); else giveUp();
    }, giveUp);
    if (!gpu) giveUp();
  };
  const wait = () => { waiting.delete(attach); clearTimeout(timer); timer = 0; };
  const free = () => { wait(); clearTimeout(resting); resting = 0; gpu?.(); gpu = null; };
  const show = (next: boolean) => {
    if (next === shown) return;
    shown = next; clearTimeout(resting); resting = 0;
    if (next) { if (!timer) attach(); return; }
    waiting.delete(attach);
    if (gpu) resting = window.setTimeout(() => { resting = 0; gpu?.(true); gpu = null; }, REST_MS);
  };
  whenOpen(terminal, () => {
    keepDomRendererGuards(terminal); keepPausedScroll(terminal);
    if (!onShownChange(terminal, next => { if (next) show(true); })) show(true);
  });
  const room = onRoom(terminal, show);
  return {
    set(enabled: boolean) {
      wanted = enabled;
      if (!enabled) { free(); drawOnGpu(terminal, false); return; }
      wait();
      if (shown) attach(); else drawOnGpu(terminal, true);
    },
    dispose() { wanted = false; room.dispose(); free(); },
  };
}

// The first terminal on the GPU paid, in its opening frame, for what a window does once: looking up the terminal font and compiling the
// renderer's shaders, about 40 of its 90 ms. Once the settings are in and the window is idle, a small terminal opened out of sight does both
// beforehand and is disposed in the next idle moment; not when the DOM renderer is chosen or a terminal already draws on the GPU.
let warmed = false;
export function warmGpuRenderer() {
  if (warmed || typeof requestIdleCallback !== 'function') return;
  warmed = true;
  requestIdleCallback(() => {
    if (current !== 'gpu' || active) return;
    const host = document.body.appendChild(document.createElement('div'));
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:320px;height:80px;contain:strict;visibility:hidden;pointer-events:none';
    const terminal = new Terminal({ fontFamily: document.documentElement.dataset.terminalFontFamily || terminalFontFamily(), fontSize: 13, lineHeight: 1.3,
      ...terminalOptions, allowTransparency: true, theme: terminalTheme() });
    const addon = new WebglAddon();
    try { terminal.loadAddon(addon); terminal.open(host); } catch { /* Without WebGL there is nothing to start. */ }
    requestIdleCallback(() => { terminal.dispose(); endContext(addon); host.remove(); });
  });
}
