import { useEffect, useState } from 'react';

// The time, once a second while `live`; a view with nothing counting up passes false and holds no timer.
export function useNow(initial: number | (() => number), live = true) {
  const [now, setNow] = useState(initial);
  useEffect(() => {
    if (!live) return;
    // Coming back to life after a pause the held time is old: catch up at once (a fresh mount keeps its initial time).
    setNow(held => Date.now() - held >= 1000 ? Date.now() : held);
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}
