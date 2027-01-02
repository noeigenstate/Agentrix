// Which project has its roundtable open, for the window's own parts (App, the card) and the pane that draws it. One table a project at most. Held in
// memory only: after a reload no table is open, and none opens by itself for a discussion that is older than the page.
import type { NativeEntry } from '../native-session/native-store.ts';
import type { DiscussionItem } from '../room/room-live.ts';

/** reading: the run whose answer is open beside the table. openedAt: a reply of the lead older than that never folds the table. */
export type Table = { projectId: string; terminalId: string; item: DiscussionItem; reading: string | null; openedAt: number };
// What App tells of the project on screen. covered: an open file hides its conversation; shows: whether that pane is the one shown; admit: whether nothing the
// owner is at stands in the way (mayOpen).
type Screen = { projectId: string; covered: boolean; shows: (terminalId: string) => boolean; admit: () => boolean };
type Waiting = { projectId: string; item: DiscussionItem };

let screen: Screen & { since: number } | null = null;
const tables = new Map<string, Table>(), opened = new Set<string>(), waiting = new Map<string, Waiting>(), listeners = new Set<() => void>();
const tell = () => { for (const listener of [...listeners]) listener(); };
export const followTables = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const tableOf = (projectId: string) => tables.get(projectId) ?? null;
export const onScreen = (projectId: string) => screen?.projectId === projectId;
/** The table a pane draws now: none while its project, or the pane itself, is not what the window shows. */
export const tableOn = (projectId: string, terminalId: string) => {
  const table = tableOf(projectId);
  return table?.terminalId === terminalId && screen?.projectId === projectId && !screen.covered && screen.shows(terminalId) ? table : null;
};
/** Whether the project's table is what the window shows in place of its conversation. */
export const atTable = (projectId: string) => !!tableOn(projectId, tableOf(projectId)?.terminalId ?? '');

const beganAt = ({ runs }: DiscussionItem) => Math.min(...runs.map(run => run.dispatch?.startedAt ?? Infinity));
function put(projectId: string, terminalId: string, item: DiscussionItem) {
  opened.add(item.key); waiting.delete(terminalId);
  tables.set(projectId, { projectId, terminalId, item, reading: null, openedAt: Date.now() });
}
function tryOpen(terminalId: string, { projectId, item }: Waiting) {
  if (opened.has(item.key)) { waiting.delete(terminalId); return; }
  if (!screen || screen.projectId !== projectId || !screen.shows(terminalId) || beganAt(item) < screen.since) return;
  // One table at a time: a second discussion is the owner's to open from its line.
  if (tables.has(projectId)) { opened.add(item.key); waiting.delete(terminalId); return; }
  if (screen.admit()) put(projectId, terminalId, item);
}
/** What App shows now; null in the overview. A discussion that waited for something to get out of its way is tried again. */
export function placeScreen(next: Screen | null) {
  screen = next && { ...next, since: screen?.projectId === next.projectId ? screen.since : Date.now() };
  for (const [terminalId, one] of [...waiting]) tryOpen(terminalId, one);
  tell();
}
/** News of a discussion that goes on in a pane: its table opens by itself, once. */
export function seatDiscussion(projectId: string, terminalId: string, item: DiscussionItem) {
  const one = { projectId, item };
  waiting.set(terminalId, one); tryOpen(terminalId, one); tell();
}
export const leaveWaiting = (terminalId: string) => { waiting.delete(terminalId); };
/** The owner's click on the discussion's line. */
export function openTable(projectId: string, terminalId: string, item: DiscussionItem) { put(projectId, terminalId, item); tell(); }
export function foldTable(projectId: string) { if (tables.delete(projectId)) tell(); }
export function readAnswer(projectId: string, runId: string | null) {
  const table = tables.get(projectId);
  if (table && table.reading !== runId) { tables.set(projectId, { ...table, reading: runId }); tell(); }
}
/** Escape: closes the answer being read, else folds the table. */
export const stepBack = (projectId: string) => tables.get(projectId)?.reading ? readAnswer(projectId, null) : foldTable(projectId);

const FIELD = 'input, textarea, [contenteditable="true"]';
/** Whether a table may take the conversation's and the right column's place now. An open file with nothing unsaved and the focus elsewhere is asked to close
 * (closeFile), and the table opens once it is gone. The focus is moved only from the column, which goes, to that column's button. */
export function mayOpen(layerOpen: () => boolean, closeFile: (() => void) | null) {
  const active = document.activeElement;
  if (layerOpen() || document.querySelector('.file-tab-dirty') || active?.closest('.file-preview')) return false;
  const inColumn = !!active?.closest('.activity-pane');
  if (inColumn && active!.matches(FIELD)) return false;
  if (closeFile) { closeFile(); return false; }
  if (inColumn) document.querySelector<HTMLElement>('.titlebar .activity-toggle')?.focus({ preventScroll: true });
  return true;
}

export type Reply = { id: string | null; at: number };
/** The lead's reply after `since` once it is whole: the last message of the first round that said something. id null: its round broke off with none. */
export function replyAfter(model: NativeEntry['model'] | undefined, since: number): Reply | null {
  if (!model) return null;
  let reply: NativeEntry['model']['items'][string] | null = null, newest: number | null = null;
  for (let i = model.order.length - 1; i >= 0; i--) {
    const item = model.items[model.order[i]];
    if (item?.at == null) continue;
    if (item.at < since) break;
    newest ??= item.at;
    if (item.kind === 'agent-message' && item.turnId !== reply?.turnId) reply = item;
  }
  const { running, status } = model.turn;
  if (reply) return running && (!reply.turnId || reply.turnId === model.round?.id) ? null : { id: reply.id, at: reply.at! };
  return newest !== null && !running && (status === 'failed' || status === 'interrupted') ? { id: null, at: newest } : null;
}
