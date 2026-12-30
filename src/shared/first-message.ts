// The owner's words in a pane whose agent has not started. In the message box they are the terminal's draft, the one its conversation goes on with
// (native-session/draft-handoff.ts keeps it, over a reload and a restart too). Sent, they are held here for the conversation view that takes the pane
// over (the reading view, or a session without a terminal), which takes them once and sends them its own way. They are the pane's, not the box's: a
// box drawn anew (a small card expanded or collapsed) shows them where they are, and words sent, given back or taken are nowhere else. The copy of the
// pane's drafts has them too as long as they wait (keepHeld), so a page or an app that ends meanwhile leaves them among its unsent messages. Nothing here
// ever sends, and a terminal that closes takes its words along.
import { onWorkspaceGone } from './workspace-gone.ts';

// id: the message's, in the copy of the drafts. waits: sent before it is known whether the CLI can start; the box starts it once that is known. Without it the words go with a start.
export type Held = { readonly id: string; readonly text: string; readonly at: number; readonly waits: boolean };
const held = new Map<string, Held>(), listeners = new Set<() => void>();
const tell = () => listeners.forEach(listener => listener());
// The words held for these panes are others now: kept first, so where they move the pane they go to has them before the other is without.
const changed = (...terminalIds: string[]) => { for (const id of new Set(terminalIds)) drafts.keepHeld(id); tell(); };
const joined = (before: string, after: string) => before && after ? `${before}\n\n${after}` : before || after;

onWorkspaceGone(({ terminalIds }) => { for (const id of terminalIds) held.delete(id); tell(); });
export const watchFirstMessage = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

// The words of a terminal's draft that its box shows without a conversation. Whoever keeps the drafts says how they are read and written (keepWordsWith),
// and writes its copy of them anew with what is held here (keepHeld).
type BoxWords = { read(terminalId: string): string; write(terminalId: string, text: string): void; keepHeld(terminalId: string): void };
let drafts: BoxWords;
export const keepWordsWith = (keeper: BoxWords) => { drafts = keeper; };
export const draftOf = (terminalId: string) => drafts.read(terminalId);
export function keepDraft(terminalId: string, text: string) { if (text !== draftOf(terminalId)) drafts.write(terminalId, text); }

export const heldFirstMessage = (terminalId: string): Held | null => held.get(terminalId) ?? null;
export function holdFirstMessage(terminalId: string, text: string, waits = false) { held.set(terminalId, { id: crypto.randomUUID(), text, at: Date.now(), waits }); changed(terminalId); }
export function takeFirstMessage(terminalId: string): Held | null {
  const found = heldFirstMessage(terminalId);
  if (found) { held.delete(terminalId); changed(terminalId); }
  return found;
}

// The box's words are sent: they wait under `pane` (the split the start on its way goes to, else the box's own). False: nothing to send, or one waits already.
export function sendDraft(terminalId: string, pane: string, waits: boolean) {
  const text = draftOf(terminalId).trim();
  if (!text || held.has(pane)) return false;
  holdFirstMessage(pane, text, waits); keepDraft(terminalId, '');
  return true;
}
// Words that will not be sent go back to the box, the pane's own or the one that shows them for it (`box`), before those the owner wrote there since.
export function returnFirstMessage(terminalId: string, box = terminalId) {
  const back = heldFirstMessage(terminalId);
  if (!back) return;
  held.delete(terminalId); keepDraft(box, joined(back.text, draftOf(box))); changed(box, terminalId);
}
// The words go with a start, which goes to this pane or to a split of its own.
export function startFirstMessage(terminalId: string, pane = terminalId) {
  const words = heldFirstMessage(terminalId);
  if (!words) return;
  if (pane === terminalId) { held.set(pane, { ...words, waits: false }); tell(); return; }
  held.delete(terminalId); held.set(pane, { ...words, text: joined(heldFirstMessage(pane)?.text ?? '', words.text), waits: false }); changed(pane, terminalId);
}
// The box is handed another pane: its draft goes along, after the words that pane kept, and so does a message that still waits: not
// any more when it joins words that go with a start there, or they would start that pane again.
export function moveWords(from: string, to: string) {
  const draft = draftOf(from), words = heldFirstMessage(from);
  keepDraft(from, ''); keepDraft(to, joined(draftOf(to), draft));
  if (!words?.waits) return;
  const there = heldFirstMessage(to);
  held.delete(from); held.set(to, { ...words, text: joined(there?.text ?? '', words.text), waits: there?.waits ?? true }); changed(to, from);
}
