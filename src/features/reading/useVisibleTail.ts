import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { ConversationEntry } from '../../shared/types';
import { keptTurnIds, retainTimelineIdentity, timelineIdentity, type KeptIds } from './reading-timeline-identity.ts';
import { opensRound } from './result-round.ts';
import { onScrollbar, scrollKey, scrollToLatest } from './useStickToBottom.ts';
import { smallCard } from './card-turns.ts';
import { conversationBlocks } from '../../../electron/conversation-blocks.mjs';

type ConversationBlock = { kind: 'message'; entry: ConversationEntry } | { kind: 'tools'; id: string; entries: ConversationEntry[] };
// openedAt: when the message that opened the turn was sent (the owner's, or one main sent that it hides), even when that message is not shown; absent
// for a turn nothing opened. The turn's id and time stay its own records'. told: the words of the hidden message main sent that opened it (a role's end
// told to the lead names the run), so the room's line for that run is drawn before the turn it caused, live or replayed.
type AgentTurn = { kind: 'agent'; id: string; at: number; openedAt?: number; told?: string; blocks: ConversationBlock[] };
type ConversationTurn = { kind: 'user'; entry: ConversationEntry } | AgentTurn;
export const VISIBLE_TAIL_PAGE = 40;
// The main conversation's window, in blocks it shows: about two screens when it opens, a page more each time the owner reaches its top. Its first
// block stays while messages arrive, followed or not, so nothing above the view is taken out under the reader; once the owner is at the end with
// more than COMPACT_VISIBLE drawn, it goes back to the opening window, once.
export const INITIAL_VISIBLE = 16, PAGE_VISIBLE = 12, COMPACT_VISIBLE = 120;
// A small card, also one whose project was closed again, holds no more than this once its reader is at the end (useCardWindow).
export const CARD_VISIBLE = 40;
// How long (ms) a card waits before it lets messages go: past the motion that closes a project.
const CARD_REST = 400;
export const blockId = (block: ConversationBlock) => block.kind === 'message' ? block.entry.id : block.id;
// Node.ELEMENT_NODE and Node.DOCUMENT_POSITION_DISCONNECTED, PRECEDING, FOLLOWING and CONTAINED_BY, read without a DOM.
const ELEMENT = 1, DISCONNECTED = 1, PRECEDING = 2, FOLLOWING = 4, CONTAINED_BY = 16;

// Changes wholly behind the anchor cannot move it: each in a node after it and outside it, or nodes added or taken right behind it or behind a node
// after it, as a reply streaming in below the view. A node no longer in the page tells nothing, and neither does a delivery without records.
const follows = (anchor: Element, node: Node | null) => !!node && (anchor.compareDocumentPosition(node) & (DISCONNECTED | FOLLOWING | CONTAINED_BY)) === FOLLOWING;
const behind = (anchor: Element | undefined, records: readonly MutationRecord[]) => !!anchor && records.length > 0
  && records.every(({ type, target, previousSibling: prior }) => follows(anchor, target) || type === 'childList' && !!prior && (prior.contains(anchor) || follows(anchor, prior)));

// What the main conversation leaves out: a message main sent the agent on its own (a wake-up or self-check, `internal`) and Agentrix's notice to it.
// Neither is the owner's words; the agent's answer stays. A split keeps them.
export const mainHides = (entry: ConversationEntry) => entry.role === 'user' && (entry.internal === true || entry.sender?.kind === 'system');

// The messages main sent that joined a round, each by the first record after it (several in a row as one), and when the last one came. The agent's turn may
// have ended before one with no closing words, which no record tells, so the feed may place what was started before it above what came after it.
export type JoinedWake = { at: number; told: string };
export function joinedWakes(entries: readonly ConversationEntry[]): { before: ReadonlyMap<string, JoinedWake>; last: number | null } {
  const before = new Map<string, JoinedWake>();
  let wake: JoinedWake | undefined, last: number | null = null;
  entries.forEach((entry, index) => {
    if (entry.queued || entry.notice) return;
    if (entry.role === 'user' && entry.internal && !opensRound(entries, index)) {
      wake = { at: entry.at, told: `${wake ? `${wake.told}\n` : ''}${entry.text ?? ''}` };
      last = entry.at;
      return;
    }
    if (wake && entry.role !== 'user') before.set(entry.id, wake);
    wake = undefined;
  });
  return { before, last };
}

// Slice after grouping: consecutive tools count as one reading block. main: the main conversation, where what mainHides names stays only where it begins a
// round (opensRound), as the turn's edge it draws nothing for; one that joined the round in hand goes.
export function blocks(entries: readonly ConversationEntry[], main = false): ConversationBlock[] {
  return conversationBlocks(main ? entries.filter((entry, index) => !mainHides(entry) || opensRound(entries, index)) : entries).map(group => group[0].role === 'tool'
    ? { kind: 'tools', id: timelineIdentity(group[0])?.tools?.id ?? group[0].id, entries: group }
    : { kind: 'message', entry: group[0] });
}

// The ids the turns of a conversation keep while pages are put before it. Only such a page reads the entries (each of Agentrix's own lines ends a turn, as
// the feed draws them): a change after it finds the same first entry and costs nothing.
export type KeptTurns = { grouped: readonly ConversationBlock[]; retained: readonly ConversationEntry[]; ids: KeptIds };
const NO_IDS: KeptIds = new Map();
const firstEntry = (block: ConversationBlock | undefined) => block?.kind === 'tools' ? block.entries[0] : block?.entry;
const isNotice = (block: ConversationBlock) => block.kind === 'message' && block.entry.notice === true;
const entriesOf = (grouped: readonly ConversationBlock[]) => grouped.flatMap((block): ConversationEntry[] => block.kind === 'tools' ? block.entries
  : [isNotice(block) ? { ...block.entry, role: 'user' } : block.entry]);
export function keepTurns(last: KeptTurns | undefined, grouped: readonly ConversationBlock[]): KeptTurns {
  if (last && firstEntry(last.grouped[0])?.id === firstEntry(grouped[0])?.id) return { ...last, grouped };
  const before = entriesOf(last?.grouped ?? []), known = new Set(before.map(entry => entry.id)), entries = entriesOf(grouped);
  if (entries.findIndex(entry => known.has(entry.id)) <= 0) return { grouped, retained: [], ids: NO_IDS };
  const retained = retainTimelineIdentity(retainTimelineIdentity(last!.retained, before), entries);
  return { grouped, retained, ids: keptTurnIds(retained) };
}

// Page by content blocks, then nest the visible ones in turns. Read the prefix only for parent identity/time:
// revealing earlier content in the same turn must not remount its tools or change the agent's timestamp.
// main: the main conversation, whose hidden messages end the agent's turn and are drawn as nothing.
export function conversationTurns(grouped: readonly ConversationBlock[], start = 0, main = false): ConversationTurn[] {
  const result: ConversationTurn[] = [];
  let agent: AgentTurn | undefined, opened: number | undefined, told: string | undefined;
  grouped.forEach((block, index) => {
    if (block.kind === 'message' && block.entry.role === 'user') {
      agent = undefined; opened = block.entry.at; told = main && mainHides(block.entry) ? block.entry.text : undefined;
      if (index < start || main && mainHides(block.entry)) return;
      result.push({ kind: 'user', entry: block.entry });
    } else {
      if (!agent) {
        const entry = block.kind === 'tools' ? block.entries[0] : block.entry;
        const identity = timelineIdentity(entry)?.turn;
        agent = { kind: 'agent', id: identity?.id ?? blockId(block), at: identity?.at ?? entry.at, ...(opened != null ? { openedAt: opened } : {}),
          ...(told ? { told } : {}), blocks: [] };
      } else if (!agent.blocks.length && isNotice(grouped[index - 1]) && !isNotice(block)) {
        // The feed names the words after one of Agentrix's own lines by their first block, also when the line is above the window.
        agent = { ...agent, id: blockId(block) };
      }
      if (index >= start) {
        if (!agent.blocks.length) result.push(agent);
        agent.blocks.push(block);
      }
    }
  });
  return result;
}

// The main conversation draws a group of steps only for the answer cards it keeps (ConversationFeed), so a window counts its messages.
export const shownBlock = (block: ConversationBlock) => block.kind === 'message' && !mainHides(block.entry);

// counts: the items the window counts (all by default); the ones between them come along uncounted.
export function visibleTail<T>(items: readonly T[], count = VISIBLE_TAIL_PAGE, anchor?: (item: T) => boolean, counts?: (item: T) => boolean) {
  const anchored = anchor ? items.findIndex(anchor) : -1;
  const start = anchored >= 0 ? anchored : counts ? countedStart(items, count, counts) : Math.max(0, items.length - count);
  return { visible: items.slice(start), earlier: start };
}

// Where a tail of `count` counted items begins (the start when there are fewer).
function countedStart<T>(items: readonly T[], count: number, counts: (item: T) => boolean) {
  let seen = 0;
  for (let index = items.length - 1; index >= 0; index--) if (counts(items[index]) && ++seen === count) return index;
  return 0;
}

export function prependScrollTop(top: number, beforeHeight: number, afterHeight: number) { return top + afterHeight - beforeHeight; }

// What moves the view up or down: any wheel or finger, a key that scrolls (scrollKey) and a press on the scrollbar. A click or a control's own key does not.
const GESTURES: Record<string, (node: HTMLElement, event: Event) => boolean> = { wheel: () => true, touchmove: () => true,
  keydown: (_node, event) => !!scrollKey(event as KeyboardEvent), pointerdown: (node, event) => onScrollbar(node, event as PointerEvent) };

// The line being read, the block of the first entry in view that the view begins in, keeps its place while a page lands above it. Until the page has
// settled, commits, Markdown ones in a child too, are compensated before the next frame (a content ResizeObserver misses changes that cancel in total height); after
// that only sizes are followed, so a picture or a diagram drawn late above still leaves the words in place. Once the reader moves the view, the place is theirs and the hold ends; but
// from the moment the page is asked to be drawn (landed) until the commit that draws it, nothing ends the hold: what lands above is added to wherever
// the reader is then, once (at the top the browser anchors nothing), and only after that does their move end it.
function holdPlace(node: HTMLElement) {
  const y = node.getBoundingClientRect?.().top;
  const anchor = y === undefined ? undefined : Array.from(node.querySelectorAll<HTMLElement>('[data-reading-entry]')).find(element => element.getBoundingClientRect().bottom > y);
  // What is held, by its top in the content (its top in view plus the scroll), which no scroll moves: the line, and the anchor for a line that is drawn anew.
  // The parts of a long answer above the line change their height too, so its own top is no place of the line's. height: the content's, for an anchor that went.
  const placeOf = (element: Element) => element.getBoundingClientRect().top + node.scrollTop;
  const line = anchor && [...anchor.querySelectorAll?.('.reading-markdown > *') ?? []].find(block => block.getBoundingClientRect().bottom > y!);
  const marks = [line, anchor].filter(element => element !== undefined).map(element => ({ element, place: placeOf(element) }));
  let height = node.scrollHeight;
  // at: where the hold left the view. Found anywhere else and the words with it, someone moved it (a key that scrolls, a quote's jump, a drag selecting text).
  let held = true, watching = true, arriving = false, at = node.scrollTop;
  let idle: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  const adjust = () => {
    if (!held) return;
    const now = node.scrollTop, scrolled = now - at;
    // How far what changed above moved the line in the content: the view goes as far from where it is now.
    const left = marks.filter(({ element }) => element.isConnected), before = left[0]?.place;
    for (const mark of left) mark.place = placeOf(mark.element);
    const moved = left.length ? left[0].place - before : prependScrollTop(0, height, node.scrollHeight);
    // While the turns are held (held-turns.ts) the browser keeps the words in their place itself: the view has gone as far as they did, and nobody moved it.
    const kept = Math.abs(scrolled) > 1 && Math.abs(moved - scrolled) <= 1;
    if (!arriving && !kept && Math.abs(scrolled) > 1) { stop(); return; }
    height = node.scrollHeight; at = kept ? now : now + moved;
    if (moved && !kept) node.scrollTo({ top: at, behavior: 'instant' });
  };
  // Settled: a commit is read no more, so a reply streaming in below costs nothing; the sizes above are still followed.
  const settled = () => { clearTimeout(idle); clearTimeout(deadline); watching = false; mutations?.disconnect(); };
  const settle = () => {
    if (!deadline || !watching) return;
    clearTimeout(idle);
    idle = setTimeout(settled, 300);
  };
  const layoutChanged = () => { adjust(); settle(); };
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layoutChanged);
  // After the first look, only what a commit adds above the anchor joins (the page's entries as they land): a mutation never registers the whole
  // conversation again.
  const watchAbove = (entry: Element) => { if (anchor && anchor.compareDocumentPosition(entry) & PRECEDING) resize?.observe(entry); };
  const observeAdded = (records: readonly MutationRecord[]) => {
    for (const record of records) for (const added of record.addedNodes) {
      if (added.nodeType !== ELEMENT) continue;
      const element = added as Element;
      if (element.matches('[data-reading-entry]')) watchAbove(element);
      element.querySelectorAll('[data-reading-entry]').forEach(watchAbove);
    }
  };
  // The view is watched whole (the room's history may be its first child); a commit takes its own changes, and those behind the anchor measure nothing.
  const changed = (records: readonly MutationRecord[] = []) => {
    if (!behind(anchor, records)) { observeAdded(records); adjust(); if (records.length) settle(); }
  };
  const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(changed);
  const gestures = Object.entries(GESTURES).map(([name, moves]) => [name, (event: Event) => { if (!arriving && moves(node, event)) stop(); }] as const);
  const stop = () => {
    held = false; arriving = false; settled(); resize?.disconnect();
    for (const [name, listener] of gestures) node.removeEventListener?.(name, listener);
  };
  if (anchor) {
    if (node.firstElementChild) resize?.observe(node.firstElementChild);
    // The prefix as well: an image above and a card below can resize by opposite amounts.
    for (const entry of node.querySelectorAll<HTMLElement>('[data-reading-entry]')) {
      resize?.observe(entry);
      if (entry === anchor) break;
    }
    // Only the attributes that change a layout: a highlight, a copied mark or an entering motion moves nothing.
    mutations?.observe(node, { childList: true, subtree: true, characterData: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
    resize?.observe(node);
  }
  for (const [name, listener] of gestures) node.addEventListener?.(name, listener, { passive: true });
  return {
    held: () => held, stop,
    // drawn: this commit draws the page. It is compensated even when the reader moved meanwhile; from then commits are followed until they have been
    // quiet for 300 ms, 2 s at most, and a move of the reader's ends the hold.
    commit: (drawn: boolean) => {
      const landing = drawn && arriving;
      // Nothing in the view changed with this commit: the layout is not read for it.
      const records = watching || landing ? mutations?.takeRecords?.() : undefined;
      if (landing || watching && records?.length !== 0) changed(records);
      if (!landing || !held) return;
      arriving = false; deadline = setTimeout(settled, 2000); settle();
    },
    // The page is asked to be drawn: until the commit that draws it, the hold is kept whatever the reader does.
    landed: () => { if (held) arriving = true; },
  };
}

// The messages a card at its end must keep so that nothing in view moves: from the last one that begins at or above the view's top on. The folded words of an
// ended round take no room and are none. null when no message begins there, or the card is not laid out.
function neededInView(node: HTMLElement, visible: readonly ConversationBlock[]) {
  const top = node.getBoundingClientRect().top, places = new Map(visible.map((block, index) => [blockId(block), index]));
  const first = [...node.querySelectorAll<HTMLElement>('[data-reading-entry]')].reverse().find(entry => places.has(entry.dataset.readingEntry!)
    && entry.getClientRects().length > 0 && entry.getBoundingClientRect().top <= top);
  return first ? visible.slice(places.get(first.dataset.readingEntry!)).filter(shownBlock).length : null;
}

function selectedIn(node: HTMLElement) {
  const selection = getSelection();
  return !!selection && !selection.isCollapsed && selection.containsNode(node, true);
}

// The window of a small card. drawn: what the last commit drew. cut: the card has let messages go. draw: draws the newest `count` messages.
type Drawn = { visible: readonly ConversationBlock[]; shown: number; earlier: number; stuck: boolean };
function useCardWindow(container: RefObject<HTMLElement | null>, drawn: RefObject<Drawn>, cut: boolean, conversation: string, draw: (count: number) => void) {
  const rest = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Looked at after each commit, since the one that closes a project changes nothing else here, but measured once the card rests. What cannot go yet
  // (words selected, or more in view than would stay) is looked at again with the next commit.
  useLayoutEffect(() => {
    if (rest.current !== undefined || !drawn.current.stuck || drawn.current.shown <= CARD_VISIBLE || !smallCard(container.current)) return;
    rest.current = setTimeout(() => {
      rest.current = undefined;
      const node = smallCard(container.current), { visible, shown, stuck } = drawn.current;
      if (!node || !stuck || shown <= CARD_VISIBLE || node.scrollHeight - node.clientHeight - node.scrollTop > 1 || selectedIn(node)) return;
      const needed = neededInView(node, visible), count = Math.max(INITIAL_VISIBLE, needed ?? shown);
      if (shown - count >= PAGE_VISIBLE) draw(count);
    }, CARD_REST);
  });
  useLayoutEffect(() => () => { clearTimeout(rest.current); rest.current = undefined; }, [conversation]);
  // A card that let messages go can be left with too few for its view: its project is opened, or a round's words fold. The ones before them come back
  // before that is painted, a page at a time and up to what an opened conversation holds. The sizes are read as they are reported, laid out already.
  useLayoutEffect(() => {
    const node = container.current;
    if (!cut || !node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const { shown, stuck } = drawn.current, unfilled = () => drawn.current.earlier > 0 && node.clientHeight > 0 && node.scrollHeight <= node.clientHeight;
      if (!stuck || !unfilled()) return;
      for (let count = shown + PAGE_VISIBLE; count <= COMPACT_VISIBLE && unfilled(); count += PAGE_VISIBLE) flushSync(() => draw(count));
      scrollToLatest(node);
    });
    for (const target of [node, ...node.children]) observer.observe(target);
    return () => observer.disconnect();
  }, [cut, conversation]);
}

// How far from the view, in its own heights, a turn is left out.
const FAR_VIEWS = 2;
// Reading far up, a page that lands above has the browser style every turn drawn again: 0.5 s with 940 messages. So as a page is asked for, the turns far below
// the view are left to the browser to skip (content-visibility: auto): each keeps the height it had (contain-intrinsic-block-size, workspace.css), so nothing
// moves, and one with selected words or the focus in it is never skipped. They come back before the view gets to them, and all of them at the end.
function useFarTurns(container: RefObject<HTMLElement | null>, stuck: boolean, conversation: string) {
  const far = useRef(new Set<HTMLElement>()), watched = useRef<(() => void) | undefined>(undefined);
  const show = (turn: HTMLElement) => { turn.style.contentVisibility = ''; far.current.delete(turn); };
  const showAll = () => { far.current.forEach(show); watched.current?.(); watched.current = undefined; };
  useLayoutEffect(() => { if (stuck) showAll(); }, [stuck]);
  useLayoutEffect(() => showAll, [conversation]);
  const watch = (node: HTMLElement) => {
    // In the scroll event, so also a jump into the middle of them is painted whole: on its own the browser draws them a frame later.
    const onScroll = () => {
      if (!far.current.size) return;
      const view = node.getBoundingClientRect(), reach = FAR_VIEWS * view.height;
      const near = [...far.current].filter(turn => { const { top, bottom } = turn.getBoundingClientRect(); return bottom >= view.top - reach && top <= view.bottom + reach; });
      near.forEach(show);
    };
    // At another width they have other heights.
    const width = node.clientWidth, sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { if (node.clientWidth !== width) showAll(); });
    node.addEventListener('scroll', onScroll, { passive: true }); sizes?.observe(node);
    return () => { node.removeEventListener('scroll', onScroll); sizes?.disconnect(); };
  };
  return () => {
    const node = container.current, view = node?.getBoundingClientRect?.();
    if (!node || !view) return;
    const below = [...node.querySelectorAll<HTMLElement>('.conversation-feed > .reading-step')].filter(turn => turn.getBoundingClientRect().top > view.bottom + FAR_VIEWS * view.height);
    if (!below.length) return;
    for (const turn of far.current) if (!turn.isConnected) far.current.delete(turn);
    // Not the turn of the last message: it may be growing, and the scroll that follows the end reads its place (useStickToBottom).
    const last = [...node.querySelectorAll('[data-reading-entry]')].at(-1)?.closest<HTMLElement>('.conversation-feed > .reading-step');
    for (const turn of below.slice(0, last ? Math.max(0, below.indexOf(last)) : 0)) if (!far.current.has(turn)) { turn.style.contentVisibility = 'auto'; far.current.add(turn); }
    if (far.current.size) watched.current ??= watch(node);
  };
}

export function useVisibleTail(grouped: readonly ConversationBlock[], conversation: string, container: RefObject<HTMLElement | null>, stuck: boolean, holdPosition: () => void,
  remote?: { hasEarlier: boolean; loading: boolean; loadEarlier: () => Promise<boolean | void> }) {
  const [page, setPage] = useState({ conversation, count: INITIAL_VISIBLE, cut: false });
  const previous = useRef<{ conversation: string; first: string | undefined }>({ conversation, first: undefined });
  // commit: the window a commit drew, by its count, so the page's own commit is told from those before it.
  const prepend = useRef<{ commit: (count: number) => void; cancel: () => void } | null>(null);
  const count = page.conversation === conversation ? page.count : INITIAL_VISIBLE;
  const first = previous.current.conversation === conversation ? previous.current.first : undefined;
  const tail = visibleTail(grouped, count, first === undefined ? undefined : block => blockId(block) === first, shownBlock);
  const shown = tail.visible.filter(shownBlock).length;
  // What the last commit drew, read by a page that lands after later renders and by the card's window.
  const drawn = useRef<Drawn>({ visible: tail.visible, shown, earlier: tail.earlier, stuck });
  // The window goes to the newest `count` messages, whatever its first one was.
  const draw = (count: number, cut: boolean) => { previous.current = { conversation, first: undefined }; setPage({ conversation, count, cut }); };
  const cut = page.conversation === conversation && page.cut;
  useLayoutEffect(() => {
    prepend.current?.cancel();
    return () => prepend.current?.cancel();
  }, [conversation]);
  useLayoutEffect(() => {
    if (stuck) prepend.current?.cancel();
    else prepend.current?.commit(count);
    previous.current = { conversation, first: tail.visible[0] ? blockId(tail.visible[0]) : undefined };
    drawn.current = { visible: tail.visible, shown, earlier: tail.earlier, stuck };
  });
  // Back at the end with a long window drawn (pages above or messages that arrived), it shrinks to the opening one; what leaves is a page away above.
  // A small card has a rule of its own.
  useLayoutEffect(() => {
    if (stuck && shown > COMPACT_VISIBLE && !smallCard(container.current)) draw(INITIAL_VISIBLE, false);
  }, [stuck, shown, conversation]);
  useCardWindow(container, drawn, cut, conversation, count => draw(count, true));
  const leaveFar = useFarTurns(container, stuck, conversation);
  // Asks for a longer window, with the reader's place held from now until it is drawn (draw) and has settled.
  const ask = (node: HTMLElement) => {
    prepend.current?.cancel();
    leaveFar();
    let hold = holdPlace(node), wanted = Infinity;
    const request = { commit: (drawn: number) => hold.commit(drawn >= wanted), cancel: () => { hold.stop(); if (prepend.current === request) prepend.current = null; },
      // If the reader moved the view meanwhile (a gesture ends the hold while a page is on its way), it lands held where they are now. The streaming anchor
      // is released only here: a render before (loading) keeps the window the reader sees.
      draw: (count: number) => {
        if (!hold.held()) hold = holdPlace(node);
        previous.current = { conversation, first: undefined };
        wanted = count; setPage({ conversation, count, cut }); hold.landed();
      } };
    prepend.current = request;
    holdPosition();
    return request;
  };
  const showEarlier = () => {
    const node = container.current;
    if (!node || remote?.loading || !tail.earlier && !remote?.hasEarlier) return Promise.resolve();
    // A page more of what is held here first; only once all of it is drawn does the remote source give older entries, which then join the window.
    // The window grows from the one drawn last (messages may have arrived while the remote page was on its way).
    const request = ask(node), more = () => request.draw(drawn.current.shown + PAGE_VISIBLE);
    if (tail.earlier || !remote) { more(); return Promise.resolve(); }
    // The page joins the window whatever the reader did meanwhile.
    return remote.loadEarlier().then(result => {
      if (prepend.current !== request) return;
      if (result === false) request.cancel(); else more();
    });
  };
  // One step to the message a quote is after: the block at index, or -1 while it is not loaded. A loaded one is drawn at once with a page before it, however far
  // up, after a frame that shows the quote looking; until then a page of the remote source is loaded and none of it drawn, so the view goes on as it was
  // (following its end too). false: nothing more came of it.
  const reach = async (index: number, ended: AbortSignal) => {
    if (index < 0) return !!remote?.hasEarlier && await remote.loadEarlier() !== false;
    if (index >= tail.earlier) return false;
    const count = grouped.slice(index).filter(shownBlock).length + PAGE_VISIBLE;
    await new Promise(painted => requestAnimationFrame(() => setTimeout(painted)));
    const node = container.current;
    if (!node || ended.aborted) return false;
    // In one commit with the end let go of: at the end the long window would shrink again.
    flushSync(() => ask(node).draw(count));
    return true;
  };
  return { ...tail, hasEarlier: tail.earlier > 0 || !!remote?.hasEarlier, showEarlier, reach };
}
