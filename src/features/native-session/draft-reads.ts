// What is being read or copied for a draft, its pictures, its video and its files, each under the draft's id. That takes a while, so it belongs to the window and not to the view that
// began it: the draft can be sent (it then waits), another one can come into the box, and the card can be closed and opened or its session replaced, while it goes on.
// count: how many are read. lost: what the draft says of it after a reload, which ends every read. failed: not all of it came, for any reason.
export type DraftRead = { readonly kind: 'pictures' | 'video' | 'files'; readonly count: number; readonly name: string; readonly lost: string; share: number; failed: boolean; done: Promise<void> };
type Running = DraftRead & { abort: AbortController };
const reads = new Map<string, readonly Running[]>(), offers = new Map<string, File>(), listeners = new Set<() => void>(), NONE: readonly Running[] = [];
let changes = 0;
const tell = () => listeners.forEach(listener => listener()), tellChange = () => { changes++; tell(); };
const without = (draftId: string, one: DraftRead) => {
  const left = readsOf(draftId).filter(each => each !== one) as Running[];
  if (left.length) reads.set(draftId, left); else reads.delete(draftId);
};

export const watchReads = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
// Another number whenever a read began or ended or an offer changed, never for how far one is.
export const readsNow = () => changes;
export const readsOf = (draftId: string): readonly DraftRead[] => reads.get(draftId) ?? NONE;
export const countRead = (some: readonly DraftRead[]) => some.reduce((sum, { count }) => sum + count, 0);
export const videoRead = (draftId: string) => readsOf(draftId).find(({ kind }) => kind === 'video');

// read: reads it whole, telling its share; ended: what it read, or why it did not, null when the owner stopped it. The draft has it before `done` is told.
export function beginRead<T>(draftId: string, { kind, count = 1, name, lost }: Pick<DraftRead, 'kind' | 'name' | 'lost'> & { count?: number },
  read: (signal: AbortSignal, onProgress: (share: number) => void) => Promise<T>, ended: (value: T | null, reason: string | null) => void) {
  const abort = new AbortController(), mine: Running = { kind, count, name, lost, share: 0, failed: false, abort, done: Promise.resolve() };
  const end = (value: T | null, reason: string | null) => { mine.failed = value === null; without(draftId, mine); ended(value, reason); tellChange(); };
  reads.set(draftId, [...reads.get(draftId) ?? [], mine]);
  mine.done = read(abort.signal, share => { mine.share = Math.min(1, Math.max(0, share)); tell(); }).then(
    value => abort.signal.aborted ? end(null, null) : end(value, null),
    error => end(null, abort.signal.aborted ? null : error instanceof Error ? error.message : String(error)));
  tellChange();
}
// The owner stops one: the draft is without it at once.
export function stopRead(draftId: string, one: DraftRead) {
  const running = reads.get(draftId)?.find(each => each === one);
  if (!running) return;
  without(draftId, running); running.failed = true; running.abort.abort(); tellChange();
}
// The draft is gone with its terminal, or was sent.
export function dropReads(draftId: string) { offerFile(draftId, null); for (const one of readsOf(draftId)) stopRead(draftId, one); }

// A video that could not be read, which the owner may attach as any other file instead, as long as the window is open.
export const offeredFile = (draftId: string) => offers.get(draftId);
export function offerFile(draftId: string, file: File | null) {
  if (file ? offers.get(draftId) === file : !offers.has(draftId)) return;
  if (file) offers.set(draftId, file); else offers.delete(draftId);
  tellChange();
}
