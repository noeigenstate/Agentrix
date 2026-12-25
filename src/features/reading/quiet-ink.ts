import { spread } from '../../shared/held-turns.ts';

// Words said on the way are in a quieter ink than an answer (reading-flow.css, is-progress). As a round ends its last words become the answer, and a new ink
// has the style of every element in them worked out again: 10 ms and more for a long reply, in the frame that also draws its end. So the reply keeps the
// quiet ink until the next frame, where the blocks in view take the new one together, and those out of view after it, a few in each frame.
const QUIET = 'data-quiet';

type Ending = { reply: HTMLElement; stopRest: () => void };
// The replies still in the quiet ink. Several projects often end together: one of them takes the new ink in each frame, since all in one took 50 ms with six,
// and a place read after another reply's marks were written had the page laid out again.
const ending = new Set<Ending>();
let frame = 0;

function brightenNext() {
  frame = 0;
  const [next] = ending;
  if (!next) return;
  ending.delete(next);
  const { reply } = next;
  // An error leaves neither this reply nor the ones after it in the quiet ink.
  try {
    const view = (reply.closest('.reading-scroll') ?? document.documentElement).getBoundingClientRect();
    // All the places are read before the first mark is written.
    const rest = ([...reply.children] as HTMLElement[]).filter(block => {
      const { top, bottom } = block.getBoundingClientRect();
      return bottom < view.top || top > view.bottom;
    });
    for (const block of rest) block.setAttribute(QUIET, '');
    next.stopRest = spread(rest, block => block.removeAttribute(QUIET), { load: block => block.getElementsByTagName('*').length + 1 });
  } finally {
    reply.removeAttribute(QUIET);
    if (ending.size) frame = requestAnimationFrame(brightenNext);
  }
}

/** Call it in the commit that takes the quiet ink from the reply, before anything reads the layout. Returns what ends it at once. */
export function brighten(reply: HTMLElement) {
  const own: Ending = { reply, stopRest: () => {} };
  reply.setAttribute(QUIET, '');
  ending.add(own);
  frame ||= requestAnimationFrame(brightenNext);
  return () => {
    if (ending.delete(own) && !ending.size) { cancelAnimationFrame(frame); frame = 0; }
    own.stopRest();
    reply.removeAttribute(QUIET);
    for (const block of reply.children) block.removeAttribute(QUIET);
  };
}
