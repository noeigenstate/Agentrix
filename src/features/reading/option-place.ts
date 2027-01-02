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

// A paragraph that calls the owner: where it stands, its @ word and text, its words as they are compared, and the top-level list right under it (each item's end
// in the text) or null.
type Ask = { from: number; to: number; token: string; text: string; words: string; list: { from: number; items: { words: string; to: number }[] } | null };
function asksOf(source: string): Ask[] {
  const tokens: { type: string; raw: string; from: number; items?: { raw: string }[] }[] = [];
  let at = 0;
  for (const token of new Lexer().blockTokens(source, [])) {
    if (!source.startsWith(token.raw, at)) return [];
    if (token.type !== 'space') tokens.push({ type: token.type, raw: token.raw, from: at, items: token.type === 'list' ? token.items : undefined });
    at += token.raw.length;
  }
  return tokens.flatMap(({ type, raw, from }, index): Ask[] => {
    // It runs to the end of its paragraph, where lines of other words may come before it.
    const parts = type === 'paragraph' ? ownerAskParts(raw) : [], call = parts.find(part => part.token);
    if (!call) return [];
    // An @ word alone calls for the paragraph after it.
    const next = !letters(call.text) && tokens[index + 1]?.type === 'paragraph' ? 1 : 0, list = tokens[index + next + 1];
    let to = list?.from;
    const last = tokens[index + next], text = next ? last.raw : call.text;
    return [{ from: parts[0] === call ? from : from + parts[0].text.length + 1, to: last.from + last.raw.length, token: call.token!, text: text.trim(), words: letters(text),
      list: list?.items ? { from: list.from, items: list.items.map(item => ({ words: letters(item.raw), to: to += item.raw.length })) } : null }];
  });
}

const indexOf = ({ id }: OwnerQuestion) => Number(/#(\d+)$/.exec(id)?.[1] ?? 0);
const isAsk = (ask: Ask | undefined, { text }: OwnerQuestion): ask is Ask => !!ask?.words && letters(text).startsWith(ask.words);
/** Whether a message asks this question. */
export const asksThis = (text: string, question: OwnerQuestion) => asksOf(text.replace(/\r\n?/g, '\n')).some(ask => isAsk(ask, question));

// The list a question takes its options from, if it stands there as main read it.
function listOf({ list }: Ask, { options }: OwnerQuestion) {
  const { from, items = [] } = list ?? {};
  if (from === undefined || !options.length || items.length < options.length) return null;
  return options.every((option, at) => option.length < CUT && inOrder(letters(option), items[at].words)) ? { from, to: items[options.length - 1].to } : null;
}

type Placed = { text: string; placed: OwnerQuestion[]; line?: { token: string; text: string } };
/** The message with a slot in place of each list its open questions take their options from, and those questions by slot. One whose list is not found as main read it is none of them.
 * led: the question that is a line here: its slot is in place of its words too, which line gives with their @ word. */
export function placeOptions(text: string, questions: readonly OwnerQuestion[], led?: OwnerQuestion): Placed {
  if (!questions.some(({ options }) => options.length)) return { text, placed: [] };
  const source = text.replace(/\r\n?/g, '\n'), asks = asksOf(source), used = new Set<Ask>();
  const cuts: { from: number; to: number; question: OwnerQuestion }[] = [];
  let line: Placed['line'];
  for (const question of questions) {
    const ask = [asks[indexOf(question)], ...asks].find(one => isAsk(one, question) && !used.has(one));
    if (!ask) continue;
    used.add(ask);
    const list = listOf(ask, question);
    if (question === led) {
      line = { token: ask.token, text: ask.text };
      cuts.push({ from: ask.from, to: list?.to ?? ask.to, question });
    } else if (list) cuts.push({ ...list, question });
  }
  if (!cuts.length) return { text, placed: [] };
  cuts.sort((a, b) => a.from - b.from);
  let out = '', at = 0;
  cuts.forEach(({ from, to }, index) => { out += `${source.slice(at, from).trimEnd()}\n\n${slotLine(index)}\n\n`; at = to; });
  return { text: (out + source.slice(at).replace(/^\n+/, '')).trimEnd(), placed: cuts.map(({ question }) => question), ...(line && { line }) };
}

/** A text cut at its slots: the words between them, and each slot by its number. */
export const cutAtSlots = (text: string) => text.split(SLOT).flatMap((part, index): { text: string; slot?: number }[] =>
  index % 2 ? [{ text: '', slot: Number(part) }] : part.trim() ? [{ text: part }] : []);
