// The orchestrator's starts in each pane: the one on its way, and how the last ones ended. They live outside the start screen, which mounts afresh
// as a card is expanded or collapsed and each time a CLI that exits right after it starts (not signed in, for one) hands the pane back: held there,
// one start would be made twice, or made again forever.
import { heldFirstMessage, returnFirstMessage, startFirstMessage } from '../../shared/first-message.ts';
import { onWorkspaceGone } from '../../shared/workspace-gone.ts';

const QUICK_MS = 30_000, LIMIT = 2;
const runs = new Map<string, { at: number; ends: number; counted: boolean }>();

export function noteLeadStarted(terminalId: string, now = Date.now()) {
  runs.set(terminalId, { at: now, ends: runs.get(terminalId)?.ends ?? 0, counted: false });
}

// Asked as the start screen comes back to a pane: true once its last LIMIT starts each ended within QUICK_MS of starting.
export function leadKeepsExiting(terminalId: string, now = Date.now()) {
  const run = runs.get(terminalId);
  if (!run) return false;
  if (!run.counted) Object.assign(run, { counted: true, ends: now - run.at < QUICK_MS ? run.ends + 1 : 0 });
  return run.ends >= LIMIT;
}

export const forgetLeadStarts = (terminalId: string) => { runs.delete(terminalId); };

// Why the pane has no session: the sentence, the settings page that deals with it, whether Team & models does, whether trying again can help,
// and whether the CLI keeps exiting (then a new terminal of the owner's is offered for running it by hand).
export type Notice = { text: string; section?: 'agents'; seats?: true; retry?: true; exits?: true };
// pane: where it starts, the pane it was asked in or the split it added. ended: when it ended, on the clock boxes are drawn by (0: on its way);
// notice: why it failed.
export type LeadStartState = { readonly pane: string; readonly ended: number; readonly notice: Notice | null };
export type LeadStartRun = { state: LeadStartState };
// One for each pane: the pane it was asked in and the split it goes to name the same start.
const starts = new Map<string, LeadStartRun>(), listeners = new Set<() => void>();
// The message boxes drawn right now, by when each was, and the pane each stands for.
const boxes = new Map<number, string>();
const tell = () => listeners.forEach(listener => listener());
let clock = 0;

// A start ends with the terminal it goes to, under every pane that names it: the pane it was asked in is free again.
onWorkspaceGone(({ terminalIds }) => {
  const closed = new Set(terminalIds);
  for (const id of closed) runs.delete(id);
  for (const [id, start] of starts) if (closed.has(id) || closed.has(start.state.pane)) starts.delete(id);
  tell();
});
export const watchLeadStarts = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const boxDrawn = () => ++clock;
const onItsWay = (terminalId: string) => starts.get(terminalId)?.state.ended === 0;

// The start a box shows: one on its way, or one that ended while the box was there; an older one says nothing of the pane any more.
export function leadStartOf(terminalId: string, drawn: number): LeadStartState | null {
  const state = starts.get(terminalId)?.state;
  return state && (!state.ended || state.ended > drawn) ? state : null;
}

// Null while another start is on its way in the pane: never two.
export function beginLeadStart(terminalId: string): LeadStartRun | null {
  if (onItsWay(terminalId)) return null;
  const start = { state: { pane: terminalId, ended: 0, notice: null } };
  starts.set(terminalId, start); tell();
  return start;
}
// False once its terminal closed: what comes of it is nobody's.
export const leadStartStands = (start: LeadStartRun) => starts.get(start.state.pane) === start;
// The start goes to the split it added, with the words sent to it. False when it closed, or another start is on its way there, which has the words then.
export function moveLeadStart(start: LeadStartRun, to: string) {
  const { pane } = start.state;
  if (!leadStartStands(start)) return false;
  startFirstMessage(pane, to);
  if (onItsWay(to) && starts.get(to) !== start) return false;
  starts.set(to, start); start.state = { ...start.state, pane: to }; tell();
  return true;
}
// The words of one that failed go back to the box that shows it, the box of the start's own pane first; with none drawn, to that pane.
export function endLeadStart(start: LeadStartRun, notice: Notice | null) {
  if (!leadStartStands(start)) return;
  const { pane } = start.state, showing = [...boxes.values()].filter(id => starts.get(id) === start);
  if (notice) returnFirstMessage(pane, showing.includes(pane) ? pane : showing[0]);
  start.state = { ...start.state, ended: ++clock, notice }; tell();
}
export function dropEndedStart(terminalId: string) { if (starts.has(terminalId) && !onItsWay(terminalId)) { starts.delete(terminalId); tell(); } }

// A box stands for this pane from now on (from: the pane it stood for). Words held for a conversation that never took them (its CLI went away) come back
// to the box; never those that wait to start or go with the start the box shows (drawn: when the box was), which a box handed the split that start added keeps.
// Returns what to call as the box goes or is handed another pane.
export function boxStandsFor(terminalId: string, drawn: number, from = terminalId) {
  if (!leadStartOf(terminalId, drawn) && heldFirstMessage(terminalId)?.waits === false) returnFirstMessage(terminalId);
  const start = starts.get(from);
  if (from !== terminalId && start && onItsWay(from) && !onItsWay(terminalId)) { starts.set(terminalId, start); tell(); }
  boxes.set(drawn, terminalId);
  return () => { boxes.delete(drawn); };
}
