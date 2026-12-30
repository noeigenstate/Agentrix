// A message without words is named by what is attached to it, where only a line of it is shown.
import type { splitNotes } from '../../shared/message-notes.ts';

export function attachedName({ video, files }: Pick<ReturnType<typeof splitNotes>, 'video' | 'files'>, pictures: number,
  t: (text: string, values?: Record<string, string | number>) => string): string {
  if (video) return t('视频 {name}', { name: video.name });
  if (files.length) return files.length === 1 ? files[0].name : t('{count} 个文件', { count: files.length });
  return pictures > 1 ? t('{count} 张图片', { count: pictures }) : pictures ? t('1 张图片') : '';
}
