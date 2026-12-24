import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { MESSAGE_JUMP } from '../../shared/message-jump.ts';

type ScrollMetrics = { scrollTop: number; scrollHeight: number; clientHeight: number };
type FollowState = { stuck: boolean; unseen: number };
const bottomDistance = (node: ScrollMetrics) => Math.max(0, node.scrollHeight - node.clientHeight - node.scrollTop);
const metrics = (node: HTMLElement): ScrollMetrics => ({ scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight });

// Layout changes and our own writes must not look like the reader scrolling up.
export function shouldStickToBottom(stuck: boolean, current: ScrollMetrics, previous: ScrollMetrics, ours: boolean, userInitiated: boolean): boolean {
  if (ours) return stuck;
  if (bottomDistance(current) <= 40) return true;
  // Content that shrank, or a view that grew, moves the top up by at most as much; the rest of an upward move in that frame is the reader's.
  // Content that only grew (a reply being written) moves nobody, so all of it is theirs.
  const resized = Math.max(0, previous.scrollHeight - current.scrollHeight) + Math.max(0, current.clientHeight - previous.clientHeight);
  return userInitiated && current.scrollTop < previous.scrollTop - resized ? false : stuck;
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

export function useStickToBottom(container: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, entries: readonly { id: string }[], conversation: unknown) {
  const [state, setState] = useState<FollowState>({ stuck: true, unseen: 0 });
  const [readyFor, setReadyFor] = useState<unknown>(null);
  const owner = useRef(conversation);
  // The ids already seen, and the list they were read from (seeEntries).
  const current = useRef(state), seen = useRef(new Set<string>()), shown = useRef<readonly { id: string }[]>([]);
  const motion = useRef({ frame: 0, userUntil: 0, dragging: false, moved: false, touchY: null as number | null, previous: null as ScrollMetrics | null });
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
  // The reader folds or unfolds something: the view stays on it, where following the end would take what was just opened away. Read in the frame that
  // draws it, before its new size is reported (pin). Folded, its button stays under the pointer; the end is followed only while it is in view.
  const heldByFold = useCallback((event: Event) => {
    const node = container.current, button = (event.target as Element).closest?.(FOLDS);
    if (!node || !button || !content.current?.contains(button)) return;
    const top = button.getBoundingClientRect().top, height = node.scrollHeight;
    requestAnimationFrame(() => {
      if (container.current !== node) return;
      const { stuck, unseen } = current.current;
      const moved = !stuck && button.isConnected && node.scrollHeight < height ? button.getBoundingClientRect().top - top : 0;
      if (moved) node.scrollTo({ top: node.scrollTop + moved, behavior: 'instant' });
      const atEnd = bottomDistance(metrics(node)) <= 40;
      update({ stuck: atEnd, unseen: atEnd ? 0 : unseen });
    });
  }, [container, content, update]);
  // Whether the end is followed right now, also before the view is drawn again.
  const following = useCallback(() => current.current.stuck, []);
  const holdPosition = useCallback(() => {
    const scroll = motion.current;
    if (scroll.frame) cancelAnimationFrame(scroll.frame);
    scroll.frame = requestAnimationFrame(() => { scroll.frame = 0; });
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
    const observer = new ResizeObserver(() => pin());
    observer.observe(body); observer.observe(node);

    const userInput = (interrupt: boolean) => {
      scroll.userUntil = performance.now() + 1000;
      if (!interrupt) return;
      if (scroll.frame) { cancelAnimationFrame(scroll.frame); scroll.frame = 0; }
    };
    const onScroll = () => {
      const user = scroll.dragging || scroll.touchY !== null || performance.now() < scroll.userUntil;
      // The jump of our own pin, whose end is known: reading it here laid the page out once more in every frame of a reply being written.
      if (!user && scroll.frame && current.current.stuck) return;
      scroll.moved = true;
      const next = metrics(node), previous = scroll.previous || next;
      const stuck = shouldStickToBottom(current.current.stuck, next, previous, !!scroll.frame, user);
      if (stuck !== current.current.stuck) update({ stuck, unseen: stuck ? 0 : current.current.unseen });
      if (user) scroll.userUntil = performance.now() + 1000; // Touchpad/touch inertia is still user scrolling.
      scroll.previous = next;
    };
    const onWheel = (event: WheelEvent) => { if (event.deltaY) userInput(event.deltaY < 0); };
    const onKey = (event: KeyboardEvent) => { const key = scrollKey(event); if (key) userInput(key === 'up'); };
    const onPointer = (event: PointerEvent) => { if (onScrollbar(node, event)) { scroll.dragging = true; userInput(true); } };
    const endPointer = () => { if (scroll.dragging) userInput(false); scroll.dragging = false; };
    const onTouchStart = (event: TouchEvent) => { scroll.touchY = event.touches[0]?.clientY ?? null; };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y !== undefined && scroll.touchY !== null) userInput(y > scroll.touchY);
      scroll.touchY = y ?? null;
    };
    const endTouch = () => { userInput(false); scroll.touchY = null; };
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
    node.addEventListener('click', heldByFold);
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
      if (scroll.frame) cancelAnimationFrame(scroll.frame);
      scroll.frame = 0; scroll.userUntil = 0; scroll.dragging = false; scroll.touchY = null;
      node.removeEventListener('scroll', onScroll);
      node.removeEventListener('scrollend', onScrollEnd);
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('keydown', onKey);
      node.removeEventListener('click', heldByFold);
      node.removeEventListener(MESSAGE_JUMP, onJump);
      node.removeEventListener('pointerdown', onPointer);
      node.removeEventListener('touchstart', onTouchStart);
      node.removeEventListener('touchmove', onTouchMove);
      node.removeEventListener('touchend', endTouch);
      node.removeEventListener('touchcancel', endTouch);
      window.removeEventListener('pointerup', endPointer);
      window.removeEventListener('pointercancel', endPointer);
    };
  }, [container, content, conversation, heldByFold, pin, update]);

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
