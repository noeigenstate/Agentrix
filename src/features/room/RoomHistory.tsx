// The room's earlier conversations, above the current one in a pane's scroll: every agent that held the pane before a switch, read-only, in the
// reading view's own feed, with a quiet switch line between them. It asks main for a page only when the top of the conversation comes near
// (its first page once the view below is shown and has no earlier pages of its own, the next ones by its button or once the owner scrolls up), and holds the view still while a page lands above it. It draws no
// tool step, result card or notice, writes to no terminal and expands nothing. The room's items of a segment (a role's run that ended, its words calling
// the owner) are drawn in it as the live conversation draws them, and main's pushes since a page was read keep its records new (withLive).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Question } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { roleName } from '../../shared/role-steps.ts';
import { useTeam } from '../../shared/useSeatNames.ts';
import { ConversationDecorations, ConversationFeed } from '../reading/ConversationFeed';
import { TimelineStep, UserImages } from '../reading/feed-parts';
import { historyIds, roomParts, seamWords, withLive, type RoomGroup } from './room-entries';
import { ROOM_PAGE, useRoomHistory } from './useRoomHistory';
import { showInHistory } from './room-shown';
import { RoomLiveItem } from './RoomLive';
import { usePaneEntries } from './useRoomLive';
import './room.css';

// A feed of its own decorations: no live status, result anchor, quote or frame of the conversation below reaches the history.
const READ_ONLY = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };

export function RoomGroups({ groups, projectId, terminalId, onError, onOpenLink }: {
  groups: readonly RoomGroup[]; projectId: string; terminalId: string; onError: (message: string) => void; onOpenLink?: (target: string) => void;
}) {
  const team = useTeam(projectId), lead = roleName(team.names, team.lead ?? undefined, t) ?? t('总指挥');
  // A member by its seat's name; a run named without its seat is a role, never a guessed one.
  const parts = useMemo(() => roomParts(groups, targets => targets.map(target =>
    'seat' in target ? roleName(team.names, target.seat, t) ?? target.seat : t('角色'))), [groups, team.names]);
  return <ConversationDecorations.Provider value={READ_ONLY}>
    {parts.map(part => part.kind === 'seam' ? <p key={part.key} className="room-seam" role="separator">{seamWords(part, lead, t)}</p>
      : part.kind === 'room' ? <RoomLiveItem key={part.key} item={part.item} projectId={projectId} terminalId={terminalId} onError={onError} />
      : part.kind === 'unconfirmed' ? <TimelineStep key={part.key} at={part.entry.at} kind="user" who={t('来源未确认的输入')} mark={<Question size={18} />} latest={false}>
        <div className="reading-user room-unconfirmed">{part.entry.text && <p>{part.entry.text}</p>}{part.entry.images && <UserImages images={part.entry.images} />}</div>
      </TimelineStep>
      : <ConversationFeed key={part.key} entries={part.entries} agent={part.agent} projectId={projectId} live={false} model={part.model}
        role={part.role === 'lead' ? undefined : roleName(team.names, part.seatId ?? undefined, t) ?? part.seatName ?? t('角色')} onError={onError} onOpenLink={onOpenLink} />)}
  </ConversationDecorations.Provider>;
}

// What lands above the view moves the scroll by as much, so the words in view stay put: at the end, reading, or at the top paging up.
// The scroll is read when the size changes: the view's own ref to it is set only after this child's layout effects have run.
export function keepPlace(node: HTMLElement, scroller: RefObject<HTMLElement | null>) {
  let height = node.offsetHeight;
  const observer = new ResizeObserver(() => {
    const next = node.offsetHeight, area = scroller.current;
    if (area && next !== height) area.scrollTop += next - height;
    height = next;
  });
  observer.observe(node);
  return () => observer.disconnect();
}

// Back at the end with more than this many pages of records drawn, the history draws its newest page only, as the conversation below keeps its
// newest blocks (useVisibleTail): what leaves stays loaded, and comes back a page at a time before main is asked for more.
const ROOM_COMPACT_PAGES = 6;

// The newest `count` records of the loaded groups; a group cut at the top keeps its newest records and its switch line.
function newestRecords(groups: readonly RoomGroup[], count: number): readonly RoomGroup[] {
  let left = count, start = groups.length;
  while (start > 0 && left > 0) left -= groups[--start].entries.length;
  if (left >= 0) return start ? groups.slice(start) : groups;
  const cut = groups[start];
  return [{ ...cut, entries: cut.entries.slice(-left) }, ...groups.slice(start + 1)];
}

// held: the conversation below is not shown yet (still starting or restoring) or still has earlier pages of its own to show first, so the history
// waits above it and asks nothing. autoLoad: the owner has scrolled up from the end; only then does the top coming near ask page after page. At
// the end (or on an empty view, whose top is always in view) only the first page is asked by itself, and the next ones by the button.
export function RoomHistory({ projectId, terminalId, session, scroller, held = false, autoLoad = false, onError, onOpenLink }: {
  projectId: string; terminalId: string; session: string | null; scroller: RefObject<HTMLElement | null>; held?: boolean; autoLoad?: boolean;
  onError: (message: string) => void; onOpenLink?: (target: string) => void;
}) {
  const room = useRoomHistory(projectId, terminalId, session), { more, loading, done, pages } = room;
  // The pages as read, with main's newest word on their records since (a receipt, a run's end, an answer).
  const live = usePaneEntries(projectId, terminalId), groups = useMemo(() => withLive(room.groups, live), [room.groups, live]);
  const root = useRef<HTMLDivElement>(null), top = useRef<HTMLSpanElement>(null);
  // The oldest loaded records left undrawn; a new room (no page yet) draws all it loads.
  const [undrawn, setUndrawn] = useState(0), total = useMemo(() => groups.reduce((sum, group) => sum + group.entries.length, 0), [groups]);
  const hidden = pages ? Math.min(undrawn, total) : 0;
  useLayoutEffect(() => { if (!pages) setUndrawn(0); }, [pages]);
  const drawn = useMemo(() => hidden ? newestRecords(groups, total - hidden) : groups, [groups, total, hidden]);
  const reveal = () => { if (hidden) setUndrawn(Math.max(0, hidden - ROOM_PAGE)); else more(); };
  useLayoutEffect(() => { if (!autoLoad && total - hidden > ROOM_COMPACT_PAGES * ROOM_PAGE) setUndrawn(total - ROOM_PAGE); }, [autoLoad, total, hidden]);
  useEffect(() => {
    if (held || loading || done && !hidden || !autoLoad && pages > 0) return;
    if (typeof IntersectionObserver === 'undefined') { reveal(); return; }
    const area = scroller.current, edge = top.current;
    if (!area || !edge) return;
    // A new observer after each page: one whose edge is still in view asks for the next page at once.
    const observer = new IntersectionObserver(([seen]) => { if (seen.isIntersecting) reveal(); }, { root: area, rootMargin: '200px 0px 0px' });
    observer.observe(edge);
    return () => observer.disconnect();
  }, [held, autoLoad, loading, done, pages, hidden, more, scroller]);
  useLayoutEffect(() => root.current && typeof ResizeObserver !== 'undefined' ? keepPlace(root.current, scroller) : undefined, [scroller]);
  // What the history holds (drawn, or loaded a page up), the live items leave to it: one entry is drawn once.
  useEffect(() => { showInHistory(projectId, terminalId, historyIds(groups)); }, [projectId, terminalId, groups]);
  return <div ref={root} className={`room-history${groups.length ? ' has-history' : ''}`}>
    <span ref={top} className="room-edge" aria-hidden="true" />
    {!held && (!done || hidden > 0) && pages > 0 && <button type="button" className="text-button reading-earlier" disabled={loading} onClick={reveal}>{t('显示更早的对话')}</button>}
    {drawn.length > 0 && <RoomGroups groups={drawn} projectId={projectId} terminalId={terminalId} onError={onError} onOpenLink={onOpenLink} />}
  </div>;
}
