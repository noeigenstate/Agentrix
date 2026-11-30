import { ClipboardText, Copy } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { RoleDefinition } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { parseRoleMarkdown, roleTemplateMarkdown, type ParsedRole, type RoleTemplateMember } from './role-template';
import './role-template.css';

const FIELD_LABELS: Record<ParsedRole['clipped'][number], string> = {
  name: '名称', objective: '唯一目标', upstream: '上游', downstream: '下游', inputs: '只信任的输入', doNot: '严禁事项',
  workflow: '执行步骤', output: '输出契约', tools: '工具权限', doneWhen: '完工标准', escalateWhen: '必须上报的情况',
};
const PASTE_LIMIT = 100_000;

type Props = {
  onFill: (role: { definition: Partial<RoleDefinition>; name?: string }) => void;
  example?: { name?: string; definition?: Partial<RoleDefinition> };
  members?: RoleTemplateMember[];
};

// "Copy template" hands the owner a Markdown form for any AI; "Paste role" reads the AI's reply back as plain text
// and passes what it recognised to the editor, which still validates on save.
export function RoleTemplateBar({ onFill, example, members }: Props) {
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle');
  const [pasting, setPasting] = useState(false);
  const [text, setText] = useState('');
  const [report, setReport] = useState<Pick<ParsedRole, 'missing' | 'clipped'> | 'empty' | null>(null);
  useEffect(() => {
    if (copied === 'idle') return;
    const timer = setTimeout(() => setCopied('idle'), 2400);
    return () => clearTimeout(timer);
  }, [copied]);

  // Written through main like every other copy button in the app; the owner's click is the only way here.
  const copyTemplate = () => {
    const copy = window.agentrix?.copy;
    if (!copy) { setCopied('failed'); return; }
    copy(roleTemplateMarkdown(currentLanguage(), example, members)).then(result => setCopied(result.ok ? 'done' : 'failed'), () => setCopied('failed'));
  };
  const fill = () => {
    const { definition, name, missing, clipped } = parseRoleMarkdown(text);
    if (!name && !Object.keys(definition).length) { setReport('empty'); return; }
    onFill(name ? { definition, name } : { definition });
    setReport({ missing, clipped });
    setPasting(false);
    setText('');
  };

  return <div className="role-template">
    <div className="role-template-actions">
      <button type="button" className="seats-btn is-small" data-role-template="copy" onClick={copyTemplate}>
        <Copy size={14} aria-hidden="true" />{t(copied === 'done' ? '已复制' : '复制模板')}
      </button>
      <button type="button" className="seats-btn is-small" data-role-template="paste" aria-expanded={pasting}
        onClick={() => { setPasting(!pasting); setReport(null); }}>
        <ClipboardText size={14} aria-hidden="true" />{t('粘贴角色')}
      </button>
      <span className="role-template-hint" role="status">
        {copied === 'failed' ? t('复制失败，请重试。') : t('把模板交给任何 AI，让它写好角色，再把回答粘贴回来。')}
      </span>
    </div>
    {pasting && <div className="role-template-paste">
      <textarea value={text} maxLength={PASTE_LIMIT} rows={8} spellCheck={false} aria-label={t('AI 写好的角色')}
        placeholder={t('在这里粘贴 AI 写好的角色 Markdown')} onChange={event => { setText(event.target.value); setReport(null); }} />
      <div className="role-template-actions">
        <button type="button" className="seats-btn is-small" onClick={() => { setPasting(false); setText(''); setReport(null); }}>{t('取消')}</button>
        <button type="button" className="seats-btn is-small is-primary" data-role-template="fill" disabled={!text.trim()} onClick={fill}>{t('填入')}</button>
      </div>
    </div>}
    {report && <RoleTemplateReport report={report} />}
  </div>;
}

function RoleTemplateReport({ report }: { report: Pick<ParsedRole, 'missing' | 'clipped'> | 'empty' }) {
  if (report === 'empty') return <p className="role-template-report is-bad" role="alert">{t('没有识别到角色内容，请粘贴按模板写出的整段 Markdown。')}</p>;
  const lines = [
    ...report.missing.map(field => t('{field}：没有识别到，请手动填写', { field: t(FIELD_LABELS[field]) })),
    ...report.clipped.map(field => t('{field}：超出长度上限，已截短', { field: t(FIELD_LABELS[field]) })),
  ];
  return <div className="role-template-report" role="status" data-role-template="report">
    <p>{t('已填入表单，保存前还可以修改。')}</p>
    {lines.length > 0 && <ul>{lines.map(line => <li key={line}>{line}</li>)}</ul>}
  </div>;
}
