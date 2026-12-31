import { memo, useEffect, useRef, useState } from 'react';
import { BookOpen, Cpu, MagicWand, Microphone } from '@phosphor-icons/react';
import { useVoice } from './voice-input';
import './voice-overlay.css';
import type { Settings, VoiceCorrectorId, VoiceCorrectorState, VoiceGpuMode, VoiceHardwareState, VoiceState } from '../../shared/types';
import { t } from '../../shared/i18n';
import { shortcut } from '../shortcuts/shortcuts';
import { Select } from '../../shared/Select';

// What each recognizer is for and what it needs, in plain words; its name and download size come with the state.
const MODEL_WORDS: Record<string, { kind: string; note: string }> = {
  sensevoice: { kind: '标准 · 极速', note: '只用处理器也能秒出文字' },
  qwen3: { kind: '高精度 · 中英混合', note: '支持热词，独立显卡下约 0.3 秒出字' },
  'qwen3-1.7b': { kind: '旗舰 · 显卡高精度', note: '推荐 8 GB 以上独立显卡或 Apple Silicon' },
};
const CORRECTORS: { value: VoiceCorrectorId; label: string }[] = [
  { value: 'off', label: '关' }, { value: 'qwen3-0.6b', label: '轻量纠错（Qwen3-0.6B，约 400 MB）' },
  { value: 'qwen3-1.7b', label: '高精度纠错（Qwen3-1.7B，约 1.1 GB · 推荐）' },
];
const BACKENDS: Record<VoiceHardwareState['backend'], string> = { vulkan: 'Vulkan', metal: 'Metal', cpu: 'CPU' };
const downloadSize = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

// Settings › 终端与编辑: the recognizer, graphics acceleration, the local correction model and the owner's hotwords. Moving between categories
// keeps the dialog's props, so the rows are not drawn again for it.
export const VoiceSettings = memo(function VoiceSettings({ settings, update }: {
  settings: Settings; update: (patch: Partial<Settings>, failed?: (message: string) => string) => void;
}) {
  const voice = useVoice(state => state.model);
  const gpuMode = settings.voiceGpuMode ?? 'auto', corrector = settings.voiceCorrector ?? 'off';
  return <>
    <VoiceModelRow voice={voice} choice={settings.voiceModel} onChoose={voiceModel => update({ voiceModel })} />
    <div className="setting-row"><span><Cpu size={19} /><span><b>{t('显卡加速')}</b>{gpuMode === 'auto' && hardwareNote(voice?.hardware)}</span></span>
      <Select label={t('显卡加速')} value={gpuMode} onChange={value => update({ voiceGpuMode: value as VoiceGpuMode })}
        options={[{ value: 'auto', label: t('自动（优先显卡）') }, { value: 'cpu', label: t('仅用处理器') }]} /></div>
    <div className="setting-row voice-model-row"><span><MagicWand size={19} /><span><b>{t('本地小模型实时纠错')}</b>
      <small>{t('结合当前项目文件名和热词，离线修正同音错字和编程术语，不上传云端。')}</small></span></span>
      <span className="voice-model-setting">
        <Select label={t('本地小模型实时纠错')} value={corrector} onChange={value => update({ voiceCorrector: value as VoiceCorrectorId })}
          options={CORRECTORS.map(option => ({ value: option.value, label: t(option.label) }))} />
        {corrector !== 'off' && voice?.corrector && <CorrectorStatus state={voice.corrector} choice={corrector} />}
      </span></div>
    <VoiceHotwordsSetting value={settings.voiceHotwords ?? ''} onSave={voiceHotwords => update({ voiceHotwords }, message => t('没有保存：{message}', { message }))} />
  </>;
});

// What was found, as it is: the graphics backend and card, else why recognition runs on the processor.
function hardwareNote(hardware: VoiceHardwareState | undefined) {
  if (!hardware) return null;
  const backend = BACKENDS[hardware.backend];
  const words = hardware.backend === 'cpu' ? (hardware.fallbackReason ? t(hardware.fallbackReason) : t('未检测到可用显卡，将使用处理器运行'))
    : hardware.gpuName ? t('已检测到显卡加速：{backend}（{gpuName}）', { backend, gpuName: hardware.gpuName }) : t('已检测到显卡加速：{backend}', { backend });
  return <small role="status">{words}</small>;
}

// The recognizer and its download: the default downloads by itself after installation; one chosen later downloads in the background while
// the one in use keeps working.
function VoiceModelRow({ voice, choice, onChoose }: { voice: VoiceState | null; choice: string; onChoose: (id: string) => void }) {
  const chosen = voice?.models?.find(model => model.id === choice) ?? voice?.models?.[0];
  const status = !chosen || !voice ? null : chosen.phase === 'ready' ? <span className="voice-model-status is-ready" role="status">{t('已就绪')}</span>
    : chosen.phase === 'downloading' ? <span className="voice-model-status" role="status">{voice.active && voice.active !== chosen.id
      ? t('下载中 {percent}%，完成前继续使用 {model}', { percent: chosen.percent, model: voice.model }) : t('下载中 {percent}%', { percent: chosen.percent })}</span>
    : <button type="button" className="button secondary small" title={chosen.error ? t(chosen.error) : undefined} onClick={() => void window.agentrix.prepareVoice()}>
      {chosen.phase === 'error' ? t('重试下载') : t('下载模型')}</button>;
  const words = chosen && MODEL_WORDS[chosen.id];
  return <div className="setting-row voice-model-row"><span><Microphone size={19} /><span><b>{t('本地语音输入')}</b>
    <small>{t('按 {key} 或点击输入框旁的麦克风说话，按回车识别并插入输入框，Esc 取消', { key: shortcut('voice') })}</small>
    {words && <small className="voice-setting-note">{t(words.note)}</small>}</span></span>
    {chosen && voice && <span className="voice-model-setting">
      <Select label={t('语音识别模型')} value={chosen.id} onChange={onChoose} options={voice.models.map(model => ({ value: model.id,
        label: `${MODEL_WORDS[model.id] ? t(MODEL_WORDS[model.id].kind) : model.label}${t('（{reason}）', { reason: `${model.label} · ${downloadSize(model.downloadBytes)}` })}` }))} />
      {status}
    </span>}
  </div>;
}

// The chosen correction model, downloaded only when asked: its download with a cancel, ready, or a way to download (again).
function CorrectorStatus({ state, choice }: { state: VoiceCorrectorState; choice: Exclude<VoiceCorrectorId, 'off'> }) {
  const ready = state.models.find(model => model.id === choice)?.ready;
  if (state.phase === 'downloading') return <span className="voice-model-status voice-corrector-status" role="status">
    <progress max={100} value={state.percent ?? undefined} aria-label={t('正在下载纠错模型…')} />
    {state.percent === null ? t('正在下载纠错模型…') : `${t('正在下载纠错模型…')} ${state.percent}%`}
    <button type="button" className="button secondary small" onClick={() => void window.agentrix.cancelVoiceCorrector?.()}>{t('取消下载')}</button>
  </span>;
  if (ready) return <span className="voice-model-status is-ready" role="status">{t('纠错模型已就绪')}</span>;
  if (state.phase === 'unavailable') return state.error ? <span className="voice-model-status" role="status">{t(state.error)}</span> : null;
  return <span className="voice-model-status voice-corrector-status">
    {state.phase === 'error' && state.error && <span role="alert">{t(state.error)}</span>}
    <button type="button" className="button secondary small" onClick={() => void window.agentrix.prepareVoiceCorrector?.(choice)}>{t('下载纠错模型')}</button>
  </span>;
}

// Words the recognizer should favour. Typing stays local and is saved when the box is left, so the caret never jumps.
function VoiceHotwordsSetting({ value, onSave }: { value: string; onSave: (value: string) => void }) {
  const [text, setText] = useState(value);
  // The box follows the setting while it shows it, or shows the words this save sent (the store trims them). Any others are the owner's, not saved yet:
  // an earlier save that ends late, or a save that fails, leaves them in the box.
  const shown = useRef(value), sent = useRef<string | null>(null);
  useEffect(() => {
    const last = shown.current, saved = sent.current?.trim() === value ? sent.current : last;
    shown.current = value; setText(current => current === last || current === saved ? value : current);
  }, [value]);
  return <label className="setting-row">
    <span><BookOpen size={19} /><span><b>{t('自定义热词')}</b>
      <small>{t('用逗号或换行分隔常用词、项目名或英文术语（如 README、bug、SVG），提升高精度模型识别率。')}</small>
    </span></span>
    <textarea className="voice-hotwords" rows={2} maxLength={500} value={text} spellCheck={false}
      onChange={event => setText(event.target.value)} onBlur={() => { if (text !== value) { sent.current = text; onSave(text); } }} />
  </label>;
}
