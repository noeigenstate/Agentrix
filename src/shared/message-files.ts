// The files that go with a message, as the note after its words that the agent reads: one line of JSON each, so any name and path holds. The page
// takes the note off again and shows the files (src/features/native-session/attached-files.ts).
import type { AttachedFile } from './types';

export const FILES_HEAD = '[Attached files. Open each one at its path.]';
const HEAD = FILES_HEAD, GAP = '\n\n', LINE = '\n- ';
const lineOf = ({ name, size, path, folder }: AttachedFile) => LINE + JSON.stringify({ name, size, path, ...(folder && { folder }) });

// The words before the note and its lines; null where the text does not end in one.
function parts(text: string): { rest: string; lines: string[] } | null {
  const last = text.lastIndexOf(GAP + HEAD), at = last < 0 && text.startsWith(HEAD) ? 0 : last;
  // No words means no gap either.
  if (at < 0 || at === 0 && last === 0) return null;
  const note = text.slice(last < 0 ? HEAD.length : at + GAP.length + HEAD.length);
  if (note && !note.startsWith(LINE)) return null;
  const lines = note.split('\n').slice(1);
  return lines.every(line => line.startsWith('- ')) ? { rest: text.slice(0, at), lines: lines.map(line => line.slice(2)) } : null;
}

// Null unless it is exactly what withFiles writes.
function fileOf(line: string): AttachedFile | null {
  try {
    const file = JSON.parse(line) as AttachedFile;
    const sound = typeof file.name === 'string' && file.name && typeof file.path === 'string' && file.path && (file.folder === undefined || file.folder === true)
      && (file.size === null || Number.isSafeInteger(file.size) && file.size >= 0);
    return sound && lineOf(file) === LINE + line ? file : null;
  } catch { return null; }
}

// Words that end in a note themselves, with no file attached, get an empty one after them, so that theirs is read as words.
export function withFiles(text: string, files: readonly AttachedFile[]): string {
  if (!files.length && !parts(text)) return text;
  return (text && text + GAP) + HEAD + files.map(lineOf).join('');
}

export function splitFiles(text: string): { files: AttachedFile[]; rest: string } {
  const found = parts(text), files = found?.lines.map(fileOf) ?? [];
  if (!found || files.includes(null) || !files.length && !parts(found.rest)) return { files: [], rest: text };
  return { files: files as AttachedFile[], rest: found.rest };
}
