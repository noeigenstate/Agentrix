// The 团队记忆 tab of the routing dialog: what the team knows first, with a search over it, then the owner's rules, with what was
// dropped or replaced folded away at the end. It stays mounted while another tab shows, so the tab can say how much it holds; it
// draws nothing then.
import { ArrowsClockwise, CaretDown, CaretRight, CheckCircle, MagnifyingGlass, Prohibit } from '@phosphor-icons/react';
import { useEffect } from 'react';
import { t } from '../../shared/i18n';
import type { MemoryEntry } from '../../shared/team-memory-types';
import { escapeTo, MemoryEntryCard, type SeatName } from './MemoryEntryCard';
import { OwnerRules } from './OwnerRules';
import { KINDS, kindWord, searchEntries } from './team-memory';
import { PART, useTeamMemory, type TeamMemory } from './useTeamMemory';
import './team-memory.css';

type Part = { memory: TeamMemory; seatName: SeatName };
const count = (items: MemoryEntry[], kind: string) => items.filter(entry => entry.kind === kind).length;

// A group's cards, a part at a time: a long list never holds up the page.
function Cards({ memory, seatName, group, entries }: Part & { group: string; entries: MemoryEntry[] }) {
  const limit = memory.limitOf(group), rest = entries.length - limit;
  return <>
    {entries.slice(0, limit).map(entry => memory.entryCard(entry, !!entry.flags?.length, () =>
      <MemoryEntryCard key={entry.id} entry={entry} memory={memory} seatName={seatName} byDefault={!!entry.flags?.length} />))}
    {rest > 0 && <div className="tm-actions"><button type="button" className="seats-btn" data-show-more={group} onClick={() => memory.showMore(group, entries[limit].id)}>
      {t('再显示 {count} 条', { count: Math.min(rest, PART) })}</button><span className="tm-hint">{t('还有 {count} 条没有显示。', { count: rest })}</span></div>}
  </>;
}

// Esc empties the field first; an empty one leaves the key to the dialog.
function Search({ memory, found }: { memory: TeamMemory; found: number }) {
  const { query, setQuery } = memory;
  return <div className="tm-filters tm-find">
    <label className="seats-search"><MagnifyingGlass size={16} aria-hidden="true" /><input type="search" data-memory-search spellCheck={false}
      aria-label={t('搜索团队记忆')} placeholder={t('搜索标题、内容或路径')} value={query} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => { if (query) escapeTo(() => setQuery(''))(event); }} /></label>
    <span className="tm-hint" role="status" data-found>{query.trim() && t('找到 {count} 条', { count: found })}</span>
  </div>;
}

function Live({ memory, seatName }: Part) {
  const { drafts } = memory, { live } = memory.groups, flagged = live.filter(entry => entry.flags?.length).length, found = searchEntries(live, memory.query);
  const kinds = [...new Set([...KINDS, ...live.map(entry => entry.kind)])].filter(kind => count(live, kind) > 0);
  const kind = kinds.includes(memory.kind) ? memory.kind : '', shown = kind ? found.filter(entry => entry.kind === kind) : found;
  return <section className="tm-section" id="tm-live" data-group="live" aria-labelledby="tm-live-title">
    <header className="tm-section-head">
      <h3 id="tm-live-title" tabIndex={-1}>{t('团队知道的事')}<span className="tm-num" data-count>{live.length}</span></h3>
      <p className="tm-hint">{t('成员开工时会读到其中相关的几条。钉住的条目不会被自动替换或丢弃。')}</p>
      {drafts > 0 && <p className="tm-hint" data-new-notes>{t('总指挥会整理 {count} 条新记录。', { count: drafts })}</p>}
    </header>
    {flagged > 0 && <p className="tm-hint" data-flagged>{t('其中 {count} 条带有提醒，排在最前。', { count: flagged })}</p>}
    {live.length > 0 && <Search memory={memory} found={shown.length} />}
    {kinds.length > 1 && <div className="tm-filters" role="group" aria-label={t('按类型筛选')}>
      <button type="button" className="seats-btn is-small" data-kind-filter="" aria-pressed={!kind} onClick={() => memory.setKind('')}>
        {t('全部')}<span className="tm-num">{found.length}</span></button>
      {kinds.map(item => <button key={item} type="button" className="seats-btn is-small" data-kind-filter={item} aria-pressed={kind === item}
        onClick={() => memory.setKind(item)}>{kindWord(item)}<span className="tm-num">{count(found, item)}</span></button>)}
    </div>}
    {!live.length && <p className="tm-empty" data-empty="live">{t('团队还没有记下什么。成员在工作中学到的事，经总指挥整理后会出现在这里。')}</p>}
    {live.length > 0 && !shown.length && <p className="tm-empty" data-empty="search">{t('没有匹配的条目。换个词，或看看其他类型。')}</p>}
    <Cards memory={memory} seatName={seatName} group="live" entries={shown} />
  </section>;
}

function Dropped({ memory, seatName }: Part) {
  const { dropped } = memory.groups, open = memory.isOpen('dropped', false), Caret = open ? CaretDown : CaretRight;
  return <section className="tm-section" id="tm-dropped" data-group="dropped" aria-labelledby="tm-dropped-title">
    <h3 id="tm-dropped-title"><button type="button" className="tm-fold" data-dropped-toggle aria-expanded={open} onClick={() => memory.toggle('dropped', false)}>
      <Caret size={12} aria-hidden="true" /><span>{t('已丢弃')}</span><span className="tm-num" data-count>{dropped.length}</span></button></h3>
    {open && !dropped.length && <p className="tm-empty" data-empty="dropped">{t('没有丢弃或被取代的条目。')}</p>}
    {open && <Cards memory={memory} seatName={seatName} group="dropped" entries={dropped} />}
  </section>;
}

// The groups by name and size; a press brings one to the top and puts the focus on its heading.
function GroupNav({ memory }: { memory: TeamMemory }) {
  const { groups, ruleLines, loading, root } = memory;
  const jump = (id: string) => {
    if (id === 'tm-dropped' && !memory.isOpen('dropped', false)) memory.toggle('dropped', false);
    const section = root.current?.querySelector<HTMLElement>('#' + id);
    section?.scrollIntoView({ block: 'start' });
    section?.querySelector<HTMLElement>('h3[tabindex], h3 button')?.focus({ preventScroll: true });
  };
  const items = [['tm-live', t('团队知道的事'), groups.live.length], ['tm-rules', t('主人规则'), ruleLines.live.length], ['tm-dropped', t('已丢弃'), groups.dropped.length]] as const;
  return <nav className="tm-nav" aria-label={t('团队记忆分组')}>
    {items.map(([id, word, total]) => <button key={id} type="button" className="seats-btn is-small" data-jump={id} onClick={() => jump(id)}>
      {word}<span className="tm-num">{total}</span></button>)}
    <span className="seats-grow" />
    <button type="button" className="seats-btn is-small" data-memory-refresh disabled={loading} aria-busy={loading} onClick={() => { void memory.reload(); }}>
      <ArrowsClockwise size={16} aria-hidden="true" />{t(loading ? '正在读取…' : '刷新')}</button>
  </nav>;
}

// What the last action did, with the way back right beside it when an entry was dropped.
function Notice({ memory: { notice, busy, restore } }: { memory: TeamMemory }) {
  const undo = notice?.undo;
  return <p className="seats-notice" role="status" aria-live="polite" tabIndex={-1} data-memory-notice data-kind="ok">
    {notice && <CheckCircle size={16} aria-hidden="true" />}{notice?.text}
    {undo && <button type="button" className="seats-btn is-small" data-undo disabled={!!busy} onClick={() => { void restore(undo); }}>{t('撤销')}</button>}</p>;
}

function Lists({ memory, seatName }: Part) {
  const { entriesError, hasMore, entries } = memory;
  return <>
    {entriesError && <div className="seats-banner is-bad" role="alert" data-entries-error><Prohibit size={16} aria-hidden="true" />
      <span>{t('没有读到团队记忆：{message}', { message: entriesError })}</span></div>}
    {!entriesError && <Live memory={memory} seatName={seatName} />}
    <OwnerRules memory={memory} />
    {!entriesError && <Dropped memory={memory} seatName={seatName} />}
    {hasMore && <p className="tm-hint" data-more>{t('只列出了最新的 {count} 条，更早的没有显示。', { count: entries.length })}</p>}
  </>;
}

export function TeamMemoryTab({ projectId, shown, conductor, seatName, onCount, onUnsaved }: {
  projectId: string; shown: boolean; conductor: boolean; seatName: SeatName; onCount: (count: number) => void; onUnsaved?: (unsaved: boolean) => void;
}) {
  const memory = useTeamMemory(projectId, shown, seatName), { groups, ruleLines, ready, unavailable, unsaved } = memory;
  const total = groups.live.length + ruleLines.live.length;
  useEffect(() => { if (ready && !unavailable) onCount(total); }, [ready, unavailable, total]);
  // The dialog asks before it closes over words typed here; a panel that goes holds none.
  useEffect(() => { onUnsaved?.(unsaved); return () => onUnsaved?.(false); }, [unsaved]);
  if (!shown) return null;
  const blocked = unavailable ? <p className="tm-empty" data-unavailable>{unavailable}</p>
    : !ready ? <p className="tm-empty" role="status" data-loading>{t('正在读取团队记忆…')}</p> : null;
  return <section ref={memory.root} className="tm-panel" id="seats-memory-panel" role="tabpanel" aria-labelledby="seats-memory-tab">
    <div className="tm-column">{blocked ?? <>
      <p className="tm-lead">{t('成员在工作中学到、由总指挥整理留下的内容。这里没有需要你处理的事。')}</p>
      {!conductor && <p className="tm-lead" data-mode-note>{t('指挥家模式已关闭：这些记忆仍然保留，但角色只在指挥家模式下读取和提出它们。')}</p>}
      <GroupNav memory={memory} />
      <Notice memory={memory} />
      <Lists memory={memory} seatName={seatName} />
    </>}</div>
  </section>;
}
