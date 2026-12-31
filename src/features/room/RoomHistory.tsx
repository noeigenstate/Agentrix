// The room's earlier conversations, above the current one in a pane's scroll: every agent that held the pane before a switch, read-only, in the
// reading view's own feed, with a quiet switch line between them. It asks main for a page only when the top of the conversation comes near
// (its first page once the view below is shown and has no earlier pages of its own, the next ones by its button or once the owner scrolls up), and holds the view still while a page lands above it. It draws no
// tool step, result card or notice, writes to no terminal and expands nothing. The room's items of a segment (a role's run that ended, its words calling
// the owner) are drawn in it as the live conversation draws them, and main's pushes since a page was read keep its records new (withLive).
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Question } from '@phosphor-icons/react';
import { currentLanguage, t } from '../../shared/i18n';
import { roleName } from '../../shared/role-steps.ts';
import { useTeam } from '../../shared/useSeatNames.ts';
import { ConversationDecorations, ConversationFeed } from '../reading/ConversationFeed';
import { TimelineStep, UserMessage } from '../reading/feed-parts';
import { historyIds, roomParts, seamWords, withLive, type RoomGroup } from './room-entries';
import { ROOM_PAGE, useRoomHistory } from './useRoomHistory';
import { showInHistory } from './room-shown';
import { RoomLiveItem } from './RoomLive';
import { ownerItems, type LiveEntry } from './room-live.ts';
import { isResearcher } from '../../shared/position-panes.ts';
import { subscribeLanguage, usePaneEntries } from './useRoomLive';
import './room.css';

// A feed of its own decorations: no live status, result anchor, quote or frame of the conversation below reaches the history.
const READ_ONLY = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
const EMPTY_GROUPS: readonly RoomGroup[] = [];
const EMPTY_IDS: readonly string[] = [];
const groupIdsCache = new WeakMap<RoomGroup['entries'], readonly string[]>();

type CachedGroupIds = { entries: RoomGroup['entries']; ids: readonly string[] };
const sameIdShape = (a: RoomGroup['entries'], b: RoomGroup['entries']) => a === b || a.length === b.length && a.every((entry, i) => {
  const other = b[i];
  return entry === other || entry.id === other.id && entry.blocks === other.blocks && entry.withLead === other.withLead && entry.speaker === other.speaker;
});

// Caches historyIds per group entries (and across withLive array re-creations when only another segment changed).
function cachedHistoryIds(groups: readonly RoomGroup[], bySegment: Map<string, CachedGroupIds>): readonly string[] {
  if (!groups.length) return EMPTY_IDS;
  const ids: string[] = [];
  for (const group of groups) {
    let cached = groupIdsCache.get(group.entries);
    if (!cached) {
      const prev = bySegment.get(group.segment.id);
      cached = prev && sameIdShape(prev.entries, group.entries) ? prev.ids : historyIds([group]);
      groupIdsCache.set(group.entries, cached);
    }
    bySegment.set(group.segment.id, { entries: group.entries, ids: cached });
    for (const id of cached) ids.push(id);
  }
  return ids;
}

export const RoomGroups = memo(function RoomGroups({ groups, projectId, terminalId, onError, onOpenLink }: {
  groups: readonly RoomGroup[]; projectId: string; terminalId: string; onError: (message: string) => void; onOpenLink?: (target: string) => void;
}) {
  const language = useSyncExternalStore(subscribeLanguage, currentLanguage, currentLanguage);
  const team = useTeam(projectId, terminalId), lead = roleName(team.names, team.lead ?? undefined, t) ?? t('总指挥');
  // A member by its seat's name; a run named without its seat is a role, never a guessed one. A new language makes the records anew, so the feed draws them again.
  const parts = useMemo(() => roomParts(groups, targets => targets.map(target =>
    'seat' in target ? roleName(team.names, target.seat, t) ?? target.seat : t('角色'))), [groups, team.names, language]);
  return <ConversationDecorations.Provider value={READ_ONLY}>
    {parts.map(part => part.kind === 'room' && isResearcher(projectId, terminalId) && !ownerItems([part.item]).length ? null
      : part.kind === 'seam' ? <p key={part.key} className="room-seam" role="separator">{seamWords(part, lead, t)}</p>
      : part.kind === 'room' ? <RoomLiveItem key={part.key} item={part.item} projectId={projectId} terminalId={terminalId} onError={onError} />
      : part.kind === 'unconfirmed' ? <TimelineStep key={part.key} at={part.entry.at} kind="user" who={t('来源未核实的消息')} mark={<Question size={18} />} latest={false}>
        <div className="reading-user room-unconfirmed"><UserMessage text={part.entry.text ?? ''} images={part.entry.images} imagesOmitted={part.entry.imagesOmitted}
          projectId={projectId} onError={onError} /></div>
      </TimelineStep>
      : <ConversationFeed key={part.key} entries={part.entries} agent={part.agent} projectId={projectId} terminalId={terminalId} live={false} model={part.model}
        role={part.role === 'lead' ? undefined : roleName(team.names, part.seatId ?? undefined, t) ?? part.seatName ?? t('角色')} onError={onError} onOpenLink={onOpenLink} />)}
  </ConversationDecorations.Provider>;
});

function entryHeight(entry: ResizeObserverEntry | undefined): number | null {
  const box = entry?.borderBoxSize;
  const size = box ? (Array.isArray(box) ? box[0] : (box as unknown as { 0?: ResizeObserverSize; blockSize?: number })[0] ?? box) : null;
  if (size && typeof (size as ResizeObserverSize).blockSize === 'number') return (size as ResizeObserverSize).blockSize;
  return typeof entry?.contentRect?.height === 'number' ? entry.contentRect.height : null;
}

const earlierWords = () => t('显示更早的对话');

type KeepPlace = (() => void) & { setPaused: (paused: boolean) => void };

// What lands above the view moves the scroll by as much, so the words in view stay put: at the end, reading, or at the top paging up.
// Height comes from ResizeObserverEntry (never forcing layout with offsetHeight), and the scrollTop write is deferred to the next
// animation frame so read and write never alternate with scroll-follow in the same frame. Pausing disconnects the observer and cancels
// the frame while keeping any pending delta for resume; stopping (unmount) discards it.
export function keepPlace(node: HTMLElement, scroller: RefObject<HTMLElement | null>, initialPaused = false): KeepPlace {
  let height: number | null = null, pending = 0, frame: number | null = null, paused = initialPaused, stopped = false;
  let observer: ResizeObserver | null = null;
  const cancel = () => {
    if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    frame = null;
  };
  const flush = () => {
    frame = null;
    if (stopped || paused) return;
    const area = scroller.current, delta = pending;
    pending = 0;
    if (area && delta) area.scrollTop += delta;
  };
  const schedule = () => {
    if (stopped || paused || !pending) return;
    if (typeof requestAnimationFrame !== 'function') { flush(); return; }
    if (frame === null) frame = requestAnimationFrame(flush);
  };
  const onResize = (entries: ResizeObserverEntry[]) => {
    if (stopped || paused) return;
    const next = entryHeight(entries?.[0]) ?? node.offsetHeight;
    if (height === null) { height = next; return; }
    if (next === height) return;
    pending += next - height;
    height = next;
    schedule();
  };
  const watch = () => {
    if (observer || stopped || paused) return;
    observer = new ResizeObserver(onResize);
    observer.observe(node);
  };
  watch();
  const stop = (() => {
    stopped = true;
    observer?.disconnect();
    observer = null;
    pending = 0;
    cancel();
  }) as KeepPlace;
  stop.setPaused = (nextPaused: boolean) => {
    if (stopped || paused === nextPaused) return;
    paused = nextPaused;
    if (paused) { observer?.disconnect(); observer = null; cancel(); return; }
    watch();
    schedule();
  };
  return stop;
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
// A page that stayed unreadable (stalled) is asked again only by the button, by scrolling up to the top anew, or when a paused view is shown again.
// standalone: no live view of the pane is mounted (the start screen), so the history draws the newest messages too. It says that it draws none of them:
// the live view of the conversation that opens draws them from its first moment, and that conversation's own history leaves them to it.
export function RoomHistory({ projectId, terminalId, session, scroller, held = false, autoLoad = false, paused = false, standalone = false, onError, onOpenLink }: {
  projectId: string; terminalId: string; session: string | null; scroller: RefObject<HTMLElement | null>; held?: boolean; autoLoad?: boolean;
  paused?: boolean; standalone?: boolean; onError: (message: string) => void; onOpenLink?: (target: string) => void;
}) {
  const room = useRoomHistory(projectId, terminalId, session, paused, standalone), { more, loading, done, stalled, pages } = room;
  // The pages as read, with main's newest word on their records since (a receipt, a run's end, an answer); frozen while paused.
  const live = usePaneEntries(projectId, terminalId, paused), paneScope = JSON.stringify([projectId, terminalId, session]);
  const heldGroups = useRef<{ scope: string; room: readonly RoomGroup[]; live: ReadonlyMap<string, LiveEntry>; groups: readonly RoomGroup[] } | null>(null);
  const groups = useMemo(() => {
    const prev = heldGroups.current?.scope === paneScope ? heldGroups.current : null;
    if (paused) return prev?.groups ?? EMPTY_GROUPS;
    if (prev && prev.room === room.groups && prev.live === live) return prev.groups;
    const next = withLive(room.groups, live);
    heldGroups.current = { scope: paneScope, room: room.groups, live, groups: next };
    return next;
  }, [paused, paneScope, room.groups, live]);
  const earlier = useSyncExternalStore(subscribeLanguage, earlierWords, earlierWords);
  const root = useRef<HTMLDivElement>(null), top = useRef<HTMLSpanElement>(null);
  const reportRef = useRef(onError), openLinkRef = useRef(onOpenLink);
  reportRef.current = onError; openLinkRef.current = onOpenLink;
  const handleError = useMemo(() => (message: string) => reportRef.current(message), []);
  const handleOpenLink = useMemo(() => (onOpenLink ? (target: string) => openLinkRef.current?.(target) : undefined), [!!onOpenLink]);
  // The oldest loaded records left undrawn; a new room (no page yet) draws all it loads.
  const [undrawn, setUndrawn] = useState(0), total = useMemo(() => groups.reduce((sum, group) => sum + group.entries.length, 0), [groups]);
  const hidden = pages ? Math.min(undrawn, total) : 0;
  useLayoutEffect(() => { if (!pages) setUndrawn(0); }, [pages]);
  const drawn = useMemo(() => hidden ? newestRecords(groups, total - hidden) : groups, [groups, total, hidden]);
  // Whether the owner came back (from further down, or to a paused view) since the last ask: only then is a stalled page asked again by itself.
  const returned = useRef(false);
  const reveal = () => {
    if (hidden) { setUndrawn(Math.max(0, hidden - ROOM_PAGE)); return; }
    returned.current = false; more();
  };
  useLayoutEffect(() => { if (!paused && !autoLoad && pages && total - hidden > ROOM_COMPACT_PAGES * ROOM_PAGE) setUndrawn(total - ROOM_PAGE); }, [paused, autoLoad, pages, total, hidden]);
  useEffect(() => {
    if (paused) { returned.current = true; return; }
    const resting = () => stalled && !hidden && !returned.current;
    if (held || loading || done && !hidden || !autoLoad && (pages > 0 || resting())) return;
    if (typeof IntersectionObserver === 'undefined') { if (!resting()) reveal(); return; }
    const area = scroller.current, edge = top.current;
    if (!area || !edge) return;
    // A new observer after each page: one whose edge is still in view asks for the next page at once.
    const observer = new IntersectionObserver(([seen]) => {
      if (!seen.isIntersecting) returned.current = true;
      else if (!resting()) reveal();
    }, { root: area, rootMargin: '200px 0px 0px' });
    observer.observe(edge);
    return () => observer.disconnect();
  }, [paused, held, autoLoad, loading, done, stalled, pages, hidden, more, scroller]);
  // Drawn from the start with what the start screen had read, it is above the view at once: the place is held as for a page that lands later (keepPlace).
  useLayoutEffect(() => {
    const node = root.current, area = node?.parentElement;
    if (node && area && total) area.scrollTop += node.offsetHeight;
  }, []);
  const pausedRef = useRef(paused), placer = useRef<KeepPlace | null>(null);
  pausedRef.current = paused;
  useLayoutEffect(() => {
    if (!root.current || typeof ResizeObserver === 'undefined') return;
    const current = keepPlace(root.current, scroller, pausedRef.current);
    placer.current = current;
    return () => { current(); if (placer.current === current) placer.current = null; };
  }, [paneScope, scroller]);
  useLayoutEffect(() => { placer.current?.setPaused(paused); }, [paused]);
  // The scroller says that the history shows something (lead-start.css). Its own ref is not set yet when both are drawn at once.
  // Records with nothing to draw (a message the lead's conversation holds, one the live items draw) are nothing shown: no reason to take the start
  // screen's mark away, and no space that would go as main's page takes their place.
  const shows = useMemo(() => standalone ? roomParts(groups).length > 0 : groups.some(group => group.entries.length > 0), [standalone, groups]);
  useLayoutEffect(() => {
    const area = root.current?.parentElement;
    area?.classList.toggle('has-history', shows);
    return () => area?.classList.remove('has-history');
  }, [shows]);
  // What the history holds (drawn, or loaded a page up), the live items leave to it: one entry is drawn once.
  const idsBySegment = useRef<{ scope: string; map: Map<string, CachedGroupIds> }>({ scope: paneScope, map: new Map() });
  if (idsBySegment.current.scope !== paneScope) idsBySegment.current = { scope: paneScope, map: new Map() };
  const shownIds = useMemo(() => standalone ? EMPTY_IDS : cachedHistoryIds(groups, idsBySegment.current.map), [standalone, groups]);
  const lastShown = useRef<{ projectId: string; terminalId: string; ids: readonly string[] } | null>(null);
  useEffect(() => {
    if (paused) return;
    const prev = lastShown.current;
    if (prev && prev.projectId === projectId && prev.terminalId === terminalId && prev.ids === shownIds) return;
    lastShown.current = { projectId, terminalId, ids: shownIds };
    showInHistory(projectId, terminalId, shownIds);
  }, [projectId, terminalId, shownIds, paused]);
  // A conversation that opens in the start screen's place keeps the room as far down as that screen had it, whatever main's page then leaves to the live items.
  const [took] = useState(!standalone && room.groups.length > 0), asks = !held && (!done || hidden > 0) && (pages > 0 || stalled);
  return <div ref={root} className={`room-history${shows || took || asks ? ' has-history' : ''}`}>
    <span ref={top} className="room-edge" aria-hidden="true" />
    {asks && <button type="button" className="text-button reading-earlier" disabled={loading} onClick={reveal}>{earlier}</button>}
    {drawn.length > 0 && <RoomGroups groups={drawn} projectId={projectId} terminalId={terminalId} onError={handleError} onOpenLink={handleOpenLink} />}
  </div>;
}
