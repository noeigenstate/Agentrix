// The files and folders that go with a native session's next message, from a drop, a paste or a pick. The agent gets the path of each and opens it itself
// (electron/app/attached-files.cjs); only one without a path, pasted from another program, is read here for main to save.
import { t } from '../../shared/i18n';
import type { AttachedFile } from '../../shared/types';

export type { AttachedFile };
export const MAX_FILES = 10;
// Main's limit of what is copied: a larger one is not read whole here first.
const MAX_BYTES = 100 * 1024 * 1024;

type Taking = { signal?: AbortSignal; onProgress?: (share: number) => void };

async function takeOne(terminalId: string, file: File, { signal, onProgress }: Taking): Promise<AttachedFile | string> {
  const { getFilePath, attachFile, cancelAttach, onAttachProgress } = window.agentrix, id = crypto.randomUUID();
  if (!getFilePath(file) && file.size > MAX_BYTES) return t('文件太大（超过 100 MB），请压缩后再附加。');
  const cancel = () => void cancelAttach(id), quiet = onAttachProgress(told => { if (told.id === id) onProgress?.(told.share); });
  try {
    const pasted = getFilePath(file) ? undefined : { name: file.name, bytes: await file.arrayBuffer() };
    if (signal?.aborted) return '';
    signal?.addEventListener('abort', cancel, { once: true });
    const taken = await attachFile(terminalId, id, file, pasted);
    return taken.ok ? taken.value : taken.error;
  } catch { return t('无法读取这个文件。'); } finally { quiet(); signal?.removeEventListener('abort', cancel); }
}

// Takes the files that fit in `room` more, one after another; one that cannot go takes no place of one that can. The error names each one left out with its
// reason: by its name, by its place where names tell none apart (pasted files are often called alike). onProgress: the share done of all, 0 to 1.
// Once cancelled, none of them is attached and there is no error.
export async function takeFiles(terminalId: string, files: readonly File[], room: number, { signal, onProgress }: Taking = {}): Promise<{ files: AttachedFile[]; error: string | null }> {
  const taken: AttachedFile[] = [], left = new Map<string, number[]>();
  // One more byte each, so an empty file counts too.
  const total = files.reduce((sum, { size }) => sum + size + 1, 0);
  let done = 0;
  for (const [at, file] of files.entries()) {
    const weight = file.size + 1, before = done;
    const one = taken.length >= room ? t('最多附加 {n} 个文件，请先移除一个。', { n: MAX_FILES })
      : await takeOne(terminalId, file, { signal, onProgress: share => onProgress?.((before + share * weight) / total) });
    if (signal?.aborted) return { files: [], error: null };
    if (typeof one === 'string') left.set(one, [...left.get(one) ?? [], at]); else taken.push(one);
    onProgress?.((done += weight) / total);
  }
  const named = new Set(files.map(({ name }) => name)).size === files.length, nameOf = (at: number) => named ? files[at].name : t('第 {n} 个文件', { n: at + 1 });
  return { files: taken, error: [...left].map(([reason, places]) => t('没有附加：{which}。{reason}', { which: places.map(nameOf).join(t('、')), reason })).join('\n') || null };
}
