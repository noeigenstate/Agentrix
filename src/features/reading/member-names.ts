// The words of the lead and of a member with the team's names in them: a paragraph or a list item that opens with "@后端" (one name or several in a row)
// calls that member, and is drawn with the name as a mark; anywhere else "@后端" and "@ 后端" read as 后端, without the spaces the "@" stood in between
// Chinese words. The owner's own "@", a file ("@src/a.ts"), an
// address and anything in code keep theirs. Pure, so what is copied and quoted is the text that is drawn.
import english from '../../../electron/locales/en.json' with { type: 'json' };
import { routingRoleName } from '../../shared/routing-command.ts';
import { splitQuote } from './message-quote.ts';
import { leadMarked, memberLabel, type RoomSent, type TeamName } from './room-mentions.ts';

// The words as they are drawn, copied and quoted. marked: their HTML with the names that open a paragraph or an item as marks; key: which names those are.
export type PlainNames = ((text: string, growing: boolean) => string) & { marked: (html: string) => string; key: string };

const inEnglish = (key: string) => (english as Record<string, string>)[key] ?? key;
const OWNER = new Set(['主人', 'owner']);
// Every spelling of the team's names, the longest first: as shown, main's own, and the English one of a shipped role.
function spellings(members: readonly TeamName[]) {
  const names = members.flatMap(name => typeof name === 'string' ? [name, routingRoleName(name, inEnglish)] : [name.sent, name.shown, routingRoleName(name.sent, inEnglish)]);
  return [...new Set(names)].filter(name => name.trim() && !OWNER.has(name.toLowerCase())).sort((a, b) => b.length - a.length);
}
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// What is passed over whole, in the order it is tried: an escape, code in the words, a link's address, a web address.
const KEPT = /\\[^]|(`+)(?!`)[^]*?[^`]\1(?!`)|\]\([^)\n]*\)|(?:https?|ftp):\/\/[^\s<>"'）]+/.source;
// An "@" that opens a name: not one inside an address or a path.
const AT = /(?<![A-Za-z0-9_@\\]|[\w.-]\/)@[ \t]*/.source;
function nameRules(names: readonly string[]) {
  const any = names.map(literal).join('|');
  // A Latin name ends where its word does; and a name that goes on into a path or a file's name is that file.
  const whole = names.map(name => literal(name) + (/\w$/.test(name) ? '(?!\\w|-\\w)' : '')).join('|');
  return { whole, file: `(?!(?:[\\w-]*|[\\u3400-\\u9fff]*)(?:[\\\\/](?!@?[ \\t]*(?:${any}))|\\.[A-Za-z0-9]))` };
}
function rulesOf(names: readonly string[]) {
  const { whole, file } = nameRules(names);
  // While words are still to come: code not closed yet, and an "@" with what may yet be a name.
  const starts = [...new Set(names.flatMap(name => [...name].map((_, index, letters) => letters.slice(0, index + 1).join(''))))].sort((a, b) => b.length - a.length);
  return { done: new RegExp(`${KEPT}|${AT}(?<name>${whole})${file}`, 'gi'),
    growing: new RegExp(`${KEPT}|\`[^]*$|(?<held>${AT}(?:${starts.map(literal).join('|')})?$)|${AT}(?<name>${whole})${file}`, 'gi') };
}

// What may stand before a name that opens a paragraph (FIRST) or a list item on any line (ITEM), and between two names in a row (NEXT): the signs of
// a list and of emphasis, and one comma, 、 or slash. A quote's words are somebody else's, and open nothing.
const SIGNS = '(?:[*_]|~~|==|!!|\\+\\+|\\?\\?)*', ITEMS = '(?:(?:[-*+]|\\d+[.)])[ \\t]+(?:\\[[ xX]\\][ \\t]+)?)';
const FIRST = new RegExp(`^[ \\t]*${ITEMS}*${SIGNS}$`), ITEM = new RegExp(`^[ \\t]*${ITEMS}+${SIGNS}$`), NEXT = new RegExp(`^${SIGNS}[ \\t]*(?:[、,，/][ \\t]*)?${SIGNS}$`);
const HEADING = /^ {0,3}#{1,6}[ \t]/;
function opensAt(words: string, at: number, after: number) {
  if (after >= 0 && NEXT.test(words.slice(after, at))) return true;
  const line = words.lastIndexOf('\n', at - 1) + 1, above = words.slice(words.lastIndexOf('\n', line - 2) + 1, line);
  return (!line || HEADING.test(above) ? FIRST : ITEM).test(words.slice(line, at));
}

// The same places in the HTML the words were laid out as: only its own tags stand before a name there, so code and links never match.
const TAGS = '(?:\\s|<input[^>]*>|</?(?:strong|em|del|s|mark)(?: [^>]*)?>)*';
const inHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const markOf = (name: string) => `<span class="reading-room-mark">${name}</span>`;
function markedBy(names: readonly string[]) {
  const { whole, file } = nameRules(names.map(inHtml)), one = `@(?:${whole})${file}`, each = new RegExp(one, 'gi');
  const opening = new RegExp(`(<(?:p|li)(?: [^>]*)?>${TAGS})(${one}(?:${TAGS}(?:[、,，/]${TAGS})?${one})*)`, 'gi');
  return (html: string) => html.includes('@') ? html.replace(opening, (_all, before: string, found: string) => before + found.replace(each, markOf)) : html;
}
/** Laid-out words opened by "@name", whom they go to: on their first line, or on one of its own above a list, code, a table or a quote. */
export function openedBy(html: string, name: string) {
  const mark = `<span class="reading-room-to">${markOf(`@${inHtml(name)}`)}</span>`, words = /^\s*<(?:p|h[1-6])(?: [^>]*)?>/.exec(html)?.[0];
  return words ? `${words}${mark} ${html.slice(words.length)}` : `<p>${mark}</p>${html}`;
}
/** A message's words without the "@name" they open with, where the view draws that mark itself. own: how its receiver is named; members: the team, so a
 * longer name that begins the same stays. */
export function withoutMark(words: string, own: readonly string[], members: readonly TeamName[] = []) {
  const mine = spellings(own), { whole, file } = nameRules(spellings([...own, ...members]));
  if (!mine.length) return words;
  const found = new RegExp(`^\\s*([*_]{2})?@[ \\t]*(${whole})(?!们)${file}([:：]?\\1)?(?:[\\s:：,，、]|/(?=@))*`, 'i').exec(words);
  if (!found || !mine.some(name => name.toLowerCase() === found[2].toLowerCase())) return words;
  return (found[1] && !found[3] ? found[1] : '') + words.slice(found[0].length);
}

const FENCE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}(?=[^`]*$)|~{3,})/, CLOSED = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;
const INDENTED = /^(?: {4}|\t)/, LISTED = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]/;
// A Chinese name in a sentence takes no space from the Chinese beside it: those before and after a dropped "@" go with it. One at the end of words still
// being written waits until what follows is known. A space beside Latin words, code or another name stays.
const HAN = '[\\u3001-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff\\uff01-\\uff60]';
const BEFORE = new RegExp(`(?<=${HAN})[ \\t]+$`), AFTER = new RegExp(`^[ \\t]+(?=${HAN})`), OPENS = new RegExp(`^${HAN}`), ENDS = new RegExp(`${HAN}$`);
const settled = (text: string) => /[ \t]/.test(text.at(-1) ?? '') ? text.replace(BEFORE, '') : text;
/** How the team's words name its members (undefined: it has none). growing: still being written, so an "@" at the end waits until it is known whose it is. */
export function plainNames(members: readonly TeamName[]): PlainNames | undefined {
  const names = spellings(members);
  if (!names.length) return undefined;
  const rules = rulesOf(names);
  const plain = (text: string, growing: boolean) => {
    if (!text.includes('@')) return growing ? settled(text) : text;
    let out = '', words = '', fence = '', list = false, code = false;
    // Words are read a paragraph at a time: code in them may run over a line's end, never past the paragraph.
    const flush = (last = false) => {
      let after = -1, from = 0;
      for (const { 0: found, index: at, groups } of words.matchAll(last && growing ? rules.growing : rules.done)) {
        const { held, name } = groups!, between = words.slice(from, at);
        if (held === undefined && name === undefined) continue;
        from = at + found.length;
        if (name === undefined) out += between;
        else if (opensAt(words, at, after)) { out += `${between}@${name}`; after = from; }
        else {
          out += (OPENS.test(name) ? between.replace(BEFORE, '') : between) + name;
          if (ENDS.test(name)) from += AFTER.exec(words.slice(from))?.[0].length ?? 0;
        }
      }
      out += words.slice(from);
      words = '';
    };
    for (const line of text.split(/(?<=\n)/)) {
      const row = line.replace(/\r?\n$/, ''), opens = fence ? undefined : FENCE.exec(row)?.[1];
      if (fence || opens) {
        const closes = fence && CLOSED.exec(row)?.[1];
        flush(); out += line;
        fence = opens ?? (closes && closes.startsWith(fence) ? '' : fence);
        code = false; continue;
      }
      if (!row.trim()) { flush(); out += line; continue; }
      // Four spaces after a blank line are code, but in a list its next paragraph.
      code = INDENTED.test(row) && !list && (code || !words);
      if (code) { flush(); out += line; continue; }
      if (LISTED.test(row)) list = true; else if (!/^\s/.test(row)) list = false;
      words += line;
    }
    flush(true);
    return growing ? settled(out) : out;
  };
  return Object.assign(plain, { marked: markedBy(names), key: names.join('\n') });
}

// The lead's words of a send (RoomSent.lead) as its bubble shows them: the members' marks by the names they go by now, and the copies among them (leadingMark).
export function leadShown(text: string, { said = [], to, seats, copies = [] }: Pick<RoomSent, 'said' | 'to' | 'seats' | 'copies'>, t: (key: string) => string) {
  const { rest } = splitQuote(text), marks = ` ${leadMarked(said, '')}`, at = said.length && rest.startsWith('@') ? rest.indexOf(marks) : -1;
  return { to: to.flatMap((name, index) => copies[index] ? [memberLabel({ seat: seats[index], name }, t)] : []),
    text: at < 0 ? text : `${text.slice(0, text.length - rest.length + at)} ${leadMarked(to, '')}${rest.slice(at + marks.length)}` };
}
