// The local pictures, pages and videos a reply names, to show under it: a Markdown image or link
// ("![dog](C:/out/dog.png)"), a path in backticks (spaces allowed), or a bare path in the text ("保存到 C:\out\dog.png
// （1536×1024）"). Web addresses are left alone (an answer has no business loading anything). A picture Codex generated
// (generated_images) is listed too: a role that names one is its only way into the room, and the reply that carries the
// picture as its own entry leaves it out of the cards (AssistantReply's excludeImages). Documents and code get no card.
const EXTENSIONS = 'png|jpe?g|gif|webp|bmp|html?|mp4|webm|mov|m4v';
const SHOWN = new RegExp(String.raw`\.(?:${EXTENSIONS})$`, 'i'), MENTIONED = new RegExp(String.raw`\.(?:${EXTENSIONS})`, 'i');
const MAX = 8;
// A bare path stops at spaces, quotes, brackets and Chinese punctuation; only a drive letter may carry a colon.
const segment = String.raw`[^\s\x60'"<>|*?()（）\[\]{}，。；：、！？“”:\\/]`;
const BARE = new RegExp(String.raw`(?<![\w.\\/:-])((?:[A-Za-z]:[\\/]|~?/|\.{1,2}[\\/])?(?:${segment}+[\\/])*${segment}+\.(?:${EXTENSIONS}))(?!\w|\.\w)`, 'gi');

// A link's path: in <>, up to its closing bracket where that leaves a file shown here (spaces allowed), or up to a space.
const LINK = new RegExp(String.raw`!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|(?:[^()<>\n]|\([^()<>\n]*\))+\.(?:${EXTENSIONS})(?=\s*\))|(?:[^()\s]|\([^()\s]*\))+)`, 'gi');

// What tells two names of one file from two files.
export const fileKey = (file: string) => /^(?:[a-z]:[\\/]|\\\\)/i.test(file) ? file.replace(/\\/g, '/').toLowerCase() : file;
// Every file a reply names that a card can show, in its order, by its key.
export function namedFiles(text: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!MENTIONED.test(text)) return found;
  // Where each was named, so the cards come in the reply's order.
  const named: [number, string][] = [];
  const code = /`([^`\n]+)`/g, url = /(file:\/\/[^\s<>"'`()（）]+)/gi;
  for (const pattern of [LINK, code, url]) for (const match of text.matchAll(pattern)) named.push([match.index, match[1]]);
  // What is left once those are blanked out: part of a path with a space in it is no path of its own.
  const blank = (match: string) => ' '.repeat(match.length);
  for (const match of text.replace(LINK, blank).replace(code, blank).replace(url, blank).matchAll(BARE)) named.push([match.index, match[1]]);
  for (const [, raw] of named.sort((a, b) => a[0] - b[0])) {
    let file = raw.trim().replace(/^<(.*)>$/, '$1').replace(/^file:\/\/(?:localhost)?\/?(?=[A-Za-z]:|\/)/i, '');
    if (/%[0-9a-f]{2}/i.test(file)) { try { file = decodeURI(file); } catch { /* kept as written */ } }
    if (!SHOWN.test(file) || /^[a-z][\w+.-]+:/i.test(file)) continue;
    const key = fileKey(file);
    if (!found.has(key)) found.set(key, file);
  }
  return found;
}
// Those that have a card.
export const replyFiles = (text: string): string[] => [...namedFiles(text).values()].slice(0, MAX);
// Those past the cards, or all of them where a view draws none, for the pictures among them (linkPictures, markdown-escape.ts): a text without a picture is not read for them.
export const NO_PICTURES: ReadonlySet<string> = new Set();
export const pastCards = (text: string, cards = true): ReadonlySet<string> =>
  text.includes('![') ? new Set([...namedFiles(text).keys()].slice(cards ? MAX : 0)) : NO_PICTURES;

// The files whose cards could not be made, told by a message's cards (FileCards.tsx) to its words (Markdown.tsx). The two are drawn apart, in the room and
// the member window by views of their own, so what joins them is the element that holds both.
const missing = new Map<Element, ReadonlySet<string>>(), hearing = new Set<() => void>();
const tellWords = () => { for (const hear of [...hearing]) hear(); };
/** Tells the words in box the keys of the files with no card; what it gives takes that back. */
export function tellMissing(box: Element, keys: ReadonlySet<string>) {
  missing.set(box, keys);
  tellWords();
  return () => { if (missing.get(box) === keys) { missing.delete(box); tellWords(); } };
}
export function missingIn(words: Element): ReadonlySet<string> {
  for (const [box, keys] of missing) if (box.contains(words)) return keys;
  return NO_PICTURES;
}
export function onMissing(hear: () => void) {
  hearing.add(hear);
  return () => { hearing.delete(hear); };
}
