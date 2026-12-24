import { useEffect, useState } from 'react';

const NOTICE_MS = 100;
/** Whether what is under way takes longer than a moment. Only then does a view say so in its middle: a notice for a shorter read would just flash. */
export function useSlow(busy: boolean) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setSlow(true), NOTICE_MS);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [busy]);
  return slow;
}
