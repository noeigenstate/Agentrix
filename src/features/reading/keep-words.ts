import { MESSAGE_JUMP } from '../../shared/message-jump.ts';
import { scrollKey } from './useStickToBottom.ts';

// As a question is answered its buttons go and its list is text again, at another height. The words around it are laid out anew then, so the browser has nothing to hold: the
// words at the top of a reader's view are looked up again by what they say and put back, before the frame is drawn. A view at its end follows that (useStickToBottom).
// The same as a project opens or goes back to the overview: in the first frame at the card's new width the browser holds nothing yet (useProjectFocusMotion.ts).
const PARTS = '.reading-markdown > *, .reading-markdown li, .reading-user', AT_END = 40;
export type Mark = { view: HTMLElement; part: HTMLElement; words: string; at: number; left?: boolean };
const partsOf = (view: HTMLElement) => [...view.querySelectorAll<HTMLElement>(PARTS)];
// A card on its way is drawn scaled, its scroll is not.
function topIn(view: HTMLElement, part: HTMLElement) {
  const { top, height } = view.getBoundingClientRect();
  return (part.getBoundingClientRect().top - top) / (height / view.offsetHeight || 1);
}

function markOf(view: HTMLElement): Mark | null {
  if (view.scrollHeight - view.clientHeight - view.scrollTop <= AT_END) return null;
  const { top } = view.getBoundingClientRect(), part = partsOf(view).find(one => { const box = one.getBoundingClientRect(); return box.height > 0 && box.top >= top; });
  return part ? { view, part, words: part.textContent ?? '', at: topIn(view, part) } : null;
}

/** The words at the top of each view now. before: those of the trip before, which stand for the place as long as the reader has not moved the view: on the
 * way other words can come first, and the browser does not make up for every turn that takes its new height. */
export const markWords = (views: Iterable<HTMLElement>, before: readonly Mark[] = []) => [...views].flatMap(view => {
  const mark = markOf(view), last = mark && before.find(one => one.view === view && one.part.isConnected && !one.left);
  return last && Math.abs(topIn(view, last.part) - last.at) < view.clientHeight ? last : mark ?? [];
});

function putBack(marks: readonly Mark[]) {
  for (const { view, part, words, at } of marks) {
    // Made anew they are looked up by what they say. Words said twice: the ones nearest to where they were.
    const found = part.isConnected ? [part] : partsOf(view).filter(one => one.textContent === words);
    const off = found.map(one => topIn(view, one) - at).sort((a, b) => Math.abs(a) - Math.abs(b))[0];
    if (off !== undefined && Math.abs(off) > 1) view.scrollTo({ top: view.scrollTop + off, behavior: 'instant' });
  }
}

// What may move the view: a gesture in it, or a jump to a message.
const MOVES = ['wheel', 'touchmove', 'pointerdown', 'keydown', MESSAGE_JUMP];
let trip: AbortController | undefined;
/** Puts the words back once, in the frame that lays their views out at another size: as the sizes are told. In an animation frame the turns held out of sight
 * just above the view (held-turns.ts) still have the height they had, and would move the words after it. */
export function putWords(marks: readonly Mark[]) {
  trip?.abort(); trip = undefined;
  if (!marks.length) return;
  const { signal } = trip = new AbortController(), observer = new ResizeObserver(() => { observer.disconnect(); putBack(marks); });
  signal.addEventListener('abort', () => observer.disconnect());
  for (const mark of marks) {
    const moved = (event: Event) => { if (event.type !== 'keydown' || scrollKey(event as KeyboardEvent)) mark.left = true; };
    for (const name of MOVES) mark.view.addEventListener(name, moved, { passive: true, signal });
    observer.observe(mark.view);
  }
}

/** Called as the open questions are about to change, with the page still as it was. */
export function keepWords() {
  const views = new Set([...globalThis.document?.querySelectorAll?.('.reading-options') ?? []].flatMap(box => box.closest<HTMLElement>('.reading-scroll') ?? []));
  const marks = markWords(views);
  if (marks.length) requestAnimationFrame(() => putBack(marks));
}
