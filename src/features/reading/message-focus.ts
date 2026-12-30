// The messages of a conversation as one Tab stop (roving tabindex): Tab reaches one of them, the arrows, Home and End go from message to message, and the
// links and buttons inside keep their own stops. Written on the elements themselves, so moving draws no message again. The stop is the newest message until
// the reader goes to another, and again once the focus leaves the conversation: a small card shows its end, and the newest message is never folded away.
import { excerptWords } from '../../shared/message-notes.ts';
import { ownWords, plainExcerpt } from './message-quote.ts';

const MESSAGES = '[data-reading-entry][aria-haspopup="menu"]', FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
// Each conversation's stop; one that is known has its listener.
const stops = new WeakMap<Element, HTMLElement | null>();
const feedOf = (card: Element) => card.closest?.('.conversation-feed') ?? null;
// The messages drawn, in order, without those folded away with an ended round's notes.
const messagesIn = (feed: Element) => [...feed.querySelectorAll<HTMLElement>(MESSAGES)].filter(card => !card.closest('[hidden]'));

function stopAt(feed: Element, card: HTMLElement | null) {
  const before = stops.get(feed);
  if (before && before !== card) before.tabIndex = -1;
  if (card) card.tabIndex = 0;
  stops.set(feed, card);
}
const stopAtNewest = (feed: Element) => stopAt(feed, messagesIn(feed).at(-1) ?? null);

/** A message drawn in a conversation: the stop when it is the newest and the reader is not in the conversation. Returns how it leaves. */
export function joinMessages(card: HTMLElement) {
  const feed = feedOf(card);
  if (!feed) return;
  if (!stops.has(feed)) feed.addEventListener('focusout', event => {
    if (!feed.contains((event as FocusEvent).relatedTarget as Node | null)) stopAtNewest(feed);
  });
  const stop = stops.get(feed);
  if (!stop || stop.compareDocumentPosition(card) & FOLLOWING && !feed.contains(feed.ownerDocument.activeElement)) stopAt(feed, card);
  else card.tabIndex = -1;
  return () => {
    if (stops.get(feed) !== card) return;
    stops.set(feed, null);
    if (feed.isConnected) stopAtNewest(feed);
  };
}

/** The message the focus came to, by a key or a press, is the stop. */
export function focusedMessage(card: HTMLElement) {
  const feed = feedOf(card);
  if (feed) stopAt(feed, card);
}

type Press = { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean };
/** Goes from a message to the one the key names. False where there is none, so at either end the key scrolls the view as before. */
export function moveMessage(card: HTMLElement, { key, shiftKey, ctrlKey, altKey, metaKey }: Press) {
  if (shiftKey || ctrlKey || altKey || metaKey || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return false;
  const feed = feedOf(card), messages = feed ? messagesIn(feed) : [], at = messages.indexOf(card);
  const next = key === 'Home' ? messages[0] : key === 'End' ? messages.at(-1) : messages[key === 'ArrowDown' ? at + 1 : at - 1];
  if (!next || next === card) return false;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'nearest' });
  return true;
}

const READ = 2000, START = 60;
/** How a message's words begin, on one plain line, for its accessible name; a long message is not read whole for it. */
export function messageStart(text: string) {
  const words = plainExcerpt(ownWords(excerptWords(text.slice(0, READ))));
  return words.length > START ? `${words.slice(0, START).replace(/[\ud800-\udbff]$/, '').trimEnd()}…` : words;
}
