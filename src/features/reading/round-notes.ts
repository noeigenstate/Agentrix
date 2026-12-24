// What the agent said on the way to a round's answer, folded into the name line once the round has ended: which words fold, when they may leave the page,
// and how a jump to one of them finds it. The folded words stay on the page, hidden. ConversationFeed holds the state (useNotes).
import type { ConversationEntry } from '../../shared/types';
import { jumpToMessage } from '../../shared/message-jump.ts';
import { replyFiles } from './reply-files.ts';

// The conversation's scroll as the reader left it (useStickToBottom): whether it follows the end, and how to stop following it.
export type ReaderPlace = { atEnd: () => boolean; hold: () => void };

// Words that call the owner, and those with a picture or a file's card, are more than a note on the way: they stay in sight.
export const isNote = (entry: ConversationEntry) => entry.role === 'assistant' && !!entry.text && !entry.notice && !entry.mentionsOwner
  && !entry.generated && !entry.images?.length && !replyFiles(entry.text).length;

// What the window saw of the rounds as they ended, kept past the feed that drew them, since the records tell neither: the last words of a round that did not
// finish (cut), and the words a round closed on (answers), which a reply that no message opened leaves inside its own round.
const cut = new Set<string>(), answers = new Set<string>();
const keyOf = (projectId: string, id: string) => `${projectId}\n${id}`;
export function sawEnd(projectId: string, last: ConversationEntry, { idle, unfinished }: { idle: boolean; unfinished: boolean }) {
  if (unfinished) cut.add(keyOf(projectId, last.id));
  if (idle && last.role === 'assistant') answers.add(keyOf(projectId, last.id));
}
export const wasCut = (projectId: string, id: string) => cut.has(keyOf(projectId, id));
export const wasAnswer = (projectId: string, id: string) => answers.has(keyOf(projectId, id));

const NOTES = '[data-round-note]', NEAR_END = 40;
const nearEnd = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop <= NEAR_END;

// The browser keeps the words in view where they are while the page is laid out without the notes above them. The conversation does without that
// otherwise (overflow-anchor, reading.css), as it follows its own end.
function holdView(scroller: HTMLElement | null) {
  if (!scroller) return;
  scroller.style.overflowAnchor = 'auto';
  requestAnimationFrame(() => requestAnimationFrame(() => { scroller.style.overflowAnchor = ''; }));
}

// The words selected on the page, if any. Asking the browser lays the page out, 20 ms and more as a reply ends in each of four cards, so once it has said
// that nothing is selected it is not asked again until the selection changes.
let asked: Document | undefined, nothing = false;
function selectedWords() {
  if (asked !== document) { asked = document; nothing = false; document.addEventListener('selectionchange', () => { nothing = false; }); }
  if (nothing) return null;
  const selection = getSelection();
  nothing = !selection || selection.isCollapsed;
  return nothing ? null : selection;
}

// Whether the reader is on a note: words selected in one, or one in view after scrolling up. At the end, the answer is what they follow.
function inUse(turn: HTMLElement, scroller: HTMLElement | null, atEnd: boolean) {
  const notes = turn.querySelectorAll<HTMLElement>(NOTES);
  if (!notes.length) return false;
  const selection = selectedWords();
  if (selection && [...notes].some(note => selection.containsNode(note, true))) return true;
  if (atEnd || !scroller) return false;
  // They stand one under another: the first that ends below the view's top is found by halves, and is in view where it begins above the view's bottom.
  const view = scroller.getBoundingClientRect();
  let first = 0, end = notes.length;
  while (first < end) {
    const middle = (first + end) >> 1;
    if (notes[middle].getBoundingClientRect().bottom > view.top) end = middle; else first = middle + 1;
  }
  return first < notes.length && notes[first].getBoundingClientRect().top < view.bottom;
}

/** Folds a round's notes as it ends (fold), or once the reader has left them; gives what stops waiting for that. */
export function foldWhenFree(turn: HTMLElement, atEnd: () => boolean, fold: () => void) {
  const scroller = turn.closest<HTMLElement>('.reading-scroll');
  // Before the first reading, which lays out what the round's end itself changed above the view.
  holdView(scroller);
  if (!inUse(turn, scroller, atEnd())) { fold(); return; }
  const again = () => {
    if (inUse(turn, scroller, atEnd() || !!scroller && nearEnd(scroller))) return;
    stop(); holdView(scroller); fold();
  };
  const stop = () => { document.removeEventListener('selectionchange', again); scroller?.removeEventListener('scrollend', again); };
  document.addEventListener('selectionchange', again); scroller?.addEventListener('scrollend', again);
  return stop;
}

/** Opens the folded notes (open) when a jump lights one of them (is-flash: revealDecision, a quote's jump), and goes to it: hidden, it could not be scrolled to. */
export function openOnJump(turn: HTMLElement, open: () => void) {
  const observer = new MutationObserver(records => {
    const lit = records.map(({ target }) => target as HTMLElement).find(node => node.classList.contains('is-flash') && node.closest(NOTES));
    if (!lit) return;
    observer.disconnect(); open();
    jumpToMessage(lit);
  });
  observer.observe(turn, { subtree: true, attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}
