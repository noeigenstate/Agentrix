// Where in a message the list stands that a question's options come from, so its buttons are drawn there while it is open. Main reads the options out of the message
// (electron/app/owner-question-list.cjs) and tells only their words, so the list is found by them. Pure, so the view and its tests share it.
import { Lexer } from 'marked';
import type { OwnerQuestion } from '../../shared/types';
import { ownerAskParts } from '../../shared/owner-mention.ts';

// A line of its own that stands for a list taken out, by its place among those placed; no message has the character.
const slotLine = (index: number) => `\uE000${index}\uE000`, SLOT = /^\uE000(\d+)\uE000$/m;
// Words as they are compared: main drops the marks of an option, the window the "@" and the spaces at a member's name.
const letters = (text: string) => text.replace(/[\s\p{P}\p{S}]+/gu, '');
// Whether all of an option is in the item, in its order: the item also has what main leaves out, as a link's address.
function inOrder(option: string, item: string) {
  let at = 0;
  for (const letter of option) if ((at = item.indexOf(letter, at) + 1) === 0) return false;
  return true;
}
// Main cuts an option at this length: its button does not say all of the item.
const CUT = 300;

// A paragraph that calls the owner: its words, and the top-level list right under it (each item's end in the text) or null.
type Ask = { words: string; list: { from: number; items: { words: string; to: number }[] } | null };
function asksOf(source: string): Ask[] {
  const tokens: { type: string; raw: string; from: number; items?: { raw: string }[] }[] = [];
  let at = 0;
  for (const token of new Lexer().blockTokens(source, [])) {
    if (!source.startsWith(token.raw, at)) return [];
    if (token.type !== 'space') tokens.push({ type: token.type, raw: token.raw, from: at, items: token.type === 'list' ? token.items : undefined });
    at += token.raw.length;
  }
  return tokens.flatMap(({ type, raw }, index) => {
    const call = type === 'paragraph' ? ownerAskParts(raw).filter(part => part.token).at(-1) : undefined;
    if (!call) return [];
    // An @ word alone calls for the paragraph after it.
    const next = !letters(call.text) && tokens[index + 1]?.type === 'paragraph' ? 1 : 0, list = tokens[index + next + 1];
    let to = list?.from;
    return [{ words: letters(next ? tokens[index + 1].raw : call.text),
      list: list?.items ? { from: list.from, items: list.items.map(item => ({ words: letters(item.raw), to: to += item.raw.length })) } : null }];
  });
}

const indexOf = ({ id }: OwnerQuestion) => Number(/#(\d+)$/.exec(id)?.[1] ?? 0);
const isAsk = (ask: Ask | undefined, { text }: OwnerQuestion): ask is Ask => !!ask?.words && letters(text).startsWith(ask.words);
/** Whether a message asks this question. */
export const asksThis = (text: string, question: OwnerQuestion) => asksOf(text.replace(/\r\n?/g, '\n')).some(ask => isAsk(ask, question));

/** The message with a slot in place of each list its open questions take their options from, and those questions by slot. One whose list is not found as main read it is none of them. */
export function placeOptions(text: string, questions: readonly OwnerQuestion[]): { text: string; placed: OwnerQuestion[] } {
  if (!questions.some(({ options }) => options.length)) return { text, placed: [] };
  const source = text.replace(/\r\n?/g, '\n'), asks = asksOf(source), used = new Set<Ask>(), cuts: { from: number; to: number; question: OwnerQuestion }[] = [];
  for (const question of questions) {
    const { options } = question, ask = [asks[indexOf(question)], ...asks].find(one => isAsk(one, question) && !used.has(one));
    if (!ask) continue;
    used.add(ask);
    const { from, items = [] } = ask.list ?? {};
    if (from === undefined || !options.length || items.length < options.length) continue;
    if (options.every((option, at) => option.length < CUT && inOrder(letters(option), items[at].words))) cuts.push({ from, to: items[options.length - 1].to, question });
  }
  if (!cuts.length) return { text, placed: [] };
  cuts.sort((a, b) => a.from - b.from);
  let out = '', at = 0;
  cuts.forEach(({ from, to }, index) => { out += `${source.slice(at, from).trimEnd()}\n\n${slotLine(index)}\n\n`; at = to; });
  return { text: (out + source.slice(at).replace(/^\n+/, '')).trimEnd(), placed: cuts.map(({ question }) => question) };
}

/** A text cut at its slots: the words between them, and each slot by its number. */
export const cutAtSlots = (text: string) => text.split(SLOT).flatMap((part, index): { text: string; slot?: number }[] =>
  index % 2 ? [{ text: '', slot: Number(part) }] : part.trim() ? [{ text: part }] : []);
