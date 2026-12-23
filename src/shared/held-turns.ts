// A card that flies or is dragged has its conversations laid out anew: at another width, or from nothing when the card comes back to the overview or takes
// another place. One long conversation costs about 20 ms, so only the turns in sight are laid out while a card moves (workspace.css, [data-turns-held]),
// and the others once every card has landed, a few in each frame.
const MESSAGE = '.reading-turn-message', TURNS = `:is(.reading-step, ${MESSAGE})`;
// How many elements a frame lays out: about one long reply, 2 ms.
const FRAME_LOAD = 120;
let moving = 0;
let stopSettling = () => {};

// Does `work` on each item in the coming frames: one in each, or as many as make up FRAME_LOAD by `load`. Returns what stops it.
// The frame that shows what has just changed has work of its own, so the first item waits for the one after it.
export function spread(items: readonly HTMLElement[], work: (item: HTMLElement) => void,
  { load = () => FRAME_LOAD, done = () => {} }: { load?: (item: HTMLElement) => number; done?: () => void } = {}) {
  let next = 0;
  const run = () => {
    for (let sum = 0; next < items.length && sum < FRAME_LOAD; next++) { work(items[next]); sum += load(items[next]); }
    if (next < items.length) frame = requestAnimationFrame(run); else done();
  };
  let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(run); });
  return () => cancelAnimationFrame(frame);
}

const within = (element: HTMLElement) => element.getElementsByTagName('*').length;
// What settling a turn lays out: its elements, without those of the messages it holds, which settle on their own.
const loadOf = (turn: HTMLElement) => [...turn.querySelectorAll<HTMLElement>(MESSAGE)].reduce((rest, message) => rest - within(message), within(turn));
const unmark = (turns: Iterable<HTMLElement>) => { for (const turn of turns) delete turn.dataset.turnSettled; };

function settle(shell: HTMLElement) {
  // A conversation that is not shown has nothing to lay out. Asked of the conversation, not of its turns: asking one inside a held turn lays that turn out.
  const shown = [...shell.querySelectorAll('.reading-content')].filter(conversation => conversation.checkVisibility());
  const turns = shown.flatMap(conversation => [...conversation.querySelectorAll<HTMLElement>(TURNS)]);
  stopSettling = spread(turns, turn => { turn.dataset.turnSettled = ''; }, { load: loadOf, done: () => { delete shell.dataset.turnsHeld; unmark(turns); } });
}

// Holds the window's turns out of sight until the returned function is called; a second call of it does nothing.
export function holdTurns(shell: HTMLElement) {
  stopSettling();
  moving++;
  unmark(shell.querySelectorAll<HTMLElement>('[data-turn-settled]'));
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
