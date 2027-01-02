import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motionReduced, observeMotion } from '../../shared/motion';
import { holdTurns, spread } from '../../shared/held-turns.ts';
import { markWords, putWords, type Mark } from '../reading/keep-words.ts';

type Bounds = { left: number; top: number; width: number; height: number };
type Flight = { id: string; from: Bounds; opening: boolean };
// One leg of the flight: the slot it lands in, and where and how large it starts, kept inside the viewport.
type Course = { target: DOMRect; left: number; top: number; width: number; height: number };

// Reads only, so a leg's sizes come from one layout. null when the slot has no size to land in, or the card none to start from (a scale by nothing).
function course(shell: HTMLElement, slot: HTMLElement, from: Bounds): Course | null {
  const target = slot.getBoundingClientRect();
  if (!target.width || !target.height || !(from.width > 0) || !(from.height > 0)) return null;
  // Leaving native fullscreen can immediately make the viewport smaller.
  // Keep the whole moving card inside that viewport while it shrinks.
  const top = shell.querySelector('.titlebar')?.getBoundingClientRect().bottom || 0;
  const bottom = window.innerHeight;
  const scale = Math.min(1, window.innerWidth / from.width, Math.max(1, bottom - top) / from.height);
  const width = from.width * scale, height = from.height * scale;
  return { target, width, height, left: Math.max(0, Math.min(from.left, window.innerWidth - width)), top: Math.max(top, Math.min(from.top, bottom - height)) };
}

// Move the real panel between layouts. Keeping the terminal mounted preserves
// its PTY, input, selection and live output throughout the transition.
export function useProjectFocusMotion(mode: 'smooth' | 'system' | 'off') {
  const root = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const currentId = useRef<string | null>(null);
  const pending = useRef<Flight | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const release = useRef<(() => void) | null>(null);
  // Where the overview was scrolled as a project opened, and which one; `moved` is another one the overview is gone back to from.
  const overviewScroll = useRef<{ top: number; left: number; id: string | null }>({ top: 0, left: 0, id: null });
  const moved = useRef<string | null>(null);
  // The words at the top of the card's conversations as it last left for its other size.
  const words = useRef<Mark[]>([]);

  const focus = useCallback((nextId: string | null) => {
    if (currentId.current === nextId) return;
    const shell = root.current;
    const id = nextId || currentId.current;
    const panel = id ? shell?.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(id)}"]`) : null;
    const preview = !nextId ? shell?.querySelector<HTMLElement>('.file-preview') : null;
    const from = (preview || panel)?.getBoundingClientRect();
    const area = shell?.querySelector('.grid-area');
    if (!currentId.current) overviewScroll.current = { top: area?.scrollTop ?? 0, left: area?.scrollLeft ?? 0, id: nextId };
    moved.current = nextId || id === overviewScroll.current.id ? null : id;
    words.current = markWords(panel?.querySelectorAll?.<HTMLElement>('.reading-scroll') ?? [], words.current);
    // Held before the flight in hand is stopped, so a quick return does not lay out what that flight still held.
    const hold = shell ? holdTurns(shell) : null;
    // A quick return starts at the current animated bounds, without snapping.
    stop.current?.(); release.current?.();
    release.current = hold;
    const animate = mode === 'smooth' || mode === 'system' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    pending.current = id && from && from.width > 0 && from.height > 0 && animate
      ? { id, from, opening: !!nextId } : null;
    currentId.current = nextId;
    setFocusedId(nextId);
  }, [mode]);

  useLayoutEffect(() => {
    const shell = root.current;
    const area = shell?.querySelector('.grid-area');
    // Writing a scroll position lays the new page out at once, so only an overview that was scrolled is written back.
    const scrolled = overviewScroll.current;
    if (!focusedId && area && (scrolled.top || scrolled.left)) { area.scrollTop = scrolled.top; area.scrollLeft = scrolled.left; }
    // Its card can lie out of the view the overview was left at.
    if (moved.current) shell?.querySelector(`[data-project-id="${CSS.escape(moved.current)}"]`)?.scrollIntoView({ block: 'nearest' });
    moved.current = null;
    putWords(words.current);
    const flight = pending.current; pending.current = null;
    const land = () => { release.current?.(); release.current = null; };
    if (!shell || !flight) { land(); return; }
    const panel = shell.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(flight.id)}"]`);
    const slot = panel?.parentElement;
    if (!panel || !slot) { land(); return; }
    // The shell's mark changes where an opening card lands (the grid stops clipping), so it goes on first. Every size the flight starts from is then
    // read in one go. The card's own mark goes on with its sizes after the reads: the grid alone sizes the slot (container-type: size), and a card
    // lifted out before its sizes are set would be laid out once without them and again with them.
    const opening = flight.opening;
    shell.dataset.focusMotion = opening ? 'opening' : 'closing';
    // The other cards come back unseen (their fade starts after 60 ms), so each is laid out in a frame of its own and not all in the click's.
    const others = opening ? [] : [...shell.querySelectorAll<HTMLElement>('.project-slot')].filter(item => item !== slot);
    const wait = (waits: boolean) => others.forEach(other => other.toggleAttribute('data-slot-waits', waits));
    wait(true);
    const shown = !!slot.getClientRects().length && getComputedStyle(panel).visibility !== 'hidden';
    const first = shown ? course(shell, slot, flight.from) : null;
    const siblings = first ? others.filter(item => item.getClientRects().length) : [];
    const sidebar = first && opening ? shell.querySelector('.focus-sidebar') : null;
    if (!first) { delete shell.dataset.focusMotion; wait(false); land(); return; }
    // An attribute React does not own: the card's className is rewritten when, say, opening it marks its round as seen.
    panel.dataset.focusFlight = '';

    const duration = opening ? 240 : 200;
    const started = performance.now(), deadline = started + duration;
    let animation: Animation | null = null;
    let target = first.target;
    let finished = false;
    const supporting: Animation[] = [];

    const clear = () => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      window.removeEventListener('resize', retarget);
      stopMotion();
      animation?.cancel();
      supporting.forEach(item => item.cancel());
      stopEntering(); stopPanes(); wait(false);
      delete panel.dataset.focusFlight;
      panel.style.removeProperty('--focus-width');
      panel.style.removeProperty('--focus-height');
      delete shell.dataset.focusMotion; delete shell.dataset.panesIn;
      land();
      if (stop.current === clear) stop.current = null;
    };
    // Writes only: what to write was read before.
    const fly = (leg: Course, remaining: number) => {
      target = leg.target;
      animation?.cancel();
      // Freeze the surface size while the compositor moves it. Resizing the
      // native window can then retarget the flight without resizing PTYs on
      // every animation frame or clipping the card inside the destination slot.
      panel.style.setProperty('--focus-width', `${target.width}px`);
      panel.style.setProperty('--focus-height', `${target.height}px`);
      const next = panel.animate([
        { transform: `translate3d(${leg.left}px, ${leg.top}px, 0) scale(${leg.width / target.width}, ${leg.height / target.height})` },
        { transform: `translate3d(${target.left}px, ${target.top}px, 0) scale(1, 1)` },
      ], { duration: remaining, easing: 'cubic-bezier(.32,.08,.24,1)', fill: 'both' });
      animation = next;
      next.finished.then(() => { if (animation === next) clear(); }).catch(() => {});
    };
    const retarget = () => {
      if (finished) return;
      const next = slot.getBoundingClientRect();
      if (Math.abs(next.left - target.left) + Math.abs(next.top - target.top) + Math.abs(next.width - target.width) + Math.abs(next.height - target.height) < 1) return;
      const leg = course(shell, slot, panel.getBoundingClientRect());
      if (!leg) { clear(); return; }
      // A slower native fullscreen resize must not consume nearly all of the
      // visible zoom and turn the remaining motion into an abrupt snap.
      fly(leg, Math.max(opening ? 160 : 140, deadline - performance.now()));
    };
    const stopEntering = spread(siblings, sibling => {
      sibling.removeAttribute('data-slot-waits');
      supporting.push(sibling.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, delay: Math.max(0, 60 + started - performance.now()), fill: 'both' }));
    });
    // The side panes of an opening project have a fixed width, so the card lands without what they hold: that is laid out once the card is on its way, not in
    // the flight's first frame (workspace.css, [data-panes-in]). The sidebar is still unseen then: its entrance starts after 60 ms.
    const stopPanes = spread(opening ? [shell] : [], () => { shell.dataset.panesIn = ''; });
    // The slot's new size comes with the note: one the flight already lands at reads nothing. Its first note, as it is observed, is such a one,
    // and a read there followed what other observers of the same frame (each terminal's) had written, a second layout in the flight's first frame.
    const observer = new ResizeObserver(entries => {
      const size = entries.at(-1)?.borderBoxSize?.[0];
      if (size && Math.abs(size.inlineSize - target.width) + Math.abs(size.blockSize - target.height) < 1) return;
      retarget();
    });
    const stopMotion = observeMotion(() => { if (motionReduced()) clear(); });
    stop.current = clear;
    fly(first, duration);
    observer.observe(slot);
    window.addEventListener('resize', retarget);
    if (sidebar) supporting.push(sidebar.animate([
      { opacity: 0, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'translateX(0)' },
    ], { duration: 160, delay: 60, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' }));
    return clear;
  }, [focusedId, mode]);

  useEffect(() => () => { stop.current?.(); release.current?.(); }, []);
  return { root, focusedId, focus };
}
