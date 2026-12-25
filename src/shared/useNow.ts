import { useEffect, useState } from 'react';
import { isSeen } from './seen.ts';

// One timer for every view that counts up, however many agents run, so the window wakes once a second for all of them. A window
// nobody can see has none: seen again, it tells them at once.
const counting = new Set<() => void>();
let second: ReturnType<typeof setInterval> | undefined;
const tellSecond = () => { for (const tell of [...counting]) tell(); };
const page = () => typeof document === 'undefined' ? undefined : document;
const pace = () => { clearInterval(second); second = isSeen() ? setInterval(tellSecond, 1000) : undefined; };
const seenAgain = () => { pace(); if (second !== undefined) tellSecond(); };
export function everySecond(tell: () => void) {
  if (!counting.size) { pace(); page()?.addEventListener?.('visibilitychange', seenAgain); }
  counting.add(tell);
  return () => {
    if (!counting.delete(tell) || counting.size) return;
    clearInterval(second); second = undefined;
    page()?.removeEventListener?.('visibilitychange', seenAgain);
  };
}

// The time, once a second while `live`; a view with nothing counting up passes false and holds no timer.
export function useNow(initial: number | (() => number), live = true) {
  const [now, setNow] = useState(initial);
  useEffect(() => {
    if (!live) return;
    // Coming back to life after a pause the held time is old: catch up at once (a fresh mount keeps its initial time).
    setNow(held => Date.now() - held >= 1000 ? Date.now() : held);
    return everySecond(() => setNow(Date.now()));
  }, [live]);
  return now;
}

// The first of these moments still ahead of `now`, or null when none is: when words that end at one of them next change.
export function nextOf(now: number, moments: Iterable<number | null | undefined>) {
  let next: number | null = null;
  for (const at of moments) if (typeof at === 'number' && at > now && (next === null || at < next)) next = at;
  return next;
}

// setTimeout's longest delay; a later moment is reached in more than one wait.
const LONGEST_WAIT = 2 ** 31 - 1;

// The window has no clock that redraws views, so a view whose words change by themselves at a known moment (a reset passes, a minute
// turns, an entry ages out) names that moment, always one after the time it drew with, and is woken then from its own effect:
//   const [woken, wake] = useState(0);
//   useEffect(() => wakeAt(at, () => wake(count => count + 1)), [at, woken]);
// One timeout, none for null, and the returned function cancels it. A timeout can fire a moment early: the view then names the same
// moment again and the changed count arms it once more.
export function wakeAt(at: number | null, wake: () => void) {
  if (at === null) return undefined;
  const timer = setTimeout(wake, Math.min(Math.max(0, at - Date.now()), LONGEST_WAIT));
  return () => clearTimeout(timer);
}
