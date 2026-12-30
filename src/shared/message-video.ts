// A video travels as pictures (sheets of its frames, after the message's own pictures) and a note under the message's words, so any CLI that takes
// pictures can read it. The note is the message's record of the video as well: a sent message is drawn as one video card from it, after a restart too.
// Its words are fixed English whatever the window's language, so a note written in one language is read back in the other.
import { elapsedClock } from './elapsed-clock.ts';

// said: what is said in it, null with the reason in quiet. path: where it lies for the agent, null where nobody can say.
type VideoFacts = { name: string; seconds: number; width: number; height: number; path: string | null; said: string | null;
  quiet: 'none' | 'no-audio' | 'no-model' | 'failed' | 'too-long' };
type Quiet = VideoFacts['quiet'];
export type SentVideo = VideoFacts & { sheets: readonly string[] };
// first: the place of its first sheet among the message's pictures, from 1; count: how many sheets it has.
export type VideoNote = VideoFacts & { first: number; count: number };

const HEARD = 'What is said in it:', FILE = 'File: ', OPENS = '[Video "', GAP = '\n\n', NO_VIDEO = `${GAP}[No video is attached.]`;
const QUIET: Record<Quiet, string> = {
  none: 'No words were heard in it.', 'no-audio': 'It has no sound.', 'no-model': 'What is said in it was not transcribed: no speech model is installed.',
  failed: 'What is said in it could not be transcribed.', 'too-long': 'What is said in it was not transcribed: the video is too long.' };
const NOTE = new RegExp(String.raw`^\[Video ("(?:[^"\\\r\n]|\\.)*"), (\d+(?:\.\d+)?) s, (\d+)x(\d+)\]`
  + String.raw`(?:\r?\nPictures? (\d+)(?:-(\d+))? of this message (?:is a sheet|are sheets) of its frames, in time order\.)?`
  + String.raw`(?:\r?\n${FILE}([^\r\n]*))?\r?\n([^]+)$`);
const SAID = new RegExp(String.raw`^${HEARD.replace('?', '\\?')}((?:\r?\n>(?: [^\r\n]*)?)+)$`);

/** How long a video is, as a clock: never 0:00. */
export const videoLength = (seconds: number) => elapsedClock(Math.max(1, Math.round(seconds)) * 1000);

/** The words of a message with its video's note under them. Words that end in a note themselves, with no video attached, get a line after them that says so, and theirs
    is read as words. firstPicture: the place its first sheet has among the message's pictures, from 1. */
export function withVideo(text: string, clip: SentVideo | null, firstPicture: number): string {
  if (!clip) return splitVideo(text).text === text ? text : text + NO_VIDEO;
  const { name, seconds, width, height, path, quiet } = clip, count = clip.sheets.length, last = firstPicture + count - 1, said = clip.said?.trim();
  const note = [`[Video ${JSON.stringify(name)}, ${Math.round(seconds * 10) / 10} s, ${width}x${height}]`,
    ...count > 1 ? [`Pictures ${firstPicture}-${last} of this message are sheets of its frames, in time order.`]
      : count ? [`Picture ${last} of this message is a sheet of its frames, in time order.`] : [],
    ...path && !/[\r\n]/.test(path) ? [FILE + path] : [],
    ...said ? [HEARD, ...said.split(/\r?\n/).map(line => `> ${line}`)] : [QUIET[quiet]]];
  return `${text && text + GAP}${note.join('\n')}`;
}

/** What withVideo joined, apart again. Words that do not end with a whole note come back unchanged. */
export function splitVideo(text: string): { text: string; video: VideoNote | null } {
  const words = text.endsWith(NO_VIDEO) ? text.slice(0, -NO_VIDEO.length) : text;
  if (words !== text && splitVideo(words).text !== words) return { text: words, video: null };
  const whole = { text, video: null }, at = text.startsWith(OPENS) ? 0 : -1, after = text.lastIndexOf(GAP + OPENS), start = after < 0 ? at : after + 2;
  if (start < 0) return whole;
  const note = NOTE.exec(text.slice(start).trimEnd());
  if (!note) return whole;
  const [, name, seconds, width, height, from, to, path = null, end] = note, heard = SAID.exec(end), quiet = (Object.keys(QUIET) as Quiet[]).find(reason => QUIET[reason] === end);
  if (!heard && !quiet) return whole;
  const first = Number(from ?? 1);
  return { text: text.slice(0, Math.max(0, after)), video: { name: nameIn(name), seconds: Number(seconds), width: Number(width), height: Number(height), path,
    said: heard ? heard[1].replace(/\r?\n> ?/g, '\n').slice(1) : null, quiet: heard ? 'none' : quiet!, first, count: from ? Number(to ?? first) - first + 1 : 0 } };
}
const nameIn = (quoted: string) => { try { return String(JSON.parse(quoted)); } catch { return quoted.slice(1, -1); } };
