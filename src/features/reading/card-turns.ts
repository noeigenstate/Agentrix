import { flushSync } from 'react-dom';

// The replies being written in the overview's small cards take turns: each is drawn again at most once a CARD_PACE, and one frame draws one of them, the one that
// has waited longest. A second goes with it only once it is LATE, where frames are few (a remote screen's 32 a second). One timer and one frame serve all of
// them, and neither is set while no reply waits. A window that is hidden draws no frame, so they wait there until it shows. All times are performance.now()'s:
// the computer's clock can be set back, and a reply would wait until it had caught up.
/** While an answer is still being written, its words are laid out again at most this often (ms), as a terminal's screen is read. */
export const PACE = 100;
/** The same in one of the overview's small cards: with several projects at work their drawing is most of what the window costs. */
export const CARD_PACE = 200;
const LATE = CARD_PACE + 50;
// How far past the overview's edge (px) a card is drawn already, so it scrolls in with its newest words.
const REACH = 200;

// card: the scroller the reply is in. since: when it was last drawn.
type Turn = { card: HTMLElement; since: number; draw: () => void };
const waiting = new Set<Turn>();
// The cards with replies being written: how many, and whether the card is in view: taken as in view until the observer has looked.
const cards = new Map<Element, { replies: number; seen: boolean }>();
let timer: ReturnType<typeof setTimeout> | undefined, rings = 0, frame = 0;
let views: IntersectionObserver | undefined, openings: MutationObserver | undefined;

// A project's card behind an opened one is taken off the page by its slot (App.tsx).
const away = (card: Element) => card.closest<HTMLElement>('.project-slot')?.style.display === 'none';
/** Whether an element stands in the opened project. */
export const opened = (inside: Element | null | undefined) => !!inside?.closest?.('.focus-mode') && !away(inside);
const draws = ({ card }: Turn) => cards.get(card)?.seen !== false && !away(card);

// One that throws is reported as the uncaught error it is, and keeps no other from its turn.
const drawOne = ({ draw }: Turn) => { try { draw(); } catch (error) { reportError(error); } };
function drawAll(turns: readonly Turn[]) {
  for (const turn of turns) waiting.delete(turn);
  // In this very frame, and all of them in one commit.
  try { if (turns.length) flushSync(() => turns.forEach(drawOne)); } finally { arrange(); }
}
function rest() {
  clearTimeout(timer); timer = undefined;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
}
function arrange() {
  if (frame) return;
  const next = Math.min(...[...waiting].filter(draws).map(({ since }) => since)) + CARD_PACE;
  if (next === Infinity) { rest(); return; }
  if (timer !== undefined && rings <= next) return;
  clearTimeout(timer); timer = undefined; rings = next;
  const wait = Math.ceil(next - performance.now()), ask = () => { timer = undefined; frame = requestAnimationFrame(takeTurns); };
  if (wait > 0) timer = setTimeout(ask, wait); else ask();
}
function takeTurns() {
  frame = 0;
  const now = performance.now(), due = [...waiting].filter(turn => turn.since + CARD_PACE <= now && draws(turn)).sort((a, b) => a.since - b.since);
  drawAll(due.slice(0, due[1] && due[1].since + LATE <= now ? 2 : 1));
}
// A card that is opened, or that a search no longer hides, has all its words before its first frame: told right after the commit that shows it. Those that
// come back as a project is closed (the shell's class changes) take turns: all in one commit would hold up the first frame of the motion.
function cardsShown(changes: MutationRecord[]) {
  const back = changes.some(({ attributeName }) => attributeName === 'class') ? []
    : changes.filter(({ oldValue }) => oldValue?.includes('display: none')).map(({ target }) => target);
  drawAll([...waiting].filter(({ card }) => opened(card) || !away(card) && back.includes(card.closest('.project-slot')!)));
}

/** A reply being written is in the card: the card is watched until as many have left it (leaveTurns). */
export function joinTurns(card: HTMLElement) {
  const known = cards.get(card);
  if (known) { known.replies++; return; }
  cards.set(card, { replies: 1, seen: true });
  views ??= new IntersectionObserver(seen => {
    for (const { target, isIntersecting } of seen) { const entry = cards.get(target); if (entry) entry.seen = isIntersecting; }
    arrange();
  }, { scrollMargin: `${REACH}px` } as IntersectionObserverInit);
  views.observe(card);
  openings ??= new MutationObserver(cardsShown);
  openings.observe(card.closest('.app-shell')!, { attributeFilter: ['class'] });
  // From one opened project straight to another, and in a search, only the slots change.
  openings.observe(card.closest('.project-slot')!, { attributeFilter: ['style'], attributeOldValue: true });
}

/** The small card a reply is in, or null for one in an opened project or outside the overview, which keeps a pace of its own. */
export const smallCard = (reply: Element | null | undefined) =>
  reply?.closest?.('.app-shell:not(.focus-mode) .project-slot') ? reply.closest<HTMLElement>('.reading-scroll') : null;

/** The card a reply is in while another project is opened over it, or null: told of its own opening, it is drawn with all it has. */
export const coveredCard = (reply: Element | null | undefined) =>
  reply?.closest?.('.focus-mode') && away(reply) ? reply.closest<HTMLElement>('.reading-scroll') : null;

/** Waits for the turn of a card that was joined to draw words last drawn at `since`. Returns what gives the turn up. */
export function takeTurn(card: HTMLElement, since: number, draw: () => void) {
  const turn = { card, since, draw };
  waiting.add(turn); arrange();
  return () => { if (waiting.delete(turn) && !waiting.size) rest(); };
}

/** A reply of the card is written, or gone: with its last one nothing of the card is watched any more. */
export function leaveTurns(card: Element | null) {
  const known = card && cards.get(card);
  if (!known) return;
  if (!--known.replies) { cards.delete(card); views?.unobserve(card); }
  arrange();
  if (cards.size) return;
  views?.disconnect(); openings?.disconnect(); views = openings = undefined;
}
