import { useEffect, useState } from 'react';
import { t } from '../../shared/i18n';
import { wakeAt } from '../../shared/useNow';

const QUIET_MS = 30_000;
const USES = ['pointermove', 'pointerdown', 'wheel', 'keydown'] as const;

// Calls onStart after half a minute without a touch of the app: an update that installed itself must not leave a window waiting for
// an answer. Only this line is drawn again each second.
export function StartsAlone({ onStart }: { onStart: () => void }) {
  const [due, setDue] = useState(() => Date.now() + QUIET_MS), [woken, wake] = useState(0);
  const left = Math.max(0, Math.ceil((due - Date.now()) / 1000)), over = left === 0;
  useEffect(() => wakeAt(left ? due - (left - 1) * 1000 : null, () => wake(count => count + 1)), [due, left, woken]);
  useEffect(() => { if (over) onStart(); }, [over, onStart]);
  useEffect(() => {
    // Chromium also sends a move when the page changes under a mouse that lies still.
    const used = (event: Event) => {
      if (event.type === 'pointermove' && !(event as PointerEvent).movementX && !(event as PointerEvent).movementY) return;
      setDue(previous => previous - Date.now() > QUIET_MS - 1000 ? previous : Date.now() + QUIET_MS);
    };
    for (const type of USES) window.addEventListener(type, used, { capture: true, passive: true });
    return () => { for (const type of USES) window.removeEventListener(type, used, { capture: true }); };
  }, []);
  return <p className="guide-starts">{t('{n} 秒后自动开始使用', { n: left })}</p>;
}
