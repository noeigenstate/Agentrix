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
