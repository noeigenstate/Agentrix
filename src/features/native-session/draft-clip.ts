// The video and the files of a draft: how they go into a message and come out of one again, and how the video is stored beside the draft's pictures.
import { apartNotes, withNotes } from '../../shared/message-notes.ts';
import type { AttachedFile } from '../../shared/types';
import type { VideoClip } from './video-frames.ts';

export type { VideoClip };
type Carried = { text: string; images: string[] };

/** A draft's words and pictures as its message has them: its video's sheets after its own pictures, and the notes of its video and its files under its words. */
export const together = <T extends Carried & { clip: VideoClip | null; files?: readonly AttachedFile[] }>({ text, images, clip, files = [] }: T, words = text): Carried =>
  ({ text: withNotes(words, { clip, files }, images.length + 1), images: clip ? [...images, ...clip.sheets] : images });

/** A message's words and pictures as a draft has them. A message keeps no cover, so the first sheet stands for it. A video some of whose pictures are gone is
    no video any more: with pictures left out nobody can tell which are its own, so those that may be its are counted as missing, and none is taken for a picture.
    Its files are there by their paths, whatever became of the pictures. */
export function apart({ text, images, missing = 0 }: Carried & { missing?: number }): Carried & { clip: VideoClip | null; files: AttachedFile[]; missing?: number } {
  const { text: words, images: own, video, sheets, files } = apartNotes(text, images);
  if (!video) return { text: words, images, clip: null, files, ...(missing && { missing }) };
  const { first, count, ...facts } = video, before = count ? first - 1 : images.length, whole = before + count;
  if (!missing && images.length >= whole && count) return { text: words, images: [...own], clip: { ...facts, poster: sheets[0], sheets }, files };
  const kept = images.slice(0, missing ? 0 : before), lost = Math.max(missing + images.length, whole) - kept.length;
  return { text: words, images: kept, clip: null, files, ...(lost && { missing: lost }) };
}

/** What a list says a draft holds besides its words and pictures. */
export const attachedWords = ({ clip, files }: { clip: VideoClip | null; files: readonly AttachedFile[] }, t: (text: string, values?: Record<string, string | number>) => string) =>
  [clip && t('1 个视频'), files.length > 0 && (files.length === 1 ? t('1 个文件') : t('{count} 个文件', { count: files.length }))].filter(Boolean).join(' · ');

/** As it is stored: the video's pictures under `images`, the cover first, so whatever keeps a draft's pictures apart from its words keeps these too. missing: those it lost there. */
export type KeptClip = Omit<VideoClip, 'poster' | 'sheets'> & { images: string[]; missing?: number };
type Kept<T> = Omit<T, 'clip' | 'files'> & { clip?: KeptClip; files?: AttachedFile[] };
export function putAway<T extends { clip: VideoClip | null; files: AttachedFile[] }>({ clip, files, ...rest }: T): Kept<T> {
  const draft = { ...rest, ...(files.length && { files }) };
  if (!clip) return draft;
  const { poster, sheets, ...facts } = clip;
  return { ...draft, clip: { ...facts, images: [poster, ...sheets] } };
}
/** A stored draft with its video and files again; a video that lost a picture is left out, and its sheets count among the draft's missing pictures. */
export function takenOut<T extends { clip?: KeptClip; files?: AttachedFile[]; missing?: number }>({ clip, files = [], ...draft }: T):
  Omit<T, 'clip' | 'files'> & { clip: VideoClip | null; files: AttachedFile[] } {
  if (!clip) return { ...draft, clip: null, files };
  const { images: [poster, ...sheets], missing = 0, ...facts } = clip;
  if (!missing && poster) return { ...draft, clip: { ...facts, poster, sheets }, files };
  return { ...draft, clip: null, files, missing: (draft.missing ?? 0) + Math.max(1, clip.images.length + missing - 1) };
}
