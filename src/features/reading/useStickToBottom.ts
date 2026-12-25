import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { MESSAGE_JUMP } from '../../shared/message-jump.ts';

type ScrollMetrics = { scrollTop: number; scrollHeight: number; clientHeight: number };
type FollowState = { stuck: boolean; unseen: number };
const bottomDistance = (node: ScrollMetrics) => Math.max(0, node.scrollHeight - node.clientHeight - node.scrollTop);
const metrics = (node: HTMLElement): ScrollMetrics => ({ scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight });

// Content that shrank, or a view that grew, moves the top up by at most as much; the rest of an upward move in that frame is the reader's.
// Content that only grew (a reply being written) moves nobody, so all of it is theirs.
const movedUp = (current: ScrollMetrics, previous: ScrollMetrics) => current.scrollTop < previous.scrollTop
  - Math.max(0, previous.scrollHeight - current.scrollHeight) - Math.max(0, current.clientHeight - previous.clientHeight);

// The view as last drawn, with the last message in it and that message's place in the content: what lands or loads above moves the message, a reply
// growing under its first line does not.
type Drawn = ScrollMetrics & { last?: Element; place?: number };
const placeOf = (last: Element, view: ScrollMetrics) => last.getBoundingClientRect().top + view.scrollTop;
function drawn(view: ScrollMetrics, body: HTMLElement, known?: Element): Drawn {
  const last = known?.isConnected ? known : [...body.querySelectorAll?.('[data-reading-entry]') ?? []].at(-1);
  return { ...view, last, place: last && placeOf(last, view) };
}

// The reader is back at the end: as it is now, or as it was last drawn where more was written before the view was read. For the second nothing above may
// have moved, or the view was kept in place under them (an earlier page, a late picture): that is nobody's return.
function returned(current: ScrollMetrics, previous: Drawn) {
  if (movedUp(current, previous)) return false;
  if (bottomDistance(current) <= 40) return true;
  const { last, place } = previous, left = previous.scrollHeight - previous.clientHeight - current.scrollTop;
  return left <= 40 && left >= -1 && !!last?.isConnected && Math.abs(placeOf(last, current) - place!) <= 1;
}

// Layout changes and our own writes must not look like the reader scrolling up.
export function shouldStickToBottom(stuck: boolean, current: ScrollMetrics, previous: ScrollMetrics, ours: boolean, userInitiated: boolean): boolean {
  if (ours) return stuck;
  if (bottomDistance(current) <= 40) return true;
  return userInitiated && movedUp(current, previous) ? false : stuck;
}

const PAGING = ['PageUp', 'PageDown', 'Home', 'End'], SCROLLING = [...PAGING, 'ArrowUp', 'ArrowDown', ' '];
// A key that scrolls the view, 'up' or 'down', or null. A field keeps every key and a button or a link its own (Space, Enter, the arrows a menu moves
// by); the paging keys still scroll the view from them.
export function scrollKey(event: KeyboardEvent): 'up' | 'down' | null {
  const target = event.target as Element;
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || target.closest('input, textarea, select, [contenteditable="true"]')) return null;
  if (!(target.closest('button, a') ? PAGING : SCROLLING).includes(event.key)) return null;
  return ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey ? 'up' : 'down';
}

// A press on the view's own scrollbar. Text selection and tool buttons target its content, and are told without reading the layout.
export function onScrollbar(node: HTMLElement, event: PointerEvent) {
  return event.target === node && event.clientX >= node.getBoundingClientRect().right - Math.max(16, node.offsetWidth - node.clientWidth);
}

// Count only the suffix after retained entries: a loaded history page is not a new message.
export function countNewEntries(previous: ReadonlySet<string>, entries: readonly { id: string }[]): number {
  let arrived = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index].id.startsWith('pending:')) continue;
    if (previous.has(entries[index].id)) return arrived;
    arrived++;
  }
  return arrived;
}

// The same entries in the same places, each the same record or one of the same id: only their words changed.
const sameIds = (before: readonly { id: string }[], after: readonly { id: string }[]) =>
  before.length === after.length && after.every((entry, index) => entry === before[index] || entry.id === before[index].id);

// The ids of the entries shown now, kept in place from those before: a streamed piece adds nothing and a new message or an earlier page adds only
// its own, so a long conversation is not copied on every change. shown: the list those ids were read from; when only the words of its entries
// changed (the last one streaming), the ids are the same and none is looked up. A list that lost an entry, or had one in the middle replaced, is read whole.
export function seeEntries(seen: Set<string>, entries: readonly { id: string }[], shown?: readonly { id: string }[]): Set<string> {
  if (shown && seen.size === entries.length && sameIds(shown, entries)) return seen;
  for (let index = entries.length - 1; index >= 0 && !seen.has(entries[index].id); index--) seen.add(entries[index].id);
  for (let index = 0; index < entries.length && !seen.has(entries[index].id); index++) seen.add(entries[index].id);
  // The same count can still hide a swap ([a, b, c] to [a, x, c]): the members are looked up, without a copy, before the set is kept.
  return seen.size === entries.length && entries.every(entry => seen.has(entry.id)) ? seen : new Set(entries.map(entry => entry.id));
}

// What folds or unfolds words where it stands (展开全文, a card's head, a block's source, the rest of the files); a button that opens a popup is none.
const FOLDS = '[aria-expanded]:not([aria-haspopup]), [data-code-source], .file-cards-more';

// At once, also for the reader's own 跳到最新消息: a glide over a long conversation takes half a second. 'instant' overrides a stylesheet's scroll-behavior.
export function scrollToLatest(node: HTMLElement) {
  node.scrollTo({ top: node.scrollHeight, behavior: 'instant' });
}

// What is known of the view's scroll, new for each conversation. frame: our own write is in it; looking: the frame that reads the view after a scroll or a
// fold; fold: what the reader folds or unfolds in it, as it stood. selecting: the button is down on the content; moved: a scroll has not ended yet.
const newMotion = () => ({ frame: 0, looking: 0, fold: null as { button: Element; top: number; height: number } | null, userUntil: 0, dragging: false,
  selecting: false, moved: false, touchY: null as number | null, previous: null as Drawn | null });

export function useStickToBottom(container: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, entries: readonly { id: string }[], conversation: unknown) {
  const [state, setState] = useState<FollowState>({ stuck: true, unseen: 0 });
  const [readyFor, setReadyFor] = useState<unknown>(null);
  const owner = useRef(conversation);
  // The ids already seen, and the list they were read from (seeEntries).
  const current = useRef(state), seen = useRef(new Set<string>()), shown = useRef<readonly { id: string }[]>([]);
  const motion = useRef(newMotion());
  const update = useCallback((next: FollowState) => {
    if (next.stuck === current.current.stuck && next.unseen === current.current.unseen) return;
    current.current = next; setState(next);
  }, []);
  const pin = useCallback(() => {
    const node = container.current;
    if (!node || !current.current.stuck) return;
    const scroll = motion.current, now = metrics(node);
    if (bottomDistance(now) <= 1) { scroll.previous = now; return; }
    if (scroll.frame) cancelAnimationFrame(scroll.frame);
    scroll.frame = requestAnimationFrame(() => { scroll.frame = 0; });
    scrollToLatest(node);
    // Where the jump ends, known from the reading before it: the layout is not read back after the write. The browser may stop a fraction short of it.
    scroll.previous = { ...now, scrollTop: now.scrollHeight - now.clientHeight - 1 };
  }, [container]);
  const toBottom = useCallback(() => { update({ stuck: true, unseen: 0 }); pin(); }, [pin, update]);
  // Whether the end is followed right now, also before the view is drawn again.
  const following = useCallback(() => current.current.stuck, []);
  const holdPosition = useCallback(() => {
    const scroll = motion.current;
    if (scroll.frame) cancelAnimationFrame(scroll.frame);
    scroll.frame = requestAnimationFrame(() => { scroll.frame = 0; });
    // Only what the reader does from here on takes the view back to the end.
    if (scroll.looking) cancelAnimationFrame(scroll.looking);
    scroll.looking = 0; scroll.fold = null;
    update({ stuck: false, unseen: current.current.unseen });
  }, [update]);

  useLayoutEffect(() => {
    const node = container.current, body = content.current;
    if (!node || !body) return;
    const scroll = motion.current;
    owner.current = conversation; seen.current = new Set(); shown.current = []; setReadyFor(null);
    update({ stuck: true, unseen: 0 });
    scroll.previous = metrics(node);
    pin();
    // For a reader who has left the end, the size just drawn is kept (the layout is done here); one a look is still to compare with stays.
    const observer = new ResizeObserver(() => { if (current.current.stuck) pin(); else if (!scroll.looking) scroll.previous = drawn(metrics(node), body, scroll.previous?.last); });
    observer.observe(body); observer.observe(node);

    const recent = () => { scroll.userUntil = performance.now() + 1000; };
    const userInput = (up: boolean) => {
      recent();
      scroll.selecting = false;
      // After holdPosition any gesture is the reader's next move, also one back down in the same frame.
      if (scroll.frame && (up || !current.current.stuck)) { cancelAnimationFrame(scroll.frame); scroll.frame = 0; }
    };
    const lookSoon = () => { scroll.looking ||= requestAnimationFrame(look); };
    // The end coming back into view for a reader who has left it. Read once in the frame, after what the frame itself changes: read in each scroll event it
    // laid the page out there and, in every frame of a reply being written, once more after it.
    const look = () => {
      const { fold } = scroll, previous = scroll.previous!;
      scroll.looking = 0; scroll.fold = null;
      if (fold) { keepFold(fold); return; }
      if (current.current.stuck) return;
      const next = metrics(node), back = returned(next, previous);
      scroll.previous = drawn(next, body);
      if (!back) return;
      update({ stuck: true, unseen: 0 });
      // A scroll still going on takes the view the rest of the way as it ends (scrollend, which the browser always tells).
      if (!scroll.moved) pin();
    };
    // The reader folds or unfolds something: the view stays on it, where following the end would take what was just opened away. Read in the frame that
    // draws it, before its new size is reported (pin). Folded, its button stays under the pointer; the end is followed only while it is in view.
    const onClick = (event: Event) => {
      const button = (event.target as Element).closest?.(FOLDS);
      if (!button || !body.contains(button)) return;
      scroll.fold = { button, top: button.getBoundingClientRect().top, height: node.scrollHeight };
      lookSoon();
    };
    const keepFold = ({ button, top, height }: NonNullable<typeof scroll.fold>) => {
      const { stuck, unseen } = current.current;
      const moved = !stuck && button.isConnected && node.scrollHeight < height ? button.getBoundingClientRect().top - top : 0;
      if (moved) node.scrollTo({ top: node.scrollTop + moved, behavior: 'instant' });
      const next = metrics(node), atEnd = bottomDistance(next) <= 40;
      scroll.previous = drawn(next, body);
      update({ stuck: atEnd, unseen: atEnd ? 0 : unseen });
    };
    const onScroll = () => {
      const user = scroll.dragging || scroll.touchY !== null || performance.now() < scroll.userUntil;
      // The jump of our own pin, whose end is known: reading it here laid the page out once more in every frame of a reply being written.
      if (!user && !scroll.selecting && scroll.frame && current.current.stuck) return;
      scroll.moved = true;
      if (user) recent(); // Touchpad/touch inertia is still user scrolling.
      if (!current.current.stuck) { if (!scroll.frame) lookSoon(); return; }
      const next = metrics(node), previous = scroll.previous || next;
      // Selecting upward scrolls a few pixels a frame and tells no gesture: the first of them lets go, or each would be taken back to the end.
      const stuck = scroll.selecting ? !movedUp(next, previous) : shouldStickToBottom(true, next, previous, !!scroll.frame, user);
      scroll.previous = stuck ? next : drawn(next, body);
      update({ stuck, unseen: current.current.unseen });
    };
    const onWheel = (event: WheelEvent) => { if (event.deltaY) userInput(event.deltaY < 0); };
    const onKey = (event: KeyboardEvent) => { const key = scrollKey(event); if (key) userInput(key === 'up'); };
    const onPointer = (event: PointerEvent) => {
      if (onScrollbar(node, event)) { scroll.dragging = true; userInput(true); } else scroll.selecting = !event.button && event.pointerType !== 'touch';
    };
    const endPointer = () => {
      if (scroll.dragging) recent();
      scroll.dragging = false; scroll.selecting = false;
    };
    const onTouchStart = (event: TouchEvent) => { scroll.touchY = event.touches[0]?.clientY ?? null; };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y !== undefined && scroll.touchY !== null) userInput(y > scroll.touchY);
      scroll.touchY = y ?? null;
    };
    const endTouch = () => { recent(); scroll.touchY = null; };
    const onJump = () => userInput(true);
    // Our own pin ends in this event too, in every frame of a reply being written: it is at the end already, and reading that lays the page out.
    const onScrollEnd = () => {
      const { moved } = scroll;
      scroll.moved = false;
      if (moved && current.current.stuck) pin();
    };
    node.addEventListener('scroll', onScroll, { passive: true });
    node.addEventListener('scrollend', onScrollEnd);
    node.addEventListener('wheel', onWheel, { passive: true });
    node.addEventListener('keydown', onKey);
    node.addEventListener('click', onClick);
    node.addEventListener(MESSAGE_JUMP, onJump);
    node.addEventListener('pointerdown', onPointer);
    node.addEventListener('touchstart', onTouchStart, { passive: true });
    node.addEventListener('touchmove', onTouchMove, { passive: true });
    node.addEventListener('touchend', endTouch);
    node.addEventListener('touchcancel', endTouch);
    window.addEventListener('pointerup', endPointer);
    window.addEventListener('pointercancel', endPointer);
    return () => {
      observer.disconnect();
      for (const id of [scroll.frame, scroll.looking]) if (id) cancelAnimationFrame(id);
      Object.assign(scroll, newMotion());
      node.removeEventListener('scroll', onScroll);
      node.removeEventListener('scrollend', onScrollEnd);
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('keydown', onKey);
      node.removeEventListener('click', onClick);
      node.removeEventListener(MESSAGE_JUMP, onJump);
      node.removeEventListener('pointerdown', onPointer);
      node.removeEventListener('touchstart', onTouchStart);
      node.removeEventListener('touchmove', onTouchMove);
      node.removeEventListener('touchend', endTouch);
      node.removeEventListener('touchcancel', endTouch);
      window.removeEventListener('pointerup', endPointer);
      window.removeEventListener('pointercancel', endPointer);
    };
  }, [container, content, conversation, pin, update]);

  // What grows after the first layout is pinned by the ResizeObserver before paint; only the first layout of a conversation's entries pins here,
  // before it is revealed, so a change to the list never forces a layout of its own.
  useLayoutEffect(() => {
    const first = !seen.current.size, arrived = countNewEntries(seen.current, entries);
    seen.current = seeEntries(seen.current, entries, shown.current); shown.current = entries;
    if (!current.current.stuck && arrived) update({ stuck: false, unseen: current.current.unseen + arrived });
    if (first) pin();
    if (entries.length) setReadyFor(() => conversation);
    else setReadyFor(null);
  }, [entries, conversation, pin, update]);

  return { ...(owner.current === conversation ? state : { stuck: true, unseen: 0 }), ready: readyFor === conversation, toBottom, holdPosition, following };
}

// Copies the words and has the place they were asked at (a button, a card) say so at once, for a moment (say); a copy that failed takes it back and says why.
// Only the newest copy at a place counts: its moment starts anew, and what comes of an older one changes nothing.
const copies = new WeakMap<object, ReturnType<typeof setTimeout>>();
export function copyTold(place: object, text: string, say: (copied: boolean) => void, onError: (message: string) => void, ms = 1400) {
  clearTimeout(copies.get(place));
  const timer = setTimeout(() => say(false), ms);
  copies.set(place, timer); say(true);
  const refused = (error: string) => { if (copies.get(place) === timer) { clearTimeout(timer); say(false); onError(error); } };
  void (async () => window.agentrix.copy(text))().then(done => { if (!done.ok) refused(done.error); }, error => refused(error instanceof Error ? error.message : String(error)));
}
