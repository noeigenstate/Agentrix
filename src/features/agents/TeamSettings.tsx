import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Check, Plus, Warning, X } from '@phosphor-icons/react';
import { SEAT_OF } from '../../../electron/shared/positions.mjs';
import type { DiscussionSetting, SeatId, SeatsInfo, TeamRole } from '../../shared/types';
import { cliNames } from '../../shared/cli-names';
import { IconButton } from '../../shared/IconButton';
import { t } from '../../shared/i18n';
import { openSeats } from '../../shared/routing-command.ts';
import { Select, type SelectOption } from '../../shared/Select';
import { DISCUSSION, withDiscussion } from './discussion-setting.ts';
import { cleanDraft, draftRoles, RESEARCHER, sameRoleConfig } from './routing-seats';
import { roleColon, roleName } from './RoleEditor';
import { routingError } from './RoutingReview';
import { canCopy } from './seats-batch';
import { LeadStop } from './SeatsBatchModels';
import { followUnsaved, windowOpen } from './seats-draft.ts';
import { roleDuty, useRenamed } from './SeatsDetails';
import { changedText, choiceActions, PaneSwitches, routingNames, useCatalog, useDraft, usePaneSwitches, useRoleActions } from './SeatsDialog';
import { SettingsUsage } from './SettingsUsage';
import { openTeamTab } from './team-column.ts';
import { SeatRow } from './TeamColumnSeat';
import { DiscussionRow } from './TeamDiscussion';

// The settings beside the right column: the usage, and the project's team set in place. They edit the draft the team window edits (seats-draft.ts) by the window's
// own rules and save as the window does; while a window is open they only show that draft. What is not saved stays as they close.

// busy: the seats at work now, whose new settings wait for their next task.
// end: where the notices and the save bar stand, under what scrolls.
type TeamProps = { projectId: string; onError: (message: string) => void; busy: readonly SeatId[]; end?: HTMLElement | null };
type BodyProps = TeamProps & { info: SeatsInfo };
const nothing = () => {};

// Whether the shared draft is the window's now, and after it closed until what it saved is read here.
function useResting(loadInfo: () => Promise<unknown>) {
  const shown = useSyncExternalStore(followUnsaved, windowOpen, windowOpen), [behind, setBehind] = useState(false);
  useEffect(() => {
    if (shown) { setBehind(true); return; }
    if (!behind) return;
    let live = true;
    void loadInfo().then(() => { if (live) setBehind(false); });
    return () => { live = false; };
  }, [shown, behind]);
  return shown || behind;
}

function useSettingsState({ projectId, onError, info: given }: BodyProps, box: { current: HTMLElement | null }) {
  const props = { info: given, projectId, onError, onClose: nothing, listsLater: true }, read = useCatalog(props);
  // With one lead too they edit the project's one draft, which stays as they close: useDraft gives it to a team with two positions, and reads this answer for nothing else.
  const draft = useDraft(read, { ...props, info: given.positions ? given : { ...given, positions: SEAT_OF }, resting: useResting(read.loadInfo) });
  const source = { ...read, ...routingNames(read, draft) };
  // The row shows what changed: of the window's words on a change only what the new model did not take is said.
  const quiet: typeof source = { ...source, setNotice: next => source.setNotice(typeof next === 'function' || !next || next.kind === 'error' ? next
    : next.aside ? { kind: 'info', text: next.aside } : null) };
  const edits = choiceActions(quiet, draft, { custom: null, setCustom: nothing, toCurrent: nothing }), roles = useRoleActions(quiet, draft, { dialog: box as { current: HTMLDivElement | null } });
  const [open, setOpen] = useState<SeatId | null>(null), listsRead = useRef(false), focusNext = useRef<string | null>(null);
  useRenamed(draft.renamed, now => setOpen(id => id && now(id)));
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    box.current?.querySelector<HTMLElement>(focusNext.current)?.focus();
    focusNext.current = null;
  });
  const savedClean = cleanDraft(source.info, draft.saved);
  return {
    source, draft, edits, roles, open,
    changed: (id: SeatId) => !sameRoleConfig(draft.clean.roles[id], savedClean.roles[id]),
    openWindow: (seat?: SeatId) => openSeats({ projectId, seat }),
    unfold: (id: SeatId | null) => {
      setOpen(id);
      if (id && !listsRead.current) { listsRead.current = true; void source.refresh(true); }
    },
    leaves: (id: SeatId, go: () => void) => { focusNext.current = `[data-undo-seat="${id}"]`; setOpen(null); go(); },
    keeps: (id: SeatId) => {
      const { [id]: _gone, ...rest } = draft.config.roles, was = draft.saved.roles[id];
      focusNext.current = `[data-edit-seat="${id}"]`;
      draft.setConfig({ ...draft.config, roles: was ? { ...rest, [id]: was } : rest });
    },
    // leaves: the pressed button may go with the change, and the row's own takes the focus.
    discuss: (next: DiscussionSetting | undefined, leaves = false) => {
      if (leaves) focusNext.current = `[data-edit-seat="${DISCUSSION}"]`;
      draft.setConfig(withDiscussion(draft.config, next));
    },
  };
}
export type SettingsState = ReturnType<typeof useSettingsState>;

// The saved members that leave with the next save stay in their places, after the member they followed.
function teamRows({ source: { info }, draft }: SettingsState) {
  const before = draftRoles(info, draft.saved).filter(role => role.enabled && role.kind !== 'lead');
  const rows: { role: TeamRole; gone?: 'off' | 'removed' }[] = draft.team.map(id => ({ role: draft.roles.find(role => role.id === id)! }));
  before.forEach((role, index) => {
    if (rows.some(row => row.role.id === role.id)) return;
    const after = before.slice(0, index).reverse().map(({ id }) => rows.findIndex(row => row.role.id === id)).find(at => at >= 0) ?? -1;
    rows.splice(after + 1, 0, { role, gone: draft.roles.some(({ id }) => id === role.id) ? 'off' : 'removed' });
  });
  return rows;
}

// 添加角色: what the window's library offers, a role that is off or one more of one in the team; a role of one's own is written in the window.
function AddRole({ state, projectId }: { state: SettingsState; projectId: string }) {
  const { draft, roles } = state, NEW = 'new:';
  const options: SelectOption[] = draft.roles.filter(role => role.kind !== 'lead' && !role.deprecated && (role.enabled ? canCopy(role) : !role.locked.includes('enabled')))
    .sort((a, b) => Number(a.enabled) - Number(b.enabled)).map(role => {
      const full = !roles.room([{ role, count: 1 }]);
      return { value: role.id, disabled: full, label: role.enabled ? `${roleName(role)} · ${t('派遣同角色')}` : roleName(role),
        description: full ? t('超过团队上限，这次最多还能加 {count} 个', { count: 0 }) : roleDuty(role) };
    });
  const add = (id: string) => {
    const role = draft.roles.find(item => item.id === id);
    if (id === NEW) openTeamTab(projectId, 'library'); else if (role?.enabled) roles.spawn(role); else if (role) roles.change(role, { enabled: true });
  };
  return <Select value="" options={[...options, { value: NEW, label: t('新建角色') }]} onChange={add} label={t('添加角色')} className="team-pane-add"
    icon={<><Plus size={16} aria-hidden="true" /><span>{t('添加角色')}</span></>} />;
}

// What stands in the way of a save or comes of it, in the window's words.
function Notices({ state, projectId }: { state: SettingsState; projectId: string }) {
  const { source, draft, open } = state, { info, notice } = source, { clash, refusal, teamError, outdated, split, wasSplit } = draft, switches = usePaneSwitches(projectId, source.setNotice);
  const refused = refusal && refusal.seat !== open && `${refusal.seat ? source.seatName(refusal.seat) + roleColon() : ''}${routingError(refusal)}`;
  const file = info.routing.state === 'pending' ? '待批准' : info.routing.state === 'invalid' ? '文件未应用' : info.routing.state === 'rejected' ? '已保留当前配置' : null;
  const problem = notice?.kind === 'error' ? notice.text : outdated ? changedText(info, 'project') : null;
  return <div className="team-pane-notes">
    {file && <div className="seats-banner"><span>{t(file)}</span><button type="button" className="seats-btn is-small" onClick={() => state.openWindow()}>{t('查看文件')}</button></div>}
    {clash && <div className="seats-banner is-warn" role="alert" data-clash><Warning size={16} aria-hidden="true" />
      <span>{t('你和别处同时改了：{names}。其他角色的改动已能并到一起，这几个用哪边的？', { names: clash.names })}</span>
      <button type="button" className="seats-btn is-small" data-clash-mine onClick={() => clash.settle('mine')}>{t('保留我的')}</button>
      <button type="button" className="seats-btn is-small" data-clash-theirs onClick={() => clash.settle('theirs')}>{t('用别处的')}</button></div>}
    {split !== wasSplit && <p>{t('合回一个总指挥：工程经理的对话继续，研究员的对话收进「以前的对话」。')}</p>}
    {draft.researcherMoves && <LeadStop projectId={projectId} lead={RESEARCHER} name={t('研究员')} />}
    {draft.leadMoves && <LeadStop projectId={projectId} lead={info.lead} name={t(draft.wasSplit ? '工程经理' : '总指挥')} />}
    <PaneSwitches state={{ switches }} />
    {teamError && <p className="is-bad" role="alert">{routingError(teamError)}</p>}
    {refused && <p className="is-bad" role="alert">{refused}</p>}
    {problem && <div className="seats-banner is-bad" role="alert"><Warning size={16} aria-hidden="true" /><span>{problem}</span>
      {outdated && <button type="button" className="seats-btn is-small" disabled={draft.saving} onClick={() => { void draft.reload(); }}>{t('重新载入配置')}</button>}</div>}
    {notice && notice.kind !== 'error' && !clash && <p role="status">{notice.text}</p>}
  </div>;
}

function SaveBar({ state, box }: { state: SettingsState; box: { current: HTMLElement | null } }) {
  const { dirty, count, saving, blocked, save, drop } = state.draft, [done, setDone] = useState(false), was = useRef(saving);
  useEffect(() => {
    if (was.current && !saving && !dirty) setDone(true); else if (dirty) setDone(false);
    was.current = saving;
  }, [saving, dirty]);
  // The pressed button goes with the bar or rests: the team holds the focus.
  const press = (act: () => void) => { box.current?.focus({ preventScroll: true }); act(); };
  if (!dirty && !saving) return done ? <p className="team-pane-saved" role="status"><Check size={14} aria-hidden="true" />{t('已保存')}</p> : null;
  return <div className="team-pane-save">
    <span role="status">{saving ? t('正在保存…') : <><i aria-hidden="true">●</i>{count === 1 ? t('1 处改动未保存') : t('{count} 处改动未保存', { count })}</>}</span>
    {dirty && <button type="button" className="seats-btn" data-column-discard disabled={saving} onClick={() => press(drop)}>{t('放弃')}</button>}
    <button type="button" className="seats-btn is-primary" data-column-save aria-busy={saving} disabled={saving || blocked} onClick={() => press(() => { void save(); })}>{t('保存')}</button>
  </div>;
}

export function TeamBody(props: BodyProps) {
  const { projectId, busy, end } = props, box = useRef<HTMLElement>(null), state = useSettingsState(props, box), { draft, open } = state;
  const row = (role: TeamRole, gone?: 'off' | 'removed') => <SeatRow key={role.id} state={state} role={role} gone={gone} busy={busy.includes(role.id)} open={open === role.id} />;
  return <>
    <section ref={box} tabIndex={-1} className="team-pane" aria-label={t('团队与模型')}>
      <div className="team-pane-head"><h3 className="activity-card-title">{t('团队与模型')}</h3>
        <button type="button" className="seats-btn is-small" onClick={() => state.openWindow()}>{t('完整设置')}</button></div>
      <ul>{draft.leads.map(role => row(role))}</ul>
      {/* Without conductor mode the lead works alone. */}
      {draft.config.conductor && <><h4>{t('团队成员')} ({draft.team.length})</h4>
        <ul>{teamRows(state).map(({ role, gone }) => row(role, gone))}</ul>
        <AddRole state={state} projectId={projectId} />
        <ul className="team-pane-discussion"><DiscussionRow state={state} /></ul></>}
    </section>
    {end && createPortal(<><Notices state={state} projectId={projectId} /><SaveBar state={state} box={box} /></>, end)}
  </>;
}

// The team as the project has it: of a split, the whole team's settings and not the Researcher's own answer.
const Team = memo(function Team(props: TeamProps & { language: string }) {
  const { projectId } = props, [info, setInfo] = useState<SeatsInfo | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    if (info) return;
    let live = true;
    const read = async () => {
      const next = await window.agentrix?.routingSeats?.(projectId).catch(() => null);
      if (live) { if (next) setInfo(next); setFailed(!next); }
    };
    void read();
    const off = window.agentrix?.onRouting?.(() => { void read(); });
    return () => { live = false; off?.(); };
  }, [projectId, info]);
  if (info) return <TeamBody {...props} info={info} />;
  return failed ? <p className="activity-empty" role="status">{t('无法读取模型路由状态')}</p> : null;
});

/** Where the focus goes: to the settings, or to their usage. A new object asks again. */
export type FocusAsk = { usage: boolean };
/** Beside the conversation, which stays in use. Esc is heard by the column around them (TeamColumn), from whatever in them has the focus: so the usage, which may have it,
 *  keeps its place as the team beside it is read. */
export function TeamSettings({ usage, focus, onClose, ...team }: TeamProps & { usage: Parameters<typeof SettingsUsage>[0]; focus: FocusAsk; onClose: () => void; language: string }) {
  const box = useRef<HTMLElement>(null), [end, setEnd] = useState<HTMLElement | null>(null), { cliActive, nativeRuntimeSessionId } = usage.terminal;
  useEffect(() => { (focus.usage && box.current?.querySelector<HTMLElement>('[data-settings-usage]') || box.current)?.focus(); }, [focus]);
  return <section ref={box} className="team-settings" role="dialog" aria-label={t('设置')} tabIndex={-1}>
    <div className="team-settings-head"><h3 className="activity-card-title">{t('运行方式与额度')}</h3><IconButton label={t('关闭')} onClick={onClose}><X size={16} /></IconButton></div>
    <div className="team-pane-list" role="region" aria-label={t('团队与模型')} tabIndex={0}>
      <section className="team-settings-usage" aria-label={t('运行方式与额度')} data-settings-usage tabIndex={-1}>
        {!cliActive && !nativeRuntimeSessionId && <p className="activity-empty">{t('总指挥启动后（{agents} 都可以），这里显示它的运行方式、用量和模型路由。', { agents: cliNames() })}</p>}
        <SettingsUsage {...usage} />
      </section>
      <Team {...team} end={end} />
    </div>
    <div ref={setEnd} className="team-settings-end" />
  </section>;
}
