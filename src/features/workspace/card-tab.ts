// A small card shows only the end of its conversation and keeps it pinned there, so a Tab that lands on something the card's scroll hides
// leaves the focus out of sight. For one Tab press, whatever a card's conversation hides is taken out of the order; the browser then moves
// the focus to the next thing in sight, and the order is put back as it was.
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

type Later = (run: () => void) => void;

export function skipUnseenOnTab(cards: Element | Iterable<Element>, later: Later = run => setTimeout(run)) {
  // Every size of every card first, then the writes: one layout for the whole step.
  const unseen: [HTMLElement, string | null][] = [];
  for (const card of Symbol.iterator in cards ? cards : [cards]) {
    for (const scroller of card.querySelectorAll('.reading-scroll')) {
      const view = scroller.getBoundingClientRect();
      for (const item of scroller.querySelectorAll<HTMLElement>(FOCUSABLE)) {
        if (item.tabIndex < 0) continue;
        const box = item.getBoundingClientRect();
        if (box.bottom <= view.top || box.top >= view.bottom) unseen.push([item, item.getAttribute('tabindex')]);
      }
    }
  }
  if (!unseen.length) return;
  for (const [item] of unseen) item.tabIndex = -1;
  later(() => { for (const [item, was] of unseen) if (was === null) item.removeAttribute('tabindex'); else item.setAttribute('tabindex', was); });
}

// The small cards of each page, heard by one listener on that page: a Tab into a card from the one before or after it also passes over what the
// card hides, and the cards are read together before any is written.
const pages = new Map<Document, { cards: Set<Element>; onKey: (event: KeyboardEvent) => void }>();

export function skipUnseenInCard(card: Element) {
  const page = card.ownerDocument;
  let heard = pages.get(page);
  if (!heard) {
    const cards = new Set<Element>();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Tab' && !event.defaultPrevented) skipUnseenOnTab(cards); };
    heard = { cards, onKey };
    pages.set(page, heard);
    page.addEventListener('keydown', onKey, true);
  }
  heard.cards.add(card);
  const own = heard;
  return () => {
    own.cards.delete(card);
    if (own.cards.size || pages.get(page) !== own) return;
    pages.delete(page);
    page.removeEventListener('keydown', own.onKey, true);
  };
}
