import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Plus, Warning } from '@phosphor-icons/react';
import type { DiscussionSetting, ProjectTerminal, SeatId, SeatsInfo, TeamRole } from '../../shared/types';
import { t } from '../../shared/i18n';
import { paneOf, type Position } from '../../shared/position-panes.ts';
import { POSITION_WORDS, positionStates } from '../../shared/position-state.ts';
import { openSeats } from '../../shared/routing-command.ts';
import { Select, type SelectOption } from '../../shared/Select';
import { showPosition } from '../terminal/active-terminal';
import { openMemberWindow } from './member-window.ts';
import { DISCUSSION, withDiscussion } from './discussion-setting.ts';
import { cleanDraft, draftRoles, RESEARCHER, sameRoleConfig } from './routing-seats';
import { roleColon, roleName } from './RoleEditor';
import { routingError } from './RoutingReview';
import { canCopy } from './seats-batch';
import { LeadStop } from './SeatsBatchModels';
import { followUnsaved, windowOpen } from './seats-draft.ts';
import { roleDuty, useRenamed } from './SeatsDetails';
import { changedText, choiceActions, PaneSwitches, routingNames, useCatalog, useDraft, usePaneSwitches, useRoleActions } from './SeatsDialog';
import { useStuckDialog } from './StuckDialog';
import { callSources, getSplits, projectCalls } from './subagent-splits.ts';
import { openTeamTab, TEAM_COLUMN, takeFocus, type ColumnPlace } from './team-column.ts';
import { directoryMembers, memberRequest, teamRoles, type Member } from './team-directory.ts';
import { offlineWork, SeatRow, WorkMark, type SeatWork } from './TeamColumnSeat';
import { DiscussionRow } from './TeamDiscussion';
import './team-column.css';

// The right column of a project with two positions: its team, set in place. It edits the draft the team window edits (seats-draft.ts) by the window's own
// rules and saves as the window does; while a window is open the column only shows that draft.

type ColumnProps = { place: ColumnPlace; terminals: readonly ProjectTerminal[] };
type BodyProps = ColumnProps & { info: SeatsInfo };
const nothing = () => {};
const POSITION_OF = (id: SeatId): Position => id === RESEARCHER ? 'researcher' : 'manager';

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

function useColumnState({ place, info: given }: BodyProps, box: { current: HTMLElement | null }) {
  const { projectId, onError } = place, props = { info: given, projectId, onError, onClose: nothing, listsLater: true };
  const read = useCatalog(props), draft = useDraft(read, { ...props, resting: useResting(read.loadInfo) });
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
export type ColumnState = ReturnType<typeof useColumnState>;

const WORK: Partial<Record<Member['status'], SeatWork['kind']>> = { working: 'working', awaiting: 'waiting', stuck: 'bad', failed: 'bad', resources: 'waiting' };
const WORK_WORDS: Partial<Record<Member['status'], string>> = { working: '正在工作', awaiting: '等你确认', stuck: '卡住了', failed: '需要检查', resources: '等待系统资源' };
function memberWork(member?: Member): SeatWork | null {
  const kind = member && WORK[member.status];
  return kind ? { kind, word: t(WORK_WORDS[member.status]!) } : member?.status === 'offline' ? offlineWork(member.presence) : null;
}

// What each of the two leads is doing, as the row above the conversations says it.
function leadWork(projectId: string, terminals: readonly ProjectTerminal[], info: SeatsInfo) {
  const researcher = paneOf(projectId, 'researcher'), manager = paneOf(projectId, 'manager');
  const states = researcher && manager ? positionStates({ kind: 'local', positions: { researcher, manager }, terminals: [...terminals], unread: 0 }) : null;
  return (id: SeatId): SeatWork | null => {
    const state = states?.[POSITION_OF(id)];
    if (state === 'working') return { kind: 'working', word: t('正在工作') };
    if (state === 'decide' || state === 'memory') return { kind: 'waiting', word: t(POSITION_WORDS[state]) };
    if (state === 'stuck' || state === 'error') return { kind: 'bad', word: t(POSITION_WORDS[state]) };
    return id === RESEARCHER ? null : offlineWork(info.roles.find(role => role.id === id)?.presence);
  };
}

// The saved members that leave with the next save stay in their places, after the member they followed.
function teamRows({ source: { info }, draft }: ColumnState) {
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
function AddRole({ state, projectId }: { state: ColumnState; projectId: string }) {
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
function Notices({ state, projectId }: { state: ColumnState; projectId: string }) {
  const { source, draft, open } = state, { info, notice } = source, { clash, refusal, teamError, outdated, split, wasSplit } = draft, switches = usePaneSwitches(projectId, source.setNotice);
  const refused = refusal && refusal.seat !== open && `${refusal.seat ? source.seatName(refusal.seat) + roleColon() : ''}${routingError(refusal)}`;
  const file = info.routing.state === 'pending' ? '等你确认' : info.routing.state === 'invalid' ? '文件未应用' : info.routing.state === 'rejected' ? '已保留当前配置' : null;
  const problem = notice?.kind === 'error' ? notice.text : outdated ? changedText(info, 'project') : null;
  return <div className="team-pane-notes">
    {file && <div className="seats-banner"><span>{t(file)}</span><button type="button" className="seats-btn is-small" onClick={() => state.openWindow()}>{t('查看文件')}</button></div>}
    {clash && <div className="seats-banner is-warn" role="alert" data-clash><Warning size={16} aria-hidden="true" />
      <span>{t('你和别处同时改了：{names}。其他角色的改动已能并到一起，这几个用哪边的？', { names: clash.names })}</span>
      <button type="button" className="seats-btn is-small" data-clash-mine onClick={() => clash.settle('mine')}>{t('保留我的')}</button>
      <button type="button" className="seats-btn is-small" data-clash-theirs onClick={() => clash.settle('theirs')}>{t('用别处的')}</button></div>}
    {split !== wasSplit && <p>{t('合回一个总指挥：工程经理的对话继续，研究员的对话收进「以前的对话」。')}</p>}
    {draft.researcherMoves && <LeadStop projectId={projectId} lead={RESEARCHER} name={t('研究员')} />}
    {draft.leadMoves && <LeadStop projectId={projectId} lead={info.lead} name={t('工程经理')} />}
    <PaneSwitches state={{ switches }} />
    {teamError && <p className="is-bad" role="alert">{routingError(teamError)}</p>}
    {refused && <p className="is-bad" role="alert">{refused}</p>}
    {problem && <div className="seats-banner is-bad" role="alert"><Warning size={16} aria-hidden="true" /><span>{problem}</span>
      {outdated && <button type="button" className="seats-btn is-small" disabled={draft.saving} onClick={() => { void draft.reload(); }}>{t('重新载入配置')}</button>}</div>}
    {notice && notice.kind !== 'error' && !clash && <p role="status">{notice.text}</p>}
  </div>;
}

function SaveBar({ state, box }: { state: ColumnState; box: { current: HTMLElement | null } }) {
  const { dirty, count, saving, blocked, save, drop } = state.draft, [done, setDone] = useState(false), was = useRef(saving), bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (was.current && !saving && !dirty) setDone(true); else if (dirty) setDone(false);
    was.current = saving;
  }, [saving, dirty]);
  // The pressed button goes with the bar or rests: the column holds the focus.
  const press = (act: () => void) => { box.current?.focus({ preventScroll: true }); act(); };
  if (!dirty && !saving) return done ? <p className="team-pane-saved" role="status"><Check size={14} aria-hidden="true" />{t('已保存')}</p> : null;
  return <div className="team-pane-save" ref={bar}>
    <span role="status">{saving ? t('正在保存…') : <><i aria-hidden="true">●</i>{count === 1 ? t('1 处改动未保存') : t('{count} 处改动未保存', { count })}</>}</span>
    {dirty && <button type="button" className="seats-btn" data-column-discard disabled={saving} onClick={() => press(drop)}>{t('放弃')}</button>}
    <button type="button" className="seats-btn is-primary" data-column-save aria-busy={saving} disabled={saving || blocked} onClick={() => press(() => { void save(); })}>{t('保存')}</button>
  </div>;
}

export function ColumnBody(props: BodyProps) {
  const { place: { projectId }, terminals } = props, box = useRef<HTMLElement>(null), state = useColumnState(props, box), { source: { info }, draft, open } = state;
  const { groups, recent } = projectCalls(callSources(terminals), getSplits(), Date.now());
  const members = directoryMembers({ roles: teamRoles(info), active: groups.flatMap(group => group.rows), finished: recent.map(entry => entry.call), t, unread: () => false });
  const workOf = leadWork(projectId, terminals, info), rows = teamRows(state), extra = members.filter(member => member.temporary && (member.active.length > 0 || member.stuck));
  const stuck = useStuckDialog(projectId, members);
  // A stuck member's row leads to what the owner can do about it, any other's to its window.
  const toMember = (member: Member) => (button: HTMLElement) => {
    if (member.status === 'stuck') stuck.open(member, button); else openMemberWindow(memberRequest(projectId, member, button));
  };
  // Asked for by name (openTeamColumn), the column takes the focus.
  useEffect(() => {
    const focus = () => { if (takeFocus(projectId)) box.current?.focus({ preventScroll: true }); };
    focus();
    window.addEventListener(TEAM_COLUMN, focus);
    return () => window.removeEventListener(TEAM_COLUMN, focus);
  }, [projectId]);
  return <section ref={box} tabIndex={-1} className="activity-card team-pane" aria-label={t('团队与模型')}>
    <div className="team-pane-head"><h3 className="activity-card-title">{t('团队与模型')}</h3>
      <button type="button" className="seats-btn is-small" onClick={() => state.openWindow()}>{t('完整设置')}</button></div>
    <div className="team-pane-list" role="region" aria-label={t('团队')} tabIndex={0}>
      <ul>{draft.leads.map(role => <SeatRow key={role.id} state={state} role={role} work={workOf(role.id)} open={open === role.id}
        show={() => showPosition(projectId, POSITION_OF(role.id))} />)}</ul>
      <h4>{t('团队成员')} ({draft.team.length})</h4>
      <ul>{rows.map(({ role, gone }) => {
        const member = members.find(item => item.seat === role.id);
        return <SeatRow key={role.id} state={state} role={role} gone={gone} work={memberWork(member)} open={open === role.id} show={member && toMember(member)} popup />;
      })}
        {extra.map(member => <li key={member.seat} className="team-seat"><div className="team-seat-row">
          <button type="button" className="team-seat-who" aria-haspopup="dialog" onClick={event => toMember(member)(event.currentTarget)}>
            <b>{member.name}</b><WorkMark work={memberWork(member)} /></button>
          <span className="team-seat-gone">{t('临时')}</span></div></li>)}</ul>
      <AddRole state={state} projectId={projectId} />
      <ul className="team-pane-discussion"><DiscussionRow state={state} /></ul>
    </div>
    <Notices state={state} projectId={projectId} />
    <SaveBar state={state} box={box} />
    {stuck.dialog}
  </section>;
}

export function TeamColumn(props: ColumnProps) {
  const { projectId } = props.place, [info, setInfo] = useState<SeatsInfo | null>(null), [failed, setFailed] = useState(false);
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
  if (info) return <ColumnBody {...props} info={info} />;
  return <section className="activity-card team-pane"><h3 className="activity-card-title">{t('团队与模型')}</h3>
    {failed && <p className="activity-empty" role="status">{t('无法读取模型路由状态')}</p>}</section>;
}
