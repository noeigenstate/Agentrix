// The owner's @: which paragraphs of an agent's message call the owner, and where the message main still waits on is drawn. Which line calls the
// owner is main's own rule (electron/features/agents/owner-mention.mjs: a line start outside code and quotes), so the window marks exactly what
// main recognised; a marked paragraph runs from that line to the next blank line.
import { detectOwnerMention } from '../../electron/features/agents/owner-mention.mjs';
import { motionReduced } from './motion.ts';
import type { OwnerDecision, Project } from './types';

// token: the @ word the paragraph opens with (null for the text around it); text: the rest, as Markdown.
export type OwnerAskPart = { text: string; token: string | null };

// The first line whose prefix holds a match: a later line never changes what an earlier one is, so the search halves.
function matchLine(lines: readonly string[]) {
  let low = 0, high = lines.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (detectOwnerMention(lines.slice(0, middle + 1).join('\n'))) high = middle; else low = middle + 1;
  }
  return low;
}

export function ownerAskParts(text: string): OwnerAskPart[] {
  const lines = text.split(/\r?\n/), searched = [...lines], asks: Array<{ start: number; end: number; token: string }> = [];
  // Each match found is blanked out of the search (not a fence, so the rest reads the same) and the rule asked again for the next.
  for (let found = detectOwnerMention(text); found && asks.length < lines.length; found = detectOwnerMention(searched.join('\n'))) {
    const start = matchLine(searched);
    searched[start] = '';
    if (start < (asks.at(-1)?.end ?? 0)) continue;
    let end = start + 1;
    while (end < lines.length && lines[end].trim()) end++;
    asks.push({ start, end, token: found.token });
  }
  if (!asks.length) return [{ text, token: null }];
  const parts: OwnerAskPart[] = [];
  let at = 0;
  for (const { start, end, token } of asks) {
    if (start > at) parts.push({ text: lines.slice(at, start).join('\n'), token: null });
    const first = lines[start], words = first.slice(first.indexOf(token) + token.length).replace(/^[\s:：]+/, '');
    parts.push({ text: [words, ...lines.slice(start + 1, end)].join('\n'), token });
    at = end;
  }
  if (at < lines.length) parts.push({ text: lines.slice(at).join('\n'), token: null });
  return parts;
}

// The terminal whose message the project waits on: main gives the project the newest of its terminals' waits.
export const decisionTerminal = <T extends Pick<Project, 'terminals'> & { awaitingDecision?: OwnerDecision | null }>(project: T) =>
  project.awaitingDecision ? project.terminals.find(terminal => terminal.awaitingDecision?.id === project.awaitingDecision!.id) : undefined;

const attribute = (name: string, value: string) => `[${name}="${value.replace(/["\\]/g, '\\$&')}"]`;
// Main names a wait by its message (electron/app/owner-decisions.cjs callers): a reading or native entry by its id, a role's handback or words by its
// run in the room; a role's words also name the run that said them, the item the room draws them in when the words are folded into it.
export function decisionAnchors(decision: OwnerDecision): string[] {
  const [scope, kind, ...rest] = decision.id.split(':'), id = rest.join(':');
  const run = decision.speaker?.runId ? [attribute('data-room-entry', `run:${decision.speaker.runId}`)] : [];
  if (scope === 'terminal' || scope === 'native') return id ? [attribute('data-reading-entry', id)] : [];
  if (scope === 'role' && kind === 'handback') return [attribute('data-room-entry', `run:${id}`)];
  if (scope === 'role' && kind === 'message') return [attribute('data-room-entry', `talk:${id}`), ...run];
  return run;
}

const FLASH_MS = 1200, TRIES = 30, STEP_MS = 50;
// The owner's click on 需要你决定: the message scrolled into view in its project and lit for a moment, as a quote's jump does. An expanding project
// draws its pane a moment later, so the message is looked for a few times; one not on the page (an earlier page not loaded) leaves the pane as it is.
// With motion reduced the message is placed at once instead of glided to.
export function revealDecision(projectId: string, decision: OwnerDecision, tries = TRIES) {
  const panel = document.querySelector(attribute('data-project-id', projectId));
  const target = panel && decisionAnchors(decision).map(selector => panel.querySelector<HTMLElement>(selector)).find(Boolean);
  if (!target) { if (tries > 0) setTimeout(() => revealDecision(projectId, decision, tries - 1), STEP_MS); return; }
  target.scrollIntoView({ block: 'center', behavior: motionReduced() ? 'instant' : 'smooth' });
  target.classList.add('is-flash');
  setTimeout(() => target.classList.remove('is-flash'), FLASH_MS);
}
