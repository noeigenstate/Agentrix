// Whether anyone can see this window. A minimized one still counts as visible to the page, as the app paints at full pace behind others, so main says it:
// data-unseen on the root, with a visibilitychange (markSeen below in the main window, electron/features/lab/preload.cjs in the Virtual Lab).
export const isSeen = () => typeof document === 'undefined' || document.visibilityState !== 'hidden' && !document.documentElement?.hasAttribute?.('data-unseen');

let unseenAt: number | null = null;
// Unseen, seen.css pauses the animations and the clocks stop (useNow.ts). Seen again, each paused animation is first moved on by the time away, so what
// came meanwhile stands there whole in the first frame instead of fading in then; one driven by scrolling has no time to make up. Unlike the browser's
// own event this one does not bubble, and document.hidden stays as it was: dictation goes on and the explorer keeps to the focus.
export function markSeen(seen: boolean) {
  if (seen === (unseenAt === null)) return;
  const now = performance.now();
  if (unseenAt !== null) for (const animation of document.getAnimations()) {
    if (animation.playState === 'paused' && animation.timeline === document.timeline) animation.currentTime = Number(animation.currentTime) + now - unseenAt;
  }
  unseenAt = seen ? null : now;
  document.documentElement.toggleAttribute('data-unseen', !seen);
  document.dispatchEvent(new Event('visibilitychange'));
}
