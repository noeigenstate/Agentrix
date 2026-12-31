// As a question is answered its buttons go and its list is text again, at another height. The words around it are laid out anew then, so the browser has nothing to hold: the
// words at the top of a reader's view are looked up again by what they say and put back, before the frame is drawn. A view at its end follows that (useStickToBottom).
const PARTS = '.reading-markdown > *, .reading-markdown li, .reading-user', AT_END = 40;
type Mark = { view: HTMLElement; words: string; at: number };
const partsOf = (view: HTMLElement) => [...view.querySelectorAll<HTMLElement>(PARTS)];
const topIn = (view: HTMLElement, part: HTMLElement) => part.getBoundingClientRect().top - view.getBoundingClientRect().top;

function markOf(view: HTMLElement): Mark | null {
  if (view.scrollHeight - view.clientHeight - view.scrollTop <= AT_END) return null;
  const { top } = view.getBoundingClientRect(), part = partsOf(view).find(one => { const box = one.getBoundingClientRect(); return box.height > 0 && box.top >= top; });
  return part ? { view, words: part.textContent ?? '', at: topIn(view, part) } : null;
}

/** Called as the open questions are about to change, with the page still as it was. */
export function keepWords() {
  const views = new Set([...globalThis.document?.querySelectorAll?.('.reading-options') ?? []].flatMap(box => box.closest<HTMLElement>('.reading-scroll') ?? []));
  const marks = [...views].flatMap(view => markOf(view) ?? []);
  if (marks.length) requestAnimationFrame(() => {
    for (const { view, words, at } of marks) {
      // Words said twice: the ones nearest to where they were.
      const off = partsOf(view).filter(part => part.textContent === words).map(part => topIn(view, part) - at).sort((a, b) => Math.abs(a) - Math.abs(b))[0];
      if (off !== undefined && Math.abs(off) > 1) view.scrollTo({ top: view.scrollTop + off, behavior: 'instant' });
    }
  });
}
