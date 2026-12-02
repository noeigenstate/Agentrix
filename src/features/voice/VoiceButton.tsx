import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { Microphone, SpinnerGap } from '@phosphor-icons/react';
import { getVoiceLevel, toggleDictation, useVoice } from './voice-input';
import { easeVoiceLevel } from './voice-level';
import './voice-overlay.css';
import { t } from '../../shared/i18n';
import { shortcut } from '../shortcuts/shortcuts';
import { Select } from '../../shared/Select';
import { motionReduced, observeMotion } from '../../shared/motion';
import { observeBounds } from '../../shared/observeBounds';

// What each recognizer is for, shown with its name and download size.
const VOICE_MODEL_KINDS: Record<string, string> = { sensevoice: '标准 · 速度快', qwen3: '高精度 · 中英混合' };
const downloadSize = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

// Settings: the offline recognizer for dictation, and how its download stands. The default downloads by itself
// after installation; a model chosen later downloads in the background while the one in use keeps working.
export function VoiceModelSetting({ choice, onChoose }: { choice: string; onChoose: (id: string) => void }) {
  const { model: voice } = useVoice();
  if (!voice?.models?.length) return null;
  const chosen = voice.models.find(model => model.id === choice) ?? voice.models[0];
  const status = chosen.phase === 'ready' ? <span className="voice-model-status is-ready" role="status">{t('已就绪')}</span>
    : chosen.phase === 'downloading' ? <span className="voice-model-status" role="status">{voice.active && voice.active !== chosen.id
      ? t('下载中 {percent}%，完成前继续使用 {model}', { percent: chosen.percent, model: voice.model }) : t('下载中 {percent}%', { percent: chosen.percent })}</span>
    : <button type="button" className="button secondary small" title={chosen.error ? t(chosen.error) : undefined} onClick={() => void window.agentrix.prepareVoice()}>{chosen.phase === 'error' ? t('重试下载') : t('下载模型')}</button>;
  return <span className="voice-model-setting">
    <Select label={t('语音识别模型')} value={chosen.id} onChange={onChoose}
      options={voice.models.map(model => ({ value: model.id, label: `${model.label} · ${t(VOICE_MODEL_KINDS[model.id] ?? '')}（${downloadSize(model.downloadBytes)}）` }))} />
    {status}
  </span>;
}

// Blue: a microphone is connected. Red: none is connected. Plain until the first dictation has looked for one,
// and the title then claims nothing about the microphone either. Pulsing: recording this terminal.
export function VoiceButton({ terminalId, sessionId, name, size = 14, disabled = false, onError }: { terminalId: string; sessionId: string | null; name: string; size?: number; disabled?: boolean; onError: (message: string) => void }) {
  const voice = useVoice();
  const recording = voice.recording === terminalId, busy = voice.busy === terminalId;
  const model = voice.model, known = voice.microphone === true;
  const status = recording ? t('正在录音 · Enter 或再次点击插入文字（Esc 取消）')
    : busy ? t('正在识别…')
    : voice.microphone === false ? t('未检测到麦克风')
    : model?.phase === 'downloading' ? (known ? t('麦克风已连接 · 语音模型下载中 {percent}%', { percent: model.percent }) : t('语音模型下载中 {percent}%', { percent: model.percent }))
    : model && !model.ready ? (known ? t('麦克风已连接 · 点击下载语音模型') : t('点击下载语音模型'))
    : known ? t('麦克风已连接 · 点击或按 {key} 说话', { key: shortcut('voice') }) : t('点击或按 {key} 说话', { key: shortcut('voice') });
  const tone = recording ? 'is-recording' : busy ? 'is-busy' : voice.microphone === false ? 'mic-missing' : voice.microphone ? 'mic-connected' : '';
  return <button type="button" className={`icon-button voice-button ${tone}`} disabled={disabled} title={status} aria-label={t('语音输入 {name}', { name })} aria-pressed={recording}
    onClick={event => { event.stopPropagation(); if (!disabled) void toggleDictation(terminalId, sessionId, onError, name); }}>
    {busy ? <SpinnerGap className="loading-spinner" size={size} /> : <Microphone size={size} weight={recording ? 'fill' : 'regular'} />}
  </button>;
}

// Move the anchor directly: following a moving card must not render the wave or announce its status again.
function useCardBox(terminalId: string | null) {
  const anchor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = anchor.current;
    if (!terminalId || !node) return;
    return observeBounds(() => document.querySelector(`[data-terminal-id="${CSS.escape(terminalId)}"]`)?.closest('.project-panel'), box => {
      const styles = { width: box ? `${box.width}px` : '', height: box ? `${box.height}px` : '',
        transform: box ? `translate3d(${box.left}px, ${box.top}px, 0)` : '' };
      for (const [key, value] of Object.entries(styles)) {
        if (node.style.getPropertyValue(key) !== value) node.style.setProperty(key, value);
      }
    });
  }, [terminalId]);
  return anchor;
}

function useVoiceLevel(recording: string | null) {
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = stage.current;
    if (!node || !recording) return;
    let frame = 0, level = 0, last: number | null = null;
    const tick = (now: number) => {
      level = easeVoiceLevel(level, getVoiceLevel(), last === null ? 0 : now - last); last = now;
      const value = level.toFixed(4);
      if (node.style.getPropertyValue('--voice-level') !== value) node.style.setProperty('--voice-level', value);
      frame = requestAnimationFrame(tick);
    };
    const sync = () => {
      const active = !motionReduced();
      if (active && frame) return;
      cancelAnimationFrame(frame); frame = 0; level = 0; last = null;
      node.style.removeProperty('--voice-level');
      if (active) frame = requestAnimationFrame(tick);
    };
    const stop = observeMotion(sync); sync();
    return () => { stop(); cancelAnimationFrame(frame); node.style.removeProperty('--voice-level'); };
  }, [recording]);
  return stage;
}

// The bars of one side of the sound wave, from the sphere outward: their heights in px. Short by the sphere, rising to a peak, then lower, then dots.
const BARS = [14, 22, 34, 48, 60, 46, 32, 22, 14, 8];
const DOTS = 3;
function Wave({ side }: { side: 'left' | 'right' }) {
  return <div className={`voice-wave is-${side}`}>
    {BARS.map((height, index) => <i key={index} style={{ '--bar': `${height}px`, '--delay': `${(index * .13) % 1.3}s` } as CSSProperties} />)}
    {Array.from({ length: DOTS }, (_, index) => <i key={`dot${index}`} className="is-dot" />)}
  </div>;
}
// A microphone drawn to sit in the sphere: a rounded capsule, its stand, stem and foot.
function MicrophoneGlyph() {
  return <svg viewBox="0 0 50 70" fill="none">
    <rect x="13" y="2" width="24" height="38" rx="12" fill="currentColor" />
    <path d="M5 30c0 11 9 20 20 20s20-9 20-20" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" />
    <path d="M25 50v13M16 65h18" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" />
  </svg>;
}

// Ctrl+T anywhere in the window starts dictation into the current terminal. While it records, a microphone
// sits in the middle of that terminal's project card; Enter (or Ctrl+T again) inserts the text for the owner to send, Esc cancels.
// The voice shortcut itself is handled with the other app shortcuts in App.
export function VoiceOverlay() {
  const voice = useVoice();
  const anchor = useCardBox(voice.recording || voice.busy);
  const recording = !!voice.recording;
  const stage = useVoiceLevel(voice.recording);
  if (!recording && !voice.busy) return null;
  // Without a visible card (for example, while a file preview covers it) the window centre is used.
  return <div className="voice-overlay-anchor" ref={anchor}><div className="voice-overlay" role="status" aria-live="polite" aria-label={t('语音输入')}>
    <div className={`voice-stage ${recording ? 'is-recording' : 'is-busy'}`} ref={stage} aria-hidden="true">
      <Wave side="left" /><Wave side="right" />
      <i className="voice-halo is-far" /><i className="voice-halo is-near" />
      <div className={`voice-orb ${recording ? 'is-recording' : 'is-busy'}`}>{recording ? <MicrophoneGlyph /> : <SpinnerGap className="loading-spinner" />}</div>
    </div>
    <b className="voice-title">{recording ? t('正在聆听…') : t('正在识别…')}</b>
    {recording && <span className="voice-overlay-keys"><kbd>Enter</kbd><span>{t('插入')}</span><i className="voice-keys-gap" /><kbd>Esc</kbd><span>{t('取消')}</span></span>}
  </div></div>;
}
