import type { FilePreview, Result } from '../../shared/types';
import { inFront } from './explorer-poll.ts';

// The wait between two looks at the file shown. A look reads the file's size and times only; over SSH it is a request of its own, so they come less often.
export const FOLLOW_MS = 2000, FOLLOW_SSH_MS = 10_000;

// Runs `check` while the window is in front: at once, then again after the wait each check answers with, one at a time, and at once when the window
// comes back. While it is behind or hidden there is no timer at all.
export function checkInFront(check: () => Promise<number>) {
  let timer: ReturnType<typeof setTimeout> | undefined, running = false, again = false, live = true;
  const page = window;
  const run = async () => {
    clearTimeout(timer);
    if (!live || !inFront()) return;
    if (running) { again = true; return; }
    running = true; again = false;
    const wait = await check().catch(() => FOLLOW_SSH_MS);
    running = false;
    if (live && inFront()) timer = setTimeout(run, again ? 0 : wait);
  };
  // visibilitychange bubbles from the document to the window.
  page.addEventListener?.('focus', run); page.addEventListener?.('visibilitychange', run);
  void run();
  return () => { live = false; clearTimeout(timer); page.removeEventListener?.('focus', run); page.removeEventListener?.('visibilitychange', run); };
}

export const releasePreview = (result: Result<FilePreview>) => {
  if (result.ok && 'previewId' in result.value) void window.agentrix.closePreview(result.value.previewId).catch(() => {});
};

// The open file as its view holds it. held: what was read of it last, null while that must be left alone (it is being read or saved, or a word is being
// composed in it). take: puts a new read in its place. tell: how the file on disk stands to it. blank: the revision last read that had no text in it.
export type OpenFile = {
  held: () => FilePreview | null; unsaved: () => boolean; take: (result: Result<FilePreview>) => void; tell: (state: 'same' | 'changed' | 'missing') => void;
  blank: { revision?: string };
};

// One look at the file: read again only when it changed, and never over unsaved text. An answer counts only while the view still holds the read it was
// asked about, so one that comes after a save, a refresh, another page or another file changes nothing. Returns the wait before the next look.
export async function followFile(projectId: string, filePath: string, { held, unsaved, take, tell, blank }: OpenFile) {
  const base = held();
  // A picture or video keeps showing what it loaded: read again, a playing video would start over.
  if (!base || base.kind === 'image' || base.kind === 'video') return FOLLOW_MS;
  const found = await window.agentrix.fileState(projectId, filePath, base.revision);
  if (!found.ok) return FOLLOW_SSH_MS;
  const { state, remote } = found.value, wait = remote ? FOLLOW_SSH_MS : FOLLOW_MS;
  if (state === 'unknown' || held() !== base) return wait;
  if (state !== 'changed' || unsaved()) { tell(state); return wait; }
  const result = await window.agentrix.readFile(projectId, filePath, 'page' in base ? { byteStart: base.page.byteStart } : 0);
  // Many programs empty a file before they write it: one without text counts only when the next look finds it so too.
  const settled = result.ok && ('content' in result.value && !!result.value.content || blank.revision === result.value.revision);
  if (result.ok) blank.revision = result.value.revision;
  if (settled && held() === base && !unsaved()) take(result); else releasePreview(result);
  return wait;
}
