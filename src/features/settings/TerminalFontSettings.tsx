import { useState } from 'react';
import { Terminal as TerminalIcon } from '@phosphor-icons/react';
import type { Settings } from '../../shared/types';
import { t } from '../../shared/i18n';
import { isMac } from '../../shared/platform';

const fields = [
  { key: 'terminalFontFamily', label: '终端西文字体', hint: '选择已安装的等宽字体；留空沿用原方案', placeholder: 'Cascadia Code', names: ['Cascadia Code', 'Cascadia Mono', 'Consolas', 'JetBrains Mono', 'SF Mono', 'Menlo'] },
  { key: 'terminalCjkFontFamily', label: '终端中文字体', hint: '中文单独选择；未安装时使用后备字体，留空沿用原方案', placeholder: isMac ? 'PingFang SC' : 'Microsoft YaHei UI', names: ['Microsoft YaHei UI', 'Microsoft YaHei', 'Noto Sans SC', 'PingFang SC'] },
] as const;

export function TerminalFontSettings({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  // What is being typed, until the field is left: from then on it shows the saved font, also when the save failed.
  const [draft, setDraft] = useState<{ [key in typeof fields[number]['key']]?: string }>({});
  const save = (key: typeof fields[number]['key'], typed: string) => { const font = typed.trim(); if (font !== settings[key]) update({ [key]: font }); };
  return <>{fields.map(field => <label className="setting-row terminal-font-row" key={field.key}>
    <span><TerminalIcon size={19} /><span><b>{t(field.label)}</b><small>{t(field.hint)}</small></span></span>
    <input aria-label={t(field.label)} list={field.key + '-suggestions'} value={draft[field.key] ?? settings[field.key]} placeholder={field.placeholder} maxLength={80}
      onChange={event => setDraft({ ...draft, [field.key]: event.target.value })}
      onBlur={event => { save(field.key, event.target.value); setDraft({ ...draft, [field.key]: undefined }); }}
      onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing) save(field.key, event.currentTarget.value); }} />
    <datalist id={field.key + '-suggestions'}>{field.names.map(name => <option value={name} key={name} />)}</datalist>
  </label>)}</>;
}
