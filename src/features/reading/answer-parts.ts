// An answer to several of the owner's messages, cut where it quotes one of them: each part is drawn under that message's quote. Pure, so the feed and
// its tests share it.
import { Lexer } from 'marked';
import type { ConversationEntry } from '../../shared/types';
import { splitQuote } from './message-quote.ts';
import { opensRound, type RoundAsk } from './result-round.ts';

export type AnswerPart = { ask: RoundAsk | null; text: string };
export type AsksByReply = ReadonlyMap<string, readonly RoundAsk[]>;

const QUOTES = /^ {0,3}>/m, RUNS = /(?:^ {0,3}>[^\n]*(?:\n|$))+/gm, BLANK_HEAD = /^(?:[ \t]*\n)+/;
// Words as a quote and its message are compared: without spaces, marks or a "我：" before them.
const gist = (words: string) => words.replace(/^\s*[我你]\s*[:：]/, '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
// A quote's words, in pieces where it leaves some out with "…".
const piecesOf = (quote: string) => quote.split(/…|\.{3,}/).map(gist).filter(Boolean);
// Whether a message has the pieces in their order: agents leave out its opening words ("对了，顺便问一句") and what they cut at a "…".
function holds(said: string, pieces: readonly string[]) {
  let at = 0;
  return pieces.every(piece => { const found = said.indexOf(piece, at); at = found + piece.length; return found >= 0; });
}
// How much of a message's middle is a quote of it, and not a word or two that happen to stand in it: this many characters, or half of it.
const ENOUGH = 6;

// The answer's own quotes, in order: runs of "> " lines of its top level, never those in code or a list.
type Quote = { from: number; to: number; words: string };
function quotesIn(source: string) {
  const found: Quote[] = [];
  let at = 0;
  for (const { type, raw } of new Lexer().blockTokens(source, [])) {
    if (type === 'blockquote') for (const { 0: run, index } of raw.matchAll(RUNS)) {
      found.push({ from: at + index, to: at + index + run.length, words: run.replace(/^ {0,3}> ?/gm, '') });
    }
    at += raw.length;
  }
  return found;
}

// The message a quote carries: one not quoted yet before one that was, and all of its words before their beginning, and that before words from within.
function quotedAsk(words: string, asks: readonly RoundAsk[], said: readonly string[], used: ReadonlySet<RoundAsk>) {
  const pieces = piecesOf(words), quote = pieces.join('');
  if (!quote) return undefined;
  const enough = (message: string) => quote.length >= ENOUGH || quote.length * 2 >= message.length;
  const found = [(message: string) => message === quote, (message: string) => message.startsWith(quote), (message: string) => enough(message) && holds(message, pieces)]
    .map(fits => asks.filter((_, index) => fits(said[index])));
  return found.flatMap(list => list.filter(ask => !used.has(ask)))[0] ?? found.flat()[0];
}

// The answer in parts, each with the message its quote carries (null: the words before the first such quote, or an answer with none, whole). Any other
// quote stays in the words. growing: still being written, so a last quote that may yet be one of the messages is left out until it is known.
export function splitAnswer(text: string, asks: readonly RoundAsk[], growing = false): AnswerPart[] {
  if (!asks.length || !QUOTES.test(text)) return [{ ask: null, text }];
  let source = text.replace(/\r\n?/g, '\n'), from = 0, ask: RoundAsk | null = null;
  const said = asks.map(({ text: words }) => gist(splitQuote(words).rest)), quotes = quotesIn(source), last = quotes.at(-1);
  const held = growing && last?.to === source.length && said.some(words => holds(words, piecesOf(last.words.trim().replace(/^[我你]$/, ''))));
  if (held) source = source.slice(0, quotes.pop()!.from);
  const parts: AnswerPart[] = [], used = new Set<RoundAsk>();
  const add = (to: number) => {
    const words = source.slice(from, to).replace(BLANK_HEAD, '');
    if (ask || words.trim()) parts.push({ ask, text: to < source.length ? words.trimEnd() : words });
  };
  for (const quote of quotes) {
    const found = quotedAsk(quote.words, asks, said, used);
    if (!found) continue;
    add(quote.from);
    used.add(found); ask = found; from = quote.to;
  }
  if (!used.size) return [{ ask: null, text: held ? source : text }];
  add(source.length);
  return parts;
}

const sameAsks = (a: readonly RoundAsk[], b: readonly RoundAsk[]) => a.length === b.length
  && a.every((ask, index) => ask.id === b[index].id && ask.text === b[index].text && ask.images === b[index].images && ask.at === b[index].at);

// The messages each reply may quote: those of its round sent before it. They are read from the records and not from the latest result, so an answer keeps
// its parts when the next message comes. One that quotes may also quote the newest messages before its round: a reopened Claude record does not say which
// messages came mid-turn, so its rounds are cut shorter than they ran.
// known: the last reading, whose lists are kept where they read the same, so an unchanged reply is not drawn again.
const EARLIER = 12;
export function asksByReply(entries: readonly ConversationEntry[], known: AsksByReply = new Map()): AsksByReply {
  const found = new Map<string, readonly RoundAsk[]>();
  let asks: readonly RoundAsk[] = [], earlier: readonly RoundAsk[] = [], answered = false;
  entries.forEach((entry, index) => {
    const opens = opensRound(entries, index);
    // A message sent before the agent said a word joins the ones before it, as the result's own asks have it.
    if (opens && answered) { earlier = [...[...asks].reverse(), ...earlier].slice(0, EARLIER); asks = []; answered = false; }
    if (entry.role === 'user' && !entry.internal && (opens || entry.joined)) {
      const { id, text = '', images, at, sender } = entry;
      asks = [...asks, { id, text, ...(images ? { images } : {}), at, ...(sender ? { sender } : {}), inserted: asks.length > 0 }];
    } else if (entry.role === 'assistant' && entry.text && !entry.notice) {
      answered = true;
      const before = known.get(entry.id), may = asks.length && earlier.length && QUOTES.test(entry.text) ? [...asks, ...earlier] : asks;
      if (may.length) found.set(entry.id, before && sameAsks(before, may) ? before : may);
    }
  });
  return found;
}
