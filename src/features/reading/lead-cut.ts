// Where a text's opening ends when it is drawn large: its first sentence, whole or none (a reply's conclusion, reply-lead.ts; a role's report in the
// room). Pure, so both views and their tests share it.
import { wholePieces } from './markdown-escape.ts';

// The opening is at most this many sentences of the first paragraph's first line: the rest of the report follows it in the normal size.
export const LEAD_SENTENCES = 1;
// The widest opening drawn large, in columns: a character beyond ASCII takes two, so about 40 Chinese characters or 80 English ones.
export const LEAD_WIDTH = 80;
// A sentence ends at a full stop, question or exclamation mark (with the closing quotes after it), or at an English one before a space.
// The ASCII signs end none inside code or a word written bare (a!=b, !important, a?.b), nor does the stop of e.g., i.e. and vs.
const SENTENCE_END = /(?:[。！？]|[!?](?![\w=.]))+[」』”’"）)]*|(?<!\b(?:e\.g|i\.e|vs))\.(?=\s|\*\*(?:\s|$))/gi;
const cover = (text: string) => '-'.repeat(text.length);
// The line with the Markdown a cut would break covered before the sentences are looked for, so a mark's own !! or ?? ends none. A mark whose
// words end their sentence ends it too, as closing quotes do; at an English full stop, only before a space or the line's end ("==Done.== Next").
function covered(line: string) {
  let words = '';
  for (const { at, text, mark } of wholePieces(line)) {
    const ends = mark && (/[。！？!?]..$/.test(text) || /\...$/.test(text) && /^(?:\s|$)/.test(line.slice(at + text.length)));
    words += line.slice(words.length, at) + (ends ? `${cover(text.slice(3))}。””` : cover(text));
  }
  return words + line.slice(words.length);
}
// Nor inside a bold run, or after code that is still open.
const balanced = (text: string) => (text.match(/`/g)?.length ?? 0) % 2 === 0 && (text.match(/\*\*/g)?.length ?? 0) % 2 === 0;

// The words as they are read: a colour mark, bold, code and a link without their symbols and address.
function plain(line: string): string {
  let words = '', from = 0;
  for (const { at, text, mark } of wholePieces(line)) {
    words += line.slice(from, at) + (mark ? plain(text.slice(2, -2)) : text.replace(/^!?\[(.*)\]\(.*\)$/, '$1'));
    from = at + text.length;
  }
  return (words + line.slice(from)).replace(/\*\*|~~|`/g, '');
}
export const widthOf = (line: string) => [...plain(line)].reduce((width, char) => width + (char > '\x7f' ? 2 : 1), 0);

// The ends of a line's sentences where a cut breaks no Markdown; bold that closes right after the mark stays with it ("**Done.** Next").
function* sentenceEnds(words: string) {
  for (const match of words.matchAll(SENTENCE_END)) {
    const at = match.index + match[0].length;
    if (balanced(words.slice(0, at))) yield at;
    else if (words.startsWith('**', at) && balanced(words.slice(0, at + 2))) yield at + 2;
  }
}
function sentenceCut(words: string, sentences: number) {
  let count = 0;
  for (const at of sentenceEnds(words)) if (++count === sentences) return at;
  return words.length;
}

export const firstLine = (text: string) => /^.*/.exec(text)![0];
// Where the opening of a paragraph ends: after its first sentence, or at its first line break when that comes earlier; 0 when that is too wide to lead:
// a sentence is never cut at a colon or a semicolon.
export function leadCut(text: string, sentences = LEAD_SENTENCES): number {
  const line = firstLine(text), end = sentenceCut(covered(line), sentences);
  return widthOf(line.slice(0, end)) <= LEAD_WIDTH ? end : 0;
}

// How many sentences a paragraph holds. Its last words count as one without a mark of their own; a line break alone ends none.
export function sentencesIn(paragraph: string) {
  let count = 0, open = false;
  for (const line of paragraph.split('\n')) {
    const words = covered(line);
    let end = 0;
    for (const at of sentenceEnds(words)) { count++; end = at; }
    open = !!words.slice(end).trim();
  }
  return count + (open ? 1 : 0);
}
