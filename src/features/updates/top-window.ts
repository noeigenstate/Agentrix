import { useLayoutEffect, useState } from 'react';

// A modal window takes everything outside it from the pointer, Tab and the screen reader, so the pop-up and the cover stand inside the one on top: a modal dialog of the
// browser first, then a window that keeps Tab to itself.
export function topWindow() {
  for (const modal of ['dialog:modal', '[aria-modal="true"]:not(dialog)']) {
    const open = [...document.querySelectorAll(modal)].filter(node => node.checkVisibility());
    if (open.length) return document.activeElement?.closest(modal) ?? open[open.length - 1];
  }
  return document.body;
}

export function useTopWindow() {
  const [place, setPlace] = useState(topWindow);
  useLayoutEffect(() => {
    const observer = new MutationObserver(() => setPlace(topWindow()));
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => observer.disconnect();
  }, []);
  return place;
}
