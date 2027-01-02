// Chromium's word that nobody sees the page: on Windows also when other windows cover it whole. It can be wrong, but the window the owner works in is always
// drawn (electron/app/window-events.cjs), so one with the focus is seen.
const isHidden = () => document.visibilityState === 'hidden' && !document.hasFocus?.();
// Whether anyone can see this window. A minimized one can still count as visible to the page, so main says it:
// data-unseen on the root, with a visibilitychange (markSeen below).
export const isSeen = () => typeof document === 'undefined' || !isHidden() && !document.documentElement?.hasAttribute?.('data-unseen');

// An unread card's breath (workspace.css). Each step of it redraws the page, so cards that breathe apart cost a redraw each and in step one for all:
// every breath counts from the start of the page's clock. Setting that would also set a paused one going, so those wait for markSeen.
const BREATH = 'signal-breathe';
const isBreath = (animation: Animation) => (animation as CSSAnimation).animationName === BREATH && animation.playState === 'running';

// shown: main's last word. unseenAt: since when the page is marked, by that word or Chromium's.
let shown = true, unseenAt: number | null = null;
// Unseen, seen.css pauses the animations and the clocks stop (useNow.ts). Seen again, each paused animation is first moved on by the time away, so what
// came meanwhile stands there whole in the first frame instead of fading in then; one driven by scrolling has no time to make up.
// Tells whether the mark changed.
function mark() {
  const seen = shown && !isHidden();
  if (seen === (unseenAt === null)) return false;
  const now = performance.now();
  if (unseenAt !== null) for (const animation of document.getAnimations()) {
    if (animation.playState === 'paused' && animation.timeline === document.timeline) animation.currentTime = Number(animation.currentTime) + now - unseenAt;
  }
  unseenAt = seen ? null : now;
  document.documentElement.toggleAttribute('data-unseen', !seen);
  // Asked for again, they run once more, each from a start time of its own.
  if (seen) for (const animation of document.getAnimations()) if (isBreath(animation)) animation.startTime = 0;
  return true;
}
// Unlike the browser's own event this one does not bubble, and document.hidden stays as it was: the explorer keeps to the focus.
const tell = () => { if (mark()) document.dispatchEvent(new Event('visibilitychange')); };
export function markSeen(seen: boolean) { shown = seen; tell(); }

// The marks that move as long as an agent works, by their keyframes. Left to run, every refresh of the screen drew the page again, 240 times a second at
// 240 Hz, for hours. The spinner is an icon, which Chromium moves on the page's main thread, so it was styled anew as well and steps in its timing change
// nothing in that; Codex's working dot (reading.css) was only drawn. The hammer (activity-pane.css) the compositor could step by itself, but it too wakes with
// every refresh for that, and draws frames of its own beside the spinner's.
const TURN = 'spinner-turn';
export const PACED: readonly string[] = [TURN, 'reading-mark-pulse', 'activity-routing-strike'];
/** How often the marks move (ms): 25 times a second. */
export const PACE_MS = 40;
/** The hammer and the dot move for two strikes of the hammer, a whole number of times each one's own movement, and then stand still, as a hammer does (ms).
 *  The spinner never rests: it says "loading now", and one that stands still reads as stuck. */
export const MOVE_MS = 1200, REST_MS = 1500;

/** Holds each of these marks as it starts and moves them all by one timer, which runs only while one is there and the window is seen, and sleeps through
 *  the rest unless a spinner turns; sets each breath in step. Keeps the mark of an unseen page in step with Chromium's word and the focus. Returns what ends it. */
export function paceMarks() {
  const striking = new Set<Animation>(), turning = new Set<Animation>();
  // The steps, and the one wait until the next movement. last: when the last step was; began: when the movement did.
  let timer: ReturnType<typeof setInterval> | undefined, rest: ReturnType<typeof setTimeout> | undefined, last = 0, began = 0;
  const halt = () => { clearInterval(timer); timer = undefined; };
  const endRest = () => { clearTimeout(rest); rest = undefined; };
  // Taken off the page, or stopped by the motion setting, a mark has no time any more: a new one starts when it comes back. Its playState would tell that too,
  // but the browser styles the page anew to answer it, once more for every mark that has moved.
  const letGo = () => {
    for (const marks of [striking, turning]) for (const mark of marks) if (mark.currentTime === null) marks.delete(mark);
    if (!striking.size) endRest();
  };
  const step = () => {
    letGo();
    const now = performance.now();
    // By the time that passed, on over the end of a turn: 40 ms do not divide one.
    for (const mark of turning) mark.currentTime = Number(mark.currentTime) + now - last;
    last = now;
    if (striking.size && rest === undefined) {
      // A timer never comes at its exact time, and a step taken a little early would show the hammer's last angle twice: so to the nearest whole step.
      const time = Math.min(Math.round((now - began) / PACE_MS) * PACE_MS, MOVE_MS);
      for (const mark of striking) mark.currentTime = time;
      if (time === MOVE_MS) rest = setTimeout(() => { endRest(); begin(); run(); }, REST_MS);
    }
    run();
  };
  // Where a spinner keeps the steps going, a movement counts from the last of them, so that it falls on whole steps too.
  const begin = () => { began = timer === undefined ? performance.now() : last; };
  const run = () => {
    if (!turning.size && (!striking.size || rest !== undefined)) halt();
    else if (timer === undefined) { last = performance.now(); timer = setInterval(step, PACE_MS); }
  };
  const pace = () => {
    if (!isSeen()) { halt(); endRest(); return; }
    if (timer === undefined && rest === undefined) {
      // Seen again, they all begin from home: no frame shows one halfway.
      letGo();
      for (const marks of [striking, turning]) for (const mark of marks) mark.currentTime = 0;
      begin();
    }
    run();
  };
  const onStart = ({ target, animationName }: AnimationEvent) => {
    const element = target as Element;
    if (animationName === BREATH) for (const breath of element.getAnimations().filter(isBreath)) {
      breath.startTime = 0;
      // It may join at full light: over --motion-enter it rises there from .25, the breath's first light, which was drawn before this. A filter does it: a second
      // animation of the opacity would leave the breath to the page's main thread, styled anew with every refresh of the screen, even once it had ended.
      element.animate([{ filter: `opacity(${.25 / Number(getComputedStyle(element).opacity)})` }, { filter: 'opacity(1)' }], { duration: 160, easing: 'ease-out' });
    }
    if (!PACED.includes(animationName)) return;
    // Alone, a hammer strikes at once; beside others it stands at home until their next step, which in a rest is the next movement's first.
    letGo();
    if (!striking.size) begin();
    for (const mark of element.getAnimations()) {
      if ((mark as CSSAnimation).animationName !== animationName) continue;
      mark.pause(); mark.currentTime = 0;
      (animationName === TURN ? turning : striking).add(mark);
    }
    pace();
  };
  document.addEventListener('animationstart', onStart);
  // Before every other listener of the browser's own event, which then finds the page marked.
  document.addEventListener('visibilitychange', mark, true);
  document.addEventListener('visibilitychange', pace);
  for (const event of ['focus', 'blur']) globalThis.addEventListener?.(event, tell);
  tell();
  return () => {
    halt(); endRest(); striking.clear(); turning.clear();
    document.removeEventListener('animationstart', onStart);
    document.removeEventListener('visibilitychange', mark, true);
    document.removeEventListener('visibilitychange', pace);
    for (const event of ['focus', 'blur']) globalThis.removeEventListener?.(event, tell);
  };
}
