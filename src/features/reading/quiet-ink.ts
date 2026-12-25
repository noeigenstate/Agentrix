import { spread } from '../../shared/held-turns.ts';

// Words said on the way are in a quieter ink than an answer (reading-flow.css, is-progress). As a round ends its last words become the answer, and a new ink
// has the style of every element in them worked out again: 10 ms and more for a long reply, in the frame that also draws its end. So the reply keeps the
// quiet ink until the next frames, where the blocks in view take the new one together, and those out of view after it, a few in each frame.
const QUIET = 'data-quiet';

// views: tells which blocks are in view, while that is asked.
type Ending = { reply: HTMLElement; views?: IntersectionObserver; stopRest: () => void };
// The replies still in the quiet ink. Several projects often end together: one of them takes the new ink in each frame, since all in one took 50 ms with six.
// Which of its blocks are in view is told by an observer, from the layout the frame makes anyway: read here, among the drawings of the other replies, each
// place had the page laid out once more in that frame, 11 to 17 ms with eight.
const ending = new Set<Ending>();
let frame = 0;

function brightenNext() {
  frame = 0;
  const [next] = ending;
  if (!next) return;
  ending.delete(next);
  if (ending.size) frame = requestAnimationFrame(brightenNext);
  const { reply } = next, blocks = [...reply.children];
  if (!blocks.length) { reply.removeAttribute(QUIET); return; }
  // An error leaves the reply not in the quiet ink.
  try {
    // The first news tells of every block it watches.
    const views = next.views = new IntersectionObserver(seen => { views.disconnect(); next.views = undefined; takeInk(next, seen); }, { root: reply.closest('.reading-scroll') });
    for (const block of blocks) views.observe(block);
  } catch (error) { reply.removeAttribute(QUIET); throw error; }
}
function takeInk(own: Ending, seen: readonly IntersectionObserverEntry[]) {
  const rest = seen.filter(({ isIntersecting }) => !isIntersecting).map(({ target }) => target as HTMLElement);
  for (const block of rest) block.setAttribute(QUIET, '');
  own.stopRest = spread(rest, block => block.removeAttribute(QUIET), { load: block => block.getElementsByTagName('*').length + 1 });
  own.reply.removeAttribute(QUIET);
}

/** Call it in the commit that takes the quiet ink from the reply, before anything reads the layout. Returns what ends it at once. */
export function brighten(reply: HTMLElement) {
  const own: Ending = { reply, stopRest: () => {} };
  reply.setAttribute(QUIET, '');
  ending.add(own);
  frame ||= requestAnimationFrame(brightenNext);
  return () => {
    if (ending.delete(own) && !ending.size) { cancelAnimationFrame(frame); frame = 0; }
    own.views?.disconnect(); own.stopRest();
    reply.removeAttribute(QUIET);
    for (const block of reply.children) block.removeAttribute(QUIET);
  };
}
