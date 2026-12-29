// The owner's words in a pane whose agent has not started. In the message box they are the terminal's draft, the one its conversation goes on with
// (native-session/draft-handoff.ts keeps it, over a reload and a restart too). Sent, they are held here for the conversation view that takes the pane
// over (the reading view, or a session without a terminal), which takes them once and sends them its own way. They are the pane's, not the box's: a
// box drawn anew (a small card expanded or collapsed) shows them where they are, and words sent, given back or taken are nowhere else. Nothing here
// ever sends, and a terminal that closes takes its words along.
import { onWorkspaceGone } from './workspace-gone.ts';

// waits: sent before it is known whether the CLI can start; the box starts it once that is known. Without it the words go with a start.
export type Held = { readonly text: string; readonly at: number; readonly waits: boolean };
const held = new Map<string, Held>(), listeners = new Set<() => void>();
const tell = () => listeners.forEach(listener => listener());
const joined = (before: string, after: string) => before && after ? `${before}\n\n${after}` : before || after;

onWorkspaceGone(({ terminalIds }) => { for (const id of terminalIds) held.delete(id); tell(); });
export const watchFirstMessage = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

// The words of a terminal's draft that its box shows without a conversation. Whoever keeps the drafts says how they are read and written (keepWordsWith).
type BoxWords = { read(terminalId: string): string; write(terminalId: string, text: string): void };
let drafts: BoxWords;
export const keepWordsWith = (keeper: BoxWords) => { drafts = keeper; };
export const draftOf = (terminalId: string) => drafts.read(terminalId);
export function keepDraft(terminalId: string, text: string) { if (text !== draftOf(terminalId)) drafts.write(terminalId, text); }

export const heldFirstMessage = (terminalId: string): Held | null => held.get(terminalId) ?? null;
export function holdFirstMessage(terminalId: string, text: string, waits = false) { held.set(terminalId, { text, at: Date.now(), waits }); tell(); }
export function takeFirstMessage(terminalId: string): Held | null {
  const found = heldFirstMessage(terminalId);
  if (found) { held.delete(terminalId); tell(); }
  return found;
}

// The box's words are sent: they wait under `pane` (the split the start on its way goes to, else the box's own). False: nothing to send, or one waits already.
export function sendDraft(terminalId: string, pane: string, waits: boolean) {
  const text = draftOf(terminalId).trim();
  if (!text || held.has(pane)) return false;
  keepDraft(terminalId, ''); holdFirstMessage(pane, text, waits);
  return true;
}
// Words that will not be sent go back to the box, the pane's own or the one that shows them for it (`box`), before those the owner wrote there since.
export function returnFirstMessage(terminalId: string, box = terminalId) {
  const back = takeFirstMessage(terminalId);
  if (back) keepDraft(box, joined(back.text, draftOf(box)));
}
// The words go with a start, which goes to this pane or to a split of its own.
export function startFirstMessage(terminalId: string, pane = terminalId) {
  const words = takeFirstMessage(terminalId);
  if (words) { held.set(pane, { ...words, text: joined(heldFirstMessage(pane)?.text ?? '', words.text), waits: false }); tell(); }
}
// The box is handed another pane: its draft goes along, after the words that pane kept, and so does a message that still waits: not
// any more when it joins words that go with a start there, or they would start that pane again.
export function moveWords(from: string, to: string) {
  const draft = draftOf(from), words = heldFirstMessage(from);
  keepDraft(from, ''); keepDraft(to, joined(draftOf(to), draft));
  if (!words?.waits) return;
  const there = heldFirstMessage(to);
  takeFirstMessage(from); held.set(to, { ...words, text: joined(there?.text ?? '', words.text), waits: there?.waits ?? true }); tell();
}
