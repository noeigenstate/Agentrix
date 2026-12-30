import type { FilePreview, Result } from '../../shared/types';
import { releasePreview } from './file-follow.ts';
import { writtenText, type Origin } from './line-endings.ts';

// The owner's text as the file it belongs to writes it. crlf: each \n in it stands for \r\n.
type FileText = { content: string; encoding: string; bom: number; crlf: boolean };
// A text an answer gave up, kept in the main process: the owner's own (mine), or the version from the disk. id names exactly this text.
export type Version = { id: string; mine: boolean; at: number };
// unsure: the connection dropped, so it cannot be told whether the write landed before the file changed.
type Changed = { changed: true; unsure?: true };
type ConflictBridge = {
  // revision: the version the owner was asked about, or null for a file that is gone. Any other one there answers { changed: true } and is left alone.
  overwriteFile(id: string, path: string, revision: string | null, text: FileText): Promise<Result<Changed | { preview: FilePreview }>>;
  restoreFile(id: string, path: string, revision: string | null, version: string): Promise<Result<Changed | { changed?: undefined }>>;
  keepFileText(id: string, path: string, text: FileText): Promise<Result<void>>;
  // Those that differ from the file as it is now, the newest first.
  keptFile(id: string, path: string): Promise<Result<Version[]>>;
  // byteStart: the start of the line the words are on; null when they stand nowhere outside the part shown.
  findInFile(id: string, path: string, search: { query: string; matchCase: boolean; byteStart: number; byteEnd: number }): Promise<Result<{ tooLarge?: boolean; byteStart: number | null }>>;
};
export const fileBridge = () => window.agentrix as typeof window.agentrix & ConflictBridge;

export type Choice = 'mine' | 'disk' | 'cancel';
// whole: the editor holds all of the file, so its text can take the file's place. again: the file changed once more while the owner was choosing,
// and nothing was written, or that cannot be told (unsure).
export type Question = { state: 'changed' | 'missing'; whole: boolean; again: false | 'unwritten' | 'unsure' };
export const GONE = '文件已被删除或改名。';

// Whether the editor holds all of the file.
const isWhole = (base: FilePreview) => 'page' in base && base.page.byteStart <= base.page.bom && base.page.byteEnd >= base.size;
// The draft as the whole file, or null when the editor holds only a part of it. origin: what its line breaks are taken from (line-endings.ts).
function wholeText(base: FilePreview, draft: string, origin?: Origin): FileText | null {
  if (!('page' in base) || !isWhole(base)) return null;
  const { bom, encoding } = base.page, { content, exact } = writtenText(origin ?? base.content, draft);
  return { content, encoding, bom, crlf: !exact && base.revision.endsWith('-1') };
}

// Whether the file holds the owner's text already, byte for byte. read is its beginning; a longer file is read on for as long as it goes on as the text does.
async function holds(projectId: string, filePath: string, read: FilePreview, mine: FileText | null): Promise<Result<boolean>> {
  const no = { ok: true as const, value: false };
  if (!mine || !('page' in read) || read.page.encoding !== mine.encoding || read.page.bom !== mine.bom) return no;
  const text = mine.crlf ? mine.content.replace(/\r?\n/g, '\r\n') : mine.content, version = read.revision.split('#')[0];
  if (read.size !== mine.bom + (mine.encoding === 'utf-8' ? new TextEncoder().encode(text).length : text.length * 2)) return no;
  for (let part = read, at = 0; ;) {
    if (!text.startsWith(part.content, at)) return no;
    at += part.content.length;
    const { byteEnd } = part.page;
    if (byteEnd >= part.size) return { ok: true, value: at === text.length };
    const next = await window.agentrix.readFile(projectId, filePath, { byteStart: byteEnd });
    if (!next.ok) return next;
    releasePreview(next);
    if (!('page' in next.value) || next.value.revision.split('#')[0] !== version || next.value.page.byteStart !== byteEnd) return no;
    part = next.value;
  }
}

async function onDisk(projectId: string, filePath: string, revision: string) {
  // A file that cannot be looked at now is unknown: what the save itself said stays.
  const found = await (async () => window.agentrix.fileState(projectId, filePath, revision))().catch(() => null);
  if (!found?.ok || found.value.state === 'unknown') return { state: 'unknown' as const };
  if (found.value.state !== 'changed') return { state: found.value.state, revision: null };
  // Asked about is the version there now, which the answer is bound to.
  const read = await window.agentrix.readFile(projectId, filePath, 0);
  return read.ok ? { state: 'changed' as const, revision: read.value.revision, read: read.value } : { state: 'failed' as const, error: read.error };
}

// base: what the view holds of the file, null once it holds another one. show: the file as it is after the answer.
type View = {
  base: () => FilePreview | null; draft: () => string; origin?: () => Origin; ask: (question: Question) => Promise<Choice>;
  tell: (state: 'same' | 'changed' | 'missing') => void; show: (result: Result<FilePreview>, choice: Choice) => void; failed: (error: string) => void;
};

// The file was changed or deleted by another program under unsaved text: the owner says which one stays, and nothing is written or given up before that.
// A file that holds the owner's text already (a save landed and its answer was lost) is saved.
// none: there is no such conflict. An answer holds for the version it was asked about; when that is gone by then, the question comes again.
export async function settleConflict(projectId: string, filePath: string, view: View): Promise<'none' | 'done' | 'cancel'> {
  for (let again: Question['again'] = false; ;) {
    const base = view.base();
    if (!base) return 'cancel';
    const left = () => view.base() !== base, fail = (error: string) => { if (!left()) view.failed(error); return 'cancel' as const; };
    const found = await onDisk(projectId, filePath, base.revision);
    if ('read' in found && found.read) {
      const draft = view.draft(), held = left() ? null : await holds(projectId, filePath, found.read, wholeText(base, draft, view.origin?.()));
      // Text typed while a long file was compared is not in it.
      if (held?.ok && held.value && !left() && view.draft() === draft) { view.show({ ok: true, value: found.read }, 'mine'); return 'done'; }
      releasePreview({ ok: true, value: found.read });
      if (held && !held.ok) return fail(held.error);
    }
    // A save or a new read came in between: the look was at what is no longer held.
    if (left()) return 'none';
    if (found.state === 'failed') return fail(found.error);
    if (found.state === 'unknown') return 'none';
    view.tell(found.state);
    if (found.state === 'same') return 'none';
    const whole = isWhole(base), choice = await view.ask({ state: found.state, whole, again });
    if (choice === 'cancel' || left()) return 'cancel';
    const text = wholeText(base, view.draft(), view.origin?.());
    if (choice === 'mine') {
      if (!text) return 'cancel';
      const result = await fileBridge().overwriteFile(projectId, filePath, found.revision, text);
      if (!result.ok) return fail(result.error);
      if ('changed' in result.value) { again = result.value.unsure ? 'unsure' : 'unwritten'; continue; }
      const { preview } = result.value;
      if (left()) { releasePreview({ ok: true, value: preview }); return 'cancel'; }
      view.show({ ok: true, value: preview }, choice);
      return 'done';
    }
    const result: Result<FilePreview> = found.state === 'missing' ? { ok: false, error: GONE }
      : await window.agentrix.readFile(projectId, filePath, 'page' in base ? { byteStart: base.page.byteStart } : 0);
    if (!result.ok && found.state === 'changed') return fail(result.error);
    const kept = text && await fileBridge().keepFileText(projectId, filePath, text);
    if (left() || kept && !kept.ok) { releasePreview(result); return kept && !kept.ok ? fail(kept.error) : 'cancel'; }
    view.show(result, choice);
    return 'done';
  }
}
