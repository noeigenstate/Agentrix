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

const FLASH_MS = 1200, SHOWN_FRAMES = 60;
export const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
/** Lights what was gone to for a moment, so the eye finds it. */
export function lightMessage(target: HTMLElement) {
  target.classList.add('is-flash');
  setTimeout(() => target.classList.remove('is-flash'), FLASH_MS);
}

// Where a message is looked for, each read anew with every step: the conversation's 显示更早的对话, the message and its id. drawn: how many messages there are,
// which tells whether a press brought anything in a view that does not answer it; without it such a press ends the search.
type Search = { earlier: () => HTMLButtonElement | null | undefined; find: () => HTMLElement | null | undefined; idOf: () => string; drawn?: () => number };
/** Brings a message a conversation has not drawn into it, a step with each press of its 显示更早的对话: the view loads the earlier parts one by one and draws up
 * to the message once it has it (useVisibleTail.ts reach). null: it is not there, a part could not be loaded, or the reader ended it. */
export async function bringIn({ earlier: button, find, idOf, drawn }: Search, ended: AbortSignal) {
  while (!ended.aborted) {
    const earlier = button();
    if (!earlier) return null;
    // A page asked for by the reader's own scrolling is on its way.
    if (earlier.disabled) await nextFrame();
    else {
      const before = drawn?.(), answer = pressFor(earlier, idOf(), ended);
      if (answer ? !await answer : drawn?.() === before) return null;
      if (answer) await nextFrame();
    }
    const found = find();
    if (found) return found;
  }
  return null;
}

let newest: AbortController | undefined;
/** Goes to the first of these messages there is in a pane's conversation and lights it, for a click from outside that conversation. The pane may just have been
 * picked, and the message may be above what is drawn. Anything the reader does meanwhile ends it. Whether it got there. */
export async function revealMessage(paneId: string, ids: readonly string[]) {
  newest?.abort();
  const way = newest = new AbortController(), { signal } = way;
  for (const name of ['wheel', 'touchmove', 'pointerdown', 'keydown']) document.addEventListener(name, () => way.abort(), { capture: true, passive: true, signal });
  const pane = () => document.querySelector<HTMLElement>(`[data-terminal-id="${CSS.escape(paneId)}"]`);
  const drawn = (id: string) => pane()?.querySelector<HTMLElement>(['reading', 'room'].map(kind => `[data-${kind}-entry="${CSS.escape(id)}"]`).join()) ?? null;
  for (let frame = 0; frame < SHOWN_FRAMES && !pane()?.getClientRects().length; frame++) await nextFrame();
  await nextFrame();
  let target = ids.map(drawn).find(Boolean) ?? null;
  const earlier = () => pane()?.querySelector<HTMLButtonElement>('.conversation-feed > .reading-earlier');
  for (const id of ids) target ??= await bringIn({ earlier, find: () => drawn(id), idOf: () => id }, signal) ?? null;
  if (!target || signal.aborted) { way.abort(); return false; }
  const view = target.closest<HTMLElement>('.reading-scroll');
  lightMessage(target);
  // Folded with its round's words it has no place yet: lit, it is unfolded (round-notes.ts openOnJump).
  if (!target.getClientRects().length) await nextFrame();
  if (view) goToMessage(target, view, way); else { jumpToMessage(target); way.abort(); }
  return true;
}

// The sidebars that have a project's tasks now, by their numbers and whichever tab is open: a letter's line leads back only to a task that is there.
type TaskOffer = { projectId: string; numbers: readonly number[]; show: (no: number) => void };
const offers = new Set<TaskOffer>(), watchers = new Set<() => void>();
const offerOf = (projectId: string, no: number | null) => no === null ? undefined : [...offers].find(offer => offer.projectId === projectId && offer.numbers.includes(no));
/** A sidebar offers its project's tasks for as long as it is shown; gives what takes the offer back. */
export function offerTasks(projectId: string, numbers: readonly number[], show: (no: number) => void) {
  const offer = { projectId, numbers, show }, tell = () => watchers.forEach(watcher => watcher());
  offers.add(offer); tell();
  return () => { offers.delete(offer); tell(); };
}
export const watchTasks = (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; };
export const leadsToTask = (projectId: string, no: number | null) => !!offerOf(projectId, no);
export const showTask = (projectId: string, no: number) => offerOf(projectId, no)?.show(no);

// The columns on screen that light a task, and the task asked for while its column was behind another tab or still loading.
const columns = new Map<string, (no: number) => void>();
let waiting: { projectId: string; no: number } | null = null;
/** Asks a project's column for a task: at once, or as soon as the column is on screen. */
export function askForTask(projectId: string, no: number) {
  const light = columns.get(projectId);
  waiting = light ? null : { projectId, no };
  light?.(no);
}
/** A column takes what is asked of it for as long as it is on screen; gives what ends that. */
export function onTaskAsked(projectId: string, light: (no: number) => void) {
  columns.set(projectId, light);
  if (waiting?.projectId === projectId) askForTask(projectId, waiting.no);
  return () => { if (columns.get(projectId) === light) columns.delete(projectId); };
}
