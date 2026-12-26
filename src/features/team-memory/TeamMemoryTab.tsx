// The 团队记忆 tab of the routing dialog: what waits for the owner first, then the owner's rules, then what the team follows,
// with what was invalidated or replaced folded away at the end. It stays mounted while another tab shows, so the tab can say
// how much it holds; it draws nothing then.
import { ArrowsClockwise, CaretDown, CaretRight, CheckCircle, Prohibit } from '@phosphor-icons/react';
import { useEffect } from 'react';
import { t } from '../../shared/i18n';
import type { MemoryEntry } from '../../shared/team-memory-types';
import { MemoryEntryCard, type SeatName } from './MemoryEntryCard';
import { OwnerRules } from './OwnerRules';
import { KINDS, kindWord } from './team-memory';
import { useTeamMemory, type TeamMemory } from './useTeamMemory';
import './team-memory.css';

type Part = { memory: TeamMemory; seatName: SeatName };
const count = (items: MemoryEntry[], kind: string) => items.filter(entry => entry.kind === kind).length;

function SectionHead({ id, title, total, hint }: { id: string; title: string; total: number; hint: string }) {
  return <header className="tm-section-head">
    <h3 id={id + '-title'} tabIndex={-1}>{title}<span className="tm-num" data-count>{total}</span></h3>
    <p className="tm-hint">{hint}</p>
  </header>;
}

function Waiting({ memory, seatName }: Part) {
  const { waiting, drafts } = memory.groups;
  return <section className="tm-section" id="tm-waiting" data-group="waiting" aria-labelledby="tm-waiting-title">
    <SectionHead id="tm-waiting" title={t('待你确认')} total={drafts}
      hint={t('角色和总指挥提出的草稿。角色读到时会标明「待核实」；你确认后，它才成为全队遵守的事实。')} />
    {!drafts && <p className="tm-empty" data-empty="waiting">{t('没有等你确认的条目。角色或总指挥提出新的记忆后，会先出现在这里。')}</p>}
    {waiting.map(group => <div key={group.task ?? ''} className="tm-task" data-task={group.task ?? ''}>
      <h4 title={group.task ?? undefined}>{group.task === null ? t('不属于任何任务') : group.title ?? t('任务 {id}', { id: group.task.slice(0, 8) })}
        <span className="tm-num">{group.entries.length}</span></h4>
      {group.task === null && <p className="tm-hint">{t('没有检查或审查会替你核实这些，只有你能确认。')}</p>}
      {group.entries.map(entry => memory.entryCard(entry, true, () => <MemoryEntryCard key={entry.id} entry={entry} memory={memory} seatName={seatName} byDefault />))}
    </div>)}
  </section>;
}

function Live({ memory, seatName }: Part) {
  const { live } = memory.groups, flagged = live.filter(entry => entry.flags?.length).length;
  const kinds = [...new Set([...KINDS, ...live.map(entry => entry.kind)])].filter(kind => count(live, kind) > 0);
  const kind = kinds.includes(memory.kind) ? memory.kind : '', shown = kind ? live.filter(entry => entry.kind === kind) : live;
  return <section className="tm-section" id="tm-live" data-group="live" aria-labelledby="tm-live-title">
    <SectionHead id="tm-live" title={t('已核实')} total={live.length} hint={t('全队遵守的事实。钉住的条目不会被自动替换或丢弃。')} />
    {flagged > 0 && <p className="tm-hint" data-flagged>{t('其中 {count} 条带有提醒，排在最前。', { count: flagged })}</p>}
    {kinds.length > 1 && <div className="tm-filters" role="group" aria-label={t('按类型筛选')}>
      <button type="button" className="seats-btn is-small" data-kind-filter="" aria-pressed={!kind} onClick={() => memory.setKind('')}>
        {t('全部')}<span className="tm-num">{live.length}</span></button>
      {kinds.map(item => <button key={item} type="button" className="seats-btn is-small" data-kind-filter={item} aria-pressed={kind === item}
        onClick={() => memory.setKind(item)}>{kindWord(item)}<span className="tm-num">{count(live, item)}</span></button>)}
    </div>}
    {!live.length && <p className="tm-empty" data-empty="live">{t('还没有已核实的记忆。草稿通过检查、异构审查或由你确认后，会出现在这里。')}</p>}
    {shown.map(entry => memory.entryCard(entry, !!entry.flags?.length, () =>
      <MemoryEntryCard key={entry.id} entry={entry} memory={memory} seatName={seatName} byDefault={!!entry.flags?.length} />))}
  </section>;
}

function History({ memory, seatName }: Part) {
  const { history } = memory.groups, open = memory.isOpen('history', false), Caret = open ? CaretDown : CaretRight;
  return <section className="tm-section" id="tm-history" data-group="history" aria-labelledby="tm-history-title">
    <h3 id="tm-history-title"><button type="button" className="tm-fold" data-history-toggle aria-expanded={open} onClick={() => memory.toggle('history', false)}>
      <Caret size={12} aria-hidden="true" /><span>{t('历史')}</span><span className="tm-num" data-count>{history.length}</span></button></h3>
    {open && !history.length && <p className="tm-empty" data-empty="history">{t('没有作废或被新版本取代的条目。')}</p>}
    {open && history.map(entry => memory.entryCard(entry, false, () =>
      <MemoryEntryCard key={entry.id} entry={entry} memory={memory} seatName={seatName} byDefault={false} />))}
  </section>;
}

// The groups by name and size; a press brings one to the top and puts the focus on its heading.
function GroupNav({ memory }: { memory: TeamMemory }) {
  const { groups, ruleLines, loading, root } = memory;
  const jump = (id: string) => {
    if (id === 'tm-history' && !memory.isOpen('history', false)) memory.toggle('history', false);
    const section = root.current?.querySelector<HTMLElement>('#' + id);
    section?.scrollIntoView({ block: 'start' });
    section?.querySelector<HTMLElement>('h3[tabindex], h3 button')?.focus({ preventScroll: true });
  };
  const items = [['tm-waiting', t('待你确认'), groups.drafts], ['tm-rules', t('主人规则'), ruleLines.live.length],
    ['tm-live', t('已核实'), groups.live.length], ['tm-history', t('历史'), groups.history.length]] as const;
  return <nav className="tm-nav" aria-label={t('团队记忆分组')}>
    {items.map(([id, word, total]) => <button key={id} type="button" className="seats-btn is-small" data-jump={id} onClick={() => jump(id)}>
      {word}<span className="tm-num">{total}</span></button>)}
    <span className="seats-grow" />
    <button type="button" className="seats-btn is-small" data-memory-refresh disabled={loading} aria-busy={loading} onClick={() => { void memory.reload(); }}>
      <ArrowsClockwise size={16} aria-hidden="true" />{t(loading ? '正在读取…' : '刷新')}</button>
  </nav>;
}

function Lists({ memory, seatName }: Part) {
  const { entriesError, hasMore, entries } = memory;
  return <>
    {entriesError && <div className="seats-banner is-bad" role="alert" data-entries-error><Prohibit size={16} aria-hidden="true" />
      <span>{t('没有读到团队记忆：{message}', { message: entriesError })}</span></div>}
    {!entriesError && <Waiting memory={memory} seatName={seatName} />}
    <OwnerRules memory={memory} />
    {!entriesError && <Live memory={memory} seatName={seatName} />}
    {!entriesError && <History memory={memory} seatName={seatName} />}
    {hasMore && <p className="tm-hint" data-more>{t('只列出了最新的 {count} 条，更早的没有显示。', { count: entries.length })}</p>}
  </>;
}

export function TeamMemoryTab({ projectId, shown, conductor, seatName, onCount, onUnsaved }: {
  projectId: string; shown: boolean; conductor: boolean; seatName: SeatName; onCount: (count: number) => void; onUnsaved?: (unsaved: boolean) => void;
}) {
  const memory = useTeamMemory(projectId, shown, seatName), { groups, ruleLines, ready, unavailable, notice, unsaved } = memory;
  const total = groups.drafts + groups.live.length + ruleLines.live.length;
  useEffect(() => { if (ready && !unavailable) onCount(total); }, [ready, unavailable, total]);
  // The dialog asks before it closes over words typed here; a panel that goes holds none.
  useEffect(() => { onUnsaved?.(unsaved); return () => onUnsaved?.(false); }, [unsaved]);
  if (!shown) return null;
  const blocked = unavailable ? <p className="tm-empty" data-unavailable>{unavailable}</p>
    : !ready ? <p className="tm-empty" role="status" data-loading>{t('正在读取团队记忆…')}</p> : null;
  return <section ref={memory.root} className="tm-panel" id="seats-memory-panel" role="tabpanel" aria-labelledby="seats-memory-tab">
    <div className="tm-column">{blocked ?? <>
      <p className="tm-lead">{t('角色和总指挥只能提出待核实的条目；通过检查、另一家模型的审查，或由你确认之后，才成为全队遵守的事实。')}</p>
      {!conductor && <p className="tm-lead" data-mode-note>{t('指挥家模式已关闭：这些记忆仍然保留，但角色只在指挥家模式下读取和提出它们。')}</p>}
      <GroupNav memory={memory} />
      <p className="seats-notice" role="status" aria-live="polite" tabIndex={-1} data-memory-notice data-kind="ok">
        {notice && <CheckCircle size={16} aria-hidden="true" />}{notice}</p>
      <Lists memory={memory} seatName={seatName} />
    </>}</div>
  </section>;
}
