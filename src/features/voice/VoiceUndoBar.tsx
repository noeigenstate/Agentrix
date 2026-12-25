import { X } from '@phosphor-icons/react';
import { dismissVoiceCorrection, restoreVoiceDraft, useVoice } from './voice-input';
import './voice-overlay.css';
import { t } from '../../shared/i18n';

// One quiet line over a box whose dictation the local model just corrected: 恢复原稿 puts the raw words back, × closes it. It fades out
// with its five seconds (voice-input.ts ends it), and goes at once when the owner edits the box or leaves the session.
export function VoiceUndoBar({ id }: { id: string }) {
  const corrected = useVoice(voice => voice.corrected);
  if (corrected?.id !== id) return null;
  return <div className="voice-undo" key={corrected.seq} role="status">
    <span>{t('已自动纠错')}</span>
    <button type="button" className="text-button" onClick={() => restoreVoiceDraft(id)}>{t('恢复原稿')}</button>
    <button type="button" className="icon-button" title={t('关闭')} aria-label={t('关闭')} onClick={() => dismissVoiceCorrection(id)}><X size={12} /></button>
  </div>;
}
