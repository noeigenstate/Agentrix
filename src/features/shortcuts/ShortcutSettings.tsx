import { useEffect, useState } from 'react';
import { DEFAULT_SHORTCUTS, EDITOR_KEYS, SHORTCUT_ACTIONS, shortcutFromEvent, shortcutLabel, TERMINAL_KEYS, type ShortcutAction } from './shortcuts';
import { t } from '../../shared/i18n';
import type { Settings } from '../../shared/types';

const terminalUse = (value: string) => Object.hasOwn(TERMINAL_KEYS, value) ? `${t('终端')} · ${t(TERMINAL_KEYS[value])}` : '';

// Every app action with its key. Click a key, then press the new combination; Esc cancels.
// Only changed keys are saved, so a later release can improve a default the user never touched.
export function ShortcutSettings({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [message, setMessage] = useState('');
  const keys = { ...DEFAULT_SHORTCUTS, ...settings.shortcuts };
  useEffect(() => {
    if (!recording) return;
    const record = (event: KeyboardEvent) => {
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Escape') { setRecording(null); setMessage(''); return; }
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return;
      const value = shortcutFromEvent(event);
      if (!value) { setMessage(t('请按包含 Ctrl 或 Alt 的组合键，或 F1–F12。')); return; }
      const owner = SHORTCUT_ACTIONS.find(action => action.id !== recording && keys[action.id] === value);
      const use = owner ? t(owner.label) : Object.hasOwn(EDITOR_KEYS, value) ? `${t('文件编辑器')} · ${t(EDITOR_KEYS[value])}` : terminalUse(value);
      if (use) { setMessage(t('{key} 已用于「{action}」', { key: shortcutLabel(value), action: use })); return; }
      const next = { ...settings.shortcuts, [recording]: value };
      if (value === DEFAULT_SHORTCUTS[recording]) delete next[recording];
      update({ shortcuts: next }); setRecording(null); setMessage('');
    };
    window.addEventListener('keydown', record, true);
    return () => window.removeEventListener('keydown', record, true);
  }, [recording, settings.shortcuts]);
  // Main lets every key through while recording (Ctrl+Shift+C included), and edits as usual again once it ends or the settings close.
  useEffect(() => {
    if (!recording) return;
    window.agentrix.shortcutRecording(true);
    return () => window.agentrix.shortcutRecording(false);
  }, [recording]);
  // Saved before these keys were refused: it keeps working, and the page says what it takes from a terminal.
  const clashes = SHORTCUT_ACTIONS.filter(action => terminalUse(keys[action.id]));
  const clashId = (id: ShortcutAction) => `shortcut-clash-${id}`;
  // Never disabled: pressed, it would drop the focus.
  const changed = Object.keys(settings.shortcuts).length > 0;
  const restore = () => { setRecording(null); setMessage(''); if (changed) update({ shortcuts: {} }); };
  return <section className="settings-section" id="settings-shortcuts" aria-label={t('键盘快捷键')}><div className="shortcut-settings">
    <div className="update-heading"><span className="shortcut-note">{t('点击按键后按下新的组合；Esc 取消。')}</span>
      <button type="button" className="text-button" aria-disabled={!changed || undefined} onClick={restore}>{t('恢复默认')}</button></div>
    <div className="shortcut-list">{SHORTCUT_ACTIONS.map(action => <div className="shortcut-row" key={action.id}>
      <span>{t(action.label)}</span>
      <button type="button" className={`shortcut-key ${recording === action.id ? 'is-recording' : ''}`} aria-label={t('{action}的快捷键', { action: t(action.label) })} aria-pressed={recording === action.id}
        aria-describedby={clashes.includes(action) ? clashId(action.id) : undefined}
        onClick={() => { setRecording(recording === action.id ? null : action.id); setMessage(''); }}>{recording === action.id ? t('按下新的组合键…') : shortcutLabel(keys[action.id])}</button>
    </div>)}</div>
    {message && <p className="form-error" role="alert">{message}</p>}
    {clashes.map(action => <p className="form-error" id={clashId(action.id)} key={action.id}>
      {t('「{action}」的 {key} 与「{use}」冲突，目前仍有效，建议换一个。', { action: t(action.label), key: shortcutLabel(keys[action.id]), use: terminalUse(keys[action.id]) })}</p>)}
    <p className="shortcut-note">{t('在文本框和编辑器里，Ctrl+A、Ctrl+C 等编辑键保持原有作用；有文字时 Ctrl+Shift+方向键按词选择，空的文本框里用来切换项目。')}</p>
  </div></section>;
}
