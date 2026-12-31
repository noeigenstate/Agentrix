import { Fragment, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { CaretRight, Check, Compass, DotsThree, MagnifyingGlass, Plus, User } from '@phosphor-icons/react';
import type { TeamRole } from '../../shared/types';
import { effortWord, fastWord } from '../../shared/fast-mode.ts';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { t } from '../../shared/i18n';
import type { ReorderTarget } from '../workspace/useProjectReorder';
import { agentOfModel, changedSeats, getSlot, RESEARCHER, rowFor, runningFast } from './routing-seats';
import { canCopy, NO_PICKS, type LibraryPicks } from './seats-batch';
import { LibraryAdd, LibraryCount, LibraryTick, TeamPick, TeamSelectBar } from './SeatsBatch';
import { roleDefinition, roleName } from './RoleEditor';
import { ChangedMark, englishName, LeadLock, leadLocked, roleDuty, slotState, StateMark, useRenamed } from './SeatsDetails';
import type { DialogPart } from './SeatsDialog';

// The team dialog's left side: the owner and the lead, the members as a table, or the role library as rows. A pressed member shows in the right column (SeatsDetails).

// A member's row is picked up by its icon, name and duty; its model drags the model instead. Its ⋯ stands beside the card and lifts nothing.
const liftsCard = (target?: Element | null) => !!target && !target.closest('[data-model-drag]');
// The members after the lead, reordered as the project cards are; the list scrolls while a row is held near its edge.
export const ROLE_CARDS: ReorderTarget = {
  slots: ':scope > [data-role-slot]', slotId: slot => slot.dataset.roleSlot!,
  item: target => {
    const card = target.closest<HTMLElement>('[data-role-slot] > .seats-team-card');
    return card && liftsCard(target) && !target.closest('[data-retire-role]') ? { element: card, id: card.dataset.seat! } : null;
  },
  area: container => container.closest<HTMLElement>('.seats-chart') ?? container,
};

function RoleIcon({ id }: { id: string }) {
  const Icon = id === RESEARCHER ? Compass : roleIconOf(id);
  return <span className="seats-role-icon"><Icon size={16} aria-hidden="true" /></span>;
}

// The ⋯ of a member's or a library row. A plain function: both rows draw the same button.
function moreButton({ state: { popup: { menu, openMenu } }, role }: DialogPart & { role: TeamRole }) {
  const id = role.id, more = t('{seat}：角色操作', { seat: roleName(role) });
  return <button type="button" className="seats-btn is-icon" data-role-more={id} aria-haspopup="menu" aria-expanded={menu?.slot === id} title={more} aria-label={more}
    onClick={event => openMenu(id, event.currentTarget)}><DotsThree size={20} weight="bold" aria-hidden="true" /></button>;
}

// The lead's entry on two lines, or a member's row, which also says its duty.
function RoleTile({ state, role, changed }: DialogPart & { role: TeamRole; changed: boolean }) {
  const { info, catalog, label } = state.source, { startDrag, dragged, over } = state.drag, { selection, shown, reorder } = state;
  const id = role.id, lead = role.kind === 'lead', name = roleName(role), seat = getSlot(state.draft.working, id), model = seat?.model;
  const modelName = model ? label(model) : t('未设置');
  const summary = seat ? [effortWord(seat.effort, t), fastWord(runningFast(info, seat), t), seat.ultracode && 'Ultracode'].filter(Boolean).join(' · ') : '';
  const words = [modelName, summary].filter(Boolean).join(' · '), duty = lead ? '' : roleDuty(role), dutyId = duty ? `seats-duty-${id}` : undefined;
  const classes = ['seats-team-card', lead && 'is-lead', over === id && 'is-over', selection.ids.includes(id) && 'is-picked', reorder.drag?.id === id && 'drag-source'];
  return <article className={classes.filter(Boolean).join(' ')} data-seat={id} data-slot={id} aria-label={name} inert={selection.on || undefined}>
    <button type="button" className="seats-tile" data-pick={id} data-ultracode-on={seat?.ultracode || undefined} aria-controls="seats-details"
      aria-pressed={!selection.on && !state.panels.paletteOpen && shown?.id === id} title={words} aria-label={t('{seat}：选择模型（{model}）', { seat: name, model: words })}
      aria-describedby={dutyId}
      onPointerDown={event => { if (model && (lead || !liftsCard(event.target as Element))) startDrag(event, model, id); }}
      onClick={event => { if (!dragged.current || event.detail === 0) state.choose(id, event.detail === 0); }}>
      <RoleIcon id={id} />
      <span className="seats-tile-text">
        <span className="seats-tile-name"><b title={name}>{name}</b>
          {role.source === 'custom' && <span className="seats-tile-own">{t('项目')}</span>}
          {lead && <LeadLock split={state.draft.split} />}
          {changed && <ChangedMark />}
          <StateMark mark={slotState(state, id)} /></span>
        <span className="seats-gem-words" data-model-drag>
          {model && <i className="seats-mk" data-family={rowFor(catalog, model)?.family ?? agentOfModel(model)} aria-hidden="true" />}
          <span className="seats-gem-name">{modelName}</span>{summary && <span className="seats-gem-summary">{summary}</span>}</span>
        {duty && <span className="seats-member-duty" id={dutyId} title={duty}>{duty}</span>}
      </span>
    </button>
    {role.deprecated && role.enabled && <button type="button" className="seats-btn is-small is-filled" data-retire-role={id}
      onClick={() => state.roles.change(role, { enabled: false })}>{t('移出团队')}</button>}
  </article>;
}

// The caption with what starts a change of the team, or the picked members' bar; then why the members rest, and the heads of their columns.
// Each row's own words name its parts, so the heads are for the eye alone.
function TeamHead({ state, count, note }: DialogPart & { count: number; note: string | false }) {
  // The button is gone once the library shows: its tab takes the focus first.
  const openLibrary = () => {
    state.panels.dialog.current?.querySelector<HTMLElement>('[data-routing-tab="library"]')?.focus({ preventScroll: true });
    state.switchTab('library');
  };
  return <div className="seats-team-head">
    <div className="seats-group-head">
      <h4 id="seats-team-group-title" className={state.selection.on ? 'seats-sr-only' : undefined}>{t('团队成员')}<span className="seats-tab-count">{count}</span></h4>
      {state.selection.on ? <TeamSelectBar selection={state.selection} /> : <>
        <span className="seats-grow" />
        {!note && count > 0 && <button type="button" className="seats-btn" data-team-select aria-pressed={false} onClick={state.selection.toggle}>{t('选择')}</button>}
        <button type="button" className="seats-btn" data-add-role onClick={openLibrary}><Plus size={16} aria-hidden="true" />{t('添加角色')}</button>
      </>}
    </div>
    {note && <p className="seats-mode-note" role="status">{t(note)}</p>}
    {count > 0 && <div className="seats-columns" aria-hidden="true"><span>{t('角色')}</span><span>{t('模型')}</span><span>{t('职责')}</span></div>}
  </div>;
}

// The owner, the lead and the conductor switch. Where a project can have two positions the switches stand together and wrap below the leads;
// the same boxes stay while either goes off and on, so the pressed switch keeps the focus. A plain function: it holds no state of its own.
function rosterTop({ state, changed }: DialogPart & { changed: string[] }) {
  const { config, modeTurnedOn, modeWithPositions, switchMode, leads, positionable, split, switchPositions } = state.draft, english = englishName('owner');
  const who = <>
    <div className="seats-owner" data-owner>
      <span className="seats-role-icon"><User size={16} aria-hidden="true" /></span>
      <div className="seats-tile-text"><div className="seats-tile-name"><h3>{t('主人')}</h3>{english && <span className="seats-role-english" lang="en">{english}</span>}</div>
        <p>{t('目标、预算、重大决策、最终授权')}</p></div>
    </div>
    {leads.map(role => <Fragment key={role.id}><CaretRight size={16} aria-hidden="true" /><RoleTile state={state} role={role} changed={changed.includes(role.id)} /></Fragment>)}
  </>;
  const told = modeTurnedOn ? '加了成员，已自动打开' : modeWithPositions ? '已一并打开指挥家模式' : null;
  const note = told && <small className="seats-menu-note" id="seats-mode-turned-on" role="status">{t(told)}</small>;
  const mode = <button type="button" className="seats-switch" data-conductor aria-pressed={!!config.conductor} aria-describedby={told ? 'seats-mode-turned-on' : undefined}
    onClick={switchMode}>
    {t('指挥家模式')}<i aria-hidden="true" /></button>;
  if (!positionable) return <div className="seats-top">{who}{note}{mode}</div>;
  return <div className="seats-top has-switches"><div className="seats-top-who">{who}</div>
    <div className="seats-top-switches">{note}
      <button type="button" className="seats-switch" data-positions role="switch" aria-checked={split} onClick={switchPositions}>{t('两个岗位')}<i aria-hidden="true" /></button>
      {mode}</div>
  </div>;
}

export function TeamRoster({ state }: DialogPart) {
  const { info } = state.source, { enabled, leads, split, wasSplit, working, baseline, config } = state.draft, { drag, order, onPointerDown, onClickCapture } = state.reorder;
  const team = enabled.filter(role => role.id !== info.lead);
  const shown = order ? order.flatMap(id => team.find(role => role.id === id) ?? []) : team;
  const changed = changedSeats([...leads, ...team].map(role => role.id), working, baseline), conductor = !!config.conductor, empty = team.length === 0;
  const modeNote = empty ? '指挥家模式已关闭：总指挥自己完成所有任务。' : '指挥家模式已关闭：总指挥自己完成所有任务，其余角色不可用。';
  // A lifted row leaves its slot: the slot keeps the height it had, or it would shrink under the pointer.
  const pickUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const slot = (event.target as Element).closest<HTMLElement>('[data-role-slot]');
    slot?.style.setProperty('--slot-height', `${slot.offsetHeight}px`);
    onPointerDown(event);
  };
  return <div className="seats-chart" id="seats-team-panel" role="tabpanel" aria-labelledby="seats-team-tab" inert={state.covered || undefined}>
    {rosterTop({ state, changed })}
    {split !== wasSplit && <p className="seats-position-note" role="status">
      {t(split ? state.spoken ? '现在的对话会成为工程经理，手上的工作照常继续；研究员开一个新的对话。' : '研究员和工程经理各开一个新的对话。'
        : '合回一个总指挥：工程经理的对话继续，研究员的对话收进「以前的对话」。')}</p>}
    <section className="seats-team-group" data-team-group aria-labelledby="seats-team-group-title">
      <TeamHead state={state} count={team.length} note={!conductor && modeNote} />
      {empty ? <p className="seats-team-empty" data-team-empty>{t('团队里还没有成员。点「添加角色」从角色库挑选。')}</p>
        : <div className={`seats-team-grid${conductor ? '' : ' is-unavailable'}${drag ? ' is-reordering' : ''}`} aria-disabled={!conductor || undefined}
          inert={!conductor || undefined} onPointerDown={pickUp} onClickCapture={onClickCapture}>
          {shown.map(role => <div key={role.id} className={`seats-team-slot${drag?.id === role.id ? ' drag-placeholder' : ''}`} data-role-slot={role.id}>
            <RoleTile state={state} role={role} changed={changed.includes(role.id)} />
            {state.selection.on ? <TeamPick role={role} selection={state.selection} /> : moreButton({ state, role })}</div>)}
        </div>}
    </section>
  </div>;
}

// What the ⋯ of a member or of a library row offers.
export function RoleActions({ state, role, library }: DialogPart & { role: TeamRole; library?: boolean }) {
  const { team } = state.draft, { edit, spawn, change, remove, move } = state.roles;
  const place = library ? -1 : team.indexOf(role.id), lock = role.locked.includes('enabled'), reasonId = `seats-${role.id}-menu-lock`;
  const run = (action: () => void) => { state.popup.closeMenu(); action(); };
  // A member that leaves takes its details along: the tab holds the focus. A library row stays, with its button.
  const leaves = (action: () => void) => run(() => {
    const panel = state.panels.dialog.current;
    if (!library) (panel?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? panel)?.focus({ preventScroll: true });
    action();
  });
  const item = { type: 'button', className: 'seats-menu-item', role: 'menuitem' } as const;
  return <div className="seats-menu-list">
    <button {...item} data-edit-role={role.id} onClick={() => run(() => edit(role))}>{t('角色设置')}</button>
    <button {...item} data-toggle-role={role.id} aria-disabled={lock || undefined} aria-describedby={lock ? reasonId : undefined}
      onClick={() => { if (!lock) leaves(() => change(role, { enabled: !role.enabled })); }}>{t(role.enabled ? library ? '移出团队' : '停用' : '加入团队')}</button>
    {lock && <span id={reasonId} className="seats-role-reason" data-role-lock="membership">{leadLocked(role.kind === 'lead' && state.draft.split)}</span>}
    {canCopy(role) && <button {...item} data-spawn-same-role={role.id} onClick={() => run(() => spawn(role))}>{t('派遣同角色')}</button>}
    {role.source === 'custom' && <button {...item} data-remove-role={role.id} onClick={() => leaves(() => remove(role))}>{t('删除角色')}</button>}
    {place >= 0 && <>
      <button {...item} data-move-role="-1" disabled={place === 0} onClick={() => run(() => move(role, -1))}>{t('前移')}</button>
      <button {...item} data-move-role="1" disabled={place === team.length - 1} onClick={() => run(() => move(role, 1))}>{t('后移')}</button>
    </>}
  </div>;
}

type PicksProps = { visible: TeamRole[]; picks: LibraryPicks; setPicks: (picks: LibraryPicks) => void };
function LibraryRow({ state, role, visible, picks, setPicks }: DialogPart & PicksProps & { role: TeamRole }) {
  const { edit, change, editor } = state.roles, id = role.id, name = roleName(role), english = englishName(id);
  // The button goes with the press: the row's own ⋯ takes the focus.
  const join = (button?: HTMLElement) => {
    button?.closest('[data-library-role]')?.querySelector<HTMLElement>('[data-role-more]')?.focus({ preventScroll: true });
    change(role, { enabled: true });
  };
  return <li className="seats-library-row" data-library-role={id} data-enabled={role.enabled} data-current={editor?.id === id || undefined}>
    <span className="seats-row-tick"><LibraryTick role={role} visible={visible} picks={picks} setPicks={setPicks} /></span>
    <RoleIcon id={id} />
    <button type="button" className="seats-row-name" data-edit-role={id} title={t('角色设置')} onClick={() => edit(role)}><b>{name}</b>
      {role.source === 'custom' ? <span className="seats-tile-own">{t('项目角色')}</span> : english && <span className="seats-role-english" lang="en">{english}</span>}</button>
    <p>{roleDuty(role)}</p>
    <span className="seats-row-end">{Object.hasOwn(picks.counts, id) && canCopy(role) ? <LibraryCount role={role} picks={picks} setPicks={setPicks} />
      : role.enabled ? <span className="seats-library-joined"><Check size={14} aria-hidden="true" />{t('已加入')}</span>
        : <button type="button" className="seats-btn" data-toggle-role={id} onClick={event => join(event.currentTarget)}>{t('加入团队')}</button>}</span>
    {moreButton({ state, role })}
  </li>;
}

const FILTERS = { '': '所有角色', builtin: '内置角色', library: '专业方向', custom: '自定义', enabled: '已启用' };

export function RoleLibrary({ state }: DialogPart) {
  const { roles, enabled, renamed } = state.draft;
  // The library's own search and filter: a key typed draws the library, not the dialog.
  const [query, setQuery] = useState(''), [filter, setFilter] = useState(''), [picks, setPicks] = useState<LibraryPicks>(NO_PICKS);
  useRenamed(renamed, now => setPicks(({ counts, anchor }) =>
    ({ counts: Object.fromEntries(Object.entries(counts).map(([id, count]) => [now(id), count])), anchor: anchor && now(anchor) })));
  const search = query.trim().toLocaleLowerCase(), customCount = roles.filter(role => role.source === 'custom').length;
  // Every role Agentrix ships is built in, the library's included; only the owner's own roles are not.
  const matches = (role: TeamRole) => !filter || filter === 'enabled' && role.enabled
    || (filter === 'builtin' ? role.source !== 'custom' : role.source === filter);
  const visible = roles.filter(role => matches(role)
    && [roleName(role), role.id, role.duty, role.detail, roleDefinition(role).description].some(value => value.toLocaleLowerCase().includes(search)));
  // Escape lets go of the ticks before it closes the dialog.
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || !Object.keys(picks.counts).length) return;
    event.stopPropagation();
    setPicks(NO_PICKS);
  };
  return <section className="seats-library" id="seats-library-panel" role="tabpanel" aria-labelledby="seats-library-tab" inert={state.covered || undefined} onKeyDown={keys}>
    <div className="seats-library-tools" data-kept={roles.some(role => Object.hasOwn(picks.counts, role.id)) || undefined}>
      <div className="seats-library-filters" role="group" aria-label={t('筛选角色')}>{Object.entries(FILTERS).map(([id, title]) =>
        <button key={id} type="button" className="seats-btn" aria-pressed={filter === id} onClick={() => setFilter(id)}>{t(title)}</button>)}</div>
      <label className="seats-search"><MagnifyingGlass size={16} aria-hidden="true" /><input type="search" aria-label={t('搜索角色')} placeholder={t('搜索角色')}
        value={query} onChange={event => setQuery(event.target.value)} /></label>
      <span className="seats-grow" />
      <LibraryAdd roles={roles} picks={picks} setPicks={setPicks} room={state.roles.room} add={state.roles.addMany}>
        {t('自定义 {custom} · 已启用 {enabled}', { custom: customCount, enabled: enabled.length })}</LibraryAdd>
      <button type="button" className="seats-btn is-filled" data-new-role onClick={() => state.roles.create()}>{t('新建角色')}</button>
    </div>
    <ul className="seats-library-grid">{visible.map(role => <LibraryRow key={role.id} state={state} role={role} visible={visible} picks={picks} setPicks={setPicks} />)}</ul>
    {!visible.length && <p>{t('没有匹配的角色')}</p>}
  </section>;
}
