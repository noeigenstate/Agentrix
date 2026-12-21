import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ConversationEntry } from '../../shared/types';
import { timelineIdentity } from './reading-timeline-identity.ts';
import { opensRound } from './result-round.ts';
import { conversationBlocks } from '../../../electron/conversation-blocks.mjs';

type ConversationBlock = { kind: 'message'; entry: ConversationEntry } | { kind: 'tools'; id: string; entries: ConversationEntry[] };
// openedAt: when the message that opened the turn was sent (the owner's, or one main sent that it hides), even when that message is not shown; absent
// for a turn nothing opened. The turn's id and time stay its own records'. told: the words of the hidden message main sent that opened it (a role's end
// told to the lead names the run), so the room's line for that run is drawn before the turn it caused, live or replayed.
type AgentTurn = { kind: 'agent'; id: string; at: number; openedAt?: number; told?: string; blocks: ConversationBlock[] };
type ConversationTurn = { kind: 'user'; entry: ConversationEntry } | AgentTurn;
export const VISIBLE_TAIL_PAGE = 40;
// The main conversation's window, in blocks it shows: about two screens when it opens, a page more each time the owner reaches its top, and back to
// the opening window once the owner is at the end with more than this many drawn.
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

export function useVisibleTail(grouped: readonly ConversationBlock[], conversation: string, container: RefObject<HTMLElement | null>, stuck: boolean, holdPosition: () => void,
  remote?: { hasEarlier: boolean; loading: boolean; loadEarlier: () => Promise<boolean | void> }) {
  const [page, setPage] = useState({ conversation, count: INITIAL_VISIBLE });
  const previous = useRef<{ conversation: string; first: string | undefined }>({ conversation, first: undefined });
  const prepend = useRef<{ commit: () => void; cancel: () => void } | null>(null);
  const count = page.conversation === conversation ? page.count : INITIAL_VISIBLE;
  const first = !stuck && previous.current.conversation === conversation ? previous.current.first : undefined;
  const tail = visibleTail(grouped, count, first === undefined ? undefined : block => blockId(block) === first, shownBlock);
  useLayoutEffect(() => {
    prepend.current?.cancel();
    return () => prepend.current?.cancel();
  }, [conversation]);
  useLayoutEffect(() => {
    if (stuck) prepend.current?.cancel();
    else prepend.current?.commit();
    previous.current = { conversation, first: tail.visible[0] ? blockId(tail.visible[0]) : undefined };
  });
  // Back at the end with a long window drawn, it shrinks to the opening one; what leaves is a page away above.
  useLayoutEffect(() => { if (stuck && count > COMPACT_VISIBLE) setPage({ conversation, count: INITIAL_VISIBLE }); }, [stuck, count, conversation]);
  const showEarlier = () => {
    const node = container.current;
    if (!node || remote?.loading || !tail.earlier && !remote?.hasEarlier) return Promise.resolve();
    prepend.current?.cancel();
    const y = node.getBoundingClientRect?.().top;
    const anchor = y === undefined ? undefined : Array.from(node.querySelectorAll<HTMLElement>('[data-reading-entry]')).find(element => element.getBoundingClientRect().bottom > y);
    const before = { top: node.scrollTop, height: node.scrollHeight, y: anchor?.getBoundingClientRect().top };
    const adjust = () => {
      if (prepend.current !== pending || container.current !== node) return;
      const top = anchor?.isConnected && before.y !== undefined
        ? node.scrollTop + anchor.getBoundingClientRect().top - before.y
        : prependScrollTop(before.top, before.height, node.scrollHeight);
      if (top !== node.scrollTop) node.scrollTo({ top, behavior: 'instant' });
    };
    let idle: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      if (!deadline || prepend.current !== pending) return;
      clearTimeout(idle);
      idle = setTimeout(pending.cancel, 300);
    };
    const layoutChanged = () => { adjust(); settle(); };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layoutChanged);
    const observeSizes = () => {
      if (node.firstElementChild) resize?.observe(node.firstElementChild);
      // Watch the prefix as well: an image above and a card below can resize by opposite amounts.
      for (const entry of node.querySelectorAll<HTMLElement>('[data-reading-entry]')) {
        resize?.observe(entry);
        if (entry === anchor) break;
      }
    };
    // After that, only what a commit adds above the anchor joins (the page's entries as they land): a mutation never registers the whole
    // conversation again.
    const watchAbove = (entry: Element) => { if (anchor && anchor.compareDocumentPosition(entry) & PRECEDING) resize?.observe(entry); };
    const observeAdded = (records: readonly MutationRecord[] = []) => {
      for (const record of records) for (const added of record.addedNodes) {
        if (added.nodeType !== ELEMENT) continue;
        const element = added as Element;
        if (element.matches('[data-reading-entry]')) watchAbove(element);
        element.querySelectorAll('[data-reading-entry]').forEach(watchAbove);
      }
    };
    // Commits, Markdown ones in a child too, are compensated before the next frame: a content ResizeObserver misses changes that cancel in total height.
    // The view is watched whole (the room's history may be its first child); a commit takes its own changes, and those behind the anchor measure nothing.
    const changed = (records: readonly MutationRecord[] = []) => {
      if (!behind(anchor, records)) { observeAdded(records); adjust(); if (records.length) settle(); }
    };
    const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(changed);
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const pending = { commit: () => changed(mutations?.takeRecords?.()), cancel: () => {
      clearTimeout(idle); clearTimeout(deadline);
      resize?.disconnect(); mutations?.disconnect();
      for (const event of events) node.removeEventListener?.(event, pending.cancel);
      if (prepend.current === pending) prepend.current = null;
    } };
    prepend.current = pending;
    if (anchor) {
      observeSizes();
      mutations?.observe(node, { childList: true, subtree: true, characterData: true, attributes: true });
      resize?.observe(node);
    }
    for (const event of events) node.addEventListener?.(event, pending.cancel, { passive: true });
    holdPosition();
    // Release the streaming anchor for this prepend, then save the newly revealed first block.
    previous.current = { conversation, first: undefined };
    const loaded = () => {
      if (prepend.current !== pending) return;
      deadline = setTimeout(pending.cancel, 2000);
      settle();
    };
    // A page more of what is held here first; only once all of it is drawn does the remote source give older entries, which then join the window.
    const more = () => setPage({ conversation, count: tail.visible.filter(shownBlock).length + PAGE_VISIBLE });
    if (tail.earlier || !remote) { more(); loaded(); return Promise.resolve(); }
    return remote.loadEarlier().then(result => {
      if (prepend.current !== pending) return;
      if (result === false) { pending.cancel(); return; }
      previous.current = { conversation, first: undefined };
      more(); loaded();
    });
  };
  return { ...tail, hasEarlier: tail.earlier > 0 || !!remote?.hasEarlier, showEarlier };
}
