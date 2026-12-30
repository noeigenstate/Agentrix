// A video as an agent gets it: a poster, a few contact sheets with each frame's time, and the speech as text. The page's own
// decoder seeks through the file, so a large one is never read whole for its pictures.
import { t } from '../../shared/i18n';
import { dataUrl } from '../../shared/image-thumbnail';
import { differs, frameSize, frameTimes, perSheet, sheetLayout, STRIP, timeLabel } from './video-plan.ts';
import { abortable, hearVideo, type Heard } from './video-speech.ts';

export type VideoClip = { name: string; seconds: number; width: number; height: number; poster: string; sheets: string[];
  path: string | null } & Heard;
type Frame = { canvas: HTMLCanvasElement; time: number };

const NAMED = 'mp4|m4v|mov|webm|mkv';
export const VIDEO_ACCEPT = `video/*,${NAMED.split('|').map(ending => `.${ending}`).join(',')}`;
// Windows gives TypeScript files (.ts, .mts) a video type of their own.
export const isVideo = ({ type, name }: { type: string; name: string }) => !/\.[mc]?ts$/i.test(name)
  && (type.startsWith('video/') || new RegExp(`\\.(?:${NAMED})$`, 'i').test(name));

const PATIENCE = 20_000, MAX_BYTES = 5 * 1024 * 1024, GLANCE = 64;
// The pictures' part of the progress; the speech is the rest.
const PICTURES = .6;
const unreadable = () => new Error(t('当前视频编码无法在应用中播放，或文件尚未生成完整。'));

// One event of the video after `ask`; its error, a wait too long and an abort end it, and nothing stays attached.
function once(video: HTMLVideoElement, event: string, signal: AbortSignal | undefined, ask: () => void) {
  const off = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return abortable(new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return;
    timer = setTimeout(() => reject(unreadable()), PATIENCE);
    video.addEventListener(event, () => resolve(), { signal: off.signal });
    video.addEventListener('error', () => reject(unreadable()), { signal: off.signal });
    ask();
  }), signal).finally(() => { clearTimeout(timer); off.abort(); });
}
const seek = (video: HTMLVideoElement, time: number, signal?: AbortSignal) => once(video, 'seeked', signal, () => { video.currentTime = time; });

// A recording made in a browser does not say how long it is; a seek past its end finds out.
async function lengthOf(video: HTMLVideoElement, signal?: AbortSignal) {
  if (video.duration !== Infinity) return video.duration;
  await seek(video, Number.MAX_SAFE_INTEGER, signal);
  return Number.isFinite(video.duration) ? video.duration : video.currentTime;
}

function hasSound(video: HTMLVideoElement & { captureStream?: () => MediaStream }) {
  const tracks = video.captureStream?.().getTracks();
  tracks?.forEach(track => track.stop());
  return tracks?.some(track => track.kind === 'audio') ?? true;
}

function canvasOf(width: number, height: number, reads = false) {
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const paint = canvas.getContext('2d', { alpha: false, willReadFrequently: reads })!;
  paint.imageSmoothingQuality = 'high';
  return { canvas, paint };
}
// A canvas keeps its pixels until it is collected; without a size it has none.
const release = (canvas: HTMLCanvasElement) => { canvas.width = canvas.height = 0; };

async function jpeg(canvas: HTMLCanvasElement) {
  for (const quality of [.86, .7, .5]) {
    const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, 'image/jpeg', quality));
    if (blob && blob.size <= MAX_BYTES) return dataUrl(blob);
  }
  throw unreadable();
}

async function sheetOf(frames: Frame[], size: { width: number; height: number }) {
  const layout = sheetLayout(size, frames.length), { canvas, paint } = canvasOf(layout.width, layout.height);
  try {
    paint.fillStyle = '#111'; paint.fillRect(0, 0, layout.width, layout.height);
    paint.fillStyle = '#fff'; paint.font = '600 20px system-ui, sans-serif'; paint.textBaseline = 'middle';
    frames.forEach((frame, at) => {
      const { x, y, label } = layout.places[at];
      paint.drawImage(frame.canvas, x, y, layout.frame.width, layout.frame.height);
      paint.fillText(timeLabel(frame.time), label, y - STRIP / 2);
    });
    return await jpeg(canvas);
  } finally { release(canvas); }
}

// The frames that differ from the one kept before them, as a poster and sheets.
async function drawSheets(video: HTMLVideoElement, seconds: number, signal: AbortSignal | undefined, onProgress: (share: number) => void) {
  const sizeOf = (total?: number) => frameSize(video.videoWidth, video.videoHeight, total);
  const small = sizeOf(), times = frameTimes(seconds), kept: Frame[] = [], sheets: string[] = [];
  const look = canvasOf(small.width, small.height), glance = canvasOf(GLANCE, GLANCE, true);
  let last: Uint8ClampedArray | null = null, poster = '';
  try {
    for (const [at, time] of times.entries()) {
      await seek(video, time, signal);
      if (video.readyState < video.HAVE_CURRENT_DATA) throw unreadable();
      look.paint.drawImage(video, 0, 0, small.width, small.height);
      glance.paint.drawImage(look.canvas, 0, 0, GLANCE, GLANCE);
      const seen = glance.paint.getImageData(0, 0, GLANCE, GLANCE).data;
      if (!last || differs(last, seen)) {
        // How many there will be is not known yet: each is kept as large as it can still be needed, and its sheet draws it smaller.
        const { width, height } = sizeOf(kept.length + 1), { canvas, paint } = canvasOf(width, height);
        kept.push({ canvas, time }); last = seen;
        paint.drawImage(video, 0, 0, width, height);
        poster ||= await jpeg(look.canvas);
      }
      onProgress((at + 1) / times.length);
    }
    const size = sizeOf(kept.length), each = perSheet(kept.length);
    for (let from = 0; from < kept.length; from += each) sheets.push(await sheetOf(kept.slice(from, from + each), size));
    return { poster, sheets };
  } finally { release(look.canvas); release(glance.canvas); kept.forEach(frame => release(frame.canvas)); }
}

async function lookAt(file: File, signal: AbortSignal | undefined, onProgress: (share: number) => void) {
  const video = document.createElement('video'), url = URL.createObjectURL(file);
  try {
    video.muted = true; video.preload = 'auto';
    await once(video, 'loadedmetadata', signal, () => { video.src = url; });
    const { videoWidth: width, videoHeight: height } = video;
    if (!width || !height) throw new Error(t('这个视频里没有能读取的画面：它可能只有声音，或编码不受支持。'));
    const seconds = await lengthOf(video, signal);
    if (!(seconds > 0)) throw new Error(t('这个视频的时长是零，没有可以读取的内容。'));
    const sound = hasSound(video);
    return { seconds, width, height, sound, ...await drawSheets(video, seconds, signal, onProgress) };
  } finally { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url); }
}

// The picture decoder is let go before the sound is read, so a large clip never holds both.
export async function readVideo(file: File, { signal, path = null, onProgress = () => {} }: {
  signal?: AbortSignal; path?: string | null; onProgress?: (share: number) => void } = {}): Promise<VideoClip> {
  const { sound, ...seen } = await lookAt(file, signal, share => onProgress(share * PICTURES));
  const heard = await abortable(hearVideo(file, seen.seconds, sound, signal, share => onProgress(PICTURES + share * (1 - PICTURES))), signal);
  onProgress(1);
  return { name: file.name, path, ...seen, ...heard };
}
