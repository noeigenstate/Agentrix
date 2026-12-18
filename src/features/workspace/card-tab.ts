// A small card shows only the end of its conversation and keeps it pinned there, so a Tab that lands on something the card's scroll hides
// leaves the focus out of sight. For one Tab press, whatever a card's conversation hides is taken out of the order; the browser then moves
// the focus to the next thing in sight, and the order is put back as it was.
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

export function skipUnseenOnTab(card: Element, later: (run: () => void) => void = run => setTimeout(run)) {
  // Every size first, then the writes: one layout for the whole step.
  const unseen: [HTMLElement, string | null][] = [];
  for (const scroller of card.querySelectorAll('.reading-scroll')) {
    const view = scroller.getBoundingClientRect();
    for (const item of scroller.querySelectorAll<HTMLElement>(FOCUSABLE)) {
      if (item.tabIndex < 0) continue;
      const box = item.getBoundingClientRect();
      if (box.bottom <= view.top || box.top >= view.bottom) unseen.push([item, item.getAttribute('tabindex')]);
    }
  }
  if (!unseen.length) return;
  for (const [item] of unseen) item.tabIndex = -1;
  later(() => { for (const [item, was] of unseen) if (was === null) item.removeAttribute('tabindex'); else item.setAttribute('tabindex', was); });
}
