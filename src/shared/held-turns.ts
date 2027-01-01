// A card that flies or is dragged has its conversations laid out anew: at another width, or from nothing when the card comes back to the overview or takes
// another place. One long conversation costs about 20 ms, so only the turns in sight are laid out while a card moves (workspace.css, [data-turns-held]),
// and the others once every card has landed, a few in each frame. Of a long reply in sight only the blocks in sight are (held-blocks.css): one of 60 steps
// took 100 ms at once.
const MESSAGE = '.reading-turn-message', BLOCK = ':is(.reading-assistant, .room-report) .reading-markdown > :is(p, ul, ol, table, .reading-code)';
const STEP = '.reading-step', HELD = `:is(${STEP}, ${MESSAGE}), ${BLOCK}`;
// How far past the view, in windows, the browser lays held turns out (content-visibility: auto).
const REACH = 1.5;
const MARKED = '[data-turn-settled]';
// How many elements a frame lays out: about one long reply, 2 ms.
const FRAME_LOAD = 120;
let moving = 0;
let stopSettling = () => {};

// Does `work` on each item in the coming frames: one in each, or as many as make up FRAME_LOAD by `load`. Returns what stops it.
// The frame that shows what has just changed has work of its own, so the first item waits for the one after it; items that must be looked for are looked for there.
// An error ends it, and `done` runs all the same: what waits for the end is not left waiting.
export function spread(given: readonly HTMLElement[] | (() => readonly HTMLElement[]), work: (item: HTMLElement) => void,
  { load = () => FRAME_LOAD, done = () => {} }: { load?: (item: HTMLElement) => number; done?: () => void } = {}) {
  let next = 0, items: readonly HTMLElement[] | undefined;
  const run = () => {
    let more = false;
    try {
      items ??= typeof given === 'function' ? given() : given;
      for (let sum = 0; next < items.length && sum < FRAME_LOAD; next++) { work(items[next]); sum += load(items[next]); }
      more = next < items.length;
    } finally { if (more) frame = requestAnimationFrame(run); else done(); }
  };
  let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(run); });
  return () => cancelAnimationFrame(frame);
}

const within = (element: HTMLElement) => element.getElementsByTagName('*').length;
// What settling a turn lays out: its elements, without those of the messages it holds, or of its blocks, which settle on their own.
function loadOf(turn: HTMLElement) {
  const messages = turn.querySelectorAll<HTMLElement>(MESSAGE), inner = messages.length ? messages : turn.querySelectorAll<HTMLElement>(BLOCK);
  return [...inner].reduce((rest, part) => rest - within(part), within(turn));
}
const unmark = (turns: Iterable<HTMLElement>) => { for (const turn of turns) delete turn.dataset.turnSettled; };

function settle(shell: HTMLElement) {
  // The turns in view first, and nothing with them: they are laid out already, but the browser keeps no place through a frame that changes a turn holding it.
  const inView = new Set([...shell.querySelectorAll<HTMLElement>(MARKED)].map(part => part.closest<HTMLElement>(STEP)));
  for (const turn of inView) if (turn) turn.dataset.turnSettled = '';
  // A conversation that is not shown has nothing to lay out. Asked of the conversation, not of its turns: asking one inside a held turn lays that turn out.
  // And asked once, in the frame that settles the first: asked as the card lets go, it had the page restyled within the click or the landing.
  let shown: Element[] | undefined;
  const turns = () => (shown ??= [...shell.querySelectorAll('.reading-content')].filter(conversation => conversation.checkVisibility()))
    .flatMap(conversation => [...conversation.querySelectorAll<HTMLElement>(HELD)]).filter(turn => !('turnSettled' in turn.dataset));
  const letGo = () => { delete shell.dataset.turnsHeld; unmark(shell.querySelectorAll<HTMLElement>(MARKED)); };
  // What came while they settled (an earlier page) settles too: let go of unsettled, it would be laid out at once, in the frame from which the browser keeps
  // no place any more. It lies above the reader, so its last part is not left to that frame either: a pass that finds nothing more lets go.
  const settleAll = (given: Parameters<typeof spread>[0]) => {
    stopSettling = spread(given, turn => { turn.dataset.turnSettled = ''; }, { load: loadOf, done: () => {
      let late: HTMLElement[] = [];
      try { late = turns(); } finally { if (late.length || given !== turns && given.length) settleAll(late); else letGo(); }
    } });
  };
  settleAll(turns);
}

// The messages and blocks in and near a view, which the browser lays out in any case. A turn in sight is laid out a step after its card's own change, and the
// browser keeps the words in view in their place through that step only. Held on their own these came a step later still: those above the view pushed what was
// being read down, and a message was cut at its old height for a frame. Marked beforehand, they are laid out with their turn, which is never marked itself.
function nearView(shell: HTMLElement) {
  return [...shell.querySelectorAll<HTMLElement>('.reading-scroll')].flatMap(scroller => {
    const view = scroller.getBoundingClientRect(), reach = REACH * innerHeight;
    const near = (parts: Iterable<HTMLElement>) => [...parts].filter(part => {
      const { top, bottom } = part.getBoundingClientRect();
      return bottom > top && bottom > view.top - reach && top < view.bottom + reach;
    });
    if (!view.height) return [];
    // Only turns near the view are looked into: asking one held out of sight about what it holds would lay it out.
    const inside = (parts: HTMLElement[], inner: string) => near(parts.flatMap(part => [...part.querySelectorAll<HTMLElement>(inner)]));
    const messages = inside(near(scroller.querySelectorAll<HTMLElement>(STEP)), MESSAGE);
    return [...messages, ...inside(messages, BLOCK)];
  });
}

// Holds the window's turns out of sight until the returned function is called; a second call of it does nothing.
export function holdTurns(shell: HTMLElement) {
  // Looked for before anything is held or stopped: an error in it leaves all as it was.
  const near = nearView(shell);
  stopSettling();
  moving++;
  unmark(shell.querySelectorAll<HTMLElement>(MARKED));
  for (const part of near) part.dataset.turnSettled = '';
  shell.dataset.turnsHeld = '';
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (!--moving) settle(shell);
  };
}

// The browser lays the whole page out at a window's new size before it tells the page ('resize'): with one long conversation 80 to 120 ms, at every step of a
// drag. So the shell keeps its own size until that event, and takes the new one with the turns out of sight held, still in the frame that shows it.
const RESIZE_REST_MS = 150;
export function followWindowSize(shell: HTMLElement) {
  let release: (() => void) | undefined, rest: ReturnType<typeof setTimeout> | undefined;
  const settled = () => { release?.(); release = undefined; };
  // Not innerWidth, which rounds: on a scaled screen a strip of the window would stay empty.
  const roomSize = () => ({ width: `${window.visualViewport!.width}px`, height: `${window.visualViewport!.height}px` });
  const resized = () => {
    const size = roomSize();
    release ??= holdTurns(shell);
    Object.assign(shell.style, size);
    clearTimeout(rest); rest = setTimeout(settled, RESIZE_REST_MS);
  };
  Object.assign(shell.style, roomSize());
  window.addEventListener('resize', resized);
  return () => {
    window.removeEventListener('resize', resized); clearTimeout(rest); settled();
    Object.assign(shell.style, { width: '', height: '' });
  };
}

// A modal dialog makes the rest of the window inert, and taking it away undoes that: each restyled every element of every conversation on the page (6,000
// with one long one, 40 to 60 ms in the click's frame). The turns out of sight are held while it shows. For an effect: opens the dialog, returns what lets go.
// A dialog taken off the page (never closed by the browser) leaves the focus on the page itself, so it goes back to what had it, unless the owner put it
// elsewhere meanwhile. The focus alone only selects a card's split; it never expands a project.
export function showModalHeld(dialog: HTMLDialogElement | null) {
  const shell = dialog?.closest<HTMLElement>('.app-shell');
  if (!dialog || !shell) { dialog?.showModal(); return; }
  const opener = document.activeElement as HTMLElement | null, release = holdTurns(shell);
  dialog.showModal();
  return () => {
    release();
    const at = document.activeElement, left = !at || at === document.body || dialog.contains(at);
    if (left && opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
  };
}
