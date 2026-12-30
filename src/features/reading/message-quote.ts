// A quoted message travels as Markdown "> " lines before the words of the next message, so the CLI receives plain text.
// The quote is a gist of the message, never all of it: bounded in lines and characters, cut with "…".
import { splitNotes } from '../../shared/message-notes.ts';

export const QUOTE_LINES = 6;
export const QUOTE_CHARS = 400;

export type MessageQuote = { who: string; excerpt: string };

// The first line of a quote names who said it ("**前端**："), so the lead or a role it goes to knows whose words they are, and the sent message
// shows it after a restart. A quote that does not open with one (an older message) has no speaker.
const SPEAKER = /^\*\*([^*\n]+)\*\*[:：]$/;
const speakerLine = (who: string) => `**${who.replace(/[*\r\n]+/g, ' ').trim()}**：`;

// The leading "> " block of a message (its speaker line apart), and the words after it. A message that does not begin with one has no quote.
export function splitQuote(text: string): { quote: string | null; who: string | null; rest: string } {
  const lines = text.split(/\r?\n/);
  let count = 0;
  while (count < lines.length && /^>(?: |$)/.test(lines[count])) count++;
  if (!count) return { quote: null, who: null, rest: text };
  const quoted = lines.slice(0, count).map(line => line.slice(2)), who = quoted.length > 1 ? SPEAKER.exec(quoted[0])?.[1] ?? null : null;
  return { quote: quoted.slice(who === null ? 0 : 1).join('\n'), who, rest: lines.slice(count).join('\n').replace(/^\s*\n/, '') };
}

// The words a message is known by, never a note: its own, else, where it is nothing but "> " lines that name nobody, those.
export function ownWords(text: string) {
  const { quote, who, rest } = splitQuote(splitNotes(text).text);
  return rest.trim() || who !== null ? rest : quote ?? rest;
}

// What of a message is quoted: its own words (a quote it carries is dropped, so quotes never nest). One blank line stays
// between blocks, so a paragraph after a list does not render as a lazy continuation of its last item. A blank line counts
// as a line of the bound; the edges and repeats of blank lines are dropped.
export function quoteExcerpt(text: string): string {
  const lines: string[] = [];
  for (const line of splitQuote(text).rest.split(/\r?\n/)) if (line.trim() || lines.at(-1)) lines.push(line.trimEnd());
  if (!lines.at(-1)) lines.pop();
  let excerpt = lines.slice(0, QUOTE_LINES).join('\n').trimEnd(), cut = lines.length > QUOTE_LINES;
  if (excerpt.length > QUOTE_CHARS) { excerpt = excerpt.slice(0, QUOTE_CHARS).replace(/[\ud800-\udbff]$/, '').trimEnd(); cut = true; }
  return cut ? `${excerpt}…` : excerpt;
}

// The excerpt as one plain line for the chip: block markers (heading, list, quote), code ticks, emphasis and link syntax
// dropped, the lines joined with a space. The chip's own ellipsis cuts what does not fit.
export function plainExcerpt(excerpt: string): string {
  return excerpt.split('\n')
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|~~|[`*])/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).join(' ');
}

// The words a CLI writes for a picture pasted into its input ("[Image #25]"). It numbers pictures across its session, so N is no index into the message's own.
const PICTURE_WORDS = /\[Image #\d+\]/g;
// A message's words with its pictures' placeholders paired to the pictures it recorded, in order (the k-th placeholder is the k-th picture). A placeholder
// whose picture is shown goes; one whose picture is not stays, so the owner still sees there was one. missing: placeholders with no picture recorded at all.
export function placePictures(text: string, images: readonly string[], shown: (src: string) => boolean): { text: string; missing: number } {
  let index = 0;
  const words = text.replace(PICTURE_WORDS, found => shown(images[index++] ?? '') ? '' : found);
  return { text: words === text ? text : words.replace(/[ \t]{2,}/g, ' ').trim(), missing: Math.max(0, index - images.length) };
}

// Only an ordinary message carries a quote: a slash command or shell line is typed as it is and keeps the quote for the next one.
// who: whose words the excerpt is, written as the quote's first line.
export const withQuote = (excerpt: string | undefined, text: string, who?: string) => {
  if (!excerpt) return text;
  const lines = [...who?.trim() ? [speakerLine(who)] : [], ...excerpt.split('\n')];
  return `${lines.map(line => line ? `> ${line}` : '>').join('\n')}\n\n${text}`;
};
