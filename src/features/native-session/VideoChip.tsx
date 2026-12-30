import { useSyncExternalStore } from 'react';
import { CircleNotch, FilmStrip, X } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { videoLength } from '../../shared/message-video.ts';
import type { VideoClip } from './draft-clip.ts';
import { watchReads, type DraftRead } from './draft-reads.ts';
import './video-chip.css';

// What became of its speech, or why the agent gets none of it.
const HEARD: Record<VideoClip['quiet'], string> = { none: '没有听到说话', 'no-audio': '没有声音', 'no-model': '没有听写：还没有下载语音模型',
  failed: '说话内容没能听写出来', 'too-long': '没有听写：视频太长' };

// The video that goes with the next message, above the box: while it is read, how far that is and a way to stop it; then its cover, name and length, whether
// its speech was understood, and a way to take it off. offer: the name of one that could not be read, which can go as a plain file instead.
export function VideoChip({ clip, reading, offer, onStop, onRemove, onAttach, onDismiss }: { clip: VideoClip | null; reading: DraftRead | undefined; offer: string | undefined;
  onStop: () => void; onRemove: () => void; onAttach: () => void; onDismiss: () => void }) {
  const share = () => Math.round((reading?.share ?? 0) * 100), percent = useSyncExternalStore(watchReads, share, share), name = reading?.name ?? clip?.name ?? offer;
  if (!name) return null;
  const [close, onClose] = reading ? [t('停止读取视频'), onStop] : clip ? [t('移除视频'), onRemove] : [t('不附加这个视频'), onDismiss];
  const about = clip ? [videoLength(clip.seconds), t(clip.said ? '已听写说话内容' : HEARD[clip.quiet])].join(' · ') : t('画面读不出来');
  return <div className="video-chip" role="group" aria-label={t('视频 {name}', { name })}>
    <span className="video-poster">{reading ? <CircleNotch size={16} className="loading-spinner" aria-hidden="true" />
      : clip?.poster ? <img src={clip.poster} alt="" /> : <FilmStrip size={20} aria-hidden="true" />}</span>
    <span className="attached-words"><b title={name}>{name}</b>
      {reading ? <small>{t('正在读取视频 {percent}%', { percent })}</small> : <small role="status" title={about}>{about}</small>}
      {reading && <progress max={100} value={percent} aria-label={t('正在读取视频…')} />}</span>
    {!reading && !clip && <button type="button" className="button secondary small" onClick={onAttach}>{t('作为文件附加')}</button>}
    <button type="button" className="icon-button" title={close} aria-label={close} onClick={onClose}><X size={14} /></button>
  </div>;
}
