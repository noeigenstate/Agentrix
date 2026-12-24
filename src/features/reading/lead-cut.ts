// Where a text's opening ends when it is drawn large: its first sentence (sentenceLead: a reply's conclusion, reply-lead.ts), or else that sentence's
// short conclusion (leadCut: a role's report in the room). Pure, so both views and their tests share it.
import { wholePieces } from './markdown-escape.ts';

// The opening is at most this many sentences of the first paragraph's first line: the rest of the report follows it in the normal size.
export const LEAD_SENTENCES = 1;
// The widest opening drawn large, in columns: a character beyond ASCII takes two, so about 40 Chinese characters or 80 English ones.
export const LEAD_WIDTH = 80;
// A sentence ends at a full stop, question or exclamation mark (with the closing quotes after it), or at an English one before a space.
const SENTENCE_END = /[。！？!?]+[」』”’"）)]*|\.(?=\s|\*\*(?:\s|$))/g;
// Where a sentence too long to lead may end its short conclusion, and how wide that may be: at its first colon, else its first semicolon.
const CLAUSES = [{ mark: /：|:(?=\s|\*\*\s)/g, least: 6, most: 60 }, { mark: /[；;]/g, least: 12, most: LEAD_WIDTH }];
// Inside a bracket or a quotation still open.
const ENCLOSED = /[（(「『“《【][^）)」』”》】]*$/;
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

// The ends of a line's sentences or clauses where a cut breaks no Markdown; bold that closes right after the mark stays with it ("**Done.** Next").
function* safeCuts(words: string, mark: RegExp) {
  for (const match of words.matchAll(mark)) {
    const at = match.index + match[0].length;
    if (balanced(words.slice(0, at))) yield at;
    else if (words.startsWith('**', at) && balanced(words.slice(0, at + 2))) yield at + 2;
  }
}
function sentenceCut(words: string, sentences: number) {
  let count = 0;
  for (const at of safeCuts(words, SENTENCE_END)) if (++count === sentences) return at;
  return words.length;
}
function clauseCut(line: string, words: string) {
  for (const { mark, least, most } of CLAUSES) {
    for (const at of safeCuts(words, mark)) {
      const width = widthOf(line.slice(0, at));
      if (width > most) break;
      if (width >= least && !ENCLOSED.test(words.slice(0, at))) return at;
    }
  }
  return 0;
}

export const firstLine = (text: string) => /^.*/.exec(text)![0];
// Where the opening of a paragraph ends: after its first sentence, or at its first line break when that comes earlier; 0 when that is too wide to lead.
export function sentenceLead(text: string, sentences = LEAD_SENTENCES): number {
  const line = firstLine(text), end = sentenceCut(covered(line), sentences);
  return widthOf(line.slice(0, end)) <= LEAD_WIDTH ? end : 0;
}
// The same, where a sentence too wide to lead ends at its short conclusion instead ("Review passed: ..."); 0 when it has none, so nothing leads.
export function leadCut(text: string, sentences = LEAD_SENTENCES): number {
  const line = firstLine(text), words = covered(line);
  return sentenceLead(text, sentences) || clauseCut(line, words.slice(0, sentenceCut(words, sentences)));
}

// How many sentences a paragraph holds. Its last words count as one without a mark of their own; a line break alone ends none.
export function sentencesIn(paragraph: string) {
  let count = 0, open = false;
  for (const line of paragraph.split('\n')) {
    const words = covered(line);
    let end = 0;
    for (const at of safeCuts(words, SENTENCE_END)) { count++; end = at; }
    open = !!words.slice(end).trim();
  }
  return count + (open ? 1 : 0);
}
