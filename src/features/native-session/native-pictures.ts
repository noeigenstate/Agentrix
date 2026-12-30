// The pictures that go with a native session's next message, from a paste or a drop. The main process takes only PNG, JPEG and WebP as data URLs
// (electron/features/native-session/validate.cjs), so any other one goes as a file (attached-files.ts), and so do those past the fourth. The picture is read whole
// (the model should see the picture itself, not the reading view's 640-pixel preview); the bar above the box and the message show it with the reading view's own chips.
import { dataUrl } from '../../shared/image-thumbnail.ts';

type Translate = (text: string, values?: Record<string, string | number>) => string;
export const MAX_PICTURES = 4;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_BYTES = 5 * 1024 * 1024;
export const isPicture = ({ type, size }: File) => TYPES.has(type) && size <= MAX_BYTES;

// Reads the files that fit in `room` more pictures; one that cannot be attached takes no place of one that can. The first thing wrong with any of them is the
// error, or, with `each`, every one of several left out and why: by its name, by its place where names tell none apart (screenshots are all image.png). t: the view's words.
export async function readPictures(files: readonly File[], room: number, each: boolean, t: Translate): Promise<{ pictures: string[]; error: string | null }> {
  const pictures: string[] = [], left = new Map<string, number[]>();
  for (const [at, file] of files.entries()) {
    let why = pictures.length >= room ? t('最多附加 4 张图片，请先移除一张。') : null;
    if (!why) try { pictures.push(await dataUrl(file)); } catch { why = t('无法读取这张图片。'); }
    if (why) left.set(why, [...left.get(why) ?? [], at]);
  }
  if (!each || files.length < 2) return { pictures, error: left.keys().next().value ?? null };
  const named = new Set(files.map(({ name }) => name)).size === files.length, nameOf = (at: number) => named ? files[at].name : t('第 {n} 张', { n: at + 1 });
  return { pictures, error: [...left].map(([reason, places]) => t('没有附加：{which}。{reason}', { which: places.map(nameOf).join(t('、')), reason })).join('\n') || null };
}
