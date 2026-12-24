// A finished round's answer led by its conclusion: which answers, whether one has a conclusion to lead with, and what is put on the page for it (the
// first paragraph large, the row of tags under it). The tags come from the round's own steps (roundFacts), never from the words.
import { Lexer, type Token } from 'marked';
import type { ConversationEntry } from '../../shared/types';
import { sentenceLead, sentencesIn } from './lead-cut.ts';
import { isAnswer, lastWhere, opensRound, roundFacts, type RoundFacts } from './result-round.ts';

const NO_STEPS: RoundFacts = { passed: 0, failed: 0, files: 0, checks: [] };
const sameFacts = (a: RoundFacts, b: RoundFacts) => a.files === b.files && a.checks.length === b.checks.length && a.checks.every((check, index) => {
  const other = b.checks[index];
  return check.id === other.id && check.target === other.target && check.done === other.done && check.failed === other.failed && check.unconfirmed === other.unconfirmed;
});
// Whether there is anything to say of them: a row of tags at all.
export const provesAny = ({ passed, failed, files }: RoundFacts) => passed + failed + files > 0;
// The step of a "!" line, which the owner ran: no step of the agent's round, and nothing it says or ends on.
export const ownerShell = (entry: ConversationEntry) => entry.role === 'tool' && entry.id.startsWith('shell:');
const isNews = (entry: ConversationEntry) => !entry.queued && !entry.notice && !ownerShell(entry);
// The newest record of the round itself, past what waits for the next one, the owner's "!" lines and Agentrix's own.
export const lastSaid = (entries: readonly ConversationEntry[]) => lastWhere(entries, isNews);

// The answer each ended round closed on, with what its steps prove. A round that closed on anything but words has none: those before its last step were
// said on the way. over: the newest round has ended too. A round whose opening message is not among the entries has steps that are not here either, so it
// tells no counts. known: the last reading, whose facts are kept where they read the same, so an unchanged answer is not drawn again.
export function endedReplies(entries: readonly ConversationEntry[], over: boolean, known: ReadonlyMap<string, RoundFacts> = new Map()) {
  const replies = new Map<string, RoundFacts>();
  let round: ConversationEntry[] = [], opened = false;
  const close = () => {
    const last = round.at(-1);
    if (!last || !isAnswer(last)) return;
    const facts = opened ? roundFacts(round) : NO_STEPS, before = known.get(last.id);
    replies.set(last.id, before && sameFacts(before, facts) ? before : facts);
  };
  entries.forEach((entry, index) => {
    if (opensRound(entries, index)) { close(); round = []; opened = true; }
    else if (isNews(entry)) round.push(entry);
  });
  if (over) close();
  return replies;
}

const SHAPED = new Set(['list', 'code', 'table', 'heading']);
// Its blocks alone: the words in them are left unread, so a long reply costs little.
const blocksOf = (text: string): Token[] => new Lexer().blockTokens(text, []);
const wordsIn = (blocks: readonly Token[]): number => blocks.reduce((count, block) => count
  + (block.type === 'blockquote' ? wordsIn(block.tokens ?? []) : 'text' in block && typeof block.text === 'string' ? sentencesIn(block.text) : 0), 0);
// A formula on lines of its own is read as a paragraph here, and is no sentence.
const FORMULA = /^\s*(?:\$\$|\\\[)/;

// The reply with its first sentence as a paragraph of its own, when that is short enough to lead and enough follows it: two more sentences, or a list,
// code, a table or a heading. It is never cut at a colon or a semicolon: a sentence too long to lead
// stays in the words. Null otherwise, and where what follows the sentence would read as another block once it begins a line ("1. ...").
export function leadText(text: string): string | null {
  const source = text.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, ''), first = blocksOf(source)[0];
  if (first?.type !== 'paragraph' || FORMULA.test(source)) return null;
  const cut = sentenceLead(source);
  if (!cut) return null;
  const inside = first.raw.slice(cut).trim(), after = blocksOf(source.slice(cut).trimStart()).filter(block => block.type !== 'space');
  if (inside && after[0]?.type !== 'paragraph') return null;
  if (!after.some(block => SHAPED.has(block.type)) && wordsIn(after) < 2) return null;
  return inside ? `${source.slice(0, cut).trimEnd()}\n\n${source.slice(cut).trimStart()}` : source;
}

// Marks the reply's first paragraph as its conclusion, with the row of tags right under it (null: it has none); undefined takes both away. The reply's
// own words are never touched, and the row is the caller's one element, so what is open in it stays open however often the reply is laid out.
const MARKS = ['reading-lead', 'has-facts'];
export function placeLead(reply: HTMLElement, row: HTMLElement | null | undefined) {
  for (const placed of reply.querySelectorAll('.reading-proof')) placed.remove();
  for (const led of reply.querySelectorAll('.reading-lead')) {
    led.classList.remove(...MARKS);
    if (!led.classList.length) led.removeAttribute('class');
  }
  const lead = row !== undefined && reply.querySelector('p');
  if (!lead) return;
  lead.classList.add(...row ? MARKS : MARKS.slice(0, 1));
  if (row) lead.after(row);
}
