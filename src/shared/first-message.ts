// The owner's first message in a pane whose agent has not started: the pane's message box (the terminal module's LeadStart) holds it here,
// under the split the orchestrator's CLI starts in, and the conversation view that takes the pane over (the reading view, or a session without a
// terminal) takes it once and sends it its own way. A start that fails takes it back for the box; nothing here ever sends.
// The box's words not sent yet are the pane's too: a box drawn anew for it (a small card expanded or collapsed) starts from them, and sending
// them leaves none.
type Held = { text: string; at: number };
const held = new Map<string, Held>(), drafts = new Map<string, string>();

export const draftOf = (terminalId: string) => drafts.get(terminalId) ?? '';
export const keepDraft = (terminalId: string, text: string) => { if (text) drafts.set(terminalId, text); else drafts.delete(terminalId); };

export const holdFirstMessage = (terminalId: string, text: string, at = Date.now()) => { held.set(terminalId, { text, at }); };
export const heldFirstMessage = (terminalId: string): Held | null => held.get(terminalId) ?? null;
export function takeFirstMessage(terminalId: string): Held | null {
  const found = held.get(terminalId) ?? null;
  held.delete(terminalId);
  return found;
}
