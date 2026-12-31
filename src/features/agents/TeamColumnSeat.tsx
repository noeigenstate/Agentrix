import type { ReactNode } from 'react';
import { CaretDown, Clock, Hammer, Warning } from '@phosphor-icons/react';
import type { TeamRole } from '../../shared/types';
import { effortWord, fastWord } from '../../shared/fast-mode.ts';
import { offlineWords, type MemberPresence } from '../../shared/member-state.ts';
import { Select, type SelectOption } from '../../shared/Select';
import { t } from '../../shared/i18n';
import { agentShortLabel } from '../../shared/agent-label.ts';
import { agentOfModel, modelRow, refusedEffort, rowFor, runningFast } from './routing-seats';
import { roleName } from './RoleEditor';
import { ChangedMark, choiceLabel, offeredModels, PickerSettings, roleDuty, slotState } from './SeatsDetails';
import type { ColumnState } from './TeamColumn';

// One row of the right column's team: who it is and what it is doing, and the settings it runs with, which unfold under it.

export type SeatWork = { kind: 'working' | 'waiting' | 'bad' | 'offline'; word: string; title?: string };
const OTHER = 'other:';

export const offlineWork = (presence?: MemberPresence | null): SeatWork | null =>
  presence?.state === 'offline' ? { kind: 'offline', word: t('离线'), title: offlineWords(presence, t, true) } : null;

export function WorkMark({ work }: { work: SeatWork | null }) {
  if (!work) return null;
  if (work.kind === 'working') return <span className="activity-routing-hammer" title={work.word}><Hammer size={14} aria-hidden="true" /><span className="seats-sr-only">{work.word}</span></span>;
  return <span className={`team-seat-state is-${work.kind}`} title={work.title ?? work.word}>
    {work.kind === 'offline' ? <Clock size={12} weight="bold" aria-hidden="true" /> : <Warning size={12} aria-hidden="true" />}{work.word}
    {work.title && <span className="seats-sr-only">{work.title}</span>}</span>;
}

export const mark = (family: string) => <i className="seats-mk" data-family={family} aria-hidden="true" />;

// The window's list in one menu: older releases and a name of one's own stay in the window, where 其他模型… (other) leads.
export function modelOptions({ source }: Pick<ColumnState, 'source'>, lead: boolean, selected?: string, other = true): SelectOption[] {
  const { catalog } = source, { groups, unread } = offeredModels(source, lead);
  const rows = groups.flatMap(({ lines }) => lines.flatMap(line => [...(line.latest ? [line.latest] : []), ...line.shown, ...line.older.filter(row => row.model === selected)]));
  const named = (family: string, text: string) => <span className="team-model">{mark(family)}<span>{text}</span></span>;
  return [
    ...(selected && !rows.some(row => row.model === selected)
      ? [{ value: selected, label: named(modelRow(catalog, selected)?.family ?? agentOfModel(selected) ?? 'none', source.label(selected)) }] : []),
    ...rows.map(row => ({ value: row.model, disabled: !row.available, label: named(row.family, choiceLabel(catalog, row.model, true)), description: row.available ? undefined : row.reason })),
    ...unread.map(({ family, notes }) => ({ value: `none:${family}`, disabled: true, label: named(family, agentShortLabel(family)), description: notes.join(t('；')) })),
    ...(other ? [{ value: OTHER, label: t('其他模型…') }] : []),
  ];
}

function SeatEditor({ state, role, busy }: { state: ColumnState; role: TeamRole; busy: boolean }) {
  const { source, draft, edits, roles } = state, id = role.id, lead = role.kind === 'lead', seat = draft.working[id], name = roleName(role);
  const problem = seat && refusedEffort(seat, source.catalog) ? null : slotState({ source, draft }, id);
  const pick = (model: string) => { if (model === OTHER) state.openWindow(id); else edits.assign(id, model); };
  return <div className="team-edit" id={`team-edit-${id}`} role="group" aria-label={t('{seat}的设置', { seat: name })}>
    <div className="team-edit-row"><span aria-hidden="true">{t('模型')}</span>
      <Select value={seat?.model ?? ''} options={modelOptions(state, lead, seat?.model)} onChange={pick} label={t('模型')} className="team-model-select" /></div>
    <PickerSettings key={id} state={{ source, draft, edits }} role={role} />
    {problem && <p className="team-edit-note is-bad"><Warning size={14} aria-hidden="true" /><span>{problem.title}</span></p>}
    {busy && !lead && state.changed(id) && <p className="team-edit-note" role="status">{t('正在工作的角色照常做完手上的任务，新设置从下一次派活起生效。')}</p>}
    <div className="team-edit-acts">
      <button type="button" className="seats-btn is-small" onClick={() => state.openWindow(id)}>{t('角色设置…')}</button>
      {!role.locked.includes('enabled') && !lead && <button type="button" className="seats-btn is-small" data-seat-off={id}
        onClick={() => state.leaves(id, () => roles.change(role, { enabled: false }))}>{t('停用')}</button>}
      {role.source === 'custom' && <button type="button" className="seats-btn is-small" data-seat-remove={id}
        onClick={() => state.leaves(id, () => roles.remove(role))}>{t('删除角色')}</button>}
    </div>
  </div>;
}

type RowProps = { state: ColumnState; role: TeamRole; work: SeatWork | null; open: boolean; gone?: 'off' | 'removed'; show?: (button: HTMLElement) => void; popup?: boolean };
// gone: it leaves the team with the next save, and 撤回 keeps it. show: opens its conversation, or (popup) its window or the stuck dialog; a member not saved yet has none.
export function SeatRow({ state, role, work, open, gone, show, popup }: RowProps) {
  const { source, draft } = state, id = role.id, name = roleName(role), seat = draft.working[id], model = seat?.model;
  const words = seat && [source.label(seat.model), effortWord(seat.effort, t), fastWord(runningFast(source.info, seat), t), seat.ultracode && 'Ultracode'];
  const setting = words?.filter(Boolean).join(' · ') ?? t('未设置');
  const problem = !gone && slotState({ source, draft }, id), title = [name, roleDuty(role)].filter(Boolean).join(' · ');
  const who: ReactNode = <><b>{name}</b>{!gone && state.changed(id) && <ChangedMark />}<WorkMark work={work} /></>;
  return <li className={`team-seat${gone ? ' is-off' : ''}`} data-team-seat={id}>
    <div className="team-seat-row">
      {show ? <button type="button" className="team-seat-who" title={title} aria-haspopup={popup ? 'dialog' : undefined} onClick={event => show(event.currentTarget)}>{who}</button>
        : <span className="team-seat-who" title={title}>{who}</span>}
      {gone ? <><span className="team-seat-gone">{t(gone === 'off' ? '保存后停用' : '保存后删除')}</span>
        <button type="button" className="seats-btn is-small" data-undo-seat={id} onClick={() => state.keeps(id)}>{t('撤回')}</button></>
        : <button type="button" className="team-seat-run" data-edit-seat={id} aria-expanded={open} aria-controls={open ? `team-edit-${id}` : undefined}
          title={problem ? `${setting} · ${problem.title}` : setting} aria-label={t('{seat}：{setting}，更改', { seat: name, setting: problem ? `${setting} · ${problem.short}` : setting })}
          onClick={() => state.unfold(open ? null : id)}>
          {problem ? <Warning className="team-seat-warn" size={12} aria-hidden="true" /> : mark(model ? rowFor(source.catalog, model)?.family ?? agentOfModel(model) ?? 'none' : 'none')}
          <span>{setting}</span><CaretDown size={12} aria-hidden="true" /></button>}
    </div>
    {open && !gone && <SeatEditor state={state} role={role} busy={work?.kind === 'working'} />}
  </li>;
}
