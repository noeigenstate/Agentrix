import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { motionReduced, observeMotion } from '../../shared/motion';
import { holdTurns } from '../../shared/held-turns.ts';

type Drag = { id: string; targetId: string | null };
type Rect = { left: number; top: number };
// Where a drag's area, its grid and the slots in it lie; a spot is placed from the grid's own corner.
type Spot = { id: string; index: number; left: number; top: number; right: number; bottom: number };
type Place = { view: DOMRect; left: number; top: number; spots: Spot[] };

// What is dragged where: the slots (children of the container that keep their place in the layout), the item a
// pointer down on a handle picks up, and the element that scrolls while dragging near its edge.
export type ReorderTarget = {
  slots: string; slotId: (slot: HTMLElement) => string;
  item: (target: Element) => { element: HTMLElement; id: string } | null;
  area: (container: HTMLElement) => HTMLElement;
  // Its cards hold conversations and lie in the app's shell, where those wait out of sight during a drag. The team dialog's role cards do neither.
  turns?: true;
};
// Project cards on the grid, picked up by their header.
const PROJECTS: ReorderTarget = {
  slots: ':scope > [data-project-slot]', slotId: slot => slot.dataset.projectSlot!,
  item: target => {
    const header = target.closest<HTMLElement>('.panel-header'), panel = header?.closest<HTMLElement>('[data-project-id]');
    return header && panel && !target.closest('button:not(.panel-name), [role="menu"]') ? { element: panel, id: panel.dataset.projectId! } : null;
  },
  area: container => container.closest<HTMLElement>('.grid-area')!, turns: true,
};
// A project's terminal splits, picked up by the grip in their corner; they scroll in their own area.
export const TERMINAL_SPLITS: ReorderTarget = {
  slots: ':scope > [data-terminal-slot]', slotId: slot => slot.dataset.terminalSlot!,
  item: target => {
    const grip = target.closest<HTMLElement>('.terminal-split-grip'), split = grip?.closest<HTMLElement>('[data-terminal-id]');
    return grip && split ? { element: split, id: split.dataset.terminalId! } : null;
  },
  area: container => container, turns: true,
};

// React moves a child with insertBefore or appendChild, which take it out of the page and put it in again: what was scrolled in it starts over
// and the focus in it is lost. moveBefore, which TypeScript's DOM types do not have yet, moves it as it is; it takes only a child already there.
// A browser without it keeps React's own moves.
function keepMoved(grid: HTMLElement & { moveBefore?(node: Node, before: Node | null): void }) {
  const moveBefore = grid.moveBefore;
  if (typeof moveBefore !== 'function') return;
  grid.insertBefore = <T extends Node>(node: T, before: Node | null) => {
    if (node.parentNode !== grid) return Node.prototype.insertBefore.call(grid, node, before) as T;
    moveBefore.call(grid, node, before); return node;
  };
  grid.appendChild = node => grid.insertBefore(node, null);
}

export function useProjectReorder(enabled: boolean, context: string, ids: string[], onReorder: (ids: string[]) => Promise<unknown>) {
  return useReorder(enabled, context, ids, onReorder, PROJECTS);
}

export function useReorder(enabled: boolean, context: string, ids: string[], onReorder: (ids: string[]) => Promise<unknown>, target: ReorderTarget) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [order, setOrder] = useState<string[] | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const commit = useRef(onReorder); commit.current = onReorder;
  const gridRef = useRef<HTMLElement | null>(null);
  const before = useRef(new Map<string, Rect>());
  // The slots are measured once as a drag starts and again only after the layout changed: read in every frame, they laid the page out in each one.
  const place = useRef<Place | null>(null);
  // Set while a card is lifted: begins to watch the sizes of what has come to the page since it was last called.
  const watch = useRef<(() => void) | null>(null);
  const animations = useRef<Animation[]>([]);
  const idsKey = [...ids].sort().join('\0');
  useEffect(() => { cancel.current?.(); }, [enabled, context, idsKey]);
  useEffect(() => () => { cancel.current?.(); animations.current.forEach(animation => animation.cancel()); }, []);
  useEffect(() => observeMotion(() => {
    if (motionReduced()) animations.current.forEach(animation => { if (animation.playState !== 'idle') animation.finish(); });
  }), []);

  // Animate the existing slots to their new layout. Terminals keep their nodes,
  // buffers and dimensions; only the surrounding slots move.
  useLayoutEffect(() => {
    place.current = null;
    animations.current.forEach(animation => animation.cancel()); animations.current = [];
    const grid = gridRef.current;
    if (!grid || motionReduced()) { before.current.clear(); return; }
    const moves: { slot: HTMLElement; dx: number; dy: number }[] = [];
    for (const slot of grid.querySelectorAll<HTMLElement>(target.slots)) {
      const previous = before.current.get(target.slotId(slot));
      if (!previous || target.slotId(slot) === drag?.id || !slot.getClientRects().length) continue;
      const next = slot.getBoundingClientRect();
      const dx = previous.left - next.left, dy = previous.top - next.top;
      if (Math.abs(dx) + Math.abs(dy) < 1) continue;
      moves.push({ slot, dx, dy });
    }
    for (const { slot, dx, dy } of moves) animations.current.push(slot.animate([
      { transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' },
    ], { duration: 160, easing: 'cubic-bezier(.2,.85,.25,1)' }));
    before.current.clear();
  }, [order]);
  useLayoutEffect(() => { watch.current?.(); });

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (cancel.current) return;
    suppressClick.current = false;
    if (!enabled || event.button !== 0 || !event.isPrimary || event.ctrlKey || event.altKey || event.metaKey) return;
    const picked = target.item(event.target as Element);
    if (!picked) return;
    const panel = picked.element, sourceId = picked.id;
    const grid = event.currentTarget; gridRef.current = grid;
    const area = target.area(grid);
    const pointerId = event.pointerId;
    const origin = panel.getBoundingClientRect();
    const startX = event.clientX, startY = event.clientY;
    let x = startX, y = startY, active = false, ended = false, settling = false, dirty = false, shifted = false, frame = 0;
    place.current = null;
    // From the press on, so the frame that lifts the card does not pay for it as well.
    const release = target.turns && holdTurns(grid.closest<HTMLElement>('.app-shell')!);
    let draft = [...ids]; let landing: Animation | undefined; let lastIndex = ids.indexOf(sourceId);
    const slots = () => [...grid.querySelectorAll<HTMLElement>(target.slots)];
    const snapshot = () => { before.current = new Map(slots().filter(slot => slot.getClientRects().length).map(slot => [target.slotId(slot), slot.getBoundingClientRect()])); };
    const lie = () => {
      const known = place.current;
      if (known && !shifted) return known;
      shifted = false;
      const view = area.getBoundingClientRect();
      // A container that scrolls itself moves its slots under a still box.
      const bounds = grid.getBoundingClientRect(), left = bounds.left - (area === grid ? grid.scrollLeft : 0), top = bounds.top - (area === grid ? grid.scrollTop : 0);
      if (known) return place.current = { ...known, view, left, top };
      // Offset coordinates ignore in-flight FLIP transforms, avoiding reorder
      // oscillation when a neighboring card animates underneath the pointer.
      const spots = slots().flatMap((slot, index) => slot.getClientRects().length ? [{ id: target.slotId(slot), index, left: slot.offsetLeft, top: slot.offsetTop,
        right: slot.offsetLeft + slot.offsetWidth, bottom: slot.offsetTop + slot.offsetHeight }] : []);
      return place.current = { view, left, top, spots };
    };
    // The browser tells of a size once the page is laid out, so the place is measured right there for nothing. It tells of everything once as it begins to watch,
    // which changes no place; and where a new order has just cleared the place, nothing was aimed by the old one.
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      const known = place.current; place.current = null;
      const now = lie();
      if (known && JSON.stringify(known) !== JSON.stringify(now)) { from = null; dirty = true; next(); }
    });
    // What the slots' place hangs on: the area, the slots, the grid and whatever lies beside it on the way up to the area.
    const watched = new Set<Element>();
    const watchSizes = () => {
      const all: Element[] = [area, ...slots()];
      for (let node: HTMLElement = grid; node !== area; node = node.parentElement!) all.push(...node.parentElement!.children);
      for (const element of all) if (!watched.has(element)) { watched.add(element); sizes!.observe(element); }
      // A new order is measured in the frame that shows it, moved pointer or not: only from a known place can the next change be told.
      if (!place.current) next();
    };
    const inView = ({ view }: Place) => x >= view.left && x <= view.right && y >= view.top && y <= view.bottom;
    const hit = () => {
      const at = lie(), left = x - at.left, top = y - at.top;
      return inView(at) ? at.spots.find(spot => left >= spot.left && left <= spot.right && top >= spot.top && top <= spot.bottom) : undefined;
    };
    const update = () => {
      const over = hit(), targetId = over?.id ?? null, index = over?.index ?? -1;
      let next: string[] | null = null;
      if (index !== lastIndex && targetId && targetId !== sourceId) {
        const from = draft.indexOf(sourceId), to = draft.indexOf(targetId);
        if (from >= 0 && to >= 0 && from !== to) {
          next = [...draft]; next.splice(from, 1); next.splice(to, 0, sourceId); snapshot();
        }
      }
      lastIndex = index;
      // Finish all hit-testing and FLIP reads before invalidating styles or React's layout.
      panel.style.setProperty('--drag-x', `${x - startX}px`);
      panel.style.setProperty('--drag-y', `${y - startY}px`);
      if (next) { draft = next; setOrder(next); setDrag({ id: sourceId, targetId }); }
      return targetId;
    };
    // A frame is asked for only when something moved: one always on had the page drawn again at the screen's full rate under a still pointer.
    const next = () => { frame ||= requestAnimationFrame(follow); };
    // Each frame reads first (the edge, the scroll, the hit test) and writes after: the scroll goes last, so the frame lays the page out once.
    // A scroll that moved the slots is hit-tested on the next frame, from the place it reads there.
    let lastFrame: number | null = null;
    // Where the last write set out from, and which way: found there still, it moved nothing. The browser gives the heights rounded, so the end can lie short of them.
    let from: number | null = null, way = 0;
    const follow = (now: number) => {
      frame = 0;
      if (ended || !active || settling) return;
      const at = lie();
      const direction = !inView(at) ? 0 : y < at.view.top + 42 ? -1 : y > at.view.bottom - 42 ? 1 : 0, top = direction ? area.scrollTop : 0;
      // At the end of its scroll the area is not written to either: a write that moves nothing still lays the page out.
      if (direction !== way) { way = direction; from = null; }
      const still = !direction || top === from || (direction < 0 ? top <= 0 : top >= area.scrollHeight - area.clientHeight);
      if (dirty) { dirty = false; update(); }
      if (still) { lastFrame = null; return; }
      // The first frame at the edge has none before it to tell the screen's rate by: the scroll sets off with the second.
      // Less than a pixel, which the browser may round away, waits for the next frame.
      const step = .72 * Math.min(50, now - (lastFrame ??= now));
      if (step >= 1) { lastFrame = now; from = top; area.scrollTop = top + direction * step; shifted = dirty = true; }
      next();
    };
    // Told of only where something scrolled: the last write did move the area, or a hand has since, so the place it set out from is no end.
    const onScroll = (event: Event) => { if (active && (event.target as Node).contains(grid)) { from = null; shifted = dirty = true; next(); } };
    const onResize = () => { place.current = from = null; if (active) { dirty = true; next(); } };
    const activate = () => {
      if (ended || active) return;
      // Capture on the stable grid: moving a card's DOM node must not cancel
      // the pointer gesture or leave its terminal in a selection operation.
      // A pointer the page no longer has refuses the capture: the press ends there, and lets go what it held.
      try { grid.setPointerCapture(pointerId); } catch { abort(); return; }
      active = true; suppressClick.current = true;
      if (sizes) watch.current = watchSizes;
      keepMoved(grid);
      for (const [name, value] of Object.entries({ left: origin.left, top: origin.top, width: origin.width, height: origin.height })) panel.style.setProperty(`--drag-${name}`, `${value}px`);
      panel.style.setProperty('--drag-x', '0px'); panel.style.setProperty('--drag-y', '0px');
      flushSync(() => { setOrder(draft); setDrag({ id: sourceId, targetId: null }); });
      // A fixed element is placed against its nearest ancestor with a transform or filter (a project card's glass, for
      // a terminal split), not the window: measured once lifted, the difference keeps it where it was picked up.
      const placed = panel.getBoundingClientRect();
      panel.style.setProperty('--drag-left', `${origin.left * 2 - placed.left - (placed.width - origin.width) / 2}px`);
      panel.style.setProperty('--drag-top', `${origin.top * 2 - placed.top - (placed.height - origin.height) / 2}px`);
      panel.style.setProperty('--drag-x', `${x - startX}px`); panel.style.setProperty('--drag-y', `${y - startY}px`);
      window.getSelection()?.removeAllRanges(); next();
    };
    const timer = window.setTimeout(activate, 260);
    const move = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== pointerId || settling) return;
      x = event.clientX; y = event.clientY;
      if (!active && Math.hypot(x - startX, y - startY) >= 6) activate();
      // Nothing tells of a grid that is pushed aside at the same size: the boxes of the area and the grid are read again, first thing in the frame.
      if (active) { event.preventDefault(); shifted = dirty = true; next(); }
    };
    const detach = () => {
      window.clearTimeout(timer); cancelAnimationFrame(frame); sizes?.disconnect(); watch.current = null;
      document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); document.removeEventListener('pointercancel', canceled);
      document.removeEventListener('keydown', key, true); window.removeEventListener('blur', abort);
      document.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', onResize); grid.removeEventListener('lostpointercapture', lost);
      if (grid.hasPointerCapture(pointerId)) grid.releasePointerCapture(pointerId);
    };
    // The card must leave its floating position (drag state) in the same frame its landing transform is
    // dropped; cancelling first would paint one frame back at the origin, a visible jump after release.
    // From an effect or an unmount (sync false) React is already committing: flushSync is not allowed there, and the state is set as usual.
    const clear = (sync = true) => {
      ended = true; cancel.current = null;
      animations.current = animations.current.filter(animation => animation !== landing);
      const reset = () => { setDrag(null); setOrder(null); };
      if (sync) flushSync(reset); else reset();
      landing?.cancel(); release?.();
    };
    const finish = (save: boolean) => {
      if (ended || settling) return;
      detach();
      if (!active) { clear(); return; }
      settling = true;
      const changed = draft.some((id, index) => id !== ids[index]);
      const persist = save && changed;
      if (!persist) { snapshot(); draft = [...ids]; setOrder(draft); }
      // Whatever fails from here on, the landing or the save, ends the drag as well.
      requestAnimationFrame(async () => {
        try {
          const slot = !ended && slots().find(slot => target.slotId(slot) === sourceId);
          if (!slot) return;
          const home = slot.getBoundingClientRect();
          const reduced = motionReduced();
          landing = panel.animate([{ transform: getComputedStyle(panel).transform },
            { transform: `translate3d(${home.left - origin.left}px, ${home.top - origin.top}px, 0) scale(1)` }],
            { duration: reduced ? 0 : 120, easing: 'cubic-bezier(.2,.85,.25,1)', fill: 'forwards' });
          animations.current.push(landing);
          await Promise.all([landing.finished.catch(() => {}), persist && commit.current(draft)]);
        } catch (error) { reportError(error); } finally { if (!ended) clear(); }
      });
    };
    const up = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== pointerId || ended || settling) return;
      x = event.clientX; y = event.clientY;
      // The release can arrive at a new cell without a final pointermove (for example, coalesced input).
      // Measured afresh for it: where the card goes for good must not rest on a place something else has moved meanwhile.
      place.current = null;
      const over = active ? update() : null;
      finish(!!over);
    };
    const canceled = (event: globalThis.PointerEvent) => { if (event.pointerId === pointerId) finish(false); };
    const abort = () => { detach(); clear(); };
    const lost = (event: globalThis.PointerEvent) => { if (event.pointerId === pointerId) abort(); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); } };
    cancel.current = () => { detach(); clear(false); };
    document.addEventListener('pointermove', move, { passive: false }); document.addEventListener('pointerup', up); document.addEventListener('pointercancel', canceled);
    document.addEventListener('keydown', key, true); window.addEventListener('blur', abort);
    document.addEventListener('scroll', onScroll, true); window.addEventListener('resize', onResize); grid.addEventListener('lostpointercapture', lost);
  };
  // A click of the pointer comes after a press, which forgets the last drag. One from the keyboard (detail 0) has none before it and is never a drag's.
  const onClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    // A card's menu can move it as well, with no press before it when the menu is used by keyboard.
    if (event.currentTarget) keepMoved(event.currentTarget);
    if (suppressClick.current && event.detail) { suppressClick.current = false; event.preventDefault(); event.stopPropagation(); }
  };
  return { drag, order, onPointerDown, onClickCapture };
}
