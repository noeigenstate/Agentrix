// Where a pane's discussions meet their table: tells the store of one that goes on, and draws the open table over the conversation's own words, which stay as
// they are under it with their reading place. The table's code is loaded as the first one opens.
import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ComponentType, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MESSAGE_JUMP } from '../../shared/message-jump.ts';
import { CONVERSATION_LEFT } from '../../shared/room-types.ts';
import { discussing, type DiscussionItem, type LiveItem, type RunItem } from '../room/room-live';
import { followTables, foldTable, leaveWaiting, seatDiscussion, tableOf, tableOn } from './roundtable-store.ts';

type At = { projectId: string; terminalId: string };
/** A researcher as the room speaks of them. look: the kind of its state; open: it handed back with something to decide; clock: how long it has been at work. */
export type Seat = { name: string; model: string | null; mark: ReactNode; state: string; look: string; open: boolean; clock: string | null };
/** What the room lends the table, so both say the same of a researcher. */
export type RoundtableParts = {
  useSeat: (at: At, run: RunItem) => Seat;
  useTalk: (at: At) => { lead: string; nameOf: (run: RunItem) => string; opening: (run: RunItem) => ReactNode };
  Answer: ComponentType<At & { item: RunItem; onError: (message: string) => void }>;
  openMember: (projectId: string, run: RunItem) => (event: MouseEvent<HTMLElement>) => void;
};
type Props = At & { items: readonly LiveItem[]; parts: RoundtableParts; onError: (message: string) => void };

let loaded: typeof import('./Roundtable') | null = null;

export function RoundtableHost({ projectId, terminalId, items, parts, onError }: Props) {
  const talks = items.filter((item): item is DiscussionItem => item.kind === 'discussion'), going = talks.filter(discussing).at(-1);
  useEffect(() => {
    if (going) seatDiscussion(projectId, terminalId, going);
    return () => leaveWaiting(terminalId);
  }, [projectId, terminalId, going]);
  const read = () => tableOn(projectId, terminalId), table = useSyncExternalStore(followTables, read, read), open = !!table;
  const [view, setView] = useState(loaded), [area, setArea] = useState<Element | null>(null);
  useEffect(() => {
    if (!open || view) return;
    let live = true;
    void import('./Roundtable').then(module => { loaded = module; if (live) setView(module); }, () => foldTable(projectId));
    return () => { live = false; };
  }, [open, view, projectId]);
  useLayoutEffect(() => setArea(open ? document.querySelector(`[data-terminal-id="${CSS.escape(terminalId)}"] .reading-scroll-area`) : null), [open, terminalId]);
  // Gone to a message of the conversation, or to another conversation: the table makes way.
  useEffect(() => {
    if (!area) return;
    const fold = () => foldTable(projectId), left = (event: Event) => { if ((event as CustomEvent<{ terminalId?: string }>).detail?.terminalId === terminalId) fold(); };
    area.addEventListener(MESSAGE_JUMP, fold); window.addEventListener(CONVERSATION_LEFT, left);
    return () => { area.removeEventListener(MESSAGE_JUMP, fold); window.removeEventListener(CONVERSATION_LEFT, left); };
  }, [area, projectId, terminalId]);
  // A pane that no longer draws its conversation holds no table, which the window would count as open.
  useEffect(() => () => { if (tableOf(projectId)?.terminalId === terminalId) foldTable(projectId); }, [projectId, terminalId]);
  if (!table || !view || !area) return null;
  const item = talks.find(({ key }) => key === table.item.key) ?? table.item;
  return createPortal(<view.Roundtable key={item.key} table={table} item={item} projectId={projectId} terminalId={terminalId} parts={parts} onError={onError} />, area);
}
