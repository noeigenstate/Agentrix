// What goes with a message besides its words and pictures is written under the words, always in this order: the quote the words begin with, the words, the
// video's note, the files' note. They are joined and taken apart here alone, from the outside in, so every reader of a message finds the same parts.
import { FILES_HEAD, splitFiles, withFiles } from './message-files.ts';
import { splitVideo, withVideo, type SentVideo, type VideoNote } from './message-video.ts';
import type { AttachedFile } from './types';

/** The words of a message with its notes under them. firstPicture: the place the video's first sheet has among the message's pictures, from 1. */
export const withNotes = (words: string, { clip, files }: { clip: SentVideo | null; files: readonly AttachedFile[] }, firstPicture: number) =>
  withFiles(withVideo(words, clip, firstPicture), files);

/** A message's words without its notes, and what those say. */
export function splitNotes(message: string): { text: string; video: VideoNote | null; files: AttachedFile[] } {
  const { files, rest } = splitFiles(message);
  return { ...splitVideo(rest), files };
}

/** The same of a sent message with its pictures: its own ones, and the sheets that are left of its video. */
export function apartNotes(message: string, pictures: readonly string[] = []) {
  const notes = splitNotes(message), from = notes.video ? notes.video.first - 1 : pictures.length, to = from + (notes.video?.count ?? 0);
  return { ...notes, images: notes.video ? [...pictures.slice(0, from), ...pictures.slice(to)] : pictures, sheets: pictures.slice(from, to) };
}

// Where the cut fell in a note, that note or how it begins; its breaks may have been made spaces.
const CUT_VIDEO = /(?:^|\n\n)\[(?:V(?:i(?:d(?:e(?:o ?)?)?)?)?)?$|(?:^|\s+)\[Video "(?:[^"\\\n]|\\.)*(?:\\?$|"(?:$|,(?:$| (?:$|\d[^]*$))))/;
const CUT_FILES = new RegExp(`(?:^|\\s+)${FILES_HEAD.replace(/[[\].]/g, '\\$&')}(?:$|\\s+(?:$|-(?:$| (?:$|\\{))))`);
// So much of the head of the files' note is no word of the owner's.
const SURE = 10;
function withoutFiles(excerpt: string) {
  const whole = excerpt.search(CUT_FILES);
  if (whole >= 0) return excerpt.slice(0, whole);
  const at = excerpt.lastIndexOf('['), begun = excerpt.slice(at), before = excerpt.slice(0, Math.max(0, at));
  return at >= 0 && FILES_HEAD.startsWith(begun) && (!at || before.endsWith('\n\n') || begun.length >= SURE && /\s$/.test(before)) ? before : excerpt;
}
/** The words of an excerpt main cut to a length, without the notes, whole or cut, that may end it. */
export function excerptWords(excerpt: string): string {
  const words = withoutFiles(excerpt), { text } = splitVideo(words);
  return text !== words ? text : text.replace(CUT_VIDEO, '');
}
/** What such an excerpt is shown as: its words, or what was attached to a message without any. */
export const excerptShown = (excerpt: string, t: (text: string) => string) =>
  excerptWords(excerpt).trim() || excerpt && t(excerpt.startsWith('[Video') ? '一段视频' : '附加的文件');

// What main's short sentence of a message says where it has no words (promptSummary, electron/prompt-queue.cjs).
const MARKS = ['（图片）', '（粘贴的内容）', '（代码）', '（视频）', '（附件）'];
/** Such a sentence as it is shown: only main's own mark is translated, never the owner's words. */
export const summaryShown = (summary: string, t: (text: string) => string) => MARKS.includes(summary) ? t(summary) : summary;
