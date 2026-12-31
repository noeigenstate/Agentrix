// The list takes a column of the page as it opens and gives it back as it closes. The words above a reader's place then wrap into more lines or fewer, and
// a conversation tells the browser to hold no place (reading.css, overflow-anchor): what stands at its top is put back there, before the frame is drawn.
// One at its end is kept there by useStickToBottom.
const PARTS = '[data-reading-entry], .reading-markdown > *, li', LINE = 24, AT_END = 40;
type Mark = { view: HTMLElement; width: number; part: Element; share: number; at: number };

function markOf(view: HTMLElement): Mark | null {
  if (view.scrollHeight - view.clientHeight - view.scrollTop <= AT_END) return null;
  const { top } = view.getBoundingClientRect(), line = top + LINE;
  let found: { part: Element; box: DOMRect } | null = null;
  for (const part of view.querySelectorAll(PARTS)) {
    const box = part.getBoundingClientRect();
    if (!box.height || box.bottom <= line) continue;
    // The smallest part the line runs through, or the first one under it.
    if (box.top <= line) found = { part, box }; else { found ??= { part, box }; break; }
  }
  if (!found) return null;
  const { part, box } = found, share = Math.max(0, (line - box.top) / box.height);
  return { view, width: view.clientWidth, part, share, at: box.top + share * box.height - top };
}

let waits = false;
// Called as the list is about to open or close, with the page still as it was.
export function keepPlaces() {
  if (waits) return;
  const marks = [...document.querySelectorAll<HTMLElement>('.reading-scroll')].flatMap(view => markOf(view) ?? []);
  if (!marks.length) return;
  waits = true;
  requestAnimationFrame(() => {
    waits = false;
    for (const { view, width, part, share, at } of marks) {
      if (view.clientWidth === width || !view.clientWidth || !part.isConnected) continue;
      const box = part.getBoundingClientRect(), off = box.top + share * box.height - view.getBoundingClientRect().top - at;
      if (Math.abs(off) > 1) view.scrollTo({ top: view.scrollTop + off, behavior: 'instant' });
    }
  });
}
