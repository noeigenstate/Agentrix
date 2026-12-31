import { motionReduced } from './motion.ts';

// Told to the view a message is in, before the app goes to it: a view that follows its end lets go for it as for the reader's own scrolling
// (useStickToBottom.ts), where it would go back to the end as soon as the glide stops.
export const MESSAGE_JUMP = 'agentrix-jump';
/** Goes to a message at the reader's word (需要你决定, a quote): to the middle of its view, at once when it is far or motion is reduced. */
export function jumpToMessage(message: HTMLElement, far = false) {
  message.dispatchEvent(new Event(MESSAGE_JUMP, { bubbles: true }));
  message.scrollIntoView({ block: 'center', behavior: far || motionReduced() ? 'instant' : 'smooth' });
}

// How many views away a message is far, the longest a glide takes, and how long the place is checked once there (ms). AT_END: as near the end as this, the
// view follows its end instead (useStickToBottom.ts).
const FAR_VIEWS = 2, GLIDE_MS = 1500, SETTLE_MS = 500, AT_END = 40;

// The scroll that has the message in the middle of its view, and the view's end. An opening card is drawn scaled, its scroll is not.
function middleOf(message: HTMLElement, view: HTMLElement) {
  const box = view.getBoundingClientRect(), at = message.getBoundingClientRect(), end = view.scrollHeight - view.clientHeight;
  const off = (at.top + at.height / 2 - box.top - box.height / 2) / (box.height / view.offsetHeight || 1);
  return { to: Math.max(0, Math.min(end, view.scrollTop + off)), end };
}

/** Goes to a quote's message, a far one at once, and puts the view on it again while what is around it takes its real height, for half a second at most.
 * `way` is over then, or as soon as somebody ends it (a gesture of the reader). */
export function goToMessage(message: HTMLElement, view: HTMLElement, way: AbortController) {
  const { signal } = way, { to, end } = middleOf(message, view), off = Math.abs(to - view.scrollTop), far = off > FAR_VIEWS * view.clientHeight;
  const glides = off > 1 && !far && !motionReduced(), over = () => way.abort();
  let timer = setTimeout(over, glides ? GLIDE_MS : SETTLE_MS);
  signal.addEventListener('abort', () => clearTimeout(timer));
  jumpToMessage(message, far);
  if (end - to <= AT_END) return;
  const settle = () => { clearTimeout(timer); timer = setTimeout(over, SETTLE_MS); keepInMiddle(message, view, way); };
  if (glides) view.addEventListener('scrollend', settle, { once: true, signal }); else settle();
}

function keepInMiddle(message: HTMLElement, view: HTMLElement, way: AbortController) {
  let frame = 0;
  const put = () => {
    const { to, end } = middleOf(message, view);
    // Taken to its end meanwhile (a message sent, a request that came), the view is no longer the quote's.
    if (!message.isConnected || end - view.scrollTop <= 1) way.abort();
    else if (Math.abs(to - view.scrollTop) > 1) view.scrollTo({ top: to, behavior: 'instant' });
  };
  // Once more in the next frame, where the room's history adds its own height to the scroll (RoomHistory keepPlace).
  const sizes = new ResizeObserver(() => { put(); if (!way.signal.aborted) frame ||= requestAnimationFrame(() => { frame = 0; put(); }); });
  way.signal.addEventListener('abort', () => { sizes.disconnect(); cancelAnimationFrame(frame); });
  for (const part of [view, ...view.children]) sizes.observe(part);
}

// The message a quote is after, told to its view in the press of 显示更早的对话 the quote makes for it; the view answers whether that brought anything.
type Sought = { id: string; ended: AbortSignal; answer?: Promise<boolean> };
let sought: Sought | null = null;
export const soughtMessage = () => sought;
export function pressFor(earlier: HTMLButtonElement, id: string, ended: AbortSignal) {
  const ask: Sought = sought = { id, ended };
  try { earlier.click(); } finally { sought = null; }
  return ask.answer;
}
