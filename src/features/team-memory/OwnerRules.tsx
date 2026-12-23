// The owner's rules: the red lines every role must follow. Only the owner writes one, edits it as a new version or revokes it.
import { CaretDown, CaretRight, CheckCircle, CircleDashed, Plus, Prohibit } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { relativeTime } from '../../shared/time';
import type { OwnerRule } from '../../shared/team-memory-types';
import { escapeTo, Failure, PathList, ReasonForm, Row } from './MemoryEntryCard';
import { parsePaths, pathsFit, ruleState, type RuleLine } from './team-memory';
import type { TeamMemory } from './useTeamMemory';

const RULE_ICONS: Record<string, typeof CircleDashed> = { active: CheckCircle, proposed: CircleDashed };
const versionWord = (rule: OwnerRule) => t('第 {version} 版', { version: rule.version });

// A new rule, or the next version of one. Esc closes an untouched form; typed words stay until 取消 is pressed.
function RuleForm({ memory, rule }: { memory: TeamMemory; rule?: OwnerRule }) {
  const { form, busy } = memory;
  if (form?.kind !== 'rule') return null;
  const before = rule ? [rule.title, rule.body, (rule.scopePaths ?? []).join('\n')] : ['', '', ''];
  const changed = [form.title, form.body, form.paths].some((value, at) => value !== before[at]), fits = pathsFit(parsePaths(form.paths));
  const cancel = () => memory.closeForm(rule ? `[data-rule="${rule.id}"] [data-action="edit"]` : '[data-new-rule]');
  const id = 'tm-rule-' + (rule?.id ?? 'new');
  return <form className="tm-form" data-form="rule" onKeyDown={escapeTo(!changed && !busy && cancel)} onSubmit={event => { event.preventDefault(); void memory.submit(); }}>
    <label htmlFor={id + '-title'}>{t('规则标题')}</label>
    <input id={id + '-title'} type="text" maxLength={200} autoFocus required value={form.title} disabled={!!busy}
      onChange={event => memory.setForm({ ...form, title: event.target.value })} />
    <label htmlFor={id + '-body'}>{t('规则内容')}</label>
    <textarea id={id + '-body'} rows={4} maxLength={4000} required value={form.body} disabled={!!busy} aria-describedby={id + '-body-hint'}
      onChange={event => memory.setForm({ ...form, body: event.target.value })} />
    <p id={id + '-body-hint'} className="tm-hint">{t('尽量写短：交给角色时，每条规则的内容只保留前 650 个字节（约 200 个汉字）。')}</p>
    <label htmlFor={id + '-paths'}>{t('适用路径（可不填）')}</label>
    <textarea id={id + '-paths'} rows={2} spellCheck={false} value={form.paths} disabled={!!busy} aria-describedby={id + '-paths-hint'} aria-invalid={!fits}
      onChange={event => memory.setForm({ ...form, paths: event.target.value })} />
    <p id={id + '-paths-hint'} className="tm-hint">{t('每行一个路径或通配，例如 src/features/**。留空表示整个项目都适用。')}</p>
    {!fits && <p className="tm-hint" role="alert" data-paths-error>{t('最多 20 个路径，每个不超过 200 个字符。')}</p>}
    {rule && <p className="tm-hint">{t('保存后成为第 {version} 版并立即生效，现在这一版留在历史里。', { version: rule.version + 1 })}</p>}
    <Failure memory={memory} target={rule?.id ?? 'new-rule'} />
    <div className="tm-actions">
      <button type="submit" className="seats-btn" data-submit aria-busy={!!busy}
        disabled={!form.title.trim() || !form.body.trim() || !changed || !fits || !!busy}>{busy ? t('正在保存…') : t(rule ? '保存为新版本' : '保存规则')}</button>
      <button type="button" className="seats-btn" data-cancel disabled={!!busy} onClick={cancel}>{t('取消')}</button>
    </div>
  </form>;
}

function RuleText({ rule }: { rule: OwnerRule }) {
  return <>
    <p className="tm-text" data-rule-body>{rule.body}</p>
    <dl className="tm-fields"><Row label={t('适用范围')} mark="scope">
      {rule.scopePaths?.length ? <PathList paths={rule.scopePaths} /> : <p className="tm-text">{t('整个项目')}</p>}</Row>
      {rule.status === 'revoked' && rule.reason && <Row label={t('撤销原因')} mark="reason"><p className="tm-text">{rule.reason}</p></Row>}</dl>
  </>;
}

function RuleActions({ rule, memory }: { rule: OwnerRule; memory: TeamMemory }) {
  const { form, busy } = memory, at = `[data-rule="${rule.id}"]`;
  if (form?.kind === 'revoke' && form.id === rule.id) {
    return <ReasonForm memory={memory} label={t('撤销原因（必填）')} hint={t('撤销后角色不再读到这条规则，记录留在历史里。要恢复只能重新写一条。')}
      submitWord={t('确认撤销')} busyWord={t('正在撤销…')} returnTo={`${at} [data-action="revoke"]`} />;
  }
  const edit = { kind: 'rule' as const, id: rule.id, title: rule.title, body: rule.body, paths: (rule.scopePaths ?? []).join('\n') };
  return <div className="tm-actions">
    <button type="button" className="seats-btn" data-action="edit" disabled={!!busy} onClick={() => memory.openForm(edit)}>{t('编辑')}</button>
    <button type="button" className="seats-btn" data-action="revoke" disabled={!!busy}
      onClick={() => memory.openForm({ kind: 'revoke', id: rule.id, reason: '' })}>{t('撤销…')}</button>
  </div>;
}

function RuleCard({ line: { current, older }, memory }: { line: RuleLine; memory: TeamMemory }) {
  const live = current.status === 'active' || current.status === 'proposed', Icon = RULE_ICONS[current.status] ?? Prohibit;
  const fold = 'rule-history:' + current.key, open = memory.isOpen(fold, false), Caret = open ? CaretDown : CaretRight;
  if (memory.form?.kind === 'rule' && memory.form.id === current.id) {
    return <article className="tm-card" data-rule={current.id} data-status={current.status}><RuleForm memory={memory} rule={current} /></article>;
  }
  return <article className="tm-card" data-rule={current.id} data-status={current.status}>
    <div className="tm-card-head">
      <h4 className="tm-title">{current.title}</h4>
      <span className="tm-state" data-state-mark><Icon size={16} aria-hidden="true" /><span>{ruleState(current)} · {versionWord(current)}</span></span>
    </div>
    <RuleText rule={current} />
    <p className="tm-meta"><span>{relativeTime(current.confirmedAt ?? current.createdAt, Date.now())}</span></p>
    <Failure memory={memory} target={current.id} />
    {live && <RuleActions rule={current} memory={memory} />}
    {older.length > 0 && <button type="button" className="tm-fold" data-rule-history aria-expanded={open} onClick={() => memory.toggle(fold, false)}>
      <Caret size={14} aria-hidden="true" /><span>{t('更早的版本')}</span><span className="tm-num">{older.length}</span></button>}
    {open && older.map(rule => <div key={rule.id} className="tm-older" data-older={rule.id}>
      <p className="tm-meta"><span>{versionWord(rule)}</span><span>{rule.title}</span><span>{relativeTime(rule.confirmedAt ?? rule.createdAt, Date.now())}</span></p>
      <RuleText rule={rule} />
    </div>)}
  </article>;
}

export function OwnerRules({ memory }: { memory: TeamMemory }) {
  const { ruleLines: { live, ended }, form, busy, rulesError } = memory, creating = form?.kind === 'rule' && form.id === null;
  const open = memory.isOpen('rules-ended', false), Caret = open ? CaretDown : CaretRight;
  return <section className="tm-section" id="tm-rules" data-group="rules" aria-labelledby="tm-rules-title">
    <header className="tm-section-head">
      <h3 id="tm-rules-title" tabIndex={-1}>{t('主人规则')}<span className="tm-num" data-count>{live.length}</span></h3>
      <button type="button" className="seats-btn" data-new-rule disabled={!!busy || creating}
        onClick={() => memory.openForm({ kind: 'rule', id: null, title: '', body: '', paths: '' })}><Plus size={16} aria-hidden="true" />{t('新建规则')}</button>
      <p className="tm-hint">{t('每个角色都必须遵守的红线。只有你能写、修改和撤销。')}</p>
    </header>
    {rulesError && <div className="seats-banner is-bad" role="alert" data-rules-error><Prohibit size={14} aria-hidden="true" />
      <span>{t('没有读到主人规则：{message}', { message: rulesError })}</span></div>}
    {creating && <article className="tm-card" data-rule="new"><RuleForm memory={memory} /></article>}
    {!live.length && !creating && !rulesError && <p className="tm-empty" data-empty="rules">{t('还没有主人规则。你写下的规则会交给每个角色，作为必须遵守的红线。')}</p>}
    {live.map(line => memory.card(line.current.id, () => <RuleCard key={line.current.key} line={line} memory={memory} />))}
    {ended.length > 0 && <button type="button" className="tm-fold" data-rules-ended aria-expanded={open} onClick={() => memory.toggle('rules-ended', false)}>
      <Caret size={14} aria-hidden="true" /><span>{t('已撤销的规则')}</span><span className="tm-num">{ended.length}</span></button>}
    {open && ended.map(line => memory.card(line.current.id, () => <RuleCard key={line.current.key} line={line} memory={memory} />))}
  </section>;
}
