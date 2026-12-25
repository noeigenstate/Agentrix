import { findPathCandidates } from '../terminal/terminal-links.ts';

// The frame of a project in use (workbench.css, files.css: round panels, their edges and lift) is drawn by shaders the overview never needs. Chromium compiles
// them as they are first drawn, again after each start, and that held a frame of the first project's flight for some 70 ms. Once the settings are in and the
// window is idle, the same frame is drawn once, too faint to see, and taken away again.
let warmed = false;
export function warmProjectFrame() {
  if (warmed || typeof requestIdleCallback !== 'function') return;
  warmed = true;
  requestIdleCallback(() => {
    if (document.querySelector('.app-shell.focus-mode')) return;
    const box = (name: string, ...inside: HTMLElement[]) => { const node = document.createElement('div'); node.className = name; node.append(...inside); return node; };
    const frame = box('focus-mode frame-warmup', box('workspace-layout', box('focus-sidebar'), box('main-workspace')));
    frame.setAttribute('aria-hidden', 'true');
    document.body.append(frame);
    // Drawn in the coming frame; the idle moment after the next one finds it done.
    requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(() => { frame.remove(); requestIdleCallback(warmWords); })));
  });
}

// What the first conversation drawn needs once in each run: the languages the system knows, its numbers, its way to write a time of day, and the table that tells
// links from words. Made as a project first opened, they held that frame for some 17 ms. Each piece has an idle moment of its own, and only one with room for
// it: the milliseconds it may take.
const WORDS: [room: number, make: () => unknown][] = [
  [25, () => Intl.DateTimeFormat.supportedLocalesOf('en')],
  [8, () => new Intl.NumberFormat()],
  [8, () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })],
  [15, () => findPathCandidates('')],
];
// While something on the page moves, its idle moments are shorter than a frame: asked again after a rest, not in each of them, and
// only a few times in all. What is not made ahead is made by the first conversation, as it was before.
const REST_MS = 1000;
let made = 0, tries = 5;
function warmWords(idle: IdleDeadline) {
  // A project opened meanwhile has them made by its own conversation.
  if (made === WORDS.length || document.querySelector('.app-shell.focus-mode')) return;
  const [room, make] = WORDS[made];
  if (idle.timeRemaining() < room) { if (--tries) setTimeout(() => requestIdleCallback(warmWords), REST_MS); return; }
  made++; make();
  requestIdleCallback(warmWords);
}
