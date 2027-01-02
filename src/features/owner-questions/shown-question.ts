// The question or request whose buttons the left column on screen shows now: the conversation then leads there and has none of its own for it, and has them back
// as soon as the column's are gone.
import { keepWords } from '../reading/keep-words.ts';

type Shown = { projectId: string; key: string };
let shown: Shown | null = null;
const listeners = new Set<() => void>();
function show(next: Shown | null) {
  if (shown === next) return;
  keepWords();
  shown = next;
  listeners.forEach(listener => listener());
}

export const followQuestionInColumn = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** The key of the question this project's column shows with its answers, or null. */
export const questionInColumn = (projectId: string) => shown?.projectId === projectId ? shown.key : null;
/** The project whose column shows the card of this key with its buttons, or null. */
export const columnWith = (key: string) => shown?.key === key ? shown.projectId : null;

/** A column has the card open, with these buttons: it counts from when they have a size (the column of an opening project is laid out only once it is shown)
 * until they lose it or the card goes. Told in a task of its own, so that the words keepWords puts back are in their place in the very next frame. */
export function showInColumn(projectId: string, key: string, buttons: Element) {
  const here = { projectId, key };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const leave = () => { if (shown === here) show(null); };
  const observer = new ResizeObserver(entries => {
    const stands = entries.at(-1)!.contentRect.height > 0;
    clearTimeout(timer);
    timer = setTimeout(() => stands ? show(here) : leave());
  });
  observer.observe(buttons);
  return () => { observer.disconnect(); clearTimeout(timer); leave(); };
}
