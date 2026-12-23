// The strip at a split's top where the pointer brings out its corner tools (grip, restart, close): a little taller than they are, so reaching for them keeps them.
const EDGE = 44;

// Marks the split whose top edge the pointer is at (data-tools-near, which workspace.css shows the tools by) and returns what stops it. The mark is written
// to the page itself, and only as the pointer comes to an edge or leaves it: moving the mouse renders nothing. Nothing lies over the strip, so its words
// are selected and clicked as any others, and a selection dragged up into it does not bring the tools under the pointer.
export function watchSplitEdges(grid: HTMLElement) {
  let near: HTMLElement | null = null;
  const mark = (split: HTMLElement | null) => {
    if (split === near) return;
    if (near) delete near.dataset.toolsNear;
    if (split) split.dataset.toolsNear = '';
    near = split;
  };
  const move = (event: PointerEvent) => {
    const split = (event.target as Element).closest<HTMLElement>('.terminal-split');
    if (!split || event.clientY - split.getBoundingClientRect().top > EDGE) mark(null);
    else if (!event.buttons) mark(split);
  };
  const leave = () => mark(null);
  grid.addEventListener('pointermove', move);
  grid.addEventListener('pointerleave', leave);
  return () => { grid.removeEventListener('pointermove', move); grid.removeEventListener('pointerleave', leave); leave(); };
}
