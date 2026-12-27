import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type RefObject } from 'react';
import { ArrowCounterClockwise, Warning } from '@phosphor-icons/react';
import type { RoleConfig, SeatId, TeamRole, Workspace } from '../../shared/types';
import { t, currentLanguage } from '../../shared/i18n';
import { roleName } from './RoleEditor';
import {
  busyRoles, canAdd, canCopy, copyCount, MAX_COPIES, NO_PICKS, pickedRoles, tickRoles, type Batch, type BusyRoles, type LibraryPicks, type Loss,
  type RolePick,
} from './seats-batch.ts';
import './seats-batch.css';

// The parts of the team dialog that add, pick and remove several roles at once (SeatsBatchModels sets them). SeatsDialog holds the draft; each part here asks for one change of it.

export const listed = (names: string[]) => names.join(currentLanguage() === 'en' ? ', ' : '、');
// A checkbox changes on a click, the Space key's included, which carries the Shift key held with it.
const withShift = (event: ChangeEvent<HTMLInputElement>) => (event.nativeEvent as MouseEvent).shiftKey === true;

type PicksProps = { picks: LibraryPicks; setPicks: (picks: LibraryPicks) => void };

// room: how many of the picked ones the team still takes.
type BarProps = PicksProps & { roles: TeamRole[]; room: (picks: RolePick[]) => number; add: (picks: RolePick[]) => void };
export function LibraryBatchBar({ roles, picks, setPicks, room, add }: BarProps) {
  const picked = pickedRoles(roles, picks), total = picked.reduce((sum, { count }) => sum + count, 0), fits = room(picked), over = fits < total;
  return <div className="seats-batch-bar" role="group" aria-label={t('批量添加角色')} data-library-batch>
    <span role="status">{total ? t('已勾选 {count} 个', { count: picked.length }) : t('勾选角色并填份数，可以一次加完')}</span>
    <span role="status">{over && <span id="seats-batch-over" className="seats-batch-over" data-over-limit><Warning size={16} aria-hidden="true" />
      {t('超过团队上限，这次最多还能加 {count} 个', { count: fits })}</span>}</span>
    <span className="seats-grow" />
    {total > 0 && <button type="button" className="seats-btn" data-clear-picks onClick={() => setPicks(NO_PICKS)}>{t('清空')}</button>}
    <button type="button" className={`seats-btn${total ? ' is-primary' : ''}`} data-add-picked disabled={!total || over}
      aria-describedby={over ? 'seats-batch-over' : undefined}
      onClick={() => { add(picked); setPicks(NO_PICKS); }}>{total ? t('添加 {count} 个角色', { count: total }) : t('添加所选角色')}</button>
  </div>;
}

export function LibraryTick({ role, visible, picks, setPicks }: PicksProps & { role: TeamRole; visible: TeamRole[] }) {
  if (!canAdd(role)) return null;
  return <label className="seats-batch-tick"><input type="checkbox" data-tick-role={role.id} aria-label={t('勾选 {seat}', { seat: roleName(role) })}
    checked={Object.hasOwn(picks.counts, role.id)}
    onChange={event => setPicks(tickRoles(picks, visible.filter(canAdd).map(item => item.id), role.id, withShift(event)))} /></label>;
}

export function LibraryCount({ role, picks, setPicks }: PicksProps & { role: TeamRole }) {
  const text = picks.counts[role.id];
  if (text === undefined || !canCopy(role)) return null;
  const put = (value: string) => setPicks({ ...picks, counts: { ...picks.counts, [role.id]: value } });
  return <label className="seats-batch-count">{t('份数')}<input type="number" min={1} max={MAX_COPIES} step={1} data-count-role={role.id}
    aria-label={t('{seat} 加几份', { seat: roleName(role) })} value={text}
    onChange={event => put(event.target.value)} onBlur={() => put(String(copyCount(text)))} /></label>;
}

// asking: the box open over the selection, to remove the picked members or to set their models.
export type Asking = 'remove' | 'models';
export type TeamSelection = {
  on: boolean; ids: SeatId[]; asking: Asking | null; toggle: () => void; pick: (id: SeatId, shift: boolean) => void;
  all: () => void; clear: () => void; ask: (asking: Asking) => void; cancel: () => void;
};

export function TeamSelectBar({ selection }: { selection: TeamSelection }) {
  const { on, ids, toggle, all, clear, ask } = selection, count = ids.length;
  return <div className={`seats-batch-select${on ? ' is-on' : ''}`} role="group" aria-label={t('批量修改或移除成员')}>
    <button type="button" className="seats-btn is-small" data-team-select aria-pressed={on} onClick={toggle}>{t(on ? '退出选择' : '选择')}</button>
    {on && <>
      <span role="status">{t('已选 {count} 个', { count })}</span>
      <span className="seats-batch-hint">{t('空格选中，Shift 连选，Esc 退出')}</span>
      <span className="seats-grow" />
      <button type="button" className="seats-btn is-small" data-select-all onClick={all}>{t('全选')}</button>
      <button type="button" className="seats-btn is-small" data-select-none onClick={clear}>{t('清空')}</button>
      <button type="button" className="seats-btn is-small" data-batch-models disabled={!count} onClick={() => ask('models')}>{t('设置模型…')}</button>
      <button type="button" className="seats-btn is-small" data-batch-remove disabled={!count} onClick={() => ask('remove')}>
        {count ? t('删除 {count} 个…', { count }) : t('删除所选')}</button>
    </>}
  </div>;
}

// Lies over a member's card while members are selected: the card's own controls rest, so a press only selects.
export function TeamPick({ role, selection }: { role: TeamRole; selection: TeamSelection }) {
  return <label className="seats-batch-cover"><input type="checkbox" data-select-role={role.id} aria-label={t('选择 {seat}', { seat: roleName(role) })}
    checked={selection.ids.includes(role.id)} onChange={event => selection.pick(role.id, withShift(event))} /></label>;
}

// Who works for the project now, told anew while a box is open.
export function useBusyRoles(projectId: string | undefined, ids: SeatId[]) {
  const [busy, setBusy] = useState<BusyRoles>({});
  useEffect(() => {
    const api = window.agentrix;
    if (!projectId || !api?.getState) return;
    let alive = true, pushed = false;
    const take = (workspace: Workspace) => {
      const next = busyRoles(workspace.projects.find(project => project.id === projectId)?.terminals ?? [], ids);
      if (alive) setBusy(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    const off = api.onState?.(workspace => { pushed = true; take(workspace); });
    void api.getState().then(result => { if (!pushed && result.ok) take(result.value); }, () => {});
    return () => { alive = false; off?.(); };
  }, [projectId]);
  return busy;
}

// Escape gives the box up, and Tab goes round inside it.
export const boxKeys = (box: RefObject<HTMLElement | null>, cancel: () => void) => (event: KeyboardEvent) => {
  if (event.key === 'Escape') { event.stopPropagation(); cancel(); return; }
  if (event.key !== 'Tab') return;
  event.stopPropagation();
  const controls = [...box.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]') ?? []], last = controls.length - 1;
  const edge = document.activeElement === controls[event.shiftKey ? 0 : last];
  if (edge) { event.preventDefault(); controls[event.shiftKey ? last : 0].focus(); }
};

type RemoveProps = { roles: TeamRole[]; team: SeatId[]; projectId?: string; cancel: () => void; remove: () => void };

// The one question before several roles go: who is deleted, who only leaves the team, and who still has work in hand.
export function BatchRemove({ roles, team, projectId, cancel, remove }: RemoveProps) {
  const box = useRef<HTMLDivElement>(null), keep = useRef<HTMLButtonElement>(null), busy = useBusyRoles(projectId, team);
  useEffect(() => { keep.current?.focus({ preventScroll: true }); }, []);
  const own = roles.filter(role => role.source === 'custom'), shipped = roles.filter(role => role.source !== 'custom');
  const working = roles.filter(role => busy[role.id]), count = roles.length;
  const both = own.length > 0 && shipped.length > 0, parts = { deleted: own.length, removed: shipped.length };
  return <div className="seats-role-scrim seats-batch-scrim">
    <div ref={box} className="seats-batch-confirm" role="alertdialog" aria-modal="true" aria-labelledby="seats-batch-title" aria-describedby="seats-batch-detail"
      data-batch-confirm onKeyDown={boxKeys(box, cancel)}>
      <h3 id="seats-batch-title">{both ? t('删除 {deleted} 个，移出团队 {removed} 个？', parts)
        : own.length ? t('删除这 {count} 个角色？', { count }) : t('把这 {count} 个角色移出团队？', { count })}</h3>
      <div id="seats-batch-detail" className="seats-role-editor-body">
        {own.length > 0 && <p data-batch-deleted><span>{t('会删除，角色库里也不再保留：')}</span>{listed(own.map(roleName))}</p>}
        {shipped.length > 0 && <p data-batch-stopped><span>{t('会移出团队，仍留在角色库，随时能再加入：')}</span>{listed(shipped.map(roleName))}</p>}
        {working.length > 0 && <div className="seats-banner is-warn" data-batch-busy><Warning size={16} aria-hidden="true" /><span>
          {listed(working.map(role => t(busy[role.id] === 'working' ? '{seat}（正在工作）' : '{seat}（有任务还没交回）', { seat: roleName(role) })))}
          {t('。已经开始的任务会做完并交回总指挥；保存后不能再给这些角色派新任务。')}</span></div>}
        <p>{t('保存前这只是草稿，可以一次撤回。')}</p>
      </div>
      <footer>
        <button ref={keep} type="button" className="seats-btn" data-batch-cancel onClick={cancel}>{t('取消')}</button>
        <button type="button" className="seats-btn is-primary" data-batch-confirmed onClick={remove}>
          {both ? t('删除 {deleted} 个，移出团队 {removed} 个', parts) : own.length ? t('删除 {count} 个角色', { count }) : t('移出 {count} 个角色', { count })}</button>
      </footer>
    </div>
  </div>;
}

const NOTICES = {
  add: '草稿 · 已加入 {count} 个角色：{names}', remove: '草稿 · 已移除 {count} 个角色：{names}', set: '草稿 · 已改 {count} 个角色的模型设置：{names}',
};
// What a change made after the batch is called; a field without a word of its own belongs to the role's text.
const FIELDS: Partial<Record<keyof RoleConfig, string>> = {
  name: '名称', model: '模型设置', effort: '模型设置', fast: '模型设置', ultracode: '模型设置', fresh: '新实例', enabled: '停用',
};
const lossText = ({ name, fields }: Loss) => name + t('（{reason}）', { reason: listed([...new Set(fields.map(field => t(FIELDS[field] ?? '说明和权限')))]) });

// losses: what was changed on the added roles since. Taking them back says so first, and goes on only when told to.
export function BatchNotice({ batch, losses, undo }: { batch: Batch; losses: Loss[]; undo: () => void }) {
  const [asking, setAsking] = useState<Batch | null>(null), given = useRef(false), keep = useRef<HTMLButtonElement>(null), start = useRef<HTMLButtonElement>(null);
  const names = listed(batch.names), values = { count: batch.names.length, names }, asked = asking === batch && losses.length > 0;
  const cancel = () => { given.current = true; setAsking(null); };
  useEffect(() => {
    if (asked) keep.current?.focus({ preventScroll: true }); else if (given.current) start.current?.focus({ preventScroll: true });
    given.current = false;
  }, [asked]);
  if (asked) return <div className="seats-banner is-warn" role="alertdialog" aria-labelledby="seats-undo-losses" data-undo-losses
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); cancel(); } }}><Warning size={16} aria-hidden="true" />
    <span id="seats-undo-losses">{t('撤回会去掉这批加入的角色，之后对它们的单独修改也会丢掉：{changes}', { changes: listed(losses.map(lossText)) })}</span>
    <button ref={keep} type="button" className="seats-btn" data-undo-keep onClick={cancel}>{t('保留')}</button>
    <button type="button" className="seats-btn" data-undo-confirmed onClick={undo}>{t('仍然撤回')}</button>
  </div>;
  return <div className="seats-banner seats-batch-notice" role="status" data-batch-notice>
    <span title={names}>{t(NOTICES[batch.kind], values)}</span>
    <button ref={start} type="button" className="seats-btn" data-batch-undo onClick={() => { if (losses.length) setAsking(batch); else undo(); }}>
      <ArrowCounterClockwise size={16} aria-hidden="true" />{t('撤回这批')}</button>
  </div>;
}
