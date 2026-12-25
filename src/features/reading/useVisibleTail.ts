import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ConversationEntry } from '../../shared/types';
import { timelineIdentity } from './reading-timeline-identity.ts';
import { opensRound } from './result-round.ts';
import { onScrollbar, scrollKey } from './useStickToBottom.ts';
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

// Slice after grouping: consecutive tools count as one reading block. main: the main conversation, where what mainHides names stays only where it begins a
// round (opensRound), as the turn's edge it draws nothing for; one that joined the round in hand goes.
export function blocks(entries: readonly ConversationEntry[], main = false): ConversationBlock[] {
  return conversationBlocks(main ? entries.filter((entry, index) => !mainHides(entry) || opensRound(entries, index)) : entries).map(group => group[0].role === 'tool'
    ? { kind: 'tools', id: timelineIdentity(group[0])?.tools?.id ?? group[0].id, entries: group }
    : { kind: 'message', entry: group[0] });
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

// The first entry in view keeps its place while a page lands above it. Until the page has settled, commits, Markdown ones in a child too, are
// compensated before the next frame (a content ResizeObserver misses changes that cancel in total height); after that only sizes are followed, so a
// picture or a diagram drawn late above still leaves the words in place. Once the reader moves the view, the place is theirs and the hold ends; but
// from the moment the page is asked to be drawn (landed) until the commit that draws it, nothing ends the hold: what lands above is added to wherever
// the reader is then, once (at the top the browser anchors nothing), and only after that does their move end it.
function holdPlace(node: HTMLElement) {
  const y = node.getBoundingClientRect?.().top;
  const anchor = y === undefined ? undefined : Array.from(node.querySelectorAll<HTMLElement>('[data-reading-entry]')).find(element => element.getBoundingClientRect().bottom > y);
  // place: the anchor's top in the content (its top in view plus the scroll), which no scroll moves; height: the content's, for an anchor that went.
  let place = anchor && anchor.getBoundingClientRect().top + node.scrollTop, height = node.scrollHeight;
  // at: where the hold left the view. Found anywhere else, someone moved it (a key that scrolls, a quote's jump, a drag selecting text).
  let held = true, watching = true, arriving = false, at = node.scrollTop;
  let idle: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  const adjust = () => {
    if (!held) return;
    const now = node.scrollTop;
    if (!arriving && Math.abs(now - at) > 1) { stop(); return; }
    // How far what changed above moved the anchor in the content: the view goes as far from where it is now.
    const moved = anchor?.isConnected && place !== undefined ? anchor.getBoundingClientRect().top + now - place : prependScrollTop(0, height, node.scrollHeight);
    if (place !== undefined) place += moved;
    height = node.scrollHeight; at = now + moved;
    if (moved) node.scrollTo({ top: at, behavior: 'instant' });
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

export function useVisibleTail(grouped: readonly ConversationBlock[], conversation: string, container: RefObject<HTMLElement | null>, stuck: boolean, holdPosition: () => void,
  remote?: { hasEarlier: boolean; loading: boolean; loadEarlier: () => Promise<boolean | void> }) {
  const [page, setPage] = useState({ conversation, count: INITIAL_VISIBLE });
  const previous = useRef<{ conversation: string; first: string | undefined }>({ conversation, first: undefined });
  // commit: the window a commit drew, by its count, so the page's own commit is told from those before it.
  const prepend = useRef<{ commit: (count: number) => void; cancel: () => void } | null>(null);
  const count = page.conversation === conversation ? page.count : INITIAL_VISIBLE;
  const first = previous.current.conversation === conversation ? previous.current.first : undefined;
  const tail = visibleTail(grouped, count, first === undefined ? undefined : block => blockId(block) === first, shownBlock);
  const shown = tail.visible.filter(shownBlock).length;
  // The messages the last commit drew, read by a page that lands after later renders.
  const drawnShown = useRef(shown);
  useLayoutEffect(() => {
    prepend.current?.cancel();
    return () => prepend.current?.cancel();
  }, [conversation]);
  useLayoutEffect(() => {
    if (stuck) prepend.current?.cancel();
    else prepend.current?.commit(count);
    previous.current = { conversation, first: tail.visible[0] ? blockId(tail.visible[0]) : undefined };
    drawnShown.current = shown;
  });
  // Back at the end with a long window drawn (pages above or messages that arrived), it shrinks to the opening one; what leaves is a page away above.
  useLayoutEffect(() => {
    if (!stuck || shown <= COMPACT_VISIBLE) return;
    previous.current = { conversation, first: undefined };
    setPage({ conversation, count: INITIAL_VISIBLE });
  }, [stuck, shown, conversation]);
  const showEarlier = () => {
    const node = container.current;
    if (!node || remote?.loading || !tail.earlier && !remote?.hasEarlier) return Promise.resolve();
    prepend.current?.cancel();
    let hold = holdPlace(node), wanted = Infinity;
    const request = { commit: (drawn: number) => hold.commit(drawn >= wanted), cancel: () => { hold.stop(); if (prepend.current === request) prepend.current = null; } };
    prepend.current = request;
    holdPosition();
    // A page more of what is held here first; only once all of it is drawn does the remote source give older entries, which then join the window.
    // The window grows from the one drawn last (messages may have arrived while the remote page was on its way).
    const more = () => { wanted = drawnShown.current + PAGE_VISIBLE; setPage({ conversation, count: wanted }); hold.landed(); };
    // Release the streaming anchor only as the page is asked for: a render meanwhile (loading) keeps the window the reader sees.
    if (tail.earlier || !remote) { previous.current = { conversation, first: undefined }; more(); return Promise.resolve(); }
    // The page joins the window whatever the reader did meanwhile; if they moved the view (a gesture ends the hold while the page is on its way), it
    // lands held where they are now.
    return remote.loadEarlier().then(result => {
      if (prepend.current !== request) return;
      if (result === false) { request.cancel(); return; }
      if (!hold.held()) hold = holdPlace(node);
      previous.current = { conversation, first: undefined };
      more();
    });
  };
  return { ...tail, hasEarlier: tail.earlier > 0 || !!remote?.hasEarlier, showEarlier };
}
